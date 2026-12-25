/**
 * Semester access requests, end to end through the Worker:
 * the cohort→semester menu payload (GET /v1/me/cohorts), asking
 * (POST /v1/me/semester-request), and the Access-panel queue
 * (GET/POST /v1/admin/access/semester-requests*) with its badge.
 *
 * The rule under test is Eyad's decision: approval opens the
 * semester's CONTENT only. It must not move the student — home
 * cohort, home semester, per-membership pointer and the session's
 * active cohort all stay exactly where they were.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { EMPTY_BILLING } from "../entitlements";
import { resetSemesterRequestsSchemaCache } from "../semester-requests";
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

const JWT_SECRET = "semester-requests-test-secret";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID().slice(0, 8);
const B1 = `b1-${suffix}`;
const B2 = `b2-${suffix}`;
const GRP = `grp-${suffix}`;
const S8 = `${B1}-s8`;
const S9 = `${B1}-s9`;
const S10 = `${B1}-s10`;
const S11 = `${B1}-s11`;
const SHIDDEN = `${B1}-hidden`;
const SARCH = `${B1}-arch`;
const T8 = `${B2}-t8`;
const T9 = `${B2}-t9`;
const G1 = `${GRP}-g1`;

const principals = {
  instance: { id: `u-inst-${suffix}`, role: "admin", cohort: B1 },
  batchAdminB1: { id: `u-ba1-${suffix}`, role: "student", cohort: B1 },
  batchAdminB2: { id: `u-ba2-${suffix}`, role: "student", cohort: B2 },
  contentAdminB1: { id: `u-ca1-${suffix}`, role: "student", cohort: B1 },
  student1: { id: `u-s1-${suffix}`, role: "student", cohort: B1 },
  student2: { id: `u-s2-${suffix}`, role: "student", cohort: B2 },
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

async function call(who: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": "203.0.113.20" };
  if (who) headers.authorization = `Bearer ${tokens[who]}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, text, json };
}

const ask = (who: string, cohortId: string, semesterId: string) =>
  call(who, "POST", "/v1/me/semester-request", { cohortId, semesterId });
const decide = (who: string, id: string, decision: string) =>
  call(who, "POST", "/v1/admin/access/semester-requests/decide", { id, decision });
const queue = (who: string, query = "") => call(who, "GET", `/v1/admin/access/semester-requests${query}`);
const myCohorts = (who: string) => call(who, "GET", "/v1/me/cohorts");
const semesterChoice = (payload: any, cohortId: string, semesterId: string) =>
  payload.memberships.find((m: any) => m.cohortId === cohortId)?.semesters.find((s: any) => s.id === semesterId);

beforeAll(async () => {
  const db = testEnv.DB;
  for (const t of ["users", "sessions", "content_objects", "support_tickets", "user_scopes", "api_tokens", "admin_audit", "semester_requests"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  resetSemesterRequestsSchemaCache();
  await db.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await db.prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE content_objects (id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT, status TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, published_r2_key TEXT, target_path TEXT, cohort_id TEXT NOT NULL DEFAULT 'default', semester_id TEXT, language TEXT, published_body_sha1 TEXT)`).run();
  await db.prepare(`CREATE TABLE support_tickets (id TEXT PRIMARY KEY, status TEXT, deleted_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE admin_audit (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, action TEXT NOT NULL, target_id TEXT, detail TEXT, created_at INTEGER NOT NULL, prev_hash TEXT, row_hash TEXT NOT NULL DEFAULT '')`).run();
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
  // The group cohort student1 also belongs to (MRCP shape).
  await db.prepare("INSERT OR IGNORE INTO cohorts (id, label, kind, created_at, updated_at) VALUES (?, ?, 'group', ?, ?)")
    .bind(GRP, `Group ${GRP}`, t, t).run();
  const semesters: Array<[string, string, string, number, string, number]> = [
    // id, cohort, slug, sort_order, status, listed
    [S8, B1, "s8", 8, "active", 1],
    [S9, B1, "s9", 9, "active", 1],
    [S10, B1, "s10", 10, "active", 1],
    [S11, B1, "s11", 11, "active", 1],
    [SHIDDEN, B1, "hidden", 12, "active", 0],
    [SARCH, B1, "arch", 13, "archived", 1],
    [T8, B2, "t8", 8, "active", 1],
    [T9, B2, "t9", 9, "active", 1],
    [G1, GRP, "g1", 1, "active", 1],
  ];
  for (const [id, cohort, slug, order, status, listed] of semesters) {
    await db.prepare("INSERT OR IGNORE INTO semesters (id, cohort_id, slug, label, status, listed, sort_order, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind(id, cohort, slug, `Semester ${slug}`, status, listed, order, t, t).run();
  }
  // Home pointers: student1 is in S8 (primary B1) and G1 (group);
  // student2 is in T8. History opens S9 for student1 as well.
  await db.prepare("UPDATE users SET semester_id = ? WHERE id = ?").bind(S8, principals.student1.id).run();
  await db.prepare("UPDATE users SET semester_id = ? WHERE id = ?").bind(T8, principals.student2.id).run();
  await db.prepare("UPDATE user_cohorts SET semester_id = ? WHERE user_id = ? AND cohort_id = ?")
    .bind(S8, principals.student1.id, B1).run();
  await db.prepare("UPDATE user_cohorts SET semester_id = ? WHERE user_id = ? AND cohort_id = ?")
    .bind(T8, principals.student2.id, B2).run();
  await db.prepare("INSERT INTO user_cohorts (user_id, cohort_id, semester_id, role, is_primary, source, joined_at) VALUES (?,?,?,'student',0,'manual',?)")
    .bind(principals.student1.id, GRP, G1, t).run();
  for (const [user, semester] of [
    [principals.student1.id, S8],
    [principals.student1.id, S9],
    [principals.student1.id, G1],
    [principals.student2.id, T8],
  ] as const) {
    await db.prepare("INSERT OR IGNORE INTO user_semesters (user_id, semester_id, joined_at) VALUES (?,?,?)")
      .bind(user, semester, t).run();
  }
  for (const [id, user, role, cohort] of [
    [`g-ba1-${suffix}`, principals.batchAdminB1.id, "batch_admin", B1],
    [`g-ba2-${suffix}`, principals.batchAdminB2.id, "batch_admin", B2],
    [`g-ca1-${suffix}`, principals.contentAdminB1.id, "content_admin", B1],
  ] as const) {
    await db.prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, granted_by, granted_at) VALUES (?,?,?,?,?,?)")
      .bind(id, user, role, cohort, principals.instance.id, t).run();
  }
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { defaultCohort: B1, hosts: {}, ids: [B1, B2, GRP] } as any, new Set([ALLOWED]), null, EMPTY_BILLING);
});

describe("GET /v1/me/cohorts menu payload", () => {
  it("nests open and requestable semesters per cohort, home flagged, hidden/archived omitted", async () => {
    const res = await myCohorts("student1");
    expect(res.status).toBe(200);
    expect(res.json.activeCohortId).toBe(B1);
    expect(res.json.activeSemesterId).toBe(S8);
    expect(res.json.homeCohortId).toBe(B1);
    expect(res.json.homeSemesterId).toBe(S8);
    const b1 = res.json.memberships.find((m: any) => m.cohortId === B1);
    expect(b1.isPrimary).toBe(true);
    expect(b1.semesters.map((s: any) => [s.id, s.access, s.isHome])).toEqual([
      [S8, "open", true],
      [S9, "open", false],
      [S10, "requestable", false],
      [S11, "requestable", false],
    ]);
    expect(semesterChoice(res.json, B1, S10).request).toBeNull();
    const grp = res.json.memberships.find((m: any) => m.cohortId === GRP);
    expect(grp.semesters.map((s: any) => [s.id, s.access, s.isHome])).toEqual([[G1, "open", true]]);
    // Backward compatible: the fields the switcher already read.
    expect(b1).toMatchObject({ label: expect.any(String), kind: "batch", role: "student", semesterId: S8, status: "active" });
  });

  it("a semester that is not open is refused by the seam before any request", async () => {
    const res = await call("student1", "GET", `/c/${B1}/s/${S10}/v1/me/cohorts`);
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("semester_forbidden");
  });
});

describe("POST /v1/me/semester-request", () => {
  let requestId = "";

  it("files a pending request, idempotently", async () => {
    const first = await ask("student1", B1, S10);
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({ ok: true, status: "pending", cohortId: B1, semesterId: S10 });
    requestId = first.json.requestId;
    const again = await ask("student1", B1, S10);
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ status: "pending", requestId, alreadyPending: true });
    const menu = await myCohorts("student1");
    expect(semesterChoice(menu.json, B1, S10).request).toMatchObject({ id: requestId, status: "pending" });
  });

  it("refuses non-members, hidden semesters and bad ids; already-open answers open", async () => {
    const nonMember = await ask("student1", B2, T9);
    expect(nonMember.status).toBe(403);
    expect(nonMember.json.code).toBe("not_a_member");
    const foreignSemester = await ask("student1", B1, T9);
    expect(foreignSemester.status).toBe(404);
    expect(foreignSemester.json.code).toBe("semester_unknown");
    const hidden = await ask("student1", B1, SHIDDEN);
    expect(hidden.status).toBe(404);
    const archived = await ask("student1", B1, SARCH);
    expect(archived.status).toBe(404);
    const open = await ask("student1", B1, S9);
    expect(open.status).toBe(200);
    expect(open.json).toMatchObject({ status: "open", alreadyOpen: true });
    const home = await ask("student1", B1, S8);
    expect(home.json).toMatchObject({ status: "open", alreadyOpen: true });
    expect((await ask("student1", "Not A Cohort!", S10)).status).toBe(400);
    expect((await call(null, "POST", "/v1/me/semester-request", { cohortId: B1, semesterId: S10 })).status).toBe(401);
  });

  it("the queue and badge are scoped to who holds the batch", async () => {
    const own = await queue("batchAdminB1");
    expect(own.status).toBe(200);
    expect(own.json.pendingCount).toBe(1);
    expect(own.json.requests).toHaveLength(1);
    expect(own.json.requests[0]).toMatchObject({
      id: requestId, userId: principals.student1.id, cohortId: B1, semesterId: S10, status: "pending",
    });
    const other = await queue("batchAdminB2");
    expect(other.json.requests).toEqual([]);
    expect(other.json.pendingCount).toBe(0);
    expect((await queue("batchAdminB2", `?cohort=${B1}`)).status).toBe(403);
    expect((await queue("contentAdminB1")).status).toBe(403);
    expect((await queue("student1")).status).toBe(403);
    const all = await queue("instance");
    expect(all.json.requests.map((r: any) => r.id)).toContain(requestId);

    const badge = async (who: string) => (await call(who, "GET", "/v1/admin/badges")).json.semesterRequestCount;
    expect(await badge("batchAdminB1")).toBe(1);
    expect(await badge("batchAdminB2")).toBe(0);
    expect(await badge("contentAdminB1")).toBe(0);
    expect(await badge("instance")).toBe(1);
    // The panel reads the same count as `semesterRequests`.
    expect((await call("batchAdminB1", "GET", "/v1/admin/badges")).json.semesterRequests).toBe(1);
    // The bare queue spelling the panel calls is the same scoped list.
    const alias = await call("batchAdminB1", "GET", "/v1/admin/semester-requests");
    expect(alias.status).toBe(200);
    expect(alias.json.requests.map((r: any) => r.id)).toEqual([requestId]);
    expect((await call("batchAdminB2", "GET", "/v1/admin/semester-requests")).json.requests).toEqual([]);
  });

  it("approval opens content only — home and pointers do not move", async () => {
    expect((await decide("batchAdminB2", requestId, "approve")).status).toBe(403);
    expect((await decide("contentAdminB1", requestId, "approve")).status).toBe(403);
    const approved = await decide("batchAdminB1", requestId, "approve");
    expect(approved.status).toBe(200);
    expect(approved.json).toMatchObject({ ok: true, decision: "approve" });
    expect(approved.json.request).toMatchObject({ id: requestId, status: "approved", decidedBy: principals.batchAdminB1.id });

    const db = testEnv.DB;
    const history = await db.prepare("SELECT semester_id FROM user_semesters WHERE user_id = ? AND semester_id = ?")
      .bind(principals.student1.id, S10).first();
    expect(history).toBeTruthy();
    const user = await db.prepare("SELECT cohort_id, semester_id FROM users WHERE id = ?")
      .bind(principals.student1.id).first<any>();
    expect(user).toMatchObject({ cohort_id: B1, semester_id: S8 });
    const memberships = await db.prepare("SELECT cohort_id, is_primary, semester_id FROM user_cohorts WHERE user_id = ? AND left_at IS NULL ORDER BY is_primary DESC")
      .bind(principals.student1.id).all<any>();
    expect(memberships.results).toEqual([
      { cohort_id: B1, is_primary: 1, semester_id: S8 },
      { cohort_id: GRP, is_primary: 0, semester_id: G1 },
    ]);
    const session = await db.prepare("SELECT active_cohort_id FROM sessions WHERE user_id = ?")
      .bind(principals.student1.id).first<any>();
    expect(session.active_cohort_id).toBe(B1);
    const audit = await db.prepare("SELECT action, target_id FROM admin_audit WHERE action = 'approve_semester_request' AND target_id = ?")
      .bind(requestId).first<any>();
    expect(audit).toBeTruthy();

    // The seam now lets them read it, and the menu calls it open.
    const scoped = await call("student1", "GET", `/c/${B1}/s/${S10}/v1/me/cohorts`);
    expect(scoped.status).toBe(200);
    const menu = await myCohorts("student1");
    expect(semesterChoice(menu.json, B1, S10)).toMatchObject({ access: "open", isHome: false, request: null });
    expect(menu.json.homeSemesterId).toBe(S8);

    const again = await decide("instance", requestId, "reject");
    expect(again.status).toBe(409);
    expect(again.json).toMatchObject({ code: "semester_request_decided", status: "approved" });
  });

  it("rejection is recorded, and asking again files a fresh request", async () => {
    const first = await ask("student1", B1, S11);
    expect(first.status).toBe(201);
    const rejected = await decide("batchAdminB1", first.json.requestId, "reject");
    expect(rejected.status).toBe(200);
    expect(rejected.json.request.status).toBe("rejected");
    const audit = await testEnv.DB.prepare("SELECT action FROM admin_audit WHERE action = 'reject_semester_request' AND target_id = ?")
      .bind(first.json.requestId).first();
    expect(audit).toBeTruthy();
    const menu = await myCohorts("student1");
    expect(semesterChoice(menu.json, B1, S11)).toMatchObject({
      access: "requestable",
      request: { id: first.json.requestId, status: "rejected" },
    });
    const second = await ask("student1", B1, S11);
    expect(second.status).toBe(201);
    expect(second.json.requestId).not.toBe(first.json.requestId);
    // The panel's per-request spelling decides the same way.
    const approved = await call("instance", "POST", `/v1/admin/semester-requests/${second.json.requestId}/approve`, {});
    expect(approved.status).toBe(200);
    const history = await queue("batchAdminB1", "?status=all");
    expect(history.json.requests.map((r: any) => r.status)).toEqual(["approved", "rejected", "approved"]);
    expect(history.json.pendingCount).toBe(0);
  });

  it("another batch's pending ask never leaks into list or badge", async () => {
    const filed = await ask("student2", B2, T9);
    expect(filed.status).toBe(201);
    const b1Queue = await queue("batchAdminB1");
    expect(b1Queue.json.requests).toEqual([]);
    const badge = async (who: string) => (await call(who, "GET", "/v1/admin/badges")).json.semesterRequestCount;
    expect(await badge("batchAdminB1")).toBe(0);
    expect(await badge("batchAdminB2")).toBe(1);
    expect(await badge("instance")).toBe(1);
    expect((await decide("batchAdminB1", filed.json.requestId, "approve")).status).toBe(403);
    expect((await decide("batchAdminB2", filed.json.requestId, "approve")).status).toBe(200);
    const user = await testEnv.DB.prepare("SELECT cohort_id, semester_id FROM users WHERE id = ?")
      .bind(principals.student2.id).first<any>();
    expect(user).toMatchObject({ cohort_id: B2, semester_id: T8 });
  });

  it("decide validates its body and unknown ids", async () => {
    expect((await decide("instance", "no-such-request", "approve")).status).toBe(404);
    expect((await call("instance", "POST", "/v1/admin/access/semester-requests/decide", { id: "x" })).status).toBe(400);
    expect((await call("instance", "POST", "/v1/admin/access/semester-requests/decide", { decision: "approve" })).status).toBe(400);
  });

  it("a student may hold only so many pending asks", async () => {
    const db = testEnv.DB;
    const t = Date.now();
    for (let i = 0; i < 10; i++) {
      const semesterId = `${B2}-cap${i}`;
      await db.prepare("INSERT OR IGNORE INTO semesters (id, cohort_id, slug, label, status, listed, sort_order, created_at, updated_at) VALUES (?,?,?,?, 'active', 1, ?, ?, ?)")
        .bind(semesterId, B2, `cap${i}`, `Cap ${i}`, 20 + i, t, t).run();
      await db.prepare("INSERT INTO semester_requests (id, user_id, cohort_id, semester_id, status, created_at) VALUES (?,?,?,?,'pending',?)")
        .bind(`cap-req-${suffix}-${i}`, principals.student2.id, B2, semesterId, t + i).run();
    }
    const extra = `${B2}-capx`;
    await db.prepare("INSERT OR IGNORE INTO semesters (id, cohort_id, slug, label, status, listed, sort_order, created_at, updated_at) VALUES (?,?,?,?, 'active', 1, 99, ?, ?)")
      .bind(extra, B2, "capx", "Cap X", t, t).run();
    const refused = await ask("student2", B2, extra);
    expect(refused.status).toBe(429);
    expect(refused.json.code).toBe("too_many_pending_requests");
  });
});
