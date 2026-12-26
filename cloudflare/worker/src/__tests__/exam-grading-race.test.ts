/**
 * Two graders, one attempt, different written items.
 *
 * persistWrittenGrades recomputes the whole verdict from the results blob it
 * read and writes the blob back unguarded, so a manual grade racing a bulk
 * import (or a second admin) silently overwrites the other grader's mark:
 * the item goes back to pending, the score drops, and the per-question stats
 * have already settled it — so grading it again settles it a second time.
 *
 * The barrier in readJson holds both requests after each has read the attempt
 * row and before either writes, which is exactly the interleaving two real
 * admins produce. Both marks must survive, and each item's stats must settle
 * exactly once.
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { ensureExamSchema, handleExamAdminRoutes } from "../exams";
import { gunzipString } from "../sync-docs";

async function readResults(row: any) {
  const text = String(row.question_results);
  return JSON.parse(Number(row.question_results_compressed) === 1 ? await gunzipString(text) : text);
}

const suffix = crypto.randomUUID();
const adminId = `admin-${suffix}`;
const studentId = `student-${suffix}`;
const examId = `exam-${suffix}`;
const attemptId = `attempt-${suffix}`;
const contentId = `content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;

const pack = JSON.stringify({
  questions: [
    { id: "q1", type: "written", question: "Explain the mechanism", modelAnswer: "Because" },
    { id: "q2", type: "mcq", question: "Pick one", options: ["A", "B"], correct: 0 },
    { id: "q3", type: "written", question: "Explain the other mechanism", modelAnswer: "Also because" },
  ],
});

function ctxFor(body: unknown, barrier?: () => Promise<void>) {
  const path = `/v1/admin/exams/${examId}/attempts/${attemptId}/grade`;
  const request = new Request(`https://worker.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    request,
    env: { ...env, JWT_SECRET: "test-jwt-secret" } as any,
    session: { user: { id: adminId, role: "admin" }, sessionId: `session-${suffix}` },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix, info() {}, warn() {}, error() {} },
    isAdmin: true,
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: async (req: Request) => {
      const parsed = await req.json();
      // The attempt row is already read at this point; holding here forces
      // both graders to compute from the same stale results blob.
      if (barrier) await barrier();
      return parsed;
    },
    r2Get: async (_env: unknown, key: string) => (key === draftKey ? pack : null),
    r2Put: async () => {},
    auditLog: async () => {},
    id: () => `id-${suffix}`,
    now: () => Date.now(),
    rateLimitUser: () => true,
    waitUntil: () => {},
  } as any;
}

async function seedAttempt() {
  await ensureExamSchema(env as any);
  const now = Date.now();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS content_objects (
    id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT,
    created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
     VALUES (?, ?, 'exam', 'Grading race', ?, ?, ?)`,
  ).bind(contentId, `content/exam/${contentId}`, adminId, now, now).run();
  await env.EXAMS_DB.prepare(
    `INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, release_policy, show_answers, notify_email)
     VALUES (?, ?, 'Grading race', 30, 'active', ?, ?, ?, 'manual', 'score_only', 0)`,
  ).bind(examId, contentId, adminId, now, now).run();
  const results = [
    { id: "q1", type: "written", pending: true, score: null, correct: null },
    { id: "q2", type: "mcq", pending: false, score: 1, correct: true },
    { id: "q3", type: "written", pending: true, score: null, correct: null },
  ];
  await env.EXAMS_DB.prepare(
    `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at, submitted_at,
       answers, answers_compressed, question_results, question_results_compressed, score_percent, correct_count,
       total_questions, auto_submitted, grading_status)
     VALUES (?, ?, ?, 1, 'submitted', ?, ?, ?, '{}', 0, ?, 0, 33.33, 1, 3, 0, 'pending')`,
  ).bind(attemptId, examId, studentId, now, now + 1000, now, JSON.stringify(results)).run();
}

afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exam_question_stats WHERE exam_id = ?").bind(examId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id = ?").bind(examId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
});

describe("concurrent written grading", () => {
  it("keeps both graders' marks and settles each item once", async () => {
    await seedAttempt();
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const barrier = async () => {
      arrived += 1;
      if (arrived === 2) release();
      await gate;
    };

    const [first, second] = await Promise.all([
      handleExamAdminRoutes(ctxFor({ written: { q1: { score: 100 } } }, barrier)),
      handleExamAdminRoutes(ctxFor({ written: { q3: { score: 0 } } }, barrier)),
    ]);
    expect(first?.status).toBe(200);
    expect(second?.status).toBe(200);

    const row = await env.EXAMS_DB.prepare(
      "SELECT question_results, question_results_compressed, score_percent, grading_status FROM exam_attempts WHERE id = ?",
    ).bind(attemptId).first<any>();
    const results = await readResults(row);
    const byId = new Map(results.map((r: any) => [r.id, r]));
    // Neither mark was overwritten back to pending by the other grader.
    expect(byId.get("q1")).toMatchObject({ pending: false, score: 1 });
    expect(byId.get("q3")).toMatchObject({ pending: false, score: 0 });
    expect(row.grading_status).toBe("graded");
    expect(Number(row.score_percent)).toBeCloseTo(66.67, 1);

    const stats = await env.EXAMS_DB.prepare(
      "SELECT question_id, attempts, score_sum FROM exam_question_stats WHERE exam_id = ? ORDER BY question_id",
    ).bind(examId).all<any>();
    expect(stats.results).toEqual([
      { question_id: "q1", attempts: 1, score_sum: 100 },
      { question_id: "q3", attempts: 1, score_sum: 0 },
    ]);
  });

  it("a same-item regrade race adjusts stats by the standing mark only", async () => {
    await seedAttempt();
    // Settle q1 at full marks first, sequentially.
    const settled = await handleExamAdminRoutes(ctxFor({ written: { q1: { score: 100 } } }));
    expect(settled?.status).toBe(200);

    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const barrier = async () => {
      arrived += 1;
      if (arrived === 2) release();
      await gate;
    };
    const [first, second] = await Promise.all([
      handleExamAdminRoutes(ctxFor({ written: { q1: { score: 50 } } }, barrier)),
      handleExamAdminRoutes(ctxFor({ written: { q1: { score: 50 } } }, barrier)),
    ]);
    expect(first?.status).toBe(200);
    expect(second?.status).toBe(200);

    const row = await env.EXAMS_DB.prepare(
      "SELECT question_results, question_results_compressed FROM exam_attempts WHERE id = ?",
    ).bind(attemptId).first<any>();
    const byId = new Map((await readResults(row)).map((r: any) => [r.id, r]));
    expect(byId.get("q1")).toMatchObject({ pending: false, score: 0.5 });

    // One settle at 100, then a single -50 adjustment however the two
    // identical regrades interleaved: attempts stays 1, score_sum ends at 50.
    const stats = await env.EXAMS_DB.prepare(
      "SELECT attempts, score_sum FROM exam_question_stats WHERE exam_id = ? AND question_id = 'q1'",
    ).bind(examId).first<any>();
    expect(stats).toEqual({ attempts: 1, score_sum: 50 });
  });
});
