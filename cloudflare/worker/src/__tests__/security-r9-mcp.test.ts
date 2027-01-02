import { describe, it, expect } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import {
  MAX_STAGED_BYTES_PER_OWNER,
  MAX_STAGED_UPLOADS_PER_OWNER,
  collectListedObjects,
  stageUpload,
  type UploadStore,
} from "../mcp/uploads";
import { handleToken, type McpOAuthHost } from "../mcp/oauth";
import { ledgerFrom } from "../backfill-scope";

// Security round 9 — MCP authorization edges the earlier rounds did not cover:
// the cohort a content row carries, the draft slot behind a published pack,
// the admin-only staging tree, staged-upload accumulation, and the OAuth
// token exchange's view of a scope-row content admin.

const OBJ_ID = "11111111-1111-4111-8111-111111111111";
const PUBLISHED_BODY = JSON.stringify({ title: "Live", questions: [{ id: "q1" }] });
const DRAFT_SECRET = JSON.stringify({ title: "Unpublished draft secret", questions: [{ id: "q1" }, { id: "q2" }] });

interface Harness {
  ctx: McpCtx;
  stored: Map<string, string>;
  inserts: Array<{ sql: string; binds: unknown[] }>;
}

function makeCtx(opts: {
  scope?: McpCtx["scope"];
  userId?: string;
  accountCohort?: string;
  requestCohort?: string;
  object?: Record<string, unknown>;
  files?: Record<string, string>;
} = {}): Harness {
  const stored = new Map<string, string>(Object.entries(opts.files ?? {}));
  const inserts: Harness["inserts"] = [];
  const object = {
    id: OBJ_ID,
    r2_key_base: "content/quiz/obj1",
    content_type: "quiz",
    title: "T",
    language: "en",
    status: "published",
    created_by: "author-1",
    cohort_id: "cohort-a",
    published_r2_key: "content-files/qbank/t/questions.json",
    target_path: null,
    updated_at: 1000,
    ...(opts.object ?? {}),
  };
  const db = {
    prepare: (sql: string) => ({
      bind: (...binds: unknown[]) => ({
        first: async () => {
          if (sql.includes("FROM content_objects")) {
            // Simulate the cohort predicate when the query carries one, so a
            // lookup scoped to the request cohort cannot see another batch's
            // row — the same answer D1 would give.
            if (sql.includes("cohort_id = ?") && !binds.includes(object.cohort_id)) return null;
            return object;
          }
          return null;
        },
        all: async () => ({ results: [] }),
        run: async () => {
          if (sql.startsWith("INSERT INTO content_objects")) inserts.push({ sql, binds });
          return { meta: { changes: 1 } };
        },
      }),
    }),
  } as unknown as McpCtx["env"]["DB"];
  const bucket = {
    put: async (key: string, value: any) => void stored.set(key, typeof value === "string" ? value : new TextDecoder().decode(value)),
    get: async (key: string) =>
      stored.has(key)
        ? { body: stored.get(key)!, text: async () => stored.get(key)!, arrayBuffer: async () => new TextEncoder().encode(stored.get(key)!).buffer, httpMetadata: {} }
        : null,
    delete: async (key: string) => void stored.delete(key),
    list: async ({ prefix }: { prefix: string }) => ({
      objects: [...stored.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: stored.get(key)!.length, uploaded: Date.now() })),
      truncated: false,
    }),
  } as unknown as McpCtx["env"]["CONTENT"];
  const ctx = {
    env: { DB: db, CONTENT: bucket, COHORT: opts.requestCohort ?? "cohort-a" },
    userId: opts.userId ?? "user-1",
    username: "tester",
    tokenId: "tok-1",
    scope: opts.scope ?? "content_admin",
    role: opts.scope ?? "content_admin",
    cohortId: opts.accountCohort ?? "cohort-a",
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
  return { ctx, stored, inserts };
}

async function tool(ctx: McpCtx, name: string, args: any = {}) {
  const response = (await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as any;
  return response.result;
}

const slotFiles = {
  "content/quiz/obj1/draft.json": DRAFT_SECRET,
  "content/quiz/obj1/pending.json": DRAFT_SECRET,
  "content/quiz/obj1/published.json": PUBLISHED_BODY,
};

describe("MCP cohort isolation on content rows", () => {
  it("refuses a published pack from another cohort to a content_admin", async () => {
    const { ctx } = makeCtx({ object: { cohort_id: "cohort-b" }, files: slotFiles });
    const out = await tool(ctx, "get_content_object", { id: OBJ_ID });
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toContain("Content object not found");
  });

  it("refuses writing an own draft that belongs to another cohort", async () => {
    const { ctx, stored } = makeCtx({
      userId: "author-1",
      object: { cohort_id: "cohort-b", status: "draft" },
      files: slotFiles,
    });
    const out = await tool(ctx, "update_draft_body", { id: OBJ_ID, body: PUBLISHED_BODY });
    expect(out.isError).toBe(true);
    expect(stored.get("content/quiz/obj1/draft.json")).toBe(DRAFT_SECRET);
  });

  it("still lets an author read their own pack after moving cohort", async () => {
    const { ctx } = makeCtx({
      userId: "author-1",
      object: { cohort_id: "cohort-b", status: "draft" },
      files: slotFiles,
    });
    const out = await tool(ctx, "get_content_object", { id: OBJ_ID });
    expect(out.isError).toBeUndefined();
    expect(out.structuredContent.body).toBe(DRAFT_SECRET);
  });

  it("still lets a full admin read across cohorts", async () => {
    const { ctx } = makeCtx({ scope: "admin", object: { cohort_id: "cohort-b" }, files: slotFiles });
    const out = await tool(ctx, "get_content_object", { id: OBJ_ID });
    expect(out.isError).toBeUndefined();
    expect(out.structuredContent.body).toBe(PUBLISHED_BODY);
  });

  it("does not resolve an import publishedKey into another cohort's pack", async () => {
    const { ctx, stored } = makeCtx({
      userId: "author-1",
      object: { cohort_id: "cohort-b" },
      files: slotFiles,
    });
    const out = await tool(ctx, "import_content_packs", {
      packs: [{ publishedKey: "content-files/qbank/t/questions.json", body: PUBLISHED_BODY }],
    });
    const result = out.structuredContent.results[0];
    expect(result.ok).toBe(false);
    expect(stored.get("content/quiz/obj1/draft.json")).toBe(DRAFT_SECRET);
  });

  it("stamps the request cohort on a duplicated pack's registry row", async () => {
    const { ctx, inserts } = makeCtx({ files: slotFiles });
    const out = await tool(ctx, "duplicate_content_object", { id: OBJ_ID });
    expect(out.structuredContent.ok).toBe(true);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].sql).toContain("cohort_id");
    expect(inserts[0].binds).toContain("cohort-a");
  });
});

describe("the draft slot behind a published pack", () => {
  it("get_object_diff hides draft and pending from a non-owner content_admin", async () => {
    const { ctx } = makeCtx({ files: slotFiles });
    const out = await tool(ctx, "get_object_diff", { id: OBJ_ID, maxChars: 0 });
    expect(out.structuredContent.published).toBe(PUBLISHED_BODY);
    expect(out.structuredContent.draft).toBeNull();
    expect(out.structuredContent.pending).toBeNull();
    expect(JSON.stringify(out.structuredContent)).not.toContain("Unpublished draft secret");
  });

  it("get_object_diff still shows every slot to the owner", async () => {
    const { ctx } = makeCtx({ userId: "author-1", files: slotFiles });
    const out = await tool(ctx, "get_object_diff", { id: OBJ_ID, maxChars: 0 });
    expect(out.structuredContent.draft).toBe(DRAFT_SECRET);
    expect(out.structuredContent.published).toBe(PUBLISHED_BODY);
  });

  it("export_content_packs exports the published body, not the draft, to a non-owner", async () => {
    const { ctx } = makeCtx({ files: slotFiles });
    const out = await tool(ctx, "export_content_packs", { ids: [OBJ_ID] });
    expect(out.structuredContent.packs[0].body).toBe(PUBLISHED_BODY);
  });

  it("duplicate_content_object does not copy draft assets to a non-owner", async () => {
    const { ctx, stored } = makeCtx({
      files: { ...slotFiles, "content/quiz/obj1/images/unpublished.png": "PNGDATA" },
    });
    const out = await tool(ctx, "duplicate_content_object", { id: OBJ_ID });
    expect(out.structuredContent.assetsCopied).toBe(0);
    expect([...stored.keys()].some((k) => k.includes("unpublished.png") && !k.startsWith("content/quiz/obj1/"))).toBe(false);
  });

  it("bulk_validate counts the published body for a non-owner, not the draft", async () => {
    const { ctx } = makeCtx({
      files: { ...slotFiles, "content/quiz/obj1/draft.json": "{ not json" },
    });
    const out = await tool(ctx, "bulk_validate", { ids: [OBJ_ID] });
    expect(out.structuredContent.results[0].valid).toBe(true);
    expect(out.structuredContent.results[0].counts.questions).toBe(1);
  });
});

describe("the staging tree is admin-only, as on the HTTP routes", () => {
  it("download_folder refuses content-staging to a content_admin", async () => {
    const { ctx } = makeCtx({ files: { "content-staging/qbank/next/questions.json": DRAFT_SECRET } });
    const out = await tool(ctx, "download_folder", { prefix: "content-staging/qbank/next" });
    expect(out.isError).toBe(true);
    expect(JSON.stringify(out)).not.toContain("Unpublished");
  });

  it("download_folder still serves content-staging to an admin", async () => {
    const { ctx } = makeCtx({ scope: "admin", files: { "content-staging/qbank/next/questions.json": PUBLISHED_BODY } });
    const out = await tool(ctx, "download_folder", { prefix: "content-staging/qbank/next" });
    expect(out.isError).toBeUndefined();
    expect(out.structuredContent.fileCount).toBe(1);
  });

  it("download_folder still serves published files to a content_admin", async () => {
    const { ctx } = makeCtx({ files: { "content-files/qbank/t/questions.json": PUBLISHED_BODY } });
    const out = await tool(ctx, "download_folder", { prefix: "content-files/qbank/t" });
    expect(out.isError).toBeUndefined();
    expect(out.structuredContent.fileCount).toBe(1);
  });
});

describe("staged uploads are bounded per owner", () => {
  it("caps one owner at 1000 staged files / 2 GB", () => {
    expect(MAX_STAGED_UPLOADS_PER_OWNER).toBe(1000);
    expect(MAX_STAGED_BYTES_PER_OWNER).toBe(2_000_000_000);
  });

  it("refuses a new staged file once the owner already holds the cap", async () => {
    const existing = Array.from({ length: MAX_STAGED_UPLOADS_PER_OWNER }, (_, i) => ({
      key: `mcp-uploads/user-1/00000000-0000-4000-8000-${String(i).padStart(12, "0")}/f.json`,
      size: 10,
      uploaded: Date.now(),
    }));
    let puts = 0;
    const store: UploadStore = {
      put: async () => void puts++,
      getBytes: async () => null,
      remove: async () => {},
      list: async () => ({ objects: existing }),
    };
    await expect(
      stageUpload(store, "user-1", { filename: "one-more.json", bytes: new TextEncoder().encode("{}") }),
    ).rejects.toThrow(/staged|upload/i);
    expect(puts).toBe(0);
  });

  it("refuses a new staged file once the owner already holds the byte cap", async () => {
    let puts = 0;
    const store: UploadStore = {
      put: async () => void puts++,
      getBytes: async () => null,
      remove: async () => {},
      list: async () => ({
        objects: [
          {
            key: "mcp-uploads/user-1/00000000-0000-4000-8000-000000000000/big.json",
            size: MAX_STAGED_BYTES_PER_OWNER,
            uploaded: Date.now(),
          },
        ],
      }),
    };
    await expect(
      stageUpload(store, "user-1", { filename: "one-more.json", bytes: new TextEncoder().encode("{}") }),
    ).rejects.toThrow(/staged|upload/i);
    expect(puts).toBe(0);
  });

  it("walks listing pages past the first 1000 keys", async () => {
    const pages = [
      { objects: [{ key: "a" }, { key: "b" }], truncated: true, cursor: "c1" },
      { objects: [{ key: "c" }], truncated: false },
    ];
    let call = 0;
    const listed = await collectListedObjects(async (cursor) => {
      expect(cursor).toBe(call === 0 ? undefined : "c1");
      return pages[call++];
    });
    expect(listed.objects.map((o) => o.key)).toEqual(["a", "b", "c"]);
  });
});

describe("MCP OAuth token exchange and scope-row roles", () => {
  it("mints content_admin for an approver whose tier is a user_scopes row", async () => {
    // content_admin is stored as role='student' plus a scope row (roles.ts);
    // authorize already approved this grant under the effective role, so the
    // exchange re-check must read the same effective role, not the column.
    const verifier = "verifier-0123456789-0123456789-0123456789ab";
    const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
    let mintedScope: unknown;
    const env = {
      DB: {
        prepare: (sql: string) => ({
          bind: (...args: unknown[]) => ({
            first: async () => {
              if (sql.startsWith("UPDATE mcp_oauth_codes")) {
                return { client_id: "osler_mc_test", user_id: "user-1", scope: "content_admin", redirect_uri: "https://claude.ai/cb", code_challenge: challenge };
              }
              if (sql.includes("FROM users")) return { id: "user-1", role: "student", _scopes: "content_admin" };
              if (sql.startsWith("SELECT client_name FROM mcp_oauth_clients")) return { client_name: "TestApp" };
              return null;
            },
            run: async () => {
              if (sql.startsWith("INSERT INTO api_tokens")) mintedScope = args[5];
              return { meta: { changes: 1 } };
            },
          }),
        }),
      },
    } as unknown as Parameters<typeof handleToken>[1];
    const host: McpOAuthHost = {
      requireWebSession: async () => null,
      rateLimit: () => true,
      sha256: async (v: string) => v,
      auditLog: async () => {},
      now: () => 1_700_000_000_000,
    };
    const res = await handleToken(
      new Request("https://worker.test/v1/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          code: "osler_ac_x",
          code_verifier: verifier,
          client_id: "osler_mc_test",
          redirect_uri: "https://claude.ai/cb",
        }),
      }),
      env,
      "",
      "127.0.0.1",
      host,
    );
    expect(res.status).toBe(200);
    expect(mintedScope).toBe("content_admin");
  });
});
