/**
 * Batch-admin autonomy: a cohort-bound batch_admin must be able to run
 * their own batch end to end — content storage/publishing, support
 * tickets, paid entitlements, scoped stats, search reindex and their own
 * MCP token — without ever reading or writing another batch, while the
 * instance admin keeps the global surfaces unchanged.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { parseBillingSettings } from "../entitlements";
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

const JWT_SECRET = "scoped-autonomy-test-secret";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID().slice(0, 8);
const B1 = `a1-${suffix}`;
const B2 = `a2-${suffix}`;
const TICKET_B1 = `ticket-b1-${suffix}`;
const TICKET_B2 = `ticket-b2-${suffix}`;
const ENT_B2 = `ent-b2-${suffix}`;

const principals = {
  instance: { id: `u-inst-${suffix}`, role: "admin", cohort: B1 },
  batchAdmin: { id: `u-ba-${suffix}`, role: "student", cohort: B1 },
  contentAdmin: { id: `u-ca-${suffix}`, role: "student", cohort: B1 },
  studentB1: { id: `u-s1-${suffix}`, role: "student", cohort: B1 },
  studentB2: { id: `u-s2-${suffix}`, role: "student", cohort: B2 },
};
const tokens: Record<string, string> = {};
const CONFIG = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" }, cohorts: { default: B1, hosts: {} } } });
const store = new Map<string, string>([
  ["_osler.config.json", CONFIG],
  [`tenants/${B1}/content-staging/qbank/own-pack.json`, JSON.stringify({ questions: [] })],
  [`tenants/${B2}/content-staging/qbank/other-pack.json`, JSON.stringify({ questions: [] })],
  [`tenants/${B2}/content-files/qbank/other-secret.json`, JSON.stringify({ secret: B2 })],
]);
const bucket = {
  get: async (key: string) => (store.has(key) ? { text: async () => store.get(key)!, body: new Response(store.get(key)!).body, size: store.get(key)!.length, httpMetadata: {}, customMetadata: {}, arrayBuffer: async () => enc.encode(store.get(key)!) } : null),
  head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e" } : null),
  put: async (key: string, v: any) => void store.set(key, typeof v === "string" ? v : await new Response(v).text()),
  delete: async (key: string) => void store.delete(key),
  list: async (o: { prefix?: string } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k, size: store.get(k)!.length, etag: "e" })), truncated: false, delimitedPrefixes: [] }),
};
const env = { ...testEnv, CONTENT: bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

async function call(who: string, method: string, path: string, body?: unknown, bearer?: string) {
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": "203.0.113.11", authorization: `Bearer ${bearer ?? tokens[who]}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, text, json };
}

beforeAll(async () => {
  const db = testEnv.DB;
  for (const t of ["users", "sessions", "content_objects", "user_scopes", "api_tokens", "support_tickets", "support_threads", "entitlements", "admin_audit", "content_publish_batches"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await db.prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE content_objects (id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT, status TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, published_r2_key TEXT, target_path TEXT, cohort_id TEXT NOT NULL DEFAULT 'default', semester_id TEXT, language TEXT, published_body_sha1 TEXT)`).run();
  await db.prepare(`CREATE TABLE support_tickets (id TEXT PRIMARY KEY, user_id TEXT, username TEXT, source TEXT, category TEXT, subject TEXT, message TEXT, context TEXT, status TEXT DEFAULT 'open', reply TEXT, created_at INTEGER, updated_at INTEGER, resolved_at INTEGER, thread_id TEXT, version INTEGER DEFAULT 1, deleted_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE support_threads (id TEXT PRIMARY KEY, user_id TEXT, username TEXT, cohort_id TEXT, status TEXT DEFAULT 'open', version INTEGER DEFAULT 1, created_at INTEGER, updated_at INTEGER, resolved_at INTEGER, deleted_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE entitlements (id TEXT PRIMARY KEY, subject_type TEXT, subject_id TEXT, kind TEXT, item_key TEXT, source TEXT DEFAULT 'manual', note TEXT, granted_by TEXT, granted_at INTEGER, expires_at INTEGER, revoked_at INTEGER, revoked_by TEXT, cohort_id TEXT, semester_id TEXT)`).run();
  await db.prepare(`CREATE TABLE admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE content_publish_batches (id TEXT PRIMARY KEY, actor_id TEXT, created_at INTEGER, files INTEGER, published INTEGER, failed INTEGER, status TEXT, undone_at INTEGER)`).run();
  const t = Date.now();
  for (const [name, p] of Object.entries(principals)) {
    await db.prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(p.id, p.id, p.id, p.role, p.cohort, 1, t, t).run();
    const sid = `s-${p.id}`;
    const payload = b64url(enc.encode(JSON.stringify({ sub: p.id, sid, role: p.role, exp: Math.floor((t + 7 * 86400_000) / 1000) })));
    const token = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
    await db.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
      .bind(sid, p.id, await sha256b64(token), t + 7 * 86400_000, t, t).run();
    tokens[name] = token;
  }
  await adoptCohortSchema(db);
  await backfillCohortScope(db);
  await db.prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, granted_by, granted_at) VALUES (?,?,?,?,?,?)")
    .bind(`g-ba-${suffix}`, principals.batchAdmin.id, "batch_admin", B1, principals.instance.id, t).run();
  await db.prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, granted_by, granted_at) VALUES (?,?,?,?,?,?)")
    .bind(`g-ca-${suffix}`, principals.contentAdmin.id, "content_admin", B1, principals.instance.id, t).run();
  for (const [id, cohort, by] of [[`obj-b1-${suffix}`, B1, principals.contentAdmin.id], [`obj-b2-${suffix}`, B2, principals.instance.id]] as const) {
    await db.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, target_path, cohort_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .bind(id, `content-files/qbank/${id}`, "quiz", id, "published", by, t, t, id, cohort).run();
  }
  for (const [ticket, cohort, user] of [[TICKET_B1, B1, principals.studentB1.id], [TICKET_B2, B2, principals.studentB2.id]] as const) {
    await db.prepare("INSERT INTO support_threads (id, user_id, username, cohort_id, status, version, created_at, updated_at) VALUES (?,?,?,?, 'open', 1, ?, ?)")
      .bind(`thread-${ticket}`, user, user, cohort, t, t).run();
    await db.prepare("INSERT INTO support_tickets (id, user_id, username, source, category, subject, message, status, created_at, updated_at, thread_id, version) VALUES (?,?,?,?,?,?,?,?,?,?,?,1)")
      .bind(ticket, user, user, "app", "bug", `subject-${cohort}`, `message-${cohort}`, "open", t, t, `thread-${ticket}`).run();
  }
  await db.prepare("INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, granted_by, granted_at, cohort_id) VALUES (?,?,?,?,?,?,?,?)")
    .bind(ENT_B2, "user", principals.studentB2.id, "plan", "pro", principals.instance.id, t, B2).run();
  await db.prepare("INSERT INTO content_publish_batches (id, actor_id, created_at, files, published, failed, status) VALUES (?,?,?,?,0,0,'open')")
    .bind(`batch-other-${suffix}`, principals.instance.id, t, 3).run();
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { defaultCohort: B1, hosts: {}, ids: [B1, B2] } as any, new Set([ALLOWED]), null,
    parseBillingSettings({ plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD" }], paidPacks: [] }));
});

describe("batch admin autonomy within scope", () => {
  it("capabilities name the batch surfaces, not the instance ones", async () => {
    const me = await call("batchAdmin", "GET", "/v1/admin/me");
    expect(me.status).toBe(200);
    expect(me.json.capabilities.bulkStorage).toBe(true);
    expect(me.json.capabilities.viewStats).toBe(true);
    expect(me.json.capabilities.manageInstance).toBe(false);
    expect(me.json.capabilities.viewAudit).toBe(false);
  });

  it("stats count only the admin's batch; instance stats stay global", async () => {
    const scoped = await call("batchAdmin", "GET", "/v1/admin/stats");
    expect(scoped.status).toBe(200);
    expect(scoped.json.contentCount).toBe(1);
    expect(scoped.json.userCount).toBe(4);
    expect(scoped.json.ticketCount).toBe(1);
    const global = await call("instance", "GET", "/v1/admin/stats");
    expect(global.status).toBe(200);
    expect(global.json.contentCount).toBe(2);
    expect(global.json.ticketCount).toBe(2);
  });

  it("tickets: list, thread, reply and badge stay inside the batch", async () => {
    const list = await call("batchAdmin", "GET", "/v1/admin/tickets");
    expect(list.status).toBe(200);
    expect(list.text).toContain(TICKET_B1);
    expect(list.text).not.toContain(TICKET_B2);
    expect(list.json.openCount).toBe(1);
    const thread = await call("batchAdmin", "GET", `/v1/admin/tickets/${TICKET_B2}/thread`);
    expect(thread.status).toBe(403);
    expect(thread.text).not.toContain(`message-${B2}`);
    const patchOther = await call("batchAdmin", "PATCH", `/v1/admin/tickets/${TICKET_B2}`, { expectedVersion: 1, status: "resolved", reply: "hijack" });
    expect(patchOther.status).toBe(403);
    const row = await testEnv.DB.prepare("SELECT status, reply FROM support_tickets WHERE id = ?").bind(TICKET_B2).first<any>();
    expect(row.status).toBe("open");
    expect(row.reply).toBeFalsy();
    const badges = await call("batchAdmin", "GET", "/v1/admin/badges");
    expect(badges.json.openTicketCount).toBe(1);
    const patchOwn = await call("batchAdmin", "PATCH", `/v1/admin/tickets/${TICKET_B1}`, { expectedVersion: 1, status: "in_progress", reply: "on it" });
    expect(patchOwn.status).toBe(200);
    const ca = await call("contentAdmin", "GET", "/v1/admin/tickets");
    expect(ca.status).toBe(403);
  });

  it("entitlements: grant/revoke/view inside the batch only", async () => {
    const plans = await call("batchAdmin", "GET", "/v1/admin/billing/plans");
    expect(plans.status).toBe(200);
    expect(plans.text).toContain("pro");
    const putPlans = await call("batchAdmin", "PUT", "/v1/admin/billing/plans", { plans: [], paidPacks: [] });
    expect(putPlans.status).toBe(403);

    const own = await call("batchAdmin", "POST", "/v1/admin/entitlements", {
      subjectType: "user", subjectId: principals.studentB1.id, kind: "plan", planId: "pro", cohortId: B1,
    });
    expect(own.status).toBe(200);
    const crossUser = await call("batchAdmin", "POST", "/v1/admin/entitlements", {
      subjectType: "user", subjectId: principals.studentB2.id, kind: "plan", planId: "pro", cohortId: B1,
    });
    expect(crossUser.status).toBe(403);
    const crossCohort = await call("batchAdmin", "POST", "/v1/admin/entitlements", {
      subjectType: "cohort", subjectId: B2, kind: "plan", planId: "pro",
    });
    expect(crossCohort.status).toBe(403);
    const unscoped = await call("batchAdmin", "POST", "/v1/admin/entitlements", {
      subjectType: "user", subjectId: principals.studentB1.id, kind: "plan", planId: "pro",
    });
    expect(unscoped.status).toBe(403);

    const viewOwn = await call("batchAdmin", "GET", `/v1/admin/billing/access?userId=${principals.studentB1.id}&cohortId=${B1}`);
    expect(viewOwn.status).toBe(200);
    const viewOther = await call("batchAdmin", "GET", `/v1/admin/billing/access?userId=${principals.studentB2.id}&cohortId=${B2}`);
    expect(viewOther.status).toBe(403);
    const listOther = await call("batchAdmin", "GET", `/v1/admin/entitlements?subjectType=user&subjectId=${principals.studentB2.id}`);
    expect(listOther.status).toBe(403);
    const revokeOther = await call("batchAdmin", "DELETE", `/v1/admin/entitlements/${ENT_B2}`);
    expect(revokeOther.status).toBe(403);
    const still = await testEnv.DB.prepare("SELECT revoked_at FROM entitlements WHERE id = ?").bind(ENT_B2).first<any>();
    expect(still.revoked_at).toBeFalsy();
    const revokeOwn = await call("batchAdmin", "DELETE", `/v1/admin/entitlements/${own.json.id}`);
    expect(revokeOwn.status).toBe(200);
  });

  it("content storage and publishing work in the batch, never across it", async () => {
    const keys = await call("batchAdmin", "GET", "/v1/admin/content/r2-keys?scope=content-staging");
    expect(keys.status).toBe(200);
    expect(keys.text).toContain("own-pack.json");
    expect(keys.text).not.toContain("other-pack.json");
    const readOther = await call("batchAdmin", "GET", `/c/${B2}/v1/admin/content/r2-content?key=content-files/qbank/other-secret.json`);
    expect(readOther.status).toBe(403);
    expect(readOther.text).not.toContain(B2);
    const publish = await call("batchAdmin", "POST", "/v1/admin/content/publish-staged", { keys: ["content-staging/qbank/own-pack.json"] });
    expect(publish.status).toBe(200);
    expect(store.has(`tenants/${B1}/content-files/qbank/own-pack.json`)).toBe(true);
    const caPublish = await call("contentAdmin", "POST", "/v1/admin/content/publish-staged", { keys: ["content-staging/qbank/own-pack.json"] });
    expect(caPublish.status).toBe(403);
    const batches = await call("batchAdmin", "GET", "/v1/admin/content/batches");
    expect(batches.status).toBe(200);
    expect(batches.text).not.toContain(`batch-other-${suffix}`);
    const search = await call("batchAdmin", "GET", "/v1/admin/search/status");
    expect(search.status).toBe(200);
    const searchOther = await call("batchAdmin", "GET", `/c/${B2}/v1/admin/search/status`);
    expect(searchOther.status).toBe(403);
  });

  it("own MCP token: minted by the batch admin, confined to the batch", async () => {
    const mint = await call("batchAdmin", "POST", "/v1/admin/tokens", { name: "batch agent", scope: "admin" });
    expect(mint.status).toBe(201);
    expect(mint.json.scope).toBe("content_admin");
    const mcp = (path: string, name: string, args: unknown) =>
      call("batchAdmin", "POST", path, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, mint.json.token);
    const list = await mcp(`/c/${B1}/v1/mcp`, "list_tickets", {});
    expect(list.status).toBe(200);
    expect(list.text).toContain(TICKET_B1);
    expect(list.text).not.toContain(TICKET_B2);
    const getOther = await mcp(`/c/${B1}/v1/mcp`, "get_ticket", { id: TICKET_B2 });
    expect(getOther.text).not.toContain(`message-${B2}`);
    const crossPath = await mcp(`/c/${B2}/v1/mcp`, "list_tickets", {});
    expect(crossPath.text).not.toContain(TICKET_B2);
  });
});
