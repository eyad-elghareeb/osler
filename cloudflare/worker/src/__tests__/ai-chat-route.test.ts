import { describe, expect, it, beforeEach } from "vitest";
import { handleAiRoutes, resetAiKeyCaches, type AiRouteCtx } from "../ai";

// The chat route, end to end inside the main worker, with a fake environment.
//
// The policy tests prove the rules; this proves the wiring. It goes through
// handleAiRoutes the way index.ts does, with a stubbed AI worker on the service
// binding and an in-memory ledger, and it checks what actually matters before
// anyone points this at a real instance: that a cap stops the call before the
// AI worker is ever asked, and that a student's own key walks past the same cap
// at the same moment.

interface Harness {
  ctx: AiRouteCtx;
  ledger: Map<string, number>;
  /** Paths the stubbed AI worker was asked for, in order. */
  calls: string[];
}

function harness(opts: {
  config?: Record<string, unknown>;
  instanceProviders?: string[];
  studentProviders?: string[];
  ledger?: Record<string, number>;
} = {}): Harness {
  const ledger = new Map<string, number>(Object.entries(opts.ledger ?? {}));
  const calls: string[] = [];
  const instance = opts.instanceProviders ?? ["deepseek"];
  const student = opts.studentProviders ?? [];

  const binding = {
    async fetch(input: string, init?: RequestInit) {
      const path = String(input).replace("https://osler-ai", "");
      calls.push(`${init?.method ?? "GET"} ${path.split("?")[0]}`);
      if (path.startsWith("/keys/instance")) {
        return new Response(JSON.stringify({ providers: instance }), { headers: { "content-type": "application/json" } });
      }
      if (path.startsWith("/keys/user")) {
        return new Response(JSON.stringify({ providers: student }), { headers: { "content-type": "application/json" } });
      }
      if (path === "/chat") {
        // A non-streamed answer with the usage in a header, the shape the AI
        // worker returns when the caller asks for a complete response.
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          headers: {
            "content-type": "application/json",
            "x-osler-ai-usage": JSON.stringify({ input: 100, output: 20, cachedInput: 0, costUsd: 0.0001 }),
          },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    },
  };

  const config = opts.config ?? {
    ai: {
      providers: ["deepseek"],
      features: { explain: { enabled: true, model: "deepseek/deepseek-flash" } },
      defaultAllowance: { tokensPerDay: 100_000, usdPerDay: 5 },
      caps: { instanceUsdPerDay: 2, instanceUsdPerMonth: 40, studentUsdPerDay: 0.25 },
    },
  };

  const ctx: AiRouteCtx = {
    request: new Request("https://school.example/v1/ai/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        feature: "explain",
        stream: false,
        messages: [{ role: "user", content: "Explain the JVP in aortic stenosis." }],
      }),
    }),
    env: { AI_SERVICE: binding, AI_WORKER_TOKEN: "test-token-0123456789" },
    session: { user: { id: "user-1" } },
    url: new URL("https://school.example/v1/ai/chat"),
    origin: "https://school.example",
    log: { warn() {}, error() {}, info() {} },
    isAdmin: false,
    ip: "203.0.113.9",
    json: (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
    readJson: (request: Request) => request.json() as Promise<any>,
    rateLimit: () => true,
    rateLimitUser: () => true,
    readDailyCounter: async (_env, name) => ledger.get(name) ?? 0,
    bumpDailyCounter: async (_env, name, delta) => {
      ledger.set(name, (ledger.get(name) ?? 0) + delta);
    },
    sumDailyCounters: async (_env, prefix, fromDay, toDay) => {
      // The harness keeps one day's rows, so a range that excludes it must sum
      // to nothing: that is the reset boundary in miniature.
      const today = new Date().toISOString().slice(0, 10);
      if (fromDay > today || toDay < today) return 0;
      let total = 0;
      for (const [name, value] of ledger) if (name.startsWith(prefix)) total += value;
      return total;
    },
    sumDailyCountersByDay: async (_env, prefix, fromDay, toDay) => {
      const today = new Date().toISOString().slice(0, 10);
      if (fromDay > today || toDay < today) return new Map();
      let total = 0;
      for (const [name, value] of ledger) if (name.startsWith(prefix)) total += value;
      return new Map([[today, total]]);
    },
    auditLog: async () => undefined,
    waitUntil: () => undefined,
    readConfig: async () => config,
  };

  ctx.readDailyCounterStrict = ctx.readDailyCounter;

  ctx.sumDailyCountersByDayStrict = ctx.sumDailyCountersByDay;
    ctx.sumDailyCountersStrict = ctx.sumDailyCounters;

  return { ctx, ledger, calls };
}

/** Micro-dollars in the ledger for the instance-funded cost of one student. */
const MICROS_PER_DOLLAR = 1_000_000;

beforeEach(() => {
  // The key cache is per-isolate and would otherwise leak between cases.
  resetAiKeyCaches();
});

describe("POST /v1/ai/chat: the instance ceiling", () => {
  it("refuses an instance-funded call before the AI worker is asked", async () => {
    const { ctx, calls } = harness({ ledger: { "ai_cost_micros_inst:user-1": 2 * MICROS_PER_DOLLAR } });
    const response = await handleAiRoutes(ctx);
    const body = (await response!.json()) as Record<string, any>;

    expect(response!.status).toBe(429);
    expect(body.code).toBe("ai_cap_reached");
    expect(body.reason).toBe("instance_day");
    expect(body.capUsd).toBe(2);
    expect(body.resetsAt).toMatch(/T00:00:00Z$/);
    // The whole point: nothing was spent finding out.
    expect(calls).not.toContain("POST /chat");
  });

  it("lets a student-funded call through at the same moment", async () => {
    // Same ledger, so the instance is over its daily ceiling; this student has
    // their own key, so the call is not the instance's to refuse.
    const { ctx, calls } = harness({
      ledger: { "ai_cost_micros_inst:user-1": 2 * MICROS_PER_DOLLAR },
      studentProviders: ["deepseek"],
    });
    const response = await handleAiRoutes(ctx);

    expect(response!.status).toBe(200);
    expect(calls).toContain("POST /chat");
    const body = (await response!.text());
    expect(body).toContain("ok");
    // The usage event never reaches the browser.
    expect(body).not.toContain("osler-usage");
    expect(body).not.toContain("costUsd");
  });

  it("refuses on the monthly ceiling when the day is still fine", async () => {
    const { ctx, calls } = harness({ ledger: { "ai_cost_micros_inst:user-1": 40 * MICROS_PER_DOLLAR } });
    // The daily ceiling is 2, so the day is the one that trips first; raise it
    // so the month is what refuses.
    (ctx as any).readConfig = async () => ({
      ai: {
        providers: ["deepseek"],
        features: { explain: { enabled: true, model: "deepseek/deepseek-flash" } },
        defaultAllowance: { tokensPerDay: 1_000_000, usdPerDay: 100 },
        caps: { instanceUsdPerDay: 100, instanceUsdPerMonth: 40, studentUsdPerDay: 0.25 },
      },
    });
    const response = await handleAiRoutes(ctx);
    const body = (await response!.json()) as Record<string, any>;

    expect(response!.status).toBe(429);
    expect(body.reason).toBe("instance_month");
    expect(body.resetsAt).toMatch(/-01T00:00:00Z$/);
    expect(calls).not.toContain("POST /chat");
  });

  it("counts what it spends, so the next call sees it", async () => {
    const { ctx, ledger } = harness({ config: { ai: { providers: ["deepseek"], features: { explain: { enabled: true, model: "deepseek/deepseek-flash" } }, defaultAllowance: { tokensPerDay: 100_000, usdPerDay: 5 }, caps: { instanceUsdPerDay: 0.01, instanceUsdPerMonth: 40, studentUsdPerDay: 0.25 } } } });
    const first = await handleAiRoutes(ctx);
    expect(first!.status).toBe(200);
    // The harness's waitUntil is a no-op, so the write is awaited by the relay
    // before the body is read; give it a tick and read the ledger.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ledger.get("ai_cost_micros_inst:user-1") ?? 0).toBeGreaterThan(0);
  });
});

describe("POST /v1/ai/chat: the per-student ceiling", () => {
  it("refuses only the student who reached it", async () => {
    const { ctx, calls } = harness({ ledger: { "ai_cost_micros_inst:user-1": Math.round(0.25 * MICROS_PER_DOLLAR) } });
    const response = await handleAiRoutes(ctx);
    const body = (await response!.json()) as Record<string, any>;

    expect(response!.status).toBe(429);
    expect(body.reason).toBe("student_day");
    expect(body.capUsd).toBe(0.25);
    expect(calls).not.toContain("POST /chat");
  });

  it("does not cap a student whose own key pays", async () => {
    const { ctx } = harness({
      ledger: { "ai_cost_micros_inst:user-1": Math.round(0.25 * MICROS_PER_DOLLAR) },
      studentProviders: ["deepseek"],
    });
    const response = await handleAiRoutes(ctx);
    expect(response!.status).toBe(200);
  });
});

describe("POST /v1/ai/chat: no ceiling configured", () => {
  it("does not refuse when every cap is empty", async () => {
    const { ctx } = harness({
      // Generous allowance, no caps: the allowance is a different limit and
      // this test is about the caps.
      config: { ai: { providers: ["deepseek"], features: { explain: { enabled: true, model: "deepseek/deepseek-flash" } }, defaultAllowance: { tokensPerDay: 1_000_000, usdPerDay: 100 }, caps: { instanceUsdPerDay: null, instanceUsdPerMonth: null, studentUsdPerDay: null } } },
      ledger: { "ai_cost_micros_inst:user-1": 9 * MICROS_PER_DOLLAR },
    });
    const response = await handleAiRoutes(ctx);
    expect(response!.status).toBe(200);
  });
});

describe("GET /v1/ai/usage", () => {
  it("shows the student their spend and the cap it is measured against", async () => {
    const { ctx } = harness({ ledger: { "ai_cost_micros_inst:user-1": 120_000, "ai_tokens_inst:user-1": 1_840 } });
    (ctx as any).request = new Request("https://school.example/v1/ai/usage");
    (ctx as any).url = new URL("https://school.example/v1/ai/usage");
    const response = await handleAiRoutes(ctx);
    const body = (await response!.json()) as Record<string, any>;

    expect(response!.status).toBe(200);
    expect(body.spend.studentUsdToday).toBeCloseTo(0.12, 6);
    expect(body.caps.studentUsdPerDay).toBe(0.25);
    expect(body.today.tokens).toBe(1_840);
    expect(body.resetsAt).toMatch(/T00:00:00Z$/);
  });
});

describe("POST /v1/ai/chat: a feature's own system prompt", () => {
  it("goes first in the messages when an admin wrote one", async () => {
    let sent: any = null;
    const { ctx } = harness();
    const binding = (ctx.env as any).AI_SERVICE;
    const original = binding.fetch;
    binding.fetch = async (input: string, init?: RequestInit) => {
      if (String(input).includes("/chat")) sent = JSON.parse(String(init?.body ?? "{}"));
      return original(input, init);
    };
    (ctx as any).readConfig = async () => ({
      ai: {
        providers: ["deepseek"],
        features: {
          explain: {
            enabled: true,
            model: "deepseek/deepseek-flash",
            prompt: "Answer in two sentences, and name the mechanism.",
          },
        },
        defaultAllowance: { tokensPerDay: 1_000_000, usdPerDay: 100 },
        caps: { instanceUsdPerDay: 50, instanceUsdPerMonth: 500, studentUsdPerDay: 5 },
      },
    });

    const response = await handleAiRoutes(ctx);
    expect(response!.status).toBe(200);
    expect(sent.body.messages[0]).toEqual({
      role: "system",
      content: "Answer in two sentences, and name the mechanism.",
    });
    expect(sent.body.messages[1].role).toBe("user");
  });

  it("sends the caller's messages untouched when there is no prompt", async () => {
    let sent: any = null;
    const { ctx } = harness();
    const binding = (ctx.env as any).AI_SERVICE;
    const original = binding.fetch;
    binding.fetch = async (input: string, init?: RequestInit) => {
      if (String(input).includes("/chat")) sent = JSON.parse(String(init?.body ?? "{}"));
      return original(input, init);
    };
    const response = await handleAiRoutes(ctx);
    expect(response!.status).toBe(200);
    expect(sent.body.messages).toHaveLength(1);
    expect(sent.body.messages[0].role).toBe("user");
  });
});
