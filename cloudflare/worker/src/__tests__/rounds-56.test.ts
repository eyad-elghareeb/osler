/**
 * Round 56: duplicate guards decided by a read the write did not repeat.
 *
 * 1. issueVerifyEmail read the outstanding token, applied the one-minute
 *    resend cooldown to that read, then inserted unguarded: concurrent
 *    resends each saw the old (or no) token and each mailed a fresh link,
 *    walking past the mail-bomb guard the password-reset twin already
 *    enforces inside its INSERT.
 * 2. POST /v1/access/request checked for a pending twin, then inserted
 *    unguarded: concurrent asks from one address each filed a pending row,
 *    so the admin queue held duplicates that could each be approved.
 * 3. Cohort, semester and exam-folder creation (and folder rename) checked
 *    for the clash, then wrote unguarded: the unique index stopped the
 *    loser, but as a thrown 500 instead of the 409 the check promises.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { EMPTY_BILLING } from "../entitlements";
import worker, { issueVerifyEmail } from "../index";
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

const JWT_SECRET = "rounds56-secret";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID().slice(0, 8);
const B1 = `b1-${suffix}`;
const ADMIN = `u-inst-${suffix}`;
const VERIFY_USER = `u-verify-${suffix}`;
const CONFIG = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "invite", requestsOpen: true }, cohorts: { default: B1, hosts: {} } } });
const store = new Map<string, string>([["_osler.config.json", CONFIG]]);
const bucket = {
  get: async (key: string) => (store.has(key) ? { text: async () => store.get(key)!, body: new Response(store.get(key)!).body, httpMetadata: {}, customMetadata: {}, arrayBuffer: async () => enc.encode(store.get(key)!) } : null),
  head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e" } : null),
  put: async (key: string, v: any) => void store.set(key, typeof v === "string" ? v : await new Response(v).text()),
  delete: async (key: string) => void store.delete(key),
  list: async (o: { prefix?: string } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k, size: store.get(k)!.length, etag: "e" })), truncated: false, delimitedPrefixes: [] }),
};
let sent = 0;
const env = {
  ...testEnv, CONTENT: bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED,
  APP_ORIGIN: ALLOWED, EMAIL_FROM: "osler@example.com",
  EMAIL_SEND: { send: async () => { sent += 1; return { messageId: `m-${sent}` }; } },
} as any;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
let token = "";

async function call(method: string, path: string, body?: unknown, auth = true) {
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": "203.0.113.56" };
  if (auth) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, text, json };
}

beforeAll(async () => {
  const db = testEnv.DB;
  for (const t of ["users", "sessions", "user_scopes", "api_tokens", "access_requests", "admin_audit", "email_verify_tokens", "email_log"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await db.prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE access_requests (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, note TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT, invite_id TEXT, cohort_id TEXT)`).run();
  await db.prepare(`CREATE TABLE admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE email_verify_tokens (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, email TEXT, expires_at INTEGER, created_at INTEGER, used_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE email_log (id TEXT PRIMARY KEY, to_address TEXT, subject TEXT, provider TEXT, status TEXT, error TEXT, created_at INTEGER)`).run();
  const t = Date.now();
  for (const [id, role] of [[ADMIN, "admin"], [VERIFY_USER, "student"]] as const) {
    await db.prepare("INSERT INTO users (id, username, display_name, role, email, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind(id, id, id, role, `${id}@example.com`, B1, 1, t, t).run();
  }
  const sid = `s-${ADMIN}`;
  const payload = b64url(enc.encode(JSON.stringify({ sub: ADMIN, sid, role: "admin", exp: Math.floor((t + 7 * 86400_000) / 1000) })));
  token = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
  await db.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
    .bind(sid, ADMIN, await sha256b64(token), t + 7 * 86400_000, t, t).run();
  await adoptCohortSchema(db);
  await backfillCohortScope(db);
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0,
    { mode: "invite", guestsAllowed: false, requestsOpen: true, emailRequired: false, guestRenewalDays: null } as any,
    { defaultCohort: B1, hosts: {}, ids: [B1] } as any, new Set([ALLOWED]), null, EMPTY_BILLING);
});

describe("round 56", () => {
  it("concurrent verify resends mail exactly one fresh link", async () => {
    const t = Date.now();
    // An outstanding link mailed two minutes ago: past the cooldown, so a
    // resend may mail — but only one of the racing resends may.
    await testEnv.DB.prepare("INSERT INTO email_verify_tokens (id, user_id, token_hash, email, expires_at, created_at, used_at) VALUES (?,?,?,?,?,?,NULL)")
      .bind(`old-${suffix}`, VERIFY_USER, "hash-old", `${VERIFY_USER}@example.com`, t + 3600_000, t - 120_000).run();
    sent = 0;
    const results = await Promise.all([0, 1, 2, 3].map(() => issueVerifyEmail(env, VERIFY_USER, `${VERIFY_USER}@example.com`, true)));
    expect(results).toEqual([true, true, true, true]);
    expect(sent).toBe(1);
    const rows = await testEnv.DB.prepare("SELECT id, used_at FROM email_verify_tokens WHERE user_id = ?").bind(VERIFY_USER).all<any>();
    const live = (rows.results ?? []).filter((r: any) => r.used_at == null);
    expect(live).toHaveLength(1);
    expect(live[0].id).not.toBe(`old-${suffix}`);
  });

  it("concurrent access requests from one address file one pending row", async () => {
    const email = `asker-${suffix}@example.com`;
    const results = await Promise.all([0, 1, 2, 3].map(() =>
      call("POST", "/v1/access/request", { name: "Asker", email }, false)));
    expect(results.map((r) => r.status)).toEqual([202, 202, 202, 202]);
    const row = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM access_requests WHERE email = ? AND status = 'pending'").bind(email).first<{ n: number }>();
    expect(Number(row?.n)).toBe(1);
    // A decided request does not block a fresh ask.
    await testEnv.DB.prepare("UPDATE access_requests SET status = 'denied' WHERE email = ?").bind(email).run();
    const again = await call("POST", "/v1/access/request", { name: "Asker", email }, false);
    expect(again.status).toBe(202);
    const row2 = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM access_requests WHERE email = ? AND status = 'pending'").bind(email).first<{ n: number }>();
    expect(Number(row2?.n)).toBe(1);
  });

  it("concurrent cohort creates answer one 201 and one 409, never a 500", async () => {
    const id = `race-${suffix}`;
    const results = await Promise.all([0, 1].map(() => call("POST", "/v1/admin/cohorts", { id, label: "Race" })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const loser = results.find((r) => r.status === 409)!;
    expect(loser.json?.code).toBe("cohort_exists");
  });

  it("concurrent semester creates answer one 201 and one 409, never a 500", async () => {
    const slug = `s-${suffix}`;
    const results = await Promise.all([0, 1].map(() =>
      call("POST", `/v1/admin/cohorts/${B1}/semesters`, { slug, label: "Race semester" })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const loser = results.find((r) => r.status === 409)!;
    expect(loser.json?.code).toBe("semester_exists");
  });

  it("concurrent exam-folder creates answer one 201 and one 409, never a 500", async () => {
    const name = `Race folder ${suffix}`;
    const results = await Promise.all([0, 1].map(() => call("POST", "/v1/admin/exams/folders", { name })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it("concurrent exam-folder renames to one name answer one 200 and one 409", async () => {
    const a = await call("POST", "/v1/admin/exams/folders", { name: `Alpha ${suffix}` });
    const b = await call("POST", "/v1/admin/exams/folders", { name: `Beta ${suffix}` });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    const target = `Merged ${suffix}`;
    const results = await Promise.all([
      call("PATCH", `/v1/admin/exams/folders/${a.json.folder.id}`, { name: target }),
      call("PATCH", `/v1/admin/exams/folders/${b.json.folder.id}`, { name: target }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});
