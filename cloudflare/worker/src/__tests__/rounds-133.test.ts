/**
 * Round 133: the manual email-verification flip must claim the address
 * it read.
 *
 * PATCH /v1/admin/users/:id/email-verification read the account, refused
 * to verify an account with no address, then stamped (or cleared)
 * email_verified_at unguarded and audited unconditionally. The stamp is
 * the anti-account-jacking guard for Google sign-in linking, and the
 * profile door moves the address and nulls the stamp in one guarded
 * write (rounds 119) — so an address change landing in this route's
 * window was stamped verified by an operator who had only ever vouched
 * for the OLD address:
 *
 * - verify raced by an address change marked the new, unproven address
 *   verified, with an audit naming the old one;
 * - unverify raced by an address change (and a token verification of
 *   the new address) cleared a verification the operator never saw;
 * - a token verification landing in the window was overwritten and
 *   audited as the operator's own flip.
 *
 * The flip is now the claim: one UPDATE guarded on the snapshot (same
 * address, same stamp). Only a landed claim audits; a claim landing
 * nowhere answers user_changed 409, writing nothing. The token-confirm
 * door already guards its stamp on the address (index.ts); this was
 * the one stamp write that did not.
 *
 * No new user-facing strings (the refusal already exists on the admin
 * user-edit door), so no Arabic translation is owed. Webhook
 * dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";

const origin = "https://worker.test";
const log = { requestId: "rounds133", info() {}, warn() {}, error() {} } as any;
const session = {
  sessionId: "rounds133-session",
  user: {
    id: "rounds133-admin", username: "rounds133", display_name: "Rounds133",
    email: null, role: "admin", cohort_id: null, created_at: 0, updated_at: 0,
  },
} as any;

const suffix = crypto.randomUUID();
let userId = "";

async function seed(email: string | null, verifiedAt: number | null) {
  userId = `user-${suffix}-${crypto.randomUUID()}`;
  await env.DB.prepare(
    "INSERT INTO users (id, username, email, email_verified_at, updated_at) VALUES (?, 'amy', ?, ?, 2)",
  ).bind(userId, email, verifiedAt).run();
}

/** PATCH with `race` landing in the window before the route's stamp
 *  write — exactly between its read and its update. */
async function flip(verified: boolean, race: (() => Promise<void>) | null = null) {
  let raced = false;
  const wrap = (stmt: any, sql: string): any => ({
    __stmt: stmt,
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    first: (...a: unknown[]) => stmt.first(...a),
    all: (...a: unknown[]) => stmt.all(...a),
    run: async () => {
      if (race && !raced && /^UPDATE users SET email_verified_at/i.test(sql.trim())) {
        raced = true;
        await race();
      }
      return stmt.run();
    },
  });
  const db = {
    prepare: (sql: string) => wrap((env.DB as any).prepare(sql), sql),
    batch: (stmts: any[]) => (env.DB as any).batch(stmts.map((s) => s.__stmt ?? s)),
  };
  const request = new Request(`${origin}/v1/admin/users/${userId}/email-verification`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ verified }),
  });
  const res = await handleAdmin(
    request, { DB: db, JWT_SECRET: "test-secret" } as any, session,
    new URL(request.url), origin, log, {} as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

const userRow = () =>
  env.DB.prepare("SELECT email, email_verified_at FROM users WHERE id = ?")
    .bind(userId).first<any>();
const flipAudits = async () => {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM admin_audit WHERE action IN ('verify_email', 'unverify_email') AND target_id = ?",
  ).bind(userId).first<any>();
  return Number(row?.n ?? 0);
};

beforeAll(async () => {
  const db = env.DB;
  for (const t of ["users", "user_scopes", "staff_grants", "admin_audit"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(`CREATE TABLE users (
    id TEXT PRIMARY KEY, username TEXT, email TEXT,
    email_verified_at INTEGER, updated_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE user_scopes (
    user_id TEXT, scope TEXT, granted_at INTEGER, granted_by TEXT)`).run();
  await db.prepare(`CREATE TABLE staff_grants (
    id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, role TEXT,
    granted_at INTEGER, granted_by TEXT, revoked_at INTEGER, revoked_by TEXT)`).run();
  await db.prepare(`CREATE TABLE admin_audit (
    id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT,
    detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
});

beforeEach(async () => {
  await seed("old@example.test", null);
});

describe("email-verification flip claims the address it read (round 133)", () => {
  it("verify raced by an address change does not stamp the new address", async () => {
    const res = await flip(true, async () => {
      // The profile door: address moves, stamp nulls, one write.
      await env.DB.prepare(
        "UPDATE users SET email = 'new@example.test', email_verified_at = NULL, updated_at = 3 WHERE id = ?",
      ).bind(userId).run();
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("user_changed");
    const row = await userRow();
    expect(row.email).toBe("new@example.test");
    expect(row.email_verified_at).toBeNull();
    expect(await flipAudits()).toBe(0);
  });

  it("unverify raced by an address change keeps the new verification", async () => {
    await seed("old@example.test", 111);
    const res = await flip(false, async () => {
      await env.DB.prepare(
        "UPDATE users SET email = 'new@example.test', email_verified_at = 222, updated_at = 3 WHERE id = ?",
      ).bind(userId).run();
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("user_changed");
    const row = await userRow();
    expect(row.email).toBe("new@example.test");
    expect(row.email_verified_at).toBe(222);
    expect(await flipAudits()).toBe(0);
  });

  it("a token verification in the window is not overwritten or re-audited", async () => {
    const res = await flip(false, async () => {
      await env.DB.prepare(
        "UPDATE users SET email_verified_at = 333 WHERE id = ?",
      ).bind(userId).run();
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("user_changed");
    expect((await userRow()).email_verified_at).toBe(333);
    expect(await flipAudits()).toBe(0);
  });

  it("an unraced verify still stamps and audits once", async () => {
    const res = await flip(true);
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.emailVerifiedAt).not.toBeNull();
    expect((await userRow()).email_verified_at).toBe(res.json.emailVerifiedAt);
    expect(await flipAudits()).toBe(1);
  });

  it("an unraced unverify still clears and audits once", async () => {
    await seed("old@example.test", 111);
    const res = await flip(false);
    expect(res.status).toBe(200);
    expect(res.json.emailVerifiedAt).toBeNull();
    expect((await userRow()).email_verified_at).toBeNull();
    expect(await flipAudits()).toBe(1);
  });

  it("verifying an account with no address is still refused", async () => {
    await seed(null, null);
    const res = await flip(true);
    expect(res.status).toBe(400);
    expect((await userRow()).email_verified_at).toBeNull();
    expect(await flipAudits()).toBe(0);
  });
});
