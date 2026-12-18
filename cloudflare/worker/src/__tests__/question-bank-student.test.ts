import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleQuestionBankRoutes, handleQuestionBankStudentRoutes, ensureQuestionBankSchema, ensureQuestionBankAttemptSchema } from "../question-banks";

/* The student path for a D1 bank. Three things must hold: an answer is never
 * in the list payload, the source's pass rate is shown only after answering and
 * labelled as the source's, and a student's own rate is computed for the bank
 * they are sitting and no other. */

const suffix = crypto.randomUUID();
const adminId = `st-admin-${suffix}`;
const studentId = `st-student-${suffix}`;
let clock = Date.now();

async function call(handler: typeof handleQuestionBankRoutes, method: string, path: string, body?: unknown, userId = studentId) {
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
    newId: () => `qb-${crypto.randomUUID()}`,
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
    expect(JSON.stringify(payload)).not.toContain("65");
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

  it("refuses an empty answer rather than recording a blank one", async () => {
    const res = await call(handleQuestionBankStudentRoutes, "POST", `/v1/question-banks/${openBank.id}/answer`, { questionId: `${openBank.id}-q1`, chosen: [] });
    expect(res?.status).toBe(400);
    expect((await res!.json<any>()).code).toBe("invalid_answer");
  });
});
