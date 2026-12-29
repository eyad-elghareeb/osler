import { describe, it, expect, vi } from "vitest";
import { handleRpc } from "../mcp/rpc";
import { findTool, toolForScope, type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { approveIfParked, approvalIdFrom } from "./mcp-approval-helper";

// The admin-only suite: people, invites, access decisions and publish-batch
// undo. These tests exist for the guards, not the happy path — every one of
// them can fail, and each failure mode is something that would otherwise
// change a real account or a live file.

const CALLER = { id: "user-admin", role: "admin" };

type Stub = {
  ctx: McpCtx;
  audits: Array<{ action: string; target: string | null; detail: any }>;
  writes: Array<{ sql: string; args: unknown[] }>;
  files: Map<string, { bytes: Uint8Array; etag: string }>;
};

function makeCtx(opts: {
  callerRole?: string | null;
  users?: any[];
  userById?: Record<string, any>;
  invites?: any[];
  accessRequests?: any[];
  batch?: any;
  items?: any[];
  changes?: number;
  files?: Array<{ key: string; bytes: Uint8Array; etag: string }>;
  env?: Record<string, unknown>;
  scope?: "admin" | "content_admin" | "student";
  ctxRole?: string;
  callerGrants?: Array<{ cohort_id: string | null; role: string }>;
  memberships?: Record<string, string[]>;
} = {}): Stub {
  const audits: Stub["audits"] = [];
  const writes: Stub["writes"] = [];
  const files = new Map<string, { bytes: Uint8Array; etag: string }>();
  for (const f of opts.files ?? []) files.set(f.key, { bytes: f.bytes, etag: f.etag });
  const changes = opts.changes ?? 1;
  const callerRole = opts.callerRole === undefined ? "admin" : opts.callerRole;

  // A statement is callable with or without bind() — D1 allows .all() directly
  // on a parameterless statement, and two of these tools rely on that.
  const statement = (sql: string, args: unknown[]) => ({
        first: async () => {
          // The membership decision is one CASE statement answering
          // `member` (efficiency 113), and it names both tables, so it
          // is recognised before the plain user read below. The stub's
          // memberships are the live rows; no live row lets the mirror
          // (the user's cohort_id) speak.
          if (/AS member/i.test(sql)) {
            const live = opts.memberships?.[String(args[0])] ?? [];
            const mirror = opts.userById?.[String(args[0])]?.cohort_id;
            return { member: live.includes(String(args[1])) || mirror === args[1] ? 1 : 0 };
          }
          if (/SELECT role FROM users/i.test(sql)) return callerRole === null ? null : { role: callerRole };
          // The role tool reads the user with their scope rows joined in, so the
          // stub has to recognise the qualified form too.
          if (/FROM users (?:u )?WHERE (?:u\.)?id = \?/i.test(sql)) return opts.userById?.[String(args[0])] ?? null;
          if (/COUNT\(\*\) AS n FROM users/i.test(sql)) return { n: (opts.users ?? []).length };
          if (/COUNT\(\*\) AS n FROM sessions/i.test(sql)) return { n: 2 };
          if (/FROM access_requests WHERE id = \? AND status = 'pending'/i.test(sql)) {
            return (opts.accessRequests ?? []).find((r) => r.id === args[0] && r.status === "pending") ?? null;
          }
          if (/FROM content_publish_batches WHERE id = \?/i.test(sql)) return opts.batch && opts.batch.id === args[0] ? opts.batch : null;
          if (/FROM user_cohorts/i.test(sql)) {
            const live = opts.memberships?.[String(args[0])] ?? [];
            return live.some((c) => args.slice(1).includes(c)) ? { ok: 1 } : null;
          }
          return null;
        },
        all: async () => {
          // Efficiency 122 folds: the user page carries its total and
          // the user detail its session count as marker columns.
          if (/__total/i.test(sql) && /FROM users/i.test(sql)) {
            const users = opts.users ?? [];
            return { results: users.length
              ? users.map((u: any) => ({ ...u, __present: 1, __total: users.length }))
              : [{ __present: null, __total: 0 }] };
          }
          if (/__sessions/i.test(sql)) return { results: [{ __present: null, __sessions: 2 }] };
          if (/FROM content_objects/i.test(sql)) return { results: [] };
          if (/FROM invites/i.test(sql)) return { results: opts.invites ?? [] };
          if (/FROM access_requests/i.test(sql)) return { results: opts.accessRequests ?? [] };
          if (/FROM content_publish_batch_items/i.test(sql)) return { results: opts.items ?? [] };
          if (/FROM content_publish_batches/i.test(sql)) return { results: opts.batch ? [opts.batch] : [] };
          if (/FROM staff_grants/i.test(sql)) return { results: opts.callerGrants ?? [] };
          if (/FROM user_cohorts/i.test(sql)) {
            const live = opts.memberships?.[String(args[0])] ?? [];
            return { results: live.includes(String(args[1])) ? [{ left_at: null }] : [] };
          }
          if (/FROM users/i.test(sql)) return { results: opts.users ?? [] };
          return { results: [] };
        },
        run: async () => {
          if (/^\s*(UPDATE|INSERT|DELETE)/i.test(sql)) writes.push({ sql, args });
          return { meta: { changes } };
        },
  });
  const db = {
    prepare: (sql: string) => {
      const stmt: any = statement(sql, []);
      stmt.bind = (...args: unknown[]) => statement(sql, args);
      return stmt;
    },
    // update_user syncs the scope rows in one batch (scope-sync.ts).
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
      const out = [];
      for (const stmt of statements) out.push(await stmt.run());
      return out;
    },
  } as unknown as McpCtx["env"]["DB"];

  const bucket = {
    head: async (key: string) => {
      const f = files.get(key);
      return f ? { etag: f.etag, size: f.bytes.byteLength } : null;
    },
    get: async (key: string) => {
      const f = files.get(key);
      if (!f) return null;
      return { body: {}, size: f.bytes.byteLength, arrayBuffer: async () => f.bytes.slice().buffer };
    },
    put: async (key: string, value: any) => {
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
      files.set(key, { bytes, etag: `new-${key}` });
    },
    delete: async (key: string) => void files.delete(key),
    list: async () => ({ objects: [], truncated: false }),
  };

  const ctx = {
    env: { DB: db, CONTENT: bucket, ...(opts.env ?? {}) } as unknown as McpCtx["env"],
    userId: CALLER.id,
    username: "admin",
    tokenId: "tok-admin",
    scope: opts.scope ?? "admin",
    role: opts.ctxRole,
    log: { info() {}, warn() {}, error() {} },
    audit: async (action: string, target: string | null, detail: any) => void audits.push({ action, target, detail }),
    r2Get: async (key: string) => {
      const f = files.get(key);
      return f ? new TextDecoder().decode(f.bytes) : null;
    },
    r2GetBinary: async (key: string) => files.get(key)?.bytes ?? null,
    r2Put: async (key: string, text: any) => {
      const bytes = typeof text === "string" ? new TextEncoder().encode(text) : new Uint8Array(text);
      files.set(key, { bytes, etag: `new-${key}` });
    },
    r2Delete: async (key: string) => void files.delete(key),
    r2List: async () => ({ keys: [], truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    regenerateManifestScope: async () => ({ manifest: {}, partial: false, staleFolders: [], listingTruncated: false }),
    uuid: () => "uuid-" + Math.random().toString(36).slice(2, 10),
  } as unknown as McpCtx;

  return { ctx, audits, writes, files };
}

async function callRaw(ctx: McpCtx, name: string, args: any = {}) {
  const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return r.result;
}

async function call(ctx: McpCtx, name: string, args: any = {}) {
  const first = await callRaw(ctx, name, args);
  const approvalId = await approveIfParked(ctx, first);
  if (!approvalId) return first;
  return callRaw(ctx, name, { ...args, approvalId });
}

async function callError(ctx: McpCtx, name: string, args: any = {}) {
  const result = await call(ctx, name, args);
  expect(result.isError).toBe(true);
  return String(result.content?.[0]?.text ?? "");
}

describe("admin tools: scope and the role guard", () => {
  it("keeps instance tools admin-only; batch tools reach content_admin scope but grant-gate inside", () => {
    for (const name of ["undo_publish_batch", "list_publish_batches"]) {
      expect(toolForScope(findTool(name)!, "content_admin")).toBe(false);
      expect(toolForScope(findTool(name)!, "admin")).toBe(true);
    }
    // A batch_admin token carries content_admin scope; requireBatchAdmin
    // inside each handler is the gate, so the scope must let it through.
    for (const name of ["list_users", "update_user", "create_invite", "decide_access_request"]) {
      expect(toolForScope(findTool(name)!, "content_admin")).toBe(true);
      expect(toolForScope(findTool(name)!, "student")).toBe(false);
      expect(toolForScope(findTool(name)!, "admin")).toBe(true);
    }
  });

  it("refuses when the caller's role is no longer admin, even with an admin-scoped token", async () => {
    const { ctx, writes } = makeCtx({ callerRole: "content_admin" });
    const msg = await callError(ctx, "update_user", { id: "u1", displayName: "Someone" });
    expect(msg).toContain("no longer holds the admin role");
    expect(writes).toHaveLength(0);
  });

  it("refuses when the caller row is gone entirely", async () => {
    const { ctx } = makeCtx({ callerRole: null });
    expect(await callError(ctx, "list_users", {})).toContain("no longer holds the admin role");
  });
});

describe("update_user", () => {
  const target = { id: "u1", username: "sara", display_name: "Sara", role: "student", email: "s@x.com", cohort_id: "default", created_at: 1, updated_at: 2 };

  it("refuses to grant admin", async () => {
    const { ctx, writes } = makeCtx({ userById: { u1: target } });
    const msg = await callError(ctx, "update_user", { id: "u1", role: "admin" });
    expect(msg).toContain("cannot grant the admin role");
    expect(writes).toHaveLength(0);
  });

  it("refuses to change the role of an existing admin", async () => {
    const { ctx } = makeCtx({ userById: { u1: { ...target, role: "admin" } } });
    expect(await callError(ctx, "update_user", { id: "u1", role: "student" })).toContain("managed in the panel");
  });

  it("refuses to change the caller's own role", async () => {
    const { ctx } = makeCtx({ userById: { [CALLER.id]: { ...target, id: CALLER.id, role: "admin" } } });
    // The admin-role refusal fires first for an admin target; use a content_admin target id equal to the caller.
    const own = makeCtx({ userById: { [CALLER.id]: { ...target, id: CALLER.id, role: "content_admin" } } });
    expect(await callError(own.ctx, "update_user", { id: CALLER.id, role: "student" })).toContain("cannot change your own role");
    expect(await callError(ctx, "update_user", { id: CALLER.id, role: "student" })).toContain("managed in the panel");
  });

  it("promotes a student to content_admin and audits from → to", async () => {
    const { ctx, writes, audits } = makeCtx({ userById: { u1: target } });
    const r = await call(ctx, "update_user", { id: "u1", role: "content_admin" });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.changed.role).toBe(true);
    expect(writes.some((w) => /UPDATE users/i.test(w.sql))).toBe(true);
    const audit = audits.find((a) => a.action === "mcp_change_role");
    expect(audit?.detail).toMatchObject({ from: "student", to: "content_admin" });
  });

  it("moves an account's cohort and reports it unchanged when nothing differs", async () => {
    const { ctx } = makeCtx({ userById: { u1: target } });
    const moved = await call(ctx, "update_user", { id: "u1", cohortId: "cohort-b" });
    expect(moved.structuredContent.changed.cohortId).toBe(true);
    const same = await call(ctx, "update_user", { id: "u1", displayName: "Sara", cohortId: "default" });
    expect(same.structuredContent.unchanged).toBe(true);
  });

  it("rejects a cohort id that is too long instead of truncating it", async () => {
    const { ctx } = makeCtx({ userById: { u1: target } });
    expect(await callError(ctx, "update_user", { id: "u1", cohortId: "x".repeat(81) })).toContain("1-80 characters");
  });
});

describe("revoke_user_sessions", () => {
  it("revokes sessions and refresh tokens and reports the counts", async () => {
    const { ctx, writes } = makeCtx({ userById: { u1: { id: "u1", username: "sara" } } });
    const r = await call(ctx, "revoke_user_sessions", { id: "u1" });
    expect(r.structuredContent.sessionsRevoked).toBe(1);
    expect(writes.filter((w) => /UPDATE (sessions|refresh_tokens)/i.test(w.sql))).toHaveLength(2);
  });
});

describe("invites", () => {
  it("returns a code once and stores only its hash", async () => {
    const { ctx, writes } = makeCtx();
    const r = await call(ctx, "create_invite", { cohortId: "cohort-b", maxUses: 3, expiresInDays: 7 });
    expect(r.structuredContent.code).toMatch(/^[A-Z0-9-]+$/i);
    const insert = writes.find((w) => /INSERT INTO invites/i.test(w.sql))!;
    expect(insert.args).not.toContain(r.structuredContent.code);
    expect(String(insert.args[1]).length).toBeGreaterThan(20);
    expect(r.structuredContent.note).toContain("only time");
  });

  it("absent cohort defaults to the workspace batch, so a batch_admin can mint", async () => {
    const { ctx, writes } = makeCtx({
      scope: "content_admin",
      ctxRole: "student",
      callerRole: "student",
      callerGrants: [{ cohort_id: "batch-61", role: "batch_admin" }],
      env: { COHORT: "batch-61", WORKSPACE_EXPLICIT: true, WORKSPACE_NAMED: true },
    });
    const r = await call(ctx, "create_invite", { maxUses: 2 });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.cohortId).toBe("batch-61");
    const insert = writes.find((w) => /INSERT INTO invites/i.test(w.sql))!;
    expect(insert.args).toContain("batch-61");
    expect(insert.args).not.toContain("default");
  });

  it("refuses a use count outside 1-500", async () => {
    const { ctx } = makeCtx();
    expect(await callError(ctx, "create_invite", { maxUses: 501 })).toContain("between 1 and 500");
  });

  it("marks an invite usable only while it is unrevoked, unexhausted and unexpired", async () => {
    const future = Date.now() + 86_400_000;
    const { ctx } = makeCtx({
      invites: [
        { id: "i1", code_hint: "AAAA", cohort_id: "default", note: null, max_uses: 2, uses: 0, expires_at: future, revoked_at: null, created_by: "u", created_at: 1 },
        { id: "i2", code_hint: "BBBB", cohort_id: "default", note: null, max_uses: 1, uses: 1, expires_at: future, revoked_at: null, created_by: "u", created_at: 1 },
        { id: "i3", code_hint: "CCCC", cohort_id: "default", note: null, max_uses: 5, uses: 0, expires_at: 1, revoked_at: null, created_by: "u", created_at: 1 },
        { id: "i4", code_hint: "DDDD", cohort_id: "default", note: null, max_uses: 5, uses: 0, expires_at: future, revoked_at: 2, created_by: "u", created_at: 1 },
      ],
    });
    const r = await call(ctx, "list_invites", {});
    const usable = r.structuredContent.invites.map((i: any) => [i.id, i.usable]);
    expect(usable).toEqual([["i1", true], ["i2", false], ["i3", false], ["i4", false]]);
  });

  it("turns revoking an unknown or already-revoked invite into an error", async () => {
    const { ctx } = makeCtx({ changes: 0 });
    expect(await callError(ctx, "revoke_invite", { id: "nope" })).toContain("already revoked");
  });
});

describe("access requests", () => {
  it("denies a pending request", async () => {
    const { ctx, audits } = makeCtx({ accessRequests: [{ id: "r1", email: "a@b.c", status: "pending" }] });
    const r = await call(ctx, "decide_access_request", { id: "r1", decision: "deny" });
    expect(r.structuredContent.decision).toBe("deny");
    expect(audits.some((a) => a.action === "mcp_deny_access_request")).toBe(true);
  });

  it("approving mints a single-use invite and returns the code once", async () => {
    const { ctx, writes } = makeCtx({ accessRequests: [{ id: "r1", email: "a@b.c", status: "pending" }] });
    const r = await call(ctx, "decide_access_request", { id: "r1", decision: "approve" });
    expect(r.structuredContent.code).toBeTruthy();
    const insert = writes.find((w) => /INSERT INTO invites/i.test(w.sql))!;
    expect(insert.args).not.toContain(r.structuredContent.code);
    // Single use is a literal in the approve path's SQL, not an argument;
    // cohort/semester are bound (the approver's batch, never hard-coded).
    expect(insert.sql).toMatch(/semester_id/);
    expect(insert.sql).toMatch(/\?, 1, 0, NULL, NULL/);
    expect(insert.args).toContain("default");
  });

  it("refuses a request that is no longer pending instead of minting a second code", async () => {
    const { ctx, writes } = makeCtx({ accessRequests: [{ id: "r1", email: "a@b.c", status: "approved" }] });
    const msg = await callError(ctx, "decide_access_request", { id: "r1", decision: "approve" });
    expect(msg).toContain("No pending request");
    expect(writes.filter((w) => /INSERT INTO invites/i.test(w.sql))).toHaveLength(0);
  });
});

describe("undo_publish_batch", () => {
  const BATCH = { id: "b1", actor_id: "u", created_at: 1, files: 3, published: 3, failed: 0, status: "open", undone_at: null };
  const items = [
    // overwrote a file that still has a backup → restore
    { dst_key: "content-files/qbank/a/questions.json", staged_key: "content-staging/a.json", status: "published", prior_etag: "old", new_etag: "new-a", backup_key: "content-batch-backup/b1/qbank/a/questions.json", created_at: 1 },
    // created a file that is untouched → delete
    { dst_key: "content-files/qbank/b/questions.json", staged_key: "content-staging/b.json", status: "published", prior_etag: null, new_etag: "new-b", backup_key: null, created_at: 1 },
    // changed since the batch → conflict, left alone
    { dst_key: "content-files/qbank/c/questions.json", staged_key: "content-staging/c.json", status: "published", prior_etag: "old", new_etag: "new-c", backup_key: "content-batch-backup/b1/qbank/c/questions.json", created_at: 1 },
  ];
  const files = [
    { key: "content-files/qbank/a/questions.json", bytes: new TextEncoder().encode("current-a"), etag: "new-a" },
    { key: "content-files/qbank/b/questions.json", bytes: new TextEncoder().encode("current-b"), etag: "new-b" },
    { key: "content-files/qbank/c/questions.json", bytes: new TextEncoder().encode("changed"), etag: "someone-else" },
    { key: "content-batch-backup/b1/qbank/a/questions.json", bytes: new TextEncoder().encode("previous-a"), etag: "backup-a" },
    { key: "content-batch-backup/b1/qbank/c/questions.json", bytes: new TextEncoder().encode("previous-c"), etag: "backup-c" },
  ];

  it("returns the plan first and writes nothing", async () => {
    const { ctx, files: store, writes } = makeCtx({ batch: BATCH, items, files });
    const r = await callRaw(ctx, "undo_publish_batch", { batchId: "b1" });
    expect(r.isError).toBe(true); // the approval refusal is an isError result
    const text = String(r.content[0].text);
    expect(text).toContain("restore 1 file(s)");
    expect(text).toContain("delete 1 file(s)");
    expect(text).toContain("1 conflict(s)");
    expect(text).toContain("HUMAN APPROVAL REQUIRED");
    // Nothing moved: the conflict file is intact, the created file still exists.
    expect(store.get("content-files/qbank/c/questions.json")?.bytes).toBeDefined();
    expect(store.has("content-files/qbank/b/questions.json")).toBe(true);
    expect(writes.filter((w) => /content_publish_batch_items/i.test(w.sql))).toHaveLength(0);
  });

  it("applies the plan after human approval: restores, deletes, leaves the conflict, closes the batch", async () => {
    const { ctx, files: store, writes, audits } = makeCtx({ batch: BATCH, items, files });
    const first = await callRaw(ctx, "undo_publish_batch", { batchId: "b1" });
    const approvalId = approvalIdFrom(String(first.content[0].text))!;
    await approveIfParked(ctx, first);
    const r = await callRaw(ctx, "undo_publish_batch", { batchId: "b1", approvalId });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.restored).toEqual(["content-files/qbank/a/questions.json"]);
    expect(r.structuredContent.deleted).toEqual(["content-files/qbank/b/questions.json"]);
    expect(r.structuredContent.conflicts[0]).toMatchObject({ reason: "changed_since_batch" });
    expect(new TextDecoder().decode(store.get("content-files/qbank/a/questions.json")!.bytes)).toBe("previous-a");
    expect(store.has("content-batch-backup/b1/qbank/a/questions.json")).toBe(false);
    expect(store.has("content-files/qbank/b/questions.json")).toBe(false);
    expect(new TextDecoder().decode(store.get("content-files/qbank/c/questions.json")!.bytes)).toBe("changed");
    expect(writes.some((w) => /UPDATE content_publish_batches SET status = 'undone'/i.test(w.sql))).toBe(true);
    expect(audits.find((a) => a.action === "mcp_undo_publish_batch")?.detail).toMatchObject({ restored: 1, deleted: 1, conflicts: 1 });
  });

  it("confirm/continueToken authorize nothing", async () => {
    const { ctx } = makeCtx({ batch: BATCH, items, files });
    const parked = await callRaw(ctx, "undo_publish_batch", { batchId: "b1", confirm: true, continueToken: "wrong" });
    expect(String(parked.content[0].text)).toContain("HUMAN APPROVAL REQUIRED");
    // Bogus/retargeted approvalId negatives run against real D1 in
    // mcp-ops-approvals.test.ts; this stub answers changes=1 for any
    // UPDATE, so it cannot tell a bogus id from a real one.
  });

  it("refuses an already-undone batch and a managed-only instance", async () => {
    const done = makeCtx({ batch: { ...BATCH, status: "undone" }, items, files });
    expect(await callError(done.ctx, "undo_publish_batch", { batchId: "b1" })).toContain("already undone");
    const managed = makeCtx({ batch: BATCH, items, files, env: { CONTENT_ONLY_MANAGED: "true" } });
    expect(await callError(managed.ctx, "undo_publish_batch", { batchId: "b1" })).toContain("managed-only");
  });

  it("lists a batch's files with what an undo would need to know", async () => {
    const { ctx } = makeCtx({ batch: BATCH, items });
    const r = await call(ctx, "list_publish_batches", { batchId: "b1" });
    expect(r.structuredContent.items[0]).toMatchObject({ hasBackup: true, status: "published" });
    expect(r.structuredContent.items[1].hasBackup).toBe(false);
  });
});

describe("list_users", () => {
  it("filters by role and pages", async () => {
    const rows = [{ id: "u1", username: "sara", display_name: "Sara", role: "student", email: null, cohort_id: "default", created_at: 1, updated_at: 2 }];
    const { ctx } = makeCtx({ users: rows });
    const r = await call(ctx, "list_users", { role: "student", limit: 10 });
    expect(r.structuredContent.users[0]).toMatchObject({ username: "sara", role: "student" });
    expect(r.structuredContent.total).toBe(1);
    expect(r.structuredContent.limit).toBe(10);
  });
});

describe("grant_staff membership boundary", () => {
  // A batch_admin token: content_admin scope, student legacy role, one
  // batch_admin grant on b1. The grant alone opens b1 to its holder, so
  // appointing a non-member would bypass the membership checklist.
  const batchAdmin = (extra: Parameters<typeof makeCtx>[0] = {}) => makeCtx({
    scope: "content_admin",
    ctxRole: "student",
    callerGrants: [{ cohort_id: "b1", role: "batch_admin" }],
    ...extra,
  });
  const member = { id: "u-in", username: "in", display_name: "In", role: "student", cohort_id: "b1" };
  const outsider = { id: "u-out", username: "out", display_name: "Out", role: "student", cohort_id: "b2" };

  it("refuses a grant to an account that is not a member of the batch", async () => {
    const { ctx, writes } = batchAdmin({ userById: { "u-out": outsider }, memberships: { "u-out": ["b2"] } });
    const msg = await callError(ctx, "grant_staff", { userId: "u-out", role: "content_admin", cohortId: "b1" });
    expect(msg).toContain("not a member of this batch");
    expect(writes.some((w) => /INSERT INTO staff_grants/i.test(w.sql))).toBe(false);
  });

  it("grants a member of the batch", async () => {
    const { ctx, writes } = batchAdmin({ userById: { "u-in": member }, memberships: { "u-in": ["b1"] } });
    const r = await call(ctx, "grant_staff", { userId: "u-in", role: "content_admin", cohortId: "b1" });
    expect(r.isError).toBeUndefined();
    expect(writes.some((w) => /INSERT INTO staff_grants/i.test(w.sql))).toBe(true);
  });

  it("update_user grants in a batch the target belongs to, not the actor's first", async () => {
    const { ctx } = makeCtx({
      scope: "content_admin",
      ctxRole: "student",
      callerGrants: [{ cohort_id: "b1", role: "batch_admin" }, { cohort_id: "b2", role: "batch_admin" }],
      userById: { "u-out": outsider },
      memberships: { "u-out": ["b2"] },
    });
    const r = await call(ctx, "update_user", { id: "u-out", role: "content_admin" });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.granted).toEqual({ role: "content_admin", cohortId: "b2", semesterId: null });
  });
});
