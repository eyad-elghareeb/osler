import { describe, it, expect } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { validateCurriculumTree } from "../curriculum";
import { ledgerFrom } from "../backfill-scope";
import { validGatewayBaseUrl } from "../webhook-url";

// Security round 20 — MCP raw-keyspace reads and instance-wide writes.
//
// Staff tokens are exempt from the MCP host-cohort refusal (they read across
// cohorts by design at the transport), and the bucket a request sees is
// scoped to the cohort named in the path. The authoring tools confine a
// cohort-bound token with authoringCohort(), but the raw-keyspace readers
// (read_content_file, list_content_files, get_content_manifest,
// get_article_details, curriculum_read) never asked — so a content_admin of
// batch A naming /c/batch-b/v1/mcp read batch B's published files, paid
// packs included (the paid bucket guard treats staff as read-everything).
//
// Two writes were wider than their HTTP twins: curriculum_write accepted
// any content_admin where PUT /v1/admin/curriculum requires publish tier,
// and set_folder_icon rewrote the instance config where PUT
// /v1/admin/config is instance-admin only. And a curriculum external link
// could store a javascript: URL the server never vetted.

function makeCtx(opts: {
  scope?: McpCtx["scope"];
  requestCohort?: string;
  actorBatches?: string[] | null;
  publishBatches?: string[] | null;
  files?: Record<string, string>;
} = {}) {
  const stored = new Map<string, string>(Object.entries(opts.files ?? {}));
  let config: Record<string, any> = { site: { name: "Osler" }, folderIcons: {} };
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
    env: { DB: { prepare: () => ({ bind: () => ({ first: async () => null, all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 1 } }) }), run: async () => ({ meta: { changes: 1 } }) }) }, CONTENT: bucket, COHORT: opts.requestCohort ?? "cohort-a" },
    userId: "user-1",
    username: "tester",
    tokenId: "tok-1",
    scope: opts.scope ?? "content_admin",
    role: opts.scope ?? "content_admin",
    cohortId: "cohort-a",
    actorBatches: opts.actorBatches === undefined ? ["cohort-a"] : opts.actorBatches,
    publishBatches: opts.publishBatches === undefined ? [] : opts.publishBatches,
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
    getConfig: async () => config,
    putConfig: async (next: any) => { config = next; },
    updateManifestIncremental: async () => ({ ok: true }),
  } as unknown as McpCtx;
  return { ctx, stored, config: () => config };
}

async function tool(ctx: McpCtx, name: string, args: any = {}) {
  const response = (await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as any;
  return response.result;
}

const OTHER_BATCH_FILES = {
  "content-files/qbank/paid-pack/questions.json": JSON.stringify({ secret: "batch-b-paid" }),
  "content-manifests/qbank/manifest.json": JSON.stringify({ nodes: ["batch-b"] }),
  "content-files/library/cardio/stemi.md": "# batch-b article",
  "_osler.curriculum.json": JSON.stringify({ tree: [{ id: "f1", type: "folder", name: "B", children: [] }], tracks: [] }),
};

describe("raw-keyspace MCP reads stay in the token's cohort", () => {
  it.each([
    ["read_content_file", { key: "content-files/qbank/paid-pack/questions.json" }],
    ["list_content_files", { prefix: "qbank/" }],
    ["get_content_manifest", { category: "qbank" }],
    ["get_article_details", { path: "cardio/stemi.md" }],
    ["curriculum_read", {}],
  ])("%s refuses a cohort-bound token naming another batch", async (name, args) => {
    const { ctx } = makeCtx({ requestCohort: "cohort-b", files: OTHER_BATCH_FILES });
    const result = await tool(ctx, name, args);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("batch-b");
  });

  it("still reads its own cohort", async () => {
    const { ctx } = makeCtx({ requestCohort: "cohort-a", files: OTHER_BATCH_FILES });
    const result = await tool(ctx, "read_content_file", { key: "content-files/qbank/paid-pack/questions.json" });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).toContain("batch-b-paid");
  });

  it("a global legacy content_admin (no actor batches) keeps the account-cohort rule", async () => {
    const { ctx } = makeCtx({ requestCohort: "cohort-b", actorBatches: null, files: OTHER_BATCH_FILES });
    const result = await tool(ctx, "read_content_file", { key: "content-files/qbank/paid-pack/questions.json" });
    expect(result.isError).toBe(true);
  });
});

describe("curriculum_write matches the HTTP publish-tier gate", () => {
  const tree = [{ id: "f1", type: "folder", name: "Cardio", children: [] }];

  it("refuses a plain content_admin of the cohort", async () => {
    const { ctx, stored } = makeCtx({ publishBatches: [] });
    const result = await tool(ctx, "curriculum_write", { tree });
    expect(result.isError).toBe(true);
    expect(stored.has("_osler.curriculum.json")).toBe(false);
  });

  it("allows the batch_admin of the cohort (to the approval gate)", async () => {
    // Whole-tree replacement parks for human approval since
    // 2027-01-01: publish tier reaches the gate, a plain
    // content_admin (above) never does.
    const { ctx, stored } = makeCtx({ publishBatches: ["cohort-a"] });
    const result = await tool(ctx, "curriculum_write", { tree });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("HUMAN APPROVAL REQUIRED");
    expect(stored.has("_osler.curriculum.json")).toBe(false);
  });
});

describe("set_folder_icon is instance-admin only, like the config route", () => {
  it("refuses a cohort content_admin and a batch_admin", async () => {
    for (const publishBatches of [[], ["cohort-a"]]) {
      const { ctx, config } = makeCtx({ publishBatches });
      const result = await tool(ctx, "set_folder_icon", { category: "qbank", path: "cardio", icon: "heart" });
      expect(result.isError).toBe(true);
      expect(config().folderIcons).toEqual({});
    }
  });

  it("allows an admin token (to the approval gate)", async () => {
    // Instance config + manifest rebuild parks for human approval
    // since round 2: the admin token reaches the gate, a cohort
    // token (above) never does, and nothing writes before approval.
    const { ctx, config } = makeCtx({ scope: "admin", actorBatches: null, publishBatches: null });
    const result = await tool(ctx, "set_folder_icon", { category: "qbank", path: "cardio", icon: "heart" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("HUMAN APPROVAL REQUIRED");
    expect(config().folderIcons).toEqual({});
  });
});

describe("curriculum external links are http(s) only", () => {
  const lecture = (url: string) => [{
    id: "f1", type: "folder", name: "F",
    children: [{ id: "l1", type: "lecture", name: "L", links: [{ kind: "external", url }] }],
  }];

  it.each(["javascript:alert(1)", "data:text/html,<script>1</script>", "//evil.example/x", "https://exa mple.com"])(
    "refuses %s",
    (url) => {
      expect(() => validateCurriculumTree(lecture(url))).toThrow(/external/);
    },
  );

  it("accepts an https link", () => {
    expect(validateCurriculumTree(lecture("https://example.com/lecture"))).toBe(1);
  });
});


describe("AI gateway base cannot aim keys at private or disguised hosts", () => {
  it.each([
    "http://generativelanguage.googleapis.com/v1beta",
    "https://169.254.169.254/latest/meta-data",
    "https://[::ffff:127.0.0.1]/v1beta",
    "https://generativelanguage.googleapis.com@evil.example/v1beta",
    "https://localhost/v1beta",
  ])("refuses %s", (url) => {
    expect(validGatewayBaseUrl(url).ok).toBe(false);
  });

  it("accepts the provider and a public gateway", () => {
    expect(validGatewayBaseUrl("https://generativelanguage.googleapis.com/v1beta").ok).toBe(true);
    expect(validGatewayBaseUrl("https://gateway.example.com/v1beta").ok).toBe(true);
  });
});
