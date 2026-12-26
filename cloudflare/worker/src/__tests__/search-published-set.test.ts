import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ensureSearchSchema, syncPublishedState } from "../search-index";

/**
 * The manifest-write withdrawal check, without the slice scan.
 *
 * syncPublishedState used to find withdrawn packs with
 * `SELECT DISTINCT pack_uid FROM search_docs ...` on every manifest
 * write, billing rows_read = the category's document count (~7,812 on
 * the trial shape) per publish. Migration 0058 stores the previous
 * published set on search_state, so withdrawals are an in-memory
 * difference. These tests measure at the D1 boundary: the first sync
 * (no stored set) establishes the truth once — by skip-scan over the
 * packs, not a scan of their documents — and every sync after it
 * reads the one state row, and a withdrawal still deletes the pack's
 * documents immediately.
 */

const CATEGORY = "qbank";
const DOCS_PER_PACK = 100;
const PACKS = ["pack-a", "pack-b", "pack-c"];

async function seedDocs() {
  await ensureSearchSchema(env.DB);
  for (const table of ["search_fts", "search_docs", "search_state"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run().catch(() => {});
  }
  const statements = [];
  for (const pack of PACKS) {
    for (let i = 0; i < DOCS_PER_PACK; i += 1) {
      statements.push(env.DB.prepare(
        `INSERT INTO search_docs (doc_key, kind, category, cohort_id, semester_id, pack_uid, pack_title, item_id, title, title_fold, snippet, updated_at)
         VALUES (?, 'question', ?, 'default', NULL, ?, ?, ?, 't', 't', 's', 1)`,
      ).bind(`${pack}:${i}`, CATEGORY, pack, pack, `q${i}`));
    }
  }
  for (let i = 0; i < statements.length; i += 50) {
    await env.DB.batch(statements.slice(i, i + 50));
  }
}

/** Wrap the real D1, summing meta.rows_read and remembering every SQL. */
function meteredDb() {
  const real = env.DB as D1Database;
  const meter = { rowsRead: 0, sql: [] as string[] };
  const realOf = new WeakMap<object, unknown>();
  const wrap = (stmt: any, sql: string): any => {
    const wrapped: any = {
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    all: async () => {
      const out = await stmt.all();
      meter.rowsRead += Number(out?.meta?.rows_read ?? 0);
      return out;
    },
    first: async () => {
      const out = await stmt.first();
      return out;
    },
    run: async () => {
      const out = await stmt.run();
      meter.rowsRead += Number(out?.meta?.rows_read ?? 0);
      return out;
    },
    };
    realOf.set(wrapped, stmt);
    return wrapped;
  };
  const db = {
    prepare: (sql: string) => {
      meter.sql.push(sql);
      return wrap(real.prepare(sql), sql);
    },
    batch: (list: unknown[]) => real.batch(list.map((stmt) => realOf.get(stmt as object) ?? stmt) as any),
  };
  return { db: db as any, meter };
}

const docCount = async (pack: string) => {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM search_docs WHERE pack_uid = ?").bind(pack).first<{ n: number }>();
  return Number(row?.n ?? 0);
};

beforeEach(seedDocs);

describe("syncPublishedState with a stored published set", () => {
  it("establishes the set with one skip-scan, then diffs in memory", async () => {
    const first = meteredDb();
    await syncPublishedState({ DB: first.db, CONTENT: env.CONTENT }, CATEGORY, PACKS, "1", Date.now());
    // The establishing sync asks the index which packs exist: a
    // skip-scan, so rows_read is the pack count (plus the schema
    // probe), not the 300 documents behind them.
    expect(first.meter.sql.some((sql) => sql.includes("MIN(pack_uid)"))).toBe(true);
    expect(first.meter.rowsRead).toBeLessThan(25);

    const second = meteredDb();
    const result = await syncPublishedState(
      { DB: second.db, CONTENT: env.CONTENT },
      CATEGORY,
      ["pack-a", "pack-c"],
      "2",
      Date.now(),
    );
    // Withdrawal still lands immediately...
    expect(result.deletedPacks).toBe(1);
    expect(await docCount("pack-b")).toBe(0);
    expect(await docCount("pack-a")).toBe(DOCS_PER_PACK);
    // ...without asking the index at all: no skip-scan, and rows_read is
    // the withdrawn pack's own document ids plus the schema probe (the
    // wrapper is a fresh handle, so the per-isolate probe re-runs), not 300.
    expect(second.meter.sql.some((sql) => sql.includes("MIN(pack_uid)"))).toBe(false);
    expect(second.meter.rowsRead).toBeLessThan(DOCS_PER_PACK + 25);
  });

  it("a no-change publish reads the state row and deletes nothing", async () => {
    await syncPublishedState(env, CATEGORY, PACKS, "1", Date.now());
    const metered = meteredDb();
    const result = await syncPublishedState({ DB: metered.db, CONTENT: env.CONTENT }, CATEGORY, PACKS, "2", Date.now());
    expect(result.deletedPacks).toBe(0);
    expect(metered.meter.sql.some((sql) => sql.includes("MIN(pack_uid)"))).toBe(false);
    expect(metered.meter.rowsRead).toBeLessThan(25);
    for (const pack of PACKS) expect(await docCount(pack)).toBe(DOCS_PER_PACK);
  });

  it("a corrupt stored set falls back to the skip-scan and re-records the truth", async () => {
    await syncPublishedState(env, CATEGORY, PACKS, "1", Date.now());
    await env.DB.prepare("UPDATE search_state SET published_uids = 'not json' WHERE category = ?").bind(CATEGORY).run();
    const metered = meteredDb();
    const result = await syncPublishedState(
      { DB: metered.db, CONTENT: env.CONTENT },
      CATEGORY,
      ["pack-a"],
      "2",
      Date.now(),
    );
    expect(metered.meter.sql.some((sql) => sql.includes("MIN(pack_uid)"))).toBe(true);
    expect(result.deletedPacks).toBe(2);
    expect(await docCount("pack-b")).toBe(0);
    expect(await docCount("pack-c")).toBe(0);
    const row = await env.DB.prepare("SELECT published_uids FROM search_state WHERE category = ?").bind(CATEGORY)
      .first<{ published_uids: string }>();
    expect(JSON.parse(row!.published_uids)).toEqual(["pack-a"]);
  });
});
