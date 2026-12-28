/**
 * Semester-bound staff tier: a grant may bind to ONE semester of a batch
 * (`staff_grants.semester_id`); NULL keeps the historical whole-batch
 * reach. These tests are the leak fence: a semester admin of S1 must not
 * read or write S2 (or batch-wide) content, people, tickets,
 * entitlements, banks or exams, while their own semester works and a
 * whole-batch grant is unchanged.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { parseBillingSettings } from "../entitlements";
import { actorScopeFrom, parseGrantInput } from "../staff-scope";
import { resolveCohortContext, DEFAULT_ACCESS_POLICY } from "../cohort-context";
import worker from "../index";
import { adoptCohortSchema, backfillCohortScope } from "./helpers/schema";

describe("semester pair scope (unit)", () => {
  const sem = actorScopeFrom({
    legacyRole: "student",
    grants: [{ cohortId: "2026", semesterId: "2026-s1", role: "batch_admin" }],
  });
  const whole = actorScopeFrom({
    legacyRole: "student",
    grants: [{ cohortId: "2026", semesterId: null, role: "batch_admin" }],
  });

  it("a semester grant reaches its pair, never the sibling or the whole batch", () => {
    expect(sem.publishPairs).toEqual([{ cohortId: "2026", semesterId: "2026-s1" }]);
    expect(sem.managePairs).toEqual([{ cohortId: "2026", semesterId: "2026-s1" }]);
    expect(sem.canPublish("2026", "2026-s1")).toBe(true);
    expect(sem.canPublish("2026", "2026-s2")).toBe(false);
    expect(sem.canPublish("2026", null)).toBe(false);
    // No semester named = the whole-batch question; a semester grant
    // must not answer it (every un-updated gate fails closed).
    expect(sem.canPublish("2026")).toBe(false);
    expect(sem.canManageBatch("2026")).toBe(false);
    expect(sem.publishBatches).toEqual([]);
    expect(sem.manageBatches).toEqual([]);
    expect(sem.covers("2026", "2026-s2")).toBe(false);
  });

  it("a NULL-semester grant keeps whole-batch reach (backward compat)", () => {
    expect(whole.canPublish("2026")).toBe(true);
    expect(whole.canPublish("2026", "2026-s2")).toBe(true);
    expect(whole.canPublish("2026", null)).toBe(true);
    expect(whole.publishBatches).toEqual(["2026"]);
  });

  it("granting is downward inside the pair only", () => {
    expect(sem.mayGrant("content_admin", "2026", "2026-s1")).toBe(true);
    expect(sem.mayGrant("content_admin", "2026", "2026-s2")).toBe(false);
    expect(sem.mayGrant("content_admin", "2026", null)).toBe(false);
    expect(sem.mayGrant("batch_admin", "2026", "2026-s1")).toBe(false);
    expect(whole.mayGrant("content_admin", "2026", "2026-s2")).toBe(true);
    expect(whole.mayGrant("batch_admin", "2026", "2026-s2")).toBe(false);
  });

  it("grant input carries the semester and refuses nonsense bindings", () => {
    const ok = parseGrantInput({ userId: "u1", role: "batch_admin", cohortId: "2026", semesterId: "2026-S1" });
    expect(ok.ok && ok.value.semesterId).toBe("2026-s1");
    expect(parseGrantInput({ userId: "u1", role: "instance_admin", semesterId: "2026-s1" }).ok).toBe(false);
    expect(parseGrantInput({ userId: "u1", role: "content_admin", semesterId: "2026-s1" }).ok).toBe(false);
    expect(parseGrantInput({ userId: "u1", role: "batch_admin", cohortId: "2026", semesterId: "bad slug!" }).ok).toBe(false);
  });

  it("the request seam refuses the sibling semester and defaults to the grant's", () => {
    const identity = {
      kind: "account" as const,
      userId: "u-sem",
      memberships: [{ cohortId: "2026", role: "student" as const, semesterId: "2026-s2" }],
      grants: [{ cohortId: "2026", semesterId: "2026-s1", role: "batch_admin" as const }],
      semesterId: "2026-s2",
      semesterHistory: ["2026-s2"],
      semesterCohorts: { "2026-s2": "2026" },
      emailVerified: true,
    };
    const sibling = resolveCohortContext({
      identity, policy: DEFAULT_ACCESS_POLICY, requested: "2026", requestedSemester: "2026-s2",
    });
    expect(sibling.ok).toBe(false);
    const own = resolveCohortContext({ identity, policy: DEFAULT_ACCESS_POLICY, requested: "2026" });
    expect(own.ok && own.semesterId).toBe("2026-s1");
  });
});

/* ─────────────────────────── integration ─────────────────────────── */

const enc = new TextEncoder();
function b64url(bytes: Uint8Array): string {
  let str = "";
  for (let i = 0; i < bytes.length; i += 0x8000) str += String.fromCharCode.apply(null, [...bytes.subarray(i, i + 0x8000)]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
const sha256b64 = async (v: string) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(v))));
const hmacb64 = async (v: string, secret: string) =>
  b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), enc.encode(v))));

const JWT_SECRET = "semester-staff-test-secret";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID().slice(0, 8);
const B1 = `sb-${suffix}`;
const S1 = `${B1}-s1`;
const S2 = `${B1}-s2`;
const OBJ_S1 = `obj-s1-${suffix}`;
const OBJ_S2 = `obj-s2-${suffix}`;
const OBJ_WIDE = `obj-wide-${suffix}`;
const TICKET_S1 = `ticket-s1-${suffix}`;
const TICKET_S2 = `ticket-s2-${suffix}`;
const ENT_S2 = `ent-s2-${suffix}`;
const BANK_S1 = `bank-s1-${suffix}`;
const BANK_S2 = `bank-s2-${suffix}`;
const EXAM_S1 = `exam-s1-${suffix}`;
const EXAM_S2 = `exam-s2-${suffix}`;

const principals = {
  instance: { id: `u-inst-${suffix}`, role: "admin", semester: S1 },
  semAdmin: { id: `u-sem-${suffix}`, role: "student", semester: S2 },
  studentS1: { id: `u-s1-${suffix}`, role: "student", semester: S1 },
  studentS2: { id: `u-s2-${suffix}`, role: "student", semester: S2 },
  appointee: { id: `u-app-${suffix}`, role: "student", semester: S1 },
};
const tokens: Record<string, string> = {};
const CONFIG = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" }, cohorts: { default: B1, hosts: {} } } });
const store = new Map<string, string>([["_osler.config.json", CONFIG]]);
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
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": "203.0.113.12", authorization: `Bearer ${bearer ?? tokens[who]}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, text, json };
}

beforeAll(async () => {
  const db = testEnv.DB;
  for (const t of ["users", "sessions", "content_objects", "user_scopes", "api_tokens", "support_tickets", "support_threads", "entitlements", "admin_audit", "question_banks"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await db.prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE content_objects (id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT, status TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, published_r2_key TEXT, target_path TEXT, cohort_id TEXT NOT NULL DEFAULT 'default', semester_id TEXT, language TEXT, published_body_sha1 TEXT, submitted_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE support_tickets (id TEXT PRIMARY KEY, user_id TEXT, username TEXT, source TEXT, category TEXT, subject TEXT, message TEXT, context TEXT, status TEXT DEFAULT 'open', reply TEXT, created_at INTEGER, updated_at INTEGER, resolved_at INTEGER, thread_id TEXT, version INTEGER DEFAULT 1, deleted_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE support_threads (id TEXT PRIMARY KEY, user_id TEXT, username TEXT, cohort_id TEXT, status TEXT DEFAULT 'open', version INTEGER DEFAULT 1, created_at INTEGER, updated_at INTEGER, resolved_at INTEGER, deleted_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE entitlements (id TEXT PRIMARY KEY, subject_type TEXT, subject_id TEXT, kind TEXT, item_key TEXT, source TEXT DEFAULT 'manual', note TEXT, granted_by TEXT, granted_at INTEGER, expires_at INTEGER, revoked_at INTEGER, revoked_by TEXT, cohort_id TEXT, semester_id TEXT)`).run();
  await db.prepare(`CREATE TABLE admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE question_banks (id TEXT PRIMARY KEY, cohort_id TEXT NOT NULL, semester_id TEXT, slug TEXT NOT NULL, name TEXT NOT NULL, db_binding TEXT NOT NULL DEFAULT 'DB', table_name TEXT NOT NULL, media_prefix TEXT, status TEXT NOT NULL DEFAULT 'draft', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, created_by TEXT, paid_pack_id TEXT)`).run();
  const t = Date.now();
  for (const [name, p] of Object.entries(principals)) {
    await db.prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(p.id, p.id, p.id, p.role, B1, 1, t, t).run();
    const sid = `s-${p.id}`;
    const payload = b64url(enc.encode(JSON.stringify({ sub: p.id, sid, role: p.role, exp: Math.floor((t + 7 * 86400_000) / 1000) })));
    const token = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
    await db.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
      .bind(sid, p.id, await sha256b64(token), t + 7 * 86400_000, t, t).run();
    tokens[name] = token;
  }
  await adoptCohortSchema(db);
  await backfillCohortScope(db);
  // Registry + memberships with their semester pointers.
  await db.prepare("INSERT OR IGNORE INTO cohorts (id, label, kind, created_at, updated_at) VALUES (?, ?, 'batch', ?, ?)").bind(B1, B1, t, t).run();
  for (const [sem, slug] of [[S1, "s1"], [S2, "s2"]] as const) {
    await db.prepare("INSERT OR IGNORE INTO semesters (id, cohort_id, slug, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(sem, B1, slug, sem, t, t).run();
  }
  for (const p of Object.values(principals)) {
    await db.prepare("UPDATE users SET semester_id = ? WHERE id = ?").bind(p.semester, p.id).run().catch(() => {});
    await db.prepare(
      `INSERT INTO user_cohorts (user_id, cohort_id, role, is_primary, semester_id, joined_at) VALUES (?, ?, 'student', 1, ?, ?)
       ON CONFLICT(user_id, cohort_id) DO UPDATE SET semester_id = excluded.semester_id, left_at = NULL`,
    ).bind(p.id, B1, p.semester, t).run().catch(async () => {
      await db.prepare("UPDATE user_cohorts SET semester_id = ? WHERE user_id = ? AND cohort_id = ?").bind(p.semester, p.id, B1).run();
    });
  }
  // The semester-bound grant itself.
  await db.prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, semester_id, granted_by, granted_at) VALUES (?,?,?,?,?,?,?)")
    .bind(`g-sem-${suffix}`, principals.semAdmin.id, "batch_admin", B1, S1, principals.instance.id, t).run();
  for (const [objId, sem] of [[OBJ_S1, S1], [OBJ_S2, S2], [OBJ_WIDE, null]] as const) {
    await db.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, target_path, cohort_id, semester_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .bind(objId, `content-files/qbank/${objId}`, "quiz", objId, "published", principals.instance.id, t, t, objId, B1, sem).run();
  }
  for (const [ticket, user] of [[TICKET_S1, principals.studentS1.id], [TICKET_S2, principals.studentS2.id]] as const) {
    await db.prepare("INSERT INTO support_threads (id, user_id, username, cohort_id, status, version, created_at, updated_at) VALUES (?,?,?,?, 'open', 1, ?, ?)")
      .bind(`thread-${ticket}`, user, user, B1, t, t).run();
    await db.prepare("INSERT INTO support_tickets (id, user_id, username, source, category, subject, message, status, created_at, updated_at, thread_id, version) VALUES (?,?,?,?,?,?,?,?,?,?,?,1)")
      .bind(ticket, user, user, "app", "bug", `subject-${ticket}`, `message-${ticket}`, "open", t, t, `thread-${ticket}`).run();
  }
  await db.prepare("INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, granted_by, granted_at, cohort_id, semester_id) VALUES (?,?,?,?,?,?,?,?,?)")
    .bind(ENT_S2, "user", principals.studentS2.id, "plan", "pro", principals.instance.id, t, B1, S2).run();
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { defaultCohort: B1, hosts: {}, ids: [B1] } as any, new Set([ALLOWED]), null,
    parseBillingSettings({ plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD" }], paidPacks: [] }));
});

describe("semester admin confinement", () => {
  it("capabilities open the semester surfaces, not bulk storage", async () => {
    const me = await call("semAdmin", "GET", "/v1/admin/me");
    expect(me.status).toBe(200);
    expect(me.json.capabilities.manageUsers).toBe(true);
    expect(me.json.capabilities.bulkStorage).toBe(false);
    expect(me.json.capabilities.manageInstance).toBe(false);
    expect(JSON.stringify(me.json.scope.grants)).toContain(S1);
  });

  it("content list and by-id stay in the semester", async () => {
    const list = await call("semAdmin", "GET", "/v1/admin/content?status=all");
    expect(list.status).toBe(200);
    expect(list.text).toContain(OBJ_S1);
    expect(list.text).not.toContain(OBJ_S2);
    expect(list.text).not.toContain(OBJ_WIDE);
    const own = await call("semAdmin", "GET", `/v1/admin/content/${OBJ_S1}`);
    expect(own.status).toBe(200);
    const sibling = await call("semAdmin", "GET", `/v1/admin/content/${OBJ_S2}`);
    expect(sibling.status).toBe(403);
    const wide = await call("semAdmin", "GET", `/v1/admin/content/${OBJ_WIDE}`);
    expect(wide.status).toBe(403);
  });

  it("people list and by-id stay in the semester", async () => {
    const list = await call("semAdmin", "GET", "/v1/admin/users?limit=100");
    expect(list.status).toBe(200);
    expect(list.text).toContain(principals.studentS1.id);
    expect(list.text).not.toContain(principals.studentS2.id);
    const sibling = await call("semAdmin", "GET", `/v1/admin/users/${principals.studentS2.id}`);
    expect(sibling.status).toBe(403);
  });

  it("tickets follow the reporter's semester", async () => {
    const list = await call("semAdmin", "GET", "/v1/admin/tickets");
    expect(list.status).toBe(200);
    expect(list.text).toContain(TICKET_S1);
    expect(list.text).not.toContain(TICKET_S2);
    const thread = await call("semAdmin", "GET", `/v1/admin/tickets/${TICKET_S2}/thread`);
    expect(thread.status).toBe(403);
    const patch = await call("semAdmin", "PATCH", `/v1/admin/tickets/${TICKET_S2}`, { expectedVersion: 1, status: "resolved", reply: "hijack" });
    expect(patch.status).toBe(403);
    const badges = await call("semAdmin", "GET", "/v1/admin/badges");
    expect(badges.json.openTicketCount).toBe(1);
  });

  it("entitlements grant/revoke only inside the semester", async () => {
    const own = await call("semAdmin", "POST", "/v1/admin/entitlements", {
      subjectType: "user", subjectId: principals.studentS1.id, kind: "plan", planId: "pro", cohortId: B1, semesterId: S1,
    });
    expect(own.status).toBe(200);
    const sibling = await call("semAdmin", "POST", "/v1/admin/entitlements", {
      subjectType: "user", subjectId: principals.studentS2.id, kind: "plan", planId: "pro", cohortId: B1, semesterId: S2,
    });
    expect(sibling.status).toBe(403);
    const wide = await call("semAdmin", "POST", "/v1/admin/entitlements", {
      subjectType: "user", subjectId: principals.studentS1.id, kind: "plan", planId: "pro", cohortId: B1,
    });
    expect(wide.status).toBe(403);
    const revokeSibling = await call("semAdmin", "DELETE", `/v1/admin/entitlements/${ENT_S2}`);
    expect(revokeSibling.status).toBe(403);
    const viewSibling = await call("semAdmin", "GET", `/v1/admin/billing/access?userId=${principals.studentS2.id}&cohortId=${B1}&semesterId=${S2}`);
    expect(viewSibling.status).toBe(403);
  });

  it("stats count the semester, not the batch", async () => {
    const stats = await call("semAdmin", "GET", "/v1/admin/stats");
    expect(stats.status).toBe(200);
    expect(stats.json.contentCount).toBe(1);
    expect(stats.json.ticketCount).toBe(1);
  });

  it("appointing: instance mints a semester grant; the semester admin appoints only inside it", async () => {
    const minted = await call("instance", "POST", "/v1/admin/staff-grants", {
      username: principals.appointee.id, role: "content_admin", cohortId: B1, semesterId: S1,
    });
    expect(minted.status).toBe(201);
    expect(minted.json.grant.semesterId).toBe(S1);
    const row = await testEnv.DB.prepare("SELECT semester_id FROM staff_grants WHERE user_id = ? AND revoked_at IS NULL")
      .bind(principals.appointee.id).first<any>();
    expect(row.semester_id).toBe(S1);
    const cross = await call("semAdmin", "POST", "/v1/admin/staff-grants", {
      username: principals.studentS2.id, role: "content_admin", cohortId: B1, semesterId: S2,
    });
    expect(cross.status).toBe(403);
    const wide = await call("semAdmin", "POST", "/v1/admin/staff-grants", {
      username: principals.studentS1.id, role: "content_admin", cohortId: B1,
    });
    expect(wide.status).toBe(403);
    const list = await call("semAdmin", "GET", "/v1/admin/staff-grants");
    expect(list.status).toBe(200);
    expect(list.text).toContain(principals.semAdmin.id);
    expect(list.text).not.toContain(OBJ_S2);
  });

  it("banks and exams stay in the semester", async () => {
    // Seed banks through the instance route so the registry table exists.
    for (const [bankId, sem] of [[BANK_S1, S1], [BANK_S2, S2]] as const) {
      const created = await call("instance", "POST", `/v1/admin/question-banks?cohort=${B1}`, {
        slug: bankId, name: bankId, tableName: `bank_${bankId.replaceAll("-", "_")}`, semesterId: sem,
      });
      expect(created.status, created.text).toBe(201);
    }
    const banks = await call("semAdmin", "GET", "/v1/admin/question-banks");
    expect(banks.status).toBe(200);
    expect(banks.text).toContain(BANK_S1);
    expect(banks.text).not.toContain(BANK_S2);

    const examsDb = (testEnv as any).EXAMS_DB;
    await call("instance", "GET", "/v1/admin/exams"); // ensure schema
    const t = Date.now();
    for (const [examId, sem] of [[EXAM_S1, S1], [EXAM_S2, S2]] as const) {
      await examsDb.prepare(
        `INSERT INTO exams (id, content_id, title, duration_minutes, cohort_id, semester_id, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 60, ?, ?, 'active', ?, ?, ?)`,
      ).bind(examId, OBJ_S1, examId, B1, sem, principals.instance.id, t, t).run();
    }
    const exams = await call("semAdmin", "GET", "/v1/admin/exams");
    expect(exams.status).toBe(200);
    expect(exams.text).toContain(EXAM_S1);
    expect(exams.text).not.toContain(EXAM_S2);
    const sibling = await call("semAdmin", "GET", `/v1/admin/exams/${EXAM_S2}`);
    expect([403, 404]).toContain(sibling.status);
    expect(sibling.text).not.toContain(EXAM_S2);
  });

  it("own MCP token is confined to the semester", async () => {
    const mint = await call("semAdmin", "POST", "/v1/admin/tokens", { name: "semester agent", scope: "admin" });
    expect(mint.status).toBe(201);
    const mcp = (name: string, args: unknown) =>
      call("semAdmin", "POST", `/c/${B1}/s/${S1}/v1/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, mint.json.token);
    const tickets = await mcp("list_tickets", {});
    expect(tickets.text).toContain(TICKET_S1);
    expect(tickets.text).not.toContain(TICKET_S2);
    const content = await mcp("list_content_objects", {});
    expect(content.text).not.toContain(OBJ_S2);
    const siblingPath = await call("semAdmin", "POST", `/c/${B1}/s/${S2}/v1/mcp`,
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tickets", arguments: {} } }, mint.json.token);
    expect(siblingPath.text).not.toContain(TICKET_S2);
  });
});
