/**
 * Efficiency round 130: the edit-events poll every student's client
 * runs on a timer paid a watermark scan on every poll and a second
 * sequential statement whenever anything had changed.
 *
 * `listContentEditEvents` read the MAX(id) watermark first and, when
 * it had moved, paid the row window as a second sequential
 * statement. The window now carries the watermark as a scalar
 * subquery over the same visible predicate, and an empty window
 * never evaluates it.
 *
 * Counted at the D1 boundary against a real D1: changed 2 statements
 * to 1 with no more rows read, unchanged stays 1 statement, and the
 * answers — events, latestId, unchanged —
 * are identical to the two-read baseline, including the 50-row
 * window cap (latestId past the window), another cohort's and
 * another semester's rows staying invisible, a cursor past the end,
 * and the pre-0060 table with no semester column.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { listContentEditEvents } from "../content-edit-events";

const seen: string[] = [];
let rowsRead = 0;
const countingDb = {
  prepare(sql: string) {
    seen.push(sql.replace(/\s+/g, " "));
    const stmt: any = (env.DB as any).prepare(sql);
    const wrap = (s: any): any => ({
      bind: (...args: unknown[]) => wrap(s.bind(...args)),
      all: async () => {
        const r = await s.all();
        rowsRead += Number(r.meta?.rows_read ?? 0);
        return r;
      },
      first: async () => {
        const r = await s.first();
        // first() answers the row alone; its rows_read rides meta on
        // the raw result only through all(), so the baseline below
        // reads its watermark through all() to keep the count honest.
        return r;
      },
      run: async () => s.run(),
    });
    return wrap(stmt);
  },
  batch: (statements: unknown[]) => (env.DB as any).batch(statements),
} as any;

const MAX_LIST = 50;

// Visible to a default/s1 reader: the batch-wide and s1 rows. Their
// ids are the seed order below; latestVisible is the last of them.
let latestVisible = 0;
let latestBatchWide = 0;

beforeAll(async () => {
  const db = env.DB as any;
  await db.prepare("DROP TABLE IF EXISTS content_edit_events").run();
  await db.prepare(
    `CREATE TABLE content_edit_events (
       id INTEGER PRIMARY KEY AUTOINCREMENT, pack_uid TEXT NOT NULL,
       pack_title TEXT NOT NULL, category TEXT NOT NULL,
       content_version TEXT NOT NULL, changes_json TEXT NOT NULL,
       changed_total INTEGER NOT NULL, created_at INTEGER NOT NULL,
       cohort_id TEXT NOT NULL DEFAULT 'default', semester_id TEXT)`,
  ).run();
  await db.prepare(
    "CREATE INDEX idx_content_edit_events_cohort ON content_edit_events(cohort_id, id)",
  ).run();
  await db.prepare(
    "CREATE INDEX idx_content_edit_events_scope ON content_edit_events(cohort_id, semester_id, id)",
  ).run();
  // 300 rows of another cohort, 300 of this cohort's other semester,
  // then 60 batch-wide and 60 s1 rows interleaved past them: the
  // visible feed is 120 of 720 rows.
  // 30 rows x 3 binds stays under D1's 100-variable ceiling.
  const insert = async (cohort: string, semester: string | null, n: number) => {
    for (let start = 0; start < n; start += 30) {
      const chunk = Math.min(30, n - start);
      await db.prepare(
        `INSERT INTO content_edit_events
           (pack_uid, pack_title, category, content_version, changes_json, changed_total, created_at, cohort_id, semester_id)
         VALUES ${Array.from({ length: chunk }, () => "(?, 'T', 'qbank', 'v1', '[]', 1, 1000, ?, ?)").join(", ")}`,
      ).bind(...Array.from({ length: chunk }, (_, i) => [`pack-${cohort}-${semester}-${start + i}`, cohort, semester]).flat()).run();
    }
  };
  await insert("other", null, 300);
  await insert("default", "s2", 300);
  for (let i = 0; i < 60; i += 1) {
    await insert("default", null, 1);
    latestBatchWide = 600 + i * 2 + 1;
    await insert("default", "s1", 1);
    latestVisible = 600 + i * 2 + 2;
  }
});

/** The two-read poll this round replaces, watermark through all() so
 *  its rows_read is counted at the same boundary. */
async function baseline(cohort: string, semester: string | null, since: number) {
  seen.length = 0;
  rowsRead = 0;
  const visible = semester ? "(semester_id IS NULL OR semester_id = ?)" : "semester_id IS NULL";
  const scopeBinds = semester ? [semester] : [];
  const maxRows = await countingDb
    .prepare(`SELECT MAX(id) AS id FROM content_edit_events WHERE cohort_id = ? AND ${visible}`)
    .bind(cohort, ...scopeBinds)
    .all();
  const max = maxRows.results?.[0] ?? null;
  const latestId = max?.id ?? since;
  if (latestId <= since) {
    return { answer: { events: [] as any[], latestId: since, unchanged: true }, statements: seen.length, rowsRead };
  }
  const rows = await countingDb
    .prepare(`SELECT * FROM content_edit_events WHERE id > ? AND cohort_id = ? AND ${visible} ORDER BY id ASC LIMIT ?`)
    .bind(since, cohort, ...scopeBinds, MAX_LIST)
    .all();
  return {
    answer: { events: rows.results ?? [], latestId, unchanged: false },
    statements: seen.length,
    rowsRead,
  };
}

async function folded(cohort: string, semester: string | null, since: number) {
  seen.length = 0;
  rowsRead = 0;
  const answer = await listContentEditEvents(
    { DB: countingDb, COHORT: cohort, SEMESTER: semester } as any,
    since,
  );
  return { answer, statements: seen.length, rowsRead };
}

describe("efficiency-130: edit-events watermark folds into the window", () => {
  it("a changed poll answers in one statement, identical to the two reads", async () => {
    const since = latestVisible - 10;
    const before = await baseline("default", "s1", since);
    const after = await folded("default", "s1", since);
    expect(before.statements).toBe(2);
    expect(after.statements).toBe(1);
    expect(after.answer).toEqual(before.answer);
    expect(after.answer?.latestId).toBe(latestVisible);
    expect(after.answer?.events.map((e: any) => e.id)).toEqual(
      Array.from({ length: 10 }, (_, i) => since + 1 + i),
    );
    // The watermark scaffolding never reaches the answer.
    expect(after.answer?.events[0]).not.toHaveProperty("__latest_id");
    expect(after.rowsRead).toBeLessThanOrEqual(before.rowsRead);
  });

  it("the unchanged poll stays one statement and reads no more rows", async () => {
    const before = await baseline("default", "s1", latestVisible);
    const after = await folded("default", "s1", latestVisible);
    expect(before.statements).toBe(1);
    expect(after.statements).toBe(1);
    expect(after.answer).toEqual(before.answer);
    expect(after.answer).toEqual({ events: [], latestId: latestVisible, unchanged: true });
    expect(after.rowsRead).toBeLessThanOrEqual(before.rowsRead);
  });

  it("the window cap still reports the watermark past the window", async () => {
    const before = await baseline("default", "s1", 0);
    const after = await folded("default", "s1", 0);
    expect(after.statements).toBe(1);
    expect(after.answer).toEqual(before.answer);
    expect(after.answer?.events).toHaveLength(MAX_LIST);
    expect(after.answer?.latestId).toBe(latestVisible);
  });

  it("a reader with no semester sees batch-wide only, in one statement", async () => {
    const before = await baseline("default", null, latestBatchWide - 4);
    const after = await folded("default", null, latestBatchWide - 4);
    expect(before.statements).toBe(2);
    expect(after.statements).toBe(1);
    expect(after.answer).toEqual(before.answer);
    expect(after.answer?.latestId).toBe(latestBatchWide);
    expect(after.answer?.events.every((e: any) => e.semester_id === null)).toBe(true);
  });

  it("another cohort's feed and a cursor past the end answer unchanged", async () => {
    const other = await folded("other", null, 300);
    expect(other.statements).toBe(1);
    expect(other.answer).toEqual({ events: [], latestId: 300, unchanged: true });
    const past = await folded("default", "s1", latestVisible + 5000);
    expect(past.statements).toBe(1);
    expect(past.answer).toEqual({ events: [], latestId: latestVisible + 5000, unchanged: true });
  });

  it("a pre-0060 table with no semester column folds the same way", async () => {
    const db = env.DB as any;
    await db.prepare("DROP TABLE IF EXISTS content_edit_events").run();
    await db.prepare(
      `CREATE TABLE content_edit_events (
         id INTEGER PRIMARY KEY AUTOINCREMENT, pack_uid TEXT NOT NULL,
         pack_title TEXT NOT NULL, category TEXT NOT NULL,
         content_version TEXT NOT NULL, changes_json TEXT NOT NULL,
         changed_total INTEGER NOT NULL, created_at INTEGER NOT NULL,
         cohort_id TEXT NOT NULL DEFAULT 'default')`,
    ).run();
    await db.prepare(
      "CREATE INDEX idx_content_edit_events_cohort ON content_edit_events(cohort_id, id)",
    ).run();
    for (let i = 0; i < 5; i += 1) {
      await db.prepare(
        "INSERT INTO content_edit_events (pack_uid, pack_title, category, content_version, changes_json, changed_total, created_at, cohort_id) VALUES (?, 'T', 'qbank', 'v1', '[]', 1, 1000, 'default')",
      ).bind(`pack-${i}`).run();
    }
    const changed = await folded("default", "s1", 2);
    // The folded statement naming semester_id fails, the pre-0060
    // fold answers: two statements on a half-migrated instance,
    // exactly what the two reads paid there.
    expect(changed.statements).toBe(2);
    expect(changed.answer?.unchanged).toBe(false);
    expect(changed.answer?.latestId).toBe(5);
    expect(changed.answer?.events.map((e: any) => e.id)).toEqual([3, 4, 5]);
    expect(changed.answer?.events[0]).not.toHaveProperty("__latest_id");
    const unchanged = await folded("default", "s1", 5);
    expect(unchanged.answer).toEqual({ events: [], latestId: 5, unchanged: true });
  });

  it("a missing table still answers null", async () => {
    await (env.DB as any).prepare("DROP TABLE IF EXISTS content_edit_events").run();
    const answer = await listContentEditEvents(
      { DB: countingDb, COHORT: "default", SEMESTER: "s1" } as any,
      0,
    );
    expect(answer).toBeNull();
  });
});
