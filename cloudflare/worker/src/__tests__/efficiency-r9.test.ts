/**
 * Efficiency round 9 — search rows_read, exam/sync write aggregation.
 *
 * Measured before this round (8,000-document index, one category):
 *   rare term (3 matches)      32 rows_read
 *   medium term (497 matches)  2,519 rows_read
 *   common term (8,000)        40,034 rows_read — five per match, for a
 *                              20-row page, on every debounced keystroke
 * The window-function total and the bm25() expression each forced a full
 * walk of every match (bm25() alone: 24,001; COUNT(*) join: 16,001),
 * while FTS5's own `rank` column with a plain ORDER BY ... LIMIT is a
 * top-k walk: 40 rows_read for the same 20-row page. The candidate pool
 * is now bounded (500) and title boosts re-rank inside it; `total` is
 * exact whenever the pool did not fill, and a flagged lower bound when
 * it did. Sync pushes cost 5 rows_written per changed kind (21 for
 * three kinds) and an identical exam autosave still wrote its row —
 * the client cadences and the identical-blob guard below are the other
 * half of the round (client helpers pinned in
 * scripts/test-efficiency-r9.mjs).
 */
import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearPublishedCache, ensureSearchSchema, searchContent } from "../search-index";
import { gzipString } from "../sync-docs";

const db = (env as any).DB as D1Database;
const N = 2000;

function counting(stats: { rowsRead: number; rowsWritten: number; trips: number }) {
  const wrap = (stmt: any): any => ({
    __stmt: stmt,
    bind: (...a: unknown[]) => wrap(stmt.bind(...a)),
    first: async (...a: unknown[]) => { stats.trips += 1; return stmt.first(...a); },
    all: async () => {
      stats.trips += 1;
      const r = await stmt.all();
      stats.rowsRead += Number(r?.meta?.rows_read ?? 0);
      stats.rowsWritten += Number(r?.meta?.rows_written ?? 0);
      return r;
    },
    run: async () => {
      stats.trips += 1;
      const r = await stmt.run();
      stats.rowsRead += Number(r?.meta?.rows_read ?? 0);
      stats.rowsWritten += Number(r?.meta?.rows_written ?? 0);
      return r;
    },
    raw: async () => stmt.raw(),
  });
  return {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: async (stmts: any[]) => {
      stats.trips += 1;
      const r = await db.batch(stmts.map((s) => s.__stmt ?? s));
      for (const x of r as any[]) {
        stats.rowsRead += Number(x?.meta?.rows_read ?? 0);
        stats.rowsWritten += Number(x?.meta?.rows_written ?? 0);
      }
      return r;
    },
    exec: (sql: string) => db.exec(sql),
  } as unknown as D1Database;
}

const manifest = JSON.stringify({
  type: "qbank", version: 1,
  items: [{ uid: "pack-a", title: "A", type: "quiz", path: "a/", files: ["questions.json"], items: [] }],
});
const bucket = { get: async () => ({ size: manifest.length, etag: '"x"', text: async () => manifest }) };

async function search(q: string, limit = 20, offset = 0) {
  const stats = { rowsRead: 0, rowsWritten: 0, trips: 0 };
  const scoped = { DB: counting(stats), COHORT: "default", SEMESTER: "", CONTENT: bucket };
  const outcome: any = await searchContent(scoped as any, { query: q, limit, offset });
  return { outcome, stats };
}

describe("efficiency round 9: bounded search pool", () => {
  beforeAll(async () => {
    await ensureSearchSchema(db);
    for (const t of ["search_fts", "search_docs", "search_state"]) {
      await db.prepare(`DELETE FROM ${t}`).run().catch(() => {});
    }
    clearPublishedCache();
    for (let start = 1; start <= N; start += 500) {
      const stmts: any[] = [];
      for (let i = start; i < Math.min(start + 500, N + 1); i++) {
        const title = i === 1 ? "potassium" : i <= 4 ? `rareterm potassium case ${i}` : `potassium management case ${i}`;
        const body = `${title} patient treatment diagnosis clinical findings discussion`;
        stmts.push(db.prepare(
          `INSERT INTO search_docs (id, doc_key, kind, category, cohort_id, semester_id, pack_uid, pack_title,
             item_id, item_index, title, title_fold, snippet, updated_at)
           VALUES (?, ?, 'question', 'qbank', 'default', NULL, 'pack-a', 'A', ?, ?, ?, ?, ?, 1)`,
        ).bind(i, `r9-doc-${i}`, `q${i}`, i, title, title, body));
        stmts.push(db.prepare("INSERT INTO search_fts (rowid, title, body) VALUES (?, ?, ?)").bind(i, title, body));
      }
      await db.batch(stmts);
    }
    await db.prepare(
      `INSERT INTO search_state (cohort_id, semester_id, category, indexed_at, doc_count, dirty, content_version)
       VALUES ('default', '', 'qbank', 1, ?, 0, 'v1')`,
    ).bind(N).run();
  }, 120_000);

  afterAll(async () => {
    for (const t of ["search_fts", "search_docs", "search_state"]) {
      await db.prepare(`DELETE FROM ${t}`).run().catch(() => {});
    }
    clearPublishedCache();
  });

  it("a common term reads the pool, not every match", async () => {
    const { outcome, stats } = await search("potassium");
    expect(outcome.ok).toBe(true);
    expect(outcome.page.items).toHaveLength(20);
    // Exact-title boost still wins inside the pool.
    expect(outcome.page.items[0].title).toBe("potassium");
    // 2,000 matches used to cost ~10,000 rows_read (5 per match at
    // 8,000 docs). The pool walk is ~2 per candidate plus the page.
    expect(stats.rowsRead).toBeLessThan(1_500);
    // Total is a flagged lower bound once the pool fills.
    expect(outcome.page.totalCapped).toBe(true);
    expect(outcome.page.total).toBeGreaterThanOrEqual(500);
    expect(outcome.page.total).toBeLessThan(N);
  });

  it("a rare term keeps an exact total and stays cheap", async () => {
    const { outcome, stats } = await search("rareterm");
    expect(outcome.ok).toBe(true);
    expect(outcome.page.total).toBe(3);
    expect(outcome.page.totalCapped).toBe(false);
    expect(outcome.page.items).toHaveLength(3);
    expect(stats.rowsRead).toBeLessThan(100);
  });

  it("paging inside the pool returns disjoint pages", async () => {
    const first = await search("potassium", 20, 0);
    const second = await search("potassium", 20, 20);
    const ids = new Set(first.outcome.page.items.map((i: any) => i.itemId));
    for (const item of second.outcome.page.items) expect(ids.has(item.itemId)).toBe(false);
    expect(second.stats.rowsRead).toBeLessThan(1_500);
  });

  it("no match is still an exact zero, typo pass included", async () => {
    const { outcome } = await search("nonexistenttermzz");
    expect(outcome.ok).toBe(true);
    expect(outcome.page.total).toBe(0);
    expect(outcome.page.totalCapped).toBe(false);
  });
});

describe("efficiency round 9: identical exam autosave writes nothing", () => {
  it("gzip blobs are deterministic, so the identical-blob guard can fire", async () => {
    const text = JSON.stringify({ q1: 1, q2: 2 });
    expect(await gzipString(text)).toBe(await gzipString(text));
  });

  it("the guarded UPDATE bills 0 rows_written for an identical resend", async () => {
    await db.prepare("CREATE TABLE IF NOT EXISTS zz_r9_attempts (id TEXT PRIMARY KEY, answers TEXT, answers_compressed INTEGER)").run();
    await db.prepare("INSERT OR REPLACE INTO zz_r9_attempts VALUES ('a1', 'blob', 1)").run();
    const guarded: any = await db.prepare(
      "UPDATE zz_r9_attempts SET answers = ?, answers_compressed = ? WHERE id = ? AND (answers IS NOT ? OR answers_compressed IS NOT ?)",
    ).bind("blob", 1, "a1", "blob", 1).run();
    expect(guarded.meta.changes).toBe(0);
    expect(guarded.meta.rows_written).toBe(0);
    const changed: any = await db.prepare(
      "UPDATE zz_r9_attempts SET answers = ?, answers_compressed = ? WHERE id = ? AND (answers IS NOT ? OR answers_compressed IS NOT ?)",
    ).bind("blob2", 1, "a1", "blob2", 1).run();
    expect(changed.meta.changes).toBe(1);
    expect(changed.meta.rows_written).toBe(1);
    await db.prepare("DROP TABLE zz_r9_attempts").run();
  });
});
