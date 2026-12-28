import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleQuestionBankRoutes, handleQuestionBankStudentRoutes, ensureQuestionBankSchema, ensureQuestionBankAttemptSchema } from "../question-banks";
import { parseBillingSettings } from "../entitlements";

/* A D1 bank flagged with a paid pack is paid content in another shape: the
 * entitlement that opens the pack opens the bank, and nobody else does.
 * Before this, importing a paid pack's questions into an open bank was a
 * free door onto paid content (docs/paid-access.md). */

const suffix = crypto.randomUUID();
const adminId = `paid-admin-${suffix}`;
const buyerId = `paid-buyer-${suffix}`;
const freeId = `paid-free-${suffix}`;
const cohortBuyerId = `paid-cohort-buyer-${suffix}`;
let clock = Date.now();

const billing = parseBillingSettings({
  plans: [{ id: "pro", name: "Pro", priceLabel: "x", packIds: ["qbank/cardio"] }],
  paidPacks: ["qbank/cardio"],
});

async function call(
  handler: typeof handleQuestionBankRoutes,
  method: string,
  path: string,
  body?: unknown,
  opts: { userId?: string | null; isAdmin?: boolean; isStaff?: boolean } = {},
) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const userId = opts.userId === undefined ? adminId : opts.userId;
  return handler({
    request,
    env,
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin: opts.isAdmin ?? false,
    isStaff: opts.isStaff ?? false,
    userId: userId ?? `guest:${suffix}`,
    entitlementUserId: userId,
    entitlementCohort: "default",
    billing,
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

let paidBank: any;
let openBank: any;

beforeEach(async () => {
  await ensureQuestionBankSchema(env.DB);
  await ensureQuestionBankAttemptSchema(env.DB);
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS entitlements (
      id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
      kind TEXT NOT NULL, item_key TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual',
      note TEXT, granted_by TEXT, granted_at INTEGER NOT NULL, expires_at INTEGER,
      revoked_at INTEGER, revoked_by TEXT)`,
  ).run();
  clock += 1_000;
  const mk = async (label: string, paidPackId?: string) => {
    const slug = `${label}-${crypto.randomUUID().slice(0, 8)}`;
    const res = await call(
      handleQuestionBankRoutes,
      "POST",
      "/v1/admin/question-banks",
      { slug, name: slug, tableName: `bank_${slug.replace(/-/g, "_")}`, ...(paidPackId ? { paidPackId } : {}) },
      { isAdmin: true },
    );
    expect(res?.status).toBe(201);
    const { bank } = await res!.json<any>();
    await call(handleQuestionBankRoutes, "PATCH", `/v1/admin/question-banks/${bank.id}`, { status: "open" }, { isAdmin: true });
    await env.DB.prepare(
      `INSERT INTO ${bank.tableName} (id, stem, options, correct, explanation, status, created_at, updated_at)
       VALUES (?, 'Stem?', '["A","B"]', '[1]', 'Because.', 'published', 1, 1)`,
    ).bind(`${bank.id}-q1`).run();
    return bank;
  };
  paidBank = await mk("paid", "qbank/cardio");
  openBank = await mk("open");
  // The buyer holds the plan bundling the pack; the cohort buyer is covered
  // by a cohort pack grant. The free student holds nothing.
  await env.DB.prepare(
    "INSERT OR IGNORE INTO entitlements (id, subject_type, subject_id, kind, item_key, granted_at) VALUES (?, 'user', ?, 'plan', 'pro', ?)",
  ).bind(`ent-${suffix}-plan`, buyerId, clock).run();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO entitlements (id, subject_type, subject_id, kind, item_key, granted_at) VALUES (?, 'cohort', 'default', 'pack', 'qbank/neuro', ?)",
  ).bind(`ent-${suffix}-cohort`, clock).run();
});

describe("a paid D1 bank", () => {
  it("is omitted from a free student's list and refuses questions and answers", async () => {
    const list = await call(handleQuestionBankStudentRoutes, "GET", "/v1/question-banks", undefined, { userId: freeId });
    const { banks } = await list!.json<any>();
    expect(banks.map((b: any) => b.id)).toContain(openBank.id);
    expect(banks.map((b: any) => b.id)).not.toContain(paidBank.id);

    // Indistinguishable from a bank that does not exist: the list omits
    // this bank, so a distinct 403 would confirm it exists to anyone
    // probing ids. This door shows no purchase prompt.
    const missing = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/no-such-bank/questions`, undefined, { userId: freeId });
    const missingBody = await missing!.text();
    expect(missing?.status).toBe(404);
    const questions = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${paidBank.id}/questions`, undefined, { userId: freeId });
    expect(questions?.status).toBe(404);
    expect(await questions!.text()).toBe(missingBody);

    // Tutor mode carries answers, so it must clear the same paid gate —
    // naming a mode is never a way around the entitlement.
    const tutor = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${paidBank.id}/questions?mode=tutor`, undefined, { userId: freeId });
    expect(tutor?.status).toBe(404);
    expect(JSON.stringify(await tutor!.json<any>())).not.toContain("correctAnswers");

    const answer = await call(
      handleQuestionBankStudentRoutes,
      "POST",
      `/v1/question-banks/${paidBank.id}/answer`,
      { questionId: `${paidBank.id}-q1`, chosen: [1] },
      { userId: freeId },
    );
    expect(answer?.status).toBe(404);
    const attempts = await env.DB.prepare("SELECT COUNT(*) AS n FROM question_bank_attempts WHERE user_id = ? AND bank_id = ?")
      .bind(freeId, paidBank.id)
      .first<{ n: number }>();
    expect(attempts?.n).toBe(0);
  });

  it("answers a guest exactly as for a missing bank", async () => {
    const missing = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/no-such-bank/questions`, undefined, { userId: null });
    const res = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${paidBank.id}/questions`, undefined, { userId: null });
    expect(res?.status).toBe(404);
    expect(await res!.text()).toBe(await missing!.text());
  });

  it("opens for a plan holder bundling the pack, and for staff", async () => {
    const list = await call(handleQuestionBankStudentRoutes, "GET", "/v1/question-banks", undefined, { userId: buyerId });
    const { banks } = await list!.json<any>();
    const shown = banks.find((b: any) => b.id === paidBank.id);
    expect(shown).toBeTruthy();
    expect(shown.paid).toBe(true);

    const questions = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${paidBank.id}/questions`, undefined, { userId: buyerId });
    expect(questions?.status).toBe(200);
    // Entitled, so tutor mode serves the key like any open bank.
    const tutor = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${paidBank.id}/questions?mode=tutor`, undefined, { userId: buyerId });
    expect(tutor?.status).toBe(200);
    expect((await tutor!.json<any>()).questions[0].correctAnswers).toEqual([1]);
    const answer = await call(
      handleQuestionBankStudentRoutes,
      "POST",
      `/v1/question-banks/${paidBank.id}/answer`,
      { questionId: `${paidBank.id}-q1`, chosen: [1] },
      { userId: buyerId },
    );
    expect(answer?.status).toBe(200);

    const staff = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${paidBank.id}/questions`, undefined, {
      userId: cohortBuyerId,
      isStaff: true,
    });
    expect(staff?.status).toBe(200);
  });

  it("a cohort grant for a different pack does not open it", async () => {
    const res = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${paidBank.id}/questions`, undefined, { userId: cohortBuyerId });
    expect(res?.status).toBe(404);
  });

  it("admin can flag, reflag and clear the paid pack; a malformed id is refused", async () => {
    const bad = await call(handleQuestionBankRoutes, "PATCH", `/v1/admin/question-banks/${openBank.id}`, { paidPackId: "../etc" }, { isAdmin: true });
    expect(bad?.status).toBe(400);

    const flagged = await call(handleQuestionBankRoutes, "PATCH", `/v1/admin/question-banks/${openBank.id}`, { paidPackId: "qbank/cardio" }, { isAdmin: true });
    expect((await flagged!.json<any>()).bank.paidPackId).toBe("qbank/cardio");
    const refused = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${openBank.id}/questions`, undefined, { userId: freeId });
    expect(refused?.status).toBe(404);

    const cleared = await call(handleQuestionBankRoutes, "PATCH", `/v1/admin/question-banks/${openBank.id}`, { paidPackId: null }, { isAdmin: true });
    expect((await cleared!.json<any>()).bank.paidPackId).toBeNull();
    const open = await call(handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${openBank.id}/questions`, undefined, { userId: freeId });
    expect(open?.status).toBe(200);
  });
});
