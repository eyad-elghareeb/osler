import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleExamRoutes, ensureExamSchema } from "../exams";

/**
 * One release gate for every student-facing score.
 *
 * `attemptPublicScoped` has always nulled the score out of an unreleased
 * attempt, and submit / result both honour it — but the two LIST routes shipped
 * the raw attempt row's scorePercent/correctCount/totalQuestions, so a student
 * who submitted could read their own score from GET /v1/exams/results (and from
 * the exams list's "best result" card) while the exam was still unreleased. The
 * UI filters `examReleased !== false`, so nothing looked wrong; only the API
 * gave it away.
 *
 * Each case below asserts BOTH directions: withheld before release, present
 * after — a gate that hides the score forever would pass half of this file.
 */

const suffix = crypto.randomUUID();
const userId = `release-user-${suffix}`;
const examId = `release-exam-${suffix}`;
const contentId = `release-content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const pack = JSON.stringify({ questions: [{ id: "q1", question: "Question", options: ["A", "B"], correct: 1 }] });

async function route(method: string, path: string, body?: unknown) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return handleExamRoutes({
    request,
    env: { ...env, JWT_SECRET: "test-jwt-secret" } as any,
    session: { user: { id: userId, role: "student", cohort_id: "default" }, sessionId: `session-${suffix}` },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin: false,
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async (_env: unknown, key: string) => (key === draftKey ? pack : null),
    r2Put: async () => {},
    auditLog: async () => {},
    id: () => `attempt-${crypto.randomUUID()}`,
    now: () => Date.now(),
    rateLimitUser: () => true,
  } as any);
}

async function startAndSubmit() {
  const started = await route("POST", `/v1/exams/${examId}/start`);
  expect(started?.status).toBe(201);
  const attemptId = (await started!.json<any>()).attempt.id;
  const submitted = await route("POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, { answers: { q1: 1 } });
  expect(submitted?.status).toBe(200);
  return attemptId;
}

async function release() {
  await env.EXAMS_DB.prepare("UPDATE exams SET released_at = ? WHERE id = ?").bind(Date.now(), examId).run();
}

beforeEach(async () => {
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
    VALUES (?, ?, 'Release test', 'hash', 'salt', 'student', ?, ?, 'default')`).bind(userId, userId, now, now).run();
  await env.DB.prepare(`INSERT INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
    VALUES (?, ?, 'exam', 'Release test', ?, ?, ?)`).bind(contentId, `content/exam/${contentId}`, userId, now, now).run();
  await env.EXAMS_DB.prepare(`INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id, release_policy, show_answers)
    VALUES (?, ?, 'Release test', 30, 'active', ?, ?, ?, 'default', 'manual', 'full')`).bind(examId, contentId, userId, now, now).run();
});

afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id = ?").bind(examId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
  await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
});

describe("exam release gate covers every student-facing score", () => {
  it("withholds the score from the tracker list until the exam is released", async () => {
    const attemptId = await startAndSubmit();

    const before = await route("GET", "/v1/exams/results");
    const beforeRow = (await before!.json<any>()).results.find((r: any) => r.attemptId === attemptId);
    expect(beforeRow.examReleased).toBe(false);
    expect(beforeRow.scorePercent).toBeNull();
    expect(beforeRow.correctCount).toBeNull();
    expect(beforeRow.totalQuestions).toBeNull();
    // The row still says everything the client needs to render "awaiting release".
    expect(beforeRow.status).toBe("submitted");
    expect(beforeRow.submittedAt).toBeTypeOf("number");

    await release();

    const after = await route("GET", "/v1/exams/results");
    const afterRow = (await after!.json<any>()).results.find((r: any) => r.attemptId === attemptId);
    expect(afterRow.examReleased).toBe(true);
    expect(afterRow.scorePercent).toBe(100);
    expect(afterRow.correctCount).toBe(1);
    expect(afterRow.totalQuestions).toBe(1);
  });

  it("withholds the score from the exams list's best-result card until release", async () => {
    await startAndSubmit();

    const before = await route("GET", "/v1/exams");
    const beforeExam = (await before!.json<any>()).exams.find((e: any) => e.id === examId);
    expect(beforeExam.released).toBe(false);
    expect(beforeExam.myBestResult).not.toBeNull();
    expect(beforeExam.myBestResult.scorePercent).toBeNull();
    expect(beforeExam.myBestResult.correctCount).toBeNull();
    expect(beforeExam.myBestResult.totalQuestions).toBeNull();
    expect(beforeExam.myBestResult.attemptId).toBeTypeOf("string");

    await release();

    const after = await route("GET", "/v1/exams");
    const afterExam = (await after!.json<any>()).exams.find((e: any) => e.id === examId);
    expect(afterExam.myBestResult.scorePercent).toBe(100);
  });

  it("keeps the submit response and the result route gated too (no regression in the older gate)", async () => {
    const started = await route("POST", `/v1/exams/${examId}/start`);
    const attemptId = (await started!.json<any>()).attempt.id;
    const submitted = await route("POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, { answers: { q1: 1 } });
    const submitBody = await submitted!.json<any>();
    expect(submitBody.released).toBe(false);
    expect(submitBody.attempt.scorePercent).toBeNull();
    expect(submitBody.scorePercent).toBeUndefined();

    const result = await route("GET", `/v1/exams/${examId}/attempts/${attemptId}/result`);
    const resultBody = await result!.json<any>();
    expect(resultBody.resultsPending).toBe(true);
    expect(resultBody.scorePercent).toBeUndefined();
  });
});
