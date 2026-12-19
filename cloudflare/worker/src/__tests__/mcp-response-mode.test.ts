import { describe, it, expect } from "vitest";
import { handleRpc } from "../mcp/rpc";
import { type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";

// The opt-in response shapes. Default must stay byte-identical to what every
// client gets today; the compact shapes are what a client asks for.

const OBJ = { id: "11111111-1111-4111-8111-111111111111", r2_key_base: "content/quiz/obj1", content_type: "quiz", title: "Cardio", language: "en", status: "draft", created_by: "user-1", updated_at: 1730000000000 };
const PACK = JSON.stringify({ title: "Cardio", questions: Array.from({ length: 40 }, (_, i) => ({ id: `q${i}`, question: `Question ${i} about rate control in atrial fibrillation`, options: ["A", "B", "C", "D"], correct: i % 4, explanation: `Explanation ${i}` })) }, null, 2);

function makeCtx(responseMode?: McpCtx["responseMode"]) {
  const stored = new Map<string, string>([[`${OBJ.r2_key_base}/draft.json`, PACK]]);
  const stmt = (sql: string) => ({
    first: async () => (sql.includes("SELECT updated_at") ? { updated_at: OBJ.updated_at } : OBJ),
    all: async () => ({ results: [] }),
    run: async () => ({ meta: { changes: 1 } }),
  });
  const db = { prepare: (sql: string) => { const s: any = stmt(sql); s.bind = () => stmt(sql); return s; } } as any;
  return {
    env: { DB: db, CONTENT: { get: async (k: string) => (stored.has(k) ? { text: async () => stored.get(k)! } : null), put: async () => {}, delete: async () => {}, list: async () => ({ objects: [], truncated: false }) } },
    userId: "user-1", username: "t", tokenId: "tok", scope: "content_admin",
    responseMode,
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async (k: string) => stored.get(k) ?? null,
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
}

const b = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");

async function call(ctx: McpCtx, args: any = {}, meta?: any) {
  const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_content_object", arguments: args, ...(meta ? { _meta: meta } : {}) } });
  return r.result;
}

describe("response mode", () => {
  it("defaults to today's shape: text plus structuredContent", async () => {
    const r = await call(makeCtx(), { id: OBJ.id, jsonPointer: "/questions/3" });
    expect(r.structuredContent.value.id).toBe("q3");
    expect(JSON.parse(r.content[0].text).value.id).toBe("q3");
  });

  it("header 'text' drops structuredContent and keeps the payload parseable", async () => {
    const r = await call(makeCtx("text"), { id: OBJ.id, jsonPointer: "/questions/3" });
    expect(r.structuredContent).toBeUndefined();
    expect(JSON.parse(r.content[0].text).value.id).toBe("q3");
  });

  it("header 'structured' keeps structuredContent and sends a small digest as text", async () => {
    const r = await call(makeCtx("structured"), { id: OBJ.id, jsonPointer: "/questions/3" });
    expect(r.structuredContent.value.id).toBe("q3");
    const digest = JSON.parse(r.content[0].text);
    expect(digest.compact).toBe(true);
    expect(digest.keys).toContain("value");
    expect(r.content[0].text.length).toBeLessThan(400);
  });

  it("a per-call _meta wins over the header, and an unknown value falls back", async () => {
    const overridden = await call(makeCtx("both"), { id: OBJ.id, jsonPointer: "/questions/3" }, { "osler/response": "text" });
    expect(overridden.structuredContent).toBeUndefined();
    expect(JSON.parse(overridden.content[0].text).value.id).toBe("q3");
    // An unrecognised hint is ignored, not refused: the header's mode stands.
    const ignored = await call(makeCtx("text"), { id: OBJ.id, jsonPointer: "/questions/3" }, { "osler/response": "nonsense" });
    expect(ignored.structuredContent).toBeUndefined();
    const structured = await call(makeCtx("both"), { id: OBJ.id, jsonPointer: "/questions/3" }, { "osler/response": "structured" });
    expect(structured.structuredContent.value.id).toBe("q3");
  });

  it("pins today's default shape byte for byte, not just structurally", async () => {
    const ctx = makeCtx();
    const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_content_object", arguments: { id: OBJ.id, jsonPointer: "/questions/3" } } });
    // The exact expression this returned before the switch existed. A refactor
    // that changes the default shape in any way fails here.
    const expected = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(r.result.structuredContent) }], structuredContent: r.result.structuredContent } });
    expect(JSON.stringify(r)).toBe(expected);
  });

  it("applies the switch to errors too, and never drops the message", async () => {
    for (const mode of [undefined, "text", "structured"] as const) {
      const r = await call(makeCtx(mode), { id: "not-an-id" });
      expect(r.isError).toBe(true);
      expect(String(r.content[0].text)).toContain("Valid object id required");
    }
    // text mode: no duplicated payload on an error either.
    const textMode = await call(makeCtx("text"), { id: "not-an-id" });
    expect(textMode.structuredContent).toBeUndefined();
    const both = await call(makeCtx(), { id: "not-an-id" });
    expect(both.structuredContent).toBeDefined();
  });

  it("measures the saving on a realistic body", async () => {
    const modes: Array<McpCtx["responseMode"]> = ["both", "text", "structured"];
    const sizes: Record<string, number> = {};
    for (const mode of modes) {
      const r = await call(makeCtx(mode), { id: OBJ.id, maxChars: 0 });
      sizes[mode!] = b({ jsonrpc: "2.0", id: 1, result: r });
    }
    console.log(`SIZES both=${sizes.both} text=${sizes.text} structured=${sizes.structured} saving=${((1 - sizes.text / sizes.both) * 100).toFixed(1)}%`);
    expect(sizes.text).toBeLessThan(sizes.both * 0.6);
    expect(sizes.structured).toBeLessThan(sizes.both * 0.6);
  });
});
