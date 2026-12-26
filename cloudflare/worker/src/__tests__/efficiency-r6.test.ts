/**
 * Efficiency round 6 — memo stampedes on a cold isolate.
 *
 * Rounds 4–5 coalesced the bank counts, topic trees, score buckets,
 * qstats and config reads: a TTL memo only helps AFTER the first read
 * lands, so a burst arriving together on a cold isolate each ran the
 * same compute. Five memos still had that shape, all on paths a whole
 * cohort hits at once:
 *
 * 1. Student announcements: every poll in the burst ran the 2-statement
 *    batch (list + boundary scan).
 * 2. Exam pack load: every student starting together paid an R2 GET +
 *    JSON.parse of the whole pack draft.
 * 3. AI key presence: instance/student provider lists each paid a
 *    service-binding hop per caller, the legacy-key check a D1 read.
 * 4. Content analytics: the admin rollup scans every sync shard's
 *    progress payloads (gunzip included) — per dashboard poll in a burst.
 * 5. Question-quality answer keys: a class finishing one pack paid one
 *    registry read + R2 read per student push.
 *
 * Each test fires ten concurrent cold callers and pins the compute at
 * one. All five were ten before the fix.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { clearAnnouncementsRouteMemo, readAnnouncementsMemoised } from "../announcements";
import { invalidateExamPackCache, loadExamPack } from "../exams";
import { hasLegacyGeminiKey, instanceProviders, resetAiKeyCaches, studentProviders } from "../ai";
import { contentAnalytics } from "../analytics";
import { loadPackAnswerKey, resetQuestionQualityCache } from "../question-quality-ingest";
import { applyBaselineSchema } from "./helpers/schema";

const suffix = crypto.randomUUID().slice(0, 8);
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const BURST = 10;

describe("announcements memo coalesces a cold burst", () => {
  it("ten concurrent polls run one batch, not ten", async () => {
    clearAnnouncementsRouteMemo();
    let batches = 0;
    const db = {
      prepare: (sql: string) => ({ bind: (..._args: unknown[]) => ({ sql }) }),
      batch: async (_stmts: unknown[]) => {
        batches += 1;
        await delay(20);
        return [
          { results: [{ id: "a1", cohort_id: "b1", semester_id: null, title: "T", body_md: "B", level: "info", pinned: 0, publish_at: null, expires_at: null }] },
          { results: [{ next_boundary: null }] },
        ];
      },
    } as unknown as D1Database;
    const cohortId = `eff6-${suffix}`;
    const answers = await Promise.all(
      Array.from({ length: BURST }, () =>
        readAnnouncementsMemoised({ db, cohortId, semesterId: null, nowMs: 1_700_000_000_000 })),
    );
    for (const items of answers) expect(items.map((a) => a.id)).toEqual(["a1"]);
    expect(batches).toBe(1);
  });
});

describe("exam pack load coalesces a start herd", () => {
  it("ten concurrent loads pay one R2 read and one parse", async () => {
    invalidateExamPackCache();
    let r2Reads = 0;
    const draft = JSON.stringify({
      questions: [{ id: "q1", question: "Stem?", options: ["A", "B"], correct: 0 }],
    });
    const ctx = {
      env: {
        DB: {
          prepare: (_sql: string) => ({
            bind: (..._args: unknown[]) => ({
              first: async () => ({ id: "c1", r2_key_base: `content/exam/eff6-${suffix}` }),
            }),
          }),
        },
      },
      r2Get: async (_env: unknown, _key: string) => {
        r2Reads += 1;
        await delay(20);
        return draft;
      },
    } as any;
    const answers = await Promise.all(
      Array.from({ length: BURST }, () => loadExamPack(ctx, { content_id: "c1" })),
    );
    for (const loaded of answers) expect(loaded?.pack.map((q) => q.id)).toEqual(["q1"]);
    expect(r2Reads).toBe(1);
  });
});

describe("AI key presence coalesces a cold burst", () => {
  it("instance and student provider lists pay one hop each", async () => {
    resetAiKeyCaches();
    const hops: string[] = [];
    const aiEnv = {
      AI_WORKER_TOKEN: "t",
      AI_SERVICE: {
        fetch: async (url: string) => {
          hops.push(url);
          await delay(20);
          return Response.json({ providers: ["gemini"] });
        },
      },
    } as any;
    const instance = await Promise.all(Array.from({ length: BURST }, () => instanceProviders(aiEnv)));
    for (const providers of instance) expect(providers).toEqual(["gemini"]);
    const userId = `eff6-${suffix}`;
    const student = await Promise.all(Array.from({ length: BURST }, () => studentProviders(aiEnv, userId)));
    for (const providers of student) expect(providers).toEqual(["gemini"]);
    expect(hops.filter((u) => u.includes("/keys/instance"))).toHaveLength(1);
    expect(hops.filter((u) => u.includes("/keys/user"))).toHaveLength(1);
  });

  it("the legacy-key check pays one D1 read", async () => {
    resetAiKeyCaches();
    let reads = 0;
    const aiEnv = {
      DB: {
        prepare: (_sql: string) => ({
          bind: (..._args: unknown[]) => ({
            first: async () => {
              reads += 1;
              await delay(20);
              return { has_key: 1 };
            },
          }),
        }),
      },
    } as any;
    const answers = await Promise.all(
      Array.from({ length: BURST }, () => hasLegacyGeminiKey(aiEnv, `eff6-legacy-${suffix}`)),
    );
    for (const has of answers) expect(has).toBe(true);
    expect(reads).toBe(1);
  });
});

describe("content analytics coalesces a dashboard burst", () => {
  beforeAll(async () => {
    await applyBaselineSchema((env as any).DB as D1Database);
  });

  it("ten concurrent polls scan the shards once", async () => {
    const real = (env as any).DB as D1Database;
    let userScans = 0;
    let docScans = 0;
    const wrapped = {
      prepare: (sql: string) => {
        if (sql.includes("FROM users")) userScans += 1;
        if (sql.includes("FROM progress_documents")) docScans += 1;
        return real.prepare(sql);
      },
      batch: (stmts: unknown[]) => real.batch(stmts as never),
    } as unknown as D1Database;
    // A limit no other test uses, so the memo starts cold.
    const url = new URL("https://worker.test/v1/admin/analytics/content?limit=41&window=13");
    const answers = await Promise.all(
      Array.from({ length: BURST }, () => contentAnalytics({ ...(env as any), DB: wrapped }, url)),
    );
    for (const data of answers) expect(data).toBeTruthy();
    expect(userScans).toBe(1);
    expect(docScans).toBe(1);
  });
});

describe("answer-key load coalesces a class finishing one pack", () => {
  it("ten concurrent pushes pay one registry read and one R2 read", async () => {
    resetQuestionQualityCache();
    let resolves = 0;
    let reads = 0;
    const deps = {
      db: {} as D1Database,
      resolvePackBase: async (_packUid: string) => {
        resolves += 1;
        await delay(20);
        return "content/qbank/pack";
      },
      readBody: async (_key: string) => {
        reads += 1;
        await delay(20);
        return JSON.stringify({ questions: [{ id: "q1", options: ["A", "B"], correct: [0] }] });
      },
      now: () => Date.now(),
      log: () => {},
    } as any;
    const packUid = `eff6-pack-${suffix}`;
    const answers = await Promise.all(
      Array.from({ length: BURST }, () => loadPackAnswerKey(deps, packUid)),
    );
    for (const key of answers) expect(key?.items.get("q1")?.correct).toEqual([0]);
    expect(resolves).toBe(1);
    expect(reads).toBe(1);
  });
});
