/**
 * Security AUTH lane, round 5: staff-scope sync + mail cooldown residuals.
 *
 * 1. A name-only people edit clobbered grant-only staff power. Both edit
 *    doors (panel PATCH /v1/admin/users/:id and MCP update_user) filled the
 *    absent role from the EFFECTIVE legacy tier (`users.role` + user_scopes)
 *    and then re-synced the global staff grant from it on every edit. An
 *    account whose instance_admin / global content_admin power lives only
 *    in a staff_grants row reads as "student" to that tier, so a scoped
 *    batch_admin renaming them inside their own batch silently revoked the
 *    global grant — a people edit stripping staff power it may not touch.
 *    The sync now runs only when the role actually changes. The mirror
 *    direction drifted too: revoking a synced global grant left
 *    users.role / user_scopes naming the tier, and actorScopeFrom
 *    re-added the power from the mirror — the revoke changed nothing.
 *    A global revoke now clears the legacy tier it mirrors.
 *
 * 2. The authenticated password-reset request had no per-account cooldown.
 *    Every other mail door (unauthenticated reset, verify resend, login
 *    code) enforces one in D1; POST /v1/account/reset/request minted and
 *    mailed on every call, revoking the previous link each time — a stolen
 *    session (or a loop) could burn the relay quota and keep killing the
 *    owner's outstanding reset link, and a failed send left the old link
 *    dead beside an undelivered new one. It now follows the unauthenticated
 *    shape: cooldown-guarded mint, old links revoked only after delivery,
 *    undelivered token deleted on failure.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { EMPTY_BILLING } from "../entitlements";
import worker from "../index";
import { findTool, type McpCtx } from "../mcp/tools";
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

const JWT_SECRET = "auth-r5-staff-sync-secret";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID().slice(0, 8);
const B1 = `b1-${suffix}`;

const principals = {
  instance: { id: `u-inst-${suffix}`, role: "admin", cohort: B1, email: null as string | null },
  batchAdmin: { id: `u-ba-${suffix}`, role: "student", cohort: B1, email: null as string | null },
  // Instance power held ONLY as a staff_grants row; legacy tier reads student.
  grantInstance: { id: `u-gi-${suffix}`, role: "student", cohort: B1, email: null as string | null },
  // Global content power held ONLY as a staff_grants row.
  grantContent: { id: `u-gc-${suffix}`, role: "student", cohort: B1, email: null as string | null },
  // Legacy admin with its synced global grant: a real demotion must still
  // revoke the grant.
  legacyAdmin: { id: `u-la-${suffix}`, role: "admin", cohort: B1, email: null as string | null },
  student: { id: `u-st-${suffix}`, role: "student", cohort: B1, email: `student-${suffix}@example.com` },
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
  APP_ORIGIN: ALLOWED, RESEND_API_KEY: "test-key", EMAIL_FROM: "Osler <no-reply@example.com>",
} as any;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
const db = () => testEnv.DB;

let ipCounter = 0;
async function call(who: string, method: string, path: string, body?: unknown) {
  ipCounter += 1;
  const headers: Record<string, string> = {
    origin: ALLOWED, "cf-connecting-ip": `203.0.113.${ipCounter}`, authorization: `Bearer ${tokens[who]}`,
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, text, json };
}

async function grantLive(userId: string, role: string): Promise<boolean> {
  const row = await db().prepare(
    "SELECT id FROM staff_grants WHERE user_id = ? AND role = ? AND cohort_id IS NULL AND revoked_at IS NULL",
  ).bind(userId, role).first();
  return !!row;
}

beforeAll(async () => {
  for (const t of ["users", "sessions", "user_scopes", "api_tokens", "audit_log", "password_reset_tokens", "email_log"]) {
    await db().prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db().prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await db().prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await db().prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await db().prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await db().prepare(`CREATE TABLE password_reset_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL)`).run();
  const t = Date.now();
  for (const [name, p] of Object.entries(principals)) {
    await db().prepare("INSERT INTO users (id, username, display_name, role, email, cohort_id, sync_shard, created_at, updated_at, email_verified_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .bind(p.id, p.id, p.id, p.role, p.email, p.cohort, 1, t, t, t).run();
    const sid = `s-${p.id}`;
    const payload = b64url(enc.encode(JSON.stringify({ sub: p.id, sid, role: p.role, exp: Math.floor((t + 7 * 86400_000) / 1000) })));
    const token = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
    await db().prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
      .bind(sid, p.id, await sha256b64(token), t + 7 * 86400_000, t, t).run();
    tokens[name] = token;
  }
  await adoptCohortSchema(db());
  await backfillCohortScope(db());
  const grants: Array<[string, string, string, string | null]> = [
    [`g-ba-${suffix}`, principals.batchAdmin.id, "batch_admin", B1],
    [`g-gi-${suffix}`, principals.grantInstance.id, "instance_admin", null],
    [`g-gc-${suffix}`, principals.grantContent.id, "content_admin", null],
    [`g-la-${suffix}`, principals.legacyAdmin.id, "instance_admin", null],
  ];
  for (const [id, userId, role, cohortId] of grants) {
    await db().prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, granted_by, granted_at) VALUES (?,?,?,?,?,?)")
      .bind(id, userId, role, cohortId, principals.instance.id, t).run();
  }
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { defaultCohort: B1, hosts: {}, ids: [B1] } as any, new Set([ALLOWED]), null, EMPTY_BILLING);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a name-only people edit must not strip grant-only staff power", () => {
  it("panel: a scoped batch_admin renaming a grant-only instance admin keeps the grant", async () => {
    const res = await call("batchAdmin", "PATCH", `/v1/admin/users/${principals.grantInstance.id}`, { displayName: "Renamed Instance" });
    expect(res.status).toBe(200);
    expect(res.json.displayName).toBe("Renamed Instance");
    expect(await grantLive(principals.grantInstance.id, "instance_admin")).toBe(true);
  });

  it("panel: an instance admin renaming a grant-only global content admin keeps the grant", async () => {
    const res = await call("instance", "PATCH", `/v1/admin/users/${principals.grantContent.id}`, { displayName: "Renamed Content" });
    expect(res.status).toBe(200);
    expect(await grantLive(principals.grantContent.id, "content_admin")).toBe(true);
  });

  it("mcp: update_user rename by a scoped token keeps the grant-only instance grant", async () => {
    const mcpCtx = {
      env: { DB: db(), CONTENT: bucket },
      userId: principals.batchAdmin.id,
      username: principals.batchAdmin.id,
      tokenId: `tok-${suffix}`,
      scope: "content_admin",
      log: { info() {}, warn() {}, error() {} },
      audit: async () => {},
      r2Get: async () => null,
      uuid: () => crypto.randomUUID(),
    } as unknown as McpCtx;
    const out: any = await findTool("update_user")!.run(mcpCtx, { id: principals.grantInstance.id, displayName: "Renamed Via Mcp" });
    expect(out.ok).toBe(true);
    expect(await grantLive(principals.grantInstance.id, "instance_admin")).toBe(true);
  });

  it("a real demotion still revokes the synced global grant", async () => {
    const res = await call("instance", "PATCH", `/v1/admin/users/${principals.legacyAdmin.id}`, { role: "student" });
    expect(res.status).toBe(200);
    expect(await grantLive(principals.legacyAdmin.id, "instance_admin")).toBe(false);
  });

  it("revoking a synced global grant also clears the legacy tier it mirrors", async () => {
    // The other direction of the same drift: the grant row is revoked but
    // users.role / user_scopes still name the tier, and actorScopeFrom
    // re-adds the global power from the mirror — the revoke changed
    // nothing the account could do.
    const t = Date.now();
    const legacyInstance = `u-li-${suffix}`;
    const legacyContent = `u-lc-${suffix}`;
    await db().prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(legacyInstance, legacyInstance, legacyInstance, "admin", B1, 1, t, t).run();
    await db().prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(legacyContent, legacyContent, legacyContent, "student", B1, 1, t, t).run();
    await db().prepare("INSERT INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES (?,?,?,?)")
      .bind(legacyContent, "content_admin", t, principals.instance.id).run();
    await db().prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, granted_by, granted_at) VALUES (?,?,?,?,?,?)")
      .bind(`g-li-${suffix}`, legacyInstance, "instance_admin", null, principals.instance.id, t).run();
    await db().prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, granted_by, granted_at) VALUES (?,?,?,?,?,?)")
      .bind(`g-lc-${suffix}`, legacyContent, "content_admin", null, principals.instance.id, t).run();

    const revokeInstance = await call("instance", "DELETE", `/v1/admin/staff-grants/g-li-${suffix}`);
    expect(revokeInstance.status).toBe(200);
    const roleRow = await db().prepare("SELECT role FROM users WHERE id = ?").bind(legacyInstance).first<{ role: string }>();
    expect(roleRow?.role).toBe("student");

    const revokeContent = await call("instance", "DELETE", `/v1/admin/staff-grants/g-lc-${suffix}`);
    expect(revokeContent.status).toBe(200);
    const scopeRow = await db().prepare("SELECT scope FROM user_scopes WHERE user_id = ?").bind(legacyContent).first();
    expect(scopeRow).toBeNull();
  });
});

describe("authenticated reset request honours the per-account mail cooldown", () => {
  it("a second request inside the cooldown mails nothing and keeps the first link live", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const first = await call("student", "POST", "/v1/account/reset/request", {});
    expect(first.status).toBe(200);
    const second = await call("student", "POST", "/v1/account/reset/request", {});
    expect(second.status).toBe(200);
    const mails = fetchMock.mock.calls.filter((c) => String(c[0]).includes("api.resend.com"));
    expect(mails.length).toBe(1);
    const rows = (await db().prepare(
      "SELECT used_at FROM password_reset_tokens WHERE user_id = ?",
    ).bind(principals.student.id).all<{ used_at: number | null }>()).results ?? [];
    expect(rows.length).toBe(1);
    expect(rows[0].used_at).toBeNull();
  });

  it("a failed send keeps the previous link live and leaves no undelivered token", async () => {
    await db().prepare("DELETE FROM password_reset_tokens WHERE user_id = ?").bind(principals.student.id).run();
    const oldId = `old-reset-${suffix}`;
    await db().prepare(
      "INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at, created_at) VALUES (?, ?, 'old-hash', ?, NULL, ?)",
    ).bind(oldId, principals.student.id, Date.now() + 3600_000, Date.now() - 5 * 60_000).run();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 502 })));
    const res = await call("student", "POST", "/v1/account/reset/request", {});
    expect(res.status).toBe(200);
    const rows = (await db().prepare(
      "SELECT id, used_at FROM password_reset_tokens WHERE user_id = ?",
    ).bind(principals.student.id).all<{ id: string; used_at: number | null }>()).results ?? [];
    expect(rows).toEqual([{ id: oldId, used_at: null }]);
  });
});
