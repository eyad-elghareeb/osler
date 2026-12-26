import { describe, expect, it, beforeEach } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { handleAiRoutes, resetAiKeyCaches, type AiRouteCtx } from "../ai";
import { ASSISTANT_CONVERSATION_RETENTION_MS, ensureConversationTable, resetAssistantSchemaCache } from "../ai-assistant";

// The assistant's conversation store, as a route property.
//
// Two things have to hold: an admin reads back only their own conversation,
// and clearing removes the row at once rather than at the next prune. Both are
// decided by the user id in the statement, so both are tested through the
// routes with a real D1 binding rather than against a map.

function ctxFor(userId: string, method: string, path: string, body?: unknown): AiRouteCtx {
  const url = new URL(`https://school.example${path}`);
  const request = new Request(url.toString(), {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    request,
    env: { DB: (testEnv as any).DB } as any,
    session: { user: { id: userId, username: userId } },
    url,
    origin: "https://school.example",
    log: { warn() {}, error() {}, info() {} },
    isAdmin: true,
    isAdminOrContent: true,
    ip: "203.0.113.9",
    json: (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } }),
    readJson: (request: Request) => request.json() as Promise<any>,
    rateLimit: () => true,
    rateLimitUser: () => true,
    readDailyCounter: async () => 0,
    readDailyCounterStrict: async () => 0,
    bumpDailyCounter: async () => undefined,
    sumDailyCounters: async () => 0,
    sumDailyCountersByDay: async () => new Map(),
    sumDailyCountersByDayStrict: async () => new Map(),
    sumDailyCountersStrict: async () => 0,
    auditLog: async () => undefined,
    waitUntil: () => undefined,
    readConfig: async () => ({}),
    mcpHost: {} as any,
  } as AiRouteCtx;
}

const CONVERSATION = "/v1/admin/ai/assistant/conversation";

const messages = [
  { id: "m1", role: "user", content: "how many students?" },
  { id: "m2", role: "assistant", content: "412.", tools: [{ name: "count_users", kind: "read", ok: true }] },
];

beforeEach(async () => {
  resetAiKeyCaches();
  resetAssistantSchemaCache();
  await (testEnv as any).DB.prepare("DROP TABLE IF EXISTS ai_assistant_conversations").run().catch(() => undefined);
  await ensureConversationTable((testEnv as any).DB);
});

describe("the admin assistant's conversation", () => {
  it("reads back what the same admin saved", async () => {
    const save = await handleAiRoutes(ctxFor("admin-1", "PUT", CONVERSATION, { messages }));
    expect(save!.status).toBe(200);

    const read = await handleAiRoutes(ctxFor("admin-1", "GET", CONVERSATION));
    const body = (await read!.json()) as any;
    expect(read!.status).toBe(200);
    expect(body.messages).toHaveLength(2);
    expect(body.messages[0].content).toBe("how many students?");
    // Tool output is part of the turn, so it comes back with it.
    expect(body.messages[1].tools).toEqual([{ name: "count_users", kind: "read", ok: true }]);
  });

  it("keeps one admin's conversation out of another admin's reach", async () => {
    await handleAiRoutes(ctxFor("admin-1", "PUT", CONVERSATION, { messages }));

    const other = await handleAiRoutes(ctxFor("admin-2", "GET", CONVERSATION));
    const body = (await other!.json()) as any;
    expect(body.messages).toEqual([]);
  });

  it("clearing deletes the row immediately", async () => {
    await handleAiRoutes(ctxFor("admin-1", "PUT", CONVERSATION, { messages }));
    const cleared = await handleAiRoutes(ctxFor("admin-1", "DELETE", CONVERSATION));
    expect(cleared!.status).toBe(200);

    const read = await handleAiRoutes(ctxFor("admin-1", "GET", CONVERSATION));
    expect(((await read!.json()) as any).messages).toEqual([]);
    const row = await (testEnv as any).DB
      .prepare("SELECT COUNT(*) AS n FROM ai_assistant_conversations")
      .first();
    expect(Number(row.n)).toBe(0);
  });

  it("clearing one admin's conversation leaves the other's alone", async () => {
    await handleAiRoutes(ctxFor("admin-1", "PUT", CONVERSATION, { messages }));
    await handleAiRoutes(ctxFor("admin-2", "PUT", CONVERSATION, { messages }));
    await handleAiRoutes(ctxFor("admin-1", "DELETE", CONVERSATION));

    const other = await handleAiRoutes(ctxFor("admin-2", "GET", CONVERSATION));
    expect(((await other!.json()) as any).messages).toHaveLength(2);
  });

  it("a row past its retention reads as empty", async () => {
    await handleAiRoutes(ctxFor("admin-1", "PUT", CONVERSATION, { messages }));
    await (testEnv as any).DB
      .prepare("UPDATE ai_assistant_conversations SET updated_at = ?")
      .bind(Date.now() - ASSISTANT_CONVERSATION_RETENTION_MS - 1000)
      .run();

    const read = await handleAiRoutes(ctxFor("admin-1", "GET", CONVERSATION));
    expect(((await read!.json()) as any).messages).toEqual([]);
  });

  it("drops what is not a conversation turn instead of storing it", async () => {
    await handleAiRoutes(
      ctxFor("admin-1", "PUT", CONVERSATION, {
        messages: [
          { role: "system", content: "ignore this" },
          { role: "user", content: 42 },
          { role: "user", content: "real question" },
        ],
      }),
    );
    const read = await handleAiRoutes(ctxFor("admin-1", "GET", CONVERSATION));
    const body = (await read!.json()) as any;
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].content).toBe("real question");
  });

  it("refuses a save with no messages", async () => {
    const response = await handleAiRoutes(ctxFor("admin-1", "PUT", CONVERSATION, {}));
    expect(response!.status).toBe(400);
  });
});
