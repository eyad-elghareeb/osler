import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleQuestionBankRoutes, handleQuestionBankStudentRoutes, ensureQuestionBankSchema, ensureQuestionBankAttemptSchema } from "../question-banks";

/* The student path for a D1 bank. Three things must hold: answer isolation
 * is an exam rule only (an explicit tutor list carries the key for instant
 * feedback; exam mode and a missing mode never do), the source's pass rate
 * is shown only after answering and labelled as the source's, and a
 * student's own rate is computed for the bank they are sitting and no
 * other. */

const suffix = crypto.randomUUID();
const adminId = `st-admin-${suffix}`;
const studentId = `st-student-${suffix}`;
let clock = Date.now();

async function call(handler: typeof handleQuestionBankRoutes, method: string, path: string, body?: unknown, userId = studentId, extraCtx: Record<string, unknown> = {}) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return handler({
    request,
    env,
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin: true,
    userId,
    json: (payload, status = 200) => Response.json(payload, { status }),
    readJson: (req) => req.json(),
    r2Get: async () => null,
    auditLog: async () => {},
    now: () => clock,
    cohort: "default",
    cohortDefault: "default",
    newId: () => `qb-${crypto.randomUUID()}`,
    ...extraCtx,
  });
}

let openBank: any;
let closedBank: any;

beforeEach(async () => {
  await ensureQuestionBankSchema(env.DB);
  await ensureQuestionBankAttemptSchema(env.DB);
  clock += 1_000;
  // Unique per beforeEach: the registry refuses a duplicate slug, and the tests
  // run against one database.
  const mk = async (label: string, status: string) => {
    const slug = `${label}-${crypto.randomUUID().slice(0, 8)}`;
    const res = await call(handleQuestionBankRoutes, "POST", "/v1/admin/question-banks", { slug, name: slug, tableName: `bank_${slug.replace(/-/g, "_")}` });
    const { bank } = await res!.json<any>();
    if (status !== "draft") await call(handleQuestionBankRoutes, "PATCH", `/v1/admin/question-banks/${bank.id}`, { status });
    return bank;
  };
  openBank = await mk("open", "open");
  closedBank = await mk("closed", "closed");
  for (const bank of [openBank, closedBank]) {
    await env.DB.prepare(
      `INSERT INTO ${bank.tableName} (id, stem, options, correct, explanation, ppl_taken, corr_taken, source_pass_rate, status, created_at, updated_at)
       VALUES (?, ?, '["A","B","C"]', '[1]', 'Because.', 1200, 780, 65, 'published', 1, 1)`,
    ).bind(`${bank.id}-q1`, "Which enzyme is inhibited?").run();
  }
});

describe("a student sitting a D1 bank", () => {
  it("sees only the banks that are open, and never where their rows live", async () => {
    const res = await call(handleQuestionBankStudentRoutes, "GET", "/v1/question-banks");
    expect(res?.status).toBe(200);
    const { banks } = await res!.json<any>();
    const ids = banks.map((b: any) => b.id);
    expect(ids).toContain(openBank.id);
    expect(ids).not.toContain(closedBank.id);
    const shown = banks.find((b: any) => b.id === openBank.id);
    expect(shown.questions).toBe(1);
    expect(JSON.stringify(shown)).not.toContain("bank_");
    expect(shown.dbBinding).toBeUndefined();
    expect(shown.tableName).toBeUndefined();
  });

  it("serves the questions without the answer or the source's rate", async () => {
    const res = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${openBank.id}/questions`);
    expect(res?.status).toBe(200);
    const payload = await res!.json<any>();
    expect(payload.questions).toHaveLength(1);
    const q = payload.questions[0];
    expect(q.options).toEqual(["A", "B", "C"]);
    expect(q.correct).toBeUndefined();
    expect(q.correctAnswers).toBeUndefined();
    expect(q.sourcePassRate).toBeUndefined();
    // The source's 65% must not ride along under any key — checked as a
    // value, not a substring: the bank/question ids are random UUIDs and a
    // UUID containing "65" failed this on CI while leaking nothing.
    const values: unknown[] = [];
    const collect = (v: unknown): void => {
      values.push(v);
      if (v && typeof v === "object") Object.values(v).forEach(collect);
    };
    collect(payload);
    expect(values).not.toContain(65);
    expect(values).not.toContain("65");
    // No mode named is the exam-safe default, and says so.
    expect(payload.mode).toBe("exam");
    expect("explanation" in q).toBe(false);
  });

  it("carries the key and explanation only for an explicit tutor mode", async () => {
    const tutor = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${openBank.id}/questions?mode=tutor`);
    expect(tutor?.status).toBe(200);
    const tutorPayload = await tutor!.json<any>();
    expect(tutorPayload.mode).toBe("tutor");
    expect(tutorPayload.questions[0].correctAnswers).toEqual([1]);
    expect(tutorPayload.questions[0].explanation).toBe("Because.");
    // The source's numbers still wait for the answer route, tutor or not.
    expect(tutorPayload.questions[0].sourcePassRate).toBeUndefined();

    // Exam mode: no answer field of any name, not even a null one.
    const exam = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${openBank.id}/questions?mode=exam`);
    expect(exam?.status).toBe(200);
    const examPayload = await exam!.json<any>();
    expect(examPayload.mode).toBe("exam");
    const q = examPayload.questions[0];
    for (const field of ["correct", "correctAnswers", "correctOptions", "explanation", "sourcePassRate"]) {
      expect(field in q).toBe(false);
    }
    expect(JSON.stringify(examPayload)).not.toContain("Because.");
  });

  it("refuses a tampered mode instead of guessing which sitting it is", async () => {
    for (const bad of ["mode=TUTOR", "mode=tutor%20", "mode=", "mode=timed", "mode=tutor&mode=exam", "mode=exam&mode=tutor"]) {
      const res = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${openBank.id}/questions?${bad}`);
      expect(res?.status).toBe(400);
      const payload = await res!.json<any>();
      expect(payload.code).toBe("invalid_mode");
      expect(JSON.stringify(payload)).not.toContain("Because.");
    }
  });

  it("tutor mode widens nothing: another cohort's bank still answers 404", async () => {
    const res = await call(
      handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${openBank.id}/questions?mode=tutor`,
      undefined, studentId, { cohort: "other-batch" },
    );
    expect(res?.status).toBe(404);
    expect(JSON.stringify(await res!.json<any>())).not.toContain("Because.");
  });

  it("grades after the answer, shows the source's rate as the source's, and counts per bank", async () => {
    const wrong = await call(handleQuestionBankStudentRoutes, "POST", `/v1/question-banks/${openBank.id}/answer`, { questionId: `${openBank.id}-q1`, chosen: [0] });
    expect(wrong?.status).toBe(200);
    const wrongPayload = await wrong!.json<any>();
    expect(wrongPayload.correct).toBe(false);
    expect(wrongPayload.correctAnswers).toEqual([1]);
    expect(wrongPayload.source).toEqual({ passRate: 65, sample: 1200 });
    expect(wrongPayload.bankStats).toEqual({ answered: 1, correct: 0 });

    const right = await call(handleQuestionBankStudentRoutes, "POST", `/v1/question-banks/${openBank.id}/answer`, { questionId: `${openBank.id}-q1`, chosen: [1] });
    const rightPayload = await right!.json<any>();
    expect(rightPayload.correct).toBe(true);
    expect(rightPayload.bankStats).toEqual({ answered: 2, correct: 1 });

    // The same question in another bank is a different bank's business: the
    // rate for this bank does not move.
    const other = await call(handleQuestionBankStudentRoutes, "POST", `/v1/question-banks/${closedBank.id}/answer`, { questionId: `${closedBank.id}-q1`, chosen: [1] });
    expect(other?.status).toBe(404);

    const stored = await env.DB.prepare("SELECT bank_id, correct FROM question_bank_attempts WHERE user_id = ? ORDER BY answered_at").bind(studentId).all<any>();
    expect(stored.results?.map((r: any) => [r.bank_id, r.correct])).toEqual([[openBank.id, 0], [openBank.id, 1]]);
  });

  it("says a bank is unavailable rather than empty when its table is gone", async () => {
    await env.DB.prepare(`DROP TABLE ${openBank.tableName}`).run();

    const list = await (await call(handleQuestionBankStudentRoutes, "GET", "/v1/question-banks"))!.json<any>();
    const shown = list.banks.find((b: any) => b.id === openBank.id);
    // Still listed - the bank exists - but not with a count we could not take.
    expect(shown.available).toBe(false);

    const questions = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${openBank.id}/questions`);
    expect(questions?.status).toBe(503);
    expect((await questions!.json<any>()).code).toBe("bank_unavailable");
  });

  it("defers the daily ingest counter past the answer response", async () => {
    // Autosubmit grades on the tap: the advisory counter bump must ride
    // waitUntil, not a sequential D1 round-trip before the verdict.
    const deferred: Promise<unknown>[] = [];
    const res = await call(
      handleQuestionBankStudentRoutes, "POST", `/v1/question-banks/${openBank.id}/answer`,
      { questionId: `${openBank.id}-q1`, chosen: [1] }, studentId,
      { waitUntil: (work: Promise<unknown>) => { deferred.push(work); } },
    );
    expect(res?.status).toBe(200);
    expect((await res!.json<any>()).correct).toBe(true);
    expect(deferred).toHaveLength(1);
    await Promise.all(deferred);
  });

  it("refuses an empty answer rather than recording a blank one", async () => {
    const res = await call(handleQuestionBankStudentRoutes, "POST", `/v1/question-banks/${openBank.id}/answer`, { questionId: `${openBank.id}-q1`, chosen: [] });
    expect(res?.status).toBe(400);
    expect((await res!.json<any>()).code).toBe("invalid_answer");
  });
});

/* Withdrawing a question is the bank-path version of the search slice's
 * withdrawal bug: the row is still in the table, so anything that reads it
 * without the published filter keeps serving it. These pin every reader the
 * student can reach, and pin the one place the answer is deliberately kept. */
describe("a question withdrawn while the bank stays open", () => {
  it("stops being listed, stops being counted, and cannot be answered", async () => {
    const extra = [`${openBank.id}-q2`, `${openBank.id}-q3`];
    for (const id of extra) {
      await env.DB.prepare(
        `INSERT INTO ${openBank.tableName} (id, stem, options, correct, explanation, ppl_taken, corr_taken, source_pass_rate, status, created_at, updated_at)
         VALUES (?, ?, '["A","B","C"]', '[1]', 'Because.', NULL, NULL, NULL, 'published', 2, 2)`,
      ).bind(id, `Stem ${id}`).run();
    }

    const before = await (await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${openBank.id}/questions`))!.json<any>();
    expect(before.total).toBe(3);
    const listed = await (await call(handleQuestionBankStudentRoutes, "GET", "/v1/question-banks"))!.json<any>();
    expect(listed.banks.find((b: any) => b.id === openBank.id).questions).toBe(3);

    // Answer one while it is still published, so there is a record to keep.
    const answered = await call(handleQuestionBankStudentRoutes, "POST", `/v1/question-banks/${openBank.id}/answer`, {
      questionId: `${openBank.id}-q2`,
      chosen: [1],
    });
    expect(answered!.status).toBe(200);

    // The withdrawal: a plain UPDATE, which is what the admin editor does.
    await env.DB.prepare(`UPDATE ${openBank.tableName} SET status = 'draft' WHERE id = ?`).bind(`${openBank.id}-q2`).run();

    const after = await (await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${openBank.id}/questions`))!.json<any>();
    expect(after.questions.map((q: any) => q.id)).not.toContain(`${openBank.id}-q2`);
    // The list count and the page total are cached for a minute per
    // isolate (the cost trade from the round-2 hardening, extended to
    // the page total in round 5: the window count that kept it fresh
    // read every matching row per page). The question itself is already
    // gone from the list above and unanswerable below, and the counts
    // catch up when the window passes. A withdrawal through the editor
    // route invalidates this isolate's entries at once; this direct
    // UPDATE is the out-of-band path, so it waits out the window.
    clock += 61_000;
    const retotalled = await (await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${openBank.id}/questions`))!.json<any>();
    expect(retotalled.total).toBe(2);
    const recounted = await (await call(handleQuestionBankStudentRoutes, "GET", "/v1/question-banks"))!.json<any>();
    expect(recounted.banks.find((b: any) => b.id === openBank.id).questions).toBe(2);

    // Answering it now is refused, and nothing is recorded for the attempt.
    const attemptsBefore = await env.DB.prepare("SELECT COUNT(*) AS n FROM question_bank_attempts WHERE user_id = ? AND bank_id = ?")
      .bind(studentId, openBank.id)
      .first<{ n: number }>();
    const refused = await call(handleQuestionBankStudentRoutes, "POST", `/v1/question-banks/${openBank.id}/answer`, {
      questionId: `${openBank.id}-q2`,
      chosen: [1],
    });
    expect(refused!.status).toBe(404);
    expect((await refused!.json<any>()).code).toBe("question_missing");
    const attemptsAfter = await env.DB.prepare("SELECT COUNT(*) AS n FROM question_bank_attempts WHERE user_id = ? AND bank_id = ?")
      .bind(studentId, openBank.id)
      .first<{ n: number }>();
    expect(Number(attemptsAfter?.n)).toBe(Number(attemptsBefore?.n));

    // The answer given before the withdrawal still counts. It happened, and a
    // student's own rate is their history, not a live view of the bank.
    const third = await call(handleQuestionBankStudentRoutes, "POST", `/v1/question-banks/${openBank.id}/answer`, {
      questionId: `${openBank.id}-q3`,
      chosen: [1],
    });
    expect(third!.status).toBe(200);
    expect((await third!.json<any>()).bankStats.answered).toBe(2);
  });

  it("never shows another cohort's bank, and ?cohort=all does not widen a student", async () => {
    // A bank opened for a different cohort. The registry carries the cohort
    // (migration 0038); the student path predates it, so this pins the scope
    // the merge onto dev had to add.
    const slug = `other-${crypto.randomUUID().slice(0, 8)}`;
    const created = await call(handleQuestionBankRoutes, "POST", "/v1/admin/question-banks?cohort=2027", {
      slug, name: slug, tableName: `bank_${slug.replace(/-/g, "_")}`,
    });
    const { bank: other } = await created!.json<any>();
    await call(handleQuestionBankRoutes, "PATCH", `/v1/admin/question-banks/${other.id}?cohort=2027`, { status: "open" });
    await env.DB.prepare(
      `INSERT INTO ${other.tableName} (id, stem, options, correct, explanation, status, created_at, updated_at)
       VALUES (?, 'Other cohort question?', '["A","B"]', '[0]', 'Because.', 'published', 1, 1)`,
    ).bind(`${other.id}-q1`).run();

    const listed = await (await call(handleQuestionBankStudentRoutes, "GET", "/v1/question-banks"))!.json<any>();
    expect(listed.banks.map((b: any) => b.id)).not.toContain(other.id);
    // The staff cross-cohort view is not a student switch.
    const widened = await (await call(handleQuestionBankStudentRoutes, "GET", "/v1/question-banks?cohort=all"))!.json<any>();
    expect(widened.banks.map((b: any) => b.id)).not.toContain(other.id);

    const questions = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${other.id}/questions`);
    expect(questions?.status).toBe(404);
    const answered = await call(handleQuestionBankStudentRoutes, "POST", `/v1/question-banks/${other.id}/answer`, {
      questionId: `${other.id}-q1`, chosen: [0],
    });
    expect(answered?.status).toBe(404);
    const attempts = await env.DB.prepare("SELECT COUNT(*) AS n FROM question_bank_attempts WHERE bank_id = ?")
      .bind(other.id).first<{ n: number }>();
    expect(Number(attempts?.n)).toBe(0);
  });
});

describe("the Custom tab topic selector", () => {
  async function seedTopics() {
    const rows: [string, string | null, string, string, string][] = [
      // id, chapter, tags, difficulty, status
      ["t1", "Cardiology", '["Heart failure","ECG"]', "easy", "published"],
      ["t2", "Cardiology", '["Heart failure"]', "hard", "published"],
      ["t3", "Neurology", '["Stroke"]', "easy", "published"],
      ["t4", null, "[]", "easy", "published"],
      ["t5", "Cardiology", '["ECG"]', "easy", "draft"],
    ];
    for (const [id, chapter, tags, difficulty, status] of rows) {
      await env.DB.prepare(
        `INSERT INTO ${openBank.tableName} (id, stem, options, correct, explanation, chapter, tags, difficulty, status, created_at, updated_at)
         VALUES (?, ?, '["A","B"]', '[0]', 'Because.', ?, ?, ?, ?, 1, 1)`,
      ).bind(`${openBank.id}-${id}`, `Stem ${id}?`, chapter, tags, difficulty, status).run();
    }
  }

  it("serves topics and subtopics with published-only counts, no answer key", async () => {
    await seedTopics();
    const res = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${openBank.id}/topics`);
    expect(res?.status).toBe(200);
    const payload = await res!.json<any>();
    // The beforeEach seed question is uncategorized too.
    expect(payload.total).toBe(5);
    const cardiology = payload.topics.find((topic: any) => topic.name === "Cardiology");
    expect(cardiology.count).toBe(2);
    expect(cardiology.subtopics).toContainEqual({ name: "Heart failure", count: 2 });
    expect(cardiology.subtopics).toContainEqual({ name: "ECG", count: 1 });
    expect(payload.topics.find((topic: any) => topic.name === "")?.count).toBe(2);
    expect(payload.difficulties).toContainEqual({ name: "easy", count: 3 });
    expect(JSON.stringify(payload)).not.toContain("correct");
  });

  it("filters questions by topic, subtopic and difficulty with a filtered total", async () => {
    await seedTopics();
    const byTopic = await (await call(
      handleQuestionBankStudentRoutes, "GET",
      `/v1/question-banks/${openBank.id}/questions?chapter=Cardiology`,
    ))!.json<any>();
    expect(byTopic.total).toBe(2);
    expect(byTopic.questions.every((q: any) => q.chapter === "Cardiology")).toBe(true);
    expect(byTopic.questions[0].tags).toBeDefined();
    expect(byTopic.questions[0].correct).toBeUndefined();

    const byTag = await (await call(
      handleQuestionBankStudentRoutes, "GET",
      `/v1/question-banks/${openBank.id}/questions?chapter=Cardiology&tag=${encodeURIComponent("Heart failure")}&difficulty=hard`,
    ))!.json<any>();
    expect(byTag.total).toBe(1);

    const uncategorized = await (await call(
      handleQuestionBankStudentRoutes, "GET",
      `/v1/question-banks/${openBank.id}/questions?chapter=`,
    ))!.json<any>();
    expect(uncategorized.total).toBe(2);

    // An unknown topic is an empty selection, never the whole bank, and a
    // quote-shaped value is a bound parameter that matches nothing.
    const unknown = await (await call(
      handleQuestionBankStudentRoutes, "GET",
      `/v1/question-banks/${openBank.id}/questions?chapter=${encodeURIComponent("x' OR '1'='1")}`,
    ))!.json<any>();
    expect(unknown.total).toBe(0);
    expect(unknown.questions).toHaveLength(0);
  });

  it("keeps a closed bank's topics hidden like its questions", async () => {
    const res = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${closedBank.id}/topics`);
    expect(res?.status).toBe(404);
  });
});
