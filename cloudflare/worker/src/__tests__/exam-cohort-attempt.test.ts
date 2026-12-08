import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { handleExamRoutes, ensureExamSchema } from "../exams";

const suffix = crypto.randomUUID();
const userId = `cohort-owner-${suffix}`;
const examId = `cohort-exam-${suffix}`;
const contentId = `cohort-content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const pack = JSON.stringify({ questions: [{ id: "q1", question: "Question", options: ["A", "B"], correct: 1 }] });

async function route(method: string, path: string, cohortId: string, body?: unknown) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return handleExamRoutes({
    request,
    // CI has no .dev.vars; exam asset tickets are HMAC-signed with JWT_SECRET.
    env: { ...env, JWT_SECRET: "test-jwt-secret" } as any,
    session: { user: { id: userId, role: "student", cohort_id: cohortId }, sessionId: `session-${suffix}` },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin: false,
    json: (payload, status = 200) => Response.json(payload, { status }),
    readJson: (req) => req.json(),
    r2Get: async (_env, key) => key === draftKey ? pack : null,
    r2Put: async () => {},
    auditLog: async () => {},
    id: () => `attempt-${suffix}`,
    now: () => Date.now(),
    rateLimitUser: () => true,
  } as any);
}

afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id = ?").bind(examId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
  await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
});

describe("cohort changes preserve attempt ownership", () => {
  it("lets an owner read and submit an attempt started before moving cohorts", async () => {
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
      VALUES (?, ?, 'Cohort test', 'hash', 'salt', 'student', ?, ?, 'cohort-a')`)
      .bind(userId, userId, now, now).run();
    await env.DB.prepare(`INSERT INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
      VALUES (?, ?, 'exam', 'Cohort test', ?, ?, ?)`)
      .bind(contentId, `content/exam/${contentId}`, userId, now, now).run();
    await env.EXAMS_DB.prepare(`INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id)
      VALUES (?, ?, 'Cohort test', 30, 'active', ?, ?, ?, 'cohort-a')`)
      .bind(examId, contentId, userId, now, now).run();

    const started = await route("POST", `/v1/exams/${examId}/start`, "cohort-a");
    expect(started?.status).toBe(201);
    const startPayload = await started!.json<any>();
    const attemptId = startPayload.attempt.id;

    await env.DB.prepare("UPDATE users SET cohort_id = 'cohort-b' WHERE id = ?").bind(userId).run();
    const resumed = await route("GET", `/v1/exams/${examId}/attempts/${attemptId}`, "cohort-b");
    expect(resumed?.status).toBe(200);

    const saved = await route("PUT", `/v1/exams/${examId}/attempts/${attemptId}/progress`, "cohort-b", { answers: { q1: 1 } });
    expect(saved?.status).toBe(200);
    const submitted = await route("POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, "cohort-b", { answers: { q1: 1 } });
    expect(submitted?.status).toBe(200);
    expect((await submitted!.json<any>()).ok).toBe(true);

    const newStart = await route("POST", `/v1/exams/${examId}/start`, "cohort-b");
    expect(newStart?.status).toBe(404);
  });
});
