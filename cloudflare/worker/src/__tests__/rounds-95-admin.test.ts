import { describe, it, expect } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";

// Round 95 (admin slice): the admin MCP selectors must refuse, not
// coerce, drop or widen. String(args.id) read id:["u1"] as "u1" and
// executed the role change / session revocation / invite revocation;
// list_access_requests status:"alll" answered the pending queue;
// list_publish_batches batchId:"" widened to the batch list;
// list_staff_grants cohortId:"" dropped the filter; update_user
// role:["student"] changed the role; decide_access_request silently
// dropped a non-string cohortId/semesterId it never documented; and a
// typo'd argument beside valid ones answered ok doing something else.

function makeCtx() {
  const writes: Array<{ sql: string; args: unknown[] }> = [];
  const user = { id: "u1", username: "sara", display_name: "Sara", role: "student", email: null, cohort_id: "default", created_at: 1, updated_at: 1, has_password: 1, _scopes: null };
  const statement = (sql: string, args: unknown[]) => ({
    first: async () => {
      if (/SELECT role FROM users/i.test(sql)) return { role: "admin" };
      if (/FROM users (?:u )?WHERE (?:u\.)?id = \?/i.test(sql)) return args[0] === "u1" ? user : null;
      if (/COUNT\(\*\) AS n FROM users/i.test(sql)) return { n: 1 };
      if (/COUNT\(\*\) AS n FROM sessions/i.test(sql)) return { n: 0 };
      if (/FROM invites WHERE id/i.test(sql)) return args[0] === "inv1" ? { cohort_id: "default" } : null;
      if (/FROM access_requests WHERE id/i.test(sql)) return args[0] === "r1" ? { id: "r1", email: "a@b.c", cohort_id: "default" } : null;
      if (/FROM content_publish_batches WHERE id/i.test(sql)) return args[0] === "b1" ? { id: "b1", files: 1, published: 1, status: "done" } : null;
      if (/FROM cohorts WHERE id/i.test(sql)) return args[0] === "default" ? { id: "default", status: "active" } : null;
      if (/FROM staff_grants WHERE id/i.test(sql)) return args[0] === "g1" ? { id: "g1", user_id: "u1", role: "content_admin", cohort_id: "default" } : null;
      if (/FROM staff_grants WHERE user_id/i.test(sql)) return null;
      return null;
    },
    all: async () => {
      if (/FROM staff_grants g/i.test(sql)) return { results: [] };
      if (/FROM staff_grants/i.test(sql)) return { results: [] };
      if (/FROM access_requests/i.test(sql)) return { results: [{ id: "r1", status: "pending" }] };
      if (/FROM content_publish_batch_items/i.test(sql)) return { results: [] };
      if (/FROM content_publish_batches/i.test(sql)) return { results: [{ id: "b1" }] };
      if (/FROM invites/i.test(sql)) return { results: [] };
      if (/FROM users/i.test(sql)) return { results: [user] };
      return { results: [] };
    },
    run: async () => {
      if (/^\s*(UPDATE|INSERT|DELETE)/i.test(sql)) writes.push({ sql, args });
      return { meta: { changes: 1 } };
    },
  });
  const db = {
    prepare: (sql: string) => {
      const stmt: any = statement(sql, []);
      stmt.bind = (...args: unknown[]) => statement(sql, args);
      return stmt;
    },
    batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  } as unknown as McpCtx["env"]["DB"];
  const ctx = {
    env: { DB: db, CONTENT: { head: async () => null, get: async () => null, put: async () => {}, delete: async () => {}, list: async () => ({ objects: [], truncated: false }) } } as unknown as McpCtx["env"],
    userId: "user-admin", username: "admin", tokenId: "tok", scope: "admin", role: "admin",
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async () => null, r2GetBinary: async () => null,
    r2Put: async () => {}, r2Delete: async () => {},
    r2List: async () => ({ keys: [], truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    regenerateManifestScope: async () => ({ manifest: {}, partial: false, staleFolders: [] }),
    uuid: () => "uuid-test",
  } as unknown as McpCtx;
  return { ctx, writes };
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

const BAD_IDS: Array<[string, unknown]> = [
  ["an array", ["u1"]], ["a number", 1], ["null", null], ["blank", "  "], ["padded", " u1 "],
];

describe("admin MCP selectors must refuse, not coerce or widen", () => {
  it.each(BAD_IDS)("get_user refuses id=%s", async (_l, id) => {
    const { ctx } = makeCtx();
    expect(await callError(ctx, "get_user", { id })).toContain("id must be a non-empty string");
  });
  it.each(BAD_IDS)("update_user refuses id=%s before writing", async (_l, id) => {
    const { ctx, writes } = makeCtx();
    expect(await callError(ctx, "update_user", { id, displayName: "New" })).toContain("id must be");
    expect(writes).toHaveLength(0);
  });
  it("update_user refuses a coerced or dropped role/displayName/cohortId", async () => {
    const { ctx, writes } = makeCtx();
    expect(await callError(ctx, "update_user", { id: "u1", role: ["content_admin"] })).toContain("role must be one of");
    expect(await callError(ctx, "update_user", { id: "u1", role: null })).toContain("role must be one of");
    expect(await callError(ctx, "update_user", { id: "u1", displayName: null })).toContain("displayName must contain");
    expect(await callError(ctx, "update_user", { id: "u1", cohortId: " default " })).toContain("cohortId must be");
    expect(writes).toHaveLength(0);
    // cohortId:null stays the documented default-cohort spelling.
    const ok = await call(ctx, "update_user", { id: "u1", cohortId: null });
    expect(ok.isError).toBeFalsy();
  });
  it.each(BAD_IDS)("revoke_user_sessions refuses id=%s before writing", async (_l, id) => {
    const { ctx, writes } = makeCtx();
    expect(await callError(ctx, "revoke_user_sessions", { id })).toContain("id must be");
    expect(writes).toHaveLength(0);
  });
  it("revoke_invite / revoke_staff_grant refuse a coerced id", async () => {
    const { ctx, writes } = makeCtx();
    expect(await callError(ctx, "revoke_invite", { id: ["inv1"] })).toContain("id must be");
    expect(await callError(ctx, "revoke_staff_grant", { id: ["g1"] })).toContain("id must be");
    expect(writes).toHaveLength(0);
  });
  it("list_access_requests refuses an unknown status instead of answering pending", async () => {
    const { ctx } = makeCtx();
    expect(await callError(ctx, "list_access_requests", { status: "alll" })).toContain("status must be pending or all");
    expect(await callError(ctx, "list_access_requests", { status: ["all"] })).toContain("status must be");
    expect(await callError(ctx, "list_access_requests", { status: null })).toContain("status must be");
    const ok = await call(ctx, "list_access_requests", { status: "all" });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent.status).toBe("all");
  });
  it("decide_access_request refuses coerced id/decision and dropped cohort/semester", async () => {
    const { ctx, writes } = makeCtx();
    expect(await callError(ctx, "decide_access_request", { id: ["r1"], decision: "deny" })).toContain("id must be");
    expect(await callError(ctx, "decide_access_request", { id: "r1", decision: ["deny"] })).toContain("decision must be approve or deny");
    expect(await callError(ctx, "decide_access_request", { id: "r1", decision: "deny", cohortId: ["default"] })).toContain("cohortId must be");
    expect(await callError(ctx, "decide_access_request", { id: "r1", decision: "approve", semesterId: "" })).toContain("semesterId must be");
    expect(writes).toHaveLength(0);
    const ok = await call(ctx, "decide_access_request", { id: "r1", decision: "deny" });
    expect(ok.isError).toBeFalsy();
  });
  it("list_publish_batches refuses a blank/coerced batchId instead of widening", async () => {
    const { ctx } = makeCtx();
    for (const batchId of ["", "  ", null, ["b1"], " b1 "]) {
      expect(await callError(ctx, "list_publish_batches", { batchId })).toContain("batchId must be a non-empty string");
    }
    const list = await call(ctx, "list_publish_batches", {});
    expect(list.isError).toBeFalsy();
    const one = await call(ctx, "list_publish_batches", { batchId: "b1" });
    expect(one.isError).toBeFalsy();
    expect(one.structuredContent.batch.id).toBe("b1");
  });
  it("undo_publish_batch refuses a coerced batchId", async () => {
    const { ctx, writes } = makeCtx();
    expect(await callError(ctx, "undo_publish_batch", { batchId: ["b1"] })).toContain("batchId must be");
    expect(writes).toHaveLength(0);
  });
  it("list_staff_grants refuses a dropped cohortId/userId filter", async () => {
    const { ctx } = makeCtx();
    for (const args of [{ cohortId: "" }, { cohortId: null }, { cohortId: ["default"] }, { userId: "" }, { userId: ["u1"] }, { userId: " u1 " }]) {
      expect(await callError(ctx, "list_staff_grants", args)).toMatch(/must be a non-empty string/);
    }
    const ok = await call(ctx, "list_staff_grants", { cohortId: "default", userId: "u1" });
    expect(ok.isError).toBeFalsy();
  });
  it("create_semester refuses a coerced cohortId", async () => {
    const { ctx, writes } = makeCtx();
    expect(await callError(ctx, "create_semester", { cohortId: ["default"], slug: "s9" })).toContain("cohortId must be");
    expect(await callError(ctx, "create_semester", { cohortId: " default ", slug: "s9" })).toContain("cohortId must be");
    expect(writes).toHaveLength(0);
  });
  it("list_users refuses a padded cohortId and blank q instead of widening", async () => {
    const { ctx } = makeCtx();
    expect(await callError(ctx, "list_users", { cohortId: " default " })).toContain("cohortId must be");
    expect(await callError(ctx, "list_users", { q: "  " })).toContain("q must be");
    const ok = await call(ctx, "list_users", { cohortId: "default" });
    expect(ok.isError).toBeFalsy();
  });
  it("unknown arguments refuse instead of answering ok doing something else", async () => {
    const { ctx, writes } = makeCtx();
    expect(await callError(ctx, "list_invites", { cohortId: "default" })).toContain('unknown argument "cohortId"');
    expect(await callError(ctx, "get_user", { id: "u1", userId: "u1" })).toContain('unknown argument "userId"');
    expect(await callError(ctx, "update_user", { id: "u1", roles: "content_admin" })).toContain('unknown argument "roles"');
    expect(await callError(ctx, "list_cohorts", { cohortId: "default" })).toContain('unknown argument "cohortId"');
    expect(writes).toHaveLength(0);
  });
  it("exact selectors still work", async () => {
    const { ctx } = makeCtx();
    const r = await call(ctx, "get_user", { id: "u1" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.id).toBe("u1");
  });
});
