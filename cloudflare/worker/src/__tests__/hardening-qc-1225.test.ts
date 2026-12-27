import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAttemptBatch, type AttemptItemInput } from "../attempts";
import { clearR2JsonMemo, readR2JsonMemo } from "../caching";
import { filterBlockedEditEvents } from "../pack-access";
import { applyReviewBatch } from "../reviews";
import { clearPublishedCache, ensureSearchSchema, refreshCategory } from "../search-index";
import { applyBaselineSchema, seedScope } from "./helpers/schema";
import indexSource from "../index.ts?raw";

/**
 * QC round over #551-#555 (D1/cache) plus the core flows they touched.
 * Each case is a defect proven against the pre-fix code, not a preference:
 * a paid slice answered from the shared cache without paid headers, an
 * unreadable pack deleted by search reconcile, a partial attempt replay
 * counted twice in the peer histogram, review history state_before not
 * advancing inside a batch, the R2 JSON memo clearing itself wholesale
 * (and holding unbounded bytes across caller-chosen slots), and the
 * edit-event paid filter failing open when the manifest cannot be read.
 */

beforeAll(async () => {
  await applyBaselineSchema((env as any).DB);
  await seedScope((env as any).DB);
  await (env as any).DB.prepare("INSERT OR IGNORE INTO cohorts (id, label, kind, created_at, updated_at) VALUES ('default', 'Default', 'batch', 1000, 1000)").run();
});

describe("paid content range slices", () => {
  it("never answers a paid pack from the shared slice cache", () => {
    // The full-body lookup is gated on useEdgeCache (false for paid packs);
    // the slice lookup must carry the same gate, or a slice cached while
    // the pack was free is served to an entitled reader with immutable
    // private headers and no x-osler-paid/no-store, and the browser/SW
    // keeps paid bytes past a later revocation.
    expect(indexSource).toContain("if (range && edgeEnabled && useEdgeCache)");
  });
});

describe("edit-event paid filter", () => {
  const events = [
    { category: "qbank", pack_uid: "paid-uid", pack_title: "Paid" },
    { category: "qbank", pack_uid: "free-uid", pack_title: "Free" },
    { category: "qbank", pack_uid: "gone-uid", pack_title: "Withdrawn" },
  ];
  const blocked = new Set(["qbank/cardiology"]);

  it("drops blocked and unmapped packs, keeps free ones", () => {
    const paths = new Map([["qbank", new Map([["paid-uid", "cardiology/acute/"], ["free-uid", "renal/basics/"]])]]);
    const visible = filterBlockedEditEvents(events, blocked, paths);
    expect(visible?.map((e: any) => e.pack_uid)).toEqual(["free-uid"]);
  });

  it("fails closed (null) when a category manifest could not be read", () => {
    const paths = new Map<string, Map<string, string> | null>([["qbank", null]]);
    expect(filterBlockedEditEvents(events, blocked, paths)).toBeNull();
  });
});

describe("readR2JsonMemo bounds", () => {
  beforeEach(() => clearR2JsonMemo());

  it("evicts oldest entries instead of clearing the whole memo", async () => {
    const gets: string[] = [];
    const envFake = {
      CONTENT: {
        get: vi.fn(async (key: string) => {
          gets.push(key);
          return { size: 2, etag: "e", text: async () => "{}" };
        }),
      },
    } as any;
    for (let i = 0; i < 70; i++) await readR2JsonMemo(envFake, `doc-${i}.json`);
    const before = gets.length;
    const hit = await readR2JsonMemo(envFake, "doc-69.json");
    expect(hit.status === "ok" && hit.memoHit).toBe(true);
    expect(gets.length).toBe(before);
    // A middle entry survives too: only the oldest few were evicted.
    const mid = await readR2JsonMemo(envFake, "doc-40.json");
    expect(mid.status === "ok" && mid.memoHit).toBe(true);
  });

  it("bounds total held bytes across caller-chosen slots", async () => {
    const big = JSON.stringify({ pad: "x".repeat(6 * 1024 * 1024) });
    let gets = 0;
    const envFake = {
      CONTENT: {
        get: vi.fn(async () => {
          gets += 1;
          return { size: big.length, etag: "e", text: async () => big };
        }),
      },
    } as any;
    for (let i = 0; i < 4; i++) {
      await readR2JsonMemo(envFake, "manifest.json", { slot: `v:${i}` });
    }
    expect(gets).toBe(4);
    // 4 x ~6MB cannot all be held under a sane isolate budget: the first
    // slot was evicted, the last is still a hit.
    const last = await readR2JsonMemo(envFake, "manifest.json", { slot: "v:3" });
    expect(last.status === "ok" && last.memoHit).toBe(true);
    const first = await readR2JsonMemo(envFake, "manifest.json", { slot: "v:0" });
    expect(first.status === "ok" && first.memoHit).toBe(false);
  });
});

describe("search refresh with an unreadable pack", () => {
  beforeEach(async () => {
    await ensureSearchSchema(env.DB);
    for (const table of ["search_fts", "search_docs", "search_state"]) {
      await env.DB.prepare(`DELETE FROM ${table}`).run().catch(() => {});
    }
    clearPublishedCache();
  });

  it("keeps the pack's documents and stays dirty instead of reconciling them away", async () => {
    const items = [0, 1].map((i) => ({
      uid: `qc-pack-${i}`, title: `Pack ${i}`, type: "quiz",
      path: `qc-pack-${i}/`, files: ["questions.json"], images: [], items: [],
    }));
    await env.CONTENT.put("content-manifests/qbank/manifest.json", JSON.stringify({ type: "qbank", version: 1, items }));
    for (const i of [0, 1]) {
      await env.CONTENT.put(`content-files/qbank/qc-pack-${i}/questions.json`, JSON.stringify({
        type: "questions",
        questions: [{ id: `q${i}`, question: `Heart failure question ${i}`, options: ["a", "b"], correct: 0, explanation: "x" }],
      }));
    }
    const first = await refreshCategory(env as any, "qbank");
    expect(first.complete).toBe(true);
    const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM search_docs WHERE pack_uid = 'qc-pack-1'").first<any>();
    expect(Number(before.n)).toBeGreaterThan(0);

    // The pack file vanishes (failed upload, R2 hiccup) while the manifest
    // still lists it. The refresh comment promises "leave whatever is
    // indexed"; reconcile must not treat it as withdrawn.
    await env.CONTENT.delete("content-files/qbank/qc-pack-1/questions.json");
    const second = await refreshCategory(env as any, "qbank");
    expect(second.complete).toBe(false);
    const after = await env.DB.prepare("SELECT COUNT(*) AS n FROM search_docs WHERE pack_uid = 'qc-pack-1'").first<any>();
    expect(Number(after.n)).toBe(Number(before.n));
    const state = await env.DB.prepare("SELECT dirty FROM search_state WHERE category = 'qbank'").first<any>();
    expect(Number(state.dirty)).toBe(1);
  });
});

describe("attempt partial replay", () => {
  it("counts the session once in pack_scores and the peer histogram", async () => {
    const db = (env as any).DB as D1Database;
    const item = (itemId: string): AttemptItemInput => ({
      source: "session", sessionId: "qc-session", packUid: "qc-pack",
      itemId, itemIndex: 0, correct: true, skipped: false, chosen: "1",
      ms: 1000, flagged: false, revealed: false,
    });
    const run = (items: AttemptItemInput[]) => applyAttemptBatch({
      db, userId: "u1", cohortId: "b1", semesterId: "sem-7", source: "session",
      sessionId: "qc-session", packUid: "qc-pack", percent: 90, items, nowMs: 3000,
    });
    // A first send that landed a subset, then the full session re-sent:
    // the new item folds into per-question stats, but the SESSION must
    // not be counted a second time.
    await run([item("q1")]);
    const second = await run([item("q1"), item("q2")]);
    expect(second).toMatchObject({ inserted: 1, duplicates: 1 });
    const score = await db.prepare("SELECT attempts FROM pack_scores WHERE pack_uid = 'qc-pack'").first<any>();
    expect(Number(score.attempts)).toBe(1);
    const buckets = await db.prepare("SELECT COALESCE(SUM(n),0) AS n FROM score_buckets WHERE item_key = 'qc-pack'").first<any>();
    expect(Number(buckets.n)).toBe(1);
    const stats = await db.prepare("SELECT item_id, attempts FROM question_item_stats WHERE pack_uid = 'qc-pack' ORDER BY item_id").all<any>();
    expect(stats.results.map((r: any) => [r.item_id, Number(r.attempts)])).toEqual([["q1", 1], ["q2", 1]]);
  });
});

describe("review batch history", () => {
  it("advances state_before across reviews of one card in a batch", async () => {
    const binds: unknown[][] = [];
    const row = { id: "card-1", user_id: "u1", cohort_id: "b1", semester_id: "sem-7", state: "new", last_review_at: null };
    const db = {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              async all() {
                if (sql.includes("FROM cards")) return { results: [row] };
                return { results: [] };
              },
              async run() { binds.push(args); return { meta: { changes: 1 } }; },
              _sql: sql, _args: args,
            };
          },
        };
      },
      async batch(statements: any[]) {
        // D1 batch returns one result per statement, SELECTs included:
        // the card/client-id lookups read `results` off theirs, so a fake
        // that answers every statement with only `meta` hides the card
        // and both reviews are refused as unknown.
        return statements.map((s) => {
          if (s._sql.includes("FROM cards")) return { results: [row], meta: { changes: 0 } };
          if (s._sql.trimStart().startsWith("SELECT")) return { results: [], meta: { changes: 0 } };
          binds.push(s._args);
          return { results: [], meta: { changes: 1 } };
        });
      },
    } as any;
    const state = (name: string) => ({
      state: name as any, dueAt: 10, stability: 1, difficulty: 5,
      elapsedDays: 0, scheduledDays: 1, learningStep: 0, reps: 1, lapses: 0,
    });
    await applyReviewBatch({
      db, userId: "u1", readableCohorts: ["b1"], nowMs: 5000,
      reviews: [
        { cardId: "card-1", rating: 3, reviewedAt: 2000, clientReviewId: "r1", state: state("learning") },
        { cardId: "card-1", rating: 3, reviewedAt: 3000, clientReviewId: "r2", state: state("review") },
      ],
    });
    // card_reviews inserts ride one multi-row statement: 16 binds a
    // row, state_before is bind index 6 within each row.
    const insert = binds.find((b) => b.length % 16 === 0 && b.length >= 32);
    const stateBefores = [];
    for (let i = 6; i < (insert?.length ?? 0); i += 16) stateBefores.push(insert[i]);
    expect(stateBefores).toEqual(["new", "learning"]);
  });
});
