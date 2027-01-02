/**
 * Security round 4A (2027-01-02): the HTTP upload twin's delete
 * approval was NOT the delete_upload tool's approval, despite the
 * route claiming an approval parked through either door spends
 * through the other. The tool parks a summary naming the staged
 * file (name/size/type) and folds a body fingerprint into the args
 * hash, under the explicitly selected workspace slice; the HTTP
 * twin parked an id-only summary (the human could not identify the
 * bytes), no body binding, and a cohort-less slice whenever the
 * workspace was explicit-but-unnamed — so cross-door spends refused
 * as args/workspace mismatches, and the HTTP-parked row was hidden
 * from the batch's own deciders as an instance row.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { generateApiToken } from "../mcp/auth";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { handleMcpUploadRequest } from "../mcp/upload-route";
import { ledgerFrom } from "../backfill-scope";
import { approvalIdFrom, approveInDb } from "./mcp-approval-helper";

const db = () => env.DB as any;
const log = { info() {}, warn() {}, error() {} };
const deps = {
  json: (body: unknown, status: number) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  rateLimit: () => true,
  auditLog: async () => {},
};

let token = "";
const stored = new Map<string, Uint8Array>();
const bucket = {
  put: async (key: string, value: any) =>
    void stored.set(key, typeof value === "string" ? new TextEncoder().encode(value) : value),
  get: async (key: string) =>
    stored.has(key)
      ? {
          text: async () => new TextDecoder().decode(stored.get(key)!),
          arrayBuffer: async () => stored.get(key)!.buffer,
        }
      : null,
  delete: async (key: string) => void stored.delete(key),
  list: async ({ prefix }: { prefix: string }) => ({
    objects: [...stored.keys()]
      .filter((k) => k.startsWith(prefix))
      .map((key) => ({ key, size: stored.get(key)!.length, uploaded: Date.now() })),
    truncated: false,
  }),
};

/** Explicit-but-unnamed workspace: the single-grant pathless shape
 *  where the tool slice is the selected batch. */
function httpEnv() {
  return {
    DB: db(), CONTENT: bucket, COHORT: "batch-a",
    WORKSPACE_EXPLICIT: true, WORKSPACE_NAMED: false,
    WORKSPACE_SEMESTER_NAMED: false, WORKSPACE_SEMESTER: null,
  } as any;
}

function toolCtx(): McpCtx {
  return {
    env: httpEnv(),
    userId: "user-1", username: "root", tokenId: "tok-1",
    scope: "admin", role: "admin", cohortId: "batch-a", semesterId: null,
    log, audit: async () => {},
    r2Get: async (k: string) => (stored.has(k) ? new TextDecoder().decode(stored.get(k)!) : null),
    r2GetBinary: async (k: string) => stored.get(k) ?? null,
    r2Put: async (k: string, v: any) => void stored.set(k, typeof v === "string" ? new TextEncoder().encode(v) : v),
    r2Delete: async (k: string) => void stored.delete(k),
    r2List: async (prefix: string) => ({
      keys: [...stored.keys()].filter((k) => k.startsWith(prefix)), truncated: false,
    }),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    uuid: () => crypto.randomUUID(),
  } as unknown as McpCtx;
}

const auth = () => ({ authorization: `Bearer ${token}` });
async function stage(filename: string): Promise<string> {
  const res = await handleMcpUploadRequest(
    new Request(`https://host/v1/mcp/upload?filename=${filename}`, {
      method: "POST", headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ questions: [] }),
    }),
    httpEnv(), "https://host", log, "1.2.3.4", deps,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as any).uploadId;
}
const httpDelete = (uploadId: string, approvalId?: string) =>
  handleMcpUploadRequest(
    new Request(`https://host/v1/mcp/upload/${uploadId}${approvalId ? `?approvalId=${approvalId}` : ""}`, {
      method: "DELETE", headers: auth(),
    }),
    httpEnv(), "https://host", log, "1.2.3.4", deps,
  );
async function toolDelete(uploadId: string, approvalId?: string) {
  const r: any = await handleRpc(toolCtx(), {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "delete_upload", arguments: { uploadId, ...(approvalId ? { approvalId } : {}) } },
  });
  return r.result ?? { isError: true, content: [{ type: "text", text: String(r.error?.message ?? "") }] };
}

beforeAll(async () => {
  for (const t of ["mcp_approvals", "api_tokens", "users", "user_scopes", "staff_grants"]) {
    await db().prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db().prepare("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, cohort_id TEXT, sync_shard INTEGER)").run();
  await db().prepare("CREATE TABLE user_scopes (user_id TEXT, scope TEXT)").run();
  await db().prepare("CREATE TABLE staff_grants (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT, role TEXT, revoked_at INTEGER)").run();
  await db().prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, scopes TEXT,
    expires_at INTEGER, revoked_at INTEGER, cohort_id TEXT, semester_id TEXT, permissions TEXT)`).run();
  await db().prepare("INSERT INTO users VALUES ('user-1','root','Root','admin','batch-a',NULL)").run();
  const minted = await generateApiToken();
  token = minted.token;
  await db().prepare("INSERT INTO api_tokens VALUES ('tok-1','user-1',?,'admin',NULL,NULL,NULL,NULL,NULL)")
    .bind(minted.tokenHash).run();
});

describe("delete_upload approval is one approval across both doors", () => {
  it("tool-parked approval spends through the HTTP twin", async () => {
    const uploadId = await stage("cardio-pack.json");
    const parked = await toolDelete(uploadId);
    expect(parked.isError).toBe(true);
    const approvalId = approvalIdFrom(String(parked.content?.[0]?.text ?? ""));
    expect(approvalId).toBeTypeOf("string");
    await approveInDb(db(), approvalId!);
    const deleted = await httpDelete(uploadId, approvalId!);
    expect(deleted.status).toBe(200);
    expect([...stored.keys()].some((k) => k.includes(uploadId))).toBe(false);
  });

  it("HTTP-parked approval names the file, carries the batch slice, spends via the tool", async () => {
    const uploadId = await stage("neuro-pack.json");
    const parked = await httpDelete(uploadId);
    expect(parked.status).toBe(403);
    const { approvalId } = (await parked.json()) as any;
    const row = await db().prepare("SELECT summary, cohort_id, semester_id FROM mcp_approvals WHERE id = ?")
      .bind(approvalId).first<any>();
    expect(row.summary).toContain("neuro-pack.json");
    expect(row.cohort_id).toBe("batch-a");
    expect(row.semester_id).toBeNull();
    await approveInDb(db(), approvalId);
    const deleted = await toolDelete(uploadId, approvalId);
    expect(deleted.isError).not.toBe(true);
    expect([...stored.keys()].some((k) => k.includes(uploadId))).toBe(false);
  });
});
