import { describe, it, expect } from "vitest";
import { handleRpc } from "../mcp/rpc";
import { type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";

// Round 91: the MCP batch was the envelope's last ambiguous shape.
// Entries dispatched one by one as they were validated, so a batch
// whose later entry was refused (or unreadable) had already executed
// its earlier tools/call entries — the caller saw an error for the
// batch, retried it whole, and ran the earlier mutations twice. And
// two entries carrying the same id both executed and answered under
// that one id, so no client could tell which response belonged to
// which call. A batch is now validated whole before anything
// dispatches: a refused entry or a repeated id refuses the batch,
// nothing in it runs, and every addressed entry is told so. A valid
// batch — distinct ids, notifications mixed in — runs exactly as
// before, and a single request is untouched.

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

const call = (id: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "get_content_object", arguments: { id: OBJ.id } },
});

describe("rounds-91: MCP batch refusal", () => {
  it("a refused entry later in the batch means the earlier tool never ran", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [
      call(1),
      { jsonrpc: "2.0", method: "tools/call", params: { name: "get_content_object", arguments: { id: OBJ.id } } },
    ]);
    expect(reads()).toBe(0);
    expect(Array.isArray(r)).toBe(true);
    expect(r).toHaveLength(2);
    expect(r[0].id).toBe(1);
    expect(r[0].error.message).toContain("not executed");
    expect(r[1].error.message).toContain("id is required");
  });

  it("an unreadable entry refuses the whole batch before dispatch", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [call(1), "not a request", call(2)]);
    expect(reads()).toBe(0);
    expect(r).toHaveLength(3);
    expect(r[0].error.message).toContain("not executed");
    expect(r[1].id).toBeNull();
    expect(r[2].error.message).toContain("not executed");
  });

  it("two entries with the same numeric id both refuse and neither runs", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [call(7), call(7)]);
    expect(reads()).toBe(0);
    expect(r).toHaveLength(2);
    for (const entry of r) {
      expect(entry.id).toBe(7);
      expect(entry.error.message).toContain("duplicate");
    }
  });

  it("two entries with the same string id refuse the batch", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [call("a"), { jsonrpc: "2.0", id: "a", method: "ping" }]);
    expect(reads()).toBe(0);
    expect(r[0].error.message).toContain("duplicate");
    expect(r[1].error.message).toContain("duplicate");
  });

  it("a duplicate id refuses even the entries that do not share it", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [call(1), call(2), call(2)]);
    expect(reads()).toBe(0);
    expect(r[0].error.message).toContain("not executed");
    expect(r[1].error.message).toContain("duplicate");
    expect(r[2].error.message).toContain("duplicate");
  });

  it("a numeric id and its string spelling are distinct and both run", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [call(1), call("1")]);
    expect(reads()).toBe(2);
    expect(r[0].result).toBeDefined();
    expect(r[1].result).toBeDefined();
  });

  it("a valid batch with a notification mixed in runs as before", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      call(1),
      { jsonrpc: "2.0", id: 2, method: "ping" },
    ]);
    expect(reads()).toBe(1);
    expect(r).toHaveLength(2);
    expect(r[0].result).toBeDefined();
    expect(r[1].result).toEqual({});
  });

  it("a notification in a refused batch gets no response and nothing runs", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      call(1),
      call(1),
    ]);
    expect(reads()).toBe(0);
    expect(r).toHaveLength(2);
  });

  it("a single request is untouched by the batch rule", async () => {
    const { ctx, reads } = makeCtx();
    const r: any = await handleRpc(ctx, call(1));
    expect(reads()).toBe(1);
    expect(Array.isArray(r)).toBe(false);
    expect(r.result).toBeDefined();
  });
});
