/**
 * Round 138: clearing an email with whitespace must clear it, not store "".
 *
 * PATCH /v1/account treats email null/"" as "clear the address" (the
 * settings form sends it that way), but a whitespace-only string fell
 * through to trim().toLowerCase() and was stored as the empty string.
 * users.email is UNIQUE and NULLs never collide while "" does, so the
 * first account to clear this way poisoned the column: every later
 * whitespace clear answered 409 "That email is already in use" for an
 * address nobody holds, and the stored "" read downstream as an
 * address that is present but unusable. Registration already maps a
 * blank-after-trim email to null; the profile save now does the same.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import worker from "../index";
import { passwordHash } from "../core";
import { issueLoginCode } from "../login-codes";
import { adoptCohortSchema, backfillCohortScope } from "./helpers/schema";

const db = () => (env as any).DB as D1Database;
const ctx = { waitUntil: () => undefined } as any;
const routeEnv = {
  ...env,
  JWT_SECRET: "rounds-138-test-secret",
  ALLOWED_ORIGIN: "http://localhost:3000",
} as any;
const PASSWORD = "OldPassw0rd!";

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
  const password = await passwordHash(PASSWORD);
  // u2 already holds the poisoned "" an earlier whitespace clear stored.
  await db()
    .prepare(
      `INSERT INTO users (id, username, email, display_name, password_hash, password_salt,
         created_at, updated_at, has_password, email_verified_at, cohort_id)
       VALUES ('u1', 'user-u1', 'known@example.com', 'User u1', ?, ?, 1, 1, 1, 500, 'default'),
              ('u2', 'user-u2', '', 'User u2', ?, ?, 1, 1, 1, NULL, 'default')`,
    )
    .bind(password.hash, password.salt, password.hash, password.salt)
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

async function patchAccount(body: unknown, token: string) {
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
    routeEnv,
    ctx,
  );
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}

const userRow = () =>
  db().prepare("SELECT email, email_verified_at FROM users WHERE id = 'u1'").first<any>();

describe("clearing an email with whitespace", () => {
  it("stores NULL, not the empty string that collides on the UNIQUE column", async () => {
    const token = await sessionToken();
    const res = await patchAccount({ email: "   ", currentPassword: PASSWORD }, token);
    expect(res.status).toBe(200);
    const row = await userRow();
    expect(row.email).toBeNull();
    expect(row.email_verified_at).toBeNull();
  });

  it("an empty string still clears to NULL", async () => {
    const token = await sessionToken();
    const res = await patchAccount({ email: "", currentPassword: PASSWORD }, token);
    expect(res.status).toBe(200);
    expect((await userRow()).email).toBeNull();
  });

  it("a real new address still lands trimmed and lowercased", async () => {
    const token = await sessionToken();
    const res = await patchAccount({ email: "  Moved@Example.com ", currentPassword: PASSWORD }, token);
    expect(res.status).toBe(200);
    expect((await userRow()).email).toBe("moved@example.com");
  });

  it("a malformed address is still refused and writes nothing", async () => {
    const token = await sessionToken();
    const res = await patchAccount({ email: "not-an-email", currentPassword: PASSWORD }, token);
    expect(res.status).toBe(400);
    expect((await userRow()).email).toBe("known@example.com");
  });
});
