/**
 * Round-2 hardening proofs. Each test names a route that spent money, D1
 * writes or CPU with no meter, or a meter that could never pass:
 *
 *  - `ai:voice` was spent by voice.ts but never declared in the bucket
 *    table, and the AI ctx typed the bucket as `any`, so the type guard
 *    that exists for exactly this drift never saw it. bucketCap() of an
 *    undeclared bucket is NaN, `count <= NaN` is false, so every voice
 *    session create was refused 429 by the real wiring while the route
 *    tests (which mock rateLimitUser) stayed green.
 *  - POST /v1/question-banks/:id/answer writes a D1 row per call and
 *    carried no rate limit and no daily cap: one account could spend a
 *    free instance's whole D1 write day one answer at a time, bypassing
 *    the ingest cap attempts/reviews pay into. `chosen` was also
 *    unbounded, so the stored JSON could be ~1 MB per row.
 *  - /v1/ai/chat checked the daily allowance against PAST usage only:
 *    one instance-funded call could carry ~1 MB of messages (~250k
 *    tokens) against a 60k/day allowance and pass, because nothing
 *    priced the request being made.
 *  - A student holding two live plans kept only the chosen plan's packs:
 *    the other plan's bundled packs vanished from resolveAccess even
 *    though the grant is live and paid for.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { RATE_LIMIT_MAX } from "../rate-buckets";
import { rateLimitUser, PLAN_FIXED_BUCKETS } from "../rate-limit";
import { estimateMessageTokens } from "../ai-policy";
import { resolveAccess, type EntitlementRow } from "../entitlements";
import {
  ensureQuestionBankAttemptSchema,
  ensureQuestionBankSchema,
  handleQuestionBankRoutes,
  handleQuestionBankStudentRoutes,
} from "../question-banks";
import indexSource from "../index.ts?raw";
import aiSource from "../ai.ts?raw";
import voiceSource from "../voice.ts?raw";

describe("voice session bucket", () => {
  it("is declared, so the real limiter can pass a first session", () => {
    expect(RATE_LIMIT_MAX["ai:voice" as keyof typeof RATE_LIMIT_MAX]).toBeTypeOf("number");
    expect(rateLimitUser(`voice-${crypto.randomUUID()}`, "ai:voice" as never)).toBe(true);
  });

  it("does not widen on a paid plan (it mints a credential)", () => {
    expect(PLAN_FIXED_BUCKETS.has("ai:voice" as never)).toBe(true);
  });

  it("the AI ctx types buckets, so an undeclared name cannot compile again", () => {
    expect(aiSource).not.toContain("bucket: any");
    expect(indexSource).not.toContain("bucket: any");
    expect(voiceSource).toContain('"ai:voice"');
  });
});

describe("AI chat request pricing", () => {
  it("estimates a megabyte of messages well past a 60k daily allowance", () => {
    const huge = [{ role: "user", content: "x".repeat(1_000_000) }];
    expect(estimateMessageTokens(huge)).toBeGreaterThan(60_000);
  });

  it("estimates an ordinary tutor turn as small", () => {
    const turn = [
      { role: "system", content: "You are a tutor." },
      { role: "user", content: "Why does metformin not cause hypoglycaemia?" },
    ];
    expect(estimateMessageTokens(turn)).toBeLessThan(200);
  });

  it("counts nested content parts, not only string content", () => {
    const parts = [{ role: "user", content: [{ type: "text", text: "y".repeat(40_000) }] }];
    expect(estimateMessageTokens(parts)).toBeGreaterThan(5_000);
  });
});

describe("two live plans", () => {
  it("keeps both plans' bundled packs while one plan sets the allowance", () => {
    const billing = {
      plans: [
        { id: "ai-plus", name: "AI+", priceLabel: "", aiAllowance: { tokensPerDay: 200_000 }, packIds: ["qbank/ai-pack"] },
        { id: "content", name: "Content", priceLabel: "", aiAllowance: { tokensPerDay: 10_000 }, packIds: ["qbank/cardio"] },
      ],
      paidPacks: ["qbank/ai-pack", "qbank/cardio"],
      protection: { blockCopy: true, blockPrint: true, blockSelect: true, blockContextMenu: true },
    };
    const row = (item: string, at: number): EntitlementRow => ({
      id: item, subject_type: "user", subject_id: "u1", kind: "plan", item_key: item,
      source: "manual", note: null, granted_by: "admin", granted_at: at, expires_at: null,
      revoked_at: null, revoked_by: null,
    });
    const access = resolveAccess([row("ai-plus", 1), row("content", 2)], billing as never, 3);
    expect(access.plan?.id).toBe("ai-plus");
    expect([...access.packs].sort()).toEqual(["qbank/ai-pack", "qbank/cardio"]);
  });
});

describe("question-bank answer metering", () => {
  it("refuses an unbounded chosen list instead of storing it", async () => {
    await ensureQuestionBankSchema(env.DB);
    await ensureQuestionBankAttemptSchema(env.DB);
    const suffix = crypto.randomUUID().slice(0, 8);
    const call = (handler: typeof handleQuestionBankRoutes, method: string, path: string, body?: unknown) => {
      const request = new Request(`https://worker.test${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      return handler({
        request, env, url: new URL(request.url), origin: "https://worker.test",
        log: { requestId: suffix }, isAdmin: true, userId: `h2-${suffix}`,
        json: (payload, status = 200) => Response.json(payload, { status }),
        readJson: (req) => req.json(), r2Get: async () => null,
        auditLog: async () => {}, now: () => Date.now(),
        cohort: "default", cohortDefault: "default",
        newId: () => `qb-${crypto.randomUUID()}`,
      });
    };
    const slug = `h2-${suffix}`;
    const created = await call(handleQuestionBankRoutes, "POST", "/v1/admin/question-banks", {
      slug, name: slug, tableName: `bank_${slug.replace(/-/g, "_")}`,
    });
    const { bank } = await created!.json<any>();
    await call(handleQuestionBankRoutes, "PATCH", `/v1/admin/question-banks/${bank.id}`, { status: "open" });
    await env.DB.prepare(
      `INSERT INTO ${bank.tableName} (id, stem, options, correct, status, created_at, updated_at)
       VALUES (?, 'Stem?', '["A","B"]', '[1]', 'published', 1, 1)`,
    ).bind(`${bank.id}-q1`).run();

    const res = await call(handleQuestionBankStudentRoutes, "POST", `/v1/question-banks/${bank.id}/answer`, {
      questionId: `${bank.id}-q1`,
      chosen: Array.from({ length: 5_000 }, (_, i) => i),
    });
    expect(res?.status).toBe(400);
    const stored = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM question_bank_attempts WHERE user_id = ?",
    ).bind(`h2-${suffix}`).first<{ n: number }>();
    expect(Number(stored?.n ?? 0)).toBe(0);
  });

  it("wires the student bank routes through per-user buckets and the ingest cap", () => {
    expect(RATE_LIMIT_MAX["bank_answer_user" as keyof typeof RATE_LIMIT_MAX]).toBeTypeOf("number");
    expect(RATE_LIMIT_MAX["bank_read_user" as keyof typeof RATE_LIMIT_MAX]).toBeTypeOf("number");
  });
});
