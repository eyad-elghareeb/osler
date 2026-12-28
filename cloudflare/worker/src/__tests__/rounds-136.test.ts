/**
 * Round 136: a staff-grant revoke must claim the grant it read.
 *
 * Both revoke doors — DELETE /v1/admin/staff-grants/:id and the MCP
 * revoke_staff_grant tool — read the live grant, checked the caller's
 * reach against it, then ran a guarded UPDATE (revoked_at IS NULL) and
 * ignored its row count, auditing and answering ok unconditionally.
 * The guard already stopped a second revoke from moving revoked_at;
 * what it did not stop was the second caller being told the revoke
 * was theirs, with a second audit row attributing a staff-power
 * removal to an admin who removed nothing. Every neighbouring revoke
 * (invite, entitlement, api token, session) already claims its row
 * this way; staff grants were the pair that did not.
 *
 * The revoke is now the claim: only a landed UPDATE audits and
 * answers ok; one landing nowhere answers the same not-found refusal
 * a grant read already-revoked gets, writing nothing. No new
 * user-facing strings, so no Arabic translation is owed. Webhook
 * dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { ledgerFrom } from "../backfill-scope";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";

const origin = "https://worker.test";
const log = { requestId: "rounds136", info() {}, warn() {}, error() {} } as any;
const session = {
  sessionId: "rounds136-session",
  user: {
    id: "rounds136-admin", username: "rounds136", display_name: "Rounds136",
    email: null, role: "admin", cohort_id: null, created_at: 0, updated_at: 0,
  },
} as any;

const suffix = crypto.randomUUID();
let grantId = "";

async function seed() {
  grantId = `grant-${suffix}-${crypto.randomUUID()}`;
  await env.DB.prepare(
    "INSERT INTO staff_grants (id, user_id, cohort_id, role, granted_at, revoked_at, revoked_by) VALUES (?, 'teacher-1', 'default', 'content_admin', 1, NULL, NULL)",
  ).bind(grantId).run();
}

/** The racing revoke: another admin lands it in the window between
 *  this door's read and its UPDATE. */
async function racingRevoke() {
  await env.DB.prepare(
    "UPDATE staff_grants SET revoked_at = 99, revoked_by = 'other-admin' WHERE id = ? AND revoked_at IS NULL",
  ).bind(grantId).run();
}

/** Wrap env.DB so `race` lands just before the revoke UPDATE runs. */
function racedDb(race: (() => Promise<void>) | null) {
  let raced = false;
  const wrap = (stmt: any, sql: string): any => ({
    __stmt: stmt,
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    first: (...a: unknown[]) => stmt.first(...a),
    all: (...a: unknown[]) => stmt.all(...a),
    run: async () => {
      if (race && !raced && /^UPDATE staff_grants SET revoked_at = \?, revoked_by = \? WHERE id = \?/.test(sql)) {
        raced = true;
        await race();
      }
      return stmt.run();
    },
  });
  return {
    prepare: (sql: string) => wrap((env.DB as any).prepare(sql), sql),
    batch: (stmts: any[]) => (env.DB as any).batch(stmts.map((s) => s.__stmt ?? s)),
  };
}

async function panelRevoke(race: (() => Promise<void>) | null = null) {
  const request = new Request(`${origin}/v1/admin/staff-grants/${grantId}`, { method: "DELETE" });
  const res = await handleAdmin(
    request, { DB: racedDb(race), JWT_SECRET: "test-secret" } as any, session,
    new URL(request.url), origin, log, {} as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

async function mcpRevoke(race: (() => Promise<void>) | null = null) {
  let audits = 0;
  const ctx = {
    env: { DB: racedDb(race), CONTENT: { head: async () => null, get: async () => null, put: async () => {}, delete: async () => {}, list: async () => ({ objects: [], truncated: false }) } },
    userId: "rounds136-admin", username: "rounds136", tokenId: "tok", scope: "admin", role: "admin",
    log: { info() {}, warn() {}, error() {} },
    audit: async () => { audits += 1; },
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
  const r: any = await handleRpc(ctx, {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "revoke_staff_grant", arguments: { id: grantId } },
  });
  return { result: r.result, audits: () => audits };
}

const grantRow = () =>
  env.DB.prepare("SELECT revoked_at, revoked_by FROM staff_grants WHERE id = ?")
    .bind(grantId).first<any>();
const panelAudits = async () => {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'revoke_staff' AND target_id = 'teacher-1'",
  ).first<any>();
  return Number(row?.n ?? 0);
};

beforeAll(async () => {
  const db = env.DB;
  for (const t of ["users", "user_scopes", "staff_grants", "admin_audit"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(`CREATE TABLE users (
    id TEXT PRIMARY KEY, username TEXT, display_name TEXT, email TEXT,
    role TEXT, cohort_id TEXT, created_at INTEGER, updated_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE user_scopes (
    user_id TEXT, scope TEXT, granted_at INTEGER, granted_by TEXT)`).run();
  await db.prepare(`CREATE TABLE staff_grants (
    id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, role TEXT,
    granted_by TEXT, granted_at INTEGER, note TEXT,
    revoked_at INTEGER, revoked_by TEXT)`).run();
  await db.prepare(`CREATE TABLE admin_audit (
    id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT,
    detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
});

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM admin_audit").run();
  await seed();
});

describe("staff-grant revoke claims the grant it read (round 136)", () => {
  it("panel: a racing revoke answers not-found, not ok with a second audit", async () => {
    const res = await panelRevoke(racingRevoke);
    expect(res.status).toBe(404);
    expect(res.json.code).toBe("grant_unknown");
    const row = await grantRow();
    expect(row.revoked_at).toBe(99);
    expect(row.revoked_by).toBe("other-admin");
    expect(await panelAudits()).toBe(0);
  });

  it("panel: an unraced revoke still revokes and audits once", async () => {
    const res = await panelRevoke();
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    const row = await grantRow();
    expect(row.revoked_at).not.toBeNull();
    expect(row.revoked_by).toBe("rounds136-admin");
    expect(await panelAudits()).toBe(1);
  });

  it("panel: revoking an unknown grant is still refused", async () => {
    grantId = `grant-${suffix}-missing`;
    const res = await panelRevoke();
    expect(res.status).toBe(404);
    expect(res.json.code).toBe("grant_unknown");
    expect(await panelAudits()).toBe(0);
  });

  it("mcp: a racing revoke is refused, not ok with a second audit", async () => {
    const { result, audits } = await mcpRevoke(racingRevoke);
    expect(result.isError).toBe(true);
    expect(String(result.content?.[0]?.text ?? "")).toContain("No such grant");
    const row = await grantRow();
    expect(row.revoked_at).toBe(99);
    expect(row.revoked_by).toBe("other-admin");
    expect(audits()).toBe(0);
  });

  it("mcp: an unraced revoke still revokes and audits once", async () => {
    const { result, audits } = await mcpRevoke();
    expect(result.isError).toBeFalsy();
    const row = await grantRow();
    expect(row.revoked_at).not.toBeNull();
    expect(row.revoked_by).toBe("rounds136-admin");
    expect(audits()).toBe(1);
  });
});
