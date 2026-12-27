import { describe, it, expect } from "vitest";
import { handleRpc } from "../mcp/rpc";
import { type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";

// Round 90: the MCP JSON-RPC envelope itself was the last door that
// executed on a present-but-unreadable shape. A tools/call with no id
// (or id: null) ran the tool and suppressed the response — a mutation
// the caller never saw succeed, inviting a duplicate retry. A
// non-object `arguments` (array, string, null) was handed to the tool
// or replaced with {}, so the tool ran on defaults the caller never
// chose. Case-variant envelope keys (Params, Arguments) were ignored
// the same way. Absent stays absent: notifications, omitted arguments
// and string/number ids keep working exactly as before.

const OBJ = { id: "11111111-1111-4111-8111-111111111111", r2_key_base: "content/quiz/obj1", content_type: "quiz", title: "Cardio", language: "en", status: "draft", created_by: "user-1", updated_at: 1730000000000 };
const PACK = JSON.stringify({ title: "Cardio", questions: [{ id: "q0", question: "Q?", options: ["A", "B"], correct: 0 }] });

function makeCtx() {
  const stored = new Map<string, string>([[`${OBJ.r2_key_base}/draft.json`, PACK]]);
  let reads = 0;
  const stmt = (sql: string) => ({
    first: async () => (sql.includes("SELECT updated_at") ? { updated_at: OBJ.updated_at } : OBJ),
    all: async () => ({ results: [] }),
    run: async () => ({ meta: { changes: 1 } }),
  });
  const db = { prepare: (sql: string) => { const s: any = stmt(sql); s.bind = () => stmt(sql); return s; } } as any;
  const ctx = {
    env: { DB: db, CONTENT: { get: async (k: string) => (stored.has(k) ? { text: async () => stored.get(k)! } : null), put: async () => {}, delete: async () => {}, list: async () => ({ objects: [], truncated: false }) } },
    userId: "user-1", username: "t", tokenId: "tok", scope: "content_admin",
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async (k: string) => { reads += 1; return stored.get(k) ?? null; },
    r2GetBinary: async () => null,
    r2Put: async (k: string, v: any) => void stored.set(k, String(v)),
    r2Delete: async (k: string) => void stored.delete(k),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    uuid: () => "u",
  } as unknown as McpCtx;
  return { ctx, reads: () => reads };
}

const callParams = { name: "get_content_object", arguments: { id: OBJ.id } };

describe("rounds-90: MCP envelope refusal", () => {
  it("a tools/call without an id does not run the tool", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, { jsonrpc: "2.0", method: "tools/call", params: callParams });
    expect(reads()).toBe(0);
    expect(r.error.message).toContain("id");
  });

  it("a tools/call with id: null does not run the tool", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: null, method: "tools/call", params: callParams });
    expect(reads()).toBe(0);
    expect(r.id).toBeNull();
    expect(r.error.message).toContain("id");
  });

  it("boolean/object/array ids refuse and do not run the tool", async () => {
    for (const id of [true, {}, [1]]) {
      const { ctx, reads } = makeCtx();
      const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id, method: "tools/call", params: callParams });
      expect(reads()).toBe(0);
      expect(r.error.message).toContain("id");
    }
  });

  it("string, zero and numeric ids still run and echo", async () => {
    for (const id of ["abc", 0, 7]) {
      const { ctx, reads } = makeCtx();
      const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id, method: "tools/call", params: callParams });
      expect(r.id).toBe(id);
      expect(r.result.structuredContent.id).toBe(OBJ.id);
      expect(reads()).toBeGreaterThan(0);
    }
  });

  it("notifications without an id stay silent; ping without an id refuses", async () => {
    const { ctx } = makeCtx();
    expect(await handleRpc(ctx, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    const r: any = await handleRpc(ctx, { jsonrpc: "2.0", method: "ping" });
    expect(r.error.message).toContain("id");
  });

  it("non-object params refuse before the tool runs", async () => {
    for (const params of [[callParams], "get_content_object", 42, null, true]) {
      const { ctx, reads } = makeCtx();
      const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params });
      expect(reads()).toBe(0);
      expect(r.error.message).toContain("params");
    }
  });

  it("non-object arguments refuse instead of running on defaults", async () => {
    for (const args of [[OBJ.id], OBJ.id, 42, null, true]) {
      const { ctx, reads } = makeCtx();
      const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_content_object", arguments: args } });
      expect(reads()).toBe(0);
      expect(r.error.message).toContain("arguments");
    }
  });

  it("omitted arguments still reach the tool as {}", async () => {
    const { ctx } = makeCtx();
    const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_content_object" } });
    // The tool itself refuses the missing id; the envelope let it through.
    expect(r.result.isError).toBe(true);
    expect(String(r.result.content[0].text)).toContain("Valid object id required");
  });

  it("a non-string tool name refuses naming params.name", async () => {
    for (const name of [42, null, ["get_content_object"], { tool: "get_content_object" }]) {
      const { ctx, reads } = makeCtx();
      const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { id: OBJ.id } } });
      expect(reads()).toBe(0);
      expect(r.error.message).toContain("params.name");
    }
  });

  it("case-variant envelope keys refuse instead of being ignored", async () => {
    const { ctx, reads } = makeCtx();
    const byParams: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", Params: callParams });
    expect(byParams.error.message).toContain('"params"');
    const byArguments: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_content_object", Arguments: { id: OBJ.id } } });
    expect(byArguments.error.message).toContain('"arguments"');
    const byMethod: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, Method: "tools/call", params: callParams });
    expect(byMethod.error.message).toContain('"method"');
    expect(reads()).toBe(0);
  });

  it("prompts/get refuses non-string argument values instead of coercing them", async () => {
    const { ctx } = makeCtx();
    for (const value of [{ path: "/docs/x.pdf" }, ["/docs/x.pdf"], 42, true, null]) {
      const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "prompts/get", params: { name: "qbank_from_pdf", arguments: { sourceDescription: value } } });
      expect(r.error.message).toContain("sourceDescription");
    }
    const ok: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "prompts/get", params: { name: "qbank_from_pdf", arguments: { sourceDescription: "/docs/x.pdf" } } });
    expect(ok.result.messages[0].content.text).toContain("/docs/x.pdf");
  });

  it("a bad entry in a batch refuses the batch and its neighbours do not run", async () => {
    // Round 91 tightened this: neighbours used to answer, which meant
    // a tools/call neighbour had already executed before the refusal
    // was seen. The batch is validated whole first now.
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "tools/call", params: callParams },
      { jsonrpc: "2.0", id: 2, method: "ping" },
    ]);
    expect(reads()).toBe(0);
    expect(r).toHaveLength(3);
    expect(r[0].error.message).toContain("not executed");
    expect(r[1].error.message).toContain("id");
    expect(r[2].error.message).toContain("not executed");
  });
});
