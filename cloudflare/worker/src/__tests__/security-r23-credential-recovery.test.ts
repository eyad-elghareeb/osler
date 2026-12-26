/**
 * Credential recovery must end every credential, not just the browser ones.
 *
 * A stolen session can mint a long-lived MCP/api token (student scope for a
 * student, authoring scope for staff). The recovery paths — mailbox password
 * reset, changing the password, moving the email address — already revoke
 * sessions and refresh tokens, but the api token survived all three, so the
 * "recovered" account still answered to whoever took it. These drive the
 * real routes and assert the token row is revoked, while another account's
 * token is untouched.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import worker from "../index";
import { passwordHash, sha256 } from "../core";
import { issueLoginCode } from "../login-codes";
import { adoptCohortSchema, backfillCohortScope } from "./helpers/schema";

const db = () => (env as any).DB as D1Database;

const routeEnv = {
  ...env,
  JWT_SECRET: "test-secret-for-credential-recovery",
  ALLOWED_ORIGIN: "http://localhost:3000",
} as any;

const ctx = { waitUntil: () => undefined } as any;

function call(path: string, method: string, body: unknown, token?: string): Promise<Response> {
  return worker.fetch(
    new Request(`https://school.example${path}`, {
      method,
      headers: {
        Origin: "http://localhost:3000",
        "content-type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    }),
    routeEnv,
    ctx,
  );
}

beforeEach(async () => {
  for (const table of [
    "api_tokens", "password_reset_tokens", "email_verify_tokens", "login_codes", "mcp_oauth_codes", "auth_handoffs",
    "auth_identities", "refresh_tokens", "sessions", "users",
  ]) {
    await db().prepare(`DROP TABLE IF EXISTS ${table}`).run();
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
    `CREATE TABLE sessions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER,
      user_agent TEXT, last_seen_at INTEGER)`,
  ).run();
  await db().prepare(
    `CREATE TABLE refresh_tokens (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      session_id TEXT, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
      revoked_at INTEGER, user_agent TEXT, last_used_at INTEGER NOT NULL DEFAULT 0)`,
  ).run();
  await db().prepare(
    `CREATE TABLE login_codes (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purpose TEXT NOT NULL
        CHECK (purpose IN ('login', 'verify_address')),
      code_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL)`,
  ).run();
  await db().prepare(
    `CREATE TABLE auth_identities (
      provider TEXT NOT NULL, provider_subject TEXT NOT NULL, user_id TEXT NOT NULL,
      provider_email TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (provider, provider_subject))`,
  ).run();
  await db().prepare(
    `CREATE TABLE password_reset_tokens (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL)`,
  ).run();
  await db().prepare(
    `CREATE TABLE email_verify_tokens (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, email TEXT, token_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL)`,
  ).run();
  await db().prepare(
    `CREATE TABLE api_tokens (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, prefix TEXT,
      token_hash TEXT NOT NULL, scopes TEXT, created_at INTEGER NOT NULL,
      last_used_at INTEGER, expires_at INTEGER, revoked_at INTEGER)`,
  ).run();
  await db().prepare(
    `CREATE TABLE mcp_oauth_codes (
      code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'student', redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL, expires_at INTEGER NOT NULL,
      used_at INTEGER, created_at INTEGER NOT NULL)`,
  ).run();
  await db().prepare(
    `CREATE TABLE auth_handoffs (
      id TEXT PRIMARY KEY, ticket_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL)`,
  ).run();
  await adoptCohortSchema(db());
});

async function addUser(id: string, email: string): Promise<void> {
  const password = await passwordHash("OldPassw0rd!");
  await db()
    .prepare(
      "INSERT INTO users (id, username, email, display_name, password_hash, password_salt, created_at, updated_at, has_password, email_verified_at, cohort_id) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, 1, 'default')",
    )
    .bind(id, `user-${id}`, email, `User ${id}`, password.hash, password.salt)
    .run();
  await backfillCohortScope(db());
}

async function addApiToken(id: string, userId: string): Promise<void> {
  await db()
    .prepare("INSERT INTO api_tokens (id, user_id, name, prefix, token_hash, scopes, created_at) VALUES (?, ?, 'stolen-session token', 'osler_mcp_x', ?, 'student', 1)")
    .bind(id, userId, await sha256(`token-${id}`))
    .run();
}

async function revokedAt(id: string): Promise<number | null> {
  const row = await db().prepare("SELECT revoked_at FROM api_tokens WHERE id = ?").bind(id).first<{ revoked_at: number | null }>();
  return row?.revoked_at ?? null;
}

async function sessionFor(userId: string, email: string): Promise<string> {
  const issued = await issueLoginCode(db(), { userId, purpose: "login", nowMs: Date.now() });
  const response = await call("/v1/auth/code/verify", "POST", { email, code: (issued as { code: string }).code });
  const body = (await response.json()) as { token?: string };
  expect(body.token).toBeTruthy();
  return body.token as string;
}

describe("credential recovery revokes api tokens", () => {
  it("a mailbox password reset revokes the account's api tokens, and only theirs", async () => {
    await addUser("u1", "known@example.com");
    await addUser("u2", "other@example.com");
    await addApiToken("tok-1", "u1");
    await addApiToken("tok-2", "u2");
    const resetToken = "reset-token-value-for-u1";
    await db()
      .prepare("INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at) VALUES ('rst-1', 'u1', ?, ?, ?)")
      .bind(await sha256(resetToken), Date.now() + 60_000, Date.now())
      .run();

    // Pending credential-minting artifacts a stolen session could have
    // parked: an OAuth code exchanges for a fresh api token, a handoff
    // ticket mints a session, a login code signs in. Recovery must not
    // leave any of them live behind it.
    const future = Date.now() + 60_000;
    await db().prepare("INSERT INTO mcp_oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, expires_at, created_at) VALUES ('code-1', 'client-1', 'u1', 'https://example.com/cb', 'challenge', ?, 1)").bind(future).run();
    await db().prepare("INSERT INTO auth_handoffs (id, ticket_hash, user_id, expires_at, created_at) VALUES ('handoff-1', 'hash-1', 'u1', ?, 1)").bind(future).run();
    await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: Date.now() });

    const response = await call("/v1/auth/reset/confirm", "POST", { token: resetToken, password: "NewPassw0rd!" });
    expect(response.status).toBe(200);
    expect(await revokedAt("tok-1")).not.toBeNull();
    expect(await revokedAt("tok-2")).toBeNull();
    for (const table of ["mcp_oauth_codes", "auth_handoffs", "login_codes"]) {
      const row = await db().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = 'u1'`).first<{ n: number }>();
      expect(row!.n, table).toBe(0);
    }
  });

  it("recovery still lands on a database with no api_tokens table", async () => {
    // An unmigrated instance holds no api tokens to revoke; recovery must
    // not 500 on the missing table (the login-codes fixture is exactly
    // this shape, and its email-change test caught the first version).
    await addUser("u1", "known@example.com");
    await db().prepare("DROP TABLE api_tokens").run();
    const resetToken = "reset-token-without-api-tokens";
    await db()
      .prepare("INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at) VALUES ('rst-1', 'u1', ?, ?, ?)")
      .bind(await sha256(resetToken), Date.now() + 60_000, Date.now())
      .run();
    const response = await call("/v1/auth/reset/confirm", "POST", { token: resetToken, password: "NewPassw0rd!" });
    expect(response.status).toBe(200);
  });

  it("changing the password revokes the account's api tokens", async () => {
    await addUser("u1", "known@example.com");
    await addApiToken("tok-1", "u1");
    const token = await sessionFor("u1", "known@example.com");

    const response = await call("/v1/account/password", "POST", { currentPassword: "OldPassw0rd!", password: "NewPassw0rd!" }, token);
    expect(response.status).toBe(200);
    expect(await revokedAt("tok-1")).not.toBeNull();
  });

  it("moving the email address revokes the account's api tokens", async () => {
    await addUser("u1", "known@example.com");
    await addApiToken("tok-1", "u1");
    const token = await sessionFor("u1", "known@example.com");

    const response = await call(
      "/v1/account",
      "PATCH",
      { displayName: "User u1", email: "moved@example.com", currentPassword: "OldPassw0rd!" },
      token,
    );
    expect(response.status).toBe(200);
    expect(await revokedAt("tok-1")).not.toBeNull();
  });
});
