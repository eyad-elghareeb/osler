/**
 * Round 117: a user edit must land on the account it read.
 *
 * Both user-edit doors (panel PATCH /v1/admin/users/:id and MCP
 * update_user) fill every absent field from the row they read — absent
 * role keeps the effective tier, absent displayName keeps the name,
 * absent cohortId keeps the cohort — then wrote all of it back with a
 * bare UPDATE ... WHERE id = ?, re-inserted/deleted the scope row and
 * re-synced the staff grant from that snapshot. An edit landing
 * between the read and the write was overwritten by the stale
 * snapshot: a name-only panel PATCH racing another admin demoting an
 * admin re-promoted them (and re-granted the staff row, audited as
 * the stale admin's change_role); a name-only edit racing a
 * content_admin scope removal re-inserted the scope; an MCP rename
 * racing a promotion to admin demoted the new admin back to student.
 *
 * The write is now guarded on the snapshot it read (stored role,
 * display name, cohort, updated_at, and whether the content_admin
 * scope row existed); a row that moved under it changes zero rows
 * and the edit refuses (409 / ToolError) with nothing written, no
 * scope row touched, no grant synced, no audit.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { findTool, type McpCtx } from "../mcp/tools";

const origin = "https://worker.test";
const log = { requestId: "r117", info() {}, warn() {}, error() {} } as any;
const session = { user: { id: "admin-1", username: "admin-1", role: "admin" } } as any;
const TARGET = "user-117";

beforeEach(async () => {
  for (const t of ["users", "user_scopes", "admin_audit", "staff_grants", "user_cohorts", "cohorts"]) {
    await env.DB.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await env.DB.prepare(
    `CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT,
       email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER,
       has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`,
  ).run();
  await env.DB.prepare(
    `CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL,
       granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`,
  ).run();
  await env.DB.prepare(
    `CREATE TABLE admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT,
       detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`,
  ).run();
  await env.DB.prepare(
    "INSERT INTO users (id, username, display_name, role, cohort_id, created_at, updated_at) VALUES (?, 'admin-1', 'Root', 'admin', 'default', 1000, 1000)",
  ).bind("admin-1").run();
});

async function seedTarget(role: string, scope: boolean) {
  await env.DB.prepare(
    "INSERT INTO users (id, username, display_name, role, cohort_id, created_at, updated_at) VALUES (?, 'target', 'Target', ?, 'default', 1000, 1000)",
  ).bind(TARGET, role).run();
  if (scope) {
    await env.DB.prepare(
      "INSERT INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES (?, 'content_admin', 1000, 'admin-1')",
    ).bind(TARGET).run();
  }
}

/** Real D1, except the first UPDATE users run first lets the racing
 *  edit land — the exact interleaving the guard has to survive. */
function racedDb(race: () => Promise<void>) {
  let raced = false;
  const wrap = (stmt: any, sql: string): any => ({
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    first: (...a: unknown[]) => stmt.first(...a),
    all: (...a: unknown[]) => stmt.all(...a),
    run: async () => {
      if (!raced && /^UPDATE users SET /i.test(sql)) {
        raced = true;
        await race();
      }
      return stmt.run();
    },
  });
  return {
    prepare: (sql: string) => wrap(env.DB.prepare(sql), sql),
    batch: (stmts: unknown[]) => (env.DB as any).batch(stmts),
  } as any;
}

async function panelPatch(body: unknown, db: unknown) {
  const url = new URL(`${origin}/v1/admin/users/${TARGET}`);
  const res = await handleAdmin(
    new Request(url.toString(), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { DB: db } as any,
    session, url, origin, log, { waitUntil() {} } as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

const targetRow = () =>
  env.DB.prepare("SELECT role, display_name, cohort_id, updated_at FROM users WHERE id = ?").bind(TARGET).first<any>();
const scopeRow = () =>
  env.DB.prepare("SELECT scope FROM user_scopes WHERE user_id = ?").bind(TARGET).first<any>();
const auditActions = async () =>
  ((await env.DB.prepare("SELECT action FROM admin_audit").all<any>()).results ?? []).map((r: any) => r.action);

describe("panel user PATCH must land on the account it read", () => {
  it("a name-only edit racing an admin demotion does not re-promote", async () => {
    await seedTarget("admin", false);
    const db = racedDb(async () => {
      await env.DB.prepare("UPDATE users SET role = 'student', updated_at = 2000 WHERE id = ?").bind(TARGET).run();
    });
    const res = await panelPatch({ displayName: "Renamed" }, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("user_changed");
    const row = await targetRow();
    expect(row.role).toBe("student");
    expect(row.display_name).toBe("Target");
    expect(await auditActions()).not.toContain("change_role");
  });

  it("a name-only edit racing a content_admin scope removal does not re-grant it", async () => {
    await seedTarget("student", true);
    // The scope row alone moves: stored role, name, cohort and even
    // updated_at all stay exactly as read.
    const db = racedDb(async () => {
      await env.DB.prepare("DELETE FROM user_scopes WHERE user_id = ?").bind(TARGET).run();
    });
    const res = await panelPatch({ displayName: "Renamed" }, db);
    expect(res.status).toBe(409);
    expect((await targetRow()).display_name).toBe("Target");
    expect(await scopeRow()).toBeNull();
    expect(await auditActions()).not.toContain("change_role");
  });

  it("a name-only edit racing a cohort move does not move them back", async () => {
    await seedTarget("student", false);
    const db = racedDb(async () => {
      await env.DB.prepare("UPDATE users SET cohort_id = 'batch-62', updated_at = 2000 WHERE id = ?").bind(TARGET).run();
    });
    const res = await panelPatch({ displayName: "Renamed" }, db);
    expect(res.status).toBe(409);
    expect((await targetRow()).cohort_id).toBe("batch-62");
    expect((await targetRow()).display_name).toBe("Target");
  });

  it("an unraced name-only edit still lands and keeps the content_admin tier", async () => {
    await seedTarget("student", true);
    const res = await panelPatch({ displayName: "Renamed" }, env.DB);
    expect(res.status).toBe(200);
    expect(res.json.displayName).toBe("Renamed");
    expect(res.json.role).toBe("content_admin");
    expect((await scopeRow())?.scope).toBe("content_admin");
  });

  it("an unraced explicit demotion still lands", async () => {
    await seedTarget("admin", false);
    const res = await panelPatch({ role: "student" }, env.DB);
    expect(res.status).toBe(200);
    expect((await targetRow()).role).toBe("student");
  });
});

describe("MCP update_user must land on the account it read", () => {
  function mcpCtx(db: unknown, audits: string[]): McpCtx {
    return {
      env: { DB: db, CONTENT: {} },
      userId: "admin-1",
      username: "admin-1",
      tokenId: "tok-117",
      scope: "admin",
      log: { info() {}, warn() {}, error() {} },
      audit: async (action: string) => void audits.push(action),
      r2Get: async () => null,
      uuid: () => crypto.randomUUID(),
    } as unknown as McpCtx;
  }

  it("a rename racing a promotion to admin does not demote the new admin", async () => {
    await seedTarget("student", false);
    const audits: string[] = [];
    const db = racedDb(async () => {
      await env.DB.prepare("UPDATE users SET role = 'admin', updated_at = 2000 WHERE id = ?").bind(TARGET).run();
    });
    await expect(
      findTool("update_user")!.run(mcpCtx(db, audits), { id: TARGET, displayName: "Renamed" }),
    ).rejects.toThrow(/changed since/);
    const row = await targetRow();
    expect(row.role).toBe("admin");
    expect(row.display_name).toBe("Target");
    expect(audits).not.toContain("mcp_change_role");
  });

  it("a rename racing a content_admin scope removal does not re-grant it", async () => {
    await seedTarget("student", true);
    const audits: string[] = [];
    const db = racedDb(async () => {
      await env.DB.prepare("DELETE FROM user_scopes WHERE user_id = ?").bind(TARGET).run();
    });
    await expect(
      findTool("update_user")!.run(mcpCtx(db, audits), { id: TARGET, displayName: "Renamed" }),
    ).rejects.toThrow(/changed since/);
    expect(await scopeRow()).toBeNull();
    expect((await targetRow()).display_name).toBe("Target");
    expect(audits).not.toContain("mcp_change_role");
  });

  it("an unraced rename still lands and keeps the tier", async () => {
    await seedTarget("student", true);
    const audits: string[] = [];
    const out: any = await findTool("update_user")!.run(mcpCtx(env.DB, audits), { id: TARGET, displayName: "Renamed" });
    expect(out.ok).toBe(true);
    expect((await targetRow()).display_name).toBe("Renamed");
    expect((await scopeRow())?.scope).toBe("content_admin");
  });
});
