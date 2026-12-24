import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleQuestionBankRoutes, handleQuestionBankStudentRoutes, ensureQuestionBankSchema, ensureQuestionBankAttemptSchema } from "../question-banks";
import fixture from "./fixtures/drillmed-general.json";

/* The real bundle, through the whole chain, on a local D1.
 *
 * The fixture is the output of the mapper on the actual drillmed_General
 * bundle he sent: 1,282 questions in, 1,281 mapped, and the one broken row
 * (id 652) refused. This runs those 1,281 through the preview, the apply, the
 * admin count and a student sitting the bank - which is the part no unit test
 * covers: a chain can break on a table name, a status the student query does
 * not read, or a count that counts something else.
 *
 * It also answers, at this size, whether one table can hold a bank: 1,281 rows
 * is the biggest real bank we have. */

const suffix = crypto.randomUUID();
const adminId = `real-admin-${suffix}`;
const studentId = `real-student-${suffix}`;
let clock = Date.now();
let bank: any;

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

beforeEach(async () => {
  await ensureQuestionBankSchema(env.DB);
  await ensureQuestionBankAttemptSchema(env.DB);
  clock += 1_000;
  const slug = `real-${crypto.randomUUID().slice(0, 8)}`;
  const res = await call(handleQuestionBankRoutes, "POST", "/v1/admin/question-banks", { slug, name: "DrillMed General", tableName: `bank_${slug.replace(/-/g, "_")}` });
  bank = (await res!.json<any>()).bank;
});

afterEach(async () => {
  await env.DB.prepare(`DROP TABLE IF EXISTS ${bank?.tableName ?? "none"}`).run();
  await env.DB.prepare("DELETE FROM question_banks WHERE id = ?").bind(bank?.id ?? "").run();
  await env.DB.prepare("DELETE FROM question_bank_attempts WHERE bank_id = ?").bind(bank?.id ?? "").run();
});

describe("drillmed_General, end to end", () => {
  it("imports the real bundle's 1,281 questions and a student sits the bank", async () => {
    expect(fixture.questions).toHaveLength(1281);
    expect(fixture.refused).toHaveLength(1);
    expect(fixture.refused[0]).toEqual({ id: "652", reason: "empty_stem" });

    const source = { kind: "questions", label: fixture.manifest.resourceId, platform: fixture.manifest.publisher, questions: fixture.questions };

    // Preview first: nothing written, and the count is the bundle's own.
    const previewRes = await call(handleQuestionBankRoutes, "POST", `/v1/admin/question-banks/${bank.id}/backfill/preview`, { source });
    expect(previewRes?.status).toBe(200);
    const { preview } = await previewRes!.json<any>();
    expect(preview.insert).toBe(1281);
    expect(preview.skipped).toBe(0);
    expect(preview.failed).toBe(0);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${bank.tableName}`).first<any>()).n).toBe(0);

    // Apply: exactly what the preview described, over bounded passes —
    // one pass may write 3,000 billed rows on the free plan, so a
    // 1,281-question bundle lands in two preview/apply rounds and the
    // second preview is exactly the remaining delta.
    const startedAt = Date.now();
    let signature = preview.signature;
    let totalInserted = 0;
    for (let pass = 0; ; pass++) {
      expect(pass).toBeLessThan(5);
      const applyRes = await call(handleQuestionBankRoutes, "POST", `/v1/admin/question-banks/${bank.id}/backfill/apply`, { source, signature });
      expect(applyRes?.status).toBe(200);
      const { applied } = await applyRes!.json<any>();
      expect(applied.rowsWritten).toBeLessThanOrEqual(3000);
      totalInserted += applied.inserted;
      if (applied.complete) break;
      const again = await (await call(handleQuestionBankRoutes, "POST", `/v1/admin/question-banks/${bank.id}/backfill/preview`, { source }))!.json<any>();
      expect(again.preview.insert).toBe(applied.remaining);
      signature = again.preview.signature;
    }
    const applyMs = Date.now() - startedAt;
    expect(totalInserted).toBe(1281);
    console.log(`[e2e] apply of 1,281 questions took ${applyMs}ms`);

    // The rows are there, with their source identity and no invented numbers.
    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${bank.tableName}`).first<any>();
    expect(count.n).toBe(1281);
    const sample = await env.DB.prepare(`SELECT source_bank, source_platform, ppl_taken, corr_taken, choice_stats, difficulty FROM ${bank.tableName} LIMIT 5`).all<any>();
    expect(sample.results?.every((r: any) => r.source_bank === "drillmed_General")).toBe(true);
    expect(sample.results?.every((r: any) => r.source_platform === "DrillMed")).toBe(true);
    expect(sample.results?.every((r: any) => r.ppl_taken === null && r.corr_taken === null && r.choice_stats === null)).toBe(true);
    expect(sample.results?.every((r: any) => ["easy", "medium", "hard"].includes(r.difficulty))).toBe(true);

    // The admin list counts them, and a second import of the same bundle finds
    // everything already there rather than duplicating it.
    const listed = await (await call(handleQuestionBankRoutes, "GET", "/v1/admin/question-banks"))!.json<any>();
    expect(listed.banks.find((b: any) => b.id === bank.id).questionCount).toBe(1281);
    const again = await (await call(handleQuestionBankRoutes, "POST", `/v1/admin/question-banks/${bank.id}/backfill/preview`, { source }))!.json<any>();
    expect(again.preview.insert).toBe(0);
    expect(again.preview.skipped).toBe(1281);

    // Open, then sit it.
    await call(handleQuestionBankRoutes, "PATCH", `/v1/admin/question-banks/${bank.id}`, { status: "open" });
    const openBanks = await (await call(handleQuestionBankStudentRoutes, "GET", "/v1/question-banks", undefined, studentId))!.json<any>();
    expect(openBanks.banks.find((b: any) => b.id === bank.id).questions).toBe(1281);

    const qs = await (await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${bank.id}/questions?limit=20`, undefined, studentId))!.json<any>();
    expect(qs.total).toBe(1281);
    expect(qs.questions).toHaveLength(20);
    expect(qs.questions.every((q: any) => q.correct === undefined)).toBe(true);

    // The two-option true/false question is a real shape in this bundle: its
    // options come through as two, not padded to four.
    const twoOption = await env.DB.prepare(`SELECT id, options FROM ${bank.tableName} WHERE json_array_length(options) = 2 LIMIT 1`).first<any>();
    expect(twoOption).toBeTruthy();

    const answered = await (await call(handleQuestionBankStudentRoutes, "POST", `/v1/question-banks/${bank.id}/answer`, { questionId: qs.questions[0].id, chosen: [0] }, studentId))!.json<any>();
    expect(answered.bankStats.answered).toBe(1);
    expect(answered.source).toBeNull();

    // Closing takes it out of the student's reach.
    await call(handleQuestionBankRoutes, "PATCH", `/v1/admin/question-banks/${bank.id}`, { status: "closed" });
    const afterClose = await (await call(handleQuestionBankStudentRoutes, "GET", "/v1/question-banks", undefined, studentId))!.json<any>();
    expect(afterClose.banks.map((b: any) => b.id)).not.toContain(bank.id);
    // Importing 1,281 rows through the real apply path takes seconds on its
    // own; the default 5s test timeout made this a coin flip under load.
  }, 60_000);
});
