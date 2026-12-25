import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { clearPublishedCache, ensureSearchSchema, markSearchDirty, refreshCategory, refreshDirtyCategories, searchContent, SEARCH_REFRESH_DAILY_COUNTER } from "../search-index";
import { refreshSearchAndScheduledForCohorts } from "../cron";
import { FREE_LIMITS } from "../plan-limits";
import { utcDateString } from "../shared/daily";
import type { OpLedger } from "../backfill-scope";

/**
 * The hourly refresh must not be able to burn the day's D1 write quota.
 *
 * The failure this pins: a category of ~7,800 documents was delete-then-
 * inserted whole on every hourly pass. The op ledger counted only R2 reads,
 * so nothing bounded the D1 writes; the pass threw part-way (daily write
 * quota / subrequest wall), the state row was never written (dirty=1,
 * doc_count=0, indexed_at NULL), and the next hour repeated the same
 * ~50k-rows-written rebuild from scratch. It never completed and it billed
 * every hour.
 *
 * These cases measure the real thing: a wrapper around the real D1 that sums
 * `meta.rows_written` from every statement the refresh runs. "Bounded" is
 * that sum, not an assertion about intent.
 */

const CATEGORY = "qbank";
const MANIFEST_KEY = `content-manifests/${CATEGORY}/manifest.json`;

/** Wrap a D1 handle, summing billed rows written across run() and batch(). */
function countingDb(db: D1Database) {
  const real = new WeakMap<object, unknown>();
  let rowsWritten = 0;
  const count = (result: any) => {
    rowsWritten += Number(result?.meta?.rows_written ?? 0);
    return result;
  };
  const wrapBound = (bound: any) => {
    const wrapped = {
      async first(...args: any[]) { return bound.first(...args); },
      async all(...args: any[]) { return bound.all(...args); },
      async run(...args: any[]) { return count(await bound.run(...args)); },
    };
    real.set(wrapped, bound);
    return wrapped;
  };
  const wrappedDb = {
    prepare(sql: string) {
      const statement: any = db.prepare(sql);
      return {
        bind(...binds: any[]) { return wrapBound(statement.bind(...binds)); },
        async first(...args: any[]) { return statement.first(...args); },
        async all(...args: any[]) { return statement.all(...args); },
        async run(...args: any[]) { return count(await statement.run(...args)); },
      };
    },
    async batch(statements: any[]) {
      const results = await db.batch(statements.map((s) => (real.get(s) as any) ?? s));
      for (const result of results as any[]) count(result);
      return results;
    },
  };
  return { db: wrappedDb as unknown as D1Database, written: () => rowsWritten };
}

function packData(packIndex: number, count: number, tweak?: (i: number) => Record<string, unknown>) {
  return {
    type: "questions",
    questions: Array.from({ length: count }, (_, i) => ({
      id: `p${packIndex}q${i}`,
      question: `Question ${i} in pack ${packIndex} about heart failure management`,
      options: ["alpha", "beta"],
      correct: 0,
      explanation: `Explanation ${i} mentioning diuretics`,
      ...(tweak ? tweak(i) : {}),
    })),
  };
}

async function publish(packs: Array<{ uid: string; data: unknown }>, category = CATEGORY) {
  const items = packs.map((pack, i) => ({
    uid: pack.uid,
    title: `Pack ${i}`,
    type: "quiz",
    path: `${pack.uid}/`,
    files: ["questions.json"],
    images: [],
    items: [],
  }));
  await env.CONTENT.put(`content-manifests/${category}/manifest.json`, JSON.stringify({ type: category, version: 1, items }));
  for (const pack of packs) {
    await env.CONTENT.put(`content-files/${category}/${pack.uid}/questions.json`, JSON.stringify(pack.data));
  }
}

async function stateRow(category = CATEGORY) {
  return env.DB.prepare("SELECT indexed_at, doc_count, dirty, last_error FROM search_state WHERE category = ?")
    .bind(category).first<any>();
}

async function reset() {
  await ensureSearchSchema(env.DB);
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS daily_counters (name TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (name, day))",
  ).run();
  await env.DB.prepare("DELETE FROM daily_counters WHERE name = ?").bind(SEARCH_REFRESH_DAILY_COUNTER).run();
  for (const table of ["search_fts", "search_docs", "search_state"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run().catch(() => {});
  }
  await env.CONTENT.delete(MANIFEST_KEY);
  await env.CONTENT.delete("content-manifests/flashcard/manifest.json");
}

beforeEach(async () => {
  await reset();
  clearPublishedCache();
});

describe("bounded, incremental search refresh", () => {
  it("caps rows written per pass, resumes, and completes instead of restarting", async () => {
    const packs = [0, 1, 2].map((i) => ({ uid: `bounded-pack-${i}`, data: packData(i, 100) }));
    await publish(packs);
    await markSearchDirty(env, [CATEGORY], Date.now());

    const cap = 800;
    let result: any = null;
    let passes = 0;
    let lastDocCount = 0;
    while (passes < 12) {
      const counter = countingDb(env.DB);
      const ledger: OpLedger = { used: 0, cap: 900, rowsWritten: 0, rowsWriteCap: cap };
      result = await refreshCategory({ ...env, DB: counter.db }, CATEGORY, { ledger });
      passes += 1;
      // The billed rows, measured at the D1 boundary, stay inside the cap
      // (one state-row write of slack), and the ledger reports the same spend.
      expect(counter.written()).toBeLessThanOrEqual(cap + 4);
      expect(result.rowsWritten).toBeGreaterThan(0);
      expect(Math.abs(result.rowsWritten - counter.written())).toBeLessThanOrEqual(4);
      expect(ledger.rowsWritten).toBe(result.rowsWritten);
      const state = await stateRow();
      if (!result.complete) {
        // Partial is honest and resumable: still dirty, no completion time
        // claimed, and the count is what actually landed — never stuck at 0.
        expect(state.dirty).toBe(1);
        expect(state.indexed_at).toBeNull();
        expect(state.doc_count).toBeGreaterThan(lastDocCount);
        lastDocCount = state.doc_count;
      }
      if (result.complete) break;
    }
    expect(result.complete).toBe(true);
    expect(passes).toBeGreaterThan(1);
    const state = await stateRow();
    expect(state.dirty).toBe(0);
    expect(state.indexed_at).not.toBeNull();
    expect(state.doc_count).toBe(300);

    const outcome = await searchContent(env, { query: "heart failure management" });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.page.total).toBe(300);
  }, 30_000);

  it("rewrites nothing when nothing changed", async () => {
    await publish([{ uid: "stable-pack", data: packData(0, 60) }]);
    const first = await refreshCategory(env, CATEGORY);
    expect(first.complete).toBe(true);
    const idsBefore = (await env.DB.prepare("SELECT id, doc_key FROM search_docs ORDER BY doc_key").all<any>()).results;

    await markSearchDirty(env, [CATEGORY], Date.now());
    const counter = countingDb(env.DB);
    const second = await refreshCategory({ ...env, DB: counter.db }, CATEGORY);
    expect(second.complete).toBe(true);
    // Delete-then-insert billed thousands of rows here. An unchanged pack
    // costs the state row and nothing else.
    expect(counter.written()).toBeLessThanOrEqual(4);
    expect(second.rowsWritten).toBeLessThanOrEqual(4);
    const idsAfter = (await env.DB.prepare("SELECT id, doc_key FROM search_docs ORDER BY doc_key").all<any>()).results;
    expect(idsAfter).toEqual(idsBefore);
  }, 30_000);

  it("writes only the documents that changed, were added, or were removed", async () => {
    await publish([{ uid: "diff-pack", data: packData(0, 60) }]);
    await refreshCategory(env, CATEGORY);
    const idsBefore = new Map(
      ((await env.DB.prepare("SELECT id, doc_key FROM search_docs").all<any>()).results ?? []).map((r: any) => [r.doc_key, r.id]),
    );

    // One stem edited, one question dropped, one added: 59 of 60 untouched.
    const edited = packData(0, 59, (i) => (i === 7 ? { question: "A wholly new stem about zebrafish cardiology" } : {}));
    (edited.questions as any[]).push({ id: "p0q-new", question: "Brand new question about zebrafish", options: ["a"], correct: 0 });
    await publish([{ uid: "diff-pack", data: edited }]);
    await markSearchDirty(env, [CATEGORY], Date.now());

    const counter = countingDb(env.DB);
    const result = await refreshCategory({ ...env, DB: counter.db }, CATEGORY);
    expect(result.complete).toBe(true);
    expect(counter.written()).toBeLessThan(80);

    const rows = (await env.DB.prepare("SELECT id, doc_key FROM search_docs").all<any>()).results ?? [];
    expect(rows).toHaveLength(60);
    for (const row of rows) {
      if (row.doc_key.includes("p0q-new") || row.doc_key.includes("p0q7")) continue;
      expect(row.id).toBe(idsBefore.get(row.doc_key));
    }
    expect(rows.some((r: any) => r.doc_key.endsWith(":p0q59"))).toBe(false);

    const outcome = await searchContent(env, { query: "zebrafish" });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.page.total).toBe(2);
  }, 30_000);

  it("shares one write cap across every dirty category in a sweep", async () => {
    await publish([{ uid: "sweep-qbank", data: packData(0, 100) }]);
    await publish(
      [{ uid: "sweep-cards", data: { cards: Array.from({ length: 100 }, (_, i) => ({ id: `c${i}`, front: `Card ${i} about rate control`, back: "x" })) } }],
      "flashcard",
    );
    await markSearchDirty(env, ["qbank", "flashcard"], Date.now());

    const cap = 800;
    const counter = countingDb(env.DB);
    const ledger: OpLedger = { used: 0, cap: 900, rowsWritten: 0, rowsWriteCap: cap };
    const results = await refreshDirtyCategories({ ...env, DB: counter.db }, { ledger });
    expect(results.length).toBe(2);
    expect(counter.written()).toBeLessThanOrEqual(cap + 8);
    expect(ledger.rowsWritten).toBeLessThanOrEqual(cap + 8);
    // Whatever did not finish stays dirty for the next sweep; nothing claims
    // a completion it did not reach.
    for (const result of results) {
      const state = await stateRow(result.category);
      expect(state.dirty).toBe(result.complete ? 0 : 1);
    }
  }, 30_000);

  it("deletes no orphans once a shared ledger is spent, in any later category", async () => {
    // Orphan documents waiting in two categories: qbank's manifest is gone
    // (the missing-manifest path) and flashcard's manifest lists no packs
    // (the reconcile path). Both delete through the same budget check.
    await publish([{ uid: "orphan-qbank", data: packData(0, 60) }]);
    await publish(
      [{ uid: "orphan-cards", data: { cards: Array.from({ length: 60 }, (_, i) => ({ id: `c${i}`, front: `Card ${i} about rate control`, back: "x" })) } }],
      "flashcard",
    );
    expect((await refreshCategory(env, CATEGORY)).complete).toBe(true);
    expect((await refreshCategory(env, "flashcard")).complete).toBe(true);
    const docCount = async (category: string) =>
      Number((await env.DB.prepare("SELECT COUNT(*) AS n FROM search_docs WHERE category = ?").bind(category).first<any>())?.n ?? 0);
    expect(await docCount(CATEGORY)).toBe(60);
    expect(await docCount("flashcard")).toBe(60);

    await env.CONTENT.delete(MANIFEST_KEY);
    await publish([], "flashcard");
    await markSearchDirty(env, [CATEGORY, "flashcard"], Date.now());

    // The shared ledger arrives already spent by an earlier category in the
    // same pass — the admin reindex shape, where each later category's
    // write wall sits one row past what the pass has written. The orphan
    // delete must defer in EVERY later category: measuring "has this pass
    // written anything" from the category's own start let each one delete
    // a 40-document batch past the cap.
    const cap = 800;
    const ledger: OpLedger = { used: 0, cap: 900, rowsWritten: cap, rowsWriteCap: cap };
    for (const category of [CATEGORY, "flashcard"]) {
      const result = await refreshCategory(env, category, { ledger, writeWall: (ledger.rowsWritten ?? 0) + 1 });
      expect(result.complete).toBe(false);
      expect(result.deletedPacks).toBe(0);
      expect(await docCount(category)).toBe(60);
      const state = await stateRow(category);
      expect(state.dirty).toBe(1);
    }
    // Nothing past the cap but the two state rows recording the deferral.
    expect(ledger.rowsWritten).toBeLessThanOrEqual(cap + 8);
  }, 30_000);

  it("still deletes one batch on a fresh pass whose cap is smaller than a batch", async () => {
    // The progress guarantee the budget check exists for: a pass that has
    // written nothing at all must move, or a cap smaller than one batch
    // would leave the orphans dirty forever.
    await publish([{ uid: "fresh-orphan", data: packData(0, 60) }]);
    expect((await refreshCategory(env, CATEGORY)).complete).toBe(true);
    await env.CONTENT.delete(MANIFEST_KEY);
    await markSearchDirty(env, [CATEGORY], Date.now());

    const ledger: OpLedger = { used: 0, cap: 900, rowsWritten: 0, rowsWriteCap: 1 };
    const result = await refreshCategory(env, CATEGORY, { ledger });
    expect(result.complete).toBe(false);
    expect(result.deletedPacks).toBe(1);
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM search_docs WHERE category = ?").bind(CATEGORY).first<any>();
    expect(Number(row?.n ?? 0)).toBe(20);
    const state = await stateRow();
    expect(state.dirty).toBe(1);
  }, 30_000);
});

describe("the daily search-refresh cap", () => {
  const DAY_MS = Date.UTC(2026, 11, 25, 6, 0, 0);
  const dailyCap = FREE_LIMITS.searchRowsWrittenPerDay;

  async function seedDailyUsed(used: number, atMs: number) {
    await env.DB.prepare("INSERT OR REPLACE INTO daily_counters (name, day, n) VALUES (?, ?, ?)")
      .bind(SEARCH_REFRESH_DAILY_COUNTER, utcDateString(atMs), used).run();
  }
  async function dailyUsed(atMs: number) {
    const row = await env.DB.prepare("SELECT n FROM daily_counters WHERE name = ? AND day = ?")
      .bind(SEARCH_REFRESH_DAILY_COUNTER, utcDateString(atMs)).first<any>();
    return Number(row?.n ?? 0);
  }

  it("stops untouched when the day is spent, stays dirty, and resumes tomorrow", async () => {
    await publish([{ uid: "daily-pack", data: packData(0, 60) }]);
    await markSearchDirty(env, [CATEGORY], DAY_MS);
    await seedDailyUsed(dailyCap, DAY_MS);

    const blocked = await refreshCategory(env, CATEGORY, { nowMs: DAY_MS });
    expect(blocked.complete).toBe(false);
    expect(blocked.error).toBe("daily_budget");
    expect(blocked.rowsWritten).toBe(0);
    // Untouched, not half-claimed: still dirty, nothing indexed, and the
    // counter was not charged for a pass that never ran.
    const state = await stateRow();
    expect(state.dirty).toBe(1);
    expect(state.doc_count).toBe(0);
    expect(await dailyUsed(DAY_MS)).toBe(dailyCap);

    // Tomorrow is a new counter row: the same dirty category resumes from
    // the delta and completes, charging tomorrow's counter its real rows.
    const tomorrow = DAY_MS + 24 * 60 * 60 * 1000;
    const resumed = await refreshCategory(env, CATEGORY, { nowMs: tomorrow });
    expect(resumed.complete).toBe(true);
    expect(resumed.rowsWritten).toBeGreaterThan(0);
    const after = await stateRow();
    expect(after.dirty).toBe(0);
    expect(after.doc_count).toBe(60);
    expect(await dailyUsed(tomorrow)).toBe(resumed.rowsWritten);
    expect(await dailyUsed(DAY_MS)).toBe(dailyCap);
  }, 30_000);

  it("folds what is left of the day into the pass wall, not the whole per-pass cap", async () => {
    await publish([{ uid: "daily-remainder-pack", data: packData(0, 100) }]);
    await markSearchDirty(env, [CATEGORY], DAY_MS);
    // 300 rows of today left: far under the 3,000 per-pass cap, so a pass
    // bounded only per-pass would index all 100 documents (~500 rows).
    await seedDailyUsed(dailyCap - 300, DAY_MS);

    const result = await refreshCategory(env, CATEGORY, { nowMs: DAY_MS });
    expect(result.complete).toBe(false);
    expect(result.rowsWritten).toBeGreaterThan(0);
    expect(result.rowsWritten).toBeLessThanOrEqual(300 + 8);
    const state = await stateRow();
    expect(state.dirty).toBe(1);
    expect(state.doc_count).toBeGreaterThan(0);
    expect(state.doc_count).toBeLessThan(100);
    // Charged the real rows, so the day now reads spent to within slack.
    expect(await dailyUsed(DAY_MS)).toBe(dailyCap - 300 + result.rowsWritten);
  }, 30_000);

  it("shares one per-pass ledger across cohorts in a cron run", async () => {
    // The cron shape exactly: each cohort's content under its tenant prefix,
    // each with a dirty qbank slice big enough to spend the whole cap alone.
    for (const cohort of ["cohort-a", "cohort-b"]) {
      const uid = `${cohort}-pack`;
      await env.CONTENT.put(
        `tenants/${cohort}/content-manifests/${CATEGORY}/manifest.json`,
        JSON.stringify({ type: CATEGORY, version: 1, items: [{ uid, title: uid, type: "quiz", path: `${uid}/`, files: ["questions.json"], images: [], items: [] }] }),
      );
      await env.CONTENT.put(`tenants/${cohort}/content-files/${CATEGORY}/${uid}/questions.json`, JSON.stringify(packData(0, 100)));
      await env.DB.prepare(
        "INSERT INTO search_state (cohort_id, semester_id, category, indexed_at, doc_count, dirty) VALUES (?, '', ?, NULL, 0, 1)",
      ).bind(cohort, CATEGORY).run();
    }

    const cap = 800;
    // An odd hour, so the rotation puts cohort-b at the head of the queue:
    // the shared cap must hold whichever cohort goes first.
    let scheduledMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    if (Math.floor(scheduledMs / 3_600_000) % 2 === 0) scheduledMs += 3_600_000;
    const swept = await refreshSearchAndScheduledForCohorts(
      { ...env, SEARCH_ROWS_WRITTEN_PER_PASS: String(cap) } as any,
      ["cohort-a", "cohort-b"],
      scheduledMs,
    );
    expect(swept[0].cohort).toBe("cohort-b");
    const results = swept.flatMap((entry) => entry.results);
    expect(results).toHaveLength(2);
    // One ledger for the run: the two cohorts together stay inside the
    // per-pass cap (plus a state row of slack each), where a fresh ledger
    // per cohort billed the cap twice.
    const totalWritten = results.reduce((n, r) => n + r.rowsWritten, 0);
    expect(totalWritten).toBeGreaterThan(0);
    expect(totalWritten).toBeLessThanOrEqual(cap + 16);
    expect(results.some((r) => !r.complete)).toBe(true);
    // And the daily counter was charged the same real total, once.
    expect(await dailyUsed(scheduledMs)).toBe(totalWritten);
  }, 30_000);
});
