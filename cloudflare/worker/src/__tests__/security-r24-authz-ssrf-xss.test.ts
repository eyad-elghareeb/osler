import { describe, it, expect } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { buildUpstream, ProviderUnsupported } from "../../../ai-worker/src/providers.ts";
import { findModel } from "../../../ai-worker/src/catalog.ts";
import { renderFullMarkdown } from "../../../../src/lib/osler/markdown-render";

// Security round 24 — the published-content study tools, the chat gateway
// seam, and authored table CSS.
//
// 1. authz/cohort: r20/r22 confined the authoring/raw MCP readers to the
//    token's cohort, but the study suite (content_search, question_read,
//    search_published_questions) is visible to authoring scopes too and
//    never asked. A content_admin granted batch A who is also a MEMBER of
//    batch B (active cohort B, no cohort named in the path, so the seam
//    binds B) read B's published manifests and stems — paid packs
//    included, because the reader was "staff". The same suite also
//    treated a STUDENT-scope token as staff whenever the account held a
//    staff role, so reveal/paid bypass rode a token minted as student.
//
// 2. SSRF: the AI worker's /decisions seam re-validates its upstream base
//    (r22), but /chat built the gateway URL from an unvalidated
//    `gateway.baseUrl` and raw accountId/id path segments, then sent the
//    payer's provider key (and the gateway token) to it. The seam that
//    sends the key enforces the gateway rule itself.
//
// 3. XSS/CSS: the full markdown pipeline allows `style` on th/td and the
//    sanitizer does not judge declaration values, so authored content
//    could pin a cell over the whole page (position:fixed; inset:0;
//    z-index) or load a tracking URL — the exact declarations the
//    mermaid scrubber already bans. Safe cell styling (background,
//    text-align) must survive.

const MANIFEST = JSON.stringify({
  items: [
    {
      uid: "bank-batch-b",
      title: "Batch B Secret Pack",
      type: "bank",
      path: "batch-b-pack/",
      questionCount: 1,
    },
  ],
});
const PACK = JSON.stringify({
  questions: [
    {
      id: "q1",
      question: "Batch B stem?",
      options: ["a", "b"],
      correct: 1,
      explanation: "Batch B explanation",
    },
  ],
});

function makeCtx(opts: {
  scope?: McpCtx["scope"];
  role?: string;
  requestCohort?: string;
  actorBatches?: string[] | null;
} = {}) {
  const stored = new Map<string, string>([
    ["content-manifests/qbank/manifest.json", MANIFEST],
    ["content-files/qbank/batch-b-pack/questions.json", PACK],
  ]);
  const bucket = {
    put: async (key: string, value: any) =>
      void stored.set(key, typeof value === "string" ? value : new TextDecoder().decode(value)),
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
    env: {
      DB: { prepare: () => ({ bind: () => ({ first: async () => null, all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 1 } }) }) }) },
      CONTENT: bucket,
      COHORT: opts.requestCohort ?? "cohort-b",
    },
    userId: "user-1",
    username: "tester",
    tokenId: "tok-1",
    scope: opts.scope ?? "content_admin",
    role: opts.role ?? opts.scope ?? "content_admin",
    cohortId: opts.requestCohort ?? "cohort-b",
    actorBatches: opts.actorBatches === undefined ? ["cohort-a"] : opts.actorBatches,
    publishBatches: [],
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async (key: string) => stored.get(key) ?? null,
    r2GetBinary: async () => null,
    r2Put: async (key: string, text: any) => void stored.set(key, typeof text === "string" ? text : String(text)),
    r2Delete: async (key: string) => void stored.delete(key),
    r2List: async (prefix: string) => ({ keys: [...stored.keys()].filter((k) => k.startsWith(prefix)), truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (base: string) => `${base}/draft.json`,
    pendingKey: (base: string) => `${base}/pending.json`,
    publishedKey: (base: string) => `${base}/published.json`,
    validateContent: () => [],
    uuid: () => "22222222-2222-4222-8222-222222222222",
    syncRead: async () => ({ docs: { sessions: { updatedAt: 1, records: {} } }, quota: { usedBytes: 0, limitBytes: 1 } }),
  } as unknown as McpCtx;
  return ctx;
}

async function tool(ctx: McpCtx, name: string, args: any = {}) {
  const response = (await handleRpc(ctx, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  })) as any;
  return response.result;
}

describe("study tools stay in the staff token's cohort", () => {
  it.each([
    ["content_search", { query: "Secret" }],
    ["question_read", { category: "qbank", packPath: "batch-b-pack", reveal: true }],
  ])("%s refuses a cohort-bound staff token acting in another batch", async (name, args) => {
    const result = await tool(makeCtx(), name, args);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("Batch B");
  });

  it("still reads its own cohort", async () => {
    const result = await tool(
      makeCtx({ requestCohort: "cohort-a" }),
      "question_read",
      { category: "qbank", packPath: "batch-b-pack", reveal: true },
    );
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).toContain("Batch B explanation");
  });

  it("a student-scope token is a student even when the account is staff", async () => {
    const result = await tool(
      makeCtx({ scope: "student", role: "content_admin", actorBatches: ["cohort-a"] }),
      "question_read",
      { category: "qbank", packPath: "batch-b-pack", reveal: true },
    );
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).not.toContain("Batch B explanation");
    expect(JSON.stringify(result)).toContain("revealWithheld");
  });
});

describe("chat gateway seam vets the base it sends keys to", () => {
  const deepseek = findModel("deepseek/deepseek-flash")!;
  const build = (gateway: any) => () =>
    buildUpstream(deepseek, { body: { messages: [] }, stream: false, gateway });

  it.each([
    "http://gw.example.com",
    "https://127.0.0.1",
    "https://169.254.169.254",
    "https://gateway.ai.cloudflare.com@evil.example.com",
    "https://[::1]",
  ])("refuses baseUrl %s", (baseUrl) => {
    expect(build({ accountId: "a", id: "g", baseUrl })).toThrow(ProviderUnsupported);
  });

  it("keeps a public https gateway base working", () => {
    const built = build({ accountId: "a", id: "g", baseUrl: "https://gw.example.com/" })();
    expect(built.url).toBe("https://gw.example.com/v1/a/g/compat/chat/completions");
  });

  it("accountId/id cannot traverse out of their path segments", () => {
    const built = build({ accountId: "../../evil", id: "g?x=1" })();
    expect(built.url).not.toContain("/v1/../../");
    expect(built.url).not.toContain("?x=1");
    expect(new URL(built.url).pathname).toContain("/compat/chat/completions");
  });
});

describe("authored table CSS cannot cover the page or load a URL", () => {
  it("scrubs position/inset/z-index/url() from th/td style, keeps safe styling", async () => {
    const html = await renderFullMarkdown(
      '<table><tr><td style="position:fixed;inset:0;z-index:9999;background:url(https://evil.example/pixel);background-color:#fee;text-align:center">cell</td></tr></table>',
      "qbank",
      "pack/",
    );
    expect(html).toContain("cell");
    expect(html).not.toContain("position");
    expect(html).not.toContain("inset");
    expect(html).not.toContain("z-index");
    expect(html).not.toContain("evil.example");
    expect(html).toContain("background-color");
    expect(html).toContain("text-align");
  }, 30_000);
});
