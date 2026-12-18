import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleExamRoutes, ensureExamSchema } from "../exams";

/* The attempt id is the only student-facing key to an exam's LIVE pack. These
 * cases pin when it stops being one: a submitted attempt and an attempt past
 * its deadline must both answer with an error instead of the questions, so an
 * attempt row cannot be kept as a permanent reader for a pack that is later
 * reused or edited. */

const suffix = crypto.randomUUID();
const userId = `attempt-key-owner-${suffix}`;
const examId = `attempt-key-exam-${suffix}`;
const contentId = `attempt-key-content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const pack = JSON.stringify({ questions: [{ id: "q1", question: "Question", options: ["A", "B"], correct: 1 }] });
const DURATION_MINUTES = 30;

let clock = Date.now();

async function route(method: string, path: string, body?: unknown) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return handleExamRoutes({
    request,
    // CI has no .dev.vars; exam asset tickets are HMAC-signed with JWT_SECRET.
    env: { ...env, JWT_SECRET: "test-jwt-secret" } as any,
    session: { user: { id: userId, role: "student", cohort_id: "cohort-a" }, sessionId: `session-${suffix}` },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin: false,
    json: (payload, status = 200) => Response.json(payload, { status }),
    readJson: (req) => req.json(),
    r2Get: async (_env, key) => key === draftKey ? pack : null,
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
    VALUES (?, ?, 'Attempt key test', 'hash', 'salt', 'student', ?, ?, 'cohort-a')`)
    .bind(userId, userId, now, now).run();
  await env.DB.prepare(`INSERT INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
    VALUES (?, ?, 'exam', 'Attempt key test', ?, ?, ?)`)
    .bind(contentId, `content/exam/${contentId}`, userId, now, now).run();
  await env.EXAMS_DB.prepare(`INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id)
    VALUES (?, ?, 'Attempt key test', ?, 'active', ?, ?, ?, 'cohort-a')`)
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

describe("an attempt id keys the live pack only while the attempt is live", () => {
  it("serves the pack while the attempt is in progress", async () => {
    const attemptId = await startAttempt();
    const resumed = await route("GET", `/v1/exams/${examId}/attempts/${attemptId}`);
    expect(resumed?.status).toBe(200);
    const payload = await resumed!.json<any>();
    expect(payload.questions).toHaveLength(1);
    expect(payload.assetTicket).toBeTruthy();
  });

  it("stops serving the pack once the attempt is submitted", async () => {
    const attemptId = await startAttempt();
    const submitted = await route("POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, { answers: { q1: 1 } });
    expect(submitted?.status).toBe(200);

    const resumed = await route("GET", `/v1/exams/${examId}/attempts/${attemptId}`);
    expect(resumed?.status).toBe(409);
    const payload = await resumed!.json<any>();
    expect(payload.code).toBe("not_in_progress");
    expect(payload.questions).toBeUndefined();
    expect(payload.assetTicket).toBeUndefined();
  });

  it("answers a repeated submit with the same attempt instead of grading it twice", async () => {
    const attemptId = await startAttempt();
    const first = await route("POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, { answers: { q1: 1 } });
    expect(first?.status).toBe(200);
    const firstPayload = await first!.json<any>();
    const storedAfterFirst = await env.EXAMS_DB
      .prepare("SELECT status, answers, answers_compressed FROM exam_attempts WHERE id = ?")
      .bind(attemptId)
      .first<any>();

    // A retried submit - the response to the first one was lost, or the student
    // tapped twice - must be idempotent: 200 with the existing verdict, and the
    // stored attempt untouched. Re-grading with the newer answers would let a
    // second request change a grade that was already recorded.
    const second = await route("POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, { answers: { q1: 0 } });
    expect(second?.status).toBe(200);
    const secondPayload = await second!.json<any>();
    const storedAfterSecond = await env.EXAMS_DB
      .prepare("SELECT status, answers, answers_compressed FROM exam_attempts WHERE id = ?")
      .bind(attemptId)
      .first<any>();

    expect(secondPayload.attempt.status).toBe("submitted");
    expect(secondPayload.attempt.id).toBe(firstPayload.attempt.id);
    expect(storedAfterSecond.status).toBe(storedAfterFirst.status);
    expect(storedAfterSecond.answers).toBe(storedAfterFirst.answers);
    expect(storedAfterSecond.answers_compressed).toBe(storedAfterFirst.answers_compressed);
  });

  it("grades a stale in-progress attempt at the deadline instead of serving the pack", async () => {
    const attemptId = await startAttempt();
    clock += DURATION_MINUTES * 60_000 + 121_000;

    const resumed = await route("GET", `/v1/exams/${examId}/attempts/${attemptId}`);
    expect(resumed?.status).toBe(410);
    const payload = await resumed!.json<any>();
    expect(payload.code).toBe("deadline_passed");
    expect(payload.questions).toBeUndefined();

    const row = await env.EXAMS_DB.prepare("SELECT status FROM exam_attempts WHERE id = ?").bind(attemptId).first<any>();
    expect(row.status).toBe("expired");

    // And the id stays closed on the next try.
    const again = await route("GET", `/v1/exams/${examId}/attempts/${attemptId}`);
    expect(again?.status).toBe(409);
  });
});
