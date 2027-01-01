import { describe, it, expect } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";

// Round 93: an MCP read/update selector that is present but unusable must
// refuse, not widen. A non-string or blank jsonPointer used to fall back
// to the whole body (the exact flood the pointer exists to avoid), a
// negative maxChars read as "full body" on the get tools while the diff
// tool clamped the same spelling to one char, an unknown manifest
// category answered exists:false / ok:true as if the typo were a real
// empty category, and a non-array touchedPaths silently widened a
// scoped manifest update into a full-category rebuild.

const OBJ = {
  id: "11111111-1111-4111-8111-111111111111",
  r2_key_base: "content/quiz/obj1",
  content_type: "quiz",
  title: "Cardio",
  language: "en",
  status: "draft",
  created_by: "user-1",
  updated_at: 1730000000000,
};

const PACK = JSON.stringify({ title: "Cardio", meta: { v: 3 } }, null, 2);

function makeCtx(opts: { scope?: "admin" | "content_admin"; wired?: boolean } = {}) {
  const stored = new Map<string, string>([
    [`${OBJ.r2_key_base}/draft.json`, PACK],
    ["content-files/qbank/cardio/questions.json", PACK],
    ["content-manifests/qbank/manifest.json", JSON.stringify({ items: [] })],
  ]);
  const manifestCalls: Array<{ category: string; paths?: string[] }> = [];
  const db = {
    prepare: () => ({
      bind: () => ({
        first: async () => OBJ,
        all: async () => ({ results: [] }),
        run: async () => ({ meta: { changes: 1 } }),
      }),
    }),
  } as unknown as McpCtx["env"]["DB"];
  const ctx = {
    env: {
      DB: db,
      CONTENT: {
        put: async (key: string, value: any) => void stored.set(key, String(value)),
        get: async (key: string) =>
          stored.has(key) ? { text: async () => stored.get(key)!, httpMetadata: {} } : null,
        delete: async (key: string) => void stored.delete(key),
        list: async () => ({ objects: [], truncated: false }),
      },
    } as unknown as McpCtx["env"],
    userId: "user-1",
    username: "tester",
    tokenId: "tok-1",
    scope: opts.scope ?? "admin",
    humanApprovalPregranted: true, // manifest gate pinned in security-20270101-mcp-r2
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async (key: string) => stored.get(key) ?? null,
    r2GetBinary: async () => null,
    r2Put: async (key: string, text: any) =>
      void stored.set(key, typeof text === "string" ? text : new TextDecoder().decode(text)),
    r2Delete: async (key: string) => void stored.delete(key),
    ledger: ledgerFrom({}),
    draftKey: (base: string) => `${base}/draft.json`,
    pendingKey: (base: string) => `${base}/pending.json`,
    publishedKey: (base: string) => `${base}/published.json`,
    validateContent: () => [],
    uuid: () => "uuid-test",
    ...(opts.wired === false
      ? {}
      : {
          updateManifestIncremental: async (category: string, paths?: string[]) => {
            manifestCalls.push({ category, paths });
            return { ok: true };
          },
        }),
  } as unknown as McpCtx;
  return { ctx, stored, manifestCalls };
}

async function call(ctx: McpCtx, name: string, args: any) {
  const r: any = await handleRpc(ctx, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return r.result;
}

async function callError(ctx: McpCtx, name: string, args: any) {
  const result = await call(ctx, name, args);
  expect(result.isError).toBe(true);
  return String(result.content?.[0]?.text ?? "");
}

describe("jsonPointer must refuse, not widen to the whole body", () => {
  it.each([
    ["a number", 123],
    ["null", null],
    ["an empty string", ""],
    ["whitespace only", "   "],
    ["a padded pointer", " /meta"],
  ])("get_content_object refuses %s", async (_label, jsonPointer) => {
    const { ctx } = makeCtx();
    const msg = await callError(ctx, "get_content_object", { id: OBJ.id, jsonPointer });
    expect(msg).toContain("jsonPointer");
  });

  it("bulk_get_content_objects refuses the whole call, not per item", async () => {
    const { ctx } = makeCtx();
    const msg = await callError(ctx, "bulk_get_content_objects", { ids: [OBJ.id], jsonPointer: 123 });
    expect(msg).toContain("jsonPointer");
  });

  it("read_content_file refuses instead of returning the raw file", async () => {
    const { ctx } = makeCtx();
    const msg = await callError(ctx, "read_content_file", {
      key: "content-files/qbank/cardio/questions.json",
      jsonPointer: "",
    });
    expect(msg).toContain("jsonPointer");
  });

  it("a real pointer still slices", async () => {
    const { ctx } = makeCtx();
    const r = await call(ctx, "get_content_object", { id: OBJ.id, jsonPointer: "/meta/v" });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.value).toBe(3);
  });
});

describe("maxChars must refuse, not widen or clamp", () => {
  it.each([
    ["negative (used to mean full body)", -1],
    ["a string spelling of full", "0"],
    ["a fraction", 1.5],
    ["null", null],
  ])("get_content_object refuses %s", async (_label, maxChars) => {
    const { ctx } = makeCtx();
    const msg = await callError(ctx, "get_content_object", { id: OBJ.id, maxChars });
    expect(msg).toContain("maxChars");
  });

  it("bulk_get_content_objects refuses before reading any body", async () => {
    const { ctx } = makeCtx();
    const msg = await callError(ctx, "bulk_get_content_objects", { ids: [OBJ.id], maxChars: -5 });
    expect(msg).toContain("maxChars");
  });

  it.each([
    ["negative (used to clamp to one char)", -1],
    ["above the stated ceiling (used to clamp)", 200_001],
    ["a string", "100"],
  ])("get_object_diff refuses %s", async (_label, maxChars) => {
    const { ctx } = makeCtx();
    const msg = await callError(ctx, "get_object_diff", { id: OBJ.id, maxChars });
    expect(msg).toContain("maxChars");
  });

  it("maxChars beside jsonPointer refuses instead of being ignored", async () => {
    const { ctx } = makeCtx();
    const msg = await callError(ctx, "get_content_object", {
      id: OBJ.id,
      jsonPointer: "/meta",
      maxChars: 10,
    });
    expect(msg).toContain("maxChars");
  });

  it("0 still means the full body and a positive cap still caps", async () => {
    const { ctx } = makeCtx();
    const full = await call(ctx, "get_content_object", { id: OBJ.id, maxChars: 0 });
    expect(full.structuredContent.body).toBe(PACK);
    const capped = await call(ctx, "get_content_object", { id: OBJ.id, maxChars: 5 });
    expect(capped.structuredContent.body).toBe(PACK.slice(0, 5));
    expect(capped.structuredContent.truncated).toBe(true);
  });
});

describe("manifest category must be a listed category", () => {
  it.each([
    ["a typo", "qbankk"],
    ["a case variant", "QBank"],
    ["a number", 123],
    ["a path", "../qbank"],
  ])("get_content_manifest refuses %s instead of exists:false", async (_label, category) => {
    const { ctx } = makeCtx();
    const msg = await callError(ctx, "get_content_manifest", { category });
    expect(msg).toContain("category");
  });

  it("a listed category still reads", async () => {
    const { ctx } = makeCtx();
    const r = await call(ctx, "get_content_manifest", { category: "qbank" });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.exists).toBe(true);
  });

  it.each([
    ["a typo", "qbankk"],
    ["a number", 123],
    ["blank", ""],
  ])("smart_update_manifest refuses %s and updates nothing", async (_label, category) => {
    const { ctx, manifestCalls } = makeCtx();
    const msg = await callError(ctx, "smart_update_manifest", { category });
    expect(msg).toContain("category");
    expect(manifestCalls).toEqual([]);
  });
});

describe("touchedPaths must refuse, not widen to a full rebuild", () => {
  it.each([
    ["a bare string", "cardiology"],
    ["an empty array", []],
    ["a non-string entry", [123]],
    ["a blank entry", ["  "]],
    ["null", null],
  ])("smart_update_manifest refuses %s", async (_label, touchedPaths) => {
    const { ctx, manifestCalls } = makeCtx();
    const msg = await callError(ctx, "smart_update_manifest", { category: "qbank", touchedPaths });
    expect(msg).toContain("touchedPaths");
    expect(manifestCalls).toEqual([]);
  });

  it("a scoped update still runs scoped, and omitted paths still mean full", async () => {
    const { ctx, manifestCalls } = makeCtx();
    const scoped = await call(ctx, "smart_update_manifest", {
      category: "qbank",
      touchedPaths: ["cardiology"],
    });
    expect(scoped.isError).toBeUndefined();
    const full = await call(ctx, "smart_update_manifest", { category: "all" });
    expect(full.isError).toBeUndefined();
    expect(manifestCalls[0]).toEqual({ category: "qbank", paths: ["cardiology"] });
    expect(manifestCalls.length).toBe(1 + 6);
    expect(manifestCalls.slice(1).every((c) => c.paths === undefined)).toBe(true);
  });

  it("an unwired updater refuses instead of answering ok", async () => {
    const { ctx } = makeCtx({ wired: false });
    const msg = await callError(ctx, "smart_update_manifest", { category: "qbank" });
    expect(msg).toContain("not wired");
  });
});
