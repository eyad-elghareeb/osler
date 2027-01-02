import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  handleExamAdminRoutes,
  handleExamRoutes,
  ensureExamSchema,
  invalidateExamPackCache,
  sweepExpiredExamAttempts,
} from "../exams";

/**
 * Security round 5 — immediate release vs. a still-open sitting.
 *
 * Round 3 made immediate release wait for attempts already in progress.
 * It did not wait for the sitting itself: while the exam window was
 * still open, the first settled submit flipped the whole exam released,
 * so that student could read the full answer key (show_answers=full)
 * and then either retake the exam for a perfect score (multiple
 * attempts) or hand the key to a classmate who had not started yet
 * (single attempt). Immediate release must therefore also wait until
 * no new attempt can start — the window has ended or an admin closed
 * the exam — and the close/window-end transitions must fire it then.
 * A manual admin release stays an explicit override.
 */

const suffix = crypto.randomUUID();
const contentId = `r5-content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const packBody = JSON.stringify({
  questions: [{ id: "q1", question: "Question", options: ["A", "B"], correct: 1, explanation: "B is right" }],
});

function ctxFor(userId: string, method: string, path: string, body?: unknown, admin = false) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return {
    request,
    env: { ...env, JWT_SECRET: "test-jwt-secret" } as any,
    session: { user: { id: userId, role: admin ? "admin" : "student", cohort_id: "default" }, sessionId: `s-${userId}` },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin: admin,
    actorPairs: admin ? null : undefined,
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async (_env: unknown, key: string) => (key === draftKey ? packBody : null),
    r2Put: async () => {},
    auditLog: async () => {},
    id: () => `id-${crypto.randomUUID()}`,
    now: () => Date.now(),
    rateLimitUser: () => true,
  } as any;
}

const student = (userId: string, method: string, path: string, body?: unknown) =>
  handleExamRoutes(ctxFor(userId, method, path, body));
const admin = (method: string, path: string, body?: unknown) =>
  handleExamAdminRoutes(ctxFor(`r5-admin-${suffix}`, method, path, body, true));

async function makeExam(examId: string, attemptsPolicy = "multiple") {
  const now = Date.now();
  await env.EXAMS_DB.prepare(
    `INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at,
                        cohort_id, release_policy, show_answers, attempts_policy, max_attempts, available_until, notify_email)
     VALUES (?, ?, 'R5', 30, 'active', ?, ?, ?, 'default', 'immediate', 'full', ?, ?, ?, 0)`,
  ).bind(examId, contentId, `r5-admin-${suffix}`, now, now, attemptsPolicy, attemptsPolicy === "multiple" ? 3 : 1, now + 3_600_000).run();
}

async function start(userId: string, examId: string): Promise<string> {
  const res = await student(userId, "POST", `/v1/exams/${examId}/start`);
  expect(res?.status).toBe(201);
  return (await res!.json<any>()).attempt.id;
}

async function submit(userId: string, examId: string, attemptId: string, answer: number) {
  const res = await student(userId, "POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, { answers: { q1: answer } });
  expect(res?.status).toBe(200);
  return res!.json<any>();
}

async function releasedAt(examId: string) {
  const row = await env.EXAMS_DB.prepare("SELECT released_at FROM exams WHERE id = ?").bind(examId).first<any>();
  return row?.released_at ?? null;
}

beforeEach(async () => {
  invalidateExamPackCache();
  await ensureExamSchema(env as any);
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, username TEXT, display_name TEXT, email TEXT, cohort_id TEXT
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS content_objects (
    id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT,
    language TEXT, cohort_id TEXT, semester_id TEXT,
    created_by TEXT, created_at INTEGER, updated_at INTEGER
  )`).run();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO content_objects (id, r2_key_base, content_type, title, language, cohort_id, created_by, created_at, updated_at)
     VALUES (?, ?, 'exam', 'R5 pack', 'en', 'default', ?, ?, ?)`,
  ).bind(contentId, `content/exam/${contentId}`, `r5-admin-${suffix}`, now, now).run();
});

afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id LIKE ?").bind(`r5-exam-%-${suffix}`).run();
  await env.EXAMS_DB.prepare("DELETE FROM exam_question_stats WHERE exam_id LIKE ?").bind(`r5-exam-%-${suffix}`).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE content_id = ?").bind(contentId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
});

describe("immediate release waits until no new attempt can start", () => {
  it("a settled submit does not release the key for a retake while the window is open", async () => {
    const examId = `r5-exam-retake-${suffix}`;
    await makeExam(examId, "multiple");
    const user = `r5-a-${suffix}`;

    const first = await start(user, examId);
    const submitted = await submit(user, examId, first, 0);
    expect(submitted.released).toBe(false);
    expect(await releasedAt(examId)).toBeNull();

    const early = await student(user, "GET", `/v1/exams/${examId}/attempts/${first}/result`);
    const earlyBody = await early!.json<any>();
    expect(earlyBody.resultsPending).toBe(true);
    expect(earlyBody.questions).toBeUndefined();
    expect(earlyBody.scorePercent).toBeUndefined();

    // The retake itself is legitimate — it just cannot be sat with the
    // key already read. Closing the exam mid-retake still waits for
    // the in-progress attempt; its submit is what releases.
    const second = await start(user, examId);
    const closed = await admin("POST", `/v1/admin/exams/${examId}/close`);
    expect(closed?.status).toBe(200);
    expect(await releasedAt(examId)).toBeNull();

    const settled = await submit(user, examId, second, 1);
    expect(settled.released).toBe(true);
    expect(await releasedAt(examId)).not.toBeNull();

    const after = await student(user, "GET", `/v1/exams/${examId}/attempts/${first}/result`);
    const afterBody = await after!.json<any>();
    expect(afterBody.questions[0].answer).toBe(1);
  });

  it("a classmate who has not started yet keeps their sitting, and closing releases", async () => {
    const examId = `r5-exam-late-${suffix}`;
    await makeExam(examId, "single");
    const a = `r5-a-${suffix}`;
    const b = `r5-b-${suffix}`;

    const aAttempt = await start(a, examId);
    await submit(a, examId, aAttempt, 1);
    expect(await releasedAt(examId)).toBeNull();

    // B's window is still open: B can start, and only once B settles
    // and the exam is closed do the grades open for both.
    const bAttempt = await start(b, examId);
    await submit(b, examId, bAttempt, 0);
    expect(await releasedAt(examId)).toBeNull();

    const closed = await admin("POST", `/v1/admin/exams/${examId}/close`);
    expect(closed?.status).toBe(200);
    expect(await releasedAt(examId)).not.toBeNull();
  });

  it("the window ending releases a settled immediate exam on the sweep", async () => {
    const examId = `r5-exam-window-${suffix}`;
    await makeExam(examId, "single");
    const user = `r5-a-${suffix}`;

    const attempt = await start(user, examId);
    await submit(user, examId, attempt, 1);
    expect(await releasedAt(examId)).toBeNull();

    await env.EXAMS_DB.prepare("UPDATE exams SET available_until = ? WHERE id = ?")
      .bind(Date.now() - 1000, examId).run();
    await sweepExpiredExamAttempts({ ...env, JWT_SECRET: "test-jwt-secret" } as any);
    expect(await releasedAt(examId)).not.toBeNull();
  });


  it("a manual admin release still overrides while the window is open", async () => {
    const examId = `r5-exam-manual-${suffix}`;
    await makeExam(examId, "single");
    const user = `r5-a-${suffix}`;

    const attempt = await start(user, examId);
    await submit(user, examId, attempt, 1);
    expect(await releasedAt(examId)).toBeNull();

    const released = await admin("POST", `/v1/admin/exams/${examId}/release`);
    expect(released?.status).toBe(200);
    expect(await releasedAt(examId)).not.toBeNull();

    // Once the key is out, no new sitting starts on this exam — a late
    // classmate cannot sit it with the answers already released.
    const late = await student(`r5-b-${suffix}`, "POST", `/v1/exams/${examId}/start`);
    expect(late?.status).toBe(403);
  });
});
