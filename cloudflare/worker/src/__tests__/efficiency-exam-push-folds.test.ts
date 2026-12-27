import { beforeEach, describe, expect, it } from "vitest";
import { applyQuestionStats, invalidateExamPackCache, loadExamPack } from "../exams";
import { runPushCron } from "../push";

/**
 * Efficiency round: statement folds on the exam-hall and push-queue
 * paths, counted at the D1 boundary with fake bindings.
 *
 * 1. Exam question stats. One upsert per question sent 100 statements
 *    for a 100-question submit — 20,000 statements across a 200-student
 *    hall at the bell, to write 100 counter rows per student. Settle
 *    and adjust rows now aggregate by question and ride multi-row
 *    upserts (14 x 7 binds / 32 x 3 binds under the 100-bind ceiling):
 *    8 statements for the same submit, same rows written.
 * 2. Exam pack load. The parse was cached for 60s but the content
 *    object behind it was re-read on every call, so a warm burst still
 *    paid one core-DB point read per student for one r2_key_base. The
 *    object now memoises on the same clock (coalesced cold, misses
 *    never cached): warm calls send zero statements.
 * 3. Push reminder queue. One INSERT per due reminder sent 90
 *    statements in the batch for a 90-student chunk. Survivors now
 *    ride multi-row INSERT OR IGNORE (16 x 5 binds): 6 statements,
 *    same dedupe, same queued count, per-row fallback intact when the
 *    batch fails whole.
 */

interface Captured {
  sql: string;
  binds: unknown[];
}

function capturingDb(handlers: {
  all?: (sql: string, binds: unknown[]) => unknown[];
  first?: (sql: string, binds: unknown[]) => unknown;
  batchChanges?: (stmt: Captured) => number;
  failBatch?: (stmts: Captured[]) => boolean;
} = {}) {
  const batches: Captured[][] = [];
  const runs: Captured[] = [];
  const reads: Captured[] = [];
  const db = {
    prepare(sql: string) {
      const stmt: any = {
        sql,
        binds: [] as unknown[],
        bind(...binds: unknown[]) {
          stmt.binds = binds;
          return stmt;
        },
        async all() {
          reads.push({ sql, binds: stmt.binds });
          return { results: handlers.all?.(sql, stmt.binds) ?? [] };
        },
        async first() {
          reads.push({ sql, binds: stmt.binds });
          return handlers.first?.(sql, stmt.binds) ?? null;
        },
        async run() {
          runs.push({ sql, binds: stmt.binds });
          return { success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
    async batch(statements: any[]) {
      const captured = statements.map((s) => ({ sql: s.sql as string, binds: s.binds as unknown[] }));
      batches.push(captured);
      if (handlers.failBatch?.(captured)) throw new Error("batch failed");
      return captured.map((stmt) => ({
        success: true,
        meta: { changes: handlers.batchChanges?.(stmt) ?? 0 },
        results: [],
      }));
    },
  };
  return { db, batches, runs, reads };
}

const verdictItem = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "mcq",
  chosen: 0,
  answer: 0,
  correct: true,
  score: 1,
  pending: false,
  feedback: null,
  ...extra,
});

describe("exam question stats fold into multi-row upserts", () => {
  it("a 100-question submit sends 8 statements, not 100", async () => {
    const { db, batches } = capturingDb();
    const results = Array.from({ length: 100 }, (_, i) => verdictItem(`q${i}`));
    await applyQuestionStats({ EXAMS_DB: db } as any, "exam-1", results as never, {});
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(8);
    for (const stmt of batches[0]) {
      expect(stmt.binds.length).toBeLessThanOrEqual(98);
      expect(stmt.sql).toContain("ON CONFLICT(exam_id, question_id) DO UPDATE SET");
      expect(stmt.sql).toContain("attempts = attempts + excluded.attempts");
    }
    // Every question rides exactly once: 100 rows x 7 binds.
    expect(batches[0].reduce((n, s) => n + s.binds.length, 0)).toBe(700);
  });

  it("a duplicated question id aggregates instead of double-affecting a row", async () => {
    const { db, batches } = capturingDb();
    const results = [
      verdictItem("q1"),
      verdictItem("q1", { chosen: 1, correct: false, score: 0 }),
      verdictItem("q2", { type: "written", chosen: "essay", answer: null, correct: null, score: 0.5 }),
      verdictItem("q3", { pending: true, correct: null, score: null }),
    ];
    await applyQuestionStats({ EXAMS_DB: db } as any, "exam-1", results as never, {});
    expect(batches[0]).toHaveLength(1);
    // q1 summed (2 attempts, 1 correct, 1 wrong, 100 score), q2 written
    // at 50, q3 pending skipped entirely.
    expect(batches[0][0].binds).toEqual([
      "exam-1", "q1", 2, 1, 1, 0, 100,
      "exam-1", "q2", 1, 0, 0, 0, 50,
    ]);
  });

  it("adjusts fold at 32 rows a statement and net-zero pairs still land", async () => {
    const { db, batches } = capturingDb();
    const adjust = Array.from({ length: 100 }, (_, i) => ({
      id: `w${i}`,
      prevScore: 0.5,
      nextScore: 0.75,
    }));
    adjust.push({ id: "w0", prevScore: 0.75, nextScore: 0.5 });
    await applyQuestionStats({ EXAMS_DB: db } as any, "exam-1", [] as never, { adjust });
    expect(batches[0]).toHaveLength(4);
    // w0 nets to zero but its row still rides, as the per-row form wrote it.
    const w0 = batches[0].flatMap((s) => {
      const out: unknown[][] = [];
      for (let i = 0; i < s.binds.length; i += 3) out.push(s.binds.slice(i, i + 3));
      return out;
    }).find((row) => row[1] === "w0");
    expect(w0).toEqual(["exam-1", "w0", 0]);
  });
});

describe("exam pack load memoises the content object with the parse", () => {
  const pack = JSON.stringify({
    questions: [{ id: "q1", question: "Stem?", options: ["a", "b"], correct: 0 }],
  });

  beforeEach(() => invalidateExamPackCache());

  function ctxWith(db: unknown, r2Get: (key: string) => Promise<string | null>) {
    return { env: { DB: db }, r2Get: (_env: unknown, key: string) => r2Get(key) } as never;
  }

  it("warm calls send zero statements; invalidation re-reads", async () => {
    const { db, reads } = capturingDb({
      first: () => ({ id: "c1", r2_key_base: "content/exam/c1", content_type: "exam" }),
    });
    let r2Reads = 0;
    const ctx = ctxWith(db, async () => {
      r2Reads += 1;
      return pack;
    });
    const exam = { content_id: "c1" };
    expect((await loadExamPack(ctx, exam))?.pack).toHaveLength(1);
    expect(reads).toHaveLength(1);
    expect(r2Reads).toBe(1);
    // The hall behind the first student: no D1 read, no R2 read.
    for (let i = 0; i < 50; i++) {
      expect((await loadExamPack(ctx, exam))?.obj.id).toBe("c1");
    }
    expect(reads).toHaveLength(1);
    expect(r2Reads).toBe(1);
    // Convert's invalidation drops both memos together.
    invalidateExamPackCache("content/exam/c1/draft.json");
    await loadExamPack(ctx, exam);
    expect(reads).toHaveLength(2);
    expect(r2Reads).toBe(2);
  });

  it("a missing content object is never cached", async () => {
    let row: unknown = null;
    const { db, reads } = capturingDb({ first: () => row });
    const ctx = ctxWith(db, async () => pack);
    const exam = { content_id: "c2" };
    expect(await loadExamPack(ctx, exam)).toBeNull();
    expect(await loadExamPack(ctx, exam)).toBeNull();
    expect(reads).toHaveLength(2);
    row = { id: "c2", r2_key_base: "content/exam/c2", content_type: "exam" };
    expect((await loadExamPack(ctx, exam))?.pack).toHaveLength(1);
    expect(reads).toHaveLength(3);
  });
});

describe("push reminder queue folds inserts into multi-row statements", () => {
  const configured = {
    VAPID_PUBLIC_KEY: "pub",
    VAPID_PRIVATE_KEY: "priv",
    PUSH_CRON_ENABLED: "true",
    BULK_OP_BUDGET: "900",
  };

  function reminderDb(failInsertBatch = false) {
    const nowDate = new Date();
    const hh = String(nowDate.getUTCHours()).padStart(2, "0");
    const mm = String(nowDate.getUTCMinutes()).padStart(2, "0");
    const prefs = Array.from({ length: 90 }, (_, i) => ({
      user_id: `u${String(i).padStart(3, "0")}`,
      reminder_time: `${hh}:${mm}`,
      timezone: "UTC",
      due_count: 3,
    }));
    return capturingDb({
      all: (sql) => (sql.includes("push_preferences") ? prefs : []),
      batchChanges: (stmt) =>
        stmt.sql.includes("INSERT OR IGNORE INTO push_events") ? stmt.binds.length / 5 : 0,
      failBatch: (stmts) =>
        failInsertBatch && stmts.some((s) => s.sql.includes("INSERT OR IGNORE INTO push_events")),
    });
  }

  it("90 due reminders queue in 6 statements, count unchanged", async () => {
    const { db, batches } = reminderDb();
    const result = await runPushCron({ DB: db, ...configured } as never);
    expect(result.reminders).toBe(90);
    const insertBatch = batches.find((b) =>
      b.some((s) => s.sql.includes("INSERT OR IGNORE INTO push_events")),
    );
    expect(insertBatch).toHaveLength(6);
    for (const stmt of insertBatch!) {
      expect(stmt.binds.length).toBeLessThanOrEqual(80);
    }
    expect(insertBatch!.reduce((n, s) => n + s.binds.length, 0)).toBe(450);
  });

  it("a failed batch still falls back to per-row inserts", async () => {
    const { db, runs } = reminderDb(true);
    const result = await runPushCron({ DB: db, ...configured } as never);
    expect(result.reminders).toBe(90);
    const fallback = runs.filter((r) => r.sql.includes("INSERT OR IGNORE INTO push_events"));
    expect(fallback).toHaveLength(90);
    for (const stmt of fallback) expect(stmt.binds).toHaveLength(5);
  });
});
