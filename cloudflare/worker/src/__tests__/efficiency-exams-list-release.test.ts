/**
 * Efficiency round 108: two exam reads still scaled with the list they
 * decorated instead of the work done.
 *
 * 1. Student exam list (hub open). The decorating attempts query bound
 *    one parameter per listed exam — 151 binds for the 150-exam list
 *    below, 201 at the route's own 200-exam cap, past D1's 100-bind
 *    ceiling, so a cohort with more than 99 visible exams paid a failed
 *    hub open, not a slower one. Past 90 exams the ids now ride one
 *    JSON bind through json_each: 2 binds, one statement, same rows
 *    (153 rows_read measured locally at 150 exams, against 305 for
 *    re-running the list criteria as a subquery), and the exam rows
 *    name their columns instead of e.*.
 * 2. Grading-import release check. Every touched exam paid a fresh
 *    getExam plus a pending-count point read, sequentially — 41
 *    statements after grading for the 21-exam import below. The fresh
 *    rows and the pending counts now ride two chunked reads (90 ids a
 *    chunk, under the bind ceiling); the release flip itself stays
 *    guarded per exam in releaseExamInternal.
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureExamSchema,
  handleExamAdminRoutes,
  handleExamRoutes,
  invalidateExamPackCache,
} from "../exams";

const suffix = crypto.randomUUID();
const adminId = `admin-${suffix}`;
const studentId = `student-${suffix}`;
const cohort = `cohort-${suffix}`;
const contentId = `content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;

const pack = JSON.stringify({
  questions: [
    { id: "q1", type: "written", question: "Explain the mechanism", modelAnswer: "Because" },
    { id: "q2", type: "mcq", question: "Pick one", options: ["A", "B"], correct: 0 },
  ],
});

interface Seen { sql: string; binds: number }

function countingDb(seen: Seen[]) {
  const wrap = (stmt: any, sql: string): any => ({
    __stmt: stmt,
    bind: (...args: unknown[]) => {
      seen.push({ sql, binds: args.length });
      return wrap(stmt.bind(...args), sql);
    },
    first: (...args: unknown[]) => stmt.first(...args),
    all: () => stmt.all(),
    run: () => stmt.run(),
  });
  return {
    prepare(sql: string) {
      return wrap((env.EXAMS_DB as any).prepare(sql), sql);
    },
    batch: (statements: any[]) =>
      (env.EXAMS_DB as any).batch(statements.map((s) => s.__stmt ?? s)),
  };
}

function ctxFor(path: string, method: string, body: unknown, examsDb: unknown, session: unknown, envExtra: Record<string, unknown> = {}) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return {
    request,
    env: { ...env, EXAMS_DB: examsDb, JWT_SECRET: "test-jwt-secret", ...envExtra } as any,
    session,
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

async function seedContent() {
  await ensureExamSchema(env as any);
  const now = Date.now();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS content_objects (
    id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT,
    created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
     VALUES (?, ?, 'exam', 'Efficiency 108', ?, ?, ?)`,
  ).bind(contentId, `content/exam/${contentId}`, adminId, now, now).run();
  return now;
}

afterEach(async () => {
  invalidateExamPackCache(draftKey);
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE id LIKE ?").bind(`%${suffix}%`).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id LIKE ?").bind(`%${suffix}%`).run();
  await env.EXAMS_DB.prepare("DELETE FROM exam_folders WHERE id LIKE ?").bind(`%${suffix}%`).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
});

describe("student exam list decorates without binding every exam id", () => {
  it("a 150-exam list sends 2 binds for its attempts, decoration intact", async () => {
    const now = await seedContent();
    const folderId = `folder-${suffix}`;
    await env.EXAMS_DB.prepare(
      "INSERT INTO exam_folders (id, name, position, cohort_id, created_by, created_at, updated_at) VALUES (?, 'Folder 108', 0, ?, ?, ?, ?)",
    ).bind(folderId, cohort, adminId, now, now).run();
    const examInserts = [];
    for (let i = 0; i < 150; i++) {
      examInserts.push(env.EXAMS_DB.prepare(
        `INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at,
           release_policy, show_answers, notify_email, cohort_id, folder_id, released_at, question_count)
         VALUES (?, ?, ?, 30, ?, ?, ?, ?, 'manual', 'score_only', 0, ?, ?, ?, 2)`,
      ).bind(
        `exam-${suffix}-${i}`, contentId, `Exam ${i}`, i === 0 ? "closed" : "active",
        adminId, now + i, now + i, cohort, i === 149 ? folderId : null, i === 149 ? now : null,
      ));
    }
    // A converted exam the student sat stays off the list, attempts and all.
    examInserts.push(env.EXAMS_DB.prepare(
      `INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at,
         release_policy, show_answers, notify_email, cohort_id)
       VALUES (?, ?, 'Converted', 30, 'converted', ?, ?, ?, 'manual', 'score_only', 0, ?)`,
    ).bind(`exam-${suffix}-draft`, contentId, adminId, now + 999, now + 999, cohort));
    await env.EXAMS_DB.batch(examInserts);

    const attempt = (id: string, exam: string, status: string, score: number | null, started: number) =>
      env.EXAMS_DB.prepare(
        `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at,
           submitted_at, answers, answers_compressed, question_results, question_results_compressed,
           score_percent, correct_count, total_questions, auto_submitted, grading_status)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?, '{}', 0, '[]', 0, ?, 1, 2, 0, 'auto')`,
      ).bind(id, exam, studentId, status, started, started + 1000, started, score);
    await env.EXAMS_DB.batch([
      attempt(`attempt-${suffix}-best`, `exam-${suffix}-149`, "submitted", 80, now),
      attempt(`attempt-${suffix}-active`, `exam-${suffix}-149`, "in_progress", null, now + 10),
      attempt(`attempt-${suffix}-other`, `exam-${suffix}-148`, "submitted", 60, now),
      attempt(`attempt-${suffix}-draft`, `exam-${suffix}-draft`, "submitted", 100, now),
    ]);

    const seen: Seen[] = [];
    const session = { user: { id: studentId, role: "student", cohort_id: cohort }, sessionId: `session-${suffix}` };
    const response = await handleExamRoutes(
      ctxFor("/v1/exams", "GET", null, countingDb(seen), session, { COHORT: cohort }),
    );
    expect(response?.status).toBe(200);
    const body = await response!.json() as any;
    expect(body.exams).toHaveLength(150);
    expect(body.exams[0].id).toBe(`exam-${suffix}-149`);
    expect(body.exams[0].folderName).toBe("Folder 108");
    expect(body.exams[0].myAttempts).toBe(2);
    expect(body.exams[0].myActiveAttempt.id).toBe(`attempt-${suffix}-active`);
    expect(body.exams[0].myBestResult.scorePercent).toBe(80);
    expect(body.exams.some((e: any) => e.id === `exam-${suffix}-draft`)).toBe(false);
    expect(body.folders.map((f: any) => f.id)).toContain(folderId);

    const attemptReads = seen.filter((s) => /FROM exam_attempts WHERE user_id = \? AND exam_id IN/.test(s.sql));
    expect(attemptReads).toHaveLength(1);
    // Was 151 (one bind per listed exam plus the user), past D1's
    // 100-bind ceiling; the json_each form binds user plus the id list.
    expect(attemptReads[0].binds).toBe(2);
    expect(attemptReads[0].sql).toContain("json_each");
    const listReads = seen.filter((s) => /FROM exams e LEFT JOIN exam_folders/.test(s.sql));
    expect(listReads).toHaveLength(1);
    expect(listReads[0].sql).not.toContain("e.*");
  });
});

describe("grading import release check folds its reads", () => {
  it("a 21-exam import re-reads fresh exams in 1 statement and guards each release flip in-statement", async () => {
    const now = await seedContent();
    const results = JSON.stringify([
      { id: "q1", type: "written", pending: true, score: null, correct: null, chosen: "An answer" },
      { id: "q2", type: "mcq", pending: false, score: 1, correct: true },
    ]);
    const inserts = [];
    for (let i = 0; i < 21; i++) {
      inserts.push(env.EXAMS_DB.prepare(
        `INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at,
           release_policy, show_answers, notify_email, available_until)
         VALUES (?, ?, ?, 30, 'active', ?, ?, ?, ?, 'score_only', 0, ?)`,
      ).bind(`exam-${suffix}-g${i}`, contentId, `Grading ${i}`, adminId, now + i, now + i, i === 20 ? "manual" : "immediate", now - 1000));
      inserts.push(env.EXAMS_DB.prepare(
        `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at,
           submitted_at, answers, answers_compressed, question_results, question_results_compressed,
           score_percent, correct_count, total_questions, auto_submitted, grading_status)
         VALUES (?, ?, ?, 1, 'submitted', ?, ?, ?, '{"q1":"An answer"}', 0, ?, 0, 40, 1, 2, 0, 'pending')`,
      ).bind(`attempt-${suffix}-g${i}`, `exam-${suffix}-g${i}`, `student-${suffix}-g${i}`, now, now + 1000, now, results));
    }
    // Exam 0 keeps a second pending attempt the import does not grade:
    // its last written item has not settled, so it must not release.
    inserts.push(env.EXAMS_DB.prepare(
      `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at,
         submitted_at, answers, answers_compressed, question_results, question_results_compressed,
         score_percent, correct_count, total_questions, auto_submitted, grading_status)
       VALUES (?, ?, ?, 1, 'submitted', ?, ?, ?, '{"q1":"An answer"}', 0, ?, 0, 40, 1, 2, 0, 'pending')`,
    ).bind(`attempt-${suffix}-g0-extra`, `exam-${suffix}-g0`, `student-${suffix}-g0-extra`, now, now + 1000, now, results));
    await env.EXAMS_DB.batch(inserts);

    const seen: Seen[] = [];
    const grades = Array.from({ length: 21 }, (_, i) => ({
      attemptId: `attempt-${suffix}-g${i}`,
      questionId: "q1",
      score: 100,
    }));
    const session = { user: { id: adminId, role: "admin" }, sessionId: `session-${suffix}` };
    const response = await handleExamAdminRoutes(
      ctxFor("/v1/admin/exams/grading/import", "POST", { grades }, countingDb(seen), session),
    );
    expect(response?.status).toBe(200);
    const body = await response!.json() as any;
    expect(body.applied).toBe(21);

    // Memoised getExam once per distinct exam during grading (21), then
    // ONE fresh chunked re-read for the release check — not 21 more.
    const examReads = seen.filter((s) => /FROM exams e LEFT JOIN exam_folders/.test(s.sql));
    expect(examReads).toHaveLength(21);
    const freshReads = seen.filter((s) => /FROM exams WHERE id IN/.test(s.sql));
    expect(freshReads).toHaveLength(1);
    expect(freshReads[0].binds).toBe(21);
    // No separate pending count at all: the settled guard (window ended,
    // no in-progress attempt, no pending written grade) rides each
    // immediate exam's release flip, so the check and the flip decide
    // atomically. One
    // guarded flip per immediate exam; the manual exam never flips here.
    const pendingReads = seen.filter((s) => /grading_status = 'pending'/.test(s.sql) && /exam_id IN/.test(s.sql));
    expect(pendingReads).toHaveLength(0);
    const guardedFlips = seen.filter((s) => /UPDATE exams SET released_at/.test(s.sql) && /NOT EXISTS/.test(s.sql));
    expect(guardedFlips).toHaveLength(20);

    const released = await env.EXAMS_DB.prepare(
      "SELECT id FROM exams WHERE id LIKE ? AND released_at IS NOT NULL ORDER BY id",
    ).bind(`exam-${suffix}-g%`).all<{ id: string }>();
    const releasedIds = (released.results ?? []).map((r) => r.id);
    expect(releasedIds).toHaveLength(19);
    expect(releasedIds).not.toContain(`exam-${suffix}-g0`);
    expect(releasedIds).not.toContain(`exam-${suffix}-g20`);
  });
});
