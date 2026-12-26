/**
 * Access-request decide races: two admins (or a double-click retry) deciding
 * the same pending request at once. Exactly one decision may land — the
 * loser gets a 409, mints no orphan invite, and writes no audit row claiming
 * a decision that never happened. A denied applicant must never receive a
 * working invite code from the racing approve.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { EMPTY_BILLING } from "../entitlements";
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

const JWT_SECRET = "access-decide-race-secret";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID().slice(0, 8);
const B1 = `b1-${suffix}`;
const ADMIN = `u-inst-${suffix}`;
const TARGET = `u-tg-${suffix}`;
const CONFIG = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" }, cohorts: { default: B1, hosts: {} } } });
const store = new Map<string, string>([["_osler.config.json", CONFIG]]);
const bucket = {
  get: async (key: string) => (store.has(key) ? { text: async () => store.get(key)!, body: new Response(store.get(key)!).body, httpMetadata: {}, customMetadata: {}, arrayBuffer: async () => enc.encode(store.get(key)!) } : null),
  head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e" } : null),
  put: async (key: string, v: any) => void store.set(key, typeof v === "string" ? v : await new Response(v).text()),
  delete: async (key: string) => void store.delete(key),
  list: async (o: { prefix?: string } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k, size: store.get(k)!.length, etag: "e" })), truncated: false, delimitedPrefixes: [] }),
};
const env = { ...testEnv, CONTENT: bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
let token = "";

async function call(method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": "203.0.113.10", authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, text, json };
}

async function seedRequest(id: string) {
  await testEnv.DB.prepare("INSERT INTO access_requests (id, name, email, status, created_at, cohort_id) VALUES (?,?,?,?,?,?)")
    .bind(id, "Applicant", `${id}@example.com`, "pending", Date.now(), B1).run();
}
async function requestRow(id: string) {
  return testEnv.DB.prepare("SELECT status, invite_id FROM access_requests WHERE id = ?").bind(id).first<{ status: string; invite_id: string | null }>();
}
async function inviteCount() {
  const row = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM invites").first<{ n: number }>();
  return Number(row?.n ?? 0);
}

beforeAll(async () => {
  const db = testEnv.DB;
  for (const t of ["users", "sessions", "user_scopes", "api_tokens", "access_requests", "invites", "admin_audit"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await db.prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE access_requests (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, note TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT, invite_id TEXT, cohort_id TEXT)`).run();
  await db.prepare(`CREATE TABLE invites (id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, code_hint TEXT NOT NULL, cohort_id TEXT NOT NULL DEFAULT 'default', semester_id TEXT, note TEXT, max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, expires_at INTEGER, revoked_at INTEGER, created_by TEXT, created_at INTEGER NOT NULL)`).run();
  await db.prepare(`CREATE TABLE admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
  const t = Date.now();
  for (const [id, role] of [[ADMIN, "admin"], [TARGET, "student"]] as const) {
    await db.prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(id, id, id, role, B1, 1, t, t).run();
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
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { defaultCohort: B1, hosts: {}, ids: [B1] } as any, new Set([ALLOWED]), null, EMPTY_BILLING);
});

describe("access request decide races", () => {
  it("two concurrent approves mint exactly one invite; the loser is a 409 with no code", async () => {
    const id = `req-aa-${suffix}`;
    await seedRequest(id);
    const before = await inviteCount();
    const [a, b] = await Promise.all([
      call("POST", "/v1/admin/access/requests/decide", { id, decision: "approve" }),
      call("POST", "/v1/admin/access/requests/decide", { id, decision: "approve" }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.json?.code).toBe("access_request_decided");
    expect(loser.json?.inviteId).toBeUndefined();
    expect(await inviteCount()).toBe(before + 1);
    const row = await requestRow(id);
    expect(row?.status).toBe("approved");
    const winner = a.status === 200 ? a : b;
    expect(row?.invite_id).toBe(winner.json.inviteId);
  });

  it("approve racing deny: exactly one lands and a denied request holds no invite", async () => {
    const id = `req-ad-${suffix}`;
    await seedRequest(id);
    const before = await inviteCount();
    const [approve, deny] = await Promise.all([
      call("POST", "/v1/admin/access/requests/decide", { id, decision: "approve" }),
      call("POST", "/v1/admin/access/requests/decide", { id, decision: "deny" }),
    ]);
    expect([approve.status, deny.status].sort()).toEqual([200, 409]);
    const row = await requestRow(id);
    if (row?.status === "denied") {
      expect(deny.status).toBe(200);
      expect(approve.json?.code).toBe("access_request_decided");
      expect(approve.json?.inviteId).toBeUndefined();
      expect(row.invite_id).toBeNull();
      expect(await inviteCount()).toBe(before);
    } else {
      expect(row?.status).toBe("approved");
      expect(approve.status).toBe(200);
      expect(await inviteCount()).toBe(before + 1);
    }
  });

  it("two concurrent denies: one lands, the other is a 409, one audit row", async () => {
    const id = `req-dd-${suffix}`;
    await seedRequest(id);
    const [a, b] = await Promise.all([
      call("POST", "/v1/admin/access/requests/decide", { id, decision: "deny" }),
      call("POST", "/v1/admin/access/requests/decide", { id, decision: "deny" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((await requestRow(id))?.status).toBe("denied");
    const audits = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'deny_access_request' AND target_id = ?").bind(id).first<{ n: number }>();
    expect(Number(audits?.n ?? 0)).toBe(1);
  });

  it("concurrent duplicate staff grants: both succeed, one live grant, no 500", async () => {
    const body = { userId: TARGET, role: "content_admin", cohortId: B1 };
    const [a, b] = await Promise.all([
      call("POST", "/v1/admin/staff-grants", body),
      call("POST", "/v1/admin/staff-grants", body),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.json.id).toBe(b.json.id);
    const rows = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM staff_grants WHERE user_id = ? AND role = 'content_admin' AND cohort_id = ? AND revoked_at IS NULL")
      .bind(TARGET, B1).first<{ n: number }>();
    expect(Number(rows?.n ?? 0)).toBe(1);
  });
});
