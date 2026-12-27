import { describe, it, expect, vi } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { runAssistant } from "../ai-assistant";

// Round 97: rounds 95/96 taught the admin and student MCP suites to
// refuse a typo'd argument, but the authoring, exam and folder-icon
// suites still ignored one and answered ok doing something else —
// list_content_objects {statu:"draft"} listed everything, and a
// set_review_weight {weight:"", silentt:true} read weight 0 and
// removed the weight. Worse, the admin/student refusals were only
// discovered while their entry executed, so a batch ending in a typo
// ran its earlier mutations before refusing (the round-92 hole, one
// level down). Unknown arguments are now refused from the tool's own
// inputSchema in the dispatch preflight every suite shares, so a
// refused batch runs nothing. The last bare coercions in the
// authoring suite refuse too: String(args.filename/uploadId/
// pdfDataUri) read a one-element array as the real name/id/PDF, and
// Number(args.weight) read "", false, null and [50] as a weight.
// The admin assistant shares the catalogue, so its read/write gate
// refuses an unknown argument before a proposal is even signed.
//
// No new UI strings, so no Arabic translation is owed. Wiring the
// webhook dispatcher to its events remains pending.

const OBJ = { id: "11111111-1111-4111-8111-111111111111", r2_key_base: "content/quiz/obj1", content_type: "quiz", title: "Cardio", language: "en", status: "draft", created_by: "user-1", updated_at: 1730000000000 };
const PACK = JSON.stringify({ title: "Cardio", questions: [{ id: "q0", question: "Q?", options: ["A", "B"], correct: 0 }] });

function makeCtx(scope = "admin") {
  const stored = new Map<string, string>([[`${OBJ.r2_key_base}/draft.json`, PACK]]);
  let reads = 0;
  let prepares = 0;
  const puts: string[] = [];
  const deletes: string[] = [];
  const audits: string[] = [];
  const stmt = (sql: string) => ({
    first: async () => (sql.includes("SELECT updated_at") ? { updated_at: OBJ.updated_at } : OBJ),
    all: async () => ({ results: [] }),
    run: async () => ({ meta: { changes: 1 } }),
  });
  const db = {
    prepare: (sql: string) => {
      prepares += 1;
      const s: any = stmt(sql);
      s.bind = () => stmt(sql);
      return s;
    },
  } as any;
  const ctx = {
    env: {
      DB: db,
      CONTENT: {
        get: async (k: string) => (stored.has(k) ? { text: async () => stored.get(k)! } : null),
        put: async (k: string) => void puts.push(k),
        delete: async (k: string) => void deletes.push(k),
        list: async () => ({ objects: [], truncated: false }),
      },
    },
    userId: "user-1", username: "t", tokenId: "tok", scope,
    log: { info() {}, warn() {}, error() {} },
    audit: async (action: string) => void audits.push(action),
    r2Get: async (k: string) => { reads += 1; return stored.get(k) ?? null; },
    r2GetBinary: async () => null,
    r2Put: async (k: string, v: any) => { puts.push(k); stored.set(k, String(v)); },
    r2Delete: async (k: string) => void deletes.push(k),
    r2List: async () => ({ keys: [], truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    uuid: () => "u",
  } as unknown as McpCtx;
  return { ctx, reads: () => reads, prepares: () => prepares, puts, deletes, audits };
}

async function call(ctx: McpCtx, name: string, args: any = {}) {
  const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return r.result;
}
async function callError(ctx: McpCtx, name: string, args: any = {}) {
  const result = await call(ctx, name, args);
  expect(result.isError).toBe(true);
  return String(result.content?.[0]?.text ?? "");
}

describe("rounds-97: unknown MCP arguments refuse in preflight, not after neighbours run", () => {
  it("authoring, exam and folder-icon typos refuse before any read", async () => {
    const { ctx, prepares } = makeCtx();
    expect(await callError(ctx, "list_content_objects", { statu: "draft" })).toContain('unknown argument "statu"');
    expect(await callError(ctx, "get_content_object", { id: OBJ.id, maxChar: 10 })).toContain('unknown argument "maxChar"');
    expect(await callError(ctx, "list_exams", { statu: "open" })).toContain('unknown argument "statu"');
    expect(await callError(ctx, "list_folder_icons", { categor: "qbank" })).toContain('unknown argument "categor"');
    expect(await callError(ctx, "list_uploads", { limit: 5 })).toContain('unknown argument "limit"');
    expect(prepares()).toBe(0);
  });

  it("a typo later in a batch refuses the whole batch, whichever suite it is in", async () => {
    for (const typo of [
      { name: "list_content_objects", arguments: { statu: "draft" } },
      { name: "list_users", arguments: { cohort: "default" } },
      { name: "sync_state", arguments: { kind: "notes" } },
    ]) {
      const { ctx, reads } = makeCtx();
      const r: any = await handleRpc(ctx, [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_content_object", arguments: { id: OBJ.id } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: typo },
      ]);
      expect(reads()).toBe(0);
      expect(r[0].error.message).toContain("not executed");
      expect(r[1].error.message).toContain("unknown argument");
    }
  });

  it("tools/list advertises the closed schema the dispatcher enforces", async () => {
    const { ctx } = makeCtx();
    const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(r.result.tools.length).toBeGreaterThan(50);
    for (const tool of r.result.tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
  });

  it("stage_upload refuses a coerced filename and an ambiguous payload", async () => {
    const { ctx, puts, audits } = makeCtx();
    expect(await callError(ctx, "stage_upload", { filename: ["pack.json"], text: "{}" })).toContain("filename must be a non-empty string");
    expect(await callError(ctx, "stage_upload", { filename: 42, text: "{}" })).toContain("filename must be a non-empty string");
    expect(await callError(ctx, "stage_upload", { filename: "pack.json", text: "{}", dataUri: "data:application/json;base64,e30=" })).toContain("exactly one of dataUri or text");
    expect(await callError(ctx, "stage_upload", { filename: "pack.json", text: "{}", dataUri: 42 })).toContain("dataUri must be a non-empty string");
    expect(await callError(ctx, "stage_upload", { filename: "pack.json", dataUri: "data:application/json;base64,e30=", text: null })).toContain("text must be a string");
    expect(puts).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it("delete_upload refuses a coerced or padded id before minting a confirm token", async () => {
    const { ctx, deletes } = makeCtx();
    const id = "22222222-2222-4222-8222-222222222222";
    expect(await callError(ctx, "delete_upload", { uploadId: [id] })).toContain("uploadId must be a non-empty string");
    expect(await callError(ctx, "delete_upload", { uploadId: ` ${id} ` })).toContain("uploadId must be a non-empty string");
    expect(await callError(ctx, "delete_upload", { uploadId: 42 })).toContain("uploadId must be a non-empty string");
    expect(deletes).toHaveLength(0);
  });

  it("the PDF parsers refuse a coerced pdfDataUri by name", async () => {
    const { ctx } = makeCtx();
    for (const name of ["parse_pdf", "parse_qbank_pdf", "parse_written_pdf"]) {
      expect(await callError(ctx, name, { pdfDataUri: ["JVBERi0="] })).toContain("pdfDataUri must be a non-empty string");
      expect(await callError(ctx, name, { pdfDataUri: null })).toContain("pdfDataUri must be a non-empty string");
      expect(await callError(ctx, name, {})).toContain("pdfDataUri must be a non-empty string");
    }
  });

  it("set_review_weight refuses a weight that is not an integer 0-100", async () => {
    const { ctx, puts } = makeCtx();
    const base = { key: "content-files/qbank/cardio/pack.json", expectedCurrentBody: "abc" };
    for (const weight of ["", false, null, "50", [50], 50.5, -1, 101]) {
      expect(await callError(ctx, "set_review_weight", { ...base, weight })).toContain("weight must be an integer from 0 to 100");
    }
    expect(puts).toHaveLength(0);
  });

  it("the assistant refuses an unknown argument before signing or running", async () => {
    const ran: string[] = [];
    const signProposal = vi.fn(async () => "token");
    const write = await runAssistant({
      scope: "admin",
      messages: [{ role: "user", content: "publish it quietly" }],
      callModel: async () => ({ toolCalls: [{ id: "c1", name: "publish_content", args: { id: OBJ.id, silentt: true } }] }),
      runTool: async (name) => { ran.push(name); return { ok: true }; },
      signProposal,
    });
    expect(write.kind).toBe("refused");
    if (write.kind === "refused") expect(write.reason).toContain('unknown argument "silentt"');
    expect(signProposal).not.toHaveBeenCalled();
    expect(ran).toHaveLength(0);

    let turn = 0;
    const read = await runAssistant({
      scope: "admin",
      messages: [{ role: "user", content: "list drafts" }],
      callModel: async () => (turn++ === 0
        ? { toolCalls: [{ id: "c1", name: "list_content_objects", args: { statu: "draft" } }] }
        : { content: "refused" }),
      runTool: async (name) => { ran.push(name); return { ok: true }; },
      signProposal,
    });
    expect(read.kind).toBe("content");
    expect(ran).toHaveLength(0);
  });
});
