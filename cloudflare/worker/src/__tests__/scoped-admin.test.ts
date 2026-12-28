/**
 * Scoped staff: a batch_admin and a content_admin bound to one cohort by a
 * staff_grants row (plain student role, no legacy scope) must be confined to
 * that batch on every admin surface, while the instance admin stays global.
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

const JWT_SECRET = "scoped-admin-test-secret";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID().slice(0, 8);
const B1 = `b1-${suffix}`;
const B2 = `b2-${suffix}`;
const OBJ_B1 = `obj-b1-${suffix}`;
const OBJ_B2 = `obj-b2-${suffix}`;

const principals = {
  instance: { id: `u-inst-${suffix}`, role: "admin", cohort: B1 },
  batchAdmin: { id: `u-ba-${suffix}`, role: "student", cohort: B1 },
  contentAdmin: { id: `u-ca-${suffix}`, role: "student", cohort: B1 },
  studentB1: { id: `u-s1-${suffix}`, role: "student", cohort: B1 },
  studentB2: { id: `u-s2-${suffix}`, role: "student", cohort: B2 },
  target: { id: `u-tg-${suffix}`, role: "student", cohort: B1 },
  legacyGlobal: { id: `u-lg-${suffix}`, role: "student", cohort: B2 },
  // Student in B2, content_admin only in B1: the unscoped scope resolves
  // to the B2 membership while isStaff is true from the B1 grant.
  crossStaff: { id: `u-xs-${suffix}`, role: "student", cohort: B2 },
  // No cohort at all: no membership row, no legacy mirror.
  outsider: { id: `u-out-${suffix}`, role: "student", cohort: "" },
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
const env = { ...testEnv, CONTENT: bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

async function call(who: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": "203.0.113.10", authorization: `Bearer ${tokens[who]}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, text, json };
}

beforeAll(async () => {
  const db = testEnv.DB;
  for (const t of ["users", "sessions", "content_objects", "user_scopes", "api_tokens", "audit_log"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await db.prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE content_objects (id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT, status TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, published_r2_key TEXT, target_path TEXT, cohort_id TEXT NOT NULL DEFAULT 'default', semester_id TEXT, language TEXT, published_body_sha1 TEXT)`).run();
  const t = Date.now();
  for (const p of Object.values(principals)) {
    await db.prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(p.id, p.id, p.id, p.role, p.cohort, 1, t, t).run();
    const sid = `s-${p.id}`;
    const payload = b64url(enc.encode(JSON.stringify({ sub: p.id, sid, role: p.role, exp: Math.floor((t + 7 * 86400_000) / 1000) })));
    const token = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
    await db.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
      .bind(sid, p.id, await sha256b64(token), t + 7 * 86400_000, t, t).run();
    tokens[Object.keys(principals).find((k) => (principals as any)[k].id === p.id)!] = token;
  }
  await adoptCohortSchema(db);
  await backfillCohortScope(db);
  // Semesters inside B1.
  await db.prepare("INSERT OR IGNORE INTO semesters (id, cohort_id, slug, label, created_at, updated_at) VALUES (?,?,?,?,?,?)")
    .bind(`${B1}:s9`, B1, "s9", "Semester 9", t, t).run();
  // A legacy GLOBAL content_admin: the tier lives only in user_scopes.
  await db.prepare("INSERT INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES (?,?,?,?)")
    .bind(principals.legacyGlobal.id, "content_admin", t, principals.instance.id).run();
  // The scoped grants under test.
  await db.prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, granted_by, granted_at) VALUES (?,?,?,?,?,?)")
    .bind(`g-ba-${suffix}`, principals.batchAdmin.id, "batch_admin", B1, principals.instance.id, t).run();
  await db.prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, granted_by, granted_at) VALUES (?,?,?,?,?,?)")
    .bind(`g-ca-${suffix}`, principals.contentAdmin.id, "content_admin", B1, principals.instance.id, t).run();
  await db.prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, granted_by, granted_at) VALUES (?,?,?,?,?,?)")
    .bind(`g-xs-${suffix}`, principals.crossStaff.id, "content_admin", B1, principals.instance.id, t).run();
  for (const [id, cohort, by] of [[OBJ_B1, B1, principals.contentAdmin.id], [OBJ_B2, B2, principals.instance.id]] as const) {
    await db.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, target_path, cohort_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .bind(id, `content-files/qbank/${id}`, "quiz", id, "draft", by, t, t, id, cohort).run();
  }
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { defaultCohort: B1, hosts: {}, ids: [B1, B2] } as any, new Set([ALLOWED]), null, EMPTY_BILLING);
});

describe("scoped staff identity", () => {
  it("batch_admin enters with batch capabilities, not instance", async () => {
    const me = await call("batchAdmin", "GET", "/v1/admin/me");
    expect(me.status).toBe(200);
    expect(me.json.capabilities.manageUsers).toBe(true);
    expect(me.json.capabilities.approveContent).toBe(true);
    expect(me.json.capabilities.manageInstance).toBe(false);
    expect(me.json.capabilities.viewAudit).toBe(false);
    expect(me.json.scope).toMatchObject({ global: false, instance: false, batches: [B1] });
  });
  it("content_admin authors only", async () => {
    const me = await call("contentAdmin", "GET", "/v1/admin/me");
    expect(me.status).toBe(200);
    expect(me.json.capabilities.manageContent).toBe(true);
    expect(me.json.capabilities.manageUsers).toBe(false);
    expect(me.json.capabilities.approveContent).toBe(false);
  });
  it("plain student is refused the panel", async () => {
    const me = await call("studentB1", "GET", "/v1/admin/me");
    expect([401, 403]).toContain(me.status);
  });
});

describe("cohort confinement", () => {
  it("cohort registry shows only own batch", async () => {
    const res = await call("batchAdmin", "GET", "/v1/admin/cohorts");
    expect(res.status).toBe(200);
    expect(res.json.cohorts).toEqual([B1]);
    expect(JSON.stringify(res.json.registry)).not.toContain(B2);
  });
  it("content list ?cohort=all stays inside own batches", async () => {
    const res = await call("batchAdmin", "GET", "/v1/admin/content?status=all&cohort=all");
    expect(res.status).toBe(200);
    expect(res.text).toContain(OBJ_B1);
    expect(res.text).not.toContain(OBJ_B2);
  });
  it("content list naming another batch is refused", async () => {
    const res = await call("batchAdmin", "GET", `/v1/admin/content?cohort=${B2}`);
    expect(res.status).toBe(403);
  });
  it("by-id read of another batch's object is refused", async () => {
    const res = await call("batchAdmin", "GET", `/v1/admin/content/${OBJ_B2}`);
    expect([403, 404]).toContain(res.status);
    const own = await call("batchAdmin", "GET", `/v1/admin/content/${OBJ_B1}`);
    expect(own.status).toBe(200);
  });
  it("users list hides the other batch; detail refused", async () => {
    const list = await call("batchAdmin", "GET", "/v1/admin/users?cohort=all");
    expect(list.status).toBe(200);
    expect(list.text).toContain(principals.studentB1.id);
    expect(list.text).not.toContain(principals.studentB2.id);
    const detail = await call("batchAdmin", "GET", `/v1/admin/users/${principals.studentB2.id}`);
    expect([403, 404]).toContain(detail.status);
  });
  it("users list follows live memberships, not only the home cohort column", async () => {
    // Multi-membership: home batch B2, also a live member of B1. The
    // checklist made them a B1 student, so B1's people list must show them
    // even though users.cohort_id still says B2. A membership they LEFT
    // must not resurrect them.
    const db = testEnv.DB;
    const t = Date.now();
    const multi = `u-multi-${suffix}`;
    const lefty = `u-lefty-${suffix}`;
    for (const id of [multi, lefty]) {
      await db.prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
        .bind(id, id, id, "student", B2, 1, t, t).run();
      await db.prepare("INSERT INTO user_cohorts (user_id, cohort_id, role, is_primary, source, joined_at) VALUES (?,?, 'student', 1, 'manual', ?)")
        .bind(id, B2, t).run();
    }
    await db.prepare("INSERT INTO user_cohorts (user_id, cohort_id, role, is_primary, source, joined_at) VALUES (?,?, 'student', 0, 'manual', ?)")
      .bind(multi, B1, t).run();
    await db.prepare("INSERT INTO user_cohorts (user_id, cohort_id, role, is_primary, source, joined_at, left_at) VALUES (?,?, 'student', 0, 'manual', ?, ?)")
      .bind(lefty, B1, t, t + 1).run();

    const scoped = await call("batchAdmin", "GET", "/v1/admin/users?cohort=all&limit=100");
    expect(scoped.status).toBe(200);
    const scopedIds = scoped.json.users.map((u: any) => u.id);
    expect(scopedIds).toContain(multi);
    expect(scopedIds).not.toContain(lefty);
    expect(scopedIds).not.toContain(principals.studentB2.id);
    expect(scoped.json.total).toBe(scopedIds.length);

    const named = await call("instance", "GET", `/v1/admin/users?cohort=${B1}&limit=100`);
    expect(named.status).toBe(200);
    const namedIds = named.json.users.map((u: any) => u.id);
    expect(namedIds).toContain(multi);
    expect(namedIds).not.toContain(lefty);
    expect(named.json.total).toBe(namedIds.length);
  });
  it("instance surfaces refuse scoped staff", async () => {
    for (const path of ["/v1/admin/audit", "/v1/admin/ai/status", "/v1/admin/ai/caps"]) {
      const res = await call("batchAdmin", "GET", path);
      expect({ path, status: res.status }).toEqual({ path, status: 403 });
    }
  });
  it("staff workspace resolves to the grant batch, never the student batch", async () => {
    // crossStaff studies in B2 and authors only in B1. On a staff
    // surface the seam selects the workspace among grants, so the
    // unscoped admin path acts in B1 — writes land under B1's prefix
    // and B2's rows/bytes stay unreachable, instead of the B2
    // membership scoping staff work (the old lockout/leak shape).
    const packKey = `content-files/quiz/pack-${suffix}.json`;
    store.set(`tenants/${B2}/${packKey}`, JSON.stringify({ questions: [] }));
    const byKey = await call("crossStaff", "GET", `/v1/admin/content/by-r2-key?key=content-files/quiz/${OBJ_B2}.json`);
    // Answered inside B1: the B2 object does not exist there.
    expect(byKey.json?.found).toBe(false);
    expect(byKey.text).not.toContain(OBJ_B2);
    const upload = await call("crossStaff", "POST", "/v1/admin/content/upload-file", { key: "content-staging/evil.txt", body: "hello" });
    expect(upload.status).toBe(200);
    expect(store.has(`tenants/${B2}/content-staging/evil.txt`)).toBe(false);
    expect(store.has(`tenants/${B1}/content-staging/evil.txt`)).toBe(true);
    const adopt = await call("crossStaff", "POST", "/v1/admin/content/adopt", { key: packKey });
    expect(adopt.status).not.toBe(200);
    const drafted = await testEnv.DB.prepare("SELECT id FROM content_objects WHERE created_by = ? AND cohort_id = ?").bind(principals.crossStaff.id, B2).first<any>();
    expect(drafted).toBeFalsy();
    // Positive control: staff of the resolved cohort still stages.
    const own = await call("contentAdmin", "POST", "/v1/admin/content/upload-file", { key: "content-staging/own.txt", body: "hello" });
    expect(own.status).toBe(200);
  });
  it("upload duplicate check answers candidates only, for cohort staff", async () => {
    store.set(`tenants/${B1}/content-staging/qbank/cardio/heart.json`, "{}");
    store.set(`tenants/${B1}/content-files/qbank/cardio/lung.json`, "{}");
    store.set(`tenants/${B1}/content-files/qbank/cardio/secret-sibling.json`, "{}");
    const res = await call("contentAdmin", "POST", "/v1/admin/content/upload-duplicates", {
      destination: "qbank/cardio",
      paths: ["heart.json", "lung.json", "new.json"],
    });
    expect(res.status).toBe(200);
    expect(res.json.staged).toEqual(["heart.json"]);
    expect(res.json.published).toEqual(["lung.json"]);
    expect(res.text).not.toContain("secret-sibling");
    // crossStaff's staff workspace is B1 (their grant), so the check
    // answers for B1 candidates — and only the named candidates.
    const cross = await call("crossStaff", "POST", "/v1/admin/content/upload-duplicates", {
      destination: "qbank/cardio",
      paths: ["heart.json"],
    });
    expect(cross.status).toBe(200);
    expect(cross.json.staged).toEqual(["heart.json"]);
    expect(cross.text).not.toContain("secret-sibling");
  });
  it("content_admin cannot reach users or pending review", async () => {
    expect((await call("contentAdmin", "GET", "/v1/admin/users")).status).toBe(403);
    expect((await call("contentAdmin", "GET", "/v1/admin/content/pending")).status).toBe(403);
  });
});

describe("granting is strictly downward", () => {
  it("batch_admin grants content_admin in own batch only", async () => {
    const ok = await call("batchAdmin", "POST", "/v1/admin/staff-grants", { username: principals.target.id, role: "content_admin", cohortId: B1 });
    expect([200,201]).toContain(ok.status);
    const other = await call("batchAdmin", "POST", "/v1/admin/staff-grants", { username: principals.studentB1.id, role: "content_admin", cohortId: B2 });
    expect(other.status).toBe(403);
    const up = await call("batchAdmin", "POST", "/v1/admin/staff-grants", { username: principals.studentB1.id, role: "batch_admin", cohortId: B1 });
    expect(up.status).toBe(403);
    const inst = await call("batchAdmin", "POST", "/v1/admin/staff-grants", { username: principals.studentB1.id, role: "instance_admin" });
    expect(inst.status).toBe(403);
  });
  it("a batch_admin cannot grant staff to a non-member of the batch", async () => {
    // The grant itself is the access: a cohort-bound content_admin reads and
    // authors in that batch across every semester, member or not. A scoped
    // batch_admin naming an account from another batch — or one with no
    // membership anywhere — would pull them into B1 past the membership
    // checklist, which is exactly the boundary targetInScope guards on every
    // other people route. Only an instance admin may appoint staff who hold
    // no membership in the batch (an external teacher).
    for (const who of [principals.studentB2.id, principals.outsider.id]) {
      const res = await call("batchAdmin", "POST", "/v1/admin/staff-grants", { username: who, role: "content_admin", cohortId: B1 });
      expect(res.status).toBe(403);
      expect(res.json.code).toBe("grant_target_not_member");
      const row = await testEnv.DB.prepare("SELECT id FROM staff_grants WHERE user_id = ? AND cohort_id = ? AND revoked_at IS NULL").bind(who, B1).first<any>();
      expect(row).toBeFalsy();
    }
  });
  it("a batch_admin grant cannot strip a legacy global content_admin", async () => {
    // The legacy global holder is a B2 member, so the scoped grant is now
    // refused outright; either way the legacy-clearing side effect must never
    // demote a GLOBAL content_admin (every batch) to one batch on a scoped
    // actor's say-so.
    const res = await call("batchAdmin", "POST", "/v1/admin/staff-grants", { username: principals.legacyGlobal.id, role: "content_admin", cohortId: B1 });
    expect(res.status).toBe(403);
    const row = await testEnv.DB.prepare("SELECT scope FROM user_scopes WHERE user_id = ?").bind(principals.legacyGlobal.id).first<any>();
    expect(row?.scope).toBe("content_admin");
  });
  it("an instance admin may still appoint staff with no membership", async () => {
    // Staff acting outside a membership is a modelled state (an external
    // teacher): the instance admin controls membership itself, so their
    // cohort-bound grant to a non-member stays legal and takes effect.
    const res = await call("instance", "POST", "/v1/admin/staff-grants", { username: principals.outsider.id, role: "content_admin", cohortId: B1 });
    expect([200, 201]).toContain(res.status);
    const me = await call("outsider", "GET", `/c/${B1}/v1/admin/me`);
    expect(me.status).toBe(200);
    expect(me.json.capabilities.manageContent).toBe(true);
    expect(me.json.scope.batches).toEqual([B1]);
    const revoke = await call("instance", "DELETE", `/v1/admin/staff-grants/${res.json.grant.id}`);
    expect(revoke.status).toBe(200);
  });
  it("content_admin grants nothing", async () => {
    const res = await call("contentAdmin", "POST", "/v1/admin/staff-grants", { username: principals.studentB1.id, role: "content_admin", cohortId: B1 });
    expect(res.status).toBe(403);
  });
  it("grant list is scoped", async () => {
    const res = await call("batchAdmin", "GET", "/v1/admin/staff-grants");
    expect(res.status).toBe(200);
    expect(res.json.grants.every((g: any) => g.cohortId === B1)).toBe(true);
  });
  it("instance admin grants and revokes anywhere", async () => {
    const res = await call("instance", "POST", "/v1/admin/staff-grants", { username: principals.studentB2.id, role: "batch_admin", cohortId: B2 });
    expect([200,201]).toContain(res.status);
    const revoke = await call("instance", "DELETE", `/v1/admin/staff-grants/${res.json.grant.id}`);
    expect(revoke.status).toBe(200);
  });
});
