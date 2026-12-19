import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleExamRoutes, ensureExamSchema } from "../exams";

/* A submit whose body cannot be parsed must not be graded as success.
 *
 * The route read the body with .catch(() => ({})): a truncated or corrupt final
 * payload became "no explicit answers", the attempt was settled from the last
 * autosave and closed, and the response was 200. The student lost the answers
 * they were sending and was told the paper had been handed in.
 *
 * An absent body is different and stays allowed: the client sends one
 * deliberately when the autosave is the final answer.
 */

const suffix = crypto.randomUUID();
const userId = `submit-body-owner-${suffix}`;
const examId = `submit-body-exam-${suffix}`;
const contentId = `submit-body-content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const pack = JSON.stringify({ questions: [{ id: "q1", question: "Question", options: ["A", "B"], correct: 1 }] });
const DURATION_MINUTES = 30;

let clock = Date.now();

async function route(method: string, path: string, body?: unknown) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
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
    r2Get: async (_env: any, key: string) => (key === draftKey ? pack : null),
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
    VALUES (?, ?, 'Submit body test', 'hash', 'salt', 'student', ?, ?, 'cohort-a')`)
    .bind(userId, userId, now, now).run();
  await env.DB.prepare(`INSERT INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
    VALUES (?, ?, 'exam', 'Submit body test', ?, ?, ?)`)
    .bind(contentId, `content/exam/${contentId}`, userId, now, now).run();
  await env.EXAMS_DB.prepare(`INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id)
    VALUES (?, ?, 'Submit body test', ?, 'active', ?, ?, ?, 'cohort-a')`)
    .bind(examId, contentId, DURATION_MINUTES, userId, now, now).run();
}

async function startAttempt(): Promise<string> {
  const started = await route("POST", `/v1/exams/${examId}/start`);
  expect(started?.status).toBe(201);
  return (await started!.json<any>()).attempt.id;
}

beforeEach(async () => {
  clock = Date.now();
  await seed();
});

afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id = ?").bind(examId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
  await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
});

describe("a submit whose body cannot be parsed is not graded as success", () => {
  it("answers 400 and leaves the attempt open instead of settling it on the autosave", async () => {
    const attemptId = await startAttempt();
    const saved = await route("PUT", `/v1/exams/${examId}/attempts/${attemptId}/progress`, { answers: { q1: 1 } });
    expect(saved?.status).toBe(200);

    const submitted = await route("POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, "{not json");
    expect(submitted?.status).toBe(400);

    const row = await env.EXAMS_DB
      .prepare("SELECT status, submitted_at FROM exam_attempts WHERE id = ?")
      .bind(attemptId)
      .first<any>();
    expect(row.status).toBe("in_progress");
    expect(row.submitted_at).toBeNull();
  });

  it("rejects a body that parses to something that is not an object", async () => {
    const attemptId = await startAttempt();
    const submitted = await route("POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, "[1,2,3]");
    expect(submitted?.status).toBe(400);
    const row = await env.EXAMS_DB.prepare("SELECT status FROM exam_attempts WHERE id = ?").bind(attemptId).first<any>();
    expect(row.status).toBe("in_progress");
  });

  it("still submits when the body is absent, which is a deliberate autosave-only submit", async () => {
    const attemptId = await startAttempt();
    await route("PUT", `/v1/exams/${examId}/attempts/${attemptId}/progress`, { answers: { q1: 1 } });

    const submitted = await route("POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`);
    expect(submitted?.status).toBe(200);
    const row = await env.EXAMS_DB.prepare("SELECT status, score_percent FROM exam_attempts WHERE id = ?").bind(attemptId).first<any>();
    expect(row.status).toBe("submitted");
    expect(Number(row.score_percent)).toBe(100);
  });
});
