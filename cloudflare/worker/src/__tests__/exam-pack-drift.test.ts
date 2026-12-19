import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleExamRoutes, ensureExamSchema, invalidateExamPackCache } from "../exams";

/* Grading must use the paper the student sat.
 *
 * gradeAndStore() re-loads the exam pack from R2 at submit time and grades the
 * submitted answers against whatever the pack says THEN. Nothing pins the key
 * an attempt started with, so an author who fixes a typo — or corrects a wrong
 * answer key — while a hall is mid-attempt changes the grade of answers that
 * were right when they were given. The same drift shrinks the denominator when
 * a question is deleted: a student who answered every question can be told
 * they scored 9/9 out of a 10-question paper.
 *
 * The attempt row already freezes the question order and the option
 * permutation for exactly this reason; the answer key belongs there too.
 */

const suffix = crypto.randomUUID();
const userId = `pack-drift-owner-${suffix}`;
const examId = `pack-drift-exam-${suffix}`;
const contentId = `pack-drift-content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const DURATION_MINUTES = 30;

let clock = Date.now();
let draft = "";

function packV1() {
  return JSON.stringify({
    questions: [
      { id: "q1", question: "One", options: ["A", "B"], correct: 1 },
      { id: "q2", question: "Two", options: ["A", "B"], correct: 0 },
    ],
  });
}

/** The author corrects q1's key and drops q2 while the attempt is running. */
function packV2() {
  return JSON.stringify({
    questions: [{ id: "q1", question: "One", options: ["A", "B"], correct: 0 }],
  });
}

async function route(method: string, path: string, body?: unknown) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return handleExamRoutes({
    request,
    env: { ...env, JWT_SECRET: "test-jwt-secret" } as any,
    session: { user: { id: userId, role: "student", cohort_id: "cohort-a" }, sessionId: `session-${suffix}` },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin: false,
    json: (payload: any, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async (_env: any, key: string) => (key === draftKey ? draft : null),
    r2Put: async () => {},
    auditLog: async () => {},
    id: () => `attempt-${crypto.randomUUID()}`,
    now: () => clock,
    rateLimitUser: () => true,
  } as any);
}

async function seed() {
  await ensureExamSchema(env as any);
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, username TEXT NOT NULL, display_name TEXT NOT NULL, password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    cohort_id TEXT
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS content_objects (
    id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT,
    created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`).run();
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO users (id, username, display_name, password_hash, password_salt, role, created_at, updated_at, cohort_id)
    VALUES (?, ?, 'Pack drift test', 'hash', 'salt', 'student', ?, ?, 'cohort-a')`)
    .bind(userId, userId, now, now).run();
  await env.DB.prepare(`INSERT INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
    VALUES (?, ?, 'exam', 'Pack drift test', ?, ?, ?)`)
    .bind(contentId, `content/exam/${contentId}`, userId, now, now).run();
  await env.EXAMS_DB.prepare(`INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id)
    VALUES (?, ?, 'Pack drift test', ?, 'active', ?, ?, ?, 'cohort-a')`)
    .bind(examId, contentId, DURATION_MINUTES, userId, now, now).run();
}

async function startAttempt(): Promise<string> {
  const started = await route("POST", `/v1/exams/${examId}/start`);
  expect(started?.status).toBe(201);
  return (await started!.json<any>()).attempt.id;
}

beforeEach(async () => {
  clock = Date.now();
  draft = packV1();
  invalidateExamPackCache();
  await seed();
});

afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id = ?").bind(examId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
  await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
  invalidateExamPackCache();
});

describe("an attempt is graded against the paper it started with", () => {
  it("keeps the original answer key when the author edits the pack mid-attempt", async () => {
    const attemptId = await startAttempt();
    // Both answers are right on the paper the student was shown.
    await route("PUT", `/v1/exams/${examId}/attempts/${attemptId}/progress`, { answers: { q1: 1, q2: 0 } });

    draft = packV2();
    invalidateExamPackCache();

    const submitted = await route("POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, { answers: { q1: 1, q2: 0 } });
    expect(submitted?.status).toBe(200);
    // The exam is not released, so the response hides the score by design; the
    // grade it stored is the thing under test.
    const row = await env.EXAMS_DB
      .prepare("SELECT total_questions, correct_count FROM exam_attempts WHERE id = ?")
      .bind(attemptId)
      .first<any>();
    expect(Number(row.total_questions)).toBe(2);
    expect(Number(row.correct_count)).toBe(2);
  });

  it("does not shrink the paper when a question is deleted mid-attempt", async () => {
    const attemptId = await startAttempt();
    draft = packV2();
    invalidateExamPackCache();

    const submitted = await route("POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, { answers: { q1: 1, q2: 0 } });
    expect(submitted?.status).toBe(200);
    const row = await env.EXAMS_DB
      .prepare("SELECT total_questions, correct_count FROM exam_attempts WHERE id = ?")
      .bind(attemptId)
      .first<any>();
    expect(Number(row.total_questions)).toBe(2);
    expect(Number(row.correct_count)).toBe(2);
  });
});
