/**
 * AUTH lane security fixes (2027-01-01):
 *  1. A scoped batch/semester admin must not reset, sign out, unverify or
 *     re-home a staff account that merely studies in their batch — the
 *     instance admin included. Plain students in scope stay manageable.
 *  2. A passwordless (Google-created) account proves its address with a
 *     mailed code before self-deletion, like an address move.
 *  3. Login-code issuance is cumulatively capped (daily cap + escalating
 *     cooldown + failure lockout), still answering ok:true.
 *  4. Password-login lockout keys by resolved user id, not identifier
 *     spelling (username vs email share one budget).
 *  5. Account deletion purges admin_push_preferences, nulls
 *     cohorts.created_by, and discloses both in the residue record.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { EMPTY_BILLING } from "../entitlements";
import { passwordHash } from "../core";
import {
  LOGIN_CODE_DAILY_CAP,
  LOGIN_CODE_RESEND_MS,
  LOGIN_CODE_WINDOW_MS,
  NO_PROVIDER_DELETION_MESSAGE,
  addressProofRefusal,
  issueLoginCode,
  loginCodeCooldownMs,
} from "../login-codes";
import worker from "../index";
import { adoptCohortSchema, backfillCohortScope } from "./helpers/schema";

const enc = new TextEncoder();
function b64url(bytes: Uint8Array): string {
  let str = "";
  for (let i = 0; i < bytes.length; i += 0x8000) str += String.fromCharCode.apply(null, [...bytes.subarray(i, i + 0x8000)]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
const sha256b64 = async (v: string) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(v))));
const hmacb64 = async (v: string, secret: string) =>
  b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), enc.encode(v))));

const JWT_SECRET = "auth-lane-test-secret";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID().slice(0, 8);
const B1 = `b1-${suffix}`;
const B2 = `b2-${suffix}`;
const db = () => (testEnv as any).DB as D1Database;

const principals = {
  instance: { id: `u-inst-${suffix}`, role: "admin", cohort: B1, email: `inst-${suffix}@example.com`, hasPassword: 1 },
  batchAdmin: { id: `u-ba-${suffix}`, role: "student", cohort: B1, email: `ba-${suffix}@example.com`, hasPassword: 1 },
  contentAdmin: { id: `u-ca-${suffix}`, role: "student", cohort: B1, email: `ca-${suffix}@example.com`, hasPassword: 1 },
  legacyScope: { id: `u-ls-${suffix}`, role: "student", cohort: B1, email: `ls-${suffix}@example.com`, hasPassword: 1 },
  student: { id: `u-s1-${suffix}`, role: "student", cohort: B1, email: `s1-${suffix}@example.com`, hasPassword: 1 },
  studentB2: { id: `u-s2-${suffix}`, role: "student", cohort: B2, email: `s2-${suffix}@example.com`, hasPassword: 1 },
  googleUser: { id: `u-go-${suffix}`, role: "student", cohort: B1, email: `go-${suffix}@example.com`, hasPassword: 0 },
  loginUser: { id: `u-li-${suffix}`, role: "student", cohort: B1, email: `li-${suffix}@example.com`, hasPassword: 1 },
};
const tokens: Record<string, string> = {};
const CONFIG = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" }, cohorts: { default: B1, hosts: {} } } });
const store = new Map<string, string>([["_osler.config.json", CONFIG]]);
const bucket = {
  get: async (key: string) => (store.has(key) ? { text: async () => store.get(key)!, body: new Response(store.get(key)!).body, httpMetadata: {}, customMetadata: {}, arrayBuffer: async () => enc.encode(store.get(key)!) } : null),
  head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e" } : null),
  put: async (key: string, v: any) => void store.set(key, typeof v === "string" ? v : await new Response(v).text()),
  delete: async (key: string) => void store.delete(key),
  list: async (o: { prefix?: string } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k, size: store.get(k)!.length, etag: "e" })), truncated: false, delimitedPrefixes: [] }),
};
const env = {
  ...testEnv, CONTENT: bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED,
  RESEND_API_KEY: "test-key", EMAIL_FROM: "Osler <no-reply@example.com>",
} as any;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

async function call(who: string | null, method: string, path: string, body?: unknown, ip = "203.0.113.10", envOverride: any = env) {
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": ip };
  if (who) headers.authorization = `Bearer ${tokens[who]}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), envOverride, ctx);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, text, json };
}

beforeAll(async () => {
  const d = db();
  for (const t of [
    "users", "sessions", "content_objects", "user_scopes", "api_tokens", "admin_audit",
    "refresh_tokens", "login_codes", "login_failures", "password_reset_tokens",
    "email_verify_tokens", "mcp_oauth_codes", "auth_handoffs", "auth_identities",
    "webhooks", "support_messages", "support_threads", "support_tickets", "email_log",
    "entitlements", "push_subscriptions", "push_preferences", "admin_push_preferences",
    "account_deletion_intents",
  ]) {
    await d.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await d.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER, password_hash TEXT, password_salt TEXT, gemini_api_key TEXT, gemini_model TEXT, gemini_max_wait INTEGER)`).run();
  await d.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE refresh_tokens (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, session_id TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_used_at INTEGER DEFAULT 0)`).run();
  await d.prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await d.prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE content_objects (id TEXT PRIMARY KEY, r2_key_base TEXT, content_type TEXT, title TEXT, status TEXT, created_by TEXT, created_at INTEGER, updated_at INTEGER, published_r2_key TEXT, target_path TEXT, cohort_id TEXT DEFAULT 'default', semester_id TEXT, language TEXT, published_body_sha1 TEXT)`).run();
  await d.prepare(`CREATE TABLE login_codes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL)`).run();
  await d.prepare(`CREATE TABLE login_failures (identifier TEXT NOT NULL, ip TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0, locked_until INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (identifier, ip))`).run();
  await d.prepare(`CREATE TABLE password_reset_tokens (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, used_at INTEGER, created_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE email_verify_tokens (id TEXT PRIMARY KEY, user_id TEXT, email TEXT, token_hash TEXT, expires_at INTEGER, used_at INTEGER, created_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE mcp_oauth_codes (code_hash TEXT PRIMARY KEY, client_id TEXT, user_id TEXT, scope TEXT, redirect_uri TEXT, code_challenge TEXT, expires_at INTEGER, used_at INTEGER, created_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE auth_handoffs (id TEXT PRIMARY KEY, ticket_hash TEXT, user_id TEXT, expires_at INTEGER, used_at INTEGER, created_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE auth_identities (provider TEXT, provider_subject TEXT, user_id TEXT, provider_email TEXT, created_at INTEGER, PRIMARY KEY (provider, provider_subject))`).run();
  await d.prepare(`CREATE TABLE webhooks (id TEXT PRIMARY KEY, created_by TEXT)`).run();
  await d.prepare(`CREATE TABLE support_messages (id TEXT PRIMARY KEY, thread_id TEXT)`).run();
  await d.prepare(`CREATE TABLE support_threads (id TEXT PRIMARY KEY, user_id TEXT, username TEXT, subject TEXT, context TEXT, access_token_hash TEXT, deleted_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE support_tickets (id TEXT PRIMARY KEY, user_id TEXT, username TEXT, subject TEXT, message TEXT, context TEXT, reply TEXT, access_token_hash TEXT, deleted_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE email_log (id TEXT PRIMARY KEY, to_address TEXT, created_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE entitlements (id TEXT PRIMARY KEY, subject_type TEXT, subject_id TEXT, kind TEXT, item_key TEXT, source TEXT, granted_by TEXT)`).run();
  await d.prepare(`CREATE TABLE push_subscriptions (id TEXT PRIMARY KEY, user_id TEXT, endpoint TEXT)`).run();
  await d.prepare(`CREATE TABLE push_preferences (user_id TEXT PRIMARY KEY)`).run();
  await d.prepare(`CREATE TABLE admin_push_preferences (user_id TEXT PRIMARY KEY, ticket_created INTEGER DEFAULT 1, updated_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE account_deletion_intents (id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, requested_at INTEGER NOT NULL, actor_id TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', username TEXT NOT NULL, email TEXT, sync_shard INTEGER NOT NULL DEFAULT 1, completed_at INTEGER, outcome TEXT, exam_step_ran INTEGER, exam_attempts_removed INTEGER, detail TEXT)`).run();

  const t = Date.now();
  const loginPassword = await passwordHash("CorrectPass1!");
  for (const [name, p] of Object.entries(principals)) {
    const username = name === "loginUser" ? `loginuser-${suffix}` : p.id;
    await d.prepare("INSERT INTO users (id, username, display_name, role, email, cohort_id, sync_shard, created_at, updated_at, has_password, email_verified_at, password_hash, password_salt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(p.id, username, p.id, p.role, p.email, p.cohort, 1, t, t, p.hasPassword, t,
        name === "loginUser" ? loginPassword.hash : "old-hash",
        name === "loginUser" ? loginPassword.salt : "old-salt").run();
    const sid = `s-${p.id}`;
    const payload = b64url(enc.encode(JSON.stringify({ sub: p.id, sid, role: p.role, exp: Math.floor((t + 7 * 86400_000) / 1000) })));
    const token = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
    await d.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
      .bind(sid, p.id, await sha256b64(token), t + 7 * 86400_000, t, t).run();
    tokens[name] = token;
  }
  await adoptCohortSchema(d);
  await backfillCohortScope(d);
  await d.prepare("INSERT INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES (?,?,?,?)")
    .bind(principals.legacyScope.id, "content_admin", t, principals.instance.id).run();
  // The scoped actor manages both batches, so a cohort move between them
  // passes every scope check except the staff-target refusal under test.
  for (const [id, user, role, cohort] of [
    [`g-ba1-${suffix}`, principals.batchAdmin.id, "batch_admin", B1],
    [`g-ba2-${suffix}`, principals.batchAdmin.id, "batch_admin", B2],
    [`g-ca-${suffix}`, principals.contentAdmin.id, "content_admin", B1],
  ] as const) {
    await d.prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, granted_by, granted_at) VALUES (?,?,?,?,?,?)")
      .bind(id, user, role, cohort, principals.instance.id, t).run();
  }
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { defaultCohort: B1, hosts: {}, ids: [B1, B2] } as any, new Set([ALLOWED]), null, EMPTY_BILLING);
});

describe("scoped admin vs staff target accounts", () => {
  it("refuses password reset, session revoke, email unverify, membership and cohort move on the instance admin", async () => {
    const target = principals.instance.id;
    expect((await call("batchAdmin", "POST", `/v1/admin/users/${target}/reset-password`, { password: "AttackerPass1!" })).status).toBe(403);
    expect((await call("batchAdmin", "DELETE", `/v1/admin/users/${target}/sessions`)).status).toBe(403);
    expect((await call("batchAdmin", "PATCH", `/v1/admin/users/${target}/email-verification`, { verified: false })).status).toBe(403);
    expect((await call("batchAdmin", "PUT", `/v1/admin/users/${target}/cohorts`, { cohortIds: [B2], primaryId: B2 })).status).toBe(403);
    expect((await call("batchAdmin", "PATCH", `/v1/admin/users/${target}`, { cohortId: B2 })).status).toBe(403);

    const row = await db().prepare("SELECT password_hash, email_verified_at, cohort_id FROM users WHERE id = ?").bind(target)
      .first<{ password_hash: string; email_verified_at: number | null; cohort_id: string }>();
    expect(row!.password_hash).toBe("old-hash");
    expect(row!.email_verified_at).not.toBeNull();
    expect(row!.cohort_id).toBe(B1);
    const session = await db().prepare("SELECT revoked_at FROM sessions WHERE user_id = ?").bind(target).first<{ revoked_at: number | null }>();
    expect(session!.revoked_at).toBeNull();
  });

  it("refuses the same edits on grant-holding and legacy-scope staff", async () => {
    for (const target of [principals.contentAdmin.id, principals.legacyScope.id, principals.batchAdmin.id]) {
      expect((await call("batchAdmin", "POST", `/v1/admin/users/${target}/reset-password`, { password: "AttackerPass1!" })).status).toBe(403);
      expect((await call("batchAdmin", "DELETE", `/v1/admin/users/${target}/sessions`)).status).toBe(403);
      expect((await call("batchAdmin", "PATCH", `/v1/admin/users/${target}/email-verification`, { verified: false })).status).toBe(403);
      expect((await call("batchAdmin", "PUT", `/v1/admin/users/${target}/cohorts`, { cohortIds: [B1, B2], primaryId: B1 })).status).toBe(403);
    }
  });

  it("still manages a plain student in scope, and the instance admin is not refused", async () => {
    const target = principals.student.id;
    const cohorts = await call("batchAdmin", "PUT", `/v1/admin/users/${target}/cohorts`, { cohortIds: [B1, B2], primaryId: B1 });
    expect(cohorts.status).toBe(200);
    const unverify = await call("batchAdmin", "PATCH", `/v1/admin/users/${target}/email-verification`, { verified: false });
    expect(unverify.status).toBe(200);
    const reset = await call("batchAdmin", "POST", `/v1/admin/users/${target}/reset-password`, { password: "StudentPass1!" });
    expect(reset.status).toBe(200);
    const revoke = await call("batchAdmin", "DELETE", `/v1/admin/users/${target}/sessions`);
    expect(revoke.status).toBe(200);

    const byInstance = await call("instance", "POST", `/v1/admin/users/${principals.contentAdmin.id}/reset-password`, { password: "InstancePass1!" });
    expect(byInstance.status).toBe(200);
  });
});

describe("login-code cumulative limits", () => {
  it("escalates the cooldown with issuance and with exhausted codes", () => {
    expect(loginCodeCooldownMs(0, 0)).toBe(LOGIN_CODE_RESEND_MS);
    expect(loginCodeCooldownMs(1, 0)).toBe(LOGIN_CODE_RESEND_MS);
    expect(loginCodeCooldownMs(2, 0)).toBe(2 * 60 * 1000);
    expect(loginCodeCooldownMs(3, 0)).toBe(5 * 60 * 1000);
    expect(loginCodeCooldownMs(6, 0)).toBe(30 * 60 * 1000);
    expect(loginCodeCooldownMs(1, 1)).toBe(10 * 60 * 1000);
    expect(loginCodeCooldownMs(1, 3)).toBe(60 * 60 * 1000);
  });

  async function seedCodes(userId: string, count: number, lastCreated: number, attempts = 0) {
    for (let i = 0; i < count; i += 1) {
      const created = lastCreated - (count - 1 - i) * 60 * 60 * 1000;
      await db().prepare("INSERT INTO login_codes (id, user_id, purpose, code_hash, attempts, expires_at, consumed_at, created_at) VALUES (?,?,?,?,?,?,?,?)")
        .bind(`seed-${userId}-${i}-${suffix}`, userId, "login", `hash-${i}`, attempts, created + 600_000, created + 1, created).run();
    }
  }

  it("holds an escalating cooldown, then issues", async () => {
    const base = Date.now();
    await seedCodes(principals.loginUser.id, 3, base);
    const early = await issueLoginCode(db(), { userId: principals.loginUser.id, purpose: "login", nowMs: base + LOGIN_CODE_RESEND_MS + 1 });
    expect("retryAfterMs" in early).toBe(true);
    const later = await issueLoginCode(db(), { userId: principals.loginUser.id, purpose: "login", nowMs: base + 5 * 60 * 1000 + 1 });
    expect("code" in later).toBe(true);
  });

  it("locks issuance after an exhausted code", async () => {
    const base = Date.now();
    await seedCodes(principals.contentAdmin.id, 1, base, 5);
    const early = await issueLoginCode(db(), { userId: principals.contentAdmin.id, purpose: "login", nowMs: base + 5 * 60 * 1000 });
    expect("retryAfterMs" in early).toBe(true);
    const later = await issueLoginCode(db(), { userId: principals.contentAdmin.id, purpose: "login", nowMs: base + 10 * 60 * 1000 + 1 });
    expect("code" in later).toBe(true);
  });

  it("caps daily issuance and the request route still answers ok:true", async () => {
    const base = Date.now();
    await seedCodes(principals.student.id, LOGIN_CODE_DAILY_CAP, base);
    const capped = await issueLoginCode(db(), { userId: principals.student.id, purpose: "login", nowMs: base + 2 * 60 * 60 * 1000 });
    expect(capped).toEqual({ retryAfterMs: LOGIN_CODE_WINDOW_MS });

    const known = await call(null, "POST", "/v1/auth/code/request", { email: principals.student.email }, "198.51.100.11");
    const unknown = await call(null, "POST", "/v1/auth/code/request", { email: `nobody-${suffix}@example.com` }, "198.51.100.12");
    expect(known.status).toBe(200);
    expect(known.json).toEqual({ ok: true });
    expect(unknown.json).toEqual({ ok: true });
    const rows = await db().prepare("SELECT COUNT(*) AS n FROM login_codes WHERE user_id = ? AND purpose = 'login'")
      .bind(principals.student.id).first<{ n: number }>();
    expect(rows!.n).toBe(LOGIN_CODE_DAILY_CAP);
  });
});

describe("password login lockout keying", () => {
  it("shares one failure budget across username and email spellings", async () => {
    const ip = "198.51.100.77";
    const wrong = { password: "WrongPass1!" };
    for (let i = 0; i < 4; i += 1) {
      expect((await call(null, "POST", "/v1/auth/login", { identifier: `loginuser-${suffix}`, ...wrong }, ip)).status).toBe(401);
    }
    for (let i = 0; i < 4; i += 1) {
      expect((await call(null, "POST", "/v1/auth/login", { identifier: principals.loginUser.email.toUpperCase(), ...wrong }, ip)).status).toBe(401);
    }
    // Eight failures against one account: even the right password, under
    // either spelling, is locked out now.
    const locked = await call(null, "POST", "/v1/auth/login", { identifier: `loginuser-${suffix}`, password: "CorrectPass1!" }, ip);
    expect(locked.status).toBe(429);

    const rows = await db().prepare("SELECT identifier, failures FROM login_failures WHERE ip = ?").bind(ip)
      .all<{ identifier: string; failures: number }>();
    expect(rows.results).toEqual([{ identifier: `user:${principals.loginUser.id}`, failures: 8 }]);
  });
});

describe("passwordless self-deletion and deletion residue", () => {
  it("names the no-provider wall for deletion", () => {
    expect(addressProofRefusal({ providerReady: false, hasPassword: false, purpose: "deletion" })).toEqual({
      error: NO_PROVIDER_DELETION_MESSAGE,
      code: "deletion_needs_admin",
    });
    expect(addressProofRefusal({ providerReady: true, hasPassword: false, purpose: "deletion" })).toBeNull();
    expect(addressProofRefusal({ providerReady: false, hasPassword: true, purpose: "deletion" })).toBeNull();
  });

  it("refuses without the address code, then deletes with it and purges residue", async () => {
    const target = principals.googleUser.id;
    const t = Date.now();
    await db().prepare("INSERT INTO admin_push_preferences (user_id, ticket_created, updated_at) VALUES (?, 0, ?)")
      .bind(target, t).run();
    await db().prepare("UPDATE cohorts SET created_by = ? WHERE id = ?").bind(target, B1).run();
    await db().prepare("INSERT INTO login_failures (identifier, ip, failures, updated_at) VALUES (?, '198.51.100.99', 3, ?)")
      .bind(`user:${target}`, t).run();

    const noCode = await call("googleUser", "DELETE", "/v1/account", { confirm: "DELETE" }, "198.51.100.21");
    expect(noCode.status).toBe(401);
    expect(noCode.json.code).toBe("address_code_required");

    const noProviderEnv = { ...env, RESEND_API_KEY: undefined, EMAIL_FROM: undefined };
    const walled = await call("googleUser", "DELETE", "/v1/account", { confirm: "DELETE" }, "198.51.100.22", noProviderEnv);
    expect(walled.status).toBe(403);
    expect(walled.json.code).toBe("deletion_needs_admin");

    const stillThere = await db().prepare("SELECT id FROM users WHERE id = ?").bind(target).first();
    expect(stillThere).toBeTruthy();

    const issued = await issueLoginCode(db(), { userId: target, purpose: "verify_address", nowMs: Date.now() });
    expect("code" in issued).toBe(true);
    const deleted = await call("googleUser", "DELETE", "/v1/account",
      { confirm: "DELETE", addressCode: (issued as { code: string }).code }, "198.51.100.23");
    expect(deleted.status).toBe(200);
    expect(deleted.json).toEqual({ ok: true });

    expect(await db().prepare("SELECT id FROM users WHERE id = ?").bind(target).first()).toBeNull();
    expect(await db().prepare("SELECT user_id FROM admin_push_preferences WHERE user_id = ?").bind(target).first()).toBeNull();
    const cohort = await db().prepare("SELECT created_by FROM cohorts WHERE id = ?").bind(B1).first<{ created_by: string | null }>();
    expect(cohort!.created_by).toBeNull();
    expect(await db().prepare("SELECT identifier FROM login_failures WHERE identifier = ?").bind(`user:${target}`).first()).toBeNull();

    const intent = await db().prepare("SELECT detail FROM account_deletion_intents WHERE user_id = ?").bind(target)
      .first<{ detail: string }>();
    const detail = JSON.parse(intent!.detail);
    expect(detail.notRemoved.cohortCreator).toContain("admin_push_preferences");
    expect(detail.notRemoved.cohortCreator).toContain("cohorts.created_by");
    expect(detail.removed.admin_push_preferences).toBe(1);
    expect(detail.removed["cohorts.created_by"]).toBe(1);
  });
});
