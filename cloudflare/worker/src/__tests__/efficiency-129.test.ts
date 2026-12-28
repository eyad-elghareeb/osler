/**
 * Efficiency round 129: every sync PUT paid a sequential round trip
 * before its parallel reads could start — the `__quota__` snapshot row
 * alone, then the size scan beside the document batch (3 read
 * statements, 2 sequential hops). The quota row and the size scan now
 * ride one statement (`readSyncPushBaseline`), so the push baseline is
 * 2 statements in 1 hop however many kinds the push carries.
 *
 * The cross-kind quota fence keeps its proof: one statement reads one
 * snapshot, so a concurrent commit either lands before it (its bytes
 * are in the scan, its token is the one read) or after it (it
 * transitions the quota row and this push's CAS fails).
 *
 * Counted at the D1 boundary against a real D1, answers checked
 * identical to the two-statement read it replaces — including no quota
 * row yet, a zero token, a corrupt NULL token (present, reads as 0,
 * so no insert is prepended), and a corrupt `__quota__` document row
 * (stays a size row, never mistaken for the snapshot).
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { readSyncPushBaseline } from "../sync-store";

const seen: string[] = [];
const countingDb = {
  prepare(sql: string) {
    seen.push(sql.replace(/\s+/g, " "));
    const stmt: any = (env.DB as any).prepare(sql);
    const wrap = (s: any): any => ({
      bind: (...args: unknown[]) => wrap(s.bind(...args)),
      all: async () => s.all(),
      first: async () => s.first(),
      run: async () => s.run(),
    });
    return wrap(stmt);
  },
  batch: (statements: unknown[]) => (env.DB as any).batch(statements),
} as any;

beforeAll(async () => {
  const db = env.DB as any;
  for (const t of ["progress_documents", "sync_document_snapshots"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  // updated_at nullable here only so the corrupt-NULL-token case can be
  // seeded; the shard schema declares it NOT NULL.
  await db.prepare(
    `CREATE TABLE progress_documents (user_id TEXT NOT NULL, kind TEXT NOT NULL,
       payload TEXT NOT NULL DEFAULT '', compressed INTEGER NOT NULL DEFAULT 0,
       raw_bytes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0,
       record_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, kind))`,
  ).run();
  await db.prepare(
    `CREATE TABLE sync_document_snapshots (user_id TEXT NOT NULL, kind TEXT NOT NULL,
       updated_at INTEGER, PRIMARY KEY (user_id, kind))`,
  ).run();

  await db.prepare(
    `INSERT INTO progress_documents (user_id, kind, raw_bytes) VALUES
       ('eff129-a', 'tracker', 120),
       ('eff129-a', 'notes:1', 340),
       ('eff129-a', 'highlights', 56),
       ('eff129-b', 'tracker', 999),
       ('eff129-c', '__quota__', 77),
       ('eff129-c', 'tracker', 10)`,
  ).run();
  await db.prepare(
    `INSERT INTO sync_document_snapshots (user_id, kind, updated_at) VALUES
       ('eff129-a', '__quota__', 4242),
       ('eff129-a', 'tracker', 1111),
       ('eff129-b', '__quota__', 0),
       ('eff129-c', '__quota__', NULL)`,
  ).run();
});

/** The two-statement read the push ran before the fold. */
async function baseline(userId: string) {
  seen.length = 0;
  const quotaRow = await countingDb
    .prepare("SELECT updated_at FROM sync_document_snapshots WHERE user_id = ? AND kind = '__quota__'")
    .bind(userId)
    .first();
  const sizeRows = await countingDb
    .prepare("SELECT kind, raw_bytes FROM progress_documents WHERE user_id = ?")
    .bind(userId)
    .all();
  expect(seen).toHaveLength(2);
  return {
    quotaPresent: !!quotaRow,
    quotaExpected: Number(quotaRow?.updated_at) || 0,
    sizeRows: (sizeRows.results as Array<{ kind: string; raw_bytes: number }>).sort((x, y) =>
      x.kind.localeCompare(y.kind),
    ),
  };
}

/** The folded read, asserted to answer the baseline in one statement. */
async function foldedMatchesBaseline(userId: string) {
  const expected = await baseline(userId);
  seen.length = 0;
  const actual = await readSyncPushBaseline(countingDb, userId);
  expect(seen).toHaveLength(1);
  expect(actual.quotaPresent).toBe(expected.quotaPresent);
  expect(actual.quotaExpected).toBe(expected.quotaExpected);
  expect([...actual.sizeRows].sort((x, y) => x.kind.localeCompare(y.kind))).toEqual(
    expected.sizeRows,
  );
  return actual;
}

describe("efficiency-129: sync push baseline folds quota + size scan", () => {
  it("answers size rows and the quota token in one statement", async () => {
    const actual = await foldedMatchesBaseline("eff129-a");
    expect(actual.quotaPresent).toBe(true);
    expect(actual.quotaExpected).toBe(4242);
    // Segment and retired rows ride along; the per-kind snapshot does not.
    expect(actual.sizeRows).toHaveLength(3);
  });

  it("a zero token is present, not absent", async () => {
    const actual = await foldedMatchesBaseline("eff129-b");
    expect(actual.quotaPresent).toBe(true);
    expect(actual.quotaExpected).toBe(0);
  });

  it("no quota row and no documents yet", async () => {
    const actual = await foldedMatchesBaseline("eff129-fresh");
    expect(actual.quotaPresent).toBe(false);
    expect(actual.quotaExpected).toBe(0);
    expect(actual.sizeRows).toEqual([]);
  });

  it("a corrupt NULL token stays present-but-zero; a __quota__ document row stays a size row", async () => {
    const actual = await foldedMatchesBaseline("eff129-c");
    expect(actual.quotaPresent).toBe(true);
    expect(actual.quotaExpected).toBe(0);
    expect(actual.sizeRows).toContainEqual({ kind: "__quota__", raw_bytes: 77 });
  });
});
