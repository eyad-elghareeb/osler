/**
 * Paid access from the Users surface: a batch_admin activates paid items
 * for a student in their own batch — and nowhere else.
 *
 * The billing/entitlement routes used to be legacy-admin only, so the
 * scoped admin who manages a batch's people could open the student but
 * not flip their paid items, and the instance admin had to type a user
 * id into the billing form. Opening the routes to batch_admins must not
 * widen them: a scoped grant is always sold for a batch the actor
 * manages, to a student in that batch; a global grant, another batch's
 * grant and another batch's student all stay refused, and the access
 * view never shows a grant scoped to a batch the actor does not manage.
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

const JWT_SECRET = "users-paid-access-test-secret";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID().slice(0, 8);
const B1 = `b1-${suffix}`;
const B2 = `b2-${suffix}`;

const principals = {
  instance: { id: `u-inst-${suffix}`, role: "admin", cohort: B1 },
  batchAdmin: { id: `u-ba-${suffix}`, role: "student", cohort: B1 },
  contentAdmin: { id: `u-ca-${suffix}`, role: "student", cohort: B1 },
  // In both batches: the cross-cohort leak needs a student the actor may
  // legitimately open, with a grant scoped to the other batch.
  student: { id: `u-s1-${suffix}`, role: "student", cohort: B1 },
  studentB2: { id: `u-s2-${suffix}`, role: "student", cohort: B2 },
};
const tokens: Record<string, string> = {};
const BILLING = parseBillingSettings({
  plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD", answersPerDay: 50, voiceMinutesPerDay: 240, packIds: ["qbank/cardio"] }],
  paidPacks: ["qbank/cardio", "qbank/ent"],
});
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
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": "203.0.113.11", authorization: `Bearer ${tokens[who]}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, text, json };
}

const grantBody = (patch: Record<string, unknown> = {}) => ({
  subjectType: "user",
  subjectId: principals.student.id,
  kind: "plan",
  planId: "pro",
  cohortId: B1,
  ...patch,
});

beforeAll(async () => {
  const db = testEnv.DB;
  for (const t of ["users", "sessions", "user_scopes", "api_tokens", "entitlements", "admin_audit"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await db.prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE admin_audit (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, action TEXT NOT NULL, target_id TEXT, detail TEXT, created_at INTEGER NOT NULL, prev_hash TEXT, row_hash TEXT NOT NULL DEFAULT '')`).run();
  await db.prepare(
    `CREATE TABLE entitlements (
      id TEXT PRIMARY KEY,
      subject_type TEXT NOT NULL CHECK (subject_type IN ('user', 'cohort')),
      subject_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('plan', 'pack')),
      item_key TEXT NOT NULL,
      cohort_id TEXT,
      semester_id TEXT,
      source TEXT NOT NULL DEFAULT 'manual',
      note TEXT,
      granted_by TEXT,
      granted_at INTEGER NOT NULL,
      expires_at INTEGER,
      revoked_at INTEGER,
      revoked_by TEXT)`,
  ).run();
  await db.prepare(
    "CREATE UNIQUE INDEX entitlements_live_unique ON entitlements(subject_type, subject_id, kind, item_key, COALESCE(cohort_id, ''), COALESCE(semester_id, '')) WHERE revoked_at IS NULL",
  ).run();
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
  await db.prepare("INSERT OR IGNORE INTO semesters (id, cohort_id, slug, label, created_at, updated_at) VALUES (?,?,?,?,?,?)")
    .bind(`${B1}-s9`, B1, "s9", "Semester 9", t, t).run();
  await db.prepare("INSERT OR IGNORE INTO semesters (id, cohort_id, slug, label, created_at, updated_at) VALUES (?,?,?,?,?,?)")
    .bind(`${B2}-s9`, B2, "s9", "Semester 9", t, t).run();
  // The student also belongs to B2 (checklist), primary stays B1.
  await db.prepare("INSERT INTO user_cohorts (user_id, cohort_id, role, is_primary, source, joined_at) VALUES (?,?, 'student', 0, 'manual', ?)")
    .bind(principals.student.id, B2, t).run();
  await db.prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, granted_by, granted_at) VALUES (?,?,?,?,?,?)")
    .bind(`g-ba-${suffix}`, principals.batchAdmin.id, "batch_admin", B1, principals.instance.id, t).run();
  await db.prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, granted_by, granted_at) VALUES (?,?,?,?,?,?)")
    .bind(`g-ca-${suffix}`, principals.contentAdmin.id, "content_admin", B1, principals.instance.id, t).run();
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { defaultCohort: B1, hosts: {}, ids: [B1, B2] } as any, new Set([ALLOWED]), null, BILLING);
});

describe("batch_admin paid access inside their own batch", () => {
  it("reads the plan catalog but cannot rewrite it", async () => {
    const read = await call("batchAdmin", "GET", "/v1/admin/billing/plans");
    expect(read.status).toBe(200);
    expect(read.json.billing.plans.map((p: any) => p.id)).toEqual(["pro"]);
    expect(read.json.billing.paidPacks).toContain("qbank/ent");
    const write = await call("batchAdmin", "PUT", "/v1/admin/billing/plans", { plans: [], paidPacks: [] });
    expect(write.status).toBe(403);
    const content = await call("contentAdmin", "GET", "/v1/admin/billing/plans");
    expect(content.status).toBe(403);
  });

  it("grants a plan scoped to their batch, audited, and it resolves there only", async () => {
    const res = await call("batchAdmin", "POST", "/v1/admin/entitlements", grantBody());
    expect(res.status).toBe(200);
    const audit = await testEnv.DB.prepare("SELECT action, detail FROM admin_audit WHERE actor_id = ? ORDER BY created_at DESC LIMIT 1")
      .bind(principals.batchAdmin.id).first<any>();
    expect(audit?.action).toBe("grant_entitlement");
    expect(String(audit?.detail)).toContain(B1);

    const own = await call("batchAdmin", "GET", `/v1/admin/billing/access?userId=${principals.student.id}&cohortId=${B1}&allScopes=1`);
    expect(own.status).toBe(200);
    expect(own.json.plan?.id).toBe("pro");
    expect(own.json.packs).toContain("qbank/cardio");
    expect(own.json.actor).toMatchObject({ instanceAdmin: false, managedCohorts: [B1] });
    const row = own.json.entitlements.find((e: any) => e.kind === "plan");
    expect(row).toMatchObject({ subject_type: "user", cohort_id: B1, semester_id: null });

    // The same grant must not resolve in the student's other batch.
    const other = await call("instance", "GET", `/v1/admin/billing/access?userId=${principals.student.id}&cohortId=${B2}`);
    expect(other.status).toBe(200);
    expect(other.json.plan).toBeNull();
  });

  it("revokes their own batch's grant, audited with the row it killed", async () => {
    const view = await call("batchAdmin", "GET", `/v1/admin/billing/access?userId=${principals.student.id}&cohortId=${B1}&allScopes=1`);
    const row = view.json.entitlements.find((e: any) => e.kind === "plan" && !e.revoked_at);
    const res = await call("batchAdmin", "DELETE", `/v1/admin/entitlements/${row.id}`);
    expect(res.status).toBe(200);
    const after = await call("batchAdmin", "GET", `/v1/admin/billing/access?userId=${principals.student.id}&cohortId=${B1}`);
    expect(after.json.plan).toBeNull();
    const audit = await testEnv.DB.prepare("SELECT action, detail FROM admin_audit WHERE actor_id = ? AND action = 'revoke_entitlement' ORDER BY created_at DESC LIMIT 1")
      .bind(principals.batchAdmin.id).first<any>();
    expect(String(audit?.detail)).toContain("pro");
    expect(String(audit?.detail)).toContain(B1);
  });
});

describe("cross-cohort grant leaks stay refused", () => {
  it("cannot grant globally, into another batch, or to another batch's student", async () => {
    const global = await call("batchAdmin", "POST", "/v1/admin/entitlements", grantBody({ cohortId: undefined }));
    expect(global.status).toBe(403);
    const otherBatch = await call("batchAdmin", "POST", "/v1/admin/entitlements", grantBody({ cohortId: B2 }));
    expect(otherBatch.status).toBe(403);
    const otherStudent = await call("batchAdmin", "POST", "/v1/admin/entitlements",
      grantBody({ subjectId: principals.studentB2.id }));
    expect(otherStudent.status).toBe(403);
    const cohortSubject = await call("batchAdmin", "POST", "/v1/admin/entitlements",
      { subjectType: "cohort", subjectId: B2, kind: "pack", packId: "qbank/ent" });
    expect(cohortSubject.status).toBe(403);
    const otherSemester = await call("batchAdmin", "POST", "/v1/admin/entitlements",
      grantBody({ cohortId: undefined, semesterId: `${B2}-s9` }));
    expect(otherSemester.status).toBe(403);
    const rows = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM entitlements WHERE revoked_at IS NULL").first<any>();
    expect(Number(rows?.n)).toBe(0);
  });

  it("cannot see or revoke a grant scoped to another batch, nor a global one", async () => {
    const scopedOther = await call("instance", "POST", "/v1/admin/entitlements", grantBody({ cohortId: B2, kind: "pack", planId: undefined, packId: "qbank/ent" }));
    expect(scopedOther.status).toBe(200);
    const global = await call("instance", "POST", "/v1/admin/entitlements",
      grantBody({ cohortId: undefined, kind: "pack", planId: undefined, packId: "qbank/cardio" }));
    expect(global.status).toBe(200);

    const view = await call("batchAdmin", "GET", `/v1/admin/billing/access?userId=${principals.student.id}&cohortId=${B1}&allScopes=1`);
    expect(view.status).toBe(200);
    const seen = view.json.entitlements.map((e: any) => e.id);
    // The global grant affects this student in B1 too, so it is shown
    // (read-only); the B2-scoped purchase is another batch's business.
    expect(seen).toContain(global.json.id);
    expect(seen).not.toContain(scopedOther.json.id);
    expect(view.text).not.toContain(B2);

    for (const id of [scopedOther.json.id, global.json.id]) {
      const res = await call("batchAdmin", "DELETE", `/v1/admin/entitlements/${id}`);
      expect(res.status).toBe(403);
    }
    const list = await call("batchAdmin", "GET", `/v1/admin/entitlements?subjectType=user&subjectId=${principals.student.id}`);
    expect(list.status).toBe(200);
    expect(list.json.entitlements.map((e: any) => e.id)).not.toContain(scopedOther.json.id);
    const otherList = await call("batchAdmin", "GET", `/v1/admin/entitlements?subjectType=cohort&subjectId=${B2}`);
    expect(otherList.status).toBe(403);
  });

  it("cannot open another batch's student or view their own student as another batch", async () => {
    const other = await call("batchAdmin", "GET", `/v1/admin/billing/access?userId=${principals.studentB2.id}&allScopes=1`);
    expect(other.status).toBe(403);
    const asOther = await call("batchAdmin", "GET", `/v1/admin/billing/access?userId=${principals.student.id}&cohortId=${B2}&allScopes=1`);
    expect(asOther.status).toBe(403);
    const content = await call("contentAdmin", "GET", `/v1/admin/billing/access?userId=${principals.student.id}&allScopes=1`);
    expect(content.status).toBe(403);
  });

  it("instance admin still grants globally and sees every scope", async () => {
    const view = await call("instance", "GET", `/v1/admin/billing/access?userId=${principals.student.id}&cohortId=${B1}&allScopes=1`);
    expect(view.status).toBe(200);
    expect(view.json.actor.instanceAdmin).toBe(true);
    const scopes = view.json.entitlements.filter((e: any) => !e.revoked_at).map((e: any) => e.cohort_id);
    expect(scopes).toContain(B2);
    expect(scopes).toContain(null);
  });
});
