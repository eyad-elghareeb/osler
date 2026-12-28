/**
 * Efficiency round 132: resume, submit and result each read the exam
 * and then the student's attempt as two sequential statements — and
 * submit is the bell-time burst, the whole hall handing in at once.
 * The autosave fallback (identical resend / precise refusal) paid the
 * same pair in the other order.
 *
 * `readExamAttempt` rides the attempt on the exam read as a LEFT JOIN
 * on its primary key, owner and exam. Counted at the D1 boundary
 * against a real D1 holding 200 exams and 2,001 attempts: a hit
 * 2 statements / 3 rows_read → 1 / 3, a missing attempt 2 / 2 → 1 / 2,
 * a missing exam stays 1 / 0, and the exam and attempt rows are
 * identical to the two reads — including folder_name, a foreign
 * attempt and a wrong-exam attempt both answering null, and no
 * scaffolding column leaking into either row.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { readExamAttempt } from "../exams";

let statements = 0;
let rowsRead = 0;
const countingDb = {
  prepare(sql: string) {
    statements += 1;
    const stmt: any = (env.DB as any).prepare(sql);
    const wrap = (s: any): any => ({
      bind: (...args: unknown[]) => wrap(s.bind(...args)),
      all: async () => {
        const r = await s.all();
        rowsRead += Number(r.meta?.rows_read ?? 0);
        return r;
      },
      // first() answers the row alone; its rows_read rides meta only
      // through all(), so the count runs the same statement through
      // all() and hands back the first row, exactly as first() would.
      first: async () => {
        const r = await s.all();
        rowsRead += Number(r.meta?.rows_read ?? 0);
        return r.results?.[0] ?? null;
      },
      run: async () => s.run(),
    });
    return wrap(stmt);
  },
  batch: (s: unknown[]) => (env.DB as any).batch(s),
} as any;

beforeAll(async () => {
  const db = env.DB as any;
  for (const t of ["exam_attempts", "exams", "exam_folders"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(
    `CREATE TABLE exams (id TEXT PRIMARY KEY, content_id TEXT, title TEXT, duration_minutes INTEGER,
       attempts_policy TEXT, max_attempts INTEGER, available_from INTEGER, available_until INTEGER,
       release_policy TEXT, release_at INTEGER, notify_email INTEGER, show_answers TEXT,
       passing_percent REAL, shuffle_questions INTEGER, shuffle_choices INTEGER, question_count INTEGER,
       language TEXT, status TEXT, released_at INTEGER, closed_at INTEGER, converted_at INTEGER,
       created_by TEXT, created_at INTEGER, updated_at INTEGER, folder_id TEXT, cohort_id TEXT)`,
  ).run();
  await db.prepare(
    `CREATE TABLE exam_folders (id TEXT PRIMARY KEY, cohort_id TEXT, parent_id TEXT, name TEXT,
       position INTEGER, created_by TEXT, created_at INTEGER, updated_at INTEGER)`,
  ).run();
  await db.prepare(
    `CREATE TABLE exam_attempts (id TEXT PRIMARY KEY, exam_id TEXT, user_id TEXT, attempt_number INTEGER,
       status TEXT, started_at INTEGER, deadline_at INTEGER, submitted_at INTEGER, time_spent_ms INTEGER,
       question_order TEXT, option_order TEXT, answers BLOB, answers_compressed INTEGER,
       question_results BLOB, question_results_compressed INTEGER, score_percent REAL, correct_count REAL,
       total_questions INTEGER, auto_submitted INTEGER, grading_status TEXT, graded_at INTEGER,
       graded_by TEXT, answer_key TEXT)`,
  ).run();
  await db.prepare("CREATE INDEX idx_exam_attempts_user ON exam_attempts(user_id, started_at)").run();
  await db.prepare(
    "CREATE UNIQUE INDEX idx_exam_attempts_user_active ON exam_attempts(exam_id, user_id) WHERE status = 'in_progress'",
  ).run();
  await db.prepare("INSERT INTO exam_folders (id, name) VALUES ('eff132-f1', 'Finals')").run();
  // 200 exams (one folderless), 2,000 attempts of other students: the
  // point reads must stay point reads however full the hall is.
  for (let start = 0; start < 200; start += 25) {
    const chunk = Array.from({ length: 25 }, (_, j) => start + j);
    await db.prepare(
      `INSERT INTO exams (id, content_id, title, duration_minutes, status, folder_id, cohort_id, created_at, updated_at)
       VALUES ${chunk.map(() => "(?, 'c', ?, 60, 'active', ?, 'default', 1, 1)").join(", ")}`,
    ).bind(...chunk.flatMap((n) => [`eff132-exam-${n}`, `Exam ${n}`, n === 9 ? null : "eff132-f1"])).run();
  }
  for (let start = 0; start < 2000; start += 30) {
    const chunk = Array.from({ length: Math.min(30, 2000 - start) }, (_, j) => start + j);
    await db.prepare(
      `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at)
       VALUES ${chunk.map(() => "(?, ?, ?, 1, 'submitted', 100, 200)").join(", ")}`,
    ).bind(...chunk.flatMap((n) => [`eff132-att-${n}`, `eff132-exam-${n % 200}`, `eff132-user-${n}`])).run();
  }
  await db.prepare(
    `INSERT INTO exam_attempts
       (id, exam_id, user_id, attempt_number, status, started_at, deadline_at, question_order,
        option_order, answers, answers_compressed, grading_status, answer_key)
     VALUES ('eff132-mine', 'eff132-exam-7', 'eff132-me', 2, 'in_progress', 1000, 999999,
             '["q1"]', NULL, 'blob', 1, 'auto', 'key')`,
  ).run();
  await db.prepare(
    `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at, grading_status)
     VALUES ('eff132-folderless', 'eff132-exam-9', 'eff132-me', 1, 'submitted', 1000, 2000, 'graded')`,
  ).run();
});

/** The two sequential reads resume/submit/result ran before the fold. */
async function baseline(examId: string, attemptId: string, userId: string) {
  statements = 0;
  rowsRead = 0;
  const exam = await countingDb
    .prepare("SELECT e.*, f.name AS folder_name FROM exams e LEFT JOIN exam_folders f ON f.id = e.folder_id WHERE e.id = ?")
    .bind(examId)
    .first();
  if (!exam) return { exam: null, attempt: null, statements, rowsRead };
  const attempt = await countingDb
    .prepare("SELECT * FROM exam_attempts WHERE id = ? AND user_id = ? AND exam_id = ?")
    .bind(attemptId, userId, examId)
    .first();
  return { exam, attempt: attempt ?? null, statements, rowsRead };
}

async function folded(examId: string, attemptId: string, userId: string) {
  statements = 0;
  rowsRead = 0;
  const { exam, attempt } = await readExamAttempt(countingDb, examId, attemptId, userId);
  return { exam, attempt, statements, rowsRead };
}

describe("efficiency-132: exam + attempt fold into one statement", () => {
  it("a hit answers both rows identical to the two reads, in one statement", async () => {
    const before = await baseline("eff132-exam-7", "eff132-mine", "eff132-me");
    const after = await folded("eff132-exam-7", "eff132-mine", "eff132-me");
    expect(before.statements).toBe(2);
    expect(after.statements).toBe(1);
    expect(before.rowsRead).toBe(3);
    expect(after.rowsRead).toBe(3);
    expect(after.exam).toEqual(before.exam);
    expect(after.attempt).toEqual(before.attempt);
    expect(after.exam.folder_name).toBe("Finals");
    expect(after.attempt.id).toBe("eff132-mine");
    expect(after.attempt.answers).toBe("blob");
    // The prefix scaffolding never reaches either row.
    expect(Object.keys(after.exam).some((k) => k.startsWith("__attempt_"))).toBe(false);
    expect(Object.keys(after.attempt).some((k) => k.startsWith("__attempt_"))).toBe(false);
  });

  it("a folderless exam still answers, folder_name null", async () => {
    const before = await baseline("eff132-exam-9", "eff132-folderless", "eff132-me");
    const after = await folded("eff132-exam-9", "eff132-folderless", "eff132-me");
    expect(after.statements).toBe(1);
    expect(after.rowsRead).toBeLessThanOrEqual(before.rowsRead);
    expect(after.exam).toEqual(before.exam);
    expect(after.exam.folder_name).toBeNull();
    expect(after.attempt).toEqual(before.attempt);
  });

  it("a missing exam stays one statement and answers both null", async () => {
    const before = await baseline("eff132-nope", "eff132-mine", "eff132-me");
    const after = await folded("eff132-nope", "eff132-mine", "eff132-me");
    expect(before.statements).toBe(1);
    expect(after.statements).toBe(1);
    expect(after.rowsRead).toBe(before.rowsRead);
    expect(after.exam).toBeNull();
    expect(after.attempt).toBeNull();
  });

  it("a missing attempt folds 2 statements to 1, exam row intact", async () => {
    const before = await baseline("eff132-exam-7", "eff132-nope", "eff132-me");
    const after = await folded("eff132-exam-7", "eff132-nope", "eff132-me");
    expect(before.statements).toBe(2);
    expect(after.statements).toBe(1);
    expect(before.rowsRead).toBe(2);
    expect(after.rowsRead).toBe(2);
    expect(after.exam).toEqual(before.exam);
    expect(after.attempt).toBeNull();
  });

  it("another student's attempt and a wrong-exam attempt answer null", async () => {
    for (const [examId, userId] of [
      ["eff132-exam-7", "eff132-someone-else"],
      ["eff132-exam-8", "eff132-me"],
    ] as const) {
      const before = await baseline(examId, "eff132-mine", userId);
      const after = await folded(examId, "eff132-mine", userId);
      expect(before.statements).toBe(2);
      expect(after.statements).toBe(1);
      expect(after.rowsRead).toBeLessThanOrEqual(before.rowsRead);
      expect(after.exam).toEqual(before.exam);
      expect(after.attempt).toBeNull();
    }
  });
});
