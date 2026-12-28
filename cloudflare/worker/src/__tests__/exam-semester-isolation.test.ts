import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { handleExamRoutes, ensureExamSchema } from "../exams";

// Negative isolation: an exam stamped with one semester of a batch must
// not list or start for a student reading the sibling semester (or the
// batch level), exactly as semester content and semester banks already
// refuse. The batch-wide exam stays visible in every slice.
const suffix = crypto.randomUUID();
const userId = `sem-owner-${suffix}`;
const siblingId = `sem-sibling-${suffix}`;
const semExamId = `sem-exam-${suffix}`;
const wideExamId = `wide-exam-${suffix}`;
const brokenExamId = `broken-exam-${suffix}`;
const contentId = `sem-content-${suffix}`;
const brokenContentId = `broken-content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const pack = JSON.stringify({ questions: [{ id: "q1", question: "Question", options: ["A", "B"], correct: 1 }] });
const COHORT = `batch-${suffix.slice(0, 8)}`;
const S9 = `${COHORT}-s9`;
const S10 = `${COHORT}-s10`;
let r2Gets = 0;

async function route(
  method: string,
  path: string,
  semester: string | null,
  opts: { user?: string; body?: unknown } = {},
) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    ...(opts.body === undefined
      ? {}
      : { body: JSON.stringify(opts.body), headers: { "content-type": "application/json" } }),
  });
  return handleExamRoutes({
    request,
    env: { ...env, JWT_SECRET: "test-jwt-secret", COHORT, SEMESTER: semester } as any,
    session: { user: { id: opts.user ?? userId, role: "student", cohort_id: COHORT }, sessionId: `session-${suffix}` },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin: false,
    json: (payload: unknown, status = 200) => Response.json(payload as any, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async (_env: unknown, key: string) => {
      r2Gets += 1;
      return key === draftKey ? pack : null;
    },
    r2Put: async () => {},
    auditLog: async () => {},
    id: () => `attempt-${suffix}-${Math.random()}`,
    now: () => Date.now(),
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
  for (const id of [userId, siblingId]) {
    await env.DB.prepare(`INSERT INTO users (id, username, display_name, password_hash, password_salt, role, created_at, updated_at, cohort_id)
      VALUES (?, ?, 'Semester test', 'hash', 'salt', 'student', ?, ?, ?)`)
      .bind(id, id, now, now, COHORT).run();
  }
  for (const id of [contentId, brokenContentId]) {
    await env.DB.prepare(`INSERT INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
      VALUES (?, ?, 'exam', 'Semester test', ?, ?, ?)`)
      .bind(id, `content/exam/${id}`, userId, now, now).run();
  }
  await env.EXAMS_DB.prepare(`INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id, semester_id)
    VALUES (?, ?, 'S9 exam', 30, 'active', ?, ?, ?, ?, ?)`)
    .bind(semExamId, contentId, userId, now, now, COHORT, S9).run();
  await env.EXAMS_DB.prepare(`INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id, semester_id)
    VALUES (?, ?, 'Batch exam', 30, 'active', ?, ?, ?, ?, NULL)`)
    .bind(wideExamId, contentId, userId, now, now, COHORT).run();
  // Same semester stamp, but its pack draft is missing: a sibling must
  // still get the scope 404, never the pack-unavailable 503 that would
  // confirm the exam exists.
  await env.EXAMS_DB.prepare(`INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id, semester_id)
    VALUES (?, ?, 'S9 broken exam', 30, 'active', ?, ?, ?, ?, ?)`)
    .bind(brokenExamId, brokenContentId, userId, now, now, COHORT, S9).run();
}

afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id IN (?, ?, ?)").bind(semExamId, wideExamId, brokenExamId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id IN (?, ?, ?)").bind(semExamId, wideExamId, brokenExamId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id IN (?, ?)").bind(contentId, brokenContentId).run();
  await env.DB.prepare("DELETE FROM users WHERE id IN (?, ?)").bind(userId, siblingId).run();
});

describe("semester exam isolation for students", () => {
  it("lists and starts a semester exam only in its semester", async () => {
    await seed();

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

  it("refuses a sibling student with a warm pack cache, and never reaches the pack", async () => {
    await seed();

    // Own semester first: this start warms the per-isolate pack and
    // content-object caches, whose keys carry no semester. Authorization
    // runs before either cache is consulted, so the warm entry must not
    // become a sibling's way in.
    const started = await route("POST", `/v1/exams/${semExamId}/start`, S9);
    expect(started?.status).toBe(201);
    const attemptId = (await started!.json<any>()).attempt.id as string;
    const warmR2Gets = r2Gets;

    const sibling = { user: siblingId };
    const s10List = await route("GET", "/v1/exams", S10, sibling);
    const s10Ids = (await s10List!.json<any>()).exams.map((e: any) => e.id);
    expect(s10Ids).not.toContain(semExamId);
    expect(s10Ids).not.toContain(brokenExamId);
    expect(s10Ids).toContain(wideExamId);

    // Cross-semester start: 404, and the pack was not even read.
    const crossStart = await route("POST", `/v1/exams/${semExamId}/start`, S10, sibling);
    expect(crossStart?.status).toBe(404);
    expect(r2Gets).toBe(warmR2Gets);

    // Broken pack, cross-semester: still the scope 404, not the 503
    // its own semester gets — existence must not leak through the
    // error shape, and auth still precedes the pack load.
    expect((await route("POST", `/v1/exams/${brokenExamId}/start`, S10, sibling))?.status).toBe(404);
    expect(r2Gets).toBe(warmR2Gets);
    expect((await route("POST", `/v1/exams/${brokenExamId}/start`, S9))?.status).toBe(503);

    // Batch-wide stays startable from the sibling semester, warm
    // cache and all.
    expect((await route("POST", `/v1/exams/${wideExamId}/start`, S10, sibling))?.status).toBe(201);

    // Another student's attempt is not readable, autosavable,
    // submittable or result-readable from the sibling semester, and
    // the refusal is byte-identical to a nonexistent exam's — no
    // existence oracle.
    const foreignAttempt = await route("GET", `/v1/exams/${semExamId}/attempts/${attemptId}`, S10, sibling);
    expect(foreignAttempt?.status).toBe(404);
    const missingAttempt = await route("GET", `/v1/exams/no-such-exam-${suffix}/attempts/${attemptId}`, S10, sibling);
    expect(missingAttempt?.status).toBe(404);
    expect(await foreignAttempt!.json()).toEqual(await missingAttempt!.json());
    expect((await route("GET", `/v1/exams/${semExamId}/attempts/${attemptId}/result`, S10, sibling))?.status).toBe(404);
    expect((await route("PUT", `/v1/exams/${semExamId}/attempts/${attemptId}/progress`, S10,
      { ...sibling, body: { answers: { q1: 1 } } }))?.status).toBe(404);
    expect((await route("POST", `/v1/exams/${semExamId}/attempts/${attemptId}/submit`, S10,
      { ...sibling, body: { answers: { q1: 1 } } }))?.status).toBe(404);

    // The sibling's results list carries their batch-wide try only.
    const siblingResults = await route("GET", "/v1/exams/results", S10, sibling);
    const siblingExamIds = (await siblingResults!.json<any>()).results.map((r: any) => r.examId);
    expect(siblingExamIds).toContain(wideExamId);
    expect(siblingExamIds).not.toContain(semExamId);

    // Owner continuity, the cohort precedent (exam-cohort-attempt):
    // an attempt already started stays the owner's to resume, submit
    // and review after a semester move, and stays listed — but a NEW
    // start from the sibling semester is still refused.
    const ownerS10List = await route("GET", "/v1/exams", S10);
    expect((await ownerS10List!.json<any>()).exams.map((e: any) => e.id)).toContain(semExamId);
    expect((await route("GET", `/v1/exams/${semExamId}/attempts/${attemptId}`, S10))?.status).toBe(200);
    expect((await route("POST", `/v1/exams/${semExamId}/attempts/${attemptId}/submit`, S10,
      { body: { answers: { q1: 1 } } }))?.status).toBe(200);
    expect((await route("GET", `/v1/exams/${semExamId}/attempts/${attemptId}/result`, S10))?.status).toBe(200);
    expect((await route("POST", `/v1/exams/${semExamId}/start`, S10))?.status).toBe(404);
  });
});
