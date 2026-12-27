import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ingestSessionItemStats, resetQuestionQualityCache, type ItemStatsDeps } from "../question-quality-ingest";

/**
 * Efficiency round: question-quality ingest statement folds, counted at
 * the D1 boundary on a real local D1.
 *
 * Before: every item sent an insert-or-ignore zero row plus a guarded
 * UPDATE — a steady-state 40-item session cost 82 statements (1 source
 * lookup + 80 counter statements + 1 source row) to write 41 rows, and
 * a 10-session push repeated that per session with one source INSERT
 * each. The backfill's source lookup also bound one parameter per
 * candidate session, so its 200-session page sent a single statement
 * with 201 binds, past D1's 100-bind ceiling. Answer keys for the
 * packs in a push loaded one after another.
 *
 * After: one guarded upsert per item (the row is born counted, the
 * conflict side increments in place, nested json_set so every
 * multi-select cell lands — the old UPDATE assigned options_json once
 * per cell and SQLite kept only the last assignment, dropping the
 * other chosen options), source rows ride multi-row inserts at the
 * end of the same batch, the source lookup chunks under the bind
 * ceiling, duplicate session ids in one push count once, and pack
 * answer keys load in parallel. Rows written are the same rows.
 */

const PACK = "pack-qq-eff";
const PACK_BODY = JSON.stringify({
  questions: [
    ...Array.from({ length: 40 }, (_, i) => ({ id: `q${i}`, options: ["A", "B", "C", "D"], correct: 0 })),
    { id: "qm", options: ["A", "B", "C"], correct: [0, 1] },
  ],
});

function counting(real: D1Database) {
  const captured: Array<{ sql: string; binds: unknown[] }> = [];
  const stats = { rowsRead: 0, rowsWritten: 0 };
  const wrapped = {
    prepare(sql: string) {
      const entry = { sql, binds: [] as unknown[] };
      captured.push(entry);
      const stmt = real.prepare(sql);
      const wrap = (bound: D1PreparedStatement): any => ({
        __real: bound,
        bind(...binds: unknown[]) {
          entry.binds = binds;
          return wrap(stmt.bind(...binds));
        },
        all: () => bound.all(),
        first: () => bound.first(),
        run: () => bound.run(),
      });
      return wrap(stmt);
    },
    async batch(stmts: any[]) {
      const res = await real.batch(stmts.map((s) => s.__real ?? s));
      for (const r of res as any[]) {
        stats.rowsRead += Number(r?.meta?.rows_read ?? 0);
        stats.rowsWritten += Number(r?.meta?.rows_written ?? 0);
      }
      return res;
    },
  } as unknown as D1Database;
  return { wrapped, captured, stats };
}

function deps(db: D1Database): ItemStatsDeps {
  return {
    db,
    resolvePackBase: async (uid: string) => `content/qbank/${uid}`,
    readBody: async (key: string) => (key.endsWith("/published.json") ? PACK_BODY : null),
    now: () => 1_700_000_100_000,
    log: () => {},
  };
}

const session40 = (id: string) => ({
  id,
  packUid: PACK,
  completedAt: 1_700_000_000_000,
  questionRefs: Array.from({ length: 40 }, (_, i) => ({ id: `q${i}`, sourceUid: PACK })),
  answers: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [i, 0])),
  questionTimes: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`q${i}`, 20_000])),
});

const db = () => env.DB as unknown as D1Database;

beforeEach(async () => {
  resetQuestionQualityCache();
  await db().prepare(`CREATE TABLE IF NOT EXISTS question_item_stats (
    pack_uid TEXT NOT NULL, item_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, correct INTEGER NOT NULL DEFAULT 0,
    wrong INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0, ms_sum INTEGER NOT NULL DEFAULT 0,
    ms_count INTEGER NOT NULL DEFAULT 0, flag_count INTEGER NOT NULL DEFAULT 0, revealed_count INTEGER NOT NULL DEFAULT 0,
    options_json TEXT NOT NULL DEFAULT '[]', time_json TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL,
    PRIMARY KEY (pack_uid, item_id)
  )`).run();
  await db().prepare(`CREATE TABLE IF NOT EXISTS question_item_sources (
    user_id TEXT NOT NULL, session_id TEXT NOT NULL, pack_uid TEXT NOT NULL DEFAULT '', items INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, PRIMARY KEY (user_id, session_id)
  )`).run();
  await db().prepare("DELETE FROM question_item_stats WHERE pack_uid = ?").bind(PACK).run();
  await db().prepare("DELETE FROM question_item_sources WHERE user_id LIKE 'qq-eff-%'").run();
});

describe("question-quality ingest folds", () => {
  it("a steady-state 40-item session costs 42 statements, not 82", async () => {
    await ingestSessionItemStats(deps(db()), "qq-eff-warm", { warm: session40("warm") });
    const { wrapped, captured, stats } = counting(db());
    const result = await ingestSessionItemStats(deps(wrapped), "qq-eff-measured", { measured: session40("measured") });
    expect(result).toMatchObject({ sessions: 1, items: 40 });
    // 1 source lookup + 40 counter upserts + 1 source row.
    expect(captured).toHaveLength(42);
    // 40 counter rows + the source row and its primary-key index entry.
    expect(stats.rowsWritten).toBe(42);
    for (const stmt of captured) expect(stmt.binds.length).toBeLessThanOrEqual(100);
    const row = await db().prepare(
      "SELECT attempts, correct, ms_count FROM question_item_stats WHERE pack_uid = ? AND item_id = 'q0'",
    ).bind(PACK).first<any>();
    expect(Number(row.attempts)).toBe(2);
    expect(Number(row.correct)).toBe(2);
    expect(Number(row.ms_count)).toBe(2);
  });

  it("every multi-select cell lands on an existing row", async () => {
    await db().prepare(
      `INSERT INTO question_item_stats (pack_uid, item_id, attempts, correct, options_json, time_json, updated_at)
       VALUES (?, 'qm', 5, 5, ?, ?, 1000)`,
    ).bind(PACK, JSON.stringify(Array.from({ length: 12 }, () => Array(10).fill(0))), JSON.stringify([0, 0, 0, 0, 0])).run();
    const result = await ingestSessionItemStats(deps(db()), "qq-eff-multi", {
      multi: {
        id: "multi", packUid: PACK, completedAt: 1_700_000_000_000,
        questionRefs: [{ id: "qm", sourceUid: PACK }],
        answers: {}, multiAnswers: { 0: [0, 1] }, questionTimes: { qm: 20_000 },
      },
    });
    expect(result).toMatchObject({ sessions: 1, items: 1 });
    const row = await db().prepare(
      "SELECT attempts, correct, options_json FROM question_item_stats WHERE pack_uid = ? AND item_id = 'qm'",
    ).bind(PACK).first<any>();
    expect(Number(row.attempts)).toBe(6);
    expect(Number(row.correct)).toBe(6);
    const options = JSON.parse(row.options_json);
    // One item, answered correctly: decile 9, both chosen options count.
    expect(options[0][9]).toBe(1);
    expect(options[1][9]).toBe(1);
  });

  it("a legacy short matrix is padded before its cells increment", async () => {
    await db().prepare(
      `INSERT INTO question_item_stats (pack_uid, item_id, attempts, options_json, time_json, updated_at)
       VALUES (?, 'q3', 5, '[[1,0]]', '[2]', 1000)`,
    ).bind(PACK).run();
    await ingestSessionItemStats(deps(db()), "qq-eff-legacy", {
      legacy: {
        id: "legacy", packUid: PACK, completedAt: 1_700_000_000_000,
        questionRefs: [{ id: "q3", sourceUid: PACK }],
        answers: { 0: 2 }, questionTimes: { q3: 1_000 },
      },
    });
    const row = await db().prepare(
      "SELECT attempts, wrong, options_json, time_json FROM question_item_stats WHERE pack_uid = ? AND item_id = 'q3'",
    ).bind(PACK).first<any>();
    expect(Number(row.attempts)).toBe(6);
    expect(Number(row.wrong)).toBe(1);
    const options = JSON.parse(row.options_json);
    expect(options).toHaveLength(12);
    expect(options[0][0]).toBe(1);
    expect(options[2][0]).toBe(1);
    expect(JSON.parse(row.time_json)[0]).toBe(3);
  });

  it("the same session twice in one push counts once", async () => {
    const { wrapped, captured } = counting(db());
    const result = await ingestSessionItemStats(deps(wrapped), "qq-eff-dup", {
      a: session40("dup"),
      b: session40("dup"),
    });
    expect(result).toMatchObject({ sessions: 1, items: 40 });
    expect(captured).toHaveLength(42);
    const row = await db().prepare(
      "SELECT attempts FROM question_item_stats WHERE pack_uid = ? AND item_id = 'q0'",
    ).bind(PACK).first<any>();
    expect(Number(row.attempts)).toBe(1);
  });

  it("a 200-session backfill page stays under the bind ceiling", async () => {
    const records: Record<string, unknown> = {};
    for (let i = 0; i < 200; i += 1) {
      records[`s${i}`] = {
        id: `backfill-${i}`, packUid: PACK, completedAt: 1_700_000_000_000 + i,
        questionRefs: [{ id: "q0", sourceUid: PACK }],
        answers: { 0: 0 },
      };
    }
    const { wrapped, captured } = counting(db());
    const result = await ingestSessionItemStats(deps(wrapped), "qq-eff-backfill", records as never, { maxSessions: 200 });
    expect(result).toMatchObject({ sessions: 200, items: 200 });
    for (const stmt of captured) expect(stmt.binds.length).toBeLessThanOrEqual(100);
    // 3 chunked source lookups + 200 counter upserts + 11 multi-row
    // source inserts (19 rows x 5 binds).
    expect(captured).toHaveLength(214);
    const row = await db().prepare(
      "SELECT attempts FROM question_item_stats WHERE pack_uid = ? AND item_id = 'q0'",
    ).bind(PACK).first<any>();
    expect(Number(row.attempts)).toBe(200);
  });

  it("pack answer keys load in parallel, not one after another", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const parallelDeps: ItemStatsDeps = {
      db: db(),
      resolvePackBase: async (uid: string) => `content/qbank/${uid}`,
      readBody: async (key: string) => {
        if (!key.endsWith("/published.json")) return null;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        return PACK_BODY;
      },
      now: () => 1_700_000_100_000,
      log: () => {},
    };
    const result = await ingestSessionItemStats(parallelDeps, "qq-eff-parallel", {
      s: {
        id: "parallel", packUid: "pack-qq-eff-a", completedAt: 1_700_000_000_000,
        questionRefs: [
          { id: "q0", sourceUid: "pack-qq-eff-a" },
          { id: "q1", sourceUid: "pack-qq-eff-b" },
        ],
        answers: { 0: 0, 1: 0 },
      },
    });
    expect(result).toMatchObject({ sessions: 1, items: 2 });
    expect(maxInFlight).toBe(2);
    await db().prepare("DELETE FROM question_item_stats WHERE pack_uid IN ('pack-qq-eff-a', 'pack-qq-eff-b')").run();
  });
});
