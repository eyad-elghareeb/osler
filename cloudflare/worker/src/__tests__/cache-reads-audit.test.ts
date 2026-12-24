import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalCacheKey,
  clearR2JsonMemo,
  readR2JsonMemo,
  servePublicMetadata,
} from "../caching";
import { lookupRef } from "../ref-lookup";
import { publishedPackPaths, clearPublishedCache } from "../search-index";
import { clearQuestionStatsMemo, handleQuestionStatsGet } from "../analytics";
import { clearScoreBucketsMemo, readScoreBuckets } from "../attempts";
import { handleExamAssetRequest, mintExamAssetTicket } from "../exams";
import { clearObjectMetaCache } from "../media-meta";

/**
 * Cache/reads audit round: the reads that still billed per student after
 * the edge-cache rounds (#513-#517, #539) — a paid instance's manifest,
 * the qid index behind a typed number, the edit-event manifest mapping,
 * public boot metadata misses, peer stats and peer histograms, and exam
 * media seeks. Each case counts the underlying R2/D1 reads for a burst,
 * because "cached" without a count is a claim, not a measurement. The
 * safety halves are pinned beside the counts: scope separation, the
 * versioned slot, error-vs-missing, and blocked-by-pack-id.
 */

function r2Env(objects: Record<string, string>, extra: Record<string, unknown> = {}) {
  const gets: string[] = [];
  const env = {
    CONTENT: {
      get: vi.fn(async (key: string) => {
        gets.push(key);
        const text = objects[key];
        if (text === undefined) return null;
        return { size: text.length, etag: `etag-${key}`, text: async () => text };
      }),
    },
    ...extra,
  } as any;
  return { env, gets };
}

beforeEach(() => {
  clearR2JsonMemo();
  clearPublishedCache();
  clearQuestionStatsMemo();
  clearScoreBucketsMemo();
  clearObjectMetaCache();
});

describe("readR2JsonMemo", () => {
  it("turns 100 concurrent + sequential reads of one manifest into one R2 get", async () => {
    const { env, gets } = r2Env({ "content-manifests/qbank/manifest.json": JSON.stringify({ items: [1] }) });
    const burst = await Promise.all(
      Array.from({ length: 50 }, () => readR2JsonMemo(env, "content-manifests/qbank/manifest.json")),
    );
    for (let i = 0; i < 50; i++) await readR2JsonMemo(env, "content-manifests/qbank/manifest.json");
    expect(gets).toHaveLength(1);
    expect(burst[0].status).toBe("ok");
    if (burst[0].status === "ok") expect(burst[0].parsed).toEqual({ items: [1] });
  });

  it("never lets a pre-publish copy answer a post-publish stamp, and never mixes cohorts", async () => {
    const objects = { "content-manifests/qbank/manifest.json": JSON.stringify({ items: ["old"] }) };
    const { env, gets } = r2Env(objects);
    await readR2JsonMemo(env, "content-manifests/qbank/manifest.json", { slot: "v:1" });
    objects["content-manifests/qbank/manifest.json"] = JSON.stringify({ items: ["new"] });
    const stamped = await readR2JsonMemo(env, "content-manifests/qbank/manifest.json", { slot: "v:2" });
    expect(stamped.status === "ok" && stamped.parsed).toEqual({ items: ["new"] });
    const otherCohort = { ...env, COHORT: "2027", SEMESTER: null };
    await readR2JsonMemo(otherCohort, "content-manifests/qbank/manifest.json", { slot: "v:2" });
    expect(gets).toHaveLength(3);
  });

  it("memoises missing, never memoises failure, and meters only the miss", async () => {
    const { env, gets } = r2Env({});
    let admissions = 0;
    const allowMiss = () => { admissions += 1; return true; };
    expect((await readR2JsonMemo(env, "nope.json", { allowMiss })).status).toBe("missing");
    expect((await readR2JsonMemo(env, "nope.json", { allowMiss })).status).toBe("missing");
    expect(gets).toHaveLength(1);
    expect(admissions).toBe(1);

    let calls = 0;
    const flaky = {
      CONTENT: {
        get: async () => {
          calls += 1;
          if (calls === 1) throw new Error("r2 down");
          return { size: 2, etag: "e", text: async () => "{}" };
        },
      },
    } as any;
    expect((await readR2JsonMemo(flaky, "x.json")).status).toBe("error");
    expect((await readR2JsonMemo(flaky, "x.json")).status).toBe("ok");
    expect(calls).toBe(2);

    const { env: env2, gets: gets2 } = r2Env({ "y.json": "{}" });
    expect((await readR2JsonMemo(env2, "y.json", { allowMiss: () => false })).status).toBe("throttled");
    expect(gets2).toHaveLength(0);
  });
});

describe("servePublicMetadata miss coalescing", () => {
  it("runs one load for a 20-request cold burst", async () => {
    let loads = 0;
    const entries = new Map<string, Response>();
    const jobs: Promise<unknown>[] = [];
    const defaults = {
      cache: {
        match: async (key: Request) => entries.get(key.url)?.clone(),
        put: async (key: Request, res: Response) => { entries.set(key.url, res); },
      } as Pick<Cache, "match" | "put">,
      load: async () => {
        loads += 1;
        await new Promise((r) => setTimeout(r, 5));
        return Response.json({ loads });
      },
      allowMiss: () => true,
      waitUntil: (p: Promise<unknown>) => { jobs.push(p); },
    };
    const key = canonicalCacheKey("/v1/cohorts");
    const results = await Promise.all(
      Array.from({ length: 20 }, () => servePublicMetadata({ ...defaults, key })),
    );
    await Promise.all(jobs);
    expect(loads).toBe(1);
    for (const r of results) expect(await r?.response.json()).toEqual({ loads: 1 });
  });
});

describe("typed-reference reads", () => {
  const manifest = JSON.stringify({
    items: [{ uid: "uid-ac", title: "ACS", type: "quiz", path: "cardiology/acute", files: ["questions.json"], items: [] }],
  });
  const objects = {
    "content-files/qbank/qid-index.json": JSON.stringify({ entries: { "1042": ["cardiology/acute", "q1"] } }),
    "content-files/flashcard/qid-index.json": JSON.stringify({ entries: {} }),
    "content-files/osce/qid-index.json": JSON.stringify({ entries: {} }),
    "content-manifests/qbank/manifest.json": manifest,
  };

  it("reads each qid index once across repeated lookups, not once per lookup", async () => {
    const { env, gets } = r2Env(objects);
    env.DB = { prepare: () => ({ bind: () => ({ first: async () => null }) }) };
    for (let i = 0; i < 10; i++) {
      const out = await lookupRef(env, { input: "1042", categories: ["qbank", "flashcard", "osce"] });
      expect(out.questions).toHaveLength(1);
    }
    // 3 qid indexes + 1 manifest, total — was 3 sequential gets per lookup
    // plus a manifest get on every hit (40 reads for these 10 lookups).
    expect(gets).toHaveLength(4);
  });

  it("blocks by pack id, not only by uid", async () => {
    const { env } = r2Env(objects);
    env.DB = { prepare: () => ({ bind: () => ({ first: async () => null }) }) };
    const out = await lookupRef(env, {
      input: "1042",
      categories: ["qbank"],
      blockedPacks: new Set(["qbank/cardiology"]),
    });
    expect(out.questions).toEqual([]);
  });

  it("publishedPackPaths shares the manifest memo", async () => {
    const { env, gets } = r2Env(objects);
    for (let i = 0; i < 20; i++) {
      const paths = await publishedPackPaths(env, "qbank");
      expect(paths?.get("uid-ac")).toBe("cardiology/acute");
    }
    expect(gets).toHaveLength(1);
  });
});

describe("peer stats and histogram memos", () => {
  it("serves 50 choice-stats reads from one D1 query, with a 304 path", async () => {
    let statsQueries = 0;
    const stmt = (sql: string): any => ({
      bind: () => stmt(sql),
      first: async () => {
        if (sql.includes("question_choice_stats_cache")) {
          statsQueries += 1;
          return {
            stats: JSON.stringify({ q1: { t: 40, c: [10, 30] } }),
            percentages: JSON.stringify({ q1: [25, 75] }),
            computed_at: 123,
            min_sample: 0,
          };
        }
        return null;
      },
      all: async () => ({ results: [] }),
      run: async () => ({ meta: { changes: 0 } }),
    });
    const db = { prepare: stmt, batch: async () => [] } as any;
    const env = { DB: db } as any;
    const log = { requestId: "t", startedAt: Date.now(), info() {}, warn() {}, error() {} } as any;
    const url = new URL("https://worker.test/v1/qbank/stats?uid=pack-1");
    let etag = "";
    for (let i = 0; i < 50; i++) {
      const res = await handleQuestionStatsGet(url, env, "https://site.example", log);
      expect(res.status).toBe(200);
      etag = res.headers.get("etag") ?? "";
      await res.text();
    }
    expect(statsQueries).toBe(1);
    expect(etag).toBeTruthy();
    const revalidated = await handleQuestionStatsGet(url, env, "https://site.example", log, etag);
    expect(revalidated.status).toBe(304);
    expect(await revalidated.text()).toBe("");
    expect(statsQueries).toBe(1);
  });

  it("reads a cohort histogram once, and never across cohorts", async () => {
    let queries = 0;
    const db = {
      prepare: () => ({
        bind: () => ({
          all: async () => {
            queries += 1;
            return { results: [{ bucket: 5, n: 40 }] };
          },
        }),
      }),
    } as any;
    for (let i = 0; i < 50; i++) {
      expect((await readScoreBuckets(db, "2026", "s7", "pack-1"))[5]).toBe(40);
    }
    expect(queries).toBe(1);
    await readScoreBuckets(db, "2027", "s7", "pack-1");
    await readScoreBuckets(db, "2026", "s8", "pack-1");
    expect(queries).toBe(3);
  });
});

describe("exam media seek cache", () => {
  it("answers a repeat seek from the slice cache with no R2 head or get", async () => {
    let heads = 0;
    let gets = 0;
    const stmt = (sql: string): any => ({
      bind: () => stmt(sql),
      first: async () => {
        if (sql.includes("FROM exams")) return { id: "exam-1", content_id: "content-1" };
        if (sql.includes("FROM content_objects")) {
          return { r2_key_base: "content/exam/content-1", origin_r2_key: null, published_r2_key: null };
        }
        if (sql.includes("FROM exam_attempts")) return { ok: 1 };
        return null;
      },
      all: async () => ({ results: [] }),
      run: async () => ({ meta: { changes: 0 } }),
    });
    const db = { prepare: stmt, batch: async (s: unknown[]) => s } as any;
    const env = {
      DB: db,
      EXAMS_DB: db,
      JWT_SECRET: "test-secret",
      CONTENT: {
        head: async () => { heads += 1; return { size: 1000, etag: "vid-1" }; },
        get: async (_key: string, opts?: { range?: { offset: number; length: number } }) => {
          gets += 1;
          const length = opts?.range?.length ?? 1000;
          return {
            body: "x".repeat(length),
            etag: "vid-1",
            httpMetadata: { contentType: "video/mp4" },
            writeHttpMetadata: (headers: Headers) => headers.set("content-type", "video/mp4"),
          };
        },
      },
    } as any;
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    const ticket = await mintExamAssetTicket(env, "exam-1", "user-1", Date.now() + 60_000, "attempt-seek-1");
    const seek = () => {
      const url = new URL(`https://seek-host.example/v1/exams/exam-1/assets/media/lecture.mp4?t=${ticket}`);
      return handleExamAssetRequest(
        env,
        new Request(url, { headers: { range: "bytes=0-99" } }),
        url,
        "https://site.example",
        () => true,
        () => "1.2.3.4",
        ctx,
      );
    };
    const first = await seek();
    await Promise.all(pending.splice(0));
    expect(first!.status).toBe(206);
    expect(first!.headers.get("content-range")).toBe("bytes 0-99/1000");
    await first!.text();
    expect([heads, gets]).toEqual([1, 1]);

    const second = await seek();
    expect(second!.status).toBe(206);
    expect(second!.headers.get("content-range")).toBe("bytes 0-99/1000");
    expect((await second!.text()).length).toBe(100);
    // The repeat seek touched neither R2 operation.
    expect([heads, gets]).toEqual([1, 1]);
  });
});
