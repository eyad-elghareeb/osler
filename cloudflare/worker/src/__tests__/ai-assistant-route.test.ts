import { describe, expect, it, beforeEach } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { handleAiRoutes, resetAiKeyCaches, type AiRouteCtx } from "../ai";
import { signProposal } from "../ai-assistant";

// The assistant's two routes, end to end inside the main worker, with a fake
// environment: a stubbed AI worker that returns scripted tool calls, and an
// MCP host whose only real work is recording what it was asked to do.
//
// This is where the gate is proved as a *route* property rather than a
// function property: the conversation endpoint cannot run a write, and the
// confirm endpoint runs exactly the call it was given a token for.

interface Harness {
  ctx: AiRouteCtx;
  /** Every audit row the routes wrote, in order. */
  audits: Array<{ action: string; detail: Record<string, unknown> | null }>;
  /** Config writes the tools performed. */
  configWrites: Array<Record<string, unknown>>;
  /** Model replies, consumed in order. */
  script: Array<Record<string, unknown>>;
  /** Set to make auditLog throw. */
  failAudit: { value: boolean };
}

function harness(opts: { isAdmin?: boolean; script?: Array<Record<string, unknown>> } = {}): Harness {
  const audits: Harness["audits"] = [];
  const configWrites: Array<Record<string, unknown>> = [];
  const script = [...(opts.script ?? [])];
  const failAudit = { value: false };
  const isAdmin = opts.isAdmin ?? true;

  const binding = {
    async fetch(input: string) {
      const path = String(input).replace("https://osler-ai", "");
      if (path.startsWith("/keys/instance")) {
        return new Response(JSON.stringify({ providers: ["deepseek"] }), { headers: { "content-type": "application/json" } });
      }
      if (path.startsWith("/keys/user")) {
        return new Response(JSON.stringify({ providers: [] }), { headers: { "content-type": "application/json" } });
      }
      if (path === "/chat") {
        const reply = script.shift() ?? { choices: [{ message: { content: "Nothing to do." } }] };
        return new Response(JSON.stringify(reply), {
          headers: {
            "content-type": "application/json",
            "x-osler-ai-usage": JSON.stringify({ input: 2_000, output: 40, cachedInput: 0, costUsd: 0.0004 }),
          },
        });
      }
      return new Response("{}", { headers: { "content-type": "application/json" } });
    },
  };

  const host = {
    auditLog: async (_env: any, _actor: string, action: string, _target: string | null, detail: Record<string, unknown> | null) => {
      if (failAudit.value) throw new Error("audit unavailable");
      audits.push({ action, detail });
    },
    r2Get: async () => null,
    r2Put: async () => undefined,
    r2Delete: async () => undefined,
    validateContent: () => [],
    getConfig: async () => ({ siteName: "Osler" }),
    putConfig: async (_env: any, cfg: Record<string, unknown>) => {
      configWrites.push(cfg);
    },
  } as any;

  const ledger = new Map<string, number>();
  const ctx: AiRouteCtx = {
    request: new Request("https://school.example/v1/admin/ai/assistant", { method: "POST" }),
    // A real D1 binding: the proposal store is the point of this test, and a
    // fake map would prove nothing about the conditional update.
    env: { DB: (testEnv as any).DB, AI_SERVICE: binding, AI_WORKER_TOKEN: "test-token", JWT_SECRET: "test-secret" },
    session: { user: { id: "admin-1", username: "eyad" } },
    url: new URL("https://school.example/v1/admin/ai/assistant"),
    origin: "https://school.example",
    log: { warn() {}, error() {}, info() {} },
    isAdmin,
    isAdminOrContent: true,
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
    sumDailyCounters: async (_env, prefix) => {
      let total = 0;
      for (const [name, value] of ledger) if (name.startsWith(prefix)) total += value;
      return total;
    },
    auditLog: async (_env, _actor, action, _target, detail) => {
      if (failAudit.value) throw new Error("audit unavailable");
      audits.push({ action, detail });
    },
    waitUntil: () => undefined,
    readConfig: async () => ({
      ai: {
        providers: ["deepseek"],
        features: { admin: { enabled: true, model: "deepseek/deepseek-flash" } },
        defaultAllowance: { tokensPerDay: 1_000_000, usdPerDay: 100 },
        caps: { instanceUsdPerDay: 50, instanceUsdPerMonth: 500, studentUsdPerDay: 5 },
      },
    }),
    mcpHost: host,
  };

  return { ctx, audits, configWrites, script, failAudit };
}

function withBody(ctx: AiRouteCtx, path: string, body: unknown): AiRouteCtx {
  const request = new Request(`https://school.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { ...ctx, request, url: new URL(`https://school.example${path}`) };
}

const readCall = (name: string, args: Record<string, unknown>) => ({
  choices: [
    {
      message: {
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }],
      },
    },
  ],
});

const answer = (content: string) => ({ choices: [{ message: { content } }] });

beforeEach(async () => {
  resetAiKeyCaches();
  // The store is per-instance state; each case starts from an empty one.
  await (testEnv as any).DB.prepare("DROP TABLE IF EXISTS ai_assistant_proposals").run().catch(() => undefined);
});

describe("POST /v1/admin/ai/assistant", () => {
  it("runs a read, records it, and answers from the result", async () => {
    const h = harness({ script: [readCall("read_config", {}), answer("The site is called Osler.")] });
    const response = await handleAiRoutes(
      withBody(h.ctx, "/v1/admin/ai/assistant", { messages: [{ role: "user", content: "what is this site called?" }] }),
    );
    const body = (await response!.json()) as any;

    expect(response!.status).toBe(200);
    expect(body.kind).toBe("content");
    expect(body.content).toBe("The site is called Osler.");
    expect(body.toolCalls).toEqual([{ name: "read_config", kind: "read", ok: true }]);
    // Audited as the admin's own action, marked as the assistant's.
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0].action).toBe("ai_assistant_tool");
    expect(h.audits[0].detail).toMatchObject({ assistant: true, kind: "read", tool: "read_config" });
  });

  it("proposes a write and does not perform it", async () => {
    const h = harness({ script: [readCall("update_config", { config: { siteName: "Osler Two" } })] });
    const response = await handleAiRoutes(
      withBody(h.ctx, "/v1/admin/ai/assistant", { messages: [{ role: "user", content: "rename the site" }] }),
    );
    const body = (await response!.json()) as any;

    expect(response!.status).toBe(200);
    expect(body.kind).toBe("proposal");
    expect(body.tool).toBe("update_config");
    expect(body.args).toEqual({ config: { siteName: "Osler Two" } });
    expect(body.summary.toLowerCase()).toContain("update");
    expect(body.token).toContain(".");
    // The card's before/after: the current site name beside the proposed
    // one, fetched with the read tool while the write waits.
    expect(body.preview.kind).toBe("update");
    expect(body.preview.currentAvailable).toBe(true);
    expect(body.preview.changes).toContainEqual({
      label: "config.siteName",
      before: "Osler",
      after: "Osler Two",
    });
    // Nothing happened: no config write, and no audit for a write. The
    // preview's read is audited as the read it is.
    expect(h.configWrites).toHaveLength(0);
    expect(h.audits.filter((row) => row.detail?.kind === "write")).toHaveLength(0);
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0].detail).toMatchObject({ assistant: true, kind: "read", tool: "read_config" });
  });

  it("refuses an admin-only tool for a content admin", async () => {
    const h = harness({ isAdmin: false, script: [readCall("update_config", { config: {} })] });
    const response = await handleAiRoutes(
      withBody(h.ctx, "/v1/admin/ai/assistant", { messages: [{ role: "user", content: "rename the site" }] }),
    );
    const body = (await response!.json()) as any;

    expect(response!.status).toBe(200);
    expect(body.kind).toBe("refused");
    expect(h.configWrites).toHaveLength(0);
  });
});

describe("POST /v1/admin/ai/assistant with stream: true", () => {
  const lines = async (response: Response) =>
    new TextDecoder()
      .decode(await response.arrayBuffer())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as any);

  it("streams thinking and the running tool, then the same result as JSON", async () => {
    const h = harness({
      script: [readCall("read_config", { probe: "do-not-leak" }), answer("The site is called Osler.")],
    });
    const response = await handleAiRoutes(
      withBody(h.ctx, "/v1/admin/ai/assistant", {
        messages: [{ role: "user", content: "what is this site called?" }],
        stream: true,
      }),
    );
    expect(response!.status).toBe(200);
    expect(response!.headers.get("content-type")).toContain("application/x-ndjson");
    expect(response!.headers.get("access-control-allow-origin")).toBe("https://school.example");

    const frames = await lines(response!);
    expect(frames.slice(0, -1)).toEqual([
      { type: "status", phase: "thinking" },
      { type: "status", phase: "tool", tool: "read_config", kind: "read" },
      { type: "status", phase: "thinking" },
    ]);
    // The status lines name the tool only; its arguments stay out of them.
    expect(JSON.stringify(frames.slice(0, -1))).not.toContain("do-not-leak");
    const closing = frames[frames.length - 1];
    expect(closing.type).toBe("result");
    expect(closing.result.kind).toBe("content");
    expect(closing.result.content).toBe("The site is called Osler.");
    expect(closing.result.toolCalls).toEqual([{ name: "read_config", kind: "read", ok: true }]);
  });

  it("streams a proposal as the closing result and runs no write", async () => {
    const h = harness({ script: [readCall("update_config", { config: { siteName: "Osler Two" } })] });
    const response = await handleAiRoutes(
      withBody(h.ctx, "/v1/admin/ai/assistant", {
        messages: [{ role: "user", content: "rename the site" }],
        stream: true,
      }),
    );
    const frames = await lines(response!);
    // The only tool status names the preview's read; the write itself is
    // waiting for the admin, not running, and is never announced.
    expect(frames.filter((frame) => frame.phase === "tool")).toEqual([
      { type: "status", phase: "tool", tool: "read_config", kind: "read" },
    ]);
    const closing = frames[frames.length - 1];
    expect(closing.type).toBe("result");
    expect(closing.result.kind).toBe("proposal");
    expect(closing.result.tool).toBe("update_config");
    expect(closing.result.preview.changes).toContainEqual({
      label: "config.siteName",
      before: "Osler",
      after: "Osler Two",
    });
    expect(h.configWrites).toHaveLength(0);
  });

  it("closes with an error line when the model call fails mid-turn", async () => {
    const h = harness();
    const binding = (h.ctx.env as any).AI_SERVICE;
    const original = binding.fetch;
    binding.fetch = async (input: string) => {
      if (String(input).endsWith("/chat")) throw new Error("provider unreachable");
      return original(input);
    };
    const response = await handleAiRoutes(
      withBody(h.ctx, "/v1/admin/ai/assistant", {
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      }),
    );
    expect(response!.status).toBe(200);
    const frames = await lines(response!);
    expect(frames[0]).toEqual({ type: "status", phase: "thinking" });
    const closing = frames[frames.length - 1];
    expect(closing.type).toBe("error");
    expect(typeof closing.error).toBe("string");
    expect(closing.error.length).toBeGreaterThan(0);
  });
});

describe("POST /v1/admin/ai/assistant/confirm", () => {
  it("runs exactly the call the token was signed for", async () => {
    const h = harness({ script: [readCall("update_config", { config: { siteName: "Osler Two" } })] });
    const proposed = await handleAiRoutes(
      withBody(h.ctx, "/v1/admin/ai/assistant", { messages: [{ role: "user", content: "rename the site" }] }),
    );
    const proposal = (await proposed!.json()) as any;

    const confirmed = await handleAiRoutes(
      withBody(h.ctx, "/v1/admin/ai/assistant/confirm", { token: proposal.token }),
    );
    const body = (await confirmed!.json()) as any;

    expect(confirmed!.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(h.configWrites).toEqual([{ siteName: "Osler Two" }]);
    const writeAudit = h.audits.find((row) => row.detail?.kind === "write");
    expect(writeAudit?.detail).toMatchObject({ assistant: true, confirmed: true, tool: "update_config" });
  });

  it("refuses a token whose signature does not match", async () => {
    const h = harness();
    const confirmed = await handleAiRoutes(
      withBody(h.ctx, "/v1/admin/ai/assistant/confirm", { token: "eyJhIjoxfQ.deadbeef" }),
    );
    expect(confirmed!.status).toBe(400);
    expect(h.configWrites).toHaveLength(0);
  });

  it("refuses a proposal that belongs to another administrator", async () => {
    const h = harness();
    const token = await signProposal("osler-ai-proposal:test-secret", {
      userId: "someone-else",
      scope: "admin",
      tool: "update_config",
      args: { config: {} },
      argsHash: "whatever",
      exp: Date.now() + 60_000,
    });
    const confirmed = await handleAiRoutes(withBody(h.ctx, "/v1/admin/ai/assistant/confirm", { token }));
    expect(confirmed!.status).toBe(403);
    expect(h.configWrites).toHaveLength(0);
  });

  it("refuses arguments that were swapped after the proposal", async () => {
    const h = harness();
    // A token whose signed argsHash does not match the args it carries.
    const token = await signProposal("osler-ai-proposal:test-secret", {
      userId: "admin-1",
      scope: "admin",
      tool: "update_config",
      args: { config: { siteName: "Something else" } },
      argsHash: "not-the-hash-of-those-args",
      exp: Date.now() + 60_000,
    });
    const confirmed = await handleAiRoutes(withBody(h.ctx, "/v1/admin/ai/assistant/confirm", { token }));
    expect(confirmed!.status).toBe(400);
    expect(h.configWrites).toHaveLength(0);
  });

  it("refuses a replay of the same confirmation", async () => {
    const h = harness({ script: [readCall("update_config", { config: { siteName: "Osler Two" } })] });
    const proposed = await handleAiRoutes(
      withBody(h.ctx, "/v1/admin/ai/assistant", { messages: [{ role: "user", content: "rename the site" }] }),
    );
    const proposal = (await proposed!.json()) as any;

    const first = await handleAiRoutes(withBody(h.ctx, "/v1/admin/ai/assistant/confirm", { token: proposal.token }));
    expect(first!.status).toBe(200);
    const second = await handleAiRoutes(withBody(h.ctx, "/v1/admin/ai/assistant/confirm", { token: proposal.token }));
    const body = (await second!.json()) as any;

    expect(second!.status).toBe(409);
    expect(body.reason).toBe("used");
    // One config write, not two: a double click is not a double publish.
    expect(h.configWrites).toHaveLength(1);
  });

  it("does not run a write it cannot audit", async () => {
    const h = harness({ script: [readCall("update_config", { config: { siteName: "Osler Two" } })] });
    const proposed = await handleAiRoutes(
      withBody(h.ctx, "/v1/admin/ai/assistant", { messages: [{ role: "user", content: "rename the site" }] }),
    );
    const proposal = (await proposed!.json()) as any;

    h.failAudit.value = true;
    const confirmed = await handleAiRoutes(
      withBody(h.ctx, "/v1/admin/ai/assistant/confirm", { token: proposal.token }),
    );

    expect(confirmed!.status).toBe(503);
    expect(h.configWrites).toHaveLength(0);
  });
});

describe("GET /v1/admin/ai/models", () => {
  it("passes the AI worker's catalogue through, prices and limits included", async () => {
    const h = harness();
    const binding = (h.ctx.env as any).AI_SERVICE;
    const original = binding.fetch;
    binding.fetch = async (input: string) => {
      if (String(input).includes("/models")) {
        return new Response(
          JSON.stringify({
            models: [
              { id: "deepseek/deepseek-flash", provider: "deepseek", label: "DeepSeek Flash", priceIn: 0.15, priceOut: 0.6, priceCachedIn: 0.003, contextTokens: 1_000_000, maxOutputTokens: 384_000, supportsVision: true, peak: { windows: [[1, 4]], weekdaysOnly: true, multiplier: 2 } },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      return original(input);
    };
    const ctx = { ...h.ctx, request: new Request("https://school.example/v1/admin/ai/models"), url: new URL("https://school.example/v1/admin/ai/models") };
    const response = await handleAiRoutes(ctx);
    const body = (await response!.json()) as any;

    expect(response!.status).toBe(200);
    expect(body.models).toHaveLength(1);
    expect(body.models[0]).toMatchObject({
      id: "deepseek/deepseek-flash",
      priceIn: 0.15,
      priceOut: 0.6,
      contextTokens: 1_000_000,
      maxOutputTokens: 384_000,
    });
  });
});
