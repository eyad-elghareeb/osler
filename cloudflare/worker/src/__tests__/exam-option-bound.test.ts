import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleExamRoutes, ensureExamSchema } from "../exams";

/* Every question the parser accepts must be answerable through the routes.
 *
 * normalizeAnswerMap() drops any answer whose index is >= EXAM_OPTION_MAX (64),
 * while parseExamPack() accepts a question with any number of options. A pack
 * with a 70-option EMQ set therefore parses, is served to students, and every
 * answer to its late options is discarded before grading sees it — the student
 * answered and scored zero for it.
 *
 * The two bounds have to agree, and the bound has to hold on the parse side so
 * a pack can never contain a question nobody can answer.
 */

const suffix = crypto.randomUUID();
const userId = `option-bound-owner-${suffix}`;
const examId = `option-bound-exam-${suffix}`;
const contentId = `option-bound-content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const OPTION_COUNT = 70;
const CORRECT = OPTION_COUNT - 1;

let clock = Date.now();
const pack = JSON.stringify({
  questions: [
    {
      id: "q-big",
      question: "Pick the last one",
      options: Array.from({ length: OPTION_COUNT }, (_, i) => `Option ${i + 1}`),
      correct: CORRECT,
    },
  ],
});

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
    VALUES (?, ?, 'Option bound test', 'hash', 'salt', 'student', ?, ?, 'cohort-a')`)
    .bind(userId, userId, now, now).run();
  await env.DB.prepare(`INSERT INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
    VALUES (?, ?, 'exam', 'Option bound test', ?, ?, ?)`)
    .bind(contentId, `content/exam/${contentId}`, userId, now, now).run();
  await env.EXAMS_DB.prepare(`INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id)
    VALUES (?, ?, 'Option bound test', 30, 'active', ?, ?, ?, 'cohort-a')`)
    .bind(examId, contentId, userId, now, now).run();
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

describe("a question the parser accepts can be answered through the routes", () => {
  it("counts an answer to a high-numbered option instead of dropping it", async () => {
    const started = await route("POST", `/v1/exams/${examId}/start`);
    expect(started?.status).toBe(201);
    const attemptId = (await started!.json<any>()).attempt.id;

    const submitted = await route("POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, {
      answers: { "q-big": CORRECT },
    });
    expect(submitted?.status).toBe(200);

    const row = await env.EXAMS_DB
      .prepare("SELECT correct_count, total_questions FROM exam_attempts WHERE id = ?")
      .bind(attemptId)
      .first<any>();
    expect(Number(row.total_questions)).toBe(1);
    expect(Number(row.correct_count)).toBe(1);
  });
});
