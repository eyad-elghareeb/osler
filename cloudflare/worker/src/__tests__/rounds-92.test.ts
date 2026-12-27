import { describe, it, expect } from "vitest";
import { handleRpc } from "../mcp/rpc";
import { type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";

// Round 92: round 91 validated a batch's envelopes whole before
// dispatch, but the refusals dispatch itself raises deterministically
// — an unknown or out-of-scope tool, a non-string name, non-object
// arguments, an unknown prompt or method — were still discovered
// entry by entry, AFTER earlier entries had executed. A batch ending
// in a typo'd tool name therefore ran its earlier mutations, the
// caller saw the error, fixed the typo, retried the batch whole, and
// ran them twice. Every refusal that can be known without running
// anything is now part of the batch preflight, through the same
// helpers dispatch throws from, so the two cannot drift. What only
// execution can know (a tool's own ToolError) still answers per
// entry, and a single request is untouched.
//
// No new UI strings, so no Arabic translation is owed. Wiring the
// webhook dispatcher to its events remains pending.

const OBJ = { id: "11111111-1111-4111-8111-111111111111", r2_key_base: "content/quiz/obj1", content_type: "quiz", title: "Cardio", language: "en", status: "draft", created_by: "user-1", updated_at: 1730000000000 };
const PACK = JSON.stringify({ title: "Cardio", questions: [{ id: "q0", question: "Q?", options: ["A", "B"], correct: 0 }] });

function makeCtx(scope = "content_admin") {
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
    userId: "user-1", username: "t", tokenId: "tok", scope,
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

const call = (id: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "get_content_object", arguments: { id: OBJ.id } },
});

describe("rounds-92: MCP batch dispatch preflight", () => {
  it("an unknown tool later in the batch means the earlier tool never ran", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [
      call(1),
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_content_objec", arguments: { id: OBJ.id } } },
    ]);
    expect(reads()).toBe(0);
    expect(r).toHaveLength(2);
    expect(r[0].error.message).toContain("not executed");
    expect(r[1].error.code).toBe(-32601);
    expect(r[1].error.message).toContain("Unknown tool");
  });

  it("non-object arguments later in the batch refuse the whole batch", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [
      call(1),
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_content_object", arguments: [OBJ.id] } },
    ]);
    expect(reads()).toBe(0);
    expect(r[0].error.message).toContain("not executed");
    expect(r[1].error.code).toBe(-32602);
    expect(r[1].error.message).toContain("params.arguments must be an object");
  });

  it("a non-string tool name later in the batch refuses the whole batch", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [
      call(1),
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: 42, arguments: {} } },
    ]);
    expect(reads()).toBe(0);
    expect(r[1].error.message).toContain("params.name");
  });

  it("an unknown method later in the batch refuses the whole batch", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [
      call(1),
      { jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: "osler://x" } },
    ]);
    expect(reads()).toBe(0);
    expect(r[0].error.message).toContain("not executed");
    expect(r[1].error.code).toBe(-32601);
    expect(r[1].error.message).toContain("Method not supported");
  });

  it("an unknown prompt later in the batch refuses the whole batch", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [
      call(1),
      { jsonrpc: "2.0", id: 2, method: "prompts/get", params: { name: "nope", arguments: {} } },
    ]);
    expect(reads()).toBe(0);
    expect(r[1].error.message).toContain("Unknown prompt");
  });

  it("a non-string prompt argument later in the batch refuses the whole batch", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [
      call(1),
      { jsonrpc: "2.0", id: 2, method: "prompts/get", params: { name: "qbank_from_pdf", arguments: { sourceDescription: { path: "x" } } } },
    ]);
    expect(reads()).toBe(0);
    expect(r[1].error.code).toBe(-32602);
    expect(r[1].error.message).toContain("must be a string");
  });

  it("an out-of-scope tool refuses the batch before a neighbour runs", async () => {
    const { ctx, reads } = makeCtx("student");
    const r: any = await handleRpc(ctx, [
      { jsonrpc: "2.0", id: 1, method: "ping" },
      call(2),
    ]);
    expect(reads()).toBe(0);
    expect(r[0].error.message).toContain("not executed");
    expect(r[1].error.message).toContain("different token scope");
  });

  it("a valid batch still runs every entry", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [
      call(1),
      { jsonrpc: "2.0", id: 2, method: "prompts/get", params: { name: "qbank_from_pdf", arguments: { sourceDescription: "notes" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
    ]);
    expect(reads()).toBe(1);
    expect(r).toHaveLength(3);
    for (const entry of r) expect(entry.result).toBeDefined();
  });

  it("a single unknown-tool request answers exactly as before", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope", arguments: {} } });
    expect(reads()).toBe(0);
    expect(Array.isArray(r)).toBe(false);
    expect(r.error.code).toBe(-32601);
    expect(r.error.message).toContain("Unknown tool: nope");
  });

  it("a tool's own failure still answers per entry, neighbours included", async () => {
    // Only execution can know this one, so it is not a preflight
    // refusal: the neighbour runs and the failing entry reports
    // isError, exactly as a single call would.
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [
      call(1),
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_content_object", arguments: { id: "not-a-uuid" } } },
    ]);
    expect(reads()).toBe(1);
    expect(r[0].result).toBeDefined();
    expect(r[1].result.isError).toBe(true);
  });
});
