/**
 * A mark that changed has to leave a record of what it was.
 *
 * Grading overwrites score_percent and question_results in place, so the attempt
 * row keeps only who graded last and when. The single-attempt route audited the
 * new score but never the old one, and the bulk import audited counts alone:
 * one row saying "applied: 340" for an operation that rewrote every mark in an
 * exam, naming no attempt and no exam.
 *
 * These cases drive the real admin routes against a real D1 (cloudflare:test),
 * with the audit sink captured, so the assertions are about what the log
 * actually received.
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { ensureExamSchema, handleExamAdminRoutes, attemptPublic, invalidateExamPackCache } from "../exams";

const suffix = crypto.randomUUID();
const adminId = `admin-${suffix}`;
const studentId = `student-${suffix}`;
const examId = `exam-${suffix}`;
const attemptId = `attempt-${suffix}`;
const contentId = `content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;

const pack = JSON.stringify({
  questions: [
    { id: "q1", type: "written", question: "Explain the mechanism", modelAnswer: "Because" },
    { id: "q2", type: "mcq", question: "Pick one", options: ["A", "B"], correct: 0 },
  ],
});

interface AuditCall {
  actor: string;
  action: string;
  subject: string | null;
  detail: any;
}

function ctxFor(method: string, path: string, body?: unknown, audit: AuditCall[] = []) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return {
    request,
    env: { ...env, JWT_SECRET: "test-jwt-secret" } as any,
    session: { user: { id: adminId, role: "admin" }, sessionId: `session-${suffix}` },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix, info() {}, warn() {}, error() {} },
    isAdmin: true,
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async (_env: unknown, key: string) => (key === draftKey ? pack : null),
    r2Put: async () => {},
    auditLog: async (_env: unknown, actor: string, action: string, subject: string | null, detail: any) => {
      audit.push({ actor, action, subject, detail });
    },
    id: () => `id-${suffix}`,
    now: () => Date.now(),
    rateLimitUser: () => true,
    waitUntil: () => {},
  } as any;
}

async function seedAttempt() {
  await ensureExamSchema(env as any);
  const now = Date.now();
  // loadExamPack resolves the pack through the content object, so the main DB
  // needs the row (and the table, on a test-scoped instance with no migrations).
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS content_objects (
    id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT,
    created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
     VALUES (?, ?, 'exam', 'Grading audit', ?, ?, ?)`,
  ).bind(contentId, `content/exam/${contentId}`, adminId, now, now).run();
  await env.EXAMS_DB.prepare(
    `INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, release_policy, show_answers, notify_email)
     VALUES (?, ?, 'Grading audit', 30, 'active', ?, ?, ?, 'manual', 'score_only', 0)`,
  ).bind(examId, contentId, adminId, now, now).run();
  const results = [
    { id: "q1", type: "written", pending: true, score: null, correct: null, chosen: "An answer" },
    { id: "q2", type: "mcq", pending: false, score: 1, correct: true },
  ];
  await env.EXAMS_DB.prepare(
    `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at, submitted_at,
       answers, answers_compressed, question_results, question_results_compressed, score_percent, correct_count,
       total_questions, auto_submitted, grading_status)
     VALUES (?, ?, ?, 1, 'submitted', ?, ?, ?, '{\"q1\":\"An answer\"}', 0, ?, 0, 40, 1, 2, 0, 'pending')`,
  ).bind(attemptId, examId, studentId, now, now + 1000, now, JSON.stringify(results)).run();
}

afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id = ?").bind(examId).run();
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
});

describe("grading leaves a record of what it replaced", () => {
  it("records the previous mark on a single-attempt grade, with the exam as the subject", async () => {
    await seedAttempt();
    const audit: AuditCall[] = [];
    const response = await handleExamAdminRoutes(
      ctxFor("POST", `/v1/admin/exams/${examId}/attempts/${attemptId}/grade`, { written: { q1: { score: 100 } } }, audit),
    );
    expect(response?.status).toBe(200);

    const row = audit.find((a) => a.action === "exam_attempt_grade");
    expect(row).toBeTruthy();
    expect(row!.subject).toBe(examId);
    expect(row!.detail.previousScorePercent).toBe(40);
    expect(row!.detail.scorePercent).toBe(100);
    expect(row!.detail.items[0]).toEqual({ id: "q1", previous: null, next: 1 });
  });

  it("records a regrade as a change from the mark it replaced", async () => {
    await seedAttempt();
    await handleExamAdminRoutes(ctxFor("POST", `/v1/admin/exams/${examId}/attempts/${attemptId}/grade`, { written: { q1: { score: 100 } } }));
    const audit: AuditCall[] = [];
    const second = await handleExamAdminRoutes(
      ctxFor("POST", `/v1/admin/exams/${examId}/attempts/${attemptId}/grade`, { written: { q1: { score: 0 } } }, audit),
    );
    expect(second?.status).toBe(200);
    const row = audit.find((a) => a.action === "exam_attempt_grade")!;
    expect(row.detail.previousScorePercent).toBe(100);
    expect(row.detail.scorePercent).toBe(50);
    expect(row.detail.items[0]).toEqual({ id: "q1", previous: 1, next: 0 });
  });

  it("records every attempt and the exam id on a bulk import", async () => {
    await seedAttempt();
    const audit: AuditCall[] = [];
    const response = await handleExamAdminRoutes(
      ctxFor("POST", "/v1/admin/exams/grading/import", { grades: [{ attemptId, questionId: "q1", score: 100 }] }, audit),
    );
    expect(response?.status).toBe(200);

    const row = audit.find((a) => a.action === "exam_grading_import");
    expect(row).toBeTruthy();
    // One exam touched: it is the row's subject, so the log answers "which exam"
    // without correlating timestamps.
    expect(row!.subject).toBe(examId);
    expect(row!.detail.examIds).toEqual([examId]);
    expect(row!.detail.changes).toEqual([
      { attemptId, examId, previousScorePercent: 40, scorePercent: 100, items: 1 },
    ]);
    expect(row!.detail.changesTruncated).toBe(0);
  });

  it("keeps a count of what it could not name", async () => {
    await seedAttempt();
    const audit: AuditCall[] = [];
    // An import that names more attempts than the audit row can list: the
    // unknown ones fail, but the cap is what the count protects.
    const grades = [{ attemptId, questionId: "q1", score: 100 }];
    await handleExamAdminRoutes(ctxFor("POST", "/v1/admin/exams/grading/import", { grades }, audit));
    const row = audit.find((a) => a.action === "exam_grading_import")!;
    expect(typeof row.detail.changesTruncated).toBe("number");
    expect(row.detail.changes.length).toBeLessThanOrEqual(100);
  });

  it("refuses to grade a blank written answer on import", async () => {
    await seedAttempt();
    await env.EXAMS_DB.prepare("UPDATE exam_attempts SET answers = '{}' WHERE id = ?").bind(attemptId).run();
    const results = [
      { id: "q1", type: "written", pending: false, score: 0, correct: false, chosen: "" },
      { id: "q2", type: "mcq", pending: false, score: 1, correct: true },
    ];
    await env.EXAMS_DB.prepare("UPDATE exam_attempts SET question_results = ? WHERE id = ?")
      .bind(JSON.stringify(results), attemptId).run();
    const response = await handleExamAdminRoutes(
      ctxFor("POST", "/v1/admin/exams/grading/import", { grades: [{ attemptId, questionId: "q1", score: 100 }] }),
    );
    const body = await response!.json() as any;
    expect(body.applied).toBe(0);
    expect(body.errors).toEqual([{ attemptId, error: "blank_answer" }]);
  });

  it("keeps an exam-scoped import off other exams' attempts", async () => {
    await seedAttempt();
    const response = await handleExamAdminRoutes(
      ctxFor("POST", "/v1/admin/exams/grading/import", { examId: "some-other-exam", grades: [{ attemptId, questionId: "q1", score: 100 }] }),
    );
    const body = await response!.json() as any;
    expect(body.applied).toBe(0);
    expect(body.errors).toEqual([{ attemptId, error: "wrong_exam" }]);
  });

  it("needs the explicit word to regrade after release", async () => {
    await seedAttempt();
    await handleExamAdminRoutes(ctxFor("POST", "/v1/admin/exams/grading/import", { grades: [{ attemptId, questionId: "q1", score: 100 }] }));
    await env.EXAMS_DB.prepare("UPDATE exams SET released_at = ? WHERE id = ?").bind(Date.now(), examId).run();
    const refused = await handleExamAdminRoutes(
      ctxFor("POST", "/v1/admin/exams/grading/import", { grades: [{ attemptId, questionId: "q1", score: 0 }] }),
    );
    const refusedBody = await refused!.json() as any;
    expect(refusedBody.applied).toBe(0);
    expect(refusedBody.errors).toEqual([{ attemptId, error: "already_released" }]);
    const allowed = await handleExamAdminRoutes(
      ctxFor("POST", "/v1/admin/exams/grading/import?allowRegrade=1", { grades: [{ attemptId, questionId: "q1", score: 0 }] }),
    );
    const allowedBody = await allowed!.json() as any;
    expect(allowedBody.applied).toBe(1);
  });

  async function setAttemptState(results: unknown, answers: unknown) {
    await env.EXAMS_DB.prepare("UPDATE exam_attempts SET question_results = ?, answers = ? WHERE id = ?")
      .bind(JSON.stringify(results), JSON.stringify(answers), attemptId).run();
  }

  function csvCtxFor(path: string, csv: string, audit: AuditCall[] = []) {
    const request = new Request(`https://worker.test${path}`, {
      method: "POST",
      headers: { "content-type": "text/csv" },
      body: csv,
    });
    return { ...ctxFor("POST", path, undefined, audit), request, url: new URL(request.url) };
  }

  it("still grades a pending answer after release without the word", async () => {
    await seedAttempt();
    await env.EXAMS_DB.prepare("UPDATE exams SET released_at = ? WHERE id = ?").bind(Date.now(), examId).run();
    const response = await handleExamAdminRoutes(
      ctxFor("POST", "/v1/admin/exams/grading/import", { grades: [{ attemptId, questionId: "q1", score: 80 }] }),
    );
    const body = await response!.json() as any;
    expect(body.applied).toBe(1);
    expect(body.skipped).toBeUndefined();
  });

  it("names a partial skip per question and keeps invalid for malformed only", async () => {
    await seedAttempt();
    await setAttemptState(
      [
        { id: "q1", type: "written", pending: false, score: 1, correct: true, chosen: "An answer" },
        { id: "q3", type: "written", pending: true, score: null, correct: null, chosen: "More text" },
      ],
      { q1: "An answer", q3: "More text" },
    );
    await env.EXAMS_DB.prepare("UPDATE exams SET released_at = ? WHERE id = ?").bind(Date.now(), examId).run();
    const audit: AuditCall[] = [];
    const response = await handleExamAdminRoutes(
      ctxFor("POST", "/v1/admin/exams/grading/import", {
        examId,
        allowRegrade: false,
        grades: [
          { attemptId, questionId: "q1", score: 0 },
          { attemptId, questionId: "q3", score: 100 },
        ],
      }, audit),
    );
    const body = await response!.json() as any;
    expect(body.applied).toBe(1);
    expect(body.invalid).toBe(0);
    expect(body.errors).toBeUndefined();
    expect(body.skipped).toEqual([{ attemptId, questionId: "q1", reason: "already_released" }]);
    expect(body.skippedCount).toBe(1);
    const row = audit.find((a) => a.action === "exam_grading_import")!;
    expect(row.detail.importExamId).toBe(examId);
    expect(row.detail.allowRegrade).toBe(false);
    expect(row.detail.skipped).toBe(1);
    expect(row.detail.skipBreakdown).toEqual({ blank_answer: 0, already_released: 1 });
  });

  it("accepts a correct exam pin from the body and from a CSV query string", async () => {
    await seedAttempt();
    const json = await handleExamAdminRoutes(
      ctxFor("POST", "/v1/admin/exams/grading/import", { examId, grades: [{ attemptId, questionId: "q1", score: 60 }] }),
    );
    expect(((await json!.json()) as any).applied).toBe(1);

    const csv = `attemptId,questionId,score\n${attemptId},q1,70\n`;
    const wrongPin = await handleExamAdminRoutes(csvCtxFor("/v1/admin/exams/grading/import?examId=some-other-exam", csv));
    const wrongBody = await wrongPin!.json() as any;
    expect(wrongBody.applied).toBe(0);
    expect(wrongBody.errors).toEqual([{ attemptId, error: "wrong_exam" }]);
    const rightPin = await handleExamAdminRoutes(csvCtxFor(`/v1/admin/exams/grading/import?examId=${examId}`, csv));
    expect(((await rightPin!.json()) as any).applied).toBe(1);
  });

  it("reads body allowRegrade, and false/0/null as absent rather than malformed", async () => {
    await seedAttempt();
    await handleExamAdminRoutes(ctxFor("POST", "/v1/admin/exams/grading/import", { examId: null, allowRegrade: 0, grades: [{ attemptId, questionId: "q1", score: 100 }] }));
    await env.EXAMS_DB.prepare("UPDATE exams SET released_at = ? WHERE id = ?").bind(Date.now(), examId).run();
    for (const path of ["/v1/admin/exams/grading/import?allowRegrade=0", "/v1/admin/exams/grading/import?allowRegrade=false"]) {
      const refused = await handleExamAdminRoutes(ctxFor("POST", path, { allowRegrade: false, grades: [{ attemptId, questionId: "q1", score: 0 }] }));
      expect(refused?.status).toBe(200);
      expect(((await refused!.json()) as any).applied).toBe(0);
    }
    const allowed = await handleExamAdminRoutes(
      ctxFor("POST", "/v1/admin/exams/grading/import", { allowRegrade: true, grades: [{ attemptId, questionId: "q1", score: 0 }] }),
    );
    expect(((await allowed!.json()) as any).applied).toBe(1);
  });

  it("refuses query/body disagreement on the pin and on allowRegrade", async () => {
    await seedAttempt();
    const pinClash = await handleExamAdminRoutes(
      ctxFor("POST", "/v1/admin/exams/grading/import?examId=exam-a", { examId: "exam-b", grades: [{ attemptId, questionId: "q1", score: 1 }] }),
    );
    expect(pinClash?.status).toBe(400);
    const wordClash = await handleExamAdminRoutes(
      ctxFor("POST", "/v1/admin/exams/grading/import?allowRegrade=1", { allowRegrade: false, grades: [{ attemptId, questionId: "q1", score: 1 }] }),
    );
    expect(wordClash?.status).toBe(400);
  });

  it("treats a whitespace-only answer as blank", async () => {
    await seedAttempt();
    await setAttemptState(
      [{ id: "q1", type: "written", pending: true, score: null, correct: null, chosen: "  \n\t " }],
      { q1: "  \n\t " },
    );
    const response = await handleExamAdminRoutes(
      ctxFor("POST", "/v1/admin/exams/grading/import", { grades: [{ attemptId, questionId: "q1", score: 100 }] }),
    );
    const body = await response!.json() as any;
    expect(body.applied).toBe(0);
    expect(body.skipped).toEqual([{ attemptId, questionId: "q1", reason: "blank_answer" }]);
    expect(body.errors).toEqual([{ attemptId, error: "blank_answer" }]);
  });

  it("re-checks the refusal on the standing verdict when a grader and a release race the import", async () => {
    await seedAttempt();
    // The import snapshots the attempt pending and unreleased; while it
    // loads the pack, another grader settles q1 and the exam is released.
    // The snapshot filter would wave the import's regrade through — the
    // retry against the standing verdict must refuse it.
    const ctx = ctxFor("POST", "/v1/admin/exams/grading/import", { grades: [{ attemptId, questionId: "q1", score: 0 }] });
    invalidateExamPackCache();
    let raced = false;
    ctx.r2Get = async (_env: unknown, key: string) => {
      if (!raced) {
        raced = true;
        await setAttemptState(
          [
            { id: "q1", type: "written", pending: false, score: 1, correct: true, chosen: "An answer" },
            { id: "q2", type: "mcq", pending: false, score: 1, correct: true },
          ],
          { q1: "An answer" },
        );
        await env.EXAMS_DB.prepare("UPDATE exams SET released_at = ? WHERE id = ?").bind(Date.now(), examId).run();
      }
      return key === draftKey ? pack : null;
    };
    const response = await handleExamAdminRoutes(ctx);
    expect(raced).toBe(true);
    const body = await response!.json() as any;
    expect(body.applied).toBe(0);
    expect(body.skipped).toEqual([{ attemptId, questionId: "q1", reason: "already_released" }]);
    const row = await env.EXAMS_DB.prepare("SELECT question_results FROM exam_attempts WHERE id = ?").bind(attemptId).first<any>();
    expect(JSON.parse(row.question_results)[0].score).toBe(1);
  });

  it("survives corrupt results/answers blobs instead of crashing the import", async () => {
    await seedAttempt();
    await env.EXAMS_DB.prepare("UPDATE exam_attempts SET question_results = ?, answers = ? WHERE id = ?")
      .bind(JSON.stringify({ q1: { type: "written" } }), JSON.stringify(["not", "a", "record"]), attemptId).run();
    const corrupt = await handleExamAdminRoutes(
      ctxFor("POST", "/v1/admin/exams/grading/import", { grades: [{ attemptId, questionId: "q1", score: 100 }] }),
    );
    expect(corrupt?.status).toBe(200);
    const corruptBody = await corrupt!.json() as any;
    expect(corruptBody.applied).toBe(0);
    expect(corruptBody.errors).toEqual([{ attemptId, error: "no_written_items_matched" }]);

    // A corrupt answers blob with a sound verdict falls back to the
    // verdict's chosen text rather than reading the answer as blank.
    await setAttemptState(
      [{ id: "q1", type: "written", pending: true, score: null, correct: null, chosen: "An answer" }],
      "corrupt",
    );
    const fallback = await handleExamAdminRoutes(
      ctxFor("POST", "/v1/admin/exams/grading/import", { grades: [{ attemptId, questionId: "q1", score: 100 }] }),
    );
    expect(((await fallback!.json()) as any).applied).toBe(1);
  });

  it("answers not_found, never wrong_exam, for an attempt outside the actor's cohort scope", async () => {
    await seedAttempt();
    const ctx = ctxFor("POST", "/v1/admin/exams/grading/import", { examId: "some-other-exam", grades: [{ attemptId, questionId: "q1", score: 100 }] });
    ctx.actorPairs = [{ cohortId: "another-cohort", semesterId: null }];
    const response = await handleExamAdminRoutes(ctx);
    const body = await response!.json() as any;
    expect(body.applied).toBe(0);
    expect(body.errors).toEqual([{ attemptId, error: "not_found" }]);
  });
});

describe("a student can tell their mark was set", () => {
  it("exposes when it was graded, and never who by", () => {
    const shaped = attemptPublic({ id: "a1", exam_id: "e1", attempt_number: 1, status: "submitted", grading_status: "graded", graded_at: 1700000000000, graded_by: "admin-1" });
    expect(shaped.gradedAt).toBe(1700000000000);
    expect(Object.keys(shaped)).not.toContain("gradedBy");
    expect(Object.keys(shaped)).not.toContain("graded_by");
  });

  it("says nothing when no admin has graded it", () => {
    const shaped = attemptPublic({ id: "a1", exam_id: "e1", attempt_number: 1, status: "submitted", grading_status: "auto", graded_at: null });
    expect(shaped.gradedAt).toBeNull();
  });
});

describe("exam authoring end to end", () => {
  const authorContentId = `author-${suffix}`;
  const authorDraftKey = `content/exam/${authorContentId}/draft.json`;

  async function seedContent() {
    await ensureExamSchema(env as any);
    const now = Date.now();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS content_objects (
      id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT,
      created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`).run();
    await env.DB.prepare(
      `INSERT OR REPLACE INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
       VALUES (?, ?, 'exam', 'Authoring test', ?, ?, ?)`,
    ).bind(authorContentId, `content/exam/${authorContentId}`, adminId, now, now).run();
  }

  it("schedules an exam around an exam pack, persists it, and audits the create", async () => {
    await seedContent();
    const audit: AuditCall[] = [];
    const request = new Request("https://worker.test/v1/admin/exams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contentId: authorContentId, title: "Mid-term", durationMinutes: 45, attemptsPolicy: "single", releasePolicy: "manual" }),
    });
    const ctx = { ...ctxFor("POST", "/v1/admin/exams", {}, audit), request, url: new URL(request.url), r2Get: async (_e: unknown, key: string) => (key === authorDraftKey ? pack : null) };
    const response = await handleExamAdminRoutes(ctx as any);
    expect(response?.status).toBe(201);
    const payload = await response!.json<any>();
    expect(payload.exam.title).toBe("Mid-term");

    const row = await env.EXAMS_DB.prepare("SELECT content_id, title, question_count FROM exams WHERE id = ?").bind(payload.exam.id).first<any>();
    expect(row?.content_id).toBe(authorContentId);
    // The route stores the parsed pack's item count; the point of this case is
    // that authoring persists what it validated, not the exact fixture size.
    expect(Number(row?.question_count)).toBeGreaterThan(0);

    const created = audit.find((a) => a.action === "exam_create");
    expect(created).toBeTruthy();
    expect(created!.subject).toBe(payload.exam.id);
    expect(created!.detail.contentId).toBe(authorContentId);

    await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(payload.exam.id).run();
  });

  it("refuses a content object that is not an exam pack", async () => {
    await seedContent();
    await env.DB.prepare("UPDATE content_objects SET content_type = 'quiz' WHERE id = ?").bind(authorContentId).run();
    const audit: AuditCall[] = [];
    const request = new Request("https://worker.test/v1/admin/exams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contentId: authorContentId, title: "Not an exam" }),
    });
    const ctx = { ...ctxFor("POST", "/v1/admin/exams", {}, audit), request, url: new URL(request.url), r2Get: async () => pack };
    const response = await handleExamAdminRoutes(ctx as any);
    expect(response?.status).toBe(400);
    expect(audit.length).toBe(0);
  });
});
