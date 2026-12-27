/**
 * Round 110: a converted exam is terminal — close/release must refuse it.
 *
 * Convert already refused a second convert ("already converted"), but
 * close had no status check at all: closing a converted exam flipped it
 * back to 'closed', which (a) resurrects its attempts in the student
 * results list that deliberately excludes converted exams, and (b)
 * re-arms convert, so a second convert rewrites the draft and flips
 * content_type again — over a pack that may already be published to
 * students as a quiz/bank. Manual release likewise ignored status
 * while the scheduled-release sweep excludes converted: releasing a
 * converted exam flipped released_at and queued result emails for an
 * exam whose results students cannot see. The MCP exam_action tool
 * dispatches to these same routes, so both doors are fixed together,
 * and the deciding UPDATEs are guarded on status != 'converted' so a
 * convert racing a close/release wins honestly instead of being
 * overwritten.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureExamSchema, handleExamAdminRoutes } from "../exams";

const suffix = crypto.randomUUID();
const adminId = `admin-${suffix}`;
const contentId = `content-${suffix}`;
const examId = `exam-${suffix}`;
const pack = JSON.stringify({
  type: "exam",
  questions: [{ id: "q1", type: "mcq", question: "Pick one", options: ["A", "B"], correct: 0 }],
});

function ctxFor(action: string, body?: unknown) {
  const request = new Request(`https://worker.test/v1/admin/exams/${examId}/${action}`, {
    method: "POST",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return {
    request,
    env: { ...env, JWT_SECRET: "test-jwt-secret" } as any,
    session: { user: { id: adminId, username: adminId, role: "admin" }, sessionId: "s" },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix, info() {}, warn() {}, error() {} },
    isAdmin: true,
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async () => pack,
    r2Put: async () => {},
    auditLog: async () => {},
    id: () => `id-${suffix}`,
    now: () => Date.now(),
    rateLimitUser: () => true,
    waitUntil: () => {},
  } as any;
}

async function seed(status: string) {
  await ensureExamSchema(env as any);
  const now = Date.now();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS content_objects (
    id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT,
    created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
     VALUES (?, ?, ?, 'Rounds 110', ?, ?, ?)`,
  ).bind(contentId, `content/exam/${contentId}`, status === "converted" ? "quiz" : "exam", adminId, now, now).run();
  await env.EXAMS_DB.prepare(
    `INSERT OR REPLACE INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at,
       release_policy, show_answers, notify_email, cohort_id, converted_at, question_count)
     VALUES (?, ?, 'Rounds 110', 30, ?, ?, ?, ?, 'manual', 'score_only', 0, 'default', ?, 1)`,
  ).bind(examId, contentId, status, adminId, now, now, status === "converted" ? now : null).run();
}

async function examRow() {
  return env.EXAMS_DB.prepare("SELECT status, released_at, closed_at FROM exams WHERE id = ?")
    .bind(examId).first<any>();
}

beforeEach(async () => { await seed("converted"); });
afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
});

describe("converted exam is terminal", () => {
  it("close refuses a converted exam and leaves it converted", async () => {
    const res = await handleExamAdminRoutes(ctxFor("close"));
    expect(res?.status).toBe(409);
    const row = await examRow();
    expect(row.status).toBe("converted");
    expect(row.closed_at).toBeNull();
  });

  it("release refuses a converted exam and does not flip released_at", async () => {
    const res = await handleExamAdminRoutes(ctxFor("release"));
    expect(res?.status).toBe(409);
    expect((await examRow()).released_at).toBeNull();
  });

  it("close still closes an active exam", async () => {
    await seed("active");
    const res = await handleExamAdminRoutes(ctxFor("close"));
    expect(res?.status).toBe(200);
    expect((await examRow()).status).toBe("closed");
  });

  it("close still closes a closed exam (idempotent) and convert from closed still works", async () => {
    await seed("closed");
    const close = await handleExamAdminRoutes(ctxFor("close"));
    expect(close?.status).toBe(200);
    const convert = await handleExamAdminRoutes(ctxFor("convert", { targetType: "quiz" }));
    expect(convert?.status).toBe(200);
    expect((await examRow()).status).toBe("converted");
  });

  it("release still releases a closed exam", async () => {
    await seed("closed");
    const res = await handleExamAdminRoutes(ctxFor("release"));
    expect(res?.status).toBe(200);
    expect((await examRow()).released_at).not.toBeNull();
  });
});
