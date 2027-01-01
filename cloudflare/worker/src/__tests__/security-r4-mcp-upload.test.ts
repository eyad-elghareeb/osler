/**
 * Security QC round 4 (2027-01-01): the direct upload route is the
 * HTTP twin of stage_upload / list_uploads / delete_upload, but it
 * applied none of the gates the tools carry. A token bound to one
 * batch (or to permission groups without "content") could stage,
 * list and delete uploads in another batch's tenant prefix — the
 * per-owner staging caps multiply per named workspace — and DELETE
 * removed a staged file with no human approval, although
 * delete_upload parks for one (Eyad, 2026-12-29: destructive MCP
 * actions need a human outside the agent).
 */
import { describe, expect, it } from "vitest";
import { handleMcpUploadRequest } from "../mcp/upload-route";

const PACK_JSON = JSON.stringify({ questions: [{ id: "q1", question: "2+2?", options: ["3", "4"], correct: 1 }] });
const log = { info() {}, warn() {}, error() {} };
const deps = {
  json: (body: unknown, status: number) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  rateLimit: () => true,
  auditLog: async () => {},
};
const auth = { authorization: "Bearer osler_mcp_test" };

function makeEnv(opts: {
  binding?: { cohortId: string | null; semesterId: string | null; permissions: string[] | null };
  workspace?: { cohortId: string; semesterId?: string | null; named?: boolean };
} = {}) {
  const stored = new Map<string, Uint8Array>();
  const encoder = new TextEncoder();
  const binding = opts.binding ?? { cohortId: null, semesterId: null, permissions: null };
  const tokenRow = {
    token_id: "tok-1",
    scopes: "admin",
    expires_at: null,
    revoked_at: null,
    id: "user-1",
    username: "root",
    display_name: "Root",
    role: "admin",
    _scopes: null,
    sync_shard: null,
    token_cohort_id: binding.cohortId,
    token_semester_id: binding.semesterId,
    token_permissions: binding.permissions ? JSON.stringify(binding.permissions) : null,
  };
  // Generic fake: the token lookup answers tokenRow; approval
  // park/consume statements answer changes=1 (the approved shape).
  const db = {
    prepare: () => ({
      bind: () => ({
        first: async () => tokenRow,
        run: async () => ({ meta: { changes: 1 } }),
      }),
      first: async () => tokenRow,
      run: async () => ({ meta: { changes: 1 } }),
    }),
  };
  const bucket = {
    put: async (key: string, value: any) =>
      void stored.set(key, typeof value === "string" ? encoder.encode(value) : value),
    get: async (key: string) =>
      stored.has(key)
        ? { text: async () => new TextDecoder().decode(stored.get(key)!), arrayBuffer: async () => stored.get(key)!.buffer }
        : null,
    delete: async (key: string) => void stored.delete(key),
    list: async ({ prefix }: { prefix: string }) => ({
      objects: [...stored.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((key) => ({ key, size: stored.get(key)!.length, uploaded: 1700000000000 })),
      truncated: false,
    }),
  };
  const workspace = opts.workspace ?? { cohortId: "batch-a", named: true };
  const env: any = {
    DB: db,
    CONTENT: bucket,
    COHORT: workspace.cohortId,
    WORKSPACE_NAMED: workspace.named === true,
    WORKSPACE_SEMESTER_NAMED: !!workspace.semesterId,
    WORKSPACE_SEMESTER: workspace.semesterId ?? null,
  };
  return { env, stored };
}

const stage = (env: any) =>
  handleMcpUploadRequest(
    new Request("https://host/v1/mcp/upload?filename=pack.json", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: PACK_JSON,
    }),
    env, "https://host", log, "1.2.3.4", deps,
  );
const list = (env: any) =>
  handleMcpUploadRequest(new Request("https://host/v1/mcp/upload", { headers: auth }), env, "https://host", log, "1.2.3.4", deps);
const remove = (env: any, uploadId: string, approvalId?: string) =>
  handleMcpUploadRequest(
    new Request(`https://host/v1/mcp/upload/${uploadId}${approvalId ? `?approvalId=${approvalId}` : ""}`, {
      method: "DELETE",
      headers: auth,
    }),
    env, "https://host", log, "1.2.3.4", deps,
  );

describe("the MCP upload route carries the upload tools' gates", () => {
  it("a token bound away from content cannot stage or delete", async () => {
    const { env, stored } = makeEnv({ binding: { cohortId: "batch-a", semesterId: null, permissions: ["push"] } });
    expect((await stage(env)).status).toBe(403);
    expect(stored.size).toBe(0);
    expect((await remove(env, "11111111-1111-4111-8111-111111111111")).status).toBe(403);
  });

  it("a batch-bound token cannot stage in another batch's workspace", async () => {
    const { env, stored } = makeEnv({
      binding: { cohortId: "batch-a", semesterId: null, permissions: null },
      workspace: { cohortId: "batch-b", named: true },
    });
    expect((await stage(env)).status).toBe(403);
    expect((await list(env)).status).toBe(403);
    expect(stored.size).toBe(0);
  });

  it("a semester-bound token cannot stage in a sibling semester", async () => {
    const { env, stored } = makeEnv({
      binding: { cohortId: "batch-a", semesterId: "batch-a-s1", permissions: null },
      workspace: { cohortId: "batch-a", semesterId: "batch-a-s2", named: true },
    });
    expect((await stage(env)).status).toBe(403);
    expect(stored.size).toBe(0);
  });

  it("DELETE parks for human approval, then spends it", async () => {
    const { env } = makeEnv();
    const staged = await (await stage(env)).json() as any;
    expect(staged.uploadId).toBeTypeOf("string");

    const parked = await remove(env, staged.uploadId);
    expect(parked.status).toBe(403);
    const parkedBody = await parked.json() as any;
    expect(parkedBody.approvalId).toBeTypeOf("string");
    // Nothing was deleted by the parked call.
    expect(((await (await list(env)).json()) as any).count).toBe(1);

    const deleted = await remove(env, staged.uploadId, parkedBody.approvalId);
    expect(deleted.status).toBe(200);
    expect(((await (await list(env)).json()) as any).count).toBe(0);
  });

  it("a bound token still stages and lists in its own workspace", async () => {
    const { env } = makeEnv({
      binding: { cohortId: "batch-a", semesterId: "batch-a-s1", permissions: ["content", "read"] },
      workspace: { cohortId: "batch-a", semesterId: "batch-a-s1", named: true },
    });
    expect((await stage(env)).status).toBe(200);
    expect(((await (await list(env)).json()) as any).count).toBe(1);
  });
});
