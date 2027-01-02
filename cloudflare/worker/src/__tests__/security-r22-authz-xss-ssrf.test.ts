import { describe, it, expect, vi, afterEach } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { validateContent } from "../content-validation";
import aiWorker from "../../../ai-worker/src/index.ts";
import { safeAuthoredUrl } from "../../../../src/lib/osler/safe-url";

// Security round 22 — the doors round 20's sweep walked past.
//
// 1. authz/cohort: r20 confined the raw-keyspace MCP readers
//    (read_content_file, list_content_files, get_content_manifest,
//    get_article_details, curriculum_read) to the token's cohort, but
//    download_folder — the bulk twin that returns whole trees as data
//    URIs — never asked. A content_admin of batch A naming
//    /c/batch-b/v1/mcp downloaded batch B's published files, paid packs
//    included, 200 files at a time.
//
// 2. XSS: exhibit `src` was never scheme-checked at the one writer every
//    consumer trusts. A document exhibit's src becomes an <a href> and an
//    iframe exhibit's src becomes a frame src in the student's session,
//    so a stored javascript:/data:text/html src is a click (or a render)
//    away from script. Curriculum external links got this rule in r20;
//    exhibits are the same authored-URL shape.
//
// 3. SSRF: the AI worker's /decisions seam re-validated upstreamBase as
//    "https" only, while the main worker (r20) requires a public https
//    host without userinfo before a payer's key rides to it. The seam
//    that actually sends the key must enforce the same rule — a config
//    stored before the write-side check, or a caller that skips it,
//    otherwise aims student/instance keys at a private address.

function makeCtx(opts: {
  scope?: McpCtx["scope"];
  requestCohort?: string;
  actorBatches?: string[] | null;
  files?: Record<string, string>;
} = {}) {
  const stored = new Map<string, string>(Object.entries(opts.files ?? {}));
  const bucket = {
    put: async (key: string, value: any) => void stored.set(key, typeof value === "string" ? value : new TextDecoder().decode(value)),
    get: async (key: string) =>
      stored.has(key)
        ? { body: stored.get(key)!, text: async () => stored.get(key)!, arrayBuffer: async () => new TextEncoder().encode(stored.get(key)!).buffer, httpMetadata: {} }
        : null,
    delete: async (key: string) => void stored.delete(key),
    list: async ({ prefix }: { prefix: string }) => ({
      objects: [...stored.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: stored.get(key)!.length, uploaded: 1_700_000_000_000 })),
      truncated: false,
    }),
  };
  const ctx = {
    env: { DB: { prepare: () => ({ bind: () => ({ first: async () => null, all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 1 } }) }) }) }, CONTENT: bucket, COHORT: opts.requestCohort ?? "cohort-a" },
    userId: "user-1",
    username: "tester",
    tokenId: "tok-1",
    scope: opts.scope ?? "content_admin",
    role: opts.scope ?? "content_admin",
    cohortId: "cohort-a",
    actorBatches: opts.actorBatches === undefined ? ["cohort-a"] : opts.actorBatches,
    publishBatches: [],
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async (key: string) => stored.get(key) ?? null,
    r2GetBinary: async (key: string) => (stored.has(key) ? new TextEncoder().encode(stored.get(key)!) : null),
    r2Put: async (key: string, text: any) => void stored.set(key, typeof text === "string" ? text : new TextDecoder().decode(text)),
    r2Delete: async (key: string) => void stored.delete(key),
    r2List: async (prefix: string) => ({ keys: [...stored.keys()].filter((k) => k.startsWith(prefix)), truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (base: string) => `${base}/draft.json`,
    pendingKey: (base: string) => `${base}/pending.json`,
    publishedKey: (base: string) => `${base}/published.json`,
    validateContent: () => [],
    uuid: () => "22222222-2222-4222-8222-222222222222",
  } as unknown as McpCtx;
  return { ctx, stored };
}

async function tool(ctx: McpCtx, name: string, args: any = {}) {
  const response = (await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as any;
  return response.result;
}

const OTHER_BATCH_FILES = {
  "content-files/qbank/paid-pack/questions.json": JSON.stringify({ secret: "batch-b-paid" }),
  "content-manifests/qbank/manifest.json": JSON.stringify({ nodes: ["batch-b"] }),
};

describe("download_folder stays in the token's cohort", () => {
  it.each([
    "content-files/qbank/paid-pack",
    "content-manifests/qbank",
  ])("refuses a cohort-bound token naming another batch (%s)", async (prefix) => {
    const { ctx } = makeCtx({ requestCohort: "cohort-b", files: OTHER_BATCH_FILES });
    const result = await tool(ctx, "download_folder", { prefix });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("batch-b");
  });

  it("still downloads its own cohort", async () => {
    const { ctx } = makeCtx({ requestCohort: "cohort-a", files: OTHER_BATCH_FILES });
    const result = await tool(ctx, "download_folder", { prefix: "content-files/qbank/paid-pack" });
    expect(result.isError).toBeFalsy();
    // The body travels base64'd; the key + a dataUri prove the download ran.
    expect(JSON.stringify(result)).toContain("content-files/qbank/paid-pack/questions.json");
    expect(JSON.stringify(result)).toContain("dataUri");
  });

  it("a global legacy content_admin (no actor batches) keeps the account-cohort rule", async () => {
    const { ctx } = makeCtx({ requestCohort: "cohort-b", actorBatches: null, files: OTHER_BATCH_FILES });
    const result = await tool(ctx, "download_folder", { prefix: "content-files/qbank/paid-pack" });
    expect(result.isError).toBe(true);
  });

  it("an admin token still crosses cohorts", async () => {
    const { ctx } = makeCtx({ scope: "admin", requestCohort: "cohort-b", actorBatches: null, files: OTHER_BATCH_FILES });
    const result = await tool(ctx, "download_folder", { prefix: "content-files/qbank/paid-pack" });
    expect(result.isError).toBeFalsy();
  });
});

describe("exhibit src is scheme-checked at validation", () => {
  const pack = (src: string, type = "document") => ({
    title: "Pack",
    questions: [{
      id: "q1",
      question: "Stem?",
      options: ["A", "B"],
      correct: 0,
      explanation: "Because.",
      exhibits: [{ id: "ex1", type, src }],
    }],
  });

  it.each([
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "\tjavascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
  ])("refuses a document exhibit src of %s", (src) => {
    const errors = validateContent("quiz", pack(src));
    expect(errors.join("\n")).toMatch(/exhibit.*src/i);
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
  ])("refuses an iframe exhibit src of %s", (src) => {
    const errors = validateContent("quiz", pack(src, "iframe"));
    expect(errors.join("\n")).toMatch(/exhibit.*src/i);
  });

  it.each([
    "https://example.com/lab.pdf",
    "http://example.com/lab.pdf",
    "images/ecg.png",
    "/content-files/qbank/pack/lab.pdf",
    "data:image/png;base64,iVBORw0KGgo=",
  ])("accepts a document exhibit src of %s", (src) => {
    expect(validateContent("quiz", pack(src))).toEqual([]);
  });
});

describe("safeAuthoredUrl mirrors the exhibit rule at the sink", () => {
  it.each([
    "javascript:alert(1)",
    "\n javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "/\\evil.example/x",
    "\\\\evil.example/x",
  ])("refuses %s", (src) => {
    expect(safeAuthoredUrl(src)).toBeNull();
  });

  it.each([
    "https://example.com/lab.pdf",
    "images/ecg.png",
    "data:image/png;base64,iVBORw0KGgo=",
  ])("accepts %s", (src) => {
    expect(safeAuthoredUrl(src)).toBe(src);
  });
});

describe("AI worker /decisions upstreamBase gets the gateway rule", () => {
  const env = () => ({
    DB: (testEnv as any).DB,
    AI_WORKER_TOKEN: "test-token-0123456789",
    AI_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64url"),
  });
  const request = (upstreamBase: string) =>
    new Request("https://osler-ai/decisions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-osler-ai-token": "test-token-0123456789",
        "x-osler-ai-contract": "1",
      },
      body: JSON.stringify({
        userId: "student-1",
        funding: "student",
        feature: "decisions",
        model: "google/gemini-decision-2",
        legacyKey: "student-legacy-key",
        upstreamBase,
        body: { input: "…", questions: { c0: { type: "noul" } } },
      }),
    });

  afterEach(() => vi.restoreAllMocks());

  it.each([
    "https://169.254.169.254/latest/meta-data",
    "https://[::ffff:127.0.0.1]/v1beta",
    "https://generativelanguage.googleapis.com@evil.example/v1beta",
    "https://localhost/v1beta",
    "http://generativelanguage.googleapis.com/v1beta",
  ])("refuses %s before any key is sent", async (upstreamBase) => {
    let fetched = false;
    vi.stubGlobal("fetch", async () => {
      fetched = true;
      return Response.json({ answers: {} });
    });
    const response = await aiWorker.fetch(request(upstreamBase), env() as any);
    expect(response.status).toBe(400);
    expect(fetched).toBe(false);
  });

  it("accepts the provider base", async () => {
    let seenUrl = "";
    vi.stubGlobal("fetch", async (url: string) => {
      seenUrl = String(url);
      return Response.json({ answers: {}, usage: { total_input_tokens: 10 } });
    });
    const response = await aiWorker.fetch(
      request("https://generativelanguage.googleapis.com/v1beta"),
      env() as any,
    );
    expect(response.status).toBe(200);
    expect(seenUrl).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
  });
});
