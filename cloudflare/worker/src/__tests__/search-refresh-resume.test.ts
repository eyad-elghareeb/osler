import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { clearPublishedCache, ensureSearchSchema, markSearchDirty, refreshCategory, searchContent, SEARCH_REFRESH_DAILY_COUNTER } from "../search-index";
import type { OpLedger } from "../backfill-scope";

/**
 * A dirty slice must resume where the last pass stopped, not re-diff the
 * whole category every round.
 *
 * The shape this pins: a category too big for one pass (write cap or op
 * wall) stays dirty for several hourly rounds. Before per-pack progress
 * was persisted, every round re-read every pack body from R2 and re-ran
 * the per-pack document diff — a SELECT of every already-indexed document
 * plus its FTS row — for packs that were already fully synced, just to
 * discover they were unchanged. The writes were already delta-only; the
 * reads were not, and the op wall meant a >~31-pack category spent each
 * round re-reading its head.
 *
 * Measured at the D1/R2 boundary: `meta.rows_read` + `meta.rows_written`
 * summed over every statement the refresh runs, and pack-body gets.
 */

const CATEGORY = "qbank";
const MANIFEST_KEY = `content-manifests/${CATEGORY}/manifest.json`;

function countingDb(db: D1Database) {
  const real = new WeakMap<object, unknown>();
  let rowsRead = 0;
  let rowsWritten = 0;
  const count = (result: any) => {
    rowsRead += Number(result?.meta?.rows_read ?? 0);
    rowsWritten += Number(result?.meta?.rows_written ?? 0);
    return result;
  };
  const wrapBound = (bound: any) => {
    const wrapped = {
      async first(...args: any[]) { return count(await bound.first(...args)); },
      async all(...args: any[]) { return count(await bound.all(...args)); },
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
        async first(...args: any[]) { return count(await statement.first(...args)); },
        async all(...args: any[]) { return count(await statement.all(...args)); },
        async run(...args: any[]) { return count(await statement.run(...args)); },
      };
    },
    async batch(statements: any[]) {
      const results = await db.batch(statements.map((s) => (real.get(s) as any) ?? s));
      for (const result of results as any[]) count(result);
      return results;
    },
  };
  return { db: wrappedDb as unknown as D1Database, read: () => rowsRead, written: () => rowsWritten };
}

function countingContent(content: any) {
  let packReads = 0;
  const wrapped = {
    async get(key: string) {
      if (key.startsWith(`content-files/${CATEGORY}/`) && key.endsWith("questions.json")) packReads += 1;
      return content.get(key);
    },
    async put(key: string, value: any, opts?: any) { return content.put(key, value, opts); },
    async delete(key: string) { return content.delete(key); },
  };
  return { content: wrapped, packReads: () => packReads };
}

function packData(packIndex: number, count: number) {
  return {
    type: "questions",
    questions: Array.from({ length: count }, (_, i) => ({
      id: `p${packIndex}q${i}`,
      qid: packIndex * 1000 + i + 1,
      question: `Question ${i} in pack ${packIndex} about heart failure management`,
      options: ["alpha", "beta"],
      correct: 0,
      explanation: `Explanation ${i} mentioning diuretics`,
    })),
  };
}

async function publish(packCount: number, docsPerPack: number, version = 1) {
  const items = Array.from({ length: packCount }, (_, i) => ({
    uid: `resume-pack-${i}`,
    title: `Pack ${i}`,
    type: "quiz",
    path: `resume-pack-${i}/`,
    files: ["questions.json"],
    images: [],
    items: [],
  }));
  await env.CONTENT.put(MANIFEST_KEY, JSON.stringify({ type: CATEGORY, version, items }));
  for (let i = 0; i < packCount; i++) {
    await env.CONTENT.put(`content-files/${CATEGORY}/resume-pack-${i}/questions.json`, JSON.stringify(packData(i, docsPerPack)));
  }
}

async function reset() {
  await ensureSearchSchema(env.DB);
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS daily_counters (name TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (name, day))",
  ).run();
  await env.DB.prepare("DELETE FROM daily_counters WHERE name = ?").bind(SEARCH_REFRESH_DAILY_COUNTER).run();
  for (const table of ["search_fts", "search_docs", "search_state", "search_refresh_progress"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run().catch(() => {});
  }
  await env.CONTENT.delete(MANIFEST_KEY);
}

beforeEach(async () => {
  await reset();
  clearPublishedCache();
});

async function sweepUntilComplete(ledgerFor: () => OpLedger, maxPasses = 40) {
  const totals = { passes: 0, rowsRead: 0, rowsWritten: 0, packReads: 0, perPass: [] as any[] };
  let result: any = null;
  while (totals.passes < maxPasses) {
    const counter = countingDb(env.DB);
    const content = countingContent(env.CONTENT);
    result = await refreshCategory({ ...env, DB: counter.db, CONTENT: content.content }, CATEGORY, { ledger: ledgerFor() });
    totals.passes += 1;
    totals.rowsRead += counter.read();
    totals.rowsWritten += counter.written();
    totals.packReads += content.packReads();
    totals.perPass.push({ complete: result.complete, read: counter.read(), written: counter.written(), packReads: content.packReads(), documents: result.documents, refs: result.refs });
    if (result.complete) break;
  }
  return { result, totals };
}

describe("search refresh resume progress", () => {
  it("write-cap-bound sweep: later rounds skip packs already synced", async () => {
    await publish(20, 100);
    await markSearchDirty(env, [CATEGORY], Date.now());
    const { result, totals } = await sweepUntilComplete(() => ({ used: 0, cap: 900, rowsWritten: 0, rowsWriteCap: 800 }));
    expect(result.complete).toBe(true);
    // Before persisted progress this sweep measured 24,231 rows read and
    // 130 pack-body reads (every round re-diffed every pack it had already
    // synced); after, 3,831 rows read and 30 pack reads — each pack once,
    // plus a re-read of the one pack each round's cap stopped inside. The
    // write side pays one progress row per pack for that.
    expect(totals.rowsRead).toBeLessThan(6_000);
    expect(totals.packReads).toBeLessThanOrEqual(35);
    expect(totals.rowsWritten).toBeLessThan(8_300);
    // No round after the first re-reads the packs behind it: at most the
    // pack the cap stopped inside plus the next ones it reaches.
    for (const pass of totals.perPass.slice(1)) expect(pass.packReads).toBeLessThanOrEqual(3);
    // Progress is cleared by the completing pass, so the next dirty mark
    // diffs in full instead of trusting a stale skip.
    const progressRows = await env.DB.prepare("SELECT COUNT(*) AS n FROM search_refresh_progress").first<any>();
    expect(Number(progressRows?.n ?? 0)).toBe(0);
    const state = await env.DB.prepare("SELECT doc_count, dirty FROM search_state WHERE category = ?").bind(CATEGORY).first<any>();
    expect(state.doc_count).toBe(2000);
    expect(state.dirty).toBe(0);
    const outcome = await searchContent(env, { query: "heart failure management" });
    expect(outcome.ok).toBe(true);
    // All 2,000 docs match, but search bounds its candidate pool (#650):
    // total is the pool size as a flagged lower bound, not an exact count
    // bought by scanning every match. doc_count above stays exact.
    if (outcome.ok) {
      expect(outcome.page.total).toBe(500);
      expect(outcome.page.totalCapped).toBe(true);
    }
    // The qid index written by the completing pass names every pack, not
    // just the tail that pass happened to read.
    const qid = await env.CONTENT.get(`content-files/${CATEGORY}/qid-index.json`);
    const index = JSON.parse(await qid!.text());
    expect(index.entries["1"]).toBeTruthy();
    expect(index.entries["19001"]).toBeTruthy();
  }, 60_000);

  it("op-wall-bound sweep: rounds advance instead of re-reading the head", async () => {
    await publish(60, 10);
    await markSearchDirty(env, [CATEGORY], Date.now());
    // Op cap 40, reserve 8: ~31 pack reads per pass, the free-plan shape.
    const { result, totals } = await sweepUntilComplete(() => ({ used: 0, cap: 40, rowsWritten: 0, rowsWriteCap: 100_000 }));
    expect(result.complete).toBe(true);
    // Before persisted progress, rounds inside one hour re-read the same
    // head 31 packs every time (1,240 pack reads over 40 passes, still
    // incomplete; hourly rotation converged only over hours). After, each
    // pack is read exactly once and the sweep completes in two rounds.
    expect(totals.passes).toBe(2);
    expect(totals.packReads).toBe(60);
    expect(totals.rowsRead).toBeLessThan(1_500);
    const state = await env.DB.prepare("SELECT doc_count, dirty FROM search_state WHERE category = ?").bind(CATEGORY).first<any>();
    expect(state.doc_count).toBe(600);
    expect(state.dirty).toBe(0);
  }, 60_000);

  it("a publish mid-sweep invalidates progress and the edit is indexed", async () => {
    await publish(6, 50);
    await markSearchDirty(env, [CATEGORY], Date.now());
    const partial = await refreshCategory(env, CATEGORY, { ledger: { used: 0, cap: 900, rowsWritten: 0, rowsWriteCap: 800 } });
    expect(partial.complete).toBe(false);

    // The first pack — already synced and recorded done — is edited and
    // republished. Every publish bumps the manifest version, so the stored
    // progress no longer matches and the pack is diffed again instead of
    // skipped with its old text.
    await publish(6, 50, 2);
    const edited = packData(0, 50);
    (edited.questions[0] as any).question = "A wholly new stem about zebrafish cardiology";
    await env.CONTENT.put(`content-files/${CATEGORY}/resume-pack-0/questions.json`, JSON.stringify(edited));
    await markSearchDirty(env, [CATEGORY], Date.now());

    const { result } = await sweepUntilComplete(() => ({ used: 0, cap: 900, rowsWritten: 0, rowsWriteCap: 800 }));
    expect(result.complete).toBe(true);
    const outcome = await searchContent(env, { query: "zebrafish" });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.page.total).toBe(1);
    const state = await env.DB.prepare("SELECT doc_count, dirty FROM search_state WHERE category = ?").bind(CATEGORY).first<any>();
    expect(state.doc_count).toBe(300);
    expect(state.dirty).toBe(0);
  }, 60_000);

  it("progress is per slice: one cohort's done packs do not skip another's", async () => {
    await publish(6, 50);
    const cohortA = { ...env, COHORT: "cohort-a" };
    const cohortB = { ...env, COHORT: "cohort-b" };
    await markSearchDirty(cohortA, [CATEGORY], Date.now());
    await markSearchDirty(cohortB, [CATEGORY], Date.now());

    const partialA = await refreshCategory(cohortA, CATEGORY, { ledger: { used: 0, cap: 900, rowsWritten: 0, rowsWriteCap: 800 } });
    expect(partialA.complete).toBe(false);
    expect(partialA.documents).toBeGreaterThan(0);

    // Cohort B has synced nothing: its first round must read packs and
    // write documents, not inherit cohort A's skips.
    const content = countingContent(env.CONTENT);
    const partialB = await refreshCategory({ ...cohortB, CONTENT: content.content }, CATEGORY, {
      ledger: { used: 0, cap: 900, rowsWritten: 0, rowsWriteCap: 800 },
    });
    expect(partialB.complete).toBe(false);
    expect(content.packReads()).toBeGreaterThan(0);
    expect(partialB.rowsWritten).toBeGreaterThan(0);

    for (const cohortEnv of [cohortA, cohortB]) {
      let result: any = null;
      for (let pass = 0; pass < 10 && !result?.complete; pass++) {
        result = await refreshCategory(cohortEnv, CATEGORY, { ledger: { used: 0, cap: 900, rowsWritten: 0, rowsWriteCap: 800 } });
      }
      expect(result.complete).toBe(true);
      expect(result.documents).toBe(300);
    }
    const counts = await env.DB.prepare(
      "SELECT cohort_id, COUNT(*) AS n FROM search_docs GROUP BY cohort_id ORDER BY cohort_id",
    ).all<any>();
    expect((counts.results ?? []).map((r: any) => [r.cohort_id, Number(r.n)])).toEqual([
      ["cohort-a", 300],
      ["cohort-b", 300],
    ]);
  }, 60_000);

  it("without the progress table the refresh still completes the old way", async () => {
    await publish(4, 50);
    await markSearchDirty(env, [CATEGORY], Date.now());
    // Migration 0064 unapplied on a live instance: no table, no resume,
    // but also no failure — rounds diff in full as they did before.
    await env.DB.prepare("DROP TABLE search_refresh_progress").run();
    try {
      const { result } = await sweepUntilComplete(() => ({ used: 0, cap: 900, rowsWritten: 0, rowsWriteCap: 800 }));
      expect(result.complete).toBe(true);
      const state = await env.DB.prepare("SELECT doc_count, dirty FROM search_state WHERE category = ?").bind(CATEGORY).first<any>();
      expect(state.doc_count).toBe(200);
      expect(state.dirty).toBe(0);
    } finally {
      await ensureSearchSchema(env.DB);
    }
  }, 60_000);
});
