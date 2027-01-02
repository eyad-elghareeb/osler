import { describe, expect, it, beforeEach } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { handleAiRoutes, resetAiKeyCaches, type AiRouteCtx } from "../ai";
import { canonicalJson, resetAssistantSchemaCache, sha256Hex, signProposal } from "../ai-assistant";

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
  /** Publish / unpublish calls the host was asked to perform, in order. */
  publishCalls: string[];
  unpublishCalls: string[];
  /** The fake content bucket's files, by key. */
  files: Map<string, string>;
  /** Model replies, consumed in order. */
  script: Array<Record<string, unknown>>;
  /** Set to make auditLog throw. */
  failAudit: { value: boolean };
}

function harness(opts: { isAdmin?: boolean; script?: Array<Record<string, unknown>> } = {}): Harness {
  const audits: Harness["audits"] = [];
  const configWrites: Array<Record<string, unknown>> = [];
  const publishCalls: string[] = [];
  const unpublishCalls: string[] = [];
  const files = new Map<string, string>();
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
    r2Get: async (_env: any, key: string) => files.get(key) ?? null,
    r2Put: async (_env: any, key: string, text: string) => {
      files.set(key, String(text));
    },
    r2Delete: async (_env: any, key: string) => {
      files.delete(key);
    },
    validateContent: () => [],
    // The publish family, with the same row transitions the real host
    // performs (status flip + updated_at bump), so the undo guard reads
    // what a real publish would have left behind.
    publishObject: async (env: any, objectId: string) => {
      publishCalls.push(objectId);
      await env.DB.prepare("UPDATE content_objects SET status = 'published', updated_at = updated_at + 1000 WHERE id = ?")
        .bind(objectId)
        .run();
      return { ok: true, hybridKeys: [], moved: false, previousKey: null, publishedKey: "content-files/qbank/pack/questions.json" };
    },
    unpublishObject: async (env: any, objectId: string) => {
      unpublishCalls.push(objectId);
      await env.DB.prepare("UPDATE content_objects SET status = 'draft', published_r2_key = NULL, updated_at = updated_at + 1000 WHERE id = ?")
        .bind(objectId)
        .run();
      return { ok: true };
    },
    getConfig: async () => ({ site: { name: "Osler" } }),
    putConfig: async (_env: any, cfg: Record<string, unknown>) => {
      configWrites.push(cfg);
    },
  } as any;

  const ledger = new Map<string, number>();
  const ctx: AiRouteCtx = {
    request: new Request("https://school.example/v1/admin/ai/assistant", { method: "POST" }),
    // A real D1 binding: the proposal store is the point of this test, and a
    // fake map would prove nothing about the conditional update.
    env: {
      DB: (testEnv as any).DB,
      AI_SERVICE: binding,
      AI_WORKER_TOKEN: "test-token-0123456789",
      JWT_SECRET: "test-secret",
      // The content bucket over the same map the host's r2 helpers use, so
      // a published-file write is visible to the next read.
      CONTENT: {
        get: async (key: string) =>
          files.has(key)
            ? { text: async () => files.get(key)!, httpMetadata: { contentType: "application/json" } }
            : null,
        put: async (key: string, body: string) => {
          files.set(key, String(body));
        },
        delete: async (key: string) => {
          files.delete(key);
        },
        list: async () => ({ objects: [...files.keys()].map((key) => ({ key, size: files.get(key)!.length })) }),
      },
    },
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
    sumDailyCountersByDay: async (_env, prefix) => {
      let total = 0;
      for (const [name, value] of ledger) if (name.startsWith(prefix)) total += value;
      return new Map([[new Date().toISOString().slice(0, 10), total]]);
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

  ctx.readDailyCounterStrict = ctx.readDailyCounter;

  ctx.sumDailyCountersByDayStrict = ctx.sumDailyCountersByDay;
    ctx.sumDailyCountersStrict = ctx.sumDailyCounters;

  return { ctx, audits, configWrites, publishCalls, unpublishCalls, files, script, failAudit };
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
  resetAssistantSchemaCache();
  // The store is per-instance state; each case starts from an empty one.
  await (testEnv as any).DB.prepare("DROP TABLE IF EXISTS ai_assistant_proposals").run().catch(() => undefined);
  await (testEnv as any).DB.prepare("DROP TABLE IF EXISTS content_objects").run().catch(() => undefined);
  await (testEnv as any).DB.prepare("DROP TABLE IF EXISTS support_tickets").run().catch(() => undefined);
});

const PACK_ID = "123e4567-e89b-12d3-a456-426614174000";

async function seedPack(status: string): Promise<void> {
  const db = (testEnv as any).DB;
  await db
    .prepare(
      "CREATE TABLE content_objects (id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT, status TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, published_r2_key TEXT, target_path TEXT, cohort_id TEXT NOT NULL DEFAULT 'default', language TEXT, published_body_sha1 TEXT)",
    )
    .run();
  await db
    .prepare(
      "INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, published_r2_key, cohort_id) VALUES (?, ?, 'quiz', 'Cardiology pack', ?, 'admin-1', 1000, 1000, ?, 'default')",
    )
    .bind(PACK_ID, `content/quiz/${PACK_ID}`, status, status === "published" ? "content-files/qbank/pack/questions.json" : null)
    .run();
}

async function packStatus(): Promise<string> {
  const row = await (testEnv as any).DB.prepare("SELECT status FROM content_objects WHERE id = ?").bind(PACK_ID).first();
  return row.status;
}

async function seedTicket(status: string, version: number): Promise<void> {
  const db = (testEnv as any).DB;
  await db
    .prepare(
      "CREATE TABLE support_tickets (id TEXT PRIMARY KEY, thread_id TEXT, status TEXT, version INTEGER, user_id TEXT, reply TEXT, updated_at INTEGER, resolved_at INTEGER, deleted_at INTEGER)",
    )
    .run();
  await db
    .prepare("INSERT INTO support_tickets (id, thread_id, status, version, user_id, reply, updated_at) VALUES ('ticket-1', 'ticket-1', ?, ?, 'student-1', NULL, 1000)")
    .bind(status, version)
    .run();
}

async function sha1Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Ask the assistant for one write and return its proposal. */
async function propose(h: Harness, name: string, args: Record<string, unknown>): Promise<any> {
  h.script.push(readCall(name, args));
  const response = await handleAiRoutes(
    withBody(h.ctx, "/v1/admin/ai/assistant", { messages: [{ role: "user", content: `please ${name}` }] }),
  );
  const body = (await response!.json()) as any;
  expect(body.kind).toBe("proposal");
  expect(body.tool).toBe(name);
  return body;
}

async function confirm(h: Harness, token: string): Promise<{ status: number; body: any }> {
  const response = await handleAiRoutes(withBody(h.ctx, "/v1/admin/ai/assistant/confirm", { token }));
  return { status: response!.status, body: (await response!.json()) as any };
}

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
    const h = harness({ script: [readCall("update_config", { config: { site: { name: "Osler Two" } } })] });
    const response = await handleAiRoutes(
      withBody(h.ctx, "/v1/admin/ai/assistant", { messages: [{ role: "user", content: "rename the site" }] }),
    );
    const body = (await response!.json()) as any;

    expect(response!.status).toBe(200);
    expect(body.kind).toBe("proposal");
    expect(body.tool).toBe("update_config");
    expect(body.args).toEqual({ config: { site: { name: "Osler Two" } } });
    expect(body.summary.toLowerCase()).toContain("update");
    expect(body.token).toContain(".");
    // The card's before/after: the current site name beside the proposed
    // one, fetched with the read tool while the write waits.
    expect(body.preview.kind).toBe("update");
    expect(body.preview.currentAvailable).toBe(true);
    expect(body.preview.changes).toContainEqual({
      label: "config.site.name",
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
      script: [readCall("validate_content", { contentType: "quiz", body: "do-not-leak" }), answer("The site is called Osler.")],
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
      { type: "status", phase: "tool", tool: "validate_content", kind: "read" },
      { type: "status", phase: "thinking" },
    ]);
    // The status lines name the tool only; its arguments stay out of them.
    expect(JSON.stringify(frames.slice(0, -1))).not.toContain("do-not-leak");
    const closing = frames[frames.length - 1];
    expect(closing.type).toBe("result");
    expect(closing.result.kind).toBe("content");
    expect(closing.result.content).toBe("The site is called Osler.");
    expect(closing.result.toolCalls).toEqual([{ name: "validate_content", kind: "read", ok: true }]);
  });

  it("streams a proposal as the closing result and runs no write", async () => {
    const h = harness({ script: [readCall("update_config", { config: { site: { name: "Osler Two" } } })] });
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
      label: "config.site.name",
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
    const h = harness({ script: [readCall("update_config", { config: { site: { name: "Osler Two" } } })] });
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
    expect(h.configWrites).toEqual([{ site: { name: "Osler Two" } }]);
    const writeAudit = h.audits.find((row) => row.detail?.kind === "write");
    expect(writeAudit?.detail).toMatchObject({ assistant: true, confirmed: true, tool: "update_config" });
  });

  it("binds the proposal to its workspace: confirming from another batch refuses, token unspent", async () => {
    const h = harness();
    const proposal = await propose(h, "update_config", { config: { site: { name: "Osler Two" } } });
    // The admin switched workspace after the proposal was minted.
    (h.ctx.env as any).COHORT = "batch-62";
    const refused = await confirm(h, proposal.token);
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toMatch(/batch/i);
    expect(h.configWrites).toHaveLength(0);
    // Back in the minted workspace the same token still confirms.
    (h.ctx.env as any).COHORT = "default";
    const confirmed = await confirm(h, proposal.token);
    expect(confirmed.status).toBe(200);
    expect(h.configWrites).toEqual([{ site: { name: "Osler Two" } }]);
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
      workspace: { cohortId: "default", semesterId: null },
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
      args: { config: { site: { name: "Something else" } } },
      argsHash: "not-the-hash-of-those-args",
      exp: Date.now() + 60_000,
      workspace: { cohortId: "default", semesterId: null },
    });
    const confirmed = await handleAiRoutes(withBody(h.ctx, "/v1/admin/ai/assistant/confirm", { token }));
    expect(confirmed!.status).toBe(400);
    expect(h.configWrites).toHaveLength(0);
  });

  it("refuses a replay of the same confirmation", async () => {
    const h = harness({ script: [readCall("update_config", { config: { site: { name: "Osler Two" } } })] });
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
    const h = harness({ script: [readCall("update_config", { config: { site: { name: "Osler Two" } } })] });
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

describe("undo: an inverse proposal, confirmed the same way", () => {
  it("offers an undo after a publish, runs nothing until it is confirmed, and spends it once", async () => {
    await seedPack("draft");
    const h = harness();
    const proposal = await propose(h, "publish_content", { id: PACK_ID });

    const executed = await confirm(h, proposal.token);
    expect(executed.status).toBe(200);
    expect(executed.body.ok).toBe(true);
    expect(await packStatus()).toBe("published");
    // The offer is a proposal for the inverse, not the inverse itself:
    // nothing has been unpublished yet.
    expect(h.unpublishCalls).toEqual([]);
    const undo = executed.body.undo;
    expect(undo).toMatchObject({ kind: "proposal", tool: "unpublish_content", undoOf: "publish_content" });
    expect(undo.args).toEqual({ id: PACK_ID });
    expect(undo.call).toEqual({ name: "unpublish_content", arguments: { id: PACK_ID } });
    expect(undo.token).toContain(".");
    expect(undo.expiresAt).toBeGreaterThan(Date.now());
    // The undo card carries the same before/after as a fresh proposal: the
    // state the publish just left beside the state confirming restores.
    expect(undo.preview.kind).toBe("update");
    expect(undo.preview.currentAvailable).toBe(true);
    expect(undo.preview.changes).toContainEqual({
      label: "Cardiology pack — status",
      before: "published",
      after: "draft",
    });

    const undone = await confirm(h, undo.token);
    expect(undone.status).toBe(200);
    expect(undone.body.ok).toBe(true);
    expect(h.unpublishCalls).toEqual([PACK_ID]);
    expect(await packStatus()).toBe("draft");
    // The audit trail can tell the undo from a fresh proposal.
    const undoAudit = h.audits.find((row) => row.detail?.undoOf === "publish_content");
    expect(undoAudit?.detail).toMatchObject({ kind: "write", tool: "unpublish_content", confirmed: true });
    // Undoing the undo is offered in turn - and likewise only as a proposal.
    expect(undone.body.undo).toMatchObject({ tool: "publish_content", undoOf: "unpublish_content" });
    expect(h.publishCalls).toEqual([PACK_ID]);

    // Replay of the spent undo token is refused before any tool runs.
    const replay = await confirm(h, undo.token);
    expect(replay.status).toBe(409);
    expect(replay.body.reason).toBe("used");
    expect(h.unpublishCalls).toEqual([PACK_ID]);
  });

  it("offers no undo for a non-reversible action", async () => {
    const h = harness();
    const proposal = await propose(h, "update_config", { config: { site: { name: "Osler Two" } } });
    const executed = await confirm(h, proposal.token);
    expect(executed.status).toBe(200);
    expect(executed.body.undo).toBeNull();
  });

  it("offers no undo when a publish re-published an already-live pack", async () => {
    await seedPack("published");
    const h = harness();
    const proposal = await propose(h, "publish_content", { id: PACK_ID });
    const executed = await confirm(h, proposal.token);
    expect(executed.status).toBe(200);
    // The pack was live before this call; an "undo" would retract it.
    expect(executed.body.undo).toBeNull();
    expect(await packStatus()).toBe("published");
  });

  it("refuses an expired undo token and runs nothing", async () => {
    await seedPack("published");
    const h = harness();
    const args = { id: PACK_ID };
    const token = await signProposal("osler-ai-proposal:test-secret", {
      id: "expired-undo",
      userId: "admin-1",
      scope: "admin",
      tool: "unpublish_content",
      args,
      argsHash: await sha256Hex(canonicalJson(args)),
      exp: Date.now() - 1_000,
      undoOf: "publish_content",
    });
    const refused = await confirm(h, token);
    expect(refused.status).toBe(400);
    expect(refused.body.reason).toBe("expired");
    expect(h.unpublishCalls).toEqual([]);
    expect(await packStatus()).toBe("published");
  });

  it("refuses a stale undo whose object changed since, without spending the token", async () => {
    await seedPack("draft");
    const h = harness();
    const proposal = await propose(h, "publish_content", { id: PACK_ID });
    const executed = await confirm(h, proposal.token);
    const undo = executed.body.undo;
    expect(undo.tool).toBe("unpublish_content");

    // Somebody touches the pack after the publish: the undo no longer
    // describes reversing this call, so it is refused and nothing runs.
    await (testEnv as any).DB.prepare("UPDATE content_objects SET updated_at = updated_at + 5000 WHERE id = ?")
      .bind(PACK_ID)
      .run();
    const stale = await confirm(h, undo.token);
    expect(stale.status).toBe(409);
    expect(stale.body.reason).toBe("undo_stale");
    expect(h.unpublishCalls).toEqual([]);
    expect(await packStatus()).toBe("published");

    // The refusal did not spend the token: with the row back as the
    // publish left it, the same confirmation goes through once.
    await (testEnv as any).DB.prepare("UPDATE content_objects SET updated_at = updated_at - 5000 WHERE id = ?")
      .bind(PACK_ID)
      .run();
    const undone = await confirm(h, undo.token);
    expect(undone.status).toBe(200);
    expect(h.unpublishCalls).toEqual([PACK_ID]);
  });

  it("refuses an undo token whose inverse is not the allowlisted one", async () => {
    await seedPack("published");
    const h = harness();
    const args = { id: PACK_ID };
    // Correctly signed, correctly hashed - but it claims to undo a publish
    // by deleting. The server never mints that, and the route says so.
    const token = await signProposal("osler-ai-proposal:test-secret", {
      id: "forged-undo-shape",
      userId: "admin-1",
      scope: "admin",
      tool: "delete_content_object",
      args,
      argsHash: await sha256Hex(canonicalJson(args)),
      exp: Date.now() + 60_000,
      workspace: { cohortId: "default", semesterId: null },
      undoOf: "publish_content",
    });
    const refused = await confirm(h, token);
    expect(refused.status).toBe(400);
    expect(refused.body.reason).toBe("undo_mismatch");
    expect(await packStatus()).toBe("published");
  });

  it("refuses a publish-family undo token with no staleness guard", async () => {
    await seedPack("published");
    const h = harness();
    const args = { id: PACK_ID };
    // The allowlisted inverse, correctly signed - but minted without the
    // undoGuard every real publish-family undo carries, so nothing would
    // stop it reversing a later change. Refused as a mismatch, before
    // the token is spent and before any tool runs.
    const token = await signProposal("osler-ai-proposal:test-secret", {
      id: "guardless-undo",
      userId: "admin-1",
      scope: "admin",
      tool: "unpublish_content",
      args,
      argsHash: await sha256Hex(canonicalJson(args)),
      exp: Date.now() + 60_000,
      workspace: { cohortId: "default", semesterId: null },
      undoOf: "publish_content",
    });
    const refused = await confirm(h, token);
    expect(refused.status).toBe(400);
    expect(refused.body.reason).toBe("undo_mismatch");
    expect(h.unpublishCalls).toEqual([]);
    expect(await packStatus()).toBe("published");
  });

  it("refuses a publish-family undo whose guard watches a different object", async () => {
    await seedPack("published");
    const h = harness();
    // A second pack, in exactly the state the guard below describes: if
    // the route only re-read the guard's row, the stale check would pass
    // on this pack while the inverse unpublished the other one.
    const otherId = "123e4567-e89b-12d3-a456-426614174001";
    await (testEnv as any).DB.prepare(
      "INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, published_r2_key, cohort_id) VALUES (?, ?, 'quiz', 'Other pack', 'published', 'admin-1', 1000, 1000, 'content-files/qbank/other/questions.json', 'default')",
    )
      .bind(otherId, `content/quiz/${otherId}`)
      .run();
    const args = { id: PACK_ID };
    const token = await signProposal("osler-ai-proposal:test-secret", {
      id: "wrong-object-guard-undo",
      userId: "admin-1",
      scope: "admin",
      tool: "unpublish_content",
      args,
      argsHash: await sha256Hex(canonicalJson(args)),
      exp: Date.now() + 60_000,
      workspace: { cohortId: "default", semesterId: null },
      undoOf: "publish_content",
      undoGuard: { contentObjectId: otherId, status: "published", updatedAt: 1000 },
    });
    const refused = await confirm(h, token);
    expect(refused.status).toBe(400);
    expect(refused.body.reason).toBe("undo_mismatch");
    expect(h.unpublishCalls).toEqual([]);
    expect(await packStatus()).toBe("published");
  });

  it("refuses a review-weight undo token with no expectedCurrentBody", async () => {
    const h = harness();
    const key = "content-files/qbank/pack/questions.json";
    const before = JSON.stringify({ reviewWeight: 40, questions: [] });
    h.files.set(key, before);
    // The inverse a real undo mints always carries the post-execution
    // body sha; without it the write would be unguarded, so the route
    // refuses the shape instead of letting the tool discover it.
    const args = { key, weight: 10, silent: true };
    const token = await signProposal("osler-ai-proposal:test-secret", {
      id: "unguarded-weight-undo",
      userId: "admin-1",
      scope: "admin",
      tool: "set_review_weight",
      args,
      argsHash: await sha256Hex(canonicalJson(args)),
      exp: Date.now() + 60_000,
      workspace: { cohortId: "default", semesterId: null },
      undoOf: "set_review_weight",
    });
    const refused = await confirm(h, token);
    expect(refused.status).toBe(400);
    expect(refused.body.reason).toBe("undo_mismatch");
    expect(h.files.get(key)).toBe(before);
  });

  it("refuses a ticket undo token with no expectedVersion", async () => {
    await seedTicket("resolved", 3);
    const h = harness();
    const args = { id: "ticket-1", status: "open" };
    const token = await signProposal("osler-ai-proposal:test-secret", {
      id: "unguarded-ticket-undo",
      userId: "admin-1",
      scope: "admin",
      tool: "update_ticket",
      args,
      argsHash: await sha256Hex(canonicalJson(args)),
      exp: Date.now() + 60_000,
      workspace: { cohortId: "default", semesterId: null },
      undoOf: "update_ticket",
    });
    const refused = await confirm(h, token);
    expect(refused.status).toBe(400);
    expect(refused.body.reason).toBe("undo_mismatch");
    const row = await (testEnv as any).DB.prepare("SELECT status, version FROM support_tickets WHERE id = 'ticket-1'").first();
    expect(row.status).toBe("resolved");
    expect(row.version).toBe(3);
  });

  it("undoes a status-only ticket update back to the prior status", async () => {
    await seedTicket("open", 2);
    const h = harness();
    const proposal = await propose(h, "update_ticket", { id: "ticket-1", status: "resolved", expectedVersion: 2 });
    const executed = await confirm(h, proposal.token);
    expect(executed.status).toBe(200);
    expect(executed.body.undo).toMatchObject({ tool: "update_ticket", undoOf: "update_ticket" });
    expect(executed.body.undo.args).toEqual({ id: "ticket-1", status: "open", expectedVersion: 3 });

    const undone = await confirm(h, executed.body.undo.token);
    expect(undone.status).toBe(200);
    const row = await (testEnv as any).DB.prepare("SELECT status, version FROM support_tickets WHERE id = 'ticket-1'").first();
    expect(row.status).toBe("open");
    expect(row.version).toBe(4);
  });

  it("offers no undo for a ticket update that sent a reply", async () => {
    await seedTicket("open", 2);
    const h = harness();
    const proposal = await propose(h, "update_ticket", {
      id: "ticket-1",
      status: "resolved",
      reply: "Fixed - thanks for reporting it.",
      expectedVersion: 2,
    });
    const executed = await confirm(h, proposal.token);
    expect(executed.status).toBe(200);
    expect(executed.body.undo).toBeNull();
  });

  it("undoes a review-weight change back to the captured prior weight", async () => {
    const h = harness();
    const key = "content-files/qbank/pack/questions.json";
    const before = JSON.stringify({ reviewWeight: 10, questions: [] });
    h.files.set(key, before);
    const proposal = await propose(h, "set_review_weight", {
      key,
      weight: 40,
      expectedCurrentBody: await sha1Hex(before),
    });
    const executed = await confirm(h, proposal.token);
    expect(executed.status).toBe(200);
    expect(JSON.parse(h.files.get(key)!).reviewWeight).toBe(40);
    expect(executed.body.undo).toMatchObject({ tool: "set_review_weight", undoOf: "set_review_weight" });
    expect(executed.body.undo.args.weight).toBe(10);
    expect(executed.body.undo.args.expectedCurrentBody).toBe(executed.body.result.bodySha1);

    const undone = await confirm(h, executed.body.undo.token);
    expect(undone.status).toBe(200);
    expect(JSON.parse(h.files.get(key)!).reviewWeight).toBe(10);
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
    expect(body.binding).toBe(true);
  });

  // No AI_SERVICE binding is a configured state, not a load failure: the
  // panel must be able to tell "this instance has no AI service" apart
  // from "the AI worker did not answer", or it reports funding unknown
  // and a missing catalog for an instance that simply never bound one.
  it("names the no-binding state on models and instance keys", async () => {
    const h = harness();
    const env = { ...(h.ctx.env as any) };
    delete env.AI_SERVICE;
    const modelsCtx = {
      ...h.ctx,
      env,
      request: new Request("https://school.example/v1/admin/ai/models"),
      url: new URL("https://school.example/v1/admin/ai/models"),
    };
    const models = await handleAiRoutes(modelsCtx);
    expect(models!.status).toBe(200);
    expect(await models!.json()).toMatchObject({
      binding: false,
      code: "ai_not_configured",
      models: [],
    });

    const keysCtx = {
      ...h.ctx,
      env,
      request: new Request("https://school.example/v1/admin/ai/instance-key"),
      url: new URL("https://school.example/v1/admin/ai/instance-key"),
    };
    const keys = await handleAiRoutes(keysCtx);
    expect(keys!.status).toBe(200);
    expect(await keys!.json()).toMatchObject({
      binding: false,
      code: "ai_not_configured",
      providers: [],
    });

    // Writing a key still refuses: there is nowhere for it to go.
    const putCtx = {
      ...keysCtx,
      request: new Request("https://school.example/v1/admin/ai/instance-key", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "google", apiKey: "k" }),
      }),
    };
    const put = await handleAiRoutes(putCtx);
    expect(put!.status).toBe(503);
  });
});
