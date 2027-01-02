/**
 * Efficiency round: statement folds on the two admin bulk paths that
 * still scaled statements with items instead of work done.
 *
 * 1. Exam grading import. One point read per attempt plus one getExam
 *    per attempt, so a full 200-attempt import of one exam sent 400
 *    SELECTs before grading anything. Attempts now ride chunked IN
 *    reads (90 ids a chunk, under D1's 100-bind ceiling) and the exam
 *    row is read once per distinct exam: the 100-attempt import below
 *    sends 2 attempt reads and 2 exam reads (one memoised, one fresh
 *    for the release check), down from 100 + 101. Counted at the D1
 *    boundary against a real D1, with every mark still landing.
 * 2. Qbank-analysis findings. One sequential INSERT per flag plus the
 *    check insert per question. Findings now ride multi-row upserts
 *    (11 x 9 binds) in one batch with the check row, duplicate codes
 *    collapsing last-wins exactly as the sequential form ended.
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { ensureExamSchema, handleExamAdminRoutes, invalidateExamPackCache } from "../exams";
import { persistAnalysisFindings } from "../qbank-analysis";

const suffix = crypto.randomUUID();
const adminId = `admin-${suffix}`;
const examId = `exam-${suffix}`;
const contentId = `content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const ATTEMPTS = 100;

const pack = JSON.stringify({
  questions: [
    { id: "q1", type: "written", question: "Explain the mechanism", modelAnswer: "Because" },
    { id: "q2", type: "mcq", question: "Pick one", options: ["A", "B"], correct: 0 },
  ],
});

function ctxFor(body: unknown, examsDb: unknown) {
  const request = new Request("https://worker.test/v1/admin/exams/grading/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    request,
    env: { ...env, EXAMS_DB: examsDb, JWT_SECRET: "test-jwt-secret" } as any,
    session: { user: { id: adminId, role: "admin" }, sessionId: `session-${suffix}` },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix, info() {}, warn() {}, error() {} },
    isAdmin: true,
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async (_env: unknown, key: string) => (key === draftKey ? pack : null),
    r2Put: async () => {},
    auditLog: async () => {},
    id: () => `id-${suffix}`,
    now: () => Date.now(),
    rateLimitUser: () => true,
    waitUntil: () => {},
  } as any;
}

async function seed() {
  await ensureExamSchema(env as any);
  const now = Date.now();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS content_objects (
    id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT,
    created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
     VALUES (?, ?, 'exam', 'Grading fold', ?, ?, ?)`,
  ).bind(contentId, `content/exam/${contentId}`, adminId, now, now).run();
  await env.EXAMS_DB.prepare(
    `INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, release_policy, show_answers, notify_email)
     VALUES (?, ?, 'Grading fold', 30, 'active', ?, ?, ?, 'manual', 'score_only', 0)`,
  ).bind(examId, contentId, adminId, now, now).run();
  const results = JSON.stringify([
    { id: "q1", type: "written", pending: true, score: null, correct: null, chosen: "An answer" },
    { id: "q2", type: "mcq", pending: false, score: 1, correct: true },
  ]);
  const inserts = [];
  for (let i = 0; i < ATTEMPTS; i++) {
    inserts.push(env.EXAMS_DB.prepare(
      `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at, submitted_at,
         answers, answers_compressed, question_results, question_results_compressed, score_percent, correct_count,
         total_questions, auto_submitted, grading_status)
       VALUES (?, ?, ?, 1, 'submitted', ?, ?, ?, '{"q1":"An answer"}', 0, ?, 0, 40, 1, 2, 0, 'pending')`,
    ).bind(`attempt-${suffix}-${i}`, examId, `student-${suffix}-${i}`, now, now + 1000, now, results));
  }
  await env.EXAMS_DB.batch(inserts);
}

afterEach(async () => {
  invalidateExamPackCache(draftKey);
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id = ?").bind(examId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
});

describe("grading import folds its reads", () => {
  it("a 100-attempt import sends 2 attempt reads and 2 exam reads, marks intact", async () => {
    await seed();
    let attemptReads = 0;
    let examReads = 0;
    const countingDb = {
      prepare(sql: string) {
        if (/FROM exam_attempts WHERE id IN/.test(sql)) attemptReads++;
        // Memoised getExam during grading, plus the fresh chunked
        // release-check re-read (round 108 folded its shape).
        if (/FROM exams e LEFT JOIN exam_folders/.test(sql) || /FROM exams WHERE id IN/.test(sql)) examReads++;
        return (env.EXAMS_DB as any).prepare(sql);
      },
      batch: (statements: unknown[]) => (env.EXAMS_DB as any).batch(statements),
    };
    const grades = Array.from({ length: ATTEMPTS }, (_, i) => ({
      attemptId: `attempt-${suffix}-${i}`,
      questionId: "q1",
      score: 100,
    }));
    // One unknown attempt rides along: it must still report not_found,
    // not vanish into the IN read.
    grades.push({ attemptId: `attempt-${suffix}-missing`, questionId: "q1", score: 100 });

    const response = await handleExamAdminRoutes(ctxFor({ grades }, countingDb));
    expect(response?.status).toBe(200);
    const body = await response!.json() as any;
    expect(body.applied).toBe(ATTEMPTS);
    expect(body.errors).toEqual([{ attemptId: `attempt-${suffix}-missing`, error: "not_found" }]);
    // 101 ids chunk at 90: two IN reads. One memoised getExam for the
    // whole import plus the fresh release-check read.
    expect(attemptReads).toBe(2);
    expect(examReads).toBe(2);

    const graded = await env.EXAMS_DB.prepare(
      "SELECT COUNT(*) AS n FROM exam_attempts WHERE exam_id = ? AND grading_status = 'graded' AND score_percent = 100",
    ).bind(examId).first<{ n: number }>();
    expect(Number(graded?.n)).toBe(ATTEMPTS);
  });
});

describe("analysis findings fold into one batch", () => {
  function capturingDb() {
    const batches: Array<Array<{ sql: string; binds: unknown[] }>> = [];
    const db = {
      prepare(sql: string) {
        const stmt: any = {
          sql,
          binds: [] as unknown[],
          bind(...binds: unknown[]) {
            stmt.binds = binds;
            return stmt;
          },
        };
        return stmt;
      },
      async batch(statements: any[]) {
        batches.push(statements.map((s) => ({ sql: s.sql as string, binds: s.binds as unknown[] })));
        return statements.map(() => ({ success: true, meta: { changes: 1 }, results: [] }));
      },
    };
    return { db, batches };
  }

  it("25 findings send 3 flag statements plus the check, in one batch", async () => {
    const { db, batches } = capturingDb();
    const findings = Array.from({ length: 25 }, (_, i) => ({
      code: `code_${i}` as never,
      reason: `reason ${i}`,
      probability: 0.9,
      margin: null,
      payload: null,
    }));
    await persistAnalysisFindings(db as any, "run-1", "q1", findings, 1234);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(4);
    for (const stmt of batches[0]) expect(stmt.binds.length).toBeLessThanOrEqual(99);
    // Every finding rides exactly once: 25 rows x 9 binds.
    expect(batches[0].slice(0, 3).reduce((n, s) => n + s.binds.length, 0)).toBe(225);
    expect(batches[0][3].sql).toContain("INSERT OR IGNORE INTO qbank_analysis_checks");
  });

  it("duplicate codes collapse last-wins, as the sequential form ended", async () => {
    const { db, batches } = capturingDb();
    await persistAnalysisFindings(db as any, "run-1", "q1", [
      { code: "duplicate_option", reason: "A and B are the same text" },
      { code: "no_explanation", reason: "the explanation is empty" },
      { code: "duplicate_option", reason: "C and D are the same text" },
    ], 1234);
    expect(batches[0]).toHaveLength(2);
    const flagBinds = batches[0][0].binds;
    expect(flagBinds).toHaveLength(18);
    expect(flagBinds).toContain("C and D are the same text");
    expect(flagBinds).not.toContain("A and B are the same text");
  });

  it("a clean question still records its check row, one statement", async () => {
    const { db, batches } = capturingDb();
    await persistAnalysisFindings(db as any, "run-1", "q1", [], 1234);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(1);
    expect(batches[0][0].sql).toContain("qbank_analysis_checks");
  });
});
