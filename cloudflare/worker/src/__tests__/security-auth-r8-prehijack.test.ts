/**
 * Security AUTH lane, round 8: pre-registration account hijacking.
 *
 * Registering with someone else's email address and an attacker-chosen
 * password creates an unverified account whose password login is gated
 * on email verification. Two mailbox-proof doors then stamped the
 * address verified without ever proving the password belonged to the
 * mailbox owner:
 *
 *  1. The verification link: the mailbox owner clicking "confirm"
 *     activated the attacker's password, so the attacker could sign
 *     in to the account the owner now believed was theirs.
 *  2. Login-code sign-in: the owner signing in with a mailed code
 *     likewise stamped the address verified, activating the
 *     attacker's password behind the owner's session.
 *
 * The Google door already refuses exactly this merge (linking a
 * Google identity onto an unverified password account). The fix holds
 * the same line everywhere: a password set before mailbox proof is
 * activated only when both proofs are presented together — the
 * verification link plus that password, or a mailbox password reset
 * that replaces it. A login code alone signs the mailbox owner in
 * but does not verify the address while such a password exists.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import worker from "../index";
import { passwordHash, sha256 } from "../core";
import { issueLoginCode } from "../login-codes";
import { adoptCohortSchema, backfillCohortScope } from "./helpers/schema";

const db = () => (env as any).DB as D1Database;

// Provider + APP_ORIGIN configured, so the email-verification login
// gate is actually in force (it stands down when mail cannot be sent).
const routeEnv = {
  ...env,
  JWT_SECRET: "test-secret-for-prehijack-round8",
  ALLOWED_ORIGIN: "http://localhost:3000",
  APP_ORIGIN: "http://localhost:3000",
  RESEND_API_KEY: "test-key",
  EMAIL_FROM: "Osler <no-reply@example.com>",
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
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    routeEnv,
    ctx,
  );
}

beforeEach(async () => {
  // Mail delivery is stubbed: the gate cares that a provider is
  // configured, not that a real message leaves.
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ id: "stub" }), { status: 200 }));
  for (const table of [
    "api_tokens", "password_reset_tokens", "email_verify_tokens", "login_codes", "mcp_oauth_codes", "auth_handoffs",
    "auth_identities", "refresh_tokens", "sessions", "push_subscriptions", "push_preferences", "login_failures", "users",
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
      session_id TEXT, family_id TEXT, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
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
  await db().prepare(
    `CREATE TABLE push_subscriptions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL, auth TEXT NOT NULL, user_agent TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  ).run();
  await db().prepare(
    `CREATE TABLE push_preferences (
      user_id TEXT PRIMARY KEY, content_enabled INTEGER NOT NULL DEFAULT 1,
      review_enabled INTEGER NOT NULL DEFAULT 0, reminder_time TEXT, timezone TEXT,
      due_count INTEGER NOT NULL DEFAULT 0, due_reported_at INTEGER,
      language TEXT, updated_at INTEGER NOT NULL)`,
  ).run();
  await db().prepare(
    `CREATE TABLE login_failures (
      identifier TEXT NOT NULL, ip TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
      locked_until INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (identifier, ip))`,
  ).run();
  await adoptCohortSchema(db());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** An account registered with the victim's email and a password the
 *  victim never chose, still unverified — the pre-hijack shape. */
async function addUnverifiedPasswordAccount(id: string, email: string, password: string): Promise<void> {
  const hashed = await passwordHash(password);
  await db()
    .prepare(
      "INSERT INTO users (id, username, email, display_name, password_hash, password_salt, created_at, updated_at, has_password, email_verified_at, cohort_id) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, NULL, 'default')",
    )
    .bind(id, `user-${id}`, email, `User ${id}`, hashed.hash, hashed.salt)
    .run();
  await backfillCohortScope(db());
}

async function verifiedAt(id: string): Promise<number | null> {
  const row = await db().prepare("SELECT email_verified_at FROM users WHERE id = ?")
    .bind(id).first<{ email_verified_at: number | null }>();
  return row?.email_verified_at ?? null;
}

async function addVerifyToken(id: string, email: string, raw: string): Promise<void> {
  await db()
    .prepare("INSERT INTO email_verify_tokens (id, user_id, email, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(`evt-${id}`, id, email, await sha256(raw), Date.now() + 60_000, Date.now())
    .run();
}

describe("pre-registration hijacking", () => {
  it("the verification link alone does not activate a pre-registration password", async () => {
    await addUnverifiedPasswordAccount("u1", "victim@example.com", "AttackerPass1!");
    await addVerifyToken("u1", "victim@example.com", "verify-token-value-u1");

    // The mailbox owner clicks the link. Without the account
    // password, nothing is verified and the token is not spent.
    const clicked = await call("/v1/auth/verify/confirm", "POST", { token: "verify-token-value-u1" });
    expect(clicked.status).toBe(401);
    expect(((await clicked.json()) as { code?: string }).code).toBe("verify_password_required");
    expect(await verifiedAt("u1")).toBeNull();

    // A guessed password does not verify either, and does not spend
    // the link the real owner still needs.
    const guessed = await call("/v1/auth/verify/confirm", "POST", { token: "verify-token-value-u1", password: "VictimGuess1!" });
    expect(guessed.status).toBe(401);
    expect(await verifiedAt("u1")).toBeNull();

    // The attacker's password still cannot sign in.
    const attackerLogin = await call("/v1/auth/login", "POST", { identifier: "victim@example.com", password: "AttackerPass1!" });
    expect(attackerLogin.status).toBe(403);
    expect(((await attackerLogin.json()) as { code?: string }).code).toBe("email_unverified");

    // The legitimate registrant, who knows the password they set,
    // completes verification with link + password and signs in.
    const confirmed = await call("/v1/auth/verify/confirm", "POST", { token: "verify-token-value-u1", password: "AttackerPass1!" });
    expect(confirmed.status).toBe(200);
    expect(await verifiedAt("u1")).not.toBeNull();
    const login = await call("/v1/auth/login", "POST", { identifier: "victim@example.com", password: "AttackerPass1!" });
    expect(login.status).toBe(200);
  });

  it("login-code sign-in does not verify the address while a pre-registration password exists", async () => {
    await addUnverifiedPasswordAccount("u1", "victim@example.com", "AttackerPass1!");

    // The mailbox owner signs in with a mailed code: they get their
    // session, but the address is not stamped verified behind it.
    const issued = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: Date.now() });
    const signedIn = await call("/v1/auth/code/verify", "POST", {
      email: "victim@example.com",
      code: (issued as { code: string }).code,
    });
    expect(signedIn.status).toBe(200);
    expect(((await signedIn.json()) as { token?: string }).token).toBeTruthy();
    expect(await verifiedAt("u1")).toBeNull();

    // So the attacker's password remains gated.
    const attackerLogin = await call("/v1/auth/login", "POST", { identifier: "victim@example.com", password: "AttackerPass1!" });
    expect(attackerLogin.status).toBe(403);
    expect(((await attackerLogin.json()) as { code?: string }).code).toBe("email_unverified");
  });

  it("a mailbox password reset replaces the pre-registration password and verifies the address", async () => {
    await addUnverifiedPasswordAccount("u1", "victim@example.com", "AttackerPass1!");
    await db()
      .prepare("INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at) VALUES ('rst-u1', 'u1', ?, ?, ?)")
      .bind(await sha256("reset-token-value-u1"), Date.now() + 60_000, Date.now())
      .run();

    // The owner resets through the mailbox: the password they choose
    // and the mailbox proof arrive together, so the address is
    // verified and the attacker's password is gone.
    const reset = await call("/v1/auth/reset/confirm", "POST", { token: "reset-token-value-u1", password: "VictimPass1!" });
    expect(reset.status).toBe(200);
    expect(await verifiedAt("u1")).not.toBeNull();

    const victimLogin = await call("/v1/auth/login", "POST", { identifier: "victim@example.com", password: "VictimPass1!" });
    expect(victimLogin.status).toBe(200);
    const attackerLogin = await call("/v1/auth/login", "POST", { identifier: "victim@example.com", password: "AttackerPass1!" });
    expect(attackerLogin.status).toBe(401);
  });

  it("a passwordless account still verifies from the link alone", async () => {
    const hashed = await passwordHash("RandomUnusable1!");
    await db()
      .prepare(
        "INSERT INTO users (id, username, email, display_name, password_hash, password_salt, created_at, updated_at, has_password, email_verified_at, cohort_id) VALUES ('u1', 'user-u1', 'known@example.com', 'User u1', ?, ?, 1, 1, 0, NULL, 'default')",
      )
      .bind(hashed.hash, hashed.salt)
      .run();
    await backfillCohortScope(db());
    await addVerifyToken("u1", "known@example.com", "verify-token-value-u1");

    const confirmed = await call("/v1/auth/verify/confirm", "POST", { token: "verify-token-value-u1" });
    expect(confirmed.status).toBe(200);
    expect(await verifiedAt("u1")).not.toBeNull();
  });
});
