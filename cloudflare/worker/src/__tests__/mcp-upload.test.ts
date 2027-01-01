import { describe, it, expect } from "vitest";
import { handleRpc } from "../mcp/rpc";
import { findTool, type McpCtx } from "../mcp/tools";
import { handleMcpUploadRequest } from "../mcp/upload-route";
import { ledgerFrom } from "../backfill-scope";
import { approveIfParked, approvalIdFrom } from "./mcp-approval-helper";

// Direct file uploads: a pack body can arrive as a staged file instead of
// inline text. The staged bytes live under the uploader's own folder, so one
// operator can never reference another's upload.

const PACK_JSON = JSON.stringify({ questions: [{ id: "q1", question: "2+2?", options: ["3", "4"], correct: 1 }] });

/** A real PNG header — enough for the probe, which reads IHDR and stops. */
function pngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function pngDataUri(width: number, height: number): string {
  let binary = "";
  for (const b of pngBytes(width, height)) binary += String.fromCharCode(b);
  return `data:image/png;base64,${btoa(binary)}`;
}

function makeCtx(overrides: Partial<McpCtx> = {}): McpCtx {
  const stored = new Map<string, Uint8Array>();
  const encoder = new TextEncoder();
  const ownedObject = { id: "11111111-1111-4111-8111-111111111111", r2_key_base: "content/quiz/obj1", content_type: "quiz", title: "T", language: "en", status: "draft", created_by: "user-1" };
  const db = {
    prepare: (_sql: string) => ({
      bind: (..._args: unknown[]) => ({ first: async () => ownedObject, all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 1 } }) }),
      first: async () => ownedObject, all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 1 } }),
    }),
  } as unknown as McpCtx["env"]["DB"];
  const bucket = {
    put: async (key: string, value: any) => void stored.set(key, typeof value === "string" ? encoder.encode(value) : value),
    get: async (key: string) => (stored.has(key) ? { text: async () => new TextDecoder().decode(stored.get(key)!), arrayBuffer: async () => stored.get(key)!.buffer, httpMetadata: {} } : null),
    delete: async (key: string) => void stored.delete(key),
    list: async ({ prefix }: { prefix: string }) => ({
      objects: [...stored.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: stored.get(key)!.length, uploaded: 1700000000000 })),
      truncated: false,
    }),
  } as unknown as McpCtx["env"]["CONTENT"];
  let counter = 0;
  return {
    env: { DB: db, CONTENT: bucket },
    userId: "user-1",
    username: "tester",
    tokenId: "tok-1",
    scope: "content_admin",
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async (key) => (stored.has(key) ? new TextDecoder().decode(stored.get(key)!) : null),
    r2GetBinary: async (key) => stored.get(key) ?? null,
    r2Put: async (key, text) => void stored.set(key, typeof text === "string" ? encoder.encode(text) : text),
    r2Delete: async (key) => void stored.delete(key),
    r2List: async (prefix: string) => ({ keys: [...stored.keys()].filter((k) => k.startsWith(prefix)), truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (base) => `${base}/draft.json`,
    pendingKey: (base) => `${base}/pending.json`,
    publishedKey: (base) => `${base}/published.json`,
    validateContent: () => [],
    uuid: () => `obj-${++counter}`,
    ...overrides,
  } as McpCtx;
}

async function toolRaw(ctx: McpCtx, name: string, args?: any) {
  const response = (await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args ?? {} } })) as any;
  return response.result;
}

async function tool(ctx: McpCtx, name: string, args?: any) {
  const first = await toolRaw(ctx, name, args);
  const approvalId = await approveIfParked(ctx, first);
  if (!approvalId) return first;
  return toolRaw(ctx, name, { ...(args ?? {}), approvalId });
}

describe("staged uploads", () => {
  it("stage_upload hands back an upload id the body tools accept", async () => {
    const ctx = makeCtx();
    const staged = await tool(ctx, "stage_upload", { filename: "cardio.json", text: PACK_JSON });
    expect(staged.structuredContent).toMatchObject({ ok: true, filename: "cardio.json", contentType: "application/json" });
    const uploadId = staged.structuredContent.uploadId;
    expect(uploadId).toBeTypeOf("string");

    const created = await tool(ctx, "create_content_pack", { contentType: "quiz", title: "Cardio", bodyUploadId: uploadId });
    expect(created.structuredContent.ok).toBe(true);
    const id = created.structuredContent.id;
    const body = await ctx.r2Get(`content/quiz/${id}/draft.json`);
    expect(body).toBe(PACK_JSON);
  });

  it("create_content_draft and update_draft_body take a staged body", async () => {
    const ctx = makeCtx();
    const staged = await tool(ctx, "stage_upload", { filename: "pack.json", text: PACK_JSON });
    const uploadId = staged.structuredContent.uploadId;

    const draft = await tool(ctx, "create_content_draft", { contentType: "quiz", title: "From file", contentUploadId: uploadId });
    expect(draft.structuredContent.status).toBe("draft");
    expect(await ctx.r2Get(`content/quiz/${draft.structuredContent.id}/draft.json`)).toBe(PACK_JSON);

    const updated = await tool(ctx, "update_draft_body", { id: "11111111-1111-4111-8111-111111111111", bodyUploadId: uploadId });
    expect(updated.structuredContent.ok).toBe(true);
    expect(await ctx.r2Get("content/quiz/obj1/draft.json")).toBe(PACK_JSON);
  });

  it("validate_content reads a staged body", async () => {
    const ctx = makeCtx();
    const staged = await tool(ctx, "stage_upload", { filename: "pack.json", text: PACK_JSON });
    const out = await tool(ctx, "validate_content", { contentType: "quiz", bodyUploadId: staged.structuredContent.uploadId });
    expect(out.structuredContent).toMatchObject({ valid: true, errors: [] });
  });

  it("a staged file is owner-bound — another user cannot reference it", async () => {
    const ctx = makeCtx();
    const staged = await tool(ctx, "stage_upload", { filename: "pack.json", text: PACK_JSON });
    const other = makeCtx({ userId: "user-2" });
    const out = await tool(other, "create_content_pack", { contentType: "quiz", title: "Stolen", bodyUploadId: staged.structuredContent.uploadId });
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toContain("No staged upload");
  });

  it("refuses both an inline body and a staged body at once, and reports unknown ids", async () => {
    const ctx = makeCtx();
    const staged = await tool(ctx, "stage_upload", { filename: "pack.json", text: PACK_JSON });
    const both = await tool(ctx, "create_content_pack", { contentType: "quiz", title: "Both", body: PACK_JSON, bodyUploadId: staged.structuredContent.uploadId });
    expect(both.isError).toBe(true);
    expect(both.content[0].text).toContain("not both");

    const missing = await tool(ctx, "create_content_pack", { contentType: "quiz", title: "Missing", bodyUploadId: "11111111-1111-4111-8111-111111111111" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("No staged upload");
  });

  it("refuses an image whose header declares a bomb, before it is staged", async () => {
    const ctx = makeCtx();
    const res = await tool(ctx, "stage_upload", { filename: "bomb.png", dataUri: pngDataUri(100_000, 100_000) });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content[0].text)).toContain("100000×100000");
    // Refused at the door: nothing was staged, so no upload id can carry it on.
    expect((await tool(ctx, "list_uploads", {})).structuredContent.count).toBe(0);
  });

  it("says what it stored when a legal image is far above any display size", async () => {
    const ctx = makeCtx();
    const staged = await tool(ctx, "stage_upload", { filename: "photo.png", dataUri: pngDataUri(4032, 3024) });
    const body = staged.structuredContent;
    expect(body.image).toMatchObject({ width: 4032, height: 3024, megapixels: 12.2 });
    // The sentence names the dimension AND the limit it crossed, because an
    // agent reading it has to know what to do next.
    expect(body.advisory).toContain("Stored as-is at 4032×3024");
    expect(body.advisory).toContain("the long side is 4032 px against a 2560 px ceiling");
    expect(body.advisory).toContain("it is 12.2 MP against a 4 MP budget");
  });

  it("says nothing extra for an image within a sane display size", async () => {
    const ctx = makeCtx();
    const staged = await tool(ctx, "stage_upload", { filename: "fig.png", dataUri: pngDataUri(1200, 800) });
    expect(staged.structuredContent.image).toMatchObject({ width: 1200, height: 800 });
    expect(staged.structuredContent.advisory).toBeUndefined();
  });

  it("upload_asset carries the same advisory for a big inline image", async () => {
    const ctx = makeCtx();
    const out = await tool(ctx, "upload_asset", { id: "11111111-1111-4111-8111-111111111111", path: "images/photo.png", dataUri: pngDataUri(4032, 3024) });
    expect(out.structuredContent.advisory).toContain("4032×3024");
  });

  it("an asset can be a staged file too", async () => {
    const ctx = makeCtx();
    const staged = await tool(ctx, "stage_upload", { filename: "fig-1.png", dataUri: "data:image/png;base64,aGVsbG8=" });
    const out = await tool(ctx, "upload_asset", { id: "11111111-1111-4111-8111-111111111111", path: "images/fig-1.png", uploadId: staged.structuredContent.uploadId });
    expect(out.structuredContent.ok).toBe(true);
    expect(out.structuredContent.key).toBe("content/quiz/obj1/images/fig-1.png");
  });

  it("list_uploads and delete_upload manage the caller's staged files", async () => {
    const ctx = makeCtx();
    const staged = await tool(ctx, "stage_upload", { filename: "pack.json", text: PACK_JSON });
    const uploadId = staged.structuredContent.uploadId;

    const listed = await tool(ctx, "list_uploads", {});
    expect(listed.structuredContent.count).toBe(1);
    expect(listed.structuredContent.uploads[0]).toMatchObject({ uploadId, filename: "pack.json" });

    // Deleting a staged file is irreversible — it parks for human
    // approval like every other destructive MCP tool.
    const first = await toolRaw(ctx, "delete_upload", { uploadId });
    const text = String(first.content[0].text);
    expect(text).toMatch(/HUMAN APPROVAL REQUIRED/);
    const approvalId = approvalIdFrom(text);
    expect(approvalId).toBeTypeOf("string");
    // Still staged — the first call only warns.
    expect((await tool(ctx, "list_uploads", {})).structuredContent.count).toBe(1);

    await approveIfParked(ctx, first);
    const deleted = await toolRaw(ctx, "delete_upload", { uploadId, approvalId });
    expect(deleted.structuredContent.ok).toBe(true);
    const after = await tool(ctx, "list_uploads", {});
    expect(after.structuredContent.count).toBe(0);
  });

  it("create_content_draft refuses a body that is not text", async () => {
    const ctx = makeCtx();
    const res = await tool(ctx, "create_content_draft", { contentType: "quiz", title: "Obj", content: { questions: [] } });
    const text = JSON.stringify(res.content[0].text);
    expect(text).toMatch(/content must be a string/);
  });

  it("the upload tools are authoring-only — a student token never sees them", () => {
    expect(findTool("stage_upload")!.scopes).toBeUndefined();
    expect(findTool("list_uploads")!.scopes).toBeUndefined();
    expect(findTool("delete_upload")!.scopes).toBeUndefined();
  });
});

describe("the upload route", () => {
  const log = { info() {}, warn() {}, error() {} };

  function makeRouteEnv(scope: "student" | "content_admin" = "content_admin") {
    const stored = new Map<string, Uint8Array>();
    const encoder = new TextEncoder();
    const tokenRow = {
      token_id: "tok-1",
      scopes: scope,
      expires_at: null,
      revoked_at: null,
      id: "user-1",
      username: "tester",
      display_name: "Tester",
      // A content admin is a `student` column plus a scope row, which is the
      // only shape the schema can store; the token row carries the joined scopes.
      role: "student",
      _scopes: scope === "student" ? null : "content_admin",
      sync_shard: null,
    };
    const db = { prepare: () => ({ bind: () => ({ first: async () => tokenRow, run: async () => ({ meta: { changes: 1 } }) }), run: async () => ({ meta: { changes: 1 } }) }) } as unknown as McpCtx["env"]["DB"];
    const bucket = {
      put: async (key: string, value: any) => void stored.set(key, typeof value === "string" ? encoder.encode(value) : value),
      get: async (key: string) => (stored.has(key) ? { text: async () => new TextDecoder().decode(stored.get(key)!), arrayBuffer: async () => stored.get(key)!.buffer } : null),
      delete: async (key: string) => void stored.delete(key),
      list: async ({ prefix }: { prefix: string }) => ({
        objects: [...stored.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: stored.get(key)!.length, uploaded: 1700000000000 })),
        truncated: false,
      }),
    } as unknown as McpCtx["env"]["CONTENT"];
    return { env: { DB: db, CONTENT: bucket }, stored };
  }

  const deps = {
    json: (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
    rateLimit: () => true,
    auditLog: async () => {},
  };

  const auth = { authorization: "Bearer osler_mcp_test-token" };

  it("stages a multipart upload and lists it", async () => {
    const { env } = makeRouteEnv();
    const form = new FormData();
    form.append("file", new File([PACK_JSON], "cardio-pack.json", { type: "application/json" }));
    const res = await handleMcpUploadRequest(new Request("https://host/v1/mcp/upload", { method: "POST", headers: auth, body: form }), env, "https://host", log, "1.2.3.4", deps);
    expect(res.status).toBe(200);
    const staged = await res.json() as any;
    expect(staged).toMatchObject({ ok: true, filename: "cardio-pack.json", contentType: "application/json", size: PACK_JSON.length });
    expect(staged.uploadId).toBeTypeOf("string");

    const listed = await handleMcpUploadRequest(new Request("https://host/v1/mcp/upload", { headers: auth }), env, "https://host", log, "1.2.3.4", deps);
    expect((await listed.json() as any).count).toBe(1);

    // DELETE is delete_upload's twin: it parks for human approval
    // first (403 + approvalId, nothing removed), then spends it.
    const parked = await handleMcpUploadRequest(new Request(`https://host/v1/mcp/upload/${staged.uploadId}`, { method: "DELETE", headers: auth }), env, "https://host", log, "1.2.3.4", deps);
    expect(parked.status).toBe(403);
    const { approvalId } = await parked.json() as any;
    expect(approvalId).toBeTypeOf("string");
    const deleted = await handleMcpUploadRequest(new Request(`https://host/v1/mcp/upload/${staged.uploadId}?approvalId=${approvalId}`, { method: "DELETE", headers: auth }), env, "https://host", log, "1.2.3.4", deps);
    expect(deleted.status).toBe(200);
    const after = await handleMcpUploadRequest(new Request("https://host/v1/mcp/upload", { headers: auth }), env, "https://host", log, "1.2.3.4", deps);
    expect((await after.json() as any).count).toBe(0);
  });

  it("stages a raw body with the name in the query string", async () => {
    const { env } = makeRouteEnv();
    const res = await handleMcpUploadRequest(
      new Request("https://host/v1/mcp/upload?filename=pack.json", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: PACK_JSON }),
      env,
      "https://host",
      log,
      "1.2.3.4",
      deps,
    );
    const staged = await res.json() as any;
    expect(staged).toMatchObject({ ok: true, filename: "pack.json", size: PACK_JSON.length });
  });

  it("refuses a staged bomb image with a 400, not a server error", async () => {
    const { env } = makeRouteEnv();
    const body = pngBytes(100_000, 100_000);
    const res = await handleMcpUploadRequest(
      new Request("https://host/v1/mcp/upload?filename=bomb.png", { method: "POST", headers: { ...auth, "content-type": "image/png" }, body }),
      env,
      "https://host",
      log,
      "1.2.3.4",
      deps,
    );
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("100000×100000");
  });

  it("refuses a student token and an unauthenticated request", async () => {
    const { env } = makeRouteEnv("student");
    const student = await handleMcpUploadRequest(new Request("https://host/v1/mcp/upload?filename=pack.json", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: PACK_JSON }), env, "https://host", log, "1.2.3.4", deps);
    expect(student.status).toBe(403);

    const anon = await handleMcpUploadRequest(new Request("https://host/v1/mcp/upload", { method: "POST" }), env, "https://host", log, "1.2.3.4", deps);
    expect(anon.status).toBe(401);
  });
});
