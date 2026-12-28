import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { handleExamRoutes, ensureExamSchema } from "../exams";

// Negative isolation: an exam stamped with one semester of a batch must
// not list or start for a student reading the sibling semester (or the
// batch level), exactly as semester content and semester banks already
// refuse. The batch-wide exam stays visible in every slice.
const suffix = crypto.randomUUID();
const userId = `sem-owner-${suffix}`;
const semExamId = `sem-exam-${suffix}`;
const wideExamId = `wide-exam-${suffix}`;
const contentId = `sem-content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const pack = JSON.stringify({ questions: [{ id: "q1", question: "Question", options: ["A", "B"], correct: 1 }] });
const COHORT = `batch-${suffix.slice(0, 8)}`;
const S9 = `${COHORT}-s9`;
const S10 = `${COHORT}-s10`;

async function route(method: string, path: string, semester: string | null) {
  const request = new Request(`https://worker.test${path}`, { method });
  return handleExamRoutes({
    request,
    env: { ...env, JWT_SECRET: "test-jwt-secret", COHORT, SEMESTER: semester } as any,
    session: { user: { id: userId, role: "student", cohort_id: COHORT }, sessionId: `session-${suffix}` },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin: false,
    json: (payload: unknown, status = 200) => Response.json(payload as any, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async (_env: unknown, key: string) => (key === draftKey ? pack : null),
    r2Put: async () => {},
    auditLog: async () => {},
    id: () => `attempt-${suffix}-${Math.random()}`,
    now: () => Date.now(),
    rateLimitUser: () => true,
  } as any);
}

afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id IN (?, ?)").bind(semExamId, wideExamId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id IN (?, ?)").bind(semExamId, wideExamId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
  await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
});

describe("semester exam isolation for students", () => {
  it("lists and starts a semester exam only in its semester", async () => {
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
      VALUES (?, ?, 'Semester test', 'hash', 'salt', 'student', ?, ?, ?)`)
      .bind(userId, userId, now, now, COHORT).run();
    await env.DB.prepare(`INSERT INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
      VALUES (?, ?, 'exam', 'Semester test', ?, ?, ?)`)
      .bind(contentId, `content/exam/${contentId}`, userId, now, now).run();
    await env.EXAMS_DB.prepare(`INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id, semester_id)
      VALUES (?, ?, 'S9 exam', 30, 'active', ?, ?, ?, ?, ?)`)
      .bind(semExamId, contentId, userId, now, now, COHORT, S9).run();
    await env.EXAMS_DB.prepare(`INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id, semester_id)
      VALUES (?, ?, 'Batch exam', 30, 'active', ?, ?, ?, ?, NULL)`)
      .bind(wideExamId, contentId, userId, now, now, COHORT).run();

    // Sibling semester: the S9 exam is neither listed nor startable;
    // the batch-wide exam is both.
    const s10List = await route("GET", "/v1/exams", S10);
    const s10Ids = (await s10List!.json<any>()).exams.map((e: any) => e.id);
    expect(s10Ids).not.toContain(semExamId);
    expect(s10Ids).toContain(wideExamId);
    expect((await route("POST", `/v1/exams/${semExamId}/start`, S10))?.status).toBe(404);

    // Batch level (no semester): same refusal.
    const wideList = await route("GET", "/v1/exams", null);
    expect((await wideList!.json<any>()).exams.map((e: any) => e.id)).not.toContain(semExamId);
    expect((await route("POST", `/v1/exams/${semExamId}/start`, null))?.status).toBe(404);

    // Its own semester: listed and startable.
    const s9List = await route("GET", "/v1/exams", S9);
    expect((await s9List!.json<any>()).exams.map((e: any) => e.id)).toContain(semExamId);
    expect((await route("POST", `/v1/exams/${semExamId}/start`, S9))?.status).toBe(201);
  });
});
