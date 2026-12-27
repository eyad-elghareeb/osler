/**
 * Round 119: a profile save must land on the account it read.
 *
 * PATCH /v1/account fills every absent field from the session snapshot
 * (absent displayName keeps the name, absent email keeps the address,
 * and email_verified_at is carried over from that same snapshot), then
 * wrote all of it back with a bare UPDATE ... WHERE id = ?. An edit
 * landing between the session read and the write was overwritten by
 * the stale snapshot:
 *
 * - a name-only save racing an address move (which cleared
 *   verification, as a moved address must) restored the old address
 *   AND its verified stamp, answering ok — the move undone with no
 *   password/code proof, because against its own snapshot the stale
 *   save never "changed" the email;
 * - a name-only save racing an admin un-verifying the address
 *   re-verified it;
 * - a save racing an account delete wrote zero rows and still
 *   answered 200 with the snapshot as the payload.
 *
 * The write is now guarded on the snapshot it read (display name,
 * email, email_verified_at and updated_at); a row that moved under it
 * answers 409 account_changed and writes nothing — in particular the
 * address-change side effects (notices, session revocation, token
 * revocation, verify mail) never run for a refused save.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import worker from "../index";
import { issueLoginCode } from "../login-codes";
import { adoptCohortSchema, backfillCohortScope } from "./helpers/schema";

const db = () => (env as any).DB as D1Database;
const ctx = { waitUntil: () => undefined } as any;
const routeEnv = {
  ...env,
  JWT_SECRET: "rounds-119-test-secret",
  ALLOWED_ORIGIN: "http://localhost:3000",
} as any;

beforeEach(async () => {
  for (const t of ["login_codes", "users", "sessions", "refresh_tokens", "auth_identities"]) {
    await db().prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db().prepare(
    `CREATE TABLE users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      email TEXT COLLATE NOCASE UNIQUE, display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL, password_salt TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'student', created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, has_password INTEGER NOT NULL DEFAULT 1,
      email_verified_at INTEGER)`,
  ).run();
  await db().prepare(
    `CREATE TABLE login_codes (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purpose TEXT NOT NULL
        CHECK (purpose IN ('login', 'verify_address')),
      code_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL)`,
  ).run();
  await db().prepare(
    `CREATE TABLE sessions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER,
      user_agent TEXT, last_seen_at INTEGER)`,
  ).run();
  await db().prepare(
    `CREATE TABLE auth_identities (
      provider TEXT NOT NULL, provider_subject TEXT NOT NULL, user_id TEXT NOT NULL,
      provider_email TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (provider, provider_subject))`,
  ).run();
  await db().prepare(
    `CREATE TABLE refresh_tokens (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      session_id TEXT, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
      revoked_at INTEGER, user_agent TEXT, last_used_at INTEGER NOT NULL DEFAULT 0)`,
  ).run();
  await adoptCohortSchema(db());
  await db()
    .prepare(
      `INSERT INTO users (id, username, email, display_name, password_hash, password_salt,
         created_at, updated_at, has_password, email_verified_at, cohort_id)
       VALUES ('u1', 'user-u1', 'known@example.com', 'User u1', 'h', 's', 1, 1, 1, 500, 'default')`,
    )
    .run();
  await backfillCohortScope(db());
});

/** A real session, obtained the way a person would: spending a login code. */
async function sessionToken(): Promise<string> {
  const issued = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: Date.now() });
  const res = await worker.fetch(
    new Request("https://school.example/v1/auth/code/verify", {
      method: "POST",
      headers: { Origin: "http://localhost:3000", "content-type": "application/json" },
      body: JSON.stringify({ email: "known@example.com", code: (issued as { code: string }).code }),
    }),
    routeEnv,
    ctx,
  );
  const body = (await res.json()) as { token?: string };
  expect(body.token).toBeTruthy();
  return body.token as string;
}

/** Real D1, except the profile UPDATE first lets the racing edit land —
 *  the exact interleaving the guard must survive. The save answers via
 *  UPDATE ... RETURNING, so the race hooks first(), not run(). */
function racedDb(race: () => Promise<void>) {
  let raced = false;
  const wrap = (stmt: any, sql: string): any => ({
    __stmt: stmt,
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    first: async (...a: unknown[]) => {
      if (!raced && /^UPDATE users SET display_name = \?/i.test(sql.trim())) {
        raced = true;
        await race();
      }
      return stmt.first(...a);
    },
    all: (...a: unknown[]) => stmt.all(...a),
    run: (...a: unknown[]) => stmt.run(...a),
    raw: (...a: unknown[]) => stmt.raw(...a),
  });
  return {
    prepare: (sql: string) => wrap(db().prepare(sql), sql),
    batch: (stmts: any[]) => (db() as any).batch(stmts.map((s) => s.__stmt ?? s)),
  } as any;
}

async function patchAccount(body: unknown, token: string, dbOverride?: unknown) {
  const res = await worker.fetch(
    new Request("https://school.example/v1/account", {
      method: "PATCH",
      headers: {
        Origin: "http://localhost:3000",
        "content-type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    }),
    dbOverride ? { ...routeEnv, DB: dbOverride } : routeEnv,
    ctx,
  );
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}

const userRow = () =>
  db().prepare("SELECT display_name, email, email_verified_at FROM users WHERE id = 'u1'").first<any>();

describe("profile save must land on the account it read", () => {
  it("a name-only save racing an address move does not restore the old verified address", async () => {
    const token = await sessionToken();
    const raced = racedDb(async () => {
      await db()
        .prepare("UPDATE users SET email = 'moved@example.com', email_verified_at = NULL, updated_at = 2000 WHERE id = 'u1'")
        .run();
    });
    const res = await patchAccount({ displayName: "Renamed" }, token, raced);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("account_changed");
    const row = await userRow();
    expect(row.email).toBe("moved@example.com");
    expect(row.email_verified_at).toBeNull();
    expect(row.display_name).toBe("User u1");
  });

  it("a name-only save racing an un-verify does not re-verify the address", async () => {
    const token = await sessionToken();
    const raced = racedDb(async () => {
      await db()
        .prepare("UPDATE users SET email_verified_at = NULL, updated_at = 2000 WHERE id = 'u1'")
        .run();
    });
    const res = await patchAccount({ displayName: "Renamed" }, token, raced);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("account_changed");
    const row = await userRow();
    expect(row.email).toBe("known@example.com");
    expect(row.email_verified_at).toBeNull();
    expect(row.display_name).toBe("User u1");
  });

  it("a save racing an account delete refuses instead of answering with the snapshot", async () => {
    const token = await sessionToken();
    const raced = racedDb(async () => {
      await db().prepare("DELETE FROM users WHERE id = 'u1'").run();
    });
    const res = await patchAccount({ displayName: "Renamed" }, token, raced);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("account_changed");
    expect(await userRow()).toBeNull();
  });

  it("an unraced name-only save lands and keeps address and verification", async () => {
    const token = await sessionToken();
    const res = await patchAccount({ displayName: "Renamed" }, token);
    expect(res.status).toBe(200);
    expect(res.json.user?.displayName).toBe("Renamed");
    expect(res.json.user?.email).toBe("known@example.com");
    const row = await userRow();
    expect(row.display_name).toBe("Renamed");
    expect(row.email).toBe("known@example.com");
    expect(row.email_verified_at).toBe(500);
  });
});
