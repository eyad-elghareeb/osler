import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { applyAttemptBatch, type AttemptItemInput } from "../attempts";
import { applyReviewBatch } from "../reviews";
import { applyBaselineSchema, seedScope } from "./helpers/schema";

/**
 * Efficiency round 92 — statement folding on the two hottest ingest
 * paths, plus the unserved learning indexes (migration 0069).
 *
 * Measured before this round (local D1, real fresh schema, steady
 * state — stats rows and cards already exist):
 *   40-item session   123 statements, 203 rows_written, 41 rows_read
 *   100-review flush  204 statements, 700 rows_written
 * After:
 *   40-item session    51 statements, 163 rows_written, 81 rows_read
 *   100-review flush   34 statements, 500 rows_written (121 until the
 *   card updates folded into UPDATE ... FROM (VALUES ...) chunks)
 *
 * Where it came from:
 * - attempt_items inserts are multi-row (5 rows a statement under the
 *   100-bind ceiling) with RETURNING item_id naming the landed set;
 *   the returned rows bill as rows_read (+40), which is the cheap
 *   quota (5M/day) buying down statements and keeping the landed set
 *   exact under a concurrent replay.
 * - question_item_stats is one upsert per item instead of
 *   insert-or-ignore plus UPDATE (80 statements -> 40).
 * - card_reviews inserts are multi-row (6 rows a statement).
 * - attempt_items_scope_item and the two cards due indexes are gone
 *   (0069 + fresh chain): -40 rows_written a session, -200 a flush.
 *   pack_scores_scope_pack, guest_presence_cohort, exam_attempts_cohort,
 *   question_bank_attempts_question and analytics_events_cohort_time
 *   also stop being created on fresh instances; none answered a query.
 */

const db = () => (env as any).DB as D1Database;

function counting(real: D1Database) {
  const stats = { statements: 0, rowsRead: 0, rowsWritten: 0 };
  const wrapped = {
    prepare(sql: string) { stats.statements += 1; return real.prepare(sql); },
    async batch(stmts: any[]) {
      const res = await real.batch(stmts);
      for (const r of res as any[]) {
        stats.rowsRead += Number(r?.meta?.rows_read ?? 0);
        stats.rowsWritten += Number(r?.meta?.rows_written ?? 0);
      }
      return res;
    },
  } as unknown as D1Database;
  return { wrapped, stats };
}

const items = (session: string): AttemptItemInput[] =>
  Array.from({ length: 40 }, (_, i) => ({
    source: "session", sessionId: session, packUid: "pack-r92",
    itemId: `q${i}`, itemIndex: i, correct: i % 2 === 0, skipped: false,
    chosen: String(i % 4), ms: 5_000 + i, flagged: false, revealed: false,
  }));

const runSession = (database: D1Database, session: string, batch: AttemptItemInput[] = items(session)) =>
  applyAttemptBatch({
    db: database, userId: "u1", cohortId: "b1", semesterId: "sem-7",
    source: "session", sessionId: session, packUid: "pack-r92",
    percent: 70, items: batch, nowMs: 3_000,
  });

beforeAll(async () => {
  await applyBaselineSchema(db());
  await seedScope(db());
  await runSession(db(), "r92-warm");
  for (let i = 0; i < 100; i++) {
    await db().prepare(
      `INSERT INTO cards (id, user_id, cohort_id, semester_id, source, source_ref, front, back, state, last_review_at, created_at, updated_at)
       VALUES (?, 'u1', 'b1', 'sem-7', 'deck', ?, 'f', 'b', 'review', 1000, 1000, 1000)`,
    ).bind(`r92-card-${i}`, `d${i}`).run();
  }
});

describe("efficiency round 92 (local D1, real schema)", () => {
  it("a steady-state 40-item session costs 52 statements and 163 rows written", async () => {
    const { wrapped, stats } = counting(db());
    const result = await runSession(wrapped, "r92-measured");
    expect(result).toMatchObject({ inserted: 40, duplicates: 0 });
    // 52 = the pre-bound 51 plus the daily contribution-bound count that
    // rides at the head of the insert batch (no extra trip).
    expect(stats.statements).toBe(52);
    expect(stats.rowsWritten).toBe(163);
    // The RETURNING rows bill as reads, plus the bound count's one row;
    // pinned so the trade stays visible.
    expect(stats.rowsRead).toBe(82);
  });

  it("a repeated item inside one batch lands once and folds once", async () => {
    const item = items("r92-repeat")[0];
    const result = await runSession(db(), "r92-repeat", [item, item, { ...item, itemId: "q-other" }]);
    expect(result).toMatchObject({ inserted: 2, duplicates: 1 });
    const stats = await db().prepare(
      "SELECT attempts FROM question_item_stats WHERE pack_uid = 'pack-r92' AND item_id = 'q0'",
    ).first<{ attempts: number }>();
    // warm + measured + this batch's first occurrence; the repeat adds none.
    expect(Number(stats?.attempts)).toBe(3);
  });

  it("a new stats row is born counted, matrices at full grid", async () => {
    const item: AttemptItemInput = {
      source: "session", sessionId: "r92-new", packUid: "pack-r92-new", itemId: "qn",
      correct: true, skipped: false, chosen: "2", ms: 6_000, flagged: true, revealed: false,
    };
    await applyAttemptBatch({
      db: db(), userId: "u1", cohortId: "b1", semesterId: "sem-7", source: "session",
      sessionId: "r92-new", packUid: "pack-r92-new", percent: 100, items: [item], nowMs: 4_000,
    });
    const row = await db().prepare(
      "SELECT attempts, correct, flag_count, options_json, time_json FROM question_item_stats WHERE pack_uid = 'pack-r92-new' AND item_id = 'qn'",
    ).first<any>();
    expect(Number(row.attempts)).toBe(1);
    expect(Number(row.correct)).toBe(1);
    expect(Number(row.flag_count)).toBe(1);
    const options = JSON.parse(row.options_json);
    expect(options).toHaveLength(12);
    expect(options[2][9]).toBe(1);
    expect(JSON.parse(row.time_json)).toHaveLength(5);
  });

  it("a legacy short matrix is padded before its cells increment", async () => {
    await db().prepare(
      `INSERT INTO question_item_stats
         (cohort_id, semester_id, pack_uid, item_id, attempts, correct, wrong, skipped, ms_sum, ms_count,
          flag_count, revealed_count, options_json, time_json, updated_at)
       VALUES ('b1', 'sem-7', 'pack-r92-legacy', 'ql', 5, 5, 0, 0, 0, 0, 0, 0, '[[1,0]]', '[2]', 1000)`,
    ).run();
    const item: AttemptItemInput = {
      source: "session", sessionId: "r92-legacy", packUid: "pack-r92-legacy", itemId: "ql",
      correct: false, skipped: false, chosen: "3", ms: 1_000, flagged: false, revealed: false,
    };
    await applyAttemptBatch({
      db: db(), userId: "u1", cohortId: "b1", semesterId: "sem-7", source: "session",
      sessionId: "r92-legacy", packUid: "pack-r92-legacy", percent: 0, items: [item], nowMs: 5_000,
    });
    const row = await db().prepare(
      "SELECT attempts, wrong, options_json, time_json FROM question_item_stats WHERE pack_uid = 'pack-r92-legacy' AND item_id = 'ql'",
    ).first<any>();
    expect(Number(row.attempts)).toBe(6);
    expect(Number(row.wrong)).toBe(1);
    const options = JSON.parse(row.options_json);
    expect(options[0][0]).toBe(1);
    expect(options[3][0]).toBe(1);
    expect(JSON.parse(row.time_json)[0]).toBe(3);
  });

  it("a 100-review flush costs 34 statements and 500 rows written", async () => {
    const reviews = Array.from({ length: 100 }, (_, i) => ({
      cardId: `r92-card-${i}`, rating: 3, reviewedAt: 10_000 + i,
      clientReviewId: `r92-client-${i}`, durationMs: 100,
      state: { state: "review", dueAt: 90_000, stability: 2, difficulty: 5, elapsedDays: 1, scheduledDays: 3, learningStep: 0, reps: 2, lapses: 0 },
    }));
    const { wrapped, stats } = counting(db());
    const result = await applyReviewBatch({
      db: wrapped, userId: "u1", readableCohorts: ["b1"], reviews: reviews as never, nowMs: 20_000,
    });
    expect(result.accepted).toBe(100);
    expect(stats.statements).toBe(34);
    expect(stats.rowsWritten).toBe(500);

    // The same flush replayed is all duplicates and writes nothing.
    const replay = counting(db());
    const again = await applyReviewBatch({
      db: replay.wrapped, userId: "u1", readableCohorts: ["b1"], reviews: reviews as never, nowMs: 21_000,
    });
    expect(again).toMatchObject({ accepted: 0, duplicates: 100 });
    expect(replay.stats.rowsWritten).toBe(0);
  });

  it("the fresh schema creates none of the dropped indexes", async () => {
    const rows = await db().prepare(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN
       ('attempt_items_scope_item', 'pack_scores_scope_pack', 'cards_due', 'cards_semester_due',
        'guest_presence_cohort', 'exam_attempts_cohort', 'question_bank_attempts_question',
        'analytics_events_cohort_time')`,
    ).all<{ name: string }>();
    expect(rows.results ?? []).toEqual([]);
  });
});
