import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleExamAdminRoutes, handleExamRoutes, ensureExamSchema, invalidateExamPackCache } from "../exams";
import { questionPackKeyLoader } from "../analytics";
import { resetQuestionQualityCache } from "../question-quality-ingest";

/**
 * Security round 3 — exam integrity.
 *
 * 1. Immediate release flipped the WHOLE exam released the moment the first
 *    student submitted, so an early finisher could read the full answer key
 *    (show_answers=full) while classmates were still sitting, and a mixed
 *    pack's blank-written submit released scores while other written answers
 *    still awaited grading. The written-grading paths already held the
 *    whole-exam line; the auto path did not.
 * 2. Two exams may share one pack (resit / second cohort). Converting one
 *    retyped the shared pack to quiz/bank, making the answer key publishable
 *    while the sibling exam was still live.
 */

const suffix = crypto.randomUUID();
const contentId = `r3-content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const pack = JSON.stringify({
  questions: [{ id: "q1", question: "Question", options: ["A", "B"], correct: 1, explanation: "B is right" }],
  prompts: [{ id: "w1", prompt: "Discuss", modelAnswer: "Model", rubric: ["Point"] }],
});
const mcqPack = JSON.stringify({
  questions: [{ id: "q1", question: "Question", options: ["A", "B"], correct: 1, explanation: "B is right" }],
});
let packBody = mcqPack;
const r2Store = new Map<string, string>();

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
    r2Get: async (_env: unknown, key: string) => (key === draftKey ? packBody : r2Store.get(key) ?? null),
    r2Put: async (_env: unknown, key: string, text: string) => { r2Store.set(key, text); if (key === draftKey) packBody = text; },
    auditLog: async () => {},
    id: () => `id-${crypto.randomUUID()}`,
    now: () => Date.now(),
    rateLimitUser: () => true,
  } as any;
}

const student = (userId: string, method: string, path: string, body?: unknown) =>
  handleExamRoutes(ctxFor(userId, method, path, body));
const admin = (method: string, path: string, body?: unknown) =>
  handleExamAdminRoutes(ctxFor(`r3-admin-${suffix}`, method, path, body, true));

async function makeExam(examId: string, releasePolicy = "immediate") {
  const now = Date.now();
  await env.EXAMS_DB.prepare(
    `INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, cohort_id, release_policy, show_answers)
     VALUES (?, ?, 'R3', 30, 'active', ?, ?, ?, 'default', ?, 'full')`,
  ).bind(examId, contentId, `r3-admin-${suffix}`, now, now, releasePolicy).run();
}

async function start(userId: string, examId: string): Promise<string> {
  const res = await student(userId, "POST", `/v1/exams/${examId}/start`);
  expect(res?.status).toBe(201);
  return (await res!.json<any>()).attempt.id;
}

async function releasedAt(examId: string) {
  const row = await env.EXAMS_DB.prepare("SELECT released_at FROM exams WHERE id = ?").bind(examId).first<any>();
  return row?.released_at ?? null;
}

beforeEach(async () => {
  packBody = mcqPack;
  r2Store.clear();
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
     VALUES (?, ?, 'exam', 'R3 pack', 'en', 'default', ?, ?, ?)`,
  ).bind(contentId, `content/exam/${contentId}`, `r3-admin-${suffix}`, now, now).run();
});

afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id LIKE ?").bind(`r3-exam-%-${suffix}`).run();
  await env.EXAMS_DB.prepare("DELETE FROM exam_question_stats WHERE exam_id LIKE ?").bind(`r3-exam-%-${suffix}`).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE content_id = ?").bind(contentId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
});

describe("immediate release waits for the sitting to finish", () => {
  it("does not release the answer key while a classmate is still in progress", async () => {
    const examId = `r3-exam-imm-${suffix}`;
    await makeExam(examId);
    const aAttempt = await start(`r3-a-${suffix}`, examId);
    const bAttempt = await start(`r3-b-${suffix}`, examId);
    // The sitting's window has ended (round 5: immediate release also
    // waits until no new attempt can start); only the in-progress
    // attempt still holds the release.
    await env.EXAMS_DB.prepare("UPDATE exams SET available_until = ? WHERE id = ?")
      .bind(Date.now() - 1000, examId).run();

    const submitted = await student(`r3-a-${suffix}`, "POST", `/v1/exams/${examId}/attempts/${aAttempt}/submit`, { answers: { q1: 1 } });
    expect(submitted?.status).toBe(200);
    expect(await releasedAt(examId)).toBeNull();

    const early = await student(`r3-a-${suffix}`, "GET", `/v1/exams/${examId}/attempts/${aAttempt}/result`);
    const earlyBody = await early!.json<any>();
    expect(earlyBody.resultsPending).toBe(true);
    expect(earlyBody.questions).toBeUndefined();
    expect(earlyBody.scorePercent).toBeUndefined();

    const bSubmitted = await student(`r3-b-${suffix}`, "POST", `/v1/exams/${examId}/attempts/${bAttempt}/submit`, { answers: { q1: 0 } });
    expect(bSubmitted?.status).toBe(200);
    expect(await releasedAt(examId)).not.toBeNull();

    const after = await student(`r3-a-${suffix}`, "GET", `/v1/exams/${examId}/attempts/${aAttempt}/result`);
    const afterBody = await after!.json<any>();
    expect(afterBody.scorePercent).toBe(100);
    expect(afterBody.questions[0].answer).toBe(1);
  });

  it("a blank-written submit does not release while written grading is pending, and grading the last one waits for in-progress attempts", async () => {
    packBody = pack;
    const examId = `r3-exam-mixed-${suffix}`;
    await makeExam(examId);
    const aAttempt = await start(`r3-a-${suffix}`, examId);
    const bAttempt = await start(`r3-b-${suffix}`, examId);
    const cAttempt = await start(`r3-c-${suffix}`, examId);
    await env.EXAMS_DB.prepare("UPDATE exams SET available_until = ? WHERE id = ?")
      .bind(Date.now() - 1000, examId).run();

    // A leaves the written blank: fully auto-graded. B writes: pending.
    await student(`r3-a-${suffix}`, "POST", `/v1/exams/${examId}/attempts/${aAttempt}/submit`, { answers: { q1: 1 } });
    await student(`r3-b-${suffix}`, "POST", `/v1/exams/${examId}/attempts/${bAttempt}/submit`, { answers: { q1: 1, w1: "essay" } });
    expect(await releasedAt(examId)).toBeNull();

    // Grading the last pending written answer still must not release while
    // C is sitting.
    const graded = await admin("POST", `/v1/admin/exams/${examId}/attempts/${bAttempt}/grade`, { written: { w1: { score: 80 } } });
    expect(graded?.status).toBe(200);
    expect(await releasedAt(examId)).toBeNull();

    await student(`r3-c-${suffix}`, "POST", `/v1/exams/${examId}/attempts/${cAttempt}/submit`, { answers: { q1: 0 } });
    expect(await releasedAt(examId)).not.toBeNull();
  });
});

describe("converting a shared pack", () => {
  it("refuses to convert while a sibling exam on the same pack is live", async () => {
    const examA = `r3-exam-a-${suffix}`;
    const examB = `r3-exam-b-${suffix}`;
    await makeExam(examA, "manual");
    await makeExam(examB, "manual");

    const refused = await admin("POST", `/v1/admin/exams/${examA}/convert`, { targetType: "quiz" });
    expect(refused?.status).toBe(409);
    expect((await refused!.json<any>()).code).toBe("exam_pack_in_use");

    const obj = await env.DB.prepare("SELECT content_type FROM content_objects WHERE id = ?").bind(contentId).first<any>();
    expect(obj.content_type).toBe("exam");
    const a = await env.EXAMS_DB.prepare("SELECT status FROM exams WHERE id = ?").bind(examA).first<any>();
    expect(a.status).toBe("active");

    // Once the sibling is gone the convert proceeds as before.
    await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examB).run();
    const converted = await admin("POST", `/v1/admin/exams/${examA}/convert`, { targetType: "quiz" });
    expect(converted?.status).toBe(200);
  });

  it("refuses to schedule a new exam on a pack whose convert already claimed it", async () => {
    const examA = `r3-exam-a-${suffix}`;
    await makeExam(examA, "manual");
    // The convert claim landed (status flipped) but the pack row has not
    // been retyped yet — the window a racing create used to slip through.
    await env.EXAMS_DB.prepare("UPDATE exams SET status = 'converted', converted_at = ? WHERE id = ?").bind(Date.now(), examA).run();

    const created = await admin("POST", "/v1/admin/exams", {
      contentId, durationMinutes: 30, attemptsPolicy: "single", releasePolicy: "manual", cohortId: "default",
    });
    expect(created?.status).toBe(409);
    const rows = await env.EXAMS_DB.prepare("SELECT COUNT(*) AS n FROM exams WHERE content_id = ?").bind(contentId).first<any>();
    expect(Number(rows.n)).toBe(1);
  });
});

describe("tutor question-quality ingest never reads an exam pack's key", () => {
  it("resolves no answer key for an exam pack, and still resolves a quiz pack", async () => {
    resetQuestionQualityCache();
    await (env as any).CONTENT.put(draftKey, mcqPack);
    const loadKey = questionPackKeyLoader(env as any);
    expect(await loadKey(contentId)).toBeNull();

    const quizId = `r3-quiz-${suffix}`;
    const now = Date.now();
    await env.DB.prepare(
      `INSERT OR REPLACE INTO content_objects (id, r2_key_base, content_type, title, language, cohort_id, created_by, created_at, updated_at)
       VALUES (?, ?, 'quiz', 'R3 quiz', 'en', 'default', ?, ?, ?)`,
    ).bind(quizId, `content/quiz/${quizId}`, `r3-admin-${suffix}`, now, now).run();
    await (env as any).CONTENT.put(`content/quiz/${quizId}/published.json`, mcqPack);
    const quizKey = await loadKey(quizId);
    expect(quizKey?.items.get("q1")?.correct).toEqual([1]);
    await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(quizId).run();
    resetQuestionQualityCache();
  });
});
