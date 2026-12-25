import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { clearPublishedCache, ensureSearchSchema, markSearchDirty, refreshCategory, SEARCH_REFRESH_DAILY_COUNTER } from "../search-index";
import type { OpLedger } from "../backfill-scope";

/**
 * Draining an orphan backlog must not re-scan the backlog every round.
 *
 * When a pack is withdrawn but its documents survive (the publish-time
 * delete failed, or the manifest was edited directly in R2), the refresh
 * reconcile deletes them under the same write cap as everything else, so
 * a large orphan pack drains over several rounds. Each round used to
 * SELECT every remaining document id of the orphan pack just to delete
 * the first budget-sized slice — rows_read proportional to the backlog,
 * every round, on top of the reconcile GROUP BY scan.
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

function packData(packIndex: number, count: number) {
  return {
    type: "questions",
    questions: Array.from({ length: count }, (_, i) => ({
      id: `p${packIndex}q${i}`,
      question: `Question ${i} in pack ${packIndex} about heart failure management`,
      options: ["alpha", "beta"],
      correct: 0,
      explanation: `Explanation ${i} mentioning diuretics`,
    })),
  };
}

async function publish(packs: Array<{ uid: string; docs: number }>, version: number) {
  const items = packs.map((pack, i) => ({
    uid: pack.uid,
    title: `Pack ${i}`,
    type: "quiz",
    path: `${pack.uid}/`,
    files: ["questions.json"],
    images: [],
    items: [],
  }));
  await env.CONTENT.put(MANIFEST_KEY, JSON.stringify({ type: CATEGORY, version, items }));
  for (const [i, pack] of packs.entries()) {
    await env.CONTENT.put(`content-files/${CATEGORY}/${pack.uid}/questions.json`, JSON.stringify(packData(i, pack.docs)));
  }
}

beforeEach(async () => {
  await ensureSearchSchema(env.DB);
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS daily_counters (name TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (name, day))",
  ).run();
  await env.DB.prepare("DELETE FROM daily_counters WHERE name = ?").bind(SEARCH_REFRESH_DAILY_COUNTER).run();
  for (const table of ["search_fts", "search_docs", "search_state", "search_refresh_progress"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run().catch(() => {});
  }
  await env.CONTENT.delete(MANIFEST_KEY);
  clearPublishedCache();
});

describe("orphan backlog drain", () => {
  it("deletes a withdrawn pack under the cap without re-scanning it each round", async () => {
    await publish([{ uid: "keep-pack", docs: 10 }, { uid: "orphan-pack", docs: 500 }], 1);
    await markSearchDirty(env, [CATEGORY], Date.now());
    expect((await refreshCategory(env, CATEGORY)).complete).toBe(true);

    // The orphan pack leaves the manifest without the publish-time delete
    // running (direct R2 manifest edit): its 500 documents are the
    // reconcile's problem, drained under a 300-row write cap.
    await publish([{ uid: "keep-pack", docs: 10 }], 2);
    await markSearchDirty(env, [CATEGORY], Date.now());

    const totals = { passes: 0, rowsRead: 0, rowsWritten: 0, perPass: [] as any[] };
    let result: any = null;
    while (totals.passes < 20) {
      const counter = countingDb(env.DB);
      const ledger: OpLedger = { used: 0, cap: 900, rowsWritten: 0, rowsWriteCap: 300 };
      result = await refreshCategory({ ...env, DB: counter.db }, CATEGORY, { ledger });
      totals.passes += 1;
      totals.rowsRead += counter.read();
      totals.rowsWritten += counter.written();
      totals.perPass.push({ complete: result.complete, read: counter.read(), written: counter.written(), deletedPacks: result.deletedPacks });
      if (result.complete) break;
    }
    expect(result.complete).toBe(true);
    // Measured before the LIMIT: 3,727 rows read over the same 5 passes
    // (each round selected every remaining orphan id to delete ~100).
    // After: 2,731. What remains is mostly the reconcile GROUP BY scan
    // itself, once per round while the backlog drains.
    expect(totals.passes).toBe(5);
    expect(totals.rowsRead).toBeLessThan(3_000);
    expect(totals.rowsWritten).toBeLessThan(1_100);
    const docs = await env.DB.prepare("SELECT pack_uid, COUNT(*) AS n FROM search_docs GROUP BY pack_uid").all<any>();
    expect((docs.results ?? []).map((r: any) => [r.pack_uid, Number(r.n)])).toEqual([["keep-pack", 10]]);
    const state = await env.DB.prepare("SELECT doc_count, dirty FROM search_state WHERE category = ?").bind(CATEGORY).first<any>();
    expect(state.doc_count).toBe(10);
    expect(state.dirty).toBe(0);
  }, 60_000);
});
