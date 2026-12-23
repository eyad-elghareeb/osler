import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleQuestionBankRoutes, handleQuestionBankStudentRoutes, ensureQuestionBankSchema, ensureQuestionBankAttemptSchema } from "../question-banks";
import { readBundle } from "../../../../src/lib/osler/banks/bundle";

/* The whole chain, joined: register a bank, import questions into it, open it,
 * sit it as a student, and close it again.
 *
 * Every piece has its own tests; this one exists because a chain breaks where a
 * unit test cannot see - a table name that only matches in one place, a status
 * that the admin screen sets and the student query does not read, a count that
 * counts something else. The rows below are copied from the real
 * drillmed_General bundle, including its one broken row (id 652) and a
 * two-option true/false question, so the refusal is exercised through the chain
 * rather than in isolation. */

const suffix = crypto.randomUUID();
const adminId = `e2e-admin-${suffix}`;
const studentId = `e2e-student-${suffix}`;
let clock = Date.now();

// Verbatim from drillmed_General: the shapes that actually occur there.
const BUNDLE_MANIFEST = { resourceId: "drillmed_General", displayName: "DrillMed General", publisher: "DrillMed", version: "X (2025)" };
const BUNDLE_ROWS = {
  questions: [
    { id: 1, question: "Most common bone tumor in adolescents at diaphysis:", explanation: "Ewing sarcoma arises in diaphysis", corrAns: 2, pplTaken: 0, corrTaken: 0, subId: 1, questionType: 0, parentQId: 0 },
    { id: 2, question: "Sunburst pattern on X-ray is seen in:", explanation: "Osteosarcoma shows sunburst periosteal reaction.", corrAns: 1, pplTaken: 0, corrTaken: 0, subId: 1, questionType: 0, parentQId: 0 },
    { id: 3, question: "USMLE Step 1 is now pass/fail.", explanation: "Since 2022 the score is pass/fail.", corrAns: 1, pplTaken: 0, corrTaken: 0, subId: 2, questionType: 0, parentQId: 0 },
    // The broken row from the real bundle: empty stem, no answers, corrAns 0.
    { id: 652, question: "", explanation: null, corrAns: 0, pplTaken: 0, corrTaken: 0, subId: 1, questionType: 0, parentQId: 0 },
    // A question with no answers at all.
    { id: 700, question: "Question with no choices", explanation: null, corrAns: 1, pplTaken: 0, corrTaken: 0, subId: 1, questionType: 0, parentQId: 0 },
    // A marker past the end of its choices.
    { id: 701, question: "Marker out of range", explanation: null, corrAns: 5, pplTaken: 0, corrTaken: 0, subId: 1, questionType: 0, parentQId: 0 },
  ],
  answers: [
    { id: 1, qId: 1, answerId: 1, answerText: "Osteosarcoma", correctPercentage: 0 },
    { id: 2, qId: 1, answerId: 2, answerText: "Ewing sarcoma", correctPercentage: 0 },
    { id: 3, qId: 1, answerId: 3, answerText: "Chondrosarcoma", correctPercentage: 0 },
    { id: 4, qId: 1, answerId: 4, answerText: "Multiple myeloma", correctPercentage: 0 },
    { id: 5, qId: 2, answerId: 1, answerText: "Osteosarcoma", correctPercentage: 0 },
    { id: 6, qId: 2, answerId: 2, answerText: "Ewing sarcoma", correctPercentage: 0 },
    { id: 7, qId: 2, answerId: 3, answerText: "Osteoid osteoma", correctPercentage: 0 },
    { id: 8, qId: 2, answerId: 4, answerText: "Fibrosarcoma", correctPercentage: 0 },
    { id: 9, qId: 3, answerId: 1, answerText: "True", correctPercentage: 0 },
    { id: 10, qId: 3, answerId: 2, answerText: "False", correctPercentage: 0 },
    { id: 11, qId: 701, answerId: 1, answerText: "A", correctPercentage: 0 },
    { id: 12, qId: 701, answerId: 2, answerText: "B", correctPercentage: 0 },
  ],
  meta: [
    { qId: 1, source: "supabase_questions", difficulty: "medium", subjectName: "Pathology", contentHash: null, extraJson: "{}" },
    { qId: 2, source: "supabase_questions", difficulty: "medium", subjectName: "Pathology", contentHash: null, extraJson: "{}" },
    { qId: 3, source: "questionBank_chunk", difficulty: "easy", subjectName: "Ethics", contentHash: null, extraJson: "{}" },
  ],
  subjects: [{ id: 1, name: "Pathology" }, { id: 2, name: "Ethics" }],
  systems: [],
};

async function call(handler: typeof handleQuestionBankRoutes, method: string, path: string, body?: unknown, userId = adminId) {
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
  });
}

let bank: any;

beforeEach(async () => {
  await ensureQuestionBankSchema(env.DB);
  await ensureQuestionBankAttemptSchema(env.DB);
  clock += 1_000;
  const slug = `e2e-${crypto.randomUUID().slice(0, 8)}`;
  const res = await call(handleQuestionBankRoutes, "POST", "/v1/admin/question-banks", { slug, name: "DrillMed General", tableName: `bank_${slug.replace(/-/g, "_")}` });
  bank = (await res!.json<any>()).bank;
});

afterEach(async () => {
  await env.DB.prepare(`DROP TABLE IF EXISTS ${bank?.tableName ?? "none"}`).run();
  await env.DB.prepare("DELETE FROM question_banks WHERE id = ?").bind(bank?.id ?? "").run();
  await env.DB.prepare("DELETE FROM question_bank_attempts WHERE bank_id = ?").bind(bank?.id ?? "").run();
});

describe("the whole bank chain, joined", () => {
  it("registers, imports a bundle, opens, is sat by a student, and closes", async () => {
    // 1. The registry row exists and owns its table.
    expect(bank.status).toBe("draft");
    expect(bank.questionCount).toBe(0);

    // 2. The bundle maps: three good questions, three refused with reasons.
    const mapped = readBundle(BUNDLE_MANIFEST, BUNDLE_ROWS as any);
    expect(mapped.questions).toHaveLength(3);
    expect(mapped.refused.map((r) => r.id).sort()).toEqual(["652", "700", "701"]);
    expect(mapped.questions.find((q) => q.id === "3")!.options).toEqual(["True", "False"]);
    expect(mapped.questions.find((q) => q.id === "3")!.correct).toEqual([0]);
    expect(mapped.questions.every((q) => q.pplTaken === null)).toBe(true);

    // 3. The preview writes nothing and reports the refusals.
    const previewRes = await call(handleQuestionBankRoutes, "POST", `/v1/admin/question-banks/${bank.id}/backfill/preview`, {
      source: { kind: "questions", label: "drillmed_General", platform: "DrillMed", questions: mapped.questions },
    });
    const { preview } = await previewRes!.json<any>();
    expect(preview.insert).toBe(3);
    expect(preview.failed).toBe(0); // the refusals happened at the mapping step
    expect(preview.skipped).toBe(0);
    const beforeApply = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${bank.tableName}`).first<any>();
    expect(beforeApply.n).toBe(0);

    // 4. Apply writes exactly what the preview described.
    const applyRes = await call(handleQuestionBankRoutes, "POST", `/v1/admin/question-banks/${bank.id}/backfill/apply`, {
      source: { kind: "questions", label: "drillmed_General", platform: "DrillMed", questions: mapped.questions },
      signature: preview.signature,
    });
    expect(applyRes?.status).toBe(200);
    expect((await applyRes!.json<any>()).applied.inserted).toBe(3);

    // 5. The admin list counts them, and every row carries its source.
    const listed = await (await call(handleQuestionBankRoutes, "GET", "/v1/admin/question-banks"))!.json<any>();
    const row = listed.banks.find((b: any) => b.id === bank.id);
    expect(row.questionCount).toBe(3);
    const stored = await env.DB.prepare(`SELECT source_bank, source_id, ppl_taken, difficulty FROM ${bank.tableName} ORDER BY source_id`).all<any>();
    expect(stored.results?.map((r: any) => r.source_id)).toEqual(["1", "2", "3"]);
    expect(stored.results?.every((r: any) => r.source_bank === "drillmed_General")).toBe(true);
    expect(stored.results?.every((r: any) => r.ppl_taken === null)).toBe(true);
    expect(stored.results?.[0].difficulty).toBe("medium");

    // 6. While it is a draft the student cannot see it.
    const hidden = await (await call(handleQuestionBankStudentRoutes, "GET", "/v1/question-banks", undefined, studentId))!.json<any>();
    expect(hidden.banks.map((b: any) => b.id)).not.toContain(bank.id);

    // 7. Open it: now it appears, with its published count.
    await call(handleQuestionBankRoutes, "PATCH", `/v1/admin/question-banks/${bank.id}`, { status: "open" });
    const open = await (await call(handleQuestionBankStudentRoutes, "GET", "/v1/question-banks", undefined, studentId))!.json<any>();
    const shown = open.banks.find((b: any) => b.id === bank.id);
    expect(shown.questions).toBe(3);

    // 8. The questions arrive without answers or source numbers.
    const qsRes = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${bank.id}/questions`, undefined, studentId);
    const qs = await qsRes!.json<any>();
    expect(qs.questions).toHaveLength(3);
    expect(qs.questions.every((q: any) => q.correct === undefined)).toBe(true);
    expect(JSON.stringify(qs)).not.toContain("pplTaken");

    // 9. Answer one right and one wrong: the record is this bank's own.
    const target = qs.questions.find((q: any) => q.id !== undefined && q.stem.startsWith("Sunburst"));
    const right = await (await call(handleQuestionBankStudentRoutes, "POST", `/v1/question-banks/${bank.id}/answer`, { questionId: target.id, chosen: [0] }, studentId))!.json<any>();
    expect(right.correct).toBe(true);
    expect(right.bankStats).toEqual({ answered: 1, correct: 1 });
    expect(right.source).toBeNull(); // the bundle carried no pass rate

    const wrong = await (await call(handleQuestionBankStudentRoutes, "POST", `/v1/question-banks/${bank.id}/answer`, { questionId: target.id, chosen: [1] }, studentId))!.json<any>();
    expect(wrong.correct).toBe(false);
    expect(wrong.bankStats).toEqual({ answered: 2, correct: 1 });

    // 10. Close it: gone from the student's list, and its questions refuse.
    await call(handleQuestionBankRoutes, "PATCH", `/v1/admin/question-banks/${bank.id}`, { status: "closed" });
    const afterClose = await (await call(handleQuestionBankStudentRoutes, "GET", "/v1/question-banks", undefined, studentId))!.json<any>();
    expect(afterClose.banks.map((b: any) => b.id)).not.toContain(bank.id);
    const refused = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${bank.id}/questions`, undefined, studentId);
    expect(refused?.status).toBe(404);
  });
});
