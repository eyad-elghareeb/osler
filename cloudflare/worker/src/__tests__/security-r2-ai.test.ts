import { beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { handleAiRoutes, resetAiKeyCaches, type AiRouteCtx } from "../ai";
import { handleDecisionsGrading, type DecisionsCtx } from "../ai-decisions";
import { estimateCostMicros, estimateMessageTokens, fundableTargets, readAiSettings } from "../ai-policy";
import { ASSISTANT_SYSTEM_PROMPT, assistantTools } from "../ai-assistant";
import { analysisDecisionModel } from "../qbank-analysis";
import { boundedJsonBody, MAX_DISCOVERY_RESPONSE_BYTES } from "../../../ai-worker/src/discovery.ts";

/**
 * Security round 2 (AI): the check-then-record races chat already closed
 * with an atomic reservation, closed the same way for the assistant and
 * Decisions grading; fallback targets held to the provider allowlists the
 * primary is judged by; a bounded discovery response; and QBank analysis
 * refusing a configured model it cannot spend on instead of silently
 * falling back to a hardcoded one.
 */

function ledgerCtx(ledger: Map<string, number>) {
  const waits: Promise<unknown>[] = [];
  return {
    waits,
    readDailyCounter: async (_env: any, name: string) => ledger.get(name) ?? 0,
    sumDailyCounters: async (_env: any, prefix: string) => {
      let total = 0;
      for (const [name, value] of ledger) if (name.startsWith(prefix)) total += value;
      return total;
    },
    sumDailyCountersByDay: async (_env: any, prefix: string) => {
      let total = 0;
      for (const [name, value] of ledger) if (name.startsWith(prefix)) total += value;
      return new Map([[new Date().toISOString().slice(0, 10), total]]);
    },
    bumpDailyCounter: async (_env: any, name: string, delta: number) => {
      ledger.set(name, (ledger.get(name) ?? 0) + delta);
    },
    bumpDailyCounters: async (_env: any, entries: Array<readonly [string, number]>) => {
      for (const [name, delta] of entries) ledger.set(name, (ledger.get(name) ?? 0) + delta);
    },
    waitUntil: (promise: Promise<unknown>) => {
      waits.push(promise);
    },
  };
}

describe("Decisions grading reservation", () => {
  beforeEach(() => resetAiKeyCaches());

  function decisionsCtx(opts: { upstreamStatus?: number; delayMs?: number } = {}) {
    const ledger = new Map<string, number>();
    const base = ledgerCtx(ledger);
    const upstream: any[] = [];
    const binding = {
      async fetch(input: string, init?: RequestInit) {
        const path = String(input).replace("https://osler-ai", "");
        if (path.startsWith("/keys/instance")) return Response.json({ providers: ["google"] });
        if (path.startsWith("/keys/user")) return Response.json({ providers: [] });
        if (path === "/decisions") {
          upstream.push(JSON.parse(String(init?.body ?? "{}")));
          if (opts.delayMs) await new Promise((resolve) => setTimeout(resolve, opts.delayMs));
          const status = opts.upstreamStatus ?? 200;
          if (status !== 200) return Response.json({ error: { code: "x" } }, { status });
          return new Response(JSON.stringify({ answers: { c0: { probability: 0.9 } } }), {
            headers: {
              "content-type": "application/json",
              "x-osler-ai-usage": JSON.stringify({ input: 600, output: 0, cachedInput: 0, costUsd: 0.00006 }),
            },
          });
        }
        return Response.json({ ok: true });
      },
    };
    const ctx: DecisionsCtx = {
      env: { AI_SERVICE: binding, AI_WORKER_TOKEN: "test-token-0123456789", DB: (testEnv as any).DB },
      userId: "student-1",
      // One call estimates ~100 micro-USD (2,000 chars at chars/2, priced
      // 0.1/1M); a 150-micro day cap admits exactly one of two racing calls.
      settings: readAiSettings({
        caps: { instanceUsdPerDay: 0.00015, instanceUsdPerMonth: null, studentUsdPerDay: null },
        defaultAllowance: { tokensPerDay: 1_000_000, usdPerDay: 100 },
      }),
      body: { input: "x".repeat(2_000), questions: { c0: { type: "noul" } } },
      legacyKey: null,
      gatewayBase: "https://generativelanguage.googleapis.com/v1beta",
      origin: "https://school.example",
      log: { warn() {}, error() {}, info() {} },
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
      ...base,
    } as DecisionsCtx;
    ctx.readDailyCounterStrict = ctx.readDailyCounter;
    ctx.sumDailyCountersByDayStrict = ctx.sumDailyCountersByDay;
    (ctx as any).sumDailyCountersStrict = base.sumDailyCounters;
    return { ctx, ledger, upstream, settle: async () => { await Promise.all(base.waits); } };
  }

  it("admits exactly one of two parallel instance-funded calls at the cap", async () => {
    const h = decisionsCtx({ delayMs: 40 });
    const [a, b] = await Promise.all([
      handleDecisionsGrading(h.ctx),
      handleDecisionsGrading(h.ctx),
    ]);
    await h.settle();
    expect([a.status, b.status].sort()).toEqual([200, 429]);
    expect(h.upstream).toHaveLength(1);
    // The admitted call settles to its actual usage, no reservation left.
    expect(h.ledger.get("ai_cost_micros_inst:student-1")).toBe(60);
    expect(h.ledger.get("ai_tokens_inst:student-1")).toBe(600);
  });

  it("refunds the reservation when the instance-funded upstream refuses", async () => {
    const h = decisionsCtx({ upstreamStatus: 403 });
    const response = await handleDecisionsGrading(h.ctx);
    await h.settle();
    expect(response.status).toBe(404);
    expect(h.ledger.get("ai_cost_micros_inst:student-1") ?? 0).toBe(0);
    expect(h.ledger.get("ai_tokens_inst:student-1") ?? 0).toBe(0);
  });
});

describe("admin assistant reservation", () => {
  beforeEach(() => resetAiKeyCaches());

  function assistantCtx(opts: { upstreamStatus?: number } = {}) {
    const ledger = new Map<string, number>();
    const base = ledgerCtx(ledger);
    let chatCalls = 0;
    // The route's own estimate, priced the same way, so the cap below
    // admits one turn and the settled actual (the estimate itself) is
    // what keeps the second turn out after the first lands.
    const estInput =
      estimateMessageTokens([
        { role: "system", content: ASSISTANT_SYSTEM_PROMPT },
        { role: "user", content: "hello" },
      ]) + Math.ceil(JSON.stringify(assistantTools("admin", { publishTier: true })).length / 2);
    const estMicros = estimateCostMicros(["deepseek/deepseek-flash"], estInput, 1_024);
    const binding = {
      async fetch(input: string) {
        const path = String(input).replace("https://osler-ai", "");
        if (path.startsWith("/keys/instance")) return Response.json({ providers: ["deepseek"] });
        if (path.startsWith("/keys/user")) return Response.json({ providers: [] });
        if (path === "/chat") {
          chatCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 40));
          if (opts.upstreamStatus) {
            return Response.json({ error: "provider_error", message: "refused" }, { status: opts.upstreamStatus });
          }
          return new Response(JSON.stringify({ choices: [{ message: { content: "Done." } }] }), {
            headers: {
              "content-type": "application/json",
              "x-osler-ai-usage": JSON.stringify({
                input: 2_000, output: 40, cachedInput: 0, costUsd: estMicros / 1_000_000,
              }),
            },
          });
        }
        return Response.json({ ok: true });
      },
    };
    const ctx: AiRouteCtx = {
      request: new Request("https://school.example/v1/admin/ai/assistant", { method: "POST" }),
      env: {
        DB: (testEnv as any).DB,
        AI_SERVICE: binding,
        AI_WORKER_TOKEN: "test-token-0123456789",
        JWT_SECRET: "test-secret",
      },
      session: { user: { id: "admin-1", username: "eyad" } },
      url: new URL("https://school.example/v1/admin/ai/assistant"),
      origin: "https://school.example",
      log: { warn() {}, error() {}, info() {} },
      isAdmin: true,
      isAdminOrContent: true,
      ip: "203.0.113.9",
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
      readJson: (request: Request) => request.json() as Promise<any>,
      rateLimit: () => true,
      rateLimitUser: () => true,
      auditLog: async () => undefined,
      // A cap one assistant turn fits under and two do not, priced from the
      // same estimate the route makes (system prompt + tool schema + the
      // admin feature's output ceiling).
      readConfig: async () => {
        return {
          ai: {
            providers: ["deepseek"],
            features: { admin: { enabled: true, model: "deepseek/deepseek-flash" } },
            defaultAllowance: { tokensPerDay: 1_000_000, usdPerDay: 100 },
            caps: {
              instanceUsdPerDay: (estMicros * 1.5) / 1_000_000,
              instanceUsdPerMonth: null,
              studentUsdPerDay: null,
            },
          },
        };
      },
      mcpHost: {} as any,
      ...base,
    } as AiRouteCtx;
    ctx.readDailyCounterStrict = ctx.readDailyCounter;
    ctx.sumDailyCountersByDayStrict = ctx.sumDailyCountersByDay;
    (ctx as any).sumDailyCountersStrict = base.sumDailyCounters;
    const ask = () => {
      const request = new Request("https://school.example/v1/admin/ai/assistant", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
      });
      return handleAiRoutes({ ...ctx, request });
    };
    return { ask, ledger, estMicros, chatCalls: () => chatCalls, settle: async () => { await Promise.all(base.waits); } };
  }

  it("admits exactly one of two parallel turns at the cap", async () => {
    const h = assistantCtx();
    const [a, b] = await Promise.all([h.ask(), h.ask()]);
    await h.settle();
    expect([a!.status, b!.status].sort()).toEqual([200, 429]);
    expect(h.chatCalls()).toBe(1);
    expect(h.ledger.get("ai_cost_micros_inst:admin-1")).toBe(h.estMicros);
  });

  it("refunds the reservation when the upstream refuses", async () => {
    const h = assistantCtx({ upstreamStatus: 502 });
    const response = await h.ask();
    await h.settle();
    expect(response!.status).toBe(502);
    expect(h.ledger.get("ai_cost_micros_inst:admin-1") ?? 0).toBe(0);
    expect(h.ledger.get("ai_tokens_inst:admin-1") ?? 0).toBe(0);
  });
});

describe("fallback targets obey the provider allowlists", () => {
  const targets = [
    { provider: "deepseek", model: "deepseek/deepseek-flash" },
    { provider: "openai", model: "openai/gpt-6-luna" },
    { provider: "google", model: "google/gemini-3.5-flash-lite" },
  ];

  it("a student-funded fallback needs a student-key-allowed provider", () => {
    const settings = readAiSettings({
      providers: ["deepseek", "openai", "google"],
      studentKeyProviders: ["deepseek"],
    });
    expect(fundableTargets(settings, targets, "student").map((t) => t.provider)).toEqual(["deepseek"]);
  });

  it("an instance-funded fallback needs an offered provider", () => {
    const settings = readAiSettings({
      providers: ["deepseek"],
      studentKeyProviders: ["deepseek", "google"],
    });
    expect(fundableTargets(settings, targets, "instance").map((t) => t.provider)).toEqual([
      "deepseek",
      "google",
    ]);
  });
});

describe("QBank analysis model", () => {
  it("spends only on the configured Google decision model", () => {
    expect(analysisDecisionModel({ decisions: { enabled: true, model: "google/gemini-decision-2" } }))
      .toBe("gemini-decision-2");
    expect(analysisDecisionModel({})).toBe("gemini-decision-2");
    expect(analysisDecisionModel({ decisions: { enabled: true, model: "" } })).toBe("gemini-decision-2");
  });

  it("refuses a configured model it cannot spend on, never a silent default", () => {
    for (const model of [
      "openai/gpt-6-luna",
      "google/gemini-3.5-flash-lite",
      "google/gemini-99-ultra",
      "custom-provider/some-model",
      "../etc/passwd",
    ]) {
      expect(analysisDecisionModel({ decisions: { enabled: true, model } })).toBeNull();
    }
  });
});

describe("discovery response bound", () => {
  it("parses a normal model list", async () => {
    const response = Response.json({ data: [{ id: "m1" }] });
    expect(await boundedJsonBody(response)).toEqual({ data: [{ id: "m1" }] });
  });

  it("refuses an oversized body instead of buffering it whole", async () => {
    const big = new Response("x".repeat(MAX_DISCOVERY_RESPONSE_BYTES + 1));
    expect(await boundedJsonBody(big)).toBeNull();
    const notJson = new Response("<html>nope</html>");
    expect(await boundedJsonBody(notJson)).toBeNull();
  });
});
