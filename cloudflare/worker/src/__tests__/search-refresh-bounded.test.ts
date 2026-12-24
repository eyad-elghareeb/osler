import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { clearPublishedCache, ensureSearchSchema, markSearchDirty, refreshCategory, refreshDirtyCategories, searchContent } from "../search-index";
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
});
