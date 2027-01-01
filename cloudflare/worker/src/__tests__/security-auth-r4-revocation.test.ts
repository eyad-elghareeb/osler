/**
 * Security AUTH lane, round 4: revocation completeness.
 *
 * Every sign-out / reissue path revoked only part of the credential set
 * it claimed to end, so a predecessor credential outlived the act that
 * was supposed to kill it:
 *
 *  1. Refresh-token rotation spent the token and minted a fresh pair
 *     but left the predecessor access session live for its full 7-day
 *     TTL — "sign out that device" (which kills the replacement and
 *     its refresh token) left the predecessor bearer answering.
 *  2. Password change reissued a fresh pair yet kept BOTH the
 *     predecessor session and the presented old refresh token live:
 *     a stolen old refresh token survived the password change that
 *     was meant to end it.
 *  3. Logout with an expired bearer (requireUser refuses it) revoked
 *     only the presented refresh token: the bound session stayed
 *     inside its 48-hour refresh grace and could mint a fresh
 *     session, and the device's push subscription stayed. Logout
 *     with a bearer but no refresh token likewise left the refresh
 *     token bound to that session live for silent re-auth.
 *  4. The per-user caps evicted halves: a session-cap eviction left
 *     the evicted device's refresh token live (it silently re-authed
 *     behind the cap), and a refresh-cap eviction left the bound
 *     access session live.
 *  5. Push subscriptions survived the acts that sign a device out:
 *     a mailbox password reset and "sign out all other devices"
 *     left every endpoint receiving the account's notifications
 *     (content titles, due counts) on devices that no longer hold
 *     a session.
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
  JWT_SECRET: "test-secret-for-revocation-completeness",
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
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    routeEnv,
    ctx,
  );
}

beforeEach(async () => {
  for (const table of [
    "api_tokens", "password_reset_tokens", "email_verify_tokens", "login_codes", "mcp_oauth_codes", "auth_handoffs",
    "auth_identities", "refresh_tokens", "sessions", "push_subscriptions", "push_preferences", "users",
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

/** Sign in through the login-code door: a real session + refresh pair. */
async function signIn(userId: string, email: string): Promise<{ token: string; refreshToken: string }> {
  const issued = await issueLoginCode(db(), { userId, purpose: "login", nowMs: Date.now() });
  const response = await call("/v1/auth/code/verify", "POST", { email, code: (issued as { code: string }).code });
  const body = (await response.json()) as { token?: string; refreshToken?: string };
  expect(response.status).toBe(200);
  expect(body.token).toBeTruthy();
  expect(body.refreshToken).toBeTruthy();
  return { token: body.token as string, refreshToken: body.refreshToken as string };
}

const sidOf = (token: string) =>
  (JSON.parse(atob(token.split(".")[0].replaceAll("-", "+").replaceAll("_", "/"))) as { sid: string }).sid;

async function sessionRevoked(sid: string): Promise<boolean> {
  const row = await db().prepare("SELECT revoked_at FROM sessions WHERE id = ?").bind(sid).first<{ revoked_at: number | null }>();
  return row?.revoked_at != null;
}

async function refreshRevoked(raw: string): Promise<boolean> {
  const row = await db().prepare("SELECT revoked_at FROM refresh_tokens WHERE token_hash = ?")
    .bind(await sha256(raw)).first<{ revoked_at: number | null }>();
  return row?.revoked_at != null;
}

async function addPush(userId: string, endpoint: string): Promise<void> {
  await db().prepare(
    "INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at, updated_at) VALUES (?, ?, ?, 'k', 'a', 1, 1)",
  ).bind(`push-${endpoint}`, userId, endpoint).run();
}

async function pushEndpoints(userId: string): Promise<string[]> {
  const rows = await db().prepare("SELECT endpoint FROM push_subscriptions WHERE user_id = ? ORDER BY endpoint")
    .bind(userId).all<{ endpoint: string }>();
  return (rows.results ?? []).map((r) => r.endpoint);
}

describe("revocation completeness", () => {
  it("refresh-token rotation revokes the predecessor access session", async () => {
    await addUser("u1", "known@example.com");
    const first = await signIn("u1", "known@example.com");

    const rotated = await call("/v1/auth/refresh-token", "POST", { refreshToken: first.refreshToken });
    expect(rotated.status).toBe(200);
    const pair = (await rotated.json()) as { token: string; refreshToken: string };

    // The predecessor bearer is dead, not merely superseded: it must
    // not answer an authenticated route, nor refresh itself.
    expect(await sessionRevoked(sidOf(first.token))).toBe(true);
    expect((await call("/v1/auth/me", "GET", undefined, first.token)).status).toBe(401);
    expect((await call("/v1/auth/refresh", "POST", {}, first.token)).status).toBe(401);
    // The replacement pair works.
    expect((await call("/v1/auth/me", "GET", undefined, pair.token)).status).toBe(200);
  });

  it("password change revokes the predecessor session and the old refresh token", async () => {
    await addUser("u1", "known@example.com");
    const first = await signIn("u1", "known@example.com");

    const changed = await call(
      "/v1/account/password", "POST",
      { currentPassword: "OldPassw0rd!", password: "NewPassw0rd!", refreshToken: first.refreshToken },
      first.token,
    );
    expect(changed.status).toBe(200);
    const pair = (await changed.json()) as { token: string; refreshToken: string };
    expect(pair.refreshToken).not.toBe(first.refreshToken);

    expect(await sessionRevoked(sidOf(first.token))).toBe(true);
    expect(await refreshRevoked(first.refreshToken)).toBe(true);
    // The stolen-copy test: the old refresh token cannot re-auth.
    expect((await call("/v1/auth/refresh-token", "POST", { refreshToken: first.refreshToken })).status).toBe(401);
    expect((await call("/v1/auth/me", "GET", undefined, pair.token)).status).toBe(200);
  });

  it("logout with an expired bearer still ends the bound session and push row", async () => {
    await addUser("u1", "known@example.com");
    const first = await signIn("u1", "known@example.com");
    const endpoint = "https://fcm.googleapis.com/fcm/send/device-1";
    await addPush("u1", endpoint);
    // Age the access session past expiry but inside the 48h refresh
    // grace: requireUser refuses it, refreshSession would accept it.
    await db().prepare("UPDATE sessions SET expires_at = ? WHERE id = ?")
      .bind(Date.now() - 60_000, sidOf(first.token)).run();

    const out = await call(
      "/v1/auth/logout", "POST",
      { refreshToken: first.refreshToken, pushEndpoint: endpoint },
      first.token,
    );
    expect(out.status).toBe(200);
    expect(await sessionRevoked(sidOf(first.token))).toBe(true);
    expect(await refreshRevoked(first.refreshToken)).toBe(true);
    expect(await pushEndpoints("u1")).toEqual([]);
    // The grace door is shut too.
    expect((await call("/v1/auth/refresh", "POST", {}, first.token)).status).toBe(401);
  });

  it("logout with only a bearer revokes the refresh token bound to that session", async () => {
    await addUser("u1", "known@example.com");
    const first = await signIn("u1", "known@example.com");

    const out = await call("/v1/auth/logout", "POST", {}, first.token);
    expect(out.status).toBe(200);
    expect(await sessionRevoked(sidOf(first.token))).toBe(true);
    expect(await refreshRevoked(first.refreshToken)).toBe(true);
    expect((await call("/v1/auth/refresh-token", "POST", { refreshToken: first.refreshToken })).status).toBe(401);
  });

  it("a mailbox password reset deletes the account's push subscriptions", async () => {
    await addUser("u1", "known@example.com");
    await addUser("u2", "other@example.com");
    await addPush("u1", "https://fcm.googleapis.com/fcm/send/lost-phone");
    await addPush("u2", "https://fcm.googleapis.com/fcm/send/other-phone");
    const resetToken = "reset-token-value-for-u1";
    await db()
      .prepare("INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at) VALUES ('rst-1', 'u1', ?, ?, ?)")
      .bind(await sha256(resetToken), Date.now() + 60_000, Date.now())
      .run();

    const response = await call("/v1/auth/reset/confirm", "POST", { token: resetToken, password: "NewPassw0rd!" });
    expect(response.status).toBe(200);
    expect(await pushEndpoints("u1")).toEqual([]);
    expect(await pushEndpoints("u2")).toEqual(["https://fcm.googleapis.com/fcm/send/other-phone"]);
  });

  it("sign out all other devices deletes their push rows, keeping this device's", async () => {
    await addUser("u1", "known@example.com");
    const first = await signIn("u1", "known@example.com");
    const mine = "https://fcm.googleapis.com/fcm/send/this-device";
    const theirs = "https://fcm.googleapis.com/fcm/send/other-device";
    await addPush("u1", mine);
    await addPush("u1", theirs);

    const response = await call(
      "/v1/account/sessions/revoke-others", "POST",
      { refreshToken: first.refreshToken, pushEndpoint: mine },
      first.token,
    );
    expect(response.status).toBe(200);
    expect(await pushEndpoints("u1")).toEqual([mine]);
  });

  it("the session cap eviction also revokes the evicted device's refresh token", async () => {
    await addUser("u1", "known@example.com");
    // Twelve live sessions (the cap), only the oldest holding a
    // refresh token — the shape predecessor accumulation creates.
    const t = Date.now();
    for (let i = 0; i < 12; i++) {
      await db().prepare(
        "INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?, 'u1', ?, ?, ?, NULL, ?)",
      ).bind(`cap-s${i}`, `hash-s${i}`, t + 7 * 86400_000, t + i * 1000, t).run();
    }
    const evictedRefresh = "evicted-device-refresh-token-0123456789";
    await db().prepare(
      "INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, family_id, expires_at, created_at, revoked_at, last_used_at) VALUES ('cap-r0', 'u1', ?, 'cap-s0', 'cap-r0', ?, ?, NULL, ?)",
    ).bind(await sha256(evictedRefresh), t + 30 * 86400_000, t, t).run();

    // A thirteenth sign-in evicts the oldest session; its refresh
    // token must die with it instead of re-authing behind the cap.
    await signIn("u1", "known@example.com");
    expect(await sessionRevoked("cap-s0")).toBe(true);
    expect(await refreshRevoked(evictedRefresh)).toBe(true);
  });

  it("the refresh cap eviction also revokes the bound access session", async () => {
    await addUser("u1", "known@example.com");
    // Twelve live refresh tokens (the cap); the oldest is bound to a
    // live session, the rest to none — session count stays under its
    // own cap so only the refresh eviction can kill that session.
    const t = Date.now();
    await db().prepare(
      "INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES ('bound-s0', 'u1', 'hash-bound', ?, ?, NULL, ?)",
    ).bind(t + 7 * 86400_000, t, t).run();
    for (let i = 0; i < 12; i++) {
      await db().prepare(
        "INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, family_id, expires_at, created_at, revoked_at, last_used_at) VALUES (?, 'u1', ?, ?, ?, ?, ?, NULL, ?)",
      ).bind(`cap-r${i}`, `hash-r${i}`, i === 0 ? "bound-s0" : null, `cap-r${i}`, t + 30 * 86400_000, t + i * 1000, t).run();
    }

    await signIn("u1", "known@example.com");
    const row = await db().prepare("SELECT revoked_at FROM refresh_tokens WHERE id = 'cap-r0'").first<{ revoked_at: number | null }>();
    expect(row?.revoked_at).not.toBeNull();
    expect(await sessionRevoked("bound-s0")).toBe(true);
  });
});
