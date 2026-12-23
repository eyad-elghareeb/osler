/**
 * One-time code sign-in: the parts that decide "may this person in".
 *
 * The security of this path is entirely in the counters, so they are driven
 * directly against a real D1: the attempt cap, the resend cooldown, the
 * single-use spend, and the expiry. The route tests cover the other half — that
 * the endpoint answers the same way whether or not an address has an account,
 * and that a code whose mail could not be delivered is not left live.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import worker from "../index";
import { adoptCohortSchema, backfillCohortScope } from "./helpers/schema";
import {
  LOGIN_CODE_MAX_ATTEMPTS,
  LOGIN_CODE_RESEND_MS,
  LOGIN_CODE_TTL_MS,
  NO_PROVIDER_ADDRESS_MESSAGE,
  NO_PROVIDER_PASSWORD_MESSAGE,
  addressProofRefusal,
  codeVerdict,
  constantTimeEqual,
  generateLoginCode,
  issueLoginCode,
  loginCodeHash,
  normalizeLoginCode,
  releaseLoginCode,
  spendLoginCode,
  type LoginCodeRow,
} from "../login-codes";

const db = () => (env as any).DB as D1Database;

beforeEach(async () => {
  await db().prepare("DROP TABLE IF EXISTS login_codes").run();
  await db().prepare("DROP TABLE IF EXISTS users").run();
  await db().prepare("DROP TABLE IF EXISTS sessions").run();
  await db().prepare("DROP TABLE IF EXISTS refresh_tokens").run();
  await db().prepare("DROP TABLE IF EXISTS auth_identities").run();
  await db()
    .prepare(
      `CREATE TABLE users (
        id TEXT PRIMARY KEY, username TEXT NOT NULL COLLATE NOCASE UNIQUE,
        email TEXT COLLATE NOCASE UNIQUE, display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL, password_salt TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'student', created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, has_password INTEGER NOT NULL DEFAULT 1,
        email_verified_at INTEGER)`,
    )
    .run();
  // The migration's own shape, so a column rename breaks this test too.
  await db()
    .prepare(
      `CREATE TABLE login_codes (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purpose TEXT NOT NULL
          CHECK (purpose IN ('login', 'verify_address')),
        code_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL)`,
    )
    .run();
  // The two tables a successful sign-in writes, in the shapes the migrations
  // give them — the session-issuing path is exercised through the route below.
  await db()
    .prepare(
      `CREATE TABLE sessions (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER,
        user_agent TEXT, last_seen_at INTEGER)`,
    )
    .run();
  await db()
    .prepare(
      `CREATE TABLE auth_identities (
        provider TEXT NOT NULL, provider_subject TEXT NOT NULL, user_id TEXT NOT NULL,
        provider_email TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (provider, provider_subject))`,
    )
    .run();
  await db()
    .prepare(
      `CREATE TABLE refresh_tokens (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        session_id TEXT, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
        revoked_at INTEGER, user_agent TEXT, last_used_at INTEGER NOT NULL DEFAULT 0)`,
    )
    .run();
  await adoptCohortSchema(db());
});

async function addUser(id: string, email: string | null, hasPassword = 1): Promise<void> {
  await db()
    .prepare("INSERT INTO users (id, username, email, display_name, password_hash, password_salt, created_at, updated_at, has_password, cohort_id) VALUES (?, ?, ?, ?, 'h', 's', 1, 1, ?, 'default')")
    .bind(id, `user-${id}`, email, `User ${id}`, hasPassword)
    .run();
  await backfillCohortScope(db());
}

function row(overrides: Partial<LoginCodeRow> = {}): LoginCodeRow {
  return {
    id: "code-1",
    user_id: "u1",
    purpose: "login",
    code_hash: "hash",
    attempts: 0,
    expires_at: 2_000,
    consumed_at: null,
    created_at: 1_000,
    ...overrides,
  };
}

describe("code shape", () => {
  it("is always six digits", () => {
    for (let i = 0; i < 200; i += 1) expect(generateLoginCode()).toMatch(/^\d{6}$/);
  });

  it("rejects the top of the range instead of folding it (no modulo bias)", () => {
    // 4_294_967_296 % 1_000_000 leaves a tail that must be discarded, so a
    // draw from that tail is retried rather than wrapped into a low code.
    const draws = [4_294_967_295, 4_294_967_295, 1_234_567];
    let i = 0;
    const code = generateLoginCode(() => draws[i++] ?? 0);
    expect(code).toBe("234567");
    expect(i).toBe(3);
  });

  it("accepts what a human types and refuses everything else", () => {
    expect(normalizeLoginCode("123456")).toBe("123456");
    expect(normalizeLoginCode(" 123 456 ")).toBe("123456");
    expect(normalizeLoginCode("123-456")).toBe("123456");
    expect(normalizeLoginCode("12345")).toBe("");
    expect(normalizeLoginCode("1234567")).toBe("");
    expect(normalizeLoginCode("12345a")).toBe("");
    expect(normalizeLoginCode("")).toBe("");
    expect(normalizeLoginCode(123456)).toBe("");
    expect(normalizeLoginCode(null)).toBe("");
  });

  it("compares without leaking where two strings differ", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(constantTimeEqual("", "")).toBe(true);
  });
});

describe("code hashing", () => {
  it("binds the hash to the account and the purpose", async () => {
    const a = await loginCodeHash("u1", "login", "123456");
    expect(a).toBe(await loginCodeHash("u1", "login", "123456"));
    expect(a).not.toBe(await loginCodeHash("u2", "login", "123456"));
    // A login code row copied onto a proof-of-address row must not verify.
    expect(a).not.toBe(await loginCodeHash("u1", "verify_address", "123456"));
  });

  it("never stores the code itself", async () => {
    await addUser("u1", "a@example.com");
    const issued = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_000 });
    expect("code" in issued).toBe(true);
    const stored = await db().prepare("SELECT code_hash FROM login_codes WHERE user_id = ?").bind("u1").first<{ code_hash: string }>();
    expect(stored!.code_hash).not.toContain((issued as { code: string }).code);
    expect(stored!.code_hash).toBe(await loginCodeHash("u1", "login", (issued as { code: string }).code));
  });
});

describe("the verdict on a stored row", () => {
  it("is usable only while live, unconsumed and under the attempt cap", () => {
    expect(codeVerdict(null, 1_000)).toEqual({ usable: false, reason: "missing" });
    expect(codeVerdict(row(), 1_000)).toEqual({ usable: true });
    expect(codeVerdict(row({ consumed_at: 900 }), 1_000)).toEqual({ usable: false, reason: "consumed" });
    expect(codeVerdict(row({ expires_at: 999 }), 1_000)).toEqual({ usable: false, reason: "expired" });
    expect(codeVerdict(row({ attempts: LOGIN_CODE_MAX_ATTEMPTS }), 1_000)).toEqual({ usable: false, reason: "exhausted" });
    expect(codeVerdict(row({ expires_at: 1_000 }), 1_000)).toEqual({ usable: false, reason: "expired" });
  });
});

describe("issuing", () => {
  it("mints a code and a deadline", async () => {
    await addUser("u1", "a@example.com");
    const issued = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_000 });
    expect("code" in issued).toBe(true);
    expect((issued as { expiresAt: number }).expiresAt).toBe(1_000 + LOGIN_CODE_TTL_MS);
  });

  it("holds the resend cooldown and keeps the first code", async () => {
    await addUser("u1", "a@example.com");
    const first = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_000 });
    const second = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_000 + LOGIN_CODE_RESEND_MS - 1 });
    expect("retryAfterMs" in second).toBe(true);
    // The first code is still the live one — a cooldown must not quietly
    // invalidate the code already sitting in the inbox.
    const spent = await spendLoginCode(db(), { userId: "u1", purpose: "login", code: (first as { code: string }).code, nowMs: 1_001 });
    expect(spent.ok).toBe(true);
  });

  it("replaces the previous code once the window passes, leaving one live", async () => {
    await addUser("u1", "a@example.com");
    const first = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_000 });
    const second = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_000 + LOGIN_CODE_RESEND_MS + 1 });
    expect("code" in second).toBe(true);
    const old = await spendLoginCode(db(), { userId: "u1", purpose: "login", code: (first as { code: string }).code, nowMs: 2_000 });
    expect(old.ok).toBe(false);
    const fresh = await spendLoginCode(db(), { userId: "u1", purpose: "login", code: (second as { code: string }).code, nowMs: 2_000 });
    expect(fresh.ok).toBe(true);
  });

  it("keeps the two purposes apart", async () => {
    await addUser("u1", "a@example.com");
    await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_000 });
    // A login code issued a moment ago must not hold the cooldown against a
    // proof-of-address code: they are different jobs on the same account.
    const proof = await issueLoginCode(db(), { userId: "u1", purpose: "verify_address", nowMs: 1_000 });
    expect("code" in proof).toBe(true);
  });

  it("gives back a code that was never delivered", async () => {
    await addUser("u1", "a@example.com");
    const issued = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_000 });
    await releaseLoginCode(db(), "u1", "login", (issued as { code: string }).code);
    // No live code, and the cooldown went with it, so the retry is immediate.
    const retry = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_001 });
    expect("code" in retry).toBe(true);
  });
});

describe("spending", () => {
  it("spends a code exactly once", async () => {
    await addUser("u1", "a@example.com");
    const issued = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_000 });
    const code = (issued as { code: string }).code;
    expect((await spendLoginCode(db(), { userId: "u1", purpose: "login", code, nowMs: 1_001 })).ok).toBe(true);
    const replay = await spendLoginCode(db(), { userId: "u1", purpose: "login", code, nowMs: 1_002 });
    expect(replay).toEqual({ ok: false, reason: "missing" });
  });

  it("refuses a code past its deadline", async () => {
    await addUser("u1", "a@example.com");
    const issued = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_000 });
    const code = (issued as { code: string }).code;
    const late = await spendLoginCode(db(), { userId: "u1", purpose: "login", code, nowMs: 1_000 + LOGIN_CODE_TTL_MS + 1 });
    expect(late).toEqual({ ok: false, reason: "expired" });
  });

  it("counts wrong guesses and kills the code on the last one", async () => {
    await addUser("u1", "a@example.com");
    const issued = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_000 });
    const code = (issued as { code: string }).code;
    const wrong = code === "000000" ? "111111" : "000000";

    for (let i = 1; i < LOGIN_CODE_MAX_ATTEMPTS; i += 1) {
      expect(await spendLoginCode(db(), { userId: "u1", purpose: "login", code: wrong, nowMs: 1_001 + i })).toEqual({ ok: false, reason: "mismatch" });
    }
    // The fifth wrong guess spends the code, so the RIGHT code is refused after
    // it: an attacker who guesses five times cannot hand over to the victim.
    expect(await spendLoginCode(db(), { userId: "u1", purpose: "login", code: wrong, nowMs: 1_010 })).toEqual({ ok: false, reason: "mismatch" });
    expect(await spendLoginCode(db(), { userId: "u1", purpose: "login", code, nowMs: 1_011 })).toEqual({ ok: false, reason: "missing" });
    const dead = await db().prepare("SELECT attempts, consumed_at FROM login_codes WHERE user_id = ?").bind("u1").first<{ attempts: number; consumed_at: number | null }>();
    expect(dead!.attempts).toBe(LOGIN_CODE_MAX_ATTEMPTS);
    expect(dead!.consumed_at).not.toBeNull();
  });

  it("refuses a code that belongs to another account", async () => {
    await addUser("u1", "a@example.com");
    await addUser("u2", "b@example.com");
    const issued = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_000 });
    const stolen = await spendLoginCode(db(), { userId: "u2", purpose: "login", code: (issued as { code: string }).code, nowMs: 1_001 });
    expect(stolen.ok).toBe(false);
  });
});

// ─── the routes ──────────────────────────────────────────────────────────────

const routeEnv = {
  ...env,
  JWT_SECRET: "test-jwt-secret",
  ALLOWED_ORIGIN: "http://localhost:3000",
  // A provider is configured so the request route reaches the send path; the
  // send itself fails in the test runtime, which is the case worth pinning.
  RESEND_API_KEY: "re_test",
  EMAIL_FROM: "Osler <no-reply@example.com>",
} as any;

const ctx = { waitUntil: () => undefined } as any;

function post(path: string, body: unknown): Promise<Response> {
  return worker.fetch(
    new Request(`https://school.example${path}`, {
      method: "POST",
      headers: { Origin: "http://localhost:3000", "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    routeEnv,
    ctx,
  );
}

describe("POST /v1/auth/code/request", () => {
  it("answers the same way for an address with no account", async () => {
    await addUser("u1", "known@example.com");
    const unknown = await post("/v1/auth/code/request", { email: "nobody@example.com" });
    const known = await post("/v1/auth/code/request", { email: "known@example.com" });
    expect(unknown.status).toBe(200);
    expect(known.status).toBe(200);
    // Same body: the endpoint must not be an oracle for which addresses exist.
    expect(await unknown.json()).toEqual(await known.json());
    // And no code was minted for the address that has no account.
    const rows = await db().prepare("SELECT COUNT(*) AS n FROM login_codes").first<{ n: number }>();
    expect(rows!.n).toBe(0);
  });

  it("leaves no live code when the mail could not be delivered", async () => {
    await addUser("u1", "known@example.com");
    const response = await post("/v1/auth/code/request", { email: "known@example.com" });
    expect(response.status).toBe(200);
    // The send failed, so the code was given back: a student who got no mail
    // must not be holding a live code they cannot see, nor be stuck behind the
    // cooldown when they retry.
    const rows = await db().prepare("SELECT COUNT(*) AS n FROM login_codes").first<{ n: number }>();
    expect(rows!.n).toBe(0);
  });

  it("refuses a malformed body rather than minting anything", async () => {
    const response = await post("/v1/auth/code/request", {});
    expect(response.status).toBe(200);
    const rows = await db().prepare("SELECT COUNT(*) AS n FROM login_codes").first<{ n: number }>();
    expect(rows!.n).toBe(0);
  });
});

describe("when the instance cannot send the code at all", () => {
  it("lifts the wall only for an account that has a password", () => {
    // Nothing to prove: the password is the proof.
    expect(addressProofRefusal({ providerReady: false, hasPassword: true, purpose: "address" })).toBeNull();
    // A provider: the code path handles it.
    expect(addressProofRefusal({ providerReady: true, hasPassword: false, purpose: "address" })).toBeNull();
  });

  it("names who can act instead, and says it differently for each action", () => {
    expect(addressProofRefusal({ providerReady: false, hasPassword: false, purpose: "address" })).toEqual({
      error: NO_PROVIDER_ADDRESS_MESSAGE,
      code: "address_change_needs_admin",
    });
    expect(addressProofRefusal({ providerReady: false, hasPassword: false, purpose: "password" })).toEqual({
      error: NO_PROVIDER_PASSWORD_MESSAGE,
      code: "password_needs_admin",
    });
  });
});

describe("POST /v1/auth/code/verify", () => {
  it("refuses an address with no account, a malformed code and a wrong code alike", async () => {
    await addUser("u1", "known@example.com");
    const noAccount = await post("/v1/auth/code/verify", { email: "nobody@example.com", code: "123456" });
    const malformed = await post("/v1/auth/code/verify", { email: "known@example.com", code: "12" });
    const noCode = await post("/v1/auth/code/verify", { email: "known@example.com", code: "123456" });
    for (const response of [noAccount, malformed, noCode]) {
      expect(response.status).toBe(401);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.code).toBe("code_invalid");
    }
  });

  it("issues a session for a live code and refuses the replay", async () => {
    await addUser("u1", "known@example.com");
    const issued = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: Date.now() });
    const code = (issued as { code: string }).code;
    const first = await post("/v1/auth/code/verify", { email: "known@example.com", code });
    expect(first.status).toBe(200);
    const body = (await first.json()) as { token?: string; refreshToken?: string; user?: { id?: string } };
    expect(typeof body.token).toBe("string");
    expect(typeof body.refreshToken).toBe("string");
    expect(body.user?.id).toBe("u1");
    const replay = await post("/v1/auth/code/verify", { email: "known@example.com", code });
    expect(replay.status).toBe(401);
  });
});

// ─── no provider: the wall stands, the promise does not ─────────────────────
//
// The requirement is not weakened on an instance with no way to send mail. What
// changes is that nothing offers an action which cannot succeed, and the answer
// says who can carry it out instead.

const noProviderEnv = { ...routeEnv, RESEND_API_KEY: undefined, EMAIL_FROM: undefined } as any;

/** A real session for the account, obtained the way a person would: by spending
 *  a login code. */
async function sessionFor(email: string): Promise<string> {
  const issued = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: Date.now() });
  const response = await post("/v1/auth/code/verify", { email, code: (issued as { code: string }).code });
  const body = (await response.json()) as { token?: string };
  expect(body.token).toBeTruthy();
  return body.token as string;
}

function authed(path: string, method: string, body: unknown, token: string, envOverride: any = routeEnv): Promise<Response> {
  return worker.fetch(
    new Request(`https://school.example${path}`, {
      method,
      headers: { Origin: "http://localhost:3000", "content-type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
    envOverride,
    ctx,
  );
}

describe("an account with no password on an instance with no email provider", () => {
  it("is told an administrator has to move the address, not handed a code button", async () => {
    await addUser("u1", "known@example.com", 0);
    const token = await sessionFor("known@example.com");

    const ask = await authed("/v1/account/address-code", "POST", {}, token, noProviderEnv);
    expect(ask.status).toBe(403);
    expect(await ask.json()).toEqual({ error: NO_PROVIDER_ADDRESS_MESSAGE, code: "address_change_needs_admin" });

    const patch = await authed("/v1/account", "PATCH", { displayName: "User u1", email: "new@example.com" }, token, noProviderEnv);
    expect(patch.status).toBe(403);
    expect(await patch.json()).toEqual({ error: NO_PROVIDER_ADDRESS_MESSAGE, code: "address_change_needs_admin" });
    // The wall stands: the address did not move.
    const row = await db().prepare("SELECT email FROM users WHERE id = ?").bind("u1").first<{ email: string }>();
    expect(row!.email).toBe("known@example.com");
  });

  it("is told an administrator has to set the password, and no password appears", async () => {
    await addUser("u1", "known@example.com", 0);
    const token = await sessionFor("known@example.com");
    const response = await authed("/v1/account/password", "POST", { password: "Passw0rd!x" }, token, noProviderEnv);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: NO_PROVIDER_PASSWORD_MESSAGE, code: "password_needs_admin" });
    const row = await db().prepare("SELECT has_password FROM users WHERE id = ?").bind("u1").first<{ has_password: number }>();
    expect(row!.has_password).toBe(0);
  });

  it("saves the name and reports the address separately, instead of losing both", async () => {
    await addUser("u1", "known@example.com", 0);
    const token = await sessionFor("known@example.com");

    const patch = await authed("/v1/account", "PATCH", { displayName: "Renamed", email: "new@example.com" }, token, noProviderEnv);
    expect(patch.status).toBe(200);
    const body = (await patch.json()) as { addressChange?: { code?: string }; user?: { displayName?: string; email?: string } };
    // The refusal travels in the body: the name saved, the address did not.
    expect(body.addressChange?.code).toBe("address_change_needs_admin");
    expect(body.user?.displayName).toBe("Renamed");
    expect(body.user?.email).toBe("known@example.com");

    const row = await db().prepare("SELECT display_name, email FROM users WHERE id = ?").bind("u1").first<{ display_name: string; email: string }>();
    expect(row!.display_name).toBe("Renamed");
    expect(row!.email).toBe("known@example.com");
  });

  it("still asks for the code when a provider is configured", async () => {
    await addUser("u1", "known@example.com", 0);
    const token = await sessionFor("known@example.com");
    const patch = await authed("/v1/account", "PATCH", { displayName: "User u1", email: "new@example.com" }, token);
    expect(patch.status).toBe(401);
    expect((await patch.json() as { code?: string }).code).toBe("address_code_required");
  });
});

describe("a name edit that rides along with a blocked address change", () => {
  it("saves the name and says the address needs its code", async () => {
    await addUser("u1", "known@example.com", 0);
    const token = await sessionFor("known@example.com");

    const patch = await authed("/v1/account", "PATCH", { displayName: "Renamed", email: "new@example.com" }, token);
    expect(patch.status).toBe(200);
    const body = (await patch.json()) as { addressChange?: { code?: string }; user?: { displayName?: string; email?: string } };
    expect(body.addressChange?.code).toBe("address_code_required");
    expect(body.user?.displayName).toBe("Renamed");
    expect(body.user?.email).toBe("known@example.com");
    const row = await db().prepare("SELECT display_name, email FROM users WHERE id = ?").bind("u1").first<{ display_name: string; email: string }>();
    expect(row!.display_name).toBe("Renamed");
    expect(row!.email).toBe("known@example.com");
  });

  it("leaves an address-only request refused, with nothing written", async () => {
    await addUser("u1", "known@example.com", 0);
    const token = await sessionFor("known@example.com");

    // No name change to save, so the refusal is the whole answer — and it is
    // still a refusal, not a 200 that quietly did nothing.
    const patch = await authed("/v1/account", "PATCH", { displayName: "User u1", email: "new@example.com" }, token);
    expect(patch.status).toBe(401);
    const row = await db().prepare("SELECT email FROM users WHERE id = ?").bind("u1").first<{ email: string }>();
    expect(row!.email).toBe("known@example.com");
  });

  it("still saves both when the code is right", async () => {
    await addUser("u1", "known@example.com", 0);
    const token = await sessionFor("known@example.com");
    const issued = await issueLoginCode(db(), { userId: "u1", purpose: "verify_address", nowMs: Date.now() });

    const patch = await authed("/v1/account", "PATCH", { displayName: "Renamed", email: "new@example.com", addressCode: (issued as { code: string }).code }, token);
    expect(patch.status).toBe(200);
    const body = (await patch.json()) as { addressChange?: unknown; user?: { displayName?: string; email?: string } };
    expect(body.addressChange).toBeUndefined();
    expect(body.user?.displayName).toBe("Renamed");
    expect(body.user?.email).toBe("new@example.com");
  });
});
