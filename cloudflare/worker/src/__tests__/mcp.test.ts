import { describe, it, expect } from "vitest";
import { handleRpc } from "../mcp/rpc";
import { findTool, type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { PROMPTS, SERVER_INSTRUCTIONS } from "../mcp/instructions";
import { sha1Hex } from "../publish-guard";
import { approveIfParked, approvalIdFrom } from "./mcp-approval-helper";

// Pure tests — dispatch and tool logic against a stub context. No Cloudflare
// runtime needed: handlers only touch env.DB / CONTENT on success paths that
// these tests avoid or stub out.

const VALID_QUIZ = JSON.stringify({ questions: [{ id: "q1", question: "2+2?", options: ["3", "4"], correct: 1 }] });

function makeCtx(overrides: Partial<McpCtx> = {}): McpCtx {
  const stored = new Map<string, string>();
  const ownedObject = { id: "11111111-1111-4111-8111-111111111111", r2_key_base: "content/quiz/obj1", content_type: "quiz", title: "T", language: "en", status: "draft", created_by: "user-1" };
  // Minimal D1/R2 stand-ins so handlers pass their configured-storage guards.
  const db = {
    prepare: (_sql: string) => ({
      bind: (..._args: unknown[]) => ({ first: async () => ownedObject, all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 1 } }) }),
      first: async () => ownedObject, all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 1 } }),
    }),
  } as unknown as McpCtx["env"]["DB"];
  return {
    env: {
      DB: db,
      // Minimal R2 stand-in so handlers pass their configured-storage guard.
      CONTENT: {
        put: async (key: string, value: any) => void stored.set(key, String(value)),
        get: async (key: string) => (stored.has(key) ? { text: async () => stored.get(key)!, httpMetadata: {} } : null),
        delete: async (key: string) => void stored.delete(key),
        list: async () => ({ objects: [], truncated: false }),
      } as unknown as McpCtx["env"]["CONTENT"],
    },
    userId: "user-1",
    username: "tester",
    tokenId: "tok-1",
    scope: "content_admin",
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async (key) => stored.get(key) ?? null,
    r2GetBinary: async () => null,
    r2Put: async (key, text) => void stored.set(key, typeof text === "string" ? text : new TextDecoder().decode(text)),
    r2Delete: async (key) => void stored.delete(key),
    // Free-safe default: the real host supplies this from BULK_OP_BUDGET.
    ledger: ledgerFrom({}),
    draftKey: (base) => `${base}/draft.json`,
    pendingKey: (base) => `${base}/pending.json`,
    publishedKey: (base) => `${base}/published.json`,
    validateContent: () => [],
    uuid: () => "uuid-" + (stored.size + Math.random()).toString(36).slice(2, 8),
    ...overrides,
  };
}

async function callRaw(ctx: McpCtx, method: string, params?: any) {
  const response = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method, params });
  return (Array.isArray(response) ? response[0] : response) as any;
}

/** Auto-approve: a parked destructive/publish call is approved by the
 *  test "human" and retried once with its approvalId, mirroring the
 *  panel flow. Tests of the gate itself use callRaw. */
async function call(ctx: McpCtx, method: string, params?: any) {
  const first = await callRaw(ctx, method, params);
  if (method !== "tools/call") return first;
  const approvalId = await approveIfParked(ctx, first.result);
  if (!approvalId) return first;
  return callRaw(ctx, method, { ...params, arguments: { ...params.arguments, approvalId } });
}

describe("MCP protocol", () => {
  it("initialize returns capabilities, server info and instructions", async () => {
    const r = await call(makeCtx(), "initialize");
    expect(r.result.protocolVersion).toBeTypeOf("string");
    expect(r.result.serverInfo.name).toBe("osler-admin");
    expect(r.result.capabilities.tools).toBeDefined();
    expect(r.result.instructions).toContain("content_admin");
    expect(r.result.instructions).toContain("Authoring & Review Queue");
  });

  it("tools/list advertises schemas without handlers", async () => {
    const r = await call(makeCtx(), "tools/list");
    const names = r.result.tools.map((t: any) => t.name);
    expect(names).toContain("create_content_pack");
    expect(names).not.toContain("approve");
    for (const t of r.result.tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.run).toBeUndefined();
    }
  });

  it("never exposes publishing tools", async () => {
    for (const name of ["publish", "approve", "reject", "unpublish", "delete_content", "put_config"]) {
      expect(findTool(name)).toBeUndefined();
    }
  });

  it("unknown methods produce a -32601 error", async () => {
    const r = await call(makeCtx(), "resources/list");
    expect(r.error.code).toBe(-32601);
  });

  it("notifications alone yield a null payload (HTTP 202)", async () => {
    const payload = await handleRpc(makeCtx(), { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(payload).toBeNull();
  });

  it("mirrors the request shape: single object for single requests, array for batches", async () => {
    const single = await handleRpc(makeCtx(), { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(Array.isArray(single)).toBe(false);
    expect((single as any).result.tools).toBeDefined();
    const batch = await handleRpc(makeCtx(), [
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
    ]);
    expect(Array.isArray(batch)).toBe(true);
    expect(batch).toHaveLength(2);
  });
});

describe("MCP tools/call", () => {
  it("returns structured content for a successful validation", async () => {
    const ctx = makeCtx({ validateContent: () => [] });
    const r = await call(ctx, "tools/call", { name: "validate_content", arguments: { contentType: "quiz", body: VALID_QUIZ } });
    expect(r.result.structuredContent.errors).toEqual([]);
    expect(r.result.content[0].type).toBe("text");
  });

  it("surfaces schema errors from create_content_pack validateFirst without writing anything", async () => {
    const writes: string[] = [];
    const ctx = makeCtx({
      validateContent: () => ["quiz: `questions` array required"],
      r2Put: async (key) => void writes.push(key),
    });
    const r = await call(ctx, "tools/call", {
      name: "create_content_pack",
      arguments: { contentType: "quiz", title: "Broken", body: "{ not valid", validateFirst: true },
    });
    expect(r.result.structuredContent.ok).toBe(false);
    expect(writes).toHaveLength(0);
  });

  it("rejects invalid asset paths in upload_asset", async () => {
    const ctx = makeCtx();
    const r = await call(ctx, "tools/call", {
      name: "upload_asset",
      arguments: { id: "11111111-1111-4111-8111-111111111111", path: "../escape.png", dataUri: "data:image/png;base64,AAA" },
    });
    expect(JSON.stringify(r.result.content[0].text)).toContain("Invalid asset path");
  });

  it("reports (not aborts) on a bad asset inside create_content_pack", async () => {
    const r = await call(makeCtx(), "tools/call", {
      name: "create_content_pack",
      arguments: { contentType: "quiz", title: "P", body: VALID_QUIZ, assets: [{ path: "../evil.png", dataUri: "data:image/png;base64,AAA" }] },
    });
    expect(r.result.structuredContent.failedAssets[0].error).toContain("Invalid asset path");
    expect(r.result.structuredContent.status).toBe("draft");
  });

  it("errors on unknown tools", async () => {
    const r = await call(makeCtx(), "tools/call", { name: "nope", arguments: {} });
    expect(r.error.code).toBe(-32601);
  });

  it("rejects update_published_content bodies over the size cap", async () => {
    const ctx = makeCtx({ scope: "admin" });
    const r = await call(ctx, "tools/call", {
      name: "update_published_content",
      arguments: { key: "content-files/quiz/x.json", body: "x".repeat(6_000_000) },
    });
    expect(JSON.stringify(r.result.content[0].text)).toMatch(/up to 5 MB/);
  });

  it("rejects update_config payloads over the size cap", async () => {
    const ctx = makeCtx({ scope: "admin" });
    const r = await call(ctx, "tools/call", {
      name: "update_config",
      arguments: { config: { blob: "x".repeat(2_000_000) } },
    });
    expect(JSON.stringify(r.result.content[0].text)).toMatch(/up to 1 MB/);
  });

  it("prompts/get builds the qbank-from-pdf workflow message", async () => {
    const r = await call(makeCtx(), "prompts/get", { name: "qbank_from_pdf", arguments: { sourceDescription: "/docs/cardio.pdf" } });
    const text = r.result.messages[0].content.text;
    expect(text).toContain("/docs/cardio.pdf");
    expect(text).toContain("create_content_pack");
  });
});

describe("MCP bulk tools", () => {
  const ID_A = "11111111-1111-4111-8111-111111111111";
  const ID_B = "22222222-2222-4222-8222-222222222222";

  function ctxWithObject(obj: any, overrides: Partial<McpCtx> = {}): McpCtx {
    const db = {
      prepare: (_sql: string) => ({
        bind: (..._args: unknown[]) => ({ first: async () => obj, all: async () => ({ results: [] }), run: async () => {} }),
      }),
    } as unknown as McpCtx["env"]["DB"];
    return makeCtx({ env: { ...makeCtx().env, DB: db } as any, ...overrides });
  }

  it("bulk_get_content_objects fetches several packs in one call", async () => {
    const r = await call(makeCtx(), "tools/call", { name: "bulk_get_content_objects", arguments: { ids: [ID_A, ID_B] } });
    expect(r.result.structuredContent.total).toBe(2);
    expect(r.result.structuredContent.succeeded).toBe(2);
  });

  it("bulk_update_draft_bodies writes owned drafts", async () => {
    const r = await call(makeCtx(), "tools/call", {
      name: "bulk_update_draft_bodies",
      arguments: { updates: [{ id: ID_A, body: VALID_QUIZ }, { id: ID_B, body: VALID_QUIZ }] },
    });
    expect(r.result.structuredContent.succeeded).toBe(2);
  });

  it("bulk_update_draft_bodies fails inline (not aborts) on foreign objects", async () => {
    const ctx = ctxWithObject({ id: ID_A, r2_key_base: "content/quiz/obj1", content_type: "quiz", title: "T", language: "en", status: "draft", created_by: "user-2" });
    const r = await call(ctx, "tools/call", {
      name: "bulk_update_draft_bodies",
      arguments: { updates: [{ id: ID_A, body: VALID_QUIZ }] },
    });
    expect(r.result.structuredContent.succeeded).toBe(0);
    expect(r.result.structuredContent.results[0].error).toMatch(/Content object not found/);
  });

  it("bulk_submit_for_review refuses published objects inline", async () => {
    const ctx = ctxWithObject({ id: ID_A, r2_key_base: "content/quiz/obj1", content_type: "quiz", title: "T", language: "en", status: "published", created_by: "user-1" });
    const r = await call(ctx, "tools/call", { name: "bulk_submit_for_review", arguments: { ids: [ID_A] } });
    expect(r.result.structuredContent.succeeded).toBe(0);
    expect(r.result.structuredContent.results[0].error).toMatch(/unpublish to draft/);
  });

  it("bulk_create_content_packs creates several packs in one call", async () => {
    const r = await call(makeCtx(), "tools/call", {
      name: "bulk_create_content_packs",
      arguments: { packs: [{ contentType: "quiz", title: "P1", body: VALID_QUIZ }, { contentType: "quiz", title: "P2", body: VALID_QUIZ }] },
    });
    expect(r.result.structuredContent.total).toBe(2);
    expect(r.result.structuredContent.succeeded).toBe(2);
    expect(r.result.structuredContent.results[0].id).toBeTypeOf("string");
  });

  it("bulk tools reject oversized batches wholesale", async () => {
    const r = await call(makeCtx(), "tools/call", {
      name: "bulk_submit_for_review",
      arguments: { ids: Array.from({ length: 21 }, () => ID_A) },
    });
    expect(JSON.stringify(r.result.content[0].text)).toMatch(/1-20/);
  });
});

describe("MCP observability tools", () => {
  it("get_analytics_overview is admin-only", async () => {
    const r = await call(makeCtx(), "tools/call", { name: "get_analytics_overview", arguments: { days: 7 } });
    expect(JSON.stringify(r.result.content[0].text)).toMatch(/'admin' privilege|publish rights/);
  });

  it("get_analytics_overview reports unwired hosts", async () => {
    const r = await call(makeCtx({ scope: "admin" }), "tools/call", { name: "get_analytics_overview", arguments: {} });
    expect(JSON.stringify(r.result.content[0].text)).toMatch(/not wired/);
  });

  it("get_analytics_overview returns aggregates when wired", async () => {
    const ctx = makeCtx({ scope: "admin", getAnalyticsOverview: async () => ({ totalEvents: 42, jsErrors: 3 }) });
    const r = await call(ctx, "tools/call", { name: "get_analytics_overview", arguments: { days: 30 } });
    expect(r.result.structuredContent.days).toBe(30);
    expect(r.result.structuredContent.totalEvents).toBe(42);
  });

  it("get_js_errors is admin-only and returns groups when wired", async () => {
    const denied = await call(makeCtx(), "tools/call", { name: "get_js_errors", arguments: {} });
    expect(JSON.stringify(denied.result.content[0].text)).toMatch(/'admin' privilege|publish rights/);
    const ctx = makeCtx({ scope: "admin", getJsErrors: async () => [{ message: "boom", count: 2 }] });
    const r = await call(ctx, "tools/call", { name: "get_js_errors", arguments: { days: 1 } });
    expect(r.result.structuredContent.count).toBe(1);
    expect(r.result.structuredContent.items[0].message).toBe("boom");
  });

  it("tools/list advertises the bulk and observability tools", async () => {
    const r = await call(makeCtx(), "tools/list");
    const names = r.result.tools.map((t: any) => t.name);
    for (const n of ["bulk_get_content_objects", "bulk_update_draft_bodies", "bulk_create_content_packs", "bulk_submit_for_review", "get_analytics_overview", "get_js_errors"]) {
      expect(names).toContain(n);
    }
  });
});

describe("MCP bulk_validate", () => {
  const ID_A = "11111111-1111-4111-8111-111111111111";

  it("reports valid packs with content counts", async () => {
    const ctx = makeCtx();
    await ctx.r2Put("content/quiz/obj1/draft.json", VALID_QUIZ);
    const r = await call(ctx, "tools/call", { name: "bulk_validate", arguments: { ids: [ID_A] } });
    expect(r.result.structuredContent.valid).toBe(1);
    expect(r.result.structuredContent.results[0].counts).toEqual({ questions: 1, emqSets: 0, emqStems: 0 });
  });

  it("reports schema errors inline without aborting", async () => {
    const ctx = makeCtx({ validateContent: () => ["quiz: `questions` array required"] });
    await ctx.r2Put("content/quiz/obj1/draft.json", VALID_QUIZ);
    const r = await call(ctx, "tools/call", { name: "bulk_validate", arguments: { ids: [ID_A] } });
    expect(r.result.structuredContent.invalid).toBe(1);
    expect(r.result.structuredContent.results[0].errors).toEqual(["quiz: `questions` array required"]);
  });

  it("reports unknown ids inline", async () => {
    const db = {
      prepare: (_sql: string) => ({
        bind: (..._args: unknown[]) => ({ first: async () => null, all: async () => ({ results: [] }), run: async () => {} }),
      }),
    } as unknown as McpCtx["env"]["DB"];
    const ctx = makeCtx({ env: { ...makeCtx().env, DB: db } as any });
    const r = await call(ctx, "tools/call", { name: "bulk_validate", arguments: { ids: [ID_A] } });
    expect(r.result.structuredContent.invalid).toBe(1);
    expect(r.result.structuredContent.results[0].error).toMatch(/not found/i);
  });
});

describe("MCP duplicate_content_object", () => {
  const ID_A = "11111111-1111-4111-8111-111111111111";

  it("clones a readable pack into an owned draft", async () => {
    const ctx = makeCtx();
    await ctx.r2Put("content/quiz/obj1/draft.json", VALID_QUIZ);
    const r = await call(ctx, "tools/call", { name: "duplicate_content_object", arguments: { id: ID_A } });
    const sc = r.result.structuredContent;
    expect(sc.ok).toBe(true);
    expect(sc.sourceId).toBe(ID_A);
    expect(sc.id).not.toBe(ID_A);
    expect(sc.title).toMatch(/Copy of/);
    expect(sc.status).toBe("draft");
    // Clone body readable through the new draft slot.
    const dup = await ctx.r2Get(`content/quiz/${sc.id}/draft.json`);
    expect(dup).toBe(VALID_QUIZ);
  });

  it("accepts a custom title and refuses body-less sources", async () => {
    const ctx = makeCtx();
    await ctx.r2Put("content/quiz/obj1/draft.json", VALID_QUIZ);
    const r = await call(ctx, "tools/call", { name: "duplicate_content_object", arguments: { id: ID_A, title: "Remix" } });
    expect(r.result.structuredContent.title).toBe("Remix");
    const empty = makeCtx();
    const bad = await call(empty, "tools/call", { name: "duplicate_content_object", arguments: { id: ID_A } });
    expect(JSON.stringify(bad.result.content[0].text)).toMatch(/no readable body/);
  });
});

describe("MCP bulk_delete_content_objects", () => {
  const ID_A = "11111111-1111-4111-8111-111111111111";

  it("requires human approval, then deletes", async () => {
    const ctx = makeCtx();
    const first = await callRaw(ctx, "tools/call", { name: "bulk_delete_content_objects", arguments: { ids: [ID_A] } });
    const text = String(first.result.content[0].text);
    expect(text).toMatch(/HUMAN APPROVAL REQUIRED/);
    const approvalId = approvalIdFrom(text);
    expect(approvalId).toBeTypeOf("string");
    // confirm/continueToken authorize nothing any more.
    const agentOnly = await callRaw(ctx, "tools/call", {
      name: "bulk_delete_content_objects",
      arguments: { ids: [ID_A], confirm: true, continueToken: "whatever" },
    });
    expect(String(agentOnly.result.content[0].text)).toMatch(/HUMAN APPROVAL REQUIRED/);
    await approveIfParked(ctx, first.result);
    const second = await callRaw(ctx, "tools/call", {
      name: "bulk_delete_content_objects",
      arguments: { ids: [ID_A], approvalId },
    });
    expect(second.result.structuredContent).toMatchObject({ ok: true, deleted: [ID_A] });
  });

  it("parks a fresh approval naming the exact id set", async () => {
    const ctx = makeCtx();
    const first = await callRaw(ctx, "tools/call", { name: "bulk_delete_content_objects", arguments: { ids: [ID_A] } });
    const approvalId = approvalIdFrom(String(first.result.content[0].text));
    await approveIfParked(ctx, first.result);
    const ID_B = "22222222-2222-4222-8222-222222222222";
    const retry = await callRaw(ctx, "tools/call", {
      name: "bulk_delete_content_objects",
      arguments: { ids: [ID_A, ID_B] },
    });
    expect(String(retry.result.content[0].text)).toMatch(/HUMAN APPROVAL REQUIRED/);
    expect(approvalIdFrom(String(retry.result.content[0].text))).not.toBe(approvalId);
  });

  it("skips published items inline for content_admin", async () => {
    const db = {
      prepare: (_sql: string) => ({
        bind: (..._args: unknown[]) => ({
          first: async () => ({ id: ID_A, r2_key_base: "content/quiz/obj1", content_type: "quiz", title: "T", language: "en", status: "published", created_by: "user-1" }),
          all: async () => ({ results: [] }),
          run: async () => ({ meta: { changes: 1 } }),
        }),
        first: async () => null, all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 1 } }),
      }),
    } as unknown as McpCtx["env"]["DB"];
    const ctx = makeCtx({ env: { ...makeCtx().env, DB: db } as any });
    const r = await call(ctx, "tools/call", { name: "bulk_delete_content_objects", arguments: { ids: [ID_A] } });
    expect(r.result.structuredContent.ok).toBe(false);
    expect(r.result.structuredContent.skipped[0].error).toMatch(/publish rights in this cohort/);
  });
});

describe("MCP review triage tools", () => {
  const ID_A = "11111111-1111-4111-8111-111111111111";

  function ctxWithStatus(status: string, overrides: Partial<McpCtx> = {}): McpCtx {
    const db = {
      prepare: (_sql: string) => ({
        bind: (..._args: unknown[]) => ({
          first: async () => ({ id: ID_A, r2_key_base: "content/quiz/obj1", content_type: "quiz", title: "T", language: "en", status, created_by: "user-1" }),
          all: async () => ({ results: [] }),
          run: async () => ({ meta: { changes: 1 } }),
        }),
        first: async () => null, all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 1 } }),
      }),
    } as unknown as McpCtx["env"]["DB"];
    return makeCtx({ env: { ...makeCtx().env, DB: db } as any, ...overrides });
  }

  it("bulk_approve_content is admin-only", async () => {
    const r = await call(makeCtx(), "tools/call", { name: "bulk_approve_content", arguments: { items: [{ id: ID_A }] } });
    expect(JSON.stringify(r.result.content[0].text)).toMatch(/'admin' privilege|publish rights/);
  });

  it("bulk_approve_content publishes pending items when wired", async () => {
    const ctx = ctxWithStatus("pending", { scope: "admin", publishObject: async () => ({ ok: true, hybridKeys: [] }) });
    const r = await call(ctx, "tools/call", { name: "bulk_approve_content", arguments: { items: [{ id: ID_A }] } });
    expect(r.result.structuredContent.succeeded).toBe(1);
    expect(r.result.structuredContent.results[0].status).toBe("published");
  });

  it("bulk_approve_content fails non-pending items inline", async () => {
    const ctx = ctxWithStatus("draft", { scope: "admin", publishObject: async () => ({ ok: true, hybridKeys: [] }) });
    const r = await call(ctx, "tools/call", { name: "bulk_approve_content", arguments: { items: [{ id: ID_A }] } });
    expect(r.result.structuredContent.succeeded).toBe(0);
    expect(r.result.structuredContent.results[0].error).toMatch(/expected 'pending'/);
  });

  it("bulk_reject_content records per-item reasons", async () => {
    const ctx = ctxWithStatus("pending", { scope: "admin" });
    const r = await call(ctx, "tools/call", { name: "bulk_reject_content", arguments: { items: [{ id: ID_A, reason: "Q3 has two correct answers" }] } });
    expect(r.result.structuredContent.succeeded).toBe(1);
    expect(r.result.structuredContent.results[0].reason).toBe("Q3 has two correct answers");
  });

  it("get_object_diff shows all three slots to the owner", async () => {
    const ctx = makeCtx();
    await ctx.r2Put("content/quiz/obj1/draft.json", VALID_QUIZ);
    const r = await call(ctx, "tools/call", { name: "get_object_diff", arguments: { id: ID_A } });
    expect(r.result.structuredContent.draft).toBe(VALID_QUIZ);
    expect(r.result.structuredContent.pending).toBeNull();
    expect(r.result.structuredContent.published).toBeNull();
  });

  it("get_object_diff refuses foreign drafts", async () => {
    const db = {
      prepare: (_sql: string) => ({
        bind: (..._args: unknown[]) => ({
          first: async () => ({ id: ID_A, r2_key_base: "content/quiz/obj1", content_type: "quiz", title: "T", language: "en", status: "draft", created_by: "user-2" }),
          all: async () => ({ results: [] }),
          run: async () => {},
        }),
      }),
    } as unknown as McpCtx["env"]["DB"];
    const ctx = makeCtx({ env: { ...makeCtx().env, DB: db } as any });
    const r = await call(ctx, "tools/call", { name: "get_object_diff", arguments: { id: ID_A } });
    expect(JSON.stringify(r.result.content[0].text)).toMatch(/Content object not found/);
  });
});

describe("MCP organize tools", () => {
  const ID_A = "11111111-1111-4111-8111-111111111111";
  const ID_B = "22222222-2222-4222-8222-222222222222";

  function ctxWithObjects(byId: Record<string, any>): McpCtx {
    const db = {
      prepare: (_sql: string) => ({
        bind: (...args: unknown[]) => ({
          first: async () => byId[String(args[0])] ?? null,
          all: async () => ({ results: [] }),
          run: async () => {},
        }),
      }),
    } as unknown as McpCtx["env"]["DB"];
    return makeCtx({ env: { ...makeCtx().env, DB: db } as any });
  }

  const draftObj = (id: string, by = "user-1", status = "draft") => ({
    id, r2_key_base: "content/quiz/obj1", content_type: "quiz", title: "T", language: "en", status, created_by: by,
  });

  it("bulk_set_titles renames owned packs", async () => {
    const ctx = ctxWithObjects({ [ID_A]: draftObj(ID_A), [ID_B]: draftObj(ID_B) });
    const r = await call(ctx, "tools/call", {
      name: "bulk_set_titles",
      arguments: { items: [{ id: ID_A, title: "New A" }, { id: ID_B, title: "New B" }] },
    });
    expect(r.result.structuredContent.succeeded).toBe(2);
    expect(r.result.structuredContent.results[0].title).toBe("New A");
  });

  it("bulk_set_titles fails foreign packs inline", async () => {
    const ctx = ctxWithObjects({ [ID_A]: draftObj(ID_A, "user-2") });
    const r = await call(ctx, "tools/call", {
      name: "bulk_set_titles",
      arguments: { items: [{ id: ID_A, title: "Hijack" }] },
    });
    expect(r.result.structuredContent.succeeded).toBe(0);
    expect(r.result.structuredContent.results[0].error).toMatch(/Content object not found/);
  });

  it("bulk_set_target_paths moves drafts but refuses published", async () => {
    const ctx = ctxWithObjects({ [ID_A]: draftObj(ID_A), [ID_B]: draftObj(ID_B, "user-1", "published") });
    const r = await call(ctx, "tools/call", {
      name: "bulk_set_target_paths",
      arguments: { items: [{ id: ID_A, targetPath: "cardio/acs" }, { id: ID_B, targetPath: "cardio/acs" }] },
    });
    expect(r.result.structuredContent.succeeded).toBe(1);
    expect(r.result.structuredContent.results[0].targetPath).toBe("cardio/acs");
    expect(r.result.structuredContent.results[1].error).toMatch(/unpublish to draft/);
  });
});
describe("MCP listing/search filters", () => {
  function capturingDb(first: unknown, all: unknown, seen: { sql: string; args: unknown[] }[]) {
    // D1 statements expose first/all/run both directly and under bind() —
    // the overview/count queries bind no params, so the stub needs both.
    return {
      prepare: (sql: string) => {
        const stmt = {
          first: async () => first,
          all: async () => all,
          run: async () => {},
        };
        return {
          ...stmt,
          bind: (...args: unknown[]) => {
            seen.push({ sql, args });
            return stmt;
          },
        };
      },
    } as unknown as McpCtx["env"]["DB"];
  }

  it("list_content_objects filters by engine type and language", async () => {
    const seen: { sql: string; args: unknown[] }[] = [];
    const ctx = makeCtx({ env: { ...makeCtx().env, DB: capturingDb(null, { results: [] }, seen) } as any });
    const r = await call(ctx, "tools/call", { name: "list_content_objects", arguments: { contentType: "quiz", language: "ar" } });
    expect(r.result.structuredContent.total).toBe(0);
    expect(seen[0].sql).toMatch(/co\.content_type = \?/);
    expect(seen[0].sql).toMatch(/co\.language = \?/);
    expect(seen[0].args).toContain("quiz");
    expect(seen[0].args).toContain("ar");
  });

  it("search_content accepts rejected status, language, and limit", async () => {
    const seen: { sql: string; args: unknown[] }[] = [];
    const ctx = makeCtx({ env: { ...makeCtx().env, DB: capturingDb(null, { results: [] }, seen) } as any });
    const r = await call(ctx, "tools/call", {
      name: "search_content",
      arguments: { query: "cardio", status: "rejected", language: "en", limit: 10 },
    });
    expect(r.result.structuredContent.count).toBe(0);
    expect(seen[0].sql).toMatch(/status = \?/);
    expect(seen[0].args).toEqual(expect.arrayContaining(["%cardio%", "rejected", "en", 10]));
  });

  it("get_instance_overview reports per-engine counts and the pending total", async () => {
    const db = {
      prepare: (sql: string) => {
        const stmt = {
          first: async () => ({ n: 7 }),
          // Efficiency 120: by-status, by-type and user counts ride
          // one UNION statement with a kind marker per row.
          all: async () => ({ results: [
            { kind: "status", k: "pending", n: 2 },
            { kind: "status", k: "draft", n: 5 },
            { kind: "type", k: "quiz", n: 3 },
            { kind: "users", k: null, n: 7 },
          ] }),
          run: async () => {},
        };
        return { ...stmt, bind: (..._args: unknown[]) => stmt };
      },
    } as unknown as McpCtx["env"]["DB"];
    const ctx = makeCtx({ scope: "admin", env: { ...makeCtx().env, DB: db } as any, readContentVersion: async () => "v42" });
    const r = await call(ctx, "tools/call", { name: "get_instance_overview", arguments: {} });
    const sc = r.result.structuredContent;
    expect(sc.contentByType).toEqual({ quiz: 3 });
    expect(sc.pendingReview).toBe(2);
    expect(sc.users).toBe(7);
    expect(sc.contentVersion).toBe("v42");
  });

  it("list_content_files can browse manifests with the content-manifests/ prefix", async () => {
    let prefix = "";
    const base = makeCtx();
    const ctx = makeCtx({
      env: {
        ...base.env,
        CONTENT: {
          ...(base.env.CONTENT as any),
          list: async (opts: any) => {
            prefix = opts.prefix;
            return { objects: [], truncated: false };
          },
        },
      } as any,
    });
    await call(ctx, "tools/call", { name: "list_content_files", arguments: { prefix: "content-manifests/qbank" } });
    expect(prefix).toBe("content-manifests/qbank");
  });
});

describe("MCP get_object_diff truncation", () => {
  const ID_A = "11111111-1111-4111-8111-111111111111";

  it("caps long bodies by default with lengths/truncated flags", async () => {
    const ctx = makeCtx();
    await ctx.r2Put("content/quiz/obj1/draft.json", "x".repeat(25_000));
    const r = await call(ctx, "tools/call", { name: "get_object_diff", arguments: { id: ID_A } });
    const sc = r.result.structuredContent;
    expect(sc.draft).toHaveLength(20_000);
    expect(sc.lengths.draft).toBe(25_000);
    expect(sc.truncated.draft).toBe(true);
    expect(sc.pending).toBeNull();
    expect(sc.lengths.pending).toBe(0);
  });

  it("returns full bodies with maxChars 0", async () => {
    const ctx = makeCtx();
    await ctx.r2Put("content/quiz/obj1/draft.json", "y".repeat(25_000));
    const r = await call(ctx, "tools/call", { name: "get_object_diff", arguments: { id: ID_A, maxChars: 0 } });
    const sc = r.result.structuredContent;
    expect(sc.draft).toHaveLength(25_000);
    expect(sc.truncated.draft).toBe(false);
    expect(sc.maxChars).toBeNull();
  });
});

describe("MCP batch handling", () => {  it("rejects a batch over the size cap without executing any of it", async () => {
    const writes: string[] = [];
    const ctx = makeCtx({ r2Put: async (key) => void writes.push(key) });
    const entries = Array.from({ length: 30 }, (_, i) => ({
      jsonrpc: "2.0",
      id: i,
      method: "tools/call",
      params: { name: "create_content_pack", arguments: { contentType: "quiz", title: `P${i}`, body: VALID_QUIZ } },
    }));
    const payload = await handleRpc(ctx, entries);
    expect(payload).toHaveLength(1);
    expect((payload as any)[0].error.message).toMatch(/Batch too large/);
    expect(writes).toHaveLength(0);
  });

  it("accepts a batch at the cap", async () => {
    const ctx = makeCtx();
    const entries = Array.from({ length: 25 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "tools/list" }));
    const payload = await handleRpc(ctx, entries);
    expect(payload).toHaveLength(25);
  });
});

describe("MCP authoring standards", () => {
  it("serves the Block-20 house standard as a default instruction", () => {
    expect(SERVER_INSTRUCTIONS).toContain("## 5. House Standard: 20-Question Blocks");
    expect(SERVER_INSTRUCTIONS).toContain('"id": "block-N", "title": "Block N"');
    expect(SERVER_INSTRUCTIONS).toContain("the LAST block takes the remainder");
    expect(SERVER_INSTRUCTIONS).toContain("chapter-free");
  });

  it("serves verbatim-first parsing as the default", () => {
    expect(SERVER_INSTRUCTIONS).toContain("verbatim-first");
    expect(SERVER_INSTRUCTIONS).toContain("never from inference");
  });

  it("parse tools advertise verbatim transcription and Block chapters", () => {
    const qbank = findTool("parse_qbank_pdf")!;
    expect(qbank).toBeDefined();
    expect(qbank.description).toMatch(/VERBATIM/);
    expect(qbank.description).toContain("Block");
    const written = findTool("parse_written_pdf")!;
    expect(written).toBeDefined();
    expect(written.description).toMatch(/VERBATIM/);
    expect(written.description).toContain("Block");
  });

  it("qbank_from_pdf prompt teaches verbatim transcription and blocks", () => {
    const prompt = PROMPTS.find((pr) => pr.name === "qbank_from_pdf")!;
    expect(prompt).toBeDefined();
    const text = prompt.build({ sourceDescription: "x" });
    expect(text).toMatch(/VERBATIM/);
    expect(text).toContain("Block");
  });
});

describe("MCP placement guards", () => {
  const OID = "11111111-1111-4111-8111-111111111111";
  const BASE = "content/quiz/obj1";
  const FILE_KEY = "content-files/qbank/cardio/questions.json";
  const VALID_QUIZ_LIVE = JSON.stringify({ questions: [{ id: "q9", question: "Live?", options: ["a", "b"], correct: 0 }] });

  // Programmable D1 stand-in: routes on SQL text. `row` is the content_objects
  // row (with a mutable updated_at), `owners` the published_r2_key claimants.
  function ctxWithDb(row: any, owners: any[], overrides: Partial<McpCtx> = {}): McpCtx {
    const db = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          first: async () => {
            if (/SELECT id, r2_key_base, cohort_id, semester_id FROM content_objects WHERE published_r2_key/.test(sql)) return owners[0] ?? null;
            if (/SELECT updated_at FROM content_objects/.test(sql)) return { updated_at: row.updated_at };
            return row;
          },
          all: async () => {
            if (/SELECT id, r2_key_base, cohort_id, semester_id FROM content_objects WHERE published_r2_key/.test(sql)) return { results: owners };
            return { results: [] };
          },
          run: async () => {
            if (/UPDATE content_objects SET title = .* WHERE id = \? AND updated_at = \?/.test(sql)) {
              const want = args[args.length - 1];
              if (want === row.updated_at) {
                row.updated_at = args[1];
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            }
            if (/UPDATE content_objects SET/.test(sql)) {
              if (args.length >= 2 && typeof args[1] === "number" && /updated_at = \?/.test(sql)) row.updated_at = args[1];
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 1 } };
          },
        }),
      }),
    } as unknown as McpCtx["env"]["DB"];
    return makeCtx({ env: { ...makeCtx().env, DB: db } as any, scope: "admin", ...overrides });
  }

  it("hotfix syncs the owning pack's published slot so editors match students", async () => {
    const row = { id: OID, r2_key_base: BASE, content_type: "quiz", title: "T", language: "en", status: "published", created_by: "user-1", updated_at: 100 };
    const ctx = ctxWithDb(row, [{ id: OID, r2_key_base: BASE, cohort_id: "default", semester_id: null }]);
    await ctx.r2Put(FILE_KEY, '{"live":true}');
    const r = await call(ctx, "tools/call", { name: "update_published_content", arguments: { key: FILE_KEY, body: '{"fixed":true}', expectedCurrentBody: await sha1Hex('{"live":true}') } });
    const out = r.result.structuredContent;
    expect(out.ok).toBe(true);
    expect(out.objectSynced).toBe(true);
    expect(out.ownerId).toBe(OID);
    expect(out.warning).toBeUndefined();
  });

  it("hotfix requires the sha the agent read — a blind write is refused", async () => {
    const row = { id: OID, r2_key_base: BASE, content_type: "quiz", title: "T", language: "en", status: "published", created_by: "user-1", updated_at: 100 };
    const ctx = ctxWithDb(row, []);
    const refused = await call(ctx, "tools/call", { name: "update_published_content", arguments: { key: FILE_KEY, body: '{"x":1}' } });
    expect(JSON.stringify(refused.result.content[0].text)).toMatch(/is required/);
    expect(await ctx.r2Get(FILE_KEY)).toBe(null);
  });

  it("hotfix on an unmanaged file warns instead of pretending editors see it", async () => {
    const row = { id: OID, r2_key_base: BASE, content_type: "quiz", title: "T", language: "en", status: "published", created_by: "user-1", updated_at: 100 };
    const ctx = ctxWithDb(row, []);
    await ctx.r2Put(FILE_KEY, '{"live":true}');
    const r = await call(ctx, "tools/call", { name: "update_published_content", arguments: { key: FILE_KEY, body: '{"fixed":true}', expectedCurrentBody: await sha1Hex('{"live":true}') } });
    const out = r.result.structuredContent;
    expect(out.ok).toBe(true);
    expect(out.objectSynced).toBe(false);
    expect(out.warning).toMatch(/No managed pack/);
  });

  it("draft save with a matching token succeeds and returns the new token", async () => {
    const row = { id: OID, r2_key_base: BASE, content_type: "quiz", title: "T", language: "en", status: "draft", created_by: "user-1", updated_at: 100 };
    const ctx = ctxWithDb(row, []);
    const r = await call(ctx, "tools/call", { name: "update_draft_body", arguments: { id: OID, body: '{"title":"T2"}', expectedUpdatedAt: 100 } });
    const out = r.result.structuredContent;
    expect(out.ok).toBe(true);
    expect(out.updatedAt).toBeGreaterThan(100);
  });

  it("draft save with a stale token is refused instead of reverting newer work", async () => {
    const row = { id: OID, r2_key_base: BASE, content_type: "quiz", title: "T", language: "en", status: "draft", created_by: "user-1", updated_at: 200 };
    const ctx = ctxWithDb(row, []);
    const r = await call(ctx, "tools/call", { name: "update_draft_body", arguments: { id: OID, body: '{"title":"stale"}', expectedUpdatedAt: 100 } });
    expect(JSON.stringify(r.result.content[0].text)).toMatch(/changed since you read it/);
  });

  it("publish_content forwards allowMove and force and echoes relocation reporting", async () => {
    const row = { id: OID, r2_key_base: BASE, content_type: "quiz", title: "T", language: "en", status: "draft", created_by: "user-1", updated_at: 100 };
    let seen: any = null;
    const ctx = ctxWithDb(row, [], {
      publishObject: (async (objectId: string, targetPath?: string | null, opts?: { allowMove?: boolean; force?: boolean; silent?: boolean }) => {
        seen = { objectId, targetPath, opts };
        return { ok: true, hybridKeys: ["content-files/qbank/new/questions.json"], moved: true, previousKey: "content-files/qbank/old/questions.json", publishedKey: "content-files/qbank/new/questions.json" };
      }) as any,
    });
    const r = await call(ctx, "tools/call", { name: "publish_content", arguments: { id: OID, allowMove: true, force: true } });
    const out = r.result.structuredContent;
    expect(seen.opts).toEqual({ allowMove: true, force: true, silent: false });
    expect(out.moved).toBe(true);
    expect(out.previousKey).toBe("content-files/qbank/old/questions.json");
    expect(out.publishedKey).toBe("content-files/qbank/new/questions.json");
  });

  it("publish_content forwards the silent flag for minor fixes", async () => {
    const row = { id: OID, r2_key_base: BASE, content_type: "quiz", title: "T", language: "en", status: "published", created_by: "user-1", updated_at: 100 };
    let seen: any = null;
    const ctx = ctxWithDb(row, [], {
      publishObject: (async (_objectId: string, _targetPath?: string | null, opts?: any) => {
        seen = opts;
        return { ok: true, hybridKeys: [], moved: false, previousKey: null, publishedKey: FILE_KEY };
      }) as any,
    });
    await call(ctx, "tools/call", { name: "publish_content", arguments: { id: OID, silent: true } });
    expect(seen).toEqual({ allowMove: false, force: false, silent: true });
  });

  it("publish_content reports a copy that stopped before every asset landed", async () => {
    const row = { id: OID, r2_key_base: BASE, content_type: "osce", title: "T", language: "en", status: "draft", created_by: "user-1", updated_at: 100 };
    const ctx = ctxWithDb(row, [], {
      publishObject: (async () => ({
        ok: true,
        hybridKeys: ["content-files/osce/ent/nose/01-visual-diagnosis/stations.json"],
        moved: false,
        previousKey: null,
        publishedKey: "content-files/osce/ent/nose/01-visual-diagnosis/stations.json",
        assetsCopied: 16,
        assetsFailed: 0,
        assetsTruncated: true,
        assetsFailedKeys: [],
      })) as any,
    });
    const r = await call(ctx, "tools/call", { name: "publish_content", arguments: { id: OID } });
    const out = r.result.structuredContent;
    expect(out.status).toBe("published");
    expect(out.assetsCopied).toBe(16);
    expect(out.assetsFailed).toBe(0);
    expect(out.assetsTruncated).toBe(true);
    expect(String(out.assetsNote)).toMatch(/invocation budget/);
  });

  it("publish_content names the asset files that did not copy", async () => {
    const row = { id: OID, r2_key_base: BASE, content_type: "osce", title: "T", language: "en", status: "draft", created_by: "user-1", updated_at: 100 };
    const missing = [
      "content-files/osce/ent/nose/01-visual-diagnosis/images/walsham-forceps.jpg",
      "content-files/osce/ent/nose/01-visual-diagnosis/images/septal-haematoma.jpg",
    ];
    const ctx = ctxWithDb(row, [], {
      publishObject: (async () => ({
        ok: true,
        hybridKeys: [],
        moved: false,
        previousKey: null,
        publishedKey: "content-files/osce/ent/nose/01-visual-diagnosis/stations.json",
        assetsCopied: 19,
        assetsFailed: 2,
        assetsTruncated: false,
        assetsFailedKeys: missing,
      })) as any,
    });
    const r = await call(ctx, "tools/call", { name: "publish_content", arguments: { id: OID } });
    const out = r.result.structuredContent;
    expect(out.assetsFailed).toBe(2);
    expect(out.assetsFailedKeys).toEqual(missing);
    expect(String(out.assetsNote)).toMatch(/did not reach the published folder/);
    expect(String(out.assetsNote)).toContain("walsham-forceps.jpg");
  });

  it("sync_draft_from_published heals the draft from the live file", async () => {
    const row = { id: OID, r2_key_base: BASE, content_type: "quiz", title: "T", language: "en", status: "published", created_by: "user-1", updated_at: 100, published_r2_key: FILE_KEY };
    const ctx = ctxWithDb(row, [{ id: OID, r2_key_base: BASE, cohort_id: "default", semester_id: null }]);
    await ctx.r2Put(FILE_KEY, VALID_QUIZ_LIVE);
    const r = await call(ctx, "tools/call", { name: "sync_draft_from_published", arguments: { id: OID, expectedUpdatedAt: 100 } });
    const out = r.result.structuredContent;
    expect(out.ok).toBe(true);
    expect(out.bytes).toBe(VALID_QUIZ_LIVE.length);
    expect(out.updatedAt).toBeGreaterThan(100);
    const diff = await call(ctx, "tools/call", { name: "get_object_diff", arguments: { id: OID, maxChars: 0 } });
    expect(diff.result.structuredContent.draft).toBe(VALID_QUIZ_LIVE);
  });

  it("sync_draft_from_published refuses a pack that was never published", async () => {
    const row = { id: OID, r2_key_base: BASE, content_type: "quiz", title: "T", language: "en", status: "draft", created_by: "user-1", updated_at: 100, published_r2_key: null };
    const ctx = ctxWithDb(row, []);
    const r = await call(ctx, "tools/call", { name: "sync_draft_from_published", arguments: { id: OID } });
    expect(JSON.stringify(r.result.content[0].text)).toMatch(/never published/);
  });
});

describe("MCP offline round-trip", () => {
  const OID = "11111111-1111-4111-8111-111111111111";
  const BASE = "content/quiz/obj1";
  const DRAFT_BODY = JSON.stringify({ title: "T", questions: [{ id: "q1", question: "2+2?", options: ["3", "4"], correct: 1 }] });

  it("update_draft_body refuses bodies past the 2 MB draft ceiling", async () => {
    const ctx = makeCtx();
    const r = await call(ctx, "tools/call", {
      name: "update_draft_body",
      arguments: { id: OID, body: "x".repeat(2_000_001) },
    });
    expect(JSON.stringify(r.result.content[0].text)).toMatch(/2 MB/);
  });

  function ctxRoundTrip(row: any, opts: { owners?: any[]; byKey?: any; validate?: string[]; listKeys?: string[]; binaries?: Record<string, Uint8Array> } = {}): McpCtx {
    const stored = new Map<string, string>([[`${BASE}/draft.json`, DRAFT_BODY]]);
    const db = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          first: async () => {
            if (/WHERE published_r2_key = \?/.test(sql)) return opts.byKey ?? null;
            if (/SELECT updated_at FROM/.test(sql)) return { updated_at: row.updated_at };
            return row;
          },
          all: async () => {
            if (/WHERE published_r2_key = \?/.test(sql)) return { results: opts.owners ?? [] };
            return { results: [] };
          },
          run: async () => {
            if (/AND updated_at = \?/.test(sql)) {
              const want = args[args.length - 1];
              if (want === row.updated_at) {
                row.updated_at = args[1];
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            }
            return { meta: { changes: 1 } };
          },
        }),
      }),
    } as unknown as McpCtx["env"]["DB"];
    return makeCtx({
      env: { ...makeCtx().env, DB: db } as any,
      scope: "admin",
      r2Get: async (key) => stored.get(key) ?? null,
      r2GetBinary: async (key: string) => (opts.binaries ?? {})[key] ?? null,
      r2List: async (prefix: string, limit?: number) => ({
        keys: (opts.listKeys ?? []).filter((k) => k.startsWith(prefix)).slice(0, limit ?? 1000),
        truncated: false,
      }),
      r2Put: async (key, text) => void stored.set(key, typeof text === "string" ? text : new TextDecoder().decode(text)),
      validateContent: () => opts.validate ?? [],
    });
  }

  const row = () => ({ id: OID, r2_key_base: BASE, content_type: "quiz", title: "T", language: "en", status: "draft", target_path: "cardio", published_r2_key: "content-files/qbank/cardio/questions.json", created_by: "user-1", updated_at: 100 });

  it("export carries the draft body plus the token needed for a safe re-upload", async () => {
    const r = await call(ctxRoundTrip(row()), "tools/call", { name: "export_content_packs", arguments: { ids: [OID] } });
    const out = r.result.structuredContent;
    expect(out.format).toBe("osler-content-bundle");
    expect(out.packs).toHaveLength(1);
    expect(out.packs[0]).toMatchObject({ id: OID, contentType: "quiz", updatedAt: 100, body: DRAFT_BODY });
  });

  it("import updates the matched pack and honors a fresh token", async () => {
    const ctx = ctxRoundTrip(row());
    const r = await call(ctx, "tools/call", {
      name: "import_content_packs",
      arguments: { packs: [{ id: OID, body: DRAFT_BODY, expectedUpdatedAt: 100 }] },
    });
    const out = r.result.structuredContent;
    expect(out.succeeded).toBe(1);
    expect(out.results[0]).toMatchObject({ ok: true, id: OID, action: "updated" });
    expect(out.results[0].updatedAt).toBeGreaterThan(100);
  });

  it("import refuses a stale token without writing", async () => {
    const ctx = ctxRoundTrip(row());
    const r = await call(ctx, "tools/call", {
      name: "import_content_packs",
      arguments: { packs: [{ id: OID, body: DRAFT_BODY, expectedUpdatedAt: 1 }] },
    });
    const out = r.result.structuredContent;
    expect(out.succeeded).toBe(0);
    expect(out.results[0].ok).toBe(false);
    expect(out.results[0].error).toMatch(/changed since you read it/);
  });

  it("import blocks invalid bodies before any write", async () => {
    const ctx = ctxRoundTrip(row(), { validate: ["quiz: `questions` array required"] });
    const r = await call(ctx, "tools/call", {
      name: "import_content_packs",
      arguments: { packs: [{ id: OID, body: '{"questions":[]}' }] },
    });
    const out = r.result.structuredContent;
    expect(out.succeeded).toBe(0);
    expect(out.results[0].error).toMatch(/Validation failed/);
  });

  it("import matches by publishedKey and previews with dryRun", async () => {
    const ctx = ctxRoundTrip(row(), { byKey: row() });
    const r = await call(ctx, "tools/call", {
      name: "import_content_packs",
      arguments: { packs: [{ publishedKey: "content-files/qbank/cardio/questions.json", body: DRAFT_BODY }], dryRun: true },
    });
    const out = r.result.structuredContent;
    expect(out.dryRun).toBe(true);
    expect(out.results[0]).toMatchObject({ ok: true, id: OID, action: "updated", valid: true });
  });

  it("import errors (not creates) on an unclaimed publishedKey", async () => {
    const ctx = ctxRoundTrip(row(), { byKey: null });
    const r = await call(ctx, "tools/call", {
      name: "import_content_packs",
      arguments: { packs: [{ publishedKey: "content-files/qbank/nowhere/questions.json", body: DRAFT_BODY }] },
    });
    const out = r.result.structuredContent;
    expect(out.succeeded).toBe(0);
    expect(out.results[0].error).toMatch(/No pack publishes/);
  });

  it("dryRun reports real validation failures instead of a blanket valid:true", async () => {
    const ctx = ctxRoundTrip(row(), { validate: ["quiz: boom"] });
    const r = await call(ctx, "tools/call", {
      name: "import_content_packs",
      arguments: { packs: [{ id: OID, body: DRAFT_BODY }], dryRun: true },
    });
    const out = r.result.structuredContent;
    expect(out.results[0].ok).toBe(false);
    expect(out.results[0].error).toMatch(/Validation failed/);
  });

  it("export bundles draft images as data URIs when asked", async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const ctx = ctxRoundTrip(row(), {
      listKeys: [`${BASE}/images/fig-1.png`],
      binaries: { [`${BASE}/images/fig-1.png`]: png },
    } as any);
    const r = await call(ctx, "tools/call", {
      name: "export_content_packs",
      arguments: { ids: [OID], includeImages: true },
    });
    const out = r.result.structuredContent;
    expect(out.packs[0].assets).toHaveLength(1);
    expect(out.packs[0].assets[0].path).toBe("images/fig-1.png");
    expect(out.packs[0].assets[0].dataUri.startsWith("data:image/png;base64,")).toBe(true);
  });

  it("import writes bundle assets into the draft base and reports per-file failures", async () => {
    const ctx = ctxRoundTrip(row());
    const { bytesToDataUri } = await import("../r2-keys");
    const good = bytesToDataUri(new Uint8Array([1, 2, 3]), "image/png");
    const r = await call(ctx, "tools/call", {
      name: "import_content_packs",
      arguments: {
        packs: [{
          id: OID,
          body: DRAFT_BODY,
          assets: [
            { path: "images/ok.png", dataUri: good },
            { path: "../evil.png", dataUri: good },
          ],
        }],
      },
    });
    const out = r.result.structuredContent;
    expect(out.succeeded).toBe(1);
    expect(out.results[0].assetsUploaded).toBe(1);
    expect(out.results[0].failedAssets).toHaveLength(1);
    expect(out.results[0].failedAssets[0].path).toBe("../evil.png");
  });

  it("import refuses a malformed id instead of silently creating a new pack", async () => {
    const ctx = ctxRoundTrip(row());
    const r = await call(ctx, "tools/call", {
      name: "import_content_packs",
      arguments: { packs: [{ id: "not-a-uuid", body: DRAFT_BODY }] },
    });
    const out = r.result.structuredContent;
    expect(out.succeeded).toBe(0);
    expect(out.results[0].error).toMatch(/Invalid object id/);
  });

  it("dryRun previews malformed asset entries inline instead of failing the pack", async () => {
    const ctx = ctxRoundTrip(row());
    const r = await call(ctx, "tools/call", {
      name: "import_content_packs",
      arguments: { packs: [{ id: OID, body: DRAFT_BODY, assets: [{ path: "" }] }], dryRun: true },
    });
    const out = r.result.structuredContent;
    expect(out.results[0].ok).toBe(true);
    expect(out.results[0].failedAssets).toHaveLength(1);
  });

  it("import refuses a bundle target that differs from the pack's own", async () => {
    const ctx = ctxRoundTrip(row());
    const r = await call(ctx, "tools/call", {
      name: "import_content_packs",
      arguments: { packs: [{ id: OID, body: DRAFT_BODY, targetPath: "somewhere/else" }] },
    });
    const out = r.result.structuredContent;
    expect(out.succeeded).toBe(0);
    expect(out.results[0].error).toMatch(/differs from this pack/);
  });

  it("import reports empty image payloads instead of storing zero-byte files", async () => {
    const ctx = ctxRoundTrip(row());
    const r = await call(ctx, "tools/call", {
      name: "import_content_packs",
      arguments: { packs: [{ id: OID, body: DRAFT_BODY, assets: [{ path: "images/empty.png", dataUri: "data:image/png;base64," }] }] },
    });
    const out = r.result.structuredContent;
    expect(out.succeeded).toBe(1);
    expect(out.results[0].assetsUploaded ?? 0).toBe(0);
    expect(out.results[0].failedAssets).toHaveLength(1);
  });
});

describe("MCP download_folder", () => {
  it("refuses prefixes outside the file keyspaces", async () => {
    const ctx = makeCtx();
    const r = await call(ctx, "tools/call", {
      name: "download_folder",
      arguments: { prefix: "content/quiz/obj1" },
    });
    expect(JSON.stringify(r.result.content[0].text)).toMatch(/must start with content-files/);
  });

  it("returns data URIs and counts skips honestly", async () => {
    const ctx = makeCtx({
      r2List: async (prefix: string) => ({
        keys: [`${prefix}a.json`, `${prefix}empty.json`, `${prefix}huge.bin`],
        truncated: false,
      }),
      r2GetBinary: async (key: string) => {
        if (key.endsWith("a.json")) return new TextEncoder().encode('{"ok":true}');
        if (key.endsWith("empty.json")) return new Uint8Array(0);
        return new Uint8Array(6_000_000);
      },
    });
    const r = await call(ctx, "tools/call", {
      name: "download_folder",
      arguments: { prefix: "content-files/qbank/demo" },
    });
    const out = r.result.structuredContent;
    expect(out.fileCount).toBe(1);
    expect(out.files[0].dataUri).toMatch(/^data:application\/json;base64,/);
    expect(out.truncated).toBe(false);
    expect(out.skipped).toHaveLength(2);
  });
});

describe("MCP surgical reads and patches", () => {
  const FILE_KEY = "content-files/qbank/cardio/questions.json";
  const PRETTY = JSON.stringify({ questions: [{ id: "q1", question: "Q?", options: ["a", "b"], correct: 1, explanation: "old" }] }, null, 2);

  it("read_content_file with jsonPointer returns the slice plus the whole-file sha", async () => {
    const ctx = makeCtx();
    await ctx.r2Put(FILE_KEY, PRETTY);
    const r = await call(ctx, "tools/call", { name: "read_content_file", arguments: { key: FILE_KEY, jsonPointer: "/questions/0/explanation" } });
    const out = r.result.structuredContent;
    expect(out.value).toBe("old");
    expect(out.bodySha1).toHaveLength(40);
    const raw = await call(ctx, "tools/call", { name: "read_content_file", arguments: { key: FILE_KEY } });
    expect(raw.result.structuredContent.bodySha1).toBe(out.bodySha1);
  });

  it("read_content_file refuses a pointer that does not resolve and non-JSON files", async () => {
    const ctx = makeCtx();
    await ctx.r2Put(FILE_KEY, PRETTY);
    await ctx.r2Put("content-files/library/note.md", "# hi");
    const miss = await call(ctx, "tools/call", { name: "read_content_file", arguments: { key: FILE_KEY, jsonPointer: "/questions/9" } });
    expect(JSON.stringify(miss.result.content[0].text)).toMatch(/out of range|does not resolve/);
    const notJson = await call(ctx, "tools/call", { name: "read_content_file", arguments: { key: "content-files/library/note.md", jsonPointer: "/x" } });
    expect(JSON.stringify(notJson.result.content[0].text)).toMatch(/not valid JSON/);
  });

  it("get_content_object caps the body and maxChars:0 restores it", async () => {
    const ctx = makeCtx();
    // The default ctx's owned draft object resolves at this key.
    const long = JSON.stringify({ questions: [{ id: "q1", question: "2+2?", options: ["3", "4"], correct: 1, explanation: "x".repeat(40_000) }] });
    await ctx.r2Put("content/quiz/obj1/draft.json", long);
    const capped = await call(ctx, "tools/call", { name: "get_content_object", arguments: { id: "11111111-1111-4111-8111-111111111111" } });
    const out = capped.result.structuredContent;
    expect(out.truncated).toBe(true);
    expect(out.body).toHaveLength(20_000);
    const full = await call(ctx, "tools/call", { name: "get_content_object", arguments: { id: "11111111-1111-4111-8111-111111111111", maxChars: 0 } });
    expect(full.result.structuredContent.truncated).toBeUndefined();
    expect(full.result.structuredContent.body).toBe(long);
  });

  it("patch set/remove ops edit JSON in place, preserving the file's serialization style and chaining the new sha", async () => {
    const ctx = makeCtx({ scope: "admin" } as any);
    await ctx.r2Put(FILE_KEY, PRETTY);
    const r = await call(ctx, "tools/call", {
      name: "patch_published_content",
      arguments: {
        key: FILE_KEY,
        ops: [
          { op: "set", pointer: "/questions/0/explanation", value: "new" },
          { op: "set", pointer: "/questions/0/difficulty", value: "medium" },
        ],
        expectedCurrentBody: await sha1Hex(PRETTY),
      },
    });
    const out = r.result.structuredContent;
    expect(out.ok).toBe(true);
    expect(out.applied).toHaveLength(2);
    const after = await call(ctx, "tools/call", { name: "read_content_file", arguments: { key: FILE_KEY } });
    const updated = JSON.parse(after.result.structuredContent.body);
    expect(updated.questions[0].explanation).toBe("new");
    expect(updated.questions[0].difficulty).toBe("medium");
    expect(after.result.structuredContent.body).toBe(JSON.stringify(updated, null, 2)); // pretty style survived
    expect(after.result.structuredContent.bodySha1).toBe(out.bodySha1); // returned sha = stored sha
  });

  it("patch with a '-' index appends a question; remove deletes an index", async () => {
    const ctx = makeCtx({ scope: "admin" } as any);
    await ctx.r2Put(FILE_KEY, PRETTY);
    await call(ctx, "tools/call", { name: "patch_published_content", arguments: { key: FILE_KEY, ops: [{ op: "set", pointer: "/questions/-", value: { id: "q2", question: "Q2?", options: ["a"], correct: 0 } }], expectedCurrentBody: await sha1Hex(PRETTY) } });
    const after = await call(ctx, "tools/call", { name: "read_content_file", arguments: { key: FILE_KEY } });
    let doc = JSON.parse(after.result.structuredContent.body);
    expect(doc.questions).toHaveLength(2);
    await call(ctx, "tools/call", { name: "patch_published_content", arguments: { key: FILE_KEY, ops: [{ op: "remove", pointer: "/questions/1" }], expectedCurrentBody: after.result.structuredContent.bodySha1 } });
    doc = JSON.parse((await call(ctx, "tools/call", { name: "read_content_file", arguments: { key: FILE_KEY } })).result.structuredContent.body);
    expect(doc.questions).toHaveLength(1);
  });

  it("patch replace ops are unique-checked, honor all:true, and refuse pointer/replace mixes", async () => {
    const ctx = makeCtx({ scope: "admin" } as any);
    const md = "Drill: deep veins. Drill: shallow veins.";
    await ctx.r2Put(FILE_KEY, md);
    const mixed = await call(ctx, "tools/call", {
      name: "patch_published_content",
      arguments: { key: FILE_KEY, ops: [{ op: "replace", find: "Drill", replace: "Core" }, { op: "set", pointer: "/x", value: 1 }] },
    });
    expect(JSON.stringify(mixed.result.content[0].text)).toMatch(/either JSON-pointer/);
    const ambiguous = await call(ctx, "tools/call", { name: "patch_published_content", arguments: { key: FILE_KEY, ops: [{ op: "replace", find: "Drill", replace: "Core" }], expectedCurrentBody: await sha1Hex(md) } });
    expect(JSON.stringify(ambiguous.result.content[0].text)).toMatch(/matches 2 times/);
    const all = await call(ctx, "tools/call", { name: "patch_published_content", arguments: { key: FILE_KEY, ops: [{ op: "replace", find: "Drill", replace: "Core", all: true }], expectedCurrentBody: await sha1Hex(md) } });
    expect(all.result.structuredContent.applied).toEqual(["replace ×2 “Drill”"]);
    expect((await ctx.r2Get(FILE_KEY) as string)).toBe("Core: deep veins. Core: shallow veins.");
  });

  it("patch honors the same optimistic sha guard the whole-body hotfix uses", async () => {
    const ctx = makeCtx({ scope: "admin" } as any);
    await ctx.r2Put(FILE_KEY, PRETTY);
    const stale = await call(ctx, "tools/call", { name: "patch_published_content", arguments: { key: FILE_KEY, ops: [{ op: "set", pointer: "/x", value: 1 }], expectedCurrentBody: "0".repeat(40) } });
    expect(JSON.stringify(stale.result.content[0].text)).toMatch(/changed since you last read it/);
  });

  it("patch requires the sha and refuses a serialization it cannot reproduce byte-exactly", async () => {
    const ctx = makeCtx({ scope: "admin" } as any);
    await ctx.r2Put(FILE_KEY, PRETTY);
    const noSha = await call(ctx, "tools/call", { name: "patch_published_content", arguments: { key: FILE_KEY, ops: [{ op: "set", pointer: "/x", value: 1 }] } });
    expect(JSON.stringify(noSha.result.content[0].text)).toMatch(/is required/);
    // A file whose bytes carry a \uXXXX escape cannot be re-serialized exactly,
    // so pointer ops refuse instead of reflowing it; the file stays untouched.
    const escaped = '{"questions":[{"a":"\\u0645"}]}';
    const escapedKey = "content-files/qbank/cardio/escaped.json";
    await ctx.r2Put(escapedKey, escaped);
    const reflow = await call(ctx, "tools/call", { name: "patch_published_content", arguments: { key: escapedKey, ops: [{ op: "set", pointer: "/x", value: 1 }], expectedCurrentBody: await sha1Hex(escaped) } });
    expect(JSON.stringify(reflow.result.content[0].text)).toMatch(/serialization is not compact/);
    expect(await ctx.r2Get(escapedKey)).toBe(escaped);
  });

  it("patch and hotfix check Published files only via key validation", async () => {
    const ctx = makeCtx({ scope: "admin" } as any);
    const bad = await call(ctx, "tools/call", { name: "patch_published_content", arguments: { key: "content-staging/no/pe", ops: [{ op: "set", pointer: "/x", value: 1 }] } });
    expect(JSON.stringify(bad.result.content[0].text)).toMatch(/Key must start with/);
  });
});

describe("MCP support tickets", () => {
  const TID = "tkt-123";

  function ticketDb(ticket: any, messages: any[] = []) {
    const respond = (sql: string, args: unknown[]) => ({
      first: async () => {
        if (/FROM support_tickets/.test(sql)) return ticket;
        return null;
      },
      all: async () => {
        // Efficiency 120: the ticket page and its per-status counts
        // ride one statement; count rows carry the __count markers.
        if (/__count_status/.test(sql)) return { results: [
          ...(ticket.__listRows ?? []).map((r: any) => ({ ...r, __present: 1, __count_status: null, __count_n: null })),
          ...(ticket.__countRows ?? []).map((r: any) => ({ __present: null, __count_status: r.status, __count_n: r.n })),
        ] };
        if (/GROUP BY status/.test(sql)) return { results: ticket.__countRows ?? [] };
        if (/FROM support_tickets/.test(sql)) return { results: ticket.__listRows ?? [] };
        if (/FROM support_messages/.test(sql)) return { results: messages };
        return { results: [] };
      },
      run: async () => {
        if (/UPDATE support_tickets SET/.test(sql)) {
          const expected = args[args.length - 1];
          return { meta: { changes: expected === ticket.__expectedVersion ? 1 : 0 } };
        }
        return { meta: { changes: 1 } };
      },
    });
    return {
      prepare: (sql: string) => Object.assign(respond(sql, []), { bind: (...args: unknown[]) => respond(sql, args) }),
      batch: async (stmts: unknown[]) => ({ ok: true, length: stmts.length }),
    } as unknown as McpCtx["env"]["DB"];
  }

  it("list_tickets returns triage rows with counts and a version for the guard", async () => {
    const ticket: any = {
      __countRows: [{ status: "open", n: 2 }, { status: "resolved", n: 1 }],
      __listRows: [{ id: TID, status: "open", version: 4, category: "bug", source: "qbank", user_id: null, username: null, subject: "S", message: "M", created_at: 1, updated_at: 2 }],
    };
    const ctx = makeCtx({ env: { ...makeCtx().env, DB: ticketDb(ticket) } as any, scope: "admin" } as any);
    const r = await call(ctx, "tools/call", { name: "list_tickets", arguments: { status: "open" } });
    const out = r.result.structuredContent;
    expect(out.counts).toEqual({ open: 2, resolved: 1 });
    expect(out.items[0].reportedBy).toBe("guest");
    expect(out.items[0].version).toBe(4);
    expect(out.items[0].messagePreview).toBe("M");
  });

  it("get_ticket returns the report, parsed context and thread messages", async () => {
    const ticket: any = { id: TID, thread_id: null, status: "open", version: 1, category: "bug", source: "qbank", user_id: "u1", username: "amy", subject: "S", message: "M", context: JSON.stringify({ topic: "cardio" }), reply: null, created_at: 1, updated_at: 2, resolved_at: null };
    const env = { ...makeCtx().env, DB: ticketDb(ticket, [{ author_type: "user", message: "from student", created_at: 5 }]) };
    const ctx = makeCtx({ env } as any);
    (ctx as any).scope = "admin";
    const r = await call(ctx, "tools/call", { name: "get_ticket", arguments: { id: TID } });
    const out = r.result.structuredContent;
    expect(out.context).toEqual({ topic: "cardio" });
    expect(out.messages[0].authorType).toBe("user");
    expect(out.threadId).toBe(TID); // falls back to the ticket id
  });

  it("update_ticket bumps the version, answers the thread and reports the reply", async () => {
    const ticket: any = { id: TID, thread_id: null, status: "open", version: 3, user_id: "u1", __expectedVersion: 3 };
    let mirrored = 0;
    const db = ticketDb(ticket) as any;
    const realBatch = db.batch;
    db.batch = async (stmts: unknown[]) => { mirrored = stmts.length; return realBatch(stmts); };
    const ctx = makeCtx({ env: { ...makeCtx().env, DB: db } } as any);
    (ctx as any).scope = "admin";
    const r = await call(ctx, "tools/call", {
      name: "update_ticket",
      arguments: { id: TID, expectedVersion: 3, status: "resolved", reply: "Fixed in the latest version of the pack." },
    });
    const out = r.result.structuredContent;
    expect(out.ok).toBe(true);
    expect(out.status).toBe("resolved");
    expect(out.version).toBe(4);
    expect(out.replied).toBe(true);
    expect(mirrored).toBe(2); // thread status update + admin message insert
  });

  it("update_ticket refuses a stale version instead of clobbering another admin", async () => {
    const ticket: any = { id: TID, thread_id: null, status: "open", version: 7, user_id: null, __expectedVersion: 3 };
    const ctx = makeCtx({ env: { ...makeCtx().env, DB: ticketDb(ticket) } } as any);
    (ctx as any).scope = "admin";
    const r = await call(ctx, "tools/call", { name: "update_ticket", arguments: { id: TID, expectedVersion: 3, status: "resolved" } });
    expect(JSON.stringify(r.result.content[0].text)).toMatch(/changed since you read it/);
  });

  it("update_ticket refuses a whitespace-only reply without touching the ticket", async () => {
    const ticket: any = { id: TID, thread_id: null, status: "open", version: 3, user_id: null, __expectedVersion: 3 };
    const ctx = makeCtx({ env: { ...makeCtx().env, DB: ticketDb(ticket) } } as any);
    (ctx as any).scope = "admin";
    const r = await call(ctx, "tools/call", { name: "update_ticket", arguments: { id: TID, expectedVersion: 3, reply: "   " } });
    expect(JSON.stringify(r.result.content[0].text)).toMatch(/must not be empty/);
  });

  it("update_ticket dedupes a retried reply by content and reports a failed thread mirror", async () => {
    const ticket: any = { id: TID, thread_id: "thr-1", status: "open", version: 3, user_id: "u1", __expectedVersion: 3 };
    const db = ticketDb(ticket) as any;
    const reply = "Fixed in the latest pack update.";
    let failedOnce = false;
    const realBatch = db.batch;
    db.batch = async (stmts: unknown[]) => {
      if (failedOnce) return realBatch(stmts);
      failedOnce = true;
      throw new Error("D1 batch unavailable");
    };
    const insertIds: string[] = [];
    const realPrepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      const stmt = realPrepare(sql);
      const realBind = stmt.bind.bind(stmt);
      stmt.bind = (...a: unknown[]) => {
        if (/INSERT OR IGNORE INTO support_messages/.test(sql)) insertIds.push(String(a[0]));
        return realBind(...a);
      };
      return stmt;
    };
    const ctx = makeCtx({ env: { ...makeCtx().env, DB: db } as any, scope: "admin" } as any);
    const first = await call(ctx, "tools/call", { name: "update_ticket", arguments: { id: TID, expectedVersion: 3, status: "in_progress", reply } });
    expect(first.result.structuredContent.ok).toBe(true);
    expect(first.result.structuredContent.threadSynced).toBe(false); // mirror failed → told honestly
    expect(JSON.stringify(first.result.content[0].text)).toMatch(/mirror failed/);
    // Retry lands after the stub's batch is healthy again.
    const second = await call(ctx, "tools/call", { name: "update_ticket", arguments: { id: TID, expectedVersion: 3, status: "in_progress", reply } });
    expect(second.result.structuredContent.threadSynced).toBe(true);
    // The retried reply derives the same message id → the INSERT OR IGNORE
    // dedupes it; the id carries no timestamp that a retry could shift.
    expect(insertIds).toHaveLength(2);
    expect(insertIds[0]).toBe(insertIds[1]);
    expect(insertIds[0]).not.toMatch(/:\d+$/);
  });
});
