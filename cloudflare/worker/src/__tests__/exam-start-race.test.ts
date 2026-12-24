import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleExamRoutes, ensureExamSchema } from "../exams";

/**
 * A double start must resume, not 500.
 *
 * The one-in-progress-per-student index is what actually prevents a duplicate
 * attempt: the SELECT in the start handler cannot, because two requests that
 * interleave both see none. When the loser's INSERT hit that index the error
 * escaped to the top-level handler, so a student who double-tapped Start (or
 * whose client retried a slow request) got "Internal server error" while an
 * attempt was genuinely running and the clock was going.
 *
 * The index stays; the loser now gets the winner's resume payload.
 */

const suffix = crypto.randomUUID();
const userId = `race-user-${suffix}`;
const examId = `race-exam-${suffix}`;
const contentId = `race-content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const pack = JSON.stringify({ questions: [{ id: "q1", question: "Question", options: ["A", "B"], correct: 1 }] });

function ctxFor(path: string, body?: unknown) {
  const request = new Request(`https://worker.test${path}`, {
    method: "POST",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return {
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
  } as any;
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
    VALUES (?, ?, 'Race test', 'hash', 'salt', 'student', ?, ?, 'default')`).bind(userId, userId, now, now).run();
  await env.DB.prepare(`INSERT INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
    VALUES (?, ?, 'exam', 'Race test', ?, ?, ?)`).bind(contentId, `content/exam/${contentId}`, userId, now, now).run();
  await env.EXAMS_DB.prepare(`INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id)
    VALUES (?, ?, 'Race test', 30, 'active', ?, ?, ?, 'default')`).bind(examId, contentId, userId, now, now).run();
});

afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id = ?").bind(examId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
  await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
});

describe("concurrent exam starts", () => {
  it("answers both callers with the same running attempt instead of raising the constraint", async () => {
    const path = `/v1/exams/${examId}/start`;
    const [a, b] = await Promise.all([
      handleExamRoutes(ctxFor(path)),
      handleExamRoutes(ctxFor(path)),
    ]);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    // Neither caller sees a server fault: one created the attempt (201), the
    // other was handed the same attempt to resume (200).
    expect([a!.status, b!.status].sort()).toEqual([200, 201]);
    const bodyA = await a!.json<any>();
    const bodyB = await b!.json<any>();
    expect(bodyA.attempt.id).toBe(bodyB.attempt.id);
    expect(bodyA.questions).toEqual(bodyB.questions);

    const rows = await env.EXAMS_DB.prepare("SELECT COUNT(*) AS n FROM exam_attempts WHERE exam_id = ? AND user_id = ?").bind(examId, userId).first<any>();
    expect(Number(rows?.n)).toBe(1);
  });

  it("still refuses a second attempt once one exists and is not in progress (the policy is not weakened)", async () => {
    const path = `/v1/exams/${examId}/start`;
    const started = await handleExamRoutes(ctxFor(path));
    const attemptId = (await started!.json<any>()).attempt.id;
    const submitted = await handleExamRoutes(ctxFor(`/v1/exams/${examId}/attempts/${attemptId}/submit`, { answers: { q1: 1 } }));
    expect(submitted?.status).toBe(200);

    const again = await handleExamRoutes(ctxFor(path));
    expect(again?.status).toBe(403);
    expect((await again!.json<any>()).code).toBe("single_attempt_used");
  });

  it("cannot mint a second single-policy attempt when the first submits mid-start", async () => {
    // The interleaving the one-in-progress index cannot stop: start B reads
    // "no prior attempts", its INSERT is held, attempt A starts and submits
    // in the gap, and only then does B's INSERT land — against a
    // single-attempt policy that has already been spent. The delay is
    // injected at B's INSERT so the race is deterministic.
    const path = `/v1/exams/${examId}/start`;

    let releaseInsert!: () => void;
    const insertHeld = new Promise<void>((resolve) => { releaseInsert = resolve; });
    let insertReached!: () => void;
    const insertSeen = new Promise<void>((resolve) => { insertReached = resolve; });
    const realDb = env.EXAMS_DB as any;
    const heldDb = {
      ...realDb,
      prepare(sql: string) {
        const stmt = realDb.prepare(sql);
        if (!/INSERT INTO exam_attempts/i.test(sql)) return stmt;
        return {
          bind: (...args: unknown[]) => {
            const bound = stmt.bind(...args);
            return {
              ...bound,
              run: async (...runArgs: unknown[]) => {
                insertReached();
                await insertHeld;
                return bound.run(...runArgs);
              },
              first: async (...a: unknown[]) => {
                insertReached();
                await insertHeld;
                return bound.first(...a);
              },
              all: (...a: unknown[]) => bound.all(...a),
            };
          },
        };
      },
      batch: (stmts: unknown[]) => realDb.batch(stmts),
    };
    const ctxB = ctxFor(path);
    ctxB.env = { ...ctxB.env, EXAMS_DB: heldDb };
    const startB = handleExamRoutes(ctxB);
    await insertSeen;
    const started = await handleExamRoutes(ctxFor(path));
    expect(started?.status).toBe(201);
    const attemptId = (await started!.json<any>()).attempt.id;
    const submitted = await handleExamRoutes(ctxFor(`/v1/exams/${examId}/attempts/${attemptId}/submit`, { answers: { q1: 1 } }));
    expect(submitted?.status).toBe(200);
    releaseInsert();
    const second = await startB;
    expect(second?.status).toBe(403);
    expect((await second!.json<any>()).code).toBe("single_attempt_used");
    const rows = await env.EXAMS_DB.prepare("SELECT COUNT(*) AS n FROM exam_attempts WHERE exam_id = ? AND user_id = ?").bind(examId, userId).first<any>();
    expect(Number(rows?.n)).toBe(1);
  });
});
