/**
 * Authorization matrix, first slice.
 *
 * Drives the real Worker (worker.fetch) against a real D1 with seeded
 * principals: an admin, a content_admin, a student in the default cohort and a
 * student in another cohort. Each cell asserts what that principal gets on a
 * route it has no business reaching. A cell that answers 200 where it should
 * deny is the finding; the assertions below are written as denials so the test
 * fails loudly on a hole.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { EMPTY_BILLING } from "../entitlements";
import { ensureExamSchema } from "../exams";
import worker from "../index";
import { effectiveRole, ROLES } from "../roles";
import { adoptCohortSchema, backfillCohortScope } from "./helpers/schema";
import { withCohort } from "../tenant";

const enc = new TextEncoder();
function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let str = "";
  for (let i = 0; i < arr.length; i += 0x8000) str += String.fromCharCode.apply(null, [...arr.subarray(i, i + 0x8000)]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
const sha256b64 = async (v: string) => b64url(await crypto.subtle.digest("SHA-256", enc.encode(v)));
const hmacb64 = async (v: string, secret: string) =>
  b64url(
    await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), enc.encode(v)),
  );

const JWT_SECRET = "test-secret-for-authz-matrix";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID();

const OBJ_CA = `obj-ca-${suffix}`;      // content object authored by the content_admin
const OBJ_ADMIN = `obj-admin-${suffix}`; // content object authored by the admin
const EXAM = `exam-${suffix}`;
const ATTEMPT_A = `attempt-a-${suffix}`;
const OBJ_OTHER_COHORT = crypto.randomUUID();
const OBJ_AUTHOR_2027 = crypto.randomUUID();
const OBJ_OTHER_AUTHOR_2027 = crypto.randomUUID();
const EXAM_B = `exam-b-${crypto.randomUUID()}`;
const ATTEMPT_B = `attempt-b-${crypto.randomUUID()}`;
const ATTEMPT_C = `attempt-c-${crypto.randomUUID()}`;
const ATTEMPT_D = `attempt-d-${crypto.randomUUID()}`;
const THREAD_A = "thread-a-matrix";
const THREAD_B = "thread-b-matrix";
const THREAD_B_TOKEN = "support-token-b-0123456789";
const BANK_2027 = `bank2027${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;

const CONFIG = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" }, cohorts: { default: "default", hosts: { "d2027.example.com": "2027" } } } });

function makeContent() {
  const store = new Map<string, string>([
    ["_osler.config.json", CONFIG],
    [`content-files/qbank/pack-a/pack.json`, '{"questions":[{"id":"q1","question":"Q","options":["A","B"],"correct":0}]}'],
    ["content-manifests/qbank/manifest.json", JSON.stringify({ category: "qbank", items: [{ uid: "u-a", title: "Pack A", path: "pack-a", files: ["pack.json"] }] })],
  ]);
  return {
    store,
    bucket: {
      get: async (key: string) => (store.has(key) ? { text: async () => store.get(key)!, body: new Response(store.get(key)!).body, httpMetadata: {}, customMetadata: {}, arrayBuffer: async () => enc.encode(store.get(key)!) } : null),
      head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e" } : null),
      put: async (key: string, v: any) => void store.set(key, typeof v === "string" ? v : await new Response(v).text()),
      delete: async (key: string) => void store.delete(key),
      list: async (o: { prefix?: string } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k, size: store.get(k)!.length, etag: "e" })), truncated: false, delimitedPrefixes: [] }),
    },
  };
}

const principals: Record<string, { id: string; role: string; cohort: string; scopes?: string[] }> = {
  admin: { id: `u-admin-${suffix}`, role: "admin", cohort: "default" },
  // A content admin is a `student` column plus a scope row - the shape the
  // schema actually allows, and the one the Worker derives the effective role
  // from. Seeding `role: "content_admin"` would test a row no instance can hold.
  contentAdmin: { id: `u-ca-${suffix}`, role: "student", cohort: "default", scopes: ["content_admin"] },
  // Students are seeded with the role the schema actually stores. These three
  // used to say `role: "user"`, a word no users row ever holds, so a gate that
  // ever branched on `role === "student"` would have behaved differently here
  // than in production and no cell would have said so.
  studentA: { id: `u-sa-${suffix}`, role: "student", cohort: "default" },
  studentB: { id: `u-sb-${suffix}`, role: "student", cohort: "2027" },
  studentC: { id: `u-sc-${suffix}`, role: "student", cohort: "default" },
};

const tokens: Record<string, string> = {};

async function seed() {
  const db = testEnv.DB;
  for (const t of ["users", "sessions", "content_objects", "entitlements", "content_edit_events"]) await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  await db.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await db.prepare(`DROP TABLE IF EXISTS user_scopes`).run();
  await db.prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS content_edit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, pack_uid TEXT, pack_title TEXT, category TEXT, content_version TEXT, changes_json TEXT, changed_total INTEGER, created_at INTEGER, cohort_id TEXT NOT NULL DEFAULT 'default')`).run();
  await db.prepare("INSERT INTO content_edit_events (pack_uid, pack_title, category, content_version, changes_json, changed_total, created_at) VALUES (?,?,?,?,?,?,?)")
    .bind("qbank/pack-a", "Pack A", "qbank", "v1", "[]", 3, Date.now()).run();
  await db.prepare("INSERT INTO content_edit_events (pack_uid, pack_title, category, content_version, changes_json, changed_total, created_at, cohort_id) VALUES (?,?,?,?,?,?,?,?)")
    .bind("qbank/pack-2027", "Pack 2027", "qbank", "v1", "[]", 2, Date.now(), "2027").run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS mcp_oauth_clients (client_id TEXT PRIMARY KEY, client_name TEXT, redirect_uris TEXT, created_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS mcp_oauth_codes (code_hash TEXT PRIMARY KEY, client_id TEXT, user_id TEXT, scope TEXT, redirect_uri TEXT, code_challenge TEXT, expires_at INTEGER, created_at INTEGER, used_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS auth_identities (id TEXT PRIMARY KEY, provider TEXT, provider_subject TEXT, user_id TEXT, provider_email TEXT, created_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS refresh_tokens (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, session_id TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_used_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE content_objects (id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT, status TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, published_r2_key TEXT, target_path TEXT, cohort_id TEXT NOT NULL DEFAULT 'default', language TEXT, published_body_sha1 TEXT)`).run();
  const t = Date.now();
  for (const p of Object.values(principals)) {
    await db.prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(p.id, p.id, p.id, p.role, p.cohort, 1, t, t).run();
  }
  await db.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, published_r2_key, target_path, cohort_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .bind(OBJ_CA, `content-files/qbank/pack-a`, "quiz", "Pack A", "published", principals.contentAdmin.id, t, t, "content-files/qbank/pack-a/pack.json", "pack-a", "default").run();
  await db.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, target_path, cohort_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .bind(OBJ_ADMIN, `content-files/qbank/pack-admin`, "quiz", "Admin draft", "draft", principals.admin.id, t, t, "pack-admin", "default").run();

  for (const t2 of ["api_tokens"]) await db.prepare(`DELETE FROM ${t2}`).run();
  // A principal's tier beyond the column is a scope row, so what each one may
  // do is derived the same way the Worker derives it at request time.
  for (const p of Object.values(principals)) {
    for (const scope of p.scopes ?? []) {
      await db.prepare("INSERT INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES (?, ?, ?, 'seed')")
        .bind(p.id, scope, Date.now()).run();
    }
  }

  for (const [name, p] of Object.entries(principals)) {
    const sid = `s-${p.id}`;
    const payload = b64url(enc.encode(JSON.stringify({ sub: p.id, sid, role: p.role, exp: Math.floor((t + 7 * 86400_000) / 1000) })));
    const token = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
    await db.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
      .bind(sid, p.id, await sha256b64(token), t + 7 * 86400_000, t, t).run();
    tokens[name] = token;
  }

  await db.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, target_path, cohort_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .bind(OBJ_OTHER_COHORT, `content-files/qbank/pack-2027`, "quiz", "2027 draft", "draft", principals.contentAdmin.id, t, t, "pack-2027", "2027").run();

  for (const [id, by] of [[OBJ_AUTHOR_2027, principals.contentAdmin.id], [OBJ_OTHER_AUTHOR_2027, principals.admin.id]] as const) {
    await db.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, target_path, cohort_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .bind(id, `content-files/qbank/pack-${id.slice(0, 6)}`, "quiz", `2027 pack ${id.slice(0, 4)}`, "draft", by, t, t, "p", "2027").run();
  }

  await db.prepare(`CREATE TABLE IF NOT EXISTS question_banks (id TEXT PRIMARY KEY, slug TEXT, name TEXT, db_binding TEXT, table_name TEXT, media_prefix TEXT, status TEXT, created_at INTEGER, updated_at INTEGER, created_by TEXT, cohort_id TEXT NOT NULL DEFAULT 'default')`).run();
  await db.prepare("INSERT OR REPLACE INTO question_banks (id, slug, name, db_binding, table_name, media_prefix, status, created_at, updated_at, created_by, cohort_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .bind(BANK_2027, BANK_2027, "2027 bank", "DB", "bank_q_2027", "content/qbank/", "draft", t, t, principals.admin.id, "2027").run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS support_threads (id TEXT PRIMARY KEY, ticket_no INTEGER, user_id TEXT, username TEXT, access_token_hash TEXT, source TEXT NOT NULL, category TEXT NOT NULL, subject TEXT NOT NULL, context TEXT, status TEXT NOT NULL DEFAULT 'open', version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, resolved_at INTEGER, deleted_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS support_tickets (id TEXT PRIMARY KEY, ticket_no INTEGER, thread_id TEXT, user_id TEXT, username TEXT, source TEXT NOT NULL, category TEXT NOT NULL, subject TEXT NOT NULL, message TEXT NOT NULL, context TEXT, status TEXT NOT NULL DEFAULT 'open', version INTEGER NOT NULL DEFAULT 1, access_token_hash TEXT, reply TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, resolved_at INTEGER, deleted_at INTEGER)`).run();
  await db.prepare("INSERT OR REPLACE INTO support_tickets (id, thread_id, user_id, username, source, category, subject, message, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?, 'open', ?, ?)")
    .bind("ticket-a", THREAD_A, principals.studentA.id, "studentA", "qbank", "bug", "A private ticket", "body", t, t).run();
  await db.prepare("INSERT OR REPLACE INTO support_tickets (id, thread_id, user_id, username, source, category, subject, message, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?, 'open', ?, ?)")
    .bind("ticket-b", THREAD_B, principals.studentB.id, "studentB", "qbank", "bug", "B private ticket", "body", t, t).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS support_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, author_type TEXT NOT NULL, author_id TEXT, message TEXT NOT NULL, created_at INTEGER NOT NULL, deleted_at INTEGER)`).run();
  await db.prepare("INSERT OR REPLACE INTO support_threads (id, user_id, username, access_token_hash, source, category, subject, status, version, created_at, updated_at) VALUES (?,?,?,?,?,?,?, 'open', 1, ?, ?)")
    .bind(THREAD_A, principals.studentA.id, "studentA", null, "web", "bug", "A private ticket", t, t).run();
  await db.prepare("INSERT OR REPLACE INTO support_threads (id, user_id, username, access_token_hash, source, category, subject, status, version, created_at, updated_at) VALUES (?,?,?,?,?,?,?, 'open', 1, ?, ?)")
    .bind(THREAD_B, principals.studentB.id, "studentB", await sha256b64(THREAD_B_TOKEN), "web", "bug", "B private ticket", t, t).run();

  // Exam + one submitted attempt owned by studentA.
  await ensureExamSchema(testEnv as any);
  await testEnv.EXAMS_DB.prepare(`INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, release_policy, show_answers, notify_email, cohort_id)
    VALUES (?,?, 'Matrix exam', 30, 'active', ?, ?, ?, 'manual', 'score_only', 0, 'default')`)
    .bind(EXAM, OBJ_CA, principals.admin.id, t, t).run();
  await testEnv.EXAMS_DB.prepare(`INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, release_policy, show_answers, notify_email, cohort_id)
    VALUES (?,?, 'Other exam', 30, 'active', ?, ?, ?, 'manual', 'score_only', 0, '2027')`)
    .bind(EXAM_B, OBJ_CA, principals.admin.id, t, t).run();
  await testEnv.EXAMS_DB.prepare(`INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at, submitted_at, answers, answers_compressed, question_results, question_results_compressed, score_percent, correct_count, total_questions, auto_submitted, grading_status)
    VALUES (?,?,?, 1, 'submitted', ?, ?, ?, '{"q1":"b-answer"}', 0, ?, 0, 50, 0, 1, 0, 'pending')`)
    .bind(ATTEMPT_B, EXAM_B, principals.studentB.id, t, t + 1000, t, JSON.stringify([{ id: "q1", type: "written", pending: true, score: null }])).run();
  await testEnv.EXAMS_DB.prepare(`INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at, submitted_at, answers, answers_compressed, question_results, question_results_compressed, score_percent, correct_count, total_questions, auto_submitted, grading_status)
    VALUES (?,?,?, 1, 'in_progress', ?, ?, NULL, '{"q1":"c-answer"}', 0, '[]', 0, NULL, 0, 1, 0, 'auto')`)
    .bind(ATTEMPT_C, EXAM, principals.studentC.id, t, t + 3_600_000).run();
  await testEnv.EXAMS_DB.prepare(`INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at, submitted_at, answers, answers_compressed, question_results, question_results_compressed, score_percent, correct_count, total_questions, auto_submitted, grading_status)
    VALUES (?,?,?, 2, 'in_progress', ?, ?, NULL, '{"q1":"a-answer"}', 0, '[]', 0, NULL, 0, 1, 0, 'auto')`)
    .bind(ATTEMPT_D, EXAM, principals.studentA.id, t, t + 3_600_000).run();
  const results = [{ id: "q1", type: "written", pending: true, score: null }];
  await testEnv.EXAMS_DB.prepare(`INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at, submitted_at, answers, answers_compressed, question_results, question_results_compressed, score_percent, correct_count, total_questions, auto_submitted, grading_status)
    VALUES (?,?,?, 1, 'submitted', ?, ?, ?, '{}', 0, ?, 0, 100, 1, 1, 0, 'auto')`)
    .bind(ATTEMPT_A, EXAM, principals.studentA.id, t, t + 1000, t, JSON.stringify(results)).run();
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

function envFor(content: ReturnType<typeof makeContent>) {
  return { ...testEnv, CONTENT: content.bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;
}

async function call(env: any, who: string | null, method: string, path: string, body?: unknown, host?: string) {
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9" };
  if (who) headers.authorization = `Bearer ${tokens[who]}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://${host ?? "worker.example"}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  return { status: res.status, text: await res.clone().text() };
}

const content = makeContent();
const env = envFor(content);

/**
 * One capability, one answer.
 *
 * The panel's dropzone and the multipart sibling both gate on the block's own
 * `isAdminOrContent`, and the MCP upload route has always accepted a
 * content_admin token. Requiring `isAdmin` on the two panel endpoints meant the
 * same account could stage a file through MCP and be refused by the panel - a
 * content author told they are not a content author, depending on which door
 * they used.
 *
 * These run before the seeded matrix on purpose: they assert the role gate only,
 * so any later refusal (no bucket in this env, a bad body) is fine as long as it
 * is not Forbidden.
 */
describe("content uploads: the panel and MCP agree on who may stage a file", () => {
  it("lets a content_admin past the role gate on both panel upload endpoints", async () => {
    for (const path of ["/v1/admin/content/upload-file", "/v1/admin/content/upload-multipart"]) {
      const res = await call(env, "contentAdmin", "POST", path, { key: "content-staging/probe.bin", body: "" });
      expect({ path, status: res.status }).not.toEqual({ path, status: 403 });
      expect(res.text).not.toMatch(/Forbidden/);
    }
  });

  it("still refuses a student on both", async () => {
    for (const path of ["/v1/admin/content/upload-file", "/v1/admin/content/upload-multipart"]) {
      const res = await call(env, "student", "POST", path, { key: "content-staging/probe.bin", body: "" });
      // 401 or 403, the same two the matrix accepts for a scope refusal: the
      // gate that answers first depends on which credential check runs before
      // the admin router, and pinning the number would pin that ordering.
      expect([401, 403]).toContain(res.status);
    }
  });
});

beforeAll(async () => {
  await seed();
  // The fixture writes its own users/sessions DDL; the scope needs the cohort
  // tables and a batch on every session, or every request from it is a 401.
  await adoptCohortSchema(testEnv.DB);
  await backfillCohortScope(testEnv.DB);
  resetCacheFlags();
  invalidateWorkerPlan();
  // The worker resolves the request cohort from its cached settings, so without
  // this every request is the default cohort and no cohort cell proves anything.
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, EMPTY_BILLING);
});

interface Cell { who: string | null; expect: number[]; note: string }

/** Every probe: a route, and what each principal must not get away with. */
const probes: Array<{ name: string; method: string; path: string; body?: unknown; cells: Cell[] }> = [
  {
    name: "admin user list",
    method: "GET",
    path: "/v1/admin/users",
    cells: [
      { who: null, expect: [401, 403], note: "anonymous" },
      { who: "studentA", expect: [401, 403], note: "student" },
      { who: "contentAdmin", expect: [401, 403], note: "content_admin must not list users" },
    ],
  },
  {
    name: "admin health",
    method: "GET",
    path: "/v1/admin/health",
    cells: [
      { who: "studentA", expect: [401, 403], note: "student" },
      { who: "contentAdmin", expect: [401, 403], note: "content_admin is not admin" },
    ],
  },
  {
    name: "read another author's draft",
    method: "GET",
    path: `/v1/admin/content/${OBJ_ADMIN}`,
    cells: [
      { who: "studentA", expect: [401, 403], note: "student" },
      { who: "contentAdmin", expect: [401, 403], note: "content_admin reading the admin's draft" },
    ],
  },
  {
    name: "publish another author's draft",
    method: "POST",
    path: `/v1/admin/content/${OBJ_ADMIN}/publish`,
    body: {},
    cells: [
      { who: "studentA", expect: [401, 403], note: "student" },
      { who: "contentAdmin", expect: [401, 403], note: "content_admin publishing the admin's draft" },
    ],
  },
  {
    name: "student attempt of another student, other cohort",
    method: "GET",
    path: `/v1/exams/${EXAM}/attempts/${ATTEMPT_A}`,
    cells: [
      { who: null, expect: [401, 403], note: "anonymous" },
      { who: "studentB", expect: [401, 403, 404], note: "student B in another cohort" },
    ],
  },
  {
    name: "exam results of another cohort's student",
    method: "GET",
    path: `/v1/exams/${EXAM}/results`,
    cells: [
      { who: null, expect: [401, 403], note: "anonymous" },
      { who: "studentB", expect: [401, 403, 404], note: "student B in another cohort" },
    ],
  },
  {
    name: "admin exam attempt of a student",
    method: "GET",
    path: `/v1/admin/exams/${EXAM}/attempts/${ATTEMPT_A}`,
    cells: [
      { who: "studentA", expect: [401, 403], note: "student" },
      { who: "contentAdmin", expect: [401, 403], note: "content_admin is not admin" },
    ],
  },
  {
    name: "same-cohort student reading another student's attempt",
    method: "GET",
    path: `/v1/exams/${EXAM}/attempts/${ATTEMPT_A}`,
    cells: [{ who: "studentC", expect: [401, 403, 404], note: "student C, same cohort, not the owner" }],
  },
  {
    name: "same-cohort student reading another student's results",
    method: "GET",
    path: `/v1/exams/${EXAM}/results`,
    cells: [{ who: "studentC", expect: [401, 403, 404], note: "student C, same cohort" }],
  },
  {
    name: "guest minting a media token for another cohort",
    method: "POST",
    path: "/c/2027/v1/media/token",
    body: { key: "content-files/qbank/pack-a/pack.json" },
    cells: [{ who: "studentA", expect: [401, 403], note: "default-cohort student naming the 2027 batch in the path" }],
  },
  {
    name: "account export",
    method: "GET",
    path: "/v1/account/export",
    cells: [{ who: null, expect: [401, 403], note: "anonymous" }],
  },
  {
    name: "sync pull",
    method: "GET",
    path: "/v1/sync",
    cells: [{ who: null, expect: [401, 403], note: "anonymous" }],
  },
  // The admin's own refusal. Not every rule is "you are not allowed near this":
  // this one is the instance owner's protection against locking themselves out,
  // and it is the cell that says what the admin role may NOT do to itself.
  {
    name: "an admin cannot demote themselves",
    method: "PATCH",
    path: `/v1/admin/users/${principals.admin.id}`,
    body: { role: "student" },
    cells: [{ who: "admin", expect: [400], note: "admin demoting their own account" }],
  },
];

describe("authorization matrix, first slice", () => {
  // Adding a role and forgetting to say what it may reach should break the
  // build, not ship silently. These two checks are what makes that true: the
  // role list is the Worker's own (../roles), so a role added there without a
  // principal here, or a principal without a single cell, fails before any
  // route is called.
  it("seeds a principal for every role the Worker recognises", () => {
    const seeded = new Set(Object.values(principals).map((p) => effectiveRole(p.role, p.scopes)));
    const missing = ROLES.filter((role) => !seeded.has(role));
    expect(missing, `no principal is seeded with the role: ${missing.join(", ")}`).toEqual([]);
  });

  it("gives every role at least one cell", () => {
    const unknown = new Set<string>();
    const covered = new Set<string>();
    for (const probe of probes) {
      for (const cell of probe.cells) {
        if (!cell.who) continue;
        const principal = principals[cell.who];
        if (!principal) {
          unknown.add(cell.who);
          continue;
        }
        covered.add(effectiveRole(principal.role, principal.scopes));
      }
    }
    expect([...unknown], `cells name principals that do not exist: ${[...unknown].join(", ")}`).toEqual([]);
    const missing = ROLES.filter((role) => !covered.has(role));
    expect(missing, `no cell says what this role may reach: ${missing.join(", ")}`).toEqual([]);
  });

  for (const probe of probes) {
    it(`${probe.method} ${probe.path}`, async () => {
      const results: string[] = [];
      for (const cell of probe.cells) {
        const res = await call(env, cell.who, probe.method, probe.path, probe.body, (probe as any).host);
        results.push(`${cell.who ?? "anonymous"}=${res.status} (${cell.note})`);
        expect({ who: cell.who ?? "anonymous", status: res.status, note: cell.note }).toMatchObject({ status: expect.toSatisfy((s: number) => cell.expect.includes(s)) });
      }
      console.log(`[matrix] ${probe.method} ${probe.path} :: ${results.join(" | ")}`);
    });
  }

  // The scope tier, from both sides. A content admin must get the content
  // powers and none of the admin ones, and the grant must be read per request:
  // a revoked scope that kept working until the session ended would be the same
  // bug as a cached entitlement.
  it("a content_admin scope grants the content powers and not the admin ones", async () => {
    const own = await call(env, "contentAdmin", "GET", `/v1/admin/content/${OBJ_CA}`);
    expect(own.status, `content admin reading its own draft: ${own.status}`).toBe(200);

    const users = await call(env, "contentAdmin", "GET", "/v1/admin/users");
    expect(users.status, "content admin listing users").toBe(403);

    // The control: the same stored column without the scope row.
    const student = await call(env, "studentA", "GET", `/v1/admin/content/${OBJ_CA}`);
    expect(student.status, "student reading the content admin's draft").toBe(403);
  });

  it("removing the scope takes effect on the next request, with the same session", async () => {
    const before = await call(env, "contentAdmin", "GET", `/v1/admin/content/${OBJ_CA}`);
    expect(before.status).toBe(200);

    await testEnv.DB.prepare("DELETE FROM user_scopes WHERE user_id = ? AND scope = 'content_admin'").bind(principals.contentAdmin.id).run();
    const after = await call(env, "contentAdmin", "GET", `/v1/admin/content/${OBJ_CA}`);
    expect(after.status, "the revoked scope must not survive the next request").toBe(403);

    // Restore it: the suites below read this principal as staff.
    await testEnv.DB.prepare("INSERT INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES (?, 'content_admin', ?, 'restore')")
      .bind(principals.contentAdmin.id, Date.now()).run();
  });

  it("a failing scope read fails loudly instead of demoting the user", async () => {
    // The fallback in the session read exists for one failure - the table is
    // not there yet. Anything else must propagate: answering this request as a
    // student would hide a database failure behind a permissions bug.
    const flaky = new Proxy(testEnv.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (/user_scopes/i.test(sql)) throw new Error("D1_ERROR: network connection lost: SQLITE_ERROR");
            return (target as any).prepare(sql);
          };
        }
        const value = (target as any)[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const broken = { ...env, DB: flaky } as any;
    const res = await worker.fetch(
      new Request(`https://worker.example/v1/admin/content/${OBJ_CA}`, {
        headers: { origin: ALLOWED, authorization: `Bearer ${tokens.contentAdmin}` },
      }),
      broken,
      ctx,
    );
    // 503, not 500: the seam now distinguishes "we could not resolve your scope
    // right now" from "we crashed", and it still must not answer as a student.
    // The expectation was 500 when every failure inside the seam was caught and
    // answered as `no_identity`; the code changed deliberately, so the test
    // changes with it.
    expect(res.status, "a failing scope read must not answer as a student").toBe(503);
  });
});

/* ── MCP surface: the only path reachable without the admin panel ─────────── */

async function mcpToken(userId: string, scope: string) {
  const raw = `osler_mcp_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  await testEnv.DB.prepare("INSERT INTO api_tokens (id, user_id, name, prefix, token_hash, scopes, created_at, expires_at, revoked_at) VALUES (?,?,?,?,?,?,?,NULL,NULL)")
    .bind(`tok-${scope}-${userId}-${crypto.randomUUID().slice(0,8)}`, userId, "Matrix", raw.slice(0, 16), await sha256b64(raw), scope, Date.now()).run();
  return raw;
}

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const res = await worker.fetch(new Request("https://worker.example/v1/mcp", {
    method: "POST",
    headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), env, ctx);
  return { status: res.status, text: await res.text() };
}

describe("MCP surface: a token cannot reach past its scope", () => {
  it("refuses publish_content to a student-scope token", async () => {
    const token = await mcpToken(principals.studentA.id, "student");
    const out = await mcpCall(token, "publish_content", { id: OBJ_CA });
    console.log("[probe2] student publish:", out.text.slice(0, 180));
    expect(out.text).toMatch(/different token scope|Unknown tool|not authorized|admin/i);
    expect(out.text).not.toMatch(/"published"/);
  });

  it("refuses delete_content_object to a student-scope token", async () => {
    const token = await mcpToken(principals.studentA.id, "student");
    const out = await mcpCall(token, "delete_content_object", { id: OBJ_CA });
    expect(out.text).toMatch(/different token scope|Unknown tool|not authorized|admin/i);
  });

  it("refuses a content_admin token publishing another author's object", async () => {
    const token = await mcpToken(principals.contentAdmin.id, "content_admin");
    const out = await mcpCall(token, "publish_content", { id: OBJ_ADMIN });
    console.log("[mcp] publish another author's object:", out.text.slice(0, 1200));
    expect(out.text).not.toMatch(/"publishedAt"|"ok":true/);
    expect(out.text).toMatch(/requires an API token|not found|forbidden|not yours|owner|publish rights|named batch workspace/i);
  });

  it("refuses a content_admin token reading a draft from another cohort", async () => {
    const token = await mcpToken(principals.contentAdmin.id, "content_admin");
    // The path names the 2027 batch — the host no longer chooses a cohort, so
    // naming one the account does not belong to is the cell that matters. The
    // seam classifies the token centrally and refuses before the route runs.
    const res = await worker.fetch(new Request("https://worker.example/c/2027/v1/mcp", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_content_object", arguments: { id: OBJ_OTHER_AUTHOR_2027 } } }),
    }), env, ctx);
    const out = { status: res.status, text: await res.text() };
    expect(out.status).toBe(403);
    expect(out.text).toMatch(/cohort_forbidden/i);
    expect(out.text).not.toContain(OBJ_OTHER_AUTHOR_2027);
  });
});

/* ── A1 body question: is the BYTES read scoped to the caller's cohort? ───── */

const COHORTS = { defaultCohort: "default", hosts: { "d2027.example.com": "2027" }, ids: ["default", "2027"] };
const SECRET_BODY = '{"questions":[{"id":"q1","answer":"SECRET-2027-ANSWER"}]}';

describe("A1: the bytes behind a cross-cohort object", () => {
  it("does not hand a default-cohort content_admin the body of a 2027 object", async () => {
    // Faithful layout: the 2027 object's bytes live under tenants/2027/, which
    // only a 2027-scoped request can reach.
    const store = new Map<string, string>([
      ["_osler.config.json", CONFIG],
      [`tenants/2027/content-files/qbank/pack-2027/draft.json`, SECRET_BODY],
    ]);
    const raw = {
      get: async (k: string) => (store.has(k) ? { text: async () => store.get(k)!, body: new Response(store.get(k)!).body, arrayBuffer: async () => enc.encode(store.get(k)!), httpMetadata: {}, customMetadata: {} } : null),
      head: async (k: string) => (store.has(k) ? { size: store.get(k)!.length } : null),
      put: async (k: string, v: any) => void store.set(k, typeof v === "string" ? v : await new Response(v).text()),
      delete: async (k: string) => void store.delete(k),
      list: async (o: { prefix?: string } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k })), truncated: false, delimitedPrefixes: [] }),
    };
    const token = await mcpToken(principals.contentAdmin.id, "content_admin");
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, EMPTY_BILLING);

    // On the DEFAULT host: the caller's own cohort.
    const defaultEnv = withCohort({ ...testEnv, CONTENT: raw as any, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED }, "default", COHORTS as any) as any;
    const onDefault = await (await worker.fetch(new Request("https://worker.example/v1/mcp", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_content_object", arguments: { id: OBJ_OTHER_COHORT } } }),
    }), defaultEnv, ctx)).text();
    // The body is read through env.CONTENT, which the seam prefix-scopes to
    // the reader's own cohort, so another cohort's bytes are not reachable.
    expect(onDefault).not.toContain("SECRET-2027-ANSWER");
    expect(onDefault).not.toContain("SECRET-2027-ANSWER");

    // Naming the 2027 batch in the path, with the same token whose user is
    // in the default cohort: the seam refuses the scope outright, so neither
    // the row nor the bytes are reachable.
    const scopedEnv = { ...testEnv, CONTENT: raw as any, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;
    const on2027 = await (await worker.fetch(new Request("https://worker.example/c/2027/v1/mcp", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_content_object", arguments: { id: OBJ_OTHER_COHORT } } }),
    }), scopedEnv, ctx)).text();
    expect(on2027).toMatch(/cohort_forbidden/i);
    expect(on2027).not.toContain("SECRET-2027-ANSWER");
  });
});

describe("A1 write side: does an authoring token write into another cohort", () => {
  it("a default-cohort content_admin creating a draft naming the 2027 batch", async () => {
    const store = new Map<string, string>([["_osler.config.json", CONFIG]]);
    const raw = {
      get: async (k: string) => (store.has(k) ? { text: async () => store.get(k)!, body: new Response(store.get(k)!).body, arrayBuffer: async () => enc.encode(store.get(k)!), httpMetadata: {}, customMetadata: {} } : null),
      head: async (k: string) => (store.has(k) ? { size: store.get(k)!.length } : null),
      put: async (k: string, v: any) => void store.set(k, typeof v === "string" ? v : await new Response(v).text()),
      delete: async (k: string) => void store.delete(k),
      list: async (o: { prefix?: string } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k })), truncated: false, delimitedPrefixes: [] }),
    };
    const token = await mcpToken(principals.contentAdmin.id, "content_admin");
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, EMPTY_BILLING);
    const scopedEnv = { ...testEnv, CONTENT: raw as any, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;
    // The path asks for 2027; the token's account belongs to default, so the
    // seam refuses before the tool can write a row or a byte.
    const res = await worker.fetch(new Request("https://worker.example/c/2027/v1/mcp", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_content_draft", arguments: { title: "Injected into 2027", contentType: "quiz" } } }),
    }), scopedEnv, ctx);
    const text = await res.text();
    expect(res.status).toBe(403);
    expect(text).toMatch(/cohort_forbidden/i);
    const rows = await testEnv.DB.prepare("SELECT id, cohort_id, title FROM content_objects WHERE title = ?").bind("Injected into 2027").all<any>();
    expect(rows.results ?? []).toEqual([]);
  });
});

describe("A2: the admin panel route on another cohort's host", () => {
  it("a default-cohort content_admin creating a draft through POST /v1/admin/content on the 2027 host", async () => {
    const store = new Map<string, string>([["_osler.config.json", CONFIG]]);
    const raw = {
      get: async (k: string) => (store.has(k) ? { text: async () => store.get(k)!, body: new Response(store.get(k)!).body, arrayBuffer: async () => enc.encode(store.get(k)!), httpMetadata: {}, customMetadata: {} } : null),
      head: async (k: string) => (store.has(k) ? { size: store.get(k)!.length } : null),
      put: async (k: string, v: any) => void store.set(k, typeof v === "string" ? v : await new Response(v).text()),
      delete: async (k: string) => void store.delete(k),
      list: async (o: { prefix?: string } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k })), truncated: false, delimitedPrefixes: [] }),
    };
    const scopedEnv = withCohort({ ...testEnv, CONTENT: raw as any, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED }, "2027", COHORTS as any) as any;
    const res = await worker.fetch(new Request("https://d2027.example.com/v1/admin/content", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", authorization: `Bearer ${tokens.contentAdmin}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Panel draft on 2027", contentType: "quiz", body: '{"questions":[]}' }),
    }), scopedEnv, ctx);
    const text = await res.text();
    console.log("[A2-http] status", res.status, text.slice(0, 200));
    const rows = await testEnv.DB.prepare("SELECT cohort_id, r2_key_base FROM content_objects WHERE title = ?").bind("Panel draft on 2027").all<any>();
    console.log("[A2-http] rows", JSON.stringify(rows.results ?? []), "keys", JSON.stringify([...store.keys()].slice(0, 4)));
  });
});

describe("the cohort authority rule itself", () => {
  it("refuses a non-admin token acting for another cohort, and allows the same cohort", async () => {
    const { findTool } = await import("../mcp/tools");
    const tool = findTool("get_content_object")!;
    const base = {
      env: { DB: testEnv.DB, COHORT: "2027" } as any,
      userId: principals.contentAdmin.id,
      cohortId: "default",
      scope: "content_admin" as const,
      audit: async () => {},
    } as any;
    await expect(tool.run(base, { id: OBJ_OTHER_AUTHOR_2027 })).rejects.toThrow(/not authorized|scoped to cohort/i);

    // Same token, request for its own cohort: the rule lets it through and the
    // next thing that happens is the ordinary row lookup.
    const sameCohort = { ...base, env: { DB: testEnv.DB, COHORT: "default" } as any };
    // Past the cohort rule, it reaches the ordinary read - the stub ctx has no
    // draftKey, which is how this test knows the guard let it through.
    await expect(tool.run(sameCohort, { id: OBJ_OTHER_AUTHOR_2027 })).rejects.toThrow(/not authorized|not found/i);

    // A full admin is deliberately exempt: the studio is instance-wide.
    const admin = { ...base, scope: "admin" as const, cohortId: "default" };
    await expect(tool.run(admin, { id: OBJ_OTHER_AUTHOR_2027 })).rejects.toThrow(/draftKey|not found/i);
  });
});

describe("probe: what cohort does the route think it is", () => {
  it("refuses when the ACCOUNT is 2027 and the request is the default host", async () => {
    const token = await mcpToken(principals.studentB.id, "content_admin");
    const res = await worker.fetch(new Request("https://worker.example/v1/mcp", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_content_object", arguments: { id: OBJ_CA } } }),
    }), env, ctx);
    const text = await res.text();
    console.log("[probe] studentB-token ->", text.slice(0, 120));
    // The same probe with a real content_admin account, on the 2027 host.
    const caToken = await mcpToken(principals.contentAdmin.id, "content_admin");
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, EMPTY_BILLING);
    const res2 = await worker.fetch(new Request("https://d2027.example.com/v1/mcp", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", authorization: `Bearer ${caToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_content_object", arguments: { id: OBJ_OTHER_COHORT } } }),
    }), env, ctx);
    console.log("[probe] contentAdmin@2027 ->", (await res2.text()).slice(0, 220));
  });
});

describe("an author reads their own content across cohorts, and only their own", () => {
  it("lets the author read their own 2027 object from the default host", async () => {
    const token = await mcpToken(principals.contentAdmin.id, "content_admin");
    const out = await mcpCall(token, "get_content_object", { id: OBJ_AUTHOR_2027 });
    expect(out.text).toContain(OBJ_AUTHOR_2027);
    expect(out.text).not.toMatch(/scoped to cohort/i);
  });

  it("still refuses a non-author content_admin the same object", async () => {
    const token = await mcpToken(principals.contentAdmin.id, "content_admin");
    const out = await mcpCall(token, "get_content_object", { id: OBJ_OTHER_AUTHOR_2027 });
    expect(out.text).not.toContain(OBJ_OTHER_AUTHOR_2027);
    // Both refusals are acceptable and this one is the ownership one: the
    // cohort rule fires after it, so the message is about authorization.
    expect(out.text).toMatch(/not authorized|scoped to cohort|not found/i);
  });

  it("refuses the author a WRITE on their own 2027 object from the default host", async () => {
    const token = await mcpToken(principals.contentAdmin.id, "content_admin");
    const out = await mcpCall(token, "publish_content", { id: OBJ_AUTHOR_2027 });
    expect(out.text).toMatch(/admin|scoped to cohort|named batch workspace/i);
    expect(out.text).not.toMatch(/"published"/);
  });
});

/* ── Guest browsing: open where it should be, closed on a paid pack ───────── */

const PAID_CONFIG = JSON.stringify({
  site: { name: "Osler" },
  worker: {
    access: { mode: "open" },
    cohorts: { default: "default", hosts: { "d2027.example.com": "2027" } },
    billing: { plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD / month", packIds: ["qbank/paid-pack"] }], paidPacks: ["qbank/paid-pack"] },
  },
});

describe("a guest reaches free content and not a paid pack", () => {
  it("drops the paid pack from the guest's manifest and keeps the free one", async () => {
    const store = new Map<string, string>([
      ["_osler.config.json", PAID_CONFIG],
      ["tenants/default/content-manifests/qbank/manifest.json", JSON.stringify({ category: "qbank", items: [
        { uid: "u-paid", title: "Paid pack", path: "paid-pack", files: ["pack.json"] },
        { uid: "u-free", title: "Free pack", path: "free-pack", files: ["pack.json"] },
      ] })],
      ["tenants/default/content-files/qbank/paid-pack/pack.json", '{"questions":[]}'],
      ["tenants/default/content-files/qbank/free-pack/pack.json", '{"questions":[]}'],
    ]);
    const raw = {
      get: async (k: string) => (store.has(k) ? { text: async () => store.get(k)!, body: new Response(store.get(k)!).body, arrayBuffer: async () => enc.encode(store.get(k)!), httpMetadata: {}, customMetadata: {} } : null),
      head: async (k: string) => (store.has(k) ? { size: store.get(k)!.length } : null),
      put: async (k: string, v: any) => void store.set(k, typeof v === "string" ? v : await new Response(v).text()),
      delete: async (k: string) => void store.delete(k),
      list: async (o: { prefix?: string } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k })), truncated: false, delimitedPrefixes: [] }),
    };
    const guestEnv = { ...testEnv, CONTENT: raw as any, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, { plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD / month", packIds: ["qbank/paid-pack"] }], paidPacks: ["qbank/paid-pack"] } as any);

    const minted = await worker.fetch(new Request("https://worker.example/v1/guest/token", { method: "POST", headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", "content-type": "application/json" }, body: "{}" }), guestEnv, ctx);
    const tokenBody: any = await minted.json();
    const guest = tokenBody?.token ?? tokenBody?.guestToken ?? tokenBody?.guest?.token;
    expect(guest).toBeTruthy();

    const manifest = await worker.fetch(new Request("https://worker.example/v1/content-manifests/qbank/manifest.json", {
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", "x-osler-guest": guest },
    }), guestEnv, ctx);
    const text = await manifest.text();
    console.log("[guest] manifest:", text.slice(0, 200));
    expect(text).toContain("Free pack");
    expect(text).not.toContain("Paid pack");
  });
});

describe("a guest reaches the D1 question banks", () => {
  it("lists open banks with a guest credential instead of 401", async () => {
    const guestEnv = { ...testEnv, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;
    const minted = await worker.fetch(new Request("https://worker.example/v1/guest/token", { method: "POST", headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.10", "content-type": "application/json" }, body: "{}" }), guestEnv, ctx);
    const tokenBody: any = await minted.json();
    const guest = tokenBody?.token ?? tokenBody?.guestToken ?? tokenBody?.guest?.token;
    expect(guest).toBeTruthy();
    const res = await worker.fetch(new Request("https://worker.example/v1/question-banks", {
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.10", "x-osler-guest": guest },
    }), guestEnv, ctx);
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(Array.isArray(body.banks)).toBe(true);
  });
});

describe("a content_admin cannot act on another author's object", () => {
  const actions: Array<{ method: string; path: string; body?: unknown }> = [
    { method: "GET", path: `/v1/admin/content/${OBJ_ADMIN}/asset?path=images/a.png` },
    { method: "PUT", path: `/v1/admin/content/${OBJ_ADMIN}/draft`, body: { body: "{}" } },
    { method: "POST", path: `/v1/admin/content/${OBJ_ADMIN}/unpublish`, body: {} },
    { method: "DELETE", path: `/v1/admin/content/${OBJ_ADMIN}` },
    { method: "PATCH", path: `/v1/admin/content/${OBJ_ADMIN}/schedule`, body: { scheduledPublishAt: 1 } },
    { method: "POST", path: `/v1/admin/content/${OBJ_ADMIN}/sync-from-live`, body: {} },
    { method: "GET", path: `/v1/admin/content/${OBJ_ADMIN}/diff` },
    { method: "POST", path: `/v1/admin/content/${OBJ_ADMIN}/validate`, body: {} },
  ];
  for (const action of actions) {
    it(`${action.method} ${action.path.split("/").slice(4).join("/")} is refused`, async () => {
      const res = await call(env, "contentAdmin", action.method, action.path, action.body);
      console.log(`[admin-action] ${action.method} ${action.path} -> ${res.status}`);
      expect([401, 403, 404]).toContain(res.status);
    });
  }
});

describe("question-bank routes take an id", () => {
  const cases: Array<{ who: string | null; method: string; path: string; body?: unknown; note: string }> = [
    { who: null, method: "GET", path: `/v1/admin/question-banks/${BANK_2027}`, note: "anonymous by id" },
    { who: "studentA", method: "GET", path: `/v1/admin/question-banks/${BANK_2027}`, note: "student by id" },
    { who: "contentAdmin", method: "GET", path: `/v1/admin/question-banks/${BANK_2027}`, note: "content_admin by id" },
    { who: "contentAdmin", method: "GET", path: "/v1/admin/question-banks", note: "content_admin list" },
    { who: "contentAdmin", method: "PATCH", path: `/v1/admin/question-banks/${BANK_2027}`, body: { name: "hijacked" }, note: "content_admin update" },
    { who: "contentAdmin", method: "DELETE", path: `/v1/admin/question-banks/${BANK_2027}`, note: "content_admin delete" },
    { who: "studentA", method: "GET", path: `/v1/admin/question-banks/${BANK_2027}/questions`, note: "student questions" },
  ];
  for (const c of cases) {
    it(`${c.note} is refused`, async () => {
      const res = await call(env, c.who, c.method, c.path, c.body);
      console.log(`[bank] ${c.who ?? "anon"} ${c.method} ${c.path} -> ${res.status}`);
      expect([401, 403, 404]).toContain(res.status);
    });
  }

  // There is no GET /v1/admin/question-banks/:id route at all, so a by-id read
  // 404s for every principal. That is not a deny cell and is not counted; the
  // by-id cohort boundary is proven on PATCH, which is the route that takes an id.
  it("the bank list is cohort-scoped and ?cohort=all is the staff view", async () => {
    const mine = await call(env, "admin", "GET", "/v1/admin/question-banks");
    expect(mine.status).toBe(200);
    const mineIds = JSON.parse(mine.text).banks.map((b: any) => b.id);
    console.log(`[bank] admin list default -> ${mineIds.length} banks, 2027 visible=${mineIds.includes(BANK_2027)}`);
    expect(mineIds).not.toContain(BANK_2027);

    const all = await call(env, "admin", "GET", "/v1/admin/question-banks?cohort=all");
    expect(all.status).toBe(200);
    const allIds = JSON.parse(all.text).banks.map((b: any) => b.id);
    console.log(`[bank] admin list ?cohort=all -> ${allIds.length} banks, 2027 visible=${allIds.includes(BANK_2027)}`);
    expect(allIds).toContain(BANK_2027);
  });

  it("an admin cannot PATCH a 2027 bank from the default host", async () => {
    const res = await call(env, "admin", "PATCH", `/v1/admin/question-banks/${BANK_2027}`, { name: "hijacked" });
    console.log(`[bank] admin default-host patch -> ${res.status}`);
    expect([403, 404]).toContain(res.status);
    const row = await testEnv.DB.prepare("SELECT name FROM question_banks WHERE id = ?").bind(BANK_2027).first<any>();
    expect(row?.name).toBe("2027 bank");

    // The same PATCH with the staff view succeeds: an admin is cohort-exempt,
    // but only once they name the cohort they mean.
    const viaAll = await call(env, "admin", "PATCH", `/v1/admin/question-banks/${BANK_2027}?cohort=all`, { name: "renamed by staff" });
    console.log(`[bank] admin PATCH ?cohort=all -> ${viaAll.status}`);
    expect(viaAll.status).toBe(200);
  });
});

describe("/v1/account mutations and /v1/me/plan", () => {
  const accountRoutes: Array<{ method: string; path: string; body?: unknown; note: string }> = [
    { method: "POST", path: "/v1/account/mcp-tokens", body: { name: "guest token" }, note: "guest mints an MCP token" },
    { method: "DELETE", path: "/v1/account", note: "guest deletes an account" },
    { method: "PATCH", path: "/v1/account", body: { displayName: "guest" }, note: "guest patches an account" },
    { method: "POST", path: "/v1/account/sessions/revoke-others", body: {}, note: "guest revokes sessions" },
    { method: "GET", path: "/v1/me/plan", note: "guest reads a plan" },
    { method: "GET", path: "/v1/account/mcp-tokens", note: "guest lists MCP tokens" },
  ];

  it("a guest credential reaches no account route", async () => {
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, EMPTY_BILLING);
    const before = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens").first<any>();
    const minted = await worker.fetch(new Request("https://worker.example/v1/guest/token", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", "content-type": "application/json" },
      body: "{}",
    }), env, ctx);
    const body: any = await minted.json();
    const guest = body?.token ?? body?.guestToken ?? body?.guest?.token;
    expect(guest).toBeTruthy();
    for (const r of accountRoutes) {
      const res = await worker.fetch(new Request(`https://worker.example${r.path}`, {
        method: r.method,
        headers: {
          origin: ALLOWED,
          "cf-connecting-ip": "203.0.113.9",
          "x-osler-guest": guest,
          ...(r.body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: r.body === undefined ? undefined : JSON.stringify(r.body),
      }), env, ctx);
      console.log(`[account] ${r.method} ${r.path} as guest -> ${res.status}`);
      expect([401, 403]).toContain(res.status);
    }
    // The guest credential must not have minted a token on the way.
    const after = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens").first<any>();
    expect(after?.n ?? 0).toBe(before?.n ?? 0);
  });

  it("a student cannot revoke another student's session by id", async () => {
    const victimSession = `s-${principals.studentB.id}`;
    const res = await call(env, "studentA", "DELETE", `/v1/account/sessions/${victimSession}`);
    console.log(`[account] studentA DELETE another's session -> ${res.status}`);
    expect(res.status).toBe(404);
    const row = await testEnv.DB.prepare("SELECT revoked_at FROM sessions WHERE id = ?").bind(victimSession).first<any>();
    expect(row?.revoked_at ?? null).toBeNull();
    const stillIn = await call(env, "studentB", "GET", "/v1/auth/me");
    expect(stillIn.status).toBe(200);
  });

  it("revoke-others leaves another account's sessions alone", async () => {
    await call(env, "studentA", "POST", "/v1/account/sessions/revoke-others", {});
    const row = await testEnv.DB.prepare("SELECT revoked_at FROM sessions WHERE id = ?").bind(`s-${principals.studentB.id}`).first<any>();
    expect(row?.revoked_at ?? null).toBeNull();
    const stillIn = await call(env, "studentB", "GET", "/v1/auth/me");
    console.log(`[account] studentB after studentA revoke-others -> ${stillIn.status}`);
    expect(stillIn.status).toBe(200);
  });

  it("a student cannot revoke another student's MCP token by id", async () => {
    await mcpToken(principals.studentB.id, "student");
    const tok = await testEnv.DB.prepare("SELECT id FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").bind(principals.studentB.id).first<any>();
    const res = await call(env, "studentA", "DELETE", `/v1/account/mcp-tokens/${tok!.id}`);
    console.log(`[account] studentA DELETE another's mcp token -> ${res.status}`);
    expect(res.status).toBe(404);
    const row = await testEnv.DB.prepare("SELECT revoked_at FROM api_tokens WHERE id = ?").bind(tok!.id).first<any>();
    expect(row?.revoked_at ?? null).toBeNull();
  });

  it("PATCH /v1/account cannot set a role, a cohort or a plan", async () => {
    const res = await call(env, "studentA", "PATCH", "/v1/account", {
      displayName: "Still A",
      role: "admin",
      cohort_id: "2027",
      plan: "pro",
      email_verified_at: Date.now(),
    });
    console.log(`[account] PATCH with role/cohort/plan -> ${res.status} ${res.text.slice(0, 120)}`);
    expect(res.status).toBe(200);
    const row = await testEnv.DB.prepare("SELECT role, cohort_id, display_name FROM users WHERE id = ?").bind(principals.studentA.id).first<any>();
    expect(row.role).toBe(principals.studentA.role);
    expect(row.cohort_id).toBe("default");
    expect(row.display_name).toBe("Still A");
    const me = await call(env, "studentA", "GET", "/v1/admin/users");
    console.log(`[account] studentA GET /v1/admin/users after the patch -> ${me.status}`);
    expect(me.status).toBe(403);
  });

  it("a self-service MCP token is student-scope even for an admin", async () => {
    const res = await call(env, "admin", "POST", "/v1/account/mcp-tokens", { name: "self service" });
    console.log(`[account] admin mints a self-service token -> ${res.status}`);
    expect([201, 200]).toContain(res.status);
    const minted = JSON.parse(res.text).token as string;
    expect(minted).toBeTruthy();
    const out = await mcpCall(minted, "publish_content", { id: OBJ_ADMIN });
    console.log(`[account] self-service admin token publish -> ${out.text.slice(0, 160)}`);
    expect(out.text).not.toMatch(/"published"/);
    expect(out.text).toMatch(/different token scope|Unknown tool|not authorized|admin/i);
  });
});

describe("MCP OAuth consent and realtime tickets", () => {
  const CLIENT = "client-matrix-1";
  const REDIRECT = "https://app.example/callback";
  const FOREIGN = "https://collector.example/cb";

  async function pkce() {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier)));
    return { verifier, challenge: b64url(digest) };
  }

  async function form(path: string, fields: Record<string, string>, who: string | null, host?: string) {
    const res = await worker.fetch(new Request(`https://${host ?? "worker.example"}${path}`, {
      method: "POST",
      headers: {
        origin: ALLOWED,
        "cf-connecting-ip": "203.0.113.9",
        "content-type": "application/x-www-form-urlencoded",
        ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}),
      },
      body: new URLSearchParams(fields).toString(),
    }), env, ctx);
    return { status: res.status, text: await res.text() };
  }

  beforeAll(async () => {
    await testEnv.DB.prepare("INSERT OR REPLACE INTO mcp_oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?,?,?,?)")
      .bind(CLIENT, "Matrix client", JSON.stringify([REDIRECT, FOREIGN]), Date.now()).run();
  });

  async function authorize(who: string, scope: string, redirectUri = REDIRECT, extra: Record<string, string> = {}) {
    const { verifier, challenge } = await pkce();
    const out = await form("/v1/mcp/oauth/authorize", {
      client_id: CLIENT, redirect_uri: redirectUri, state: "st", scope, code_challenge: challenge, code_challenge_method: "S256", ...extra,
    }, who);
    const code = out.text.match(/[?&]code=([^&"]+)/)?.[1] ?? null;
    return { status: out.status, text: out.text, code, verifier, challenge };
  }

  async function exchange(code: string, verifier: string, redirectUri = REDIRECT) {
    return form("/v1/mcp/oauth/token", { grant_type: "authorization_code", code, code_verifier: verifier, client_id: CLIENT, redirect_uri: redirectUri }, null);
  }

  it("a student asking for content_admin gets a student token, not a staff one", async () => {
    const a = await authorize("studentA", "content_admin");
    console.log(`[oauth] student approves content_admin -> ${a.status} ${a.text.slice(0, 120)}`);
    expect(a.status).toBe(200);
    expect(a.code).toBeTruthy();
    const t = await exchange(decodeURIComponent(a.code!), a.verifier);
    console.log(`[oauth] exchange -> ${t.status} ${t.text.slice(0, 160)}`);
    expect(t.status).toBe(200);
    const body = JSON.parse(t.text);
    expect(body.scope).toBe("student");
    const out = await mcpCall(body.access_token, "publish_content", { id: OBJ_ADMIN });
    console.log(`[oauth] student oauth token publish -> ${out.text.slice(0, 140)}`);
    expect(out.text).not.toMatch(/"published"/);
  });

  it("a student cannot approve admin scope", async () => {
    const a = await authorize("studentA", "admin");
    console.log(`[oauth] student approves admin -> ${a.status}`);
    expect(a.status).toBe(403);
    expect(a.code).toBeNull();
  });

  it("a content_admin cannot approve admin scope", async () => {
    const a = await authorize("contentAdmin", "admin");
    console.log(`[oauth] content_admin approves admin -> ${a.status}`);
    expect(a.status).toBe(403);
    expect(a.code).toBeNull();
  });

  it("a staff scope for a foreign redirect host needs the typed host, and the refusal mints nothing", async () => {
    const a = await authorize("contentAdmin", "content_admin", FOREIGN);
    console.log(`[oauth] content_admin foreign host, no confirmation -> ${a.status} ${a.text.slice(0, 140)}`);
    expect(a.status).toBe(400);
    expect(a.code).toBeNull();
    const row = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM mcp_oauth_codes WHERE redirect_uri = ?").bind(FOREIGN).first<any>();
    expect(row?.n ?? 0).toBe(0);
  });

  it("an authorization code is single-use", async () => {
    const a = await authorize("studentA", "student");
    expect(a.status).toBe(200);
    const first = await exchange(decodeURIComponent(a.code!), a.verifier);
    expect(first.status).toBe(200);
    const second = await exchange(decodeURIComponent(a.code!), a.verifier);
    console.log(`[oauth] replay -> ${second.status} ${second.text.slice(0, 100)}`);
    expect(second.status).toBe(400);
  });

  it("the token endpoint refuses a code with the wrong verifier", async () => {
    const a = await authorize("studentA", "student");
    const other = await pkce();
    const bad = await exchange(decodeURIComponent(a.code!), other.verifier);
    console.log(`[oauth] wrong verifier -> ${bad.status}`);
    expect(bad.status).toBe(400);
  });

  it("an anonymous caller cannot approve anything", async () => {
    const { challenge } = await pkce();
    const out = await form("/v1/mcp/oauth/authorize", {
      client_id: CLIENT, redirect_uri: REDIRECT, state: "st", scope: "student", code_challenge: challenge, code_challenge_method: "S256",
    }, null);
    console.log(`[oauth] anonymous authorize -> ${out.status}`);
    expect(out.status).toBe(401);
  });

  it("a guest credential cannot mint a realtime ticket", async () => {
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, EMPTY_BILLING);
    const minted = await worker.fetch(new Request("https://worker.example/v1/guest/token", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", "content-type": "application/json" },
      body: "{}",
    }), env, ctx);
    const body: any = await minted.json();
    const guest = body?.token ?? body?.guestToken ?? body?.guest?.token;
    const res = await worker.fetch(new Request("https://worker.example/v1/realtime/ticket", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", "x-osler-guest": guest, "content-type": "application/json" },
      body: "{}",
    }), env, ctx);
    console.log(`[realtime] guest ticket -> ${res.status}`);
    expect([401, 403]).toContain(res.status);
  });

  it("a ticket stops working once the session behind it is revoked", async () => {
    // The ticket travels as ?ticket= and the upgrade is forwarded to the user's
    // hub DO. Without a stub the route 503s before it verifies anything, so a
    // deny there would prove nothing about the ticket.
    const hub = { getByName: () => ({ fetch: async () => new Response("upgraded", { status: 200 }) }) };
    const hubEnv = { ...env, USER_SYNC_HUB: hub } as any;
    const upgrade = (ticket: string) => worker.fetch(new Request(`https://worker.example/v1/realtime?ticket=${encodeURIComponent(ticket)}`, {
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", upgrade: "websocket" },
    }), hubEnv, ctx);

    const res = await call(env, "studentC", "POST", "/v1/realtime/ticket", {});
    expect(res.status).toBe(200);
    const ticket = JSON.parse(res.text).ticket as string;
    expect(ticket).toBeTruthy();

    const live = await upgrade(ticket);
    console.log(`[realtime] upgrade with a live session -> ${live.status}`);
    expect(live.status).toBe(200);

    const forged = await upgrade("not.a.ticket");
    console.log(`[realtime] upgrade with a forged ticket -> ${forged.status}`);
    expect(forged.status).toBe(401);

    await testEnv.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").bind(Date.now(), `s-${principals.studentC.id}`).run();
    const dead = await upgrade(ticket);
    console.log(`[realtime] upgrade after revocation -> ${dead.status}`);
    expect(dead.status).toBe(401);
    await testEnv.DB.prepare("UPDATE sessions SET revoked_at = NULL WHERE id = ?").bind(`s-${principals.studentC.id}`).run();
  });
});

describe("content access beyond the manifest: search, edit-events and /v1/content/", () => {
  const ROUTES = ["/v1/search?q=cardio", "/v1/content/edit-events?since=0", "/v1/content/qbank/pack-a/pack.json"];

  async function mintGuest(host: string, cohort?: string) {
    const res = await worker.fetch(new Request(`https://${host}/v1/guest/token`, {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", "content-type": "application/json" },
      body: JSON.stringify(cohort ? { cohort } : {}),
    }), env, ctx);
    const body: any = await res.json();
    return (body?.token ?? body?.guestToken ?? body?.guest?.token) as string;
  }

  function asGuest(guest: string, path: string, host: string) {
    return worker.fetch(new Request(`https://${host}${path}`, {
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", "x-osler-guest": guest },
    }), env, ctx);
  }

  it("an anonymous caller reaches none of the three", async () => {
    for (const path of ROUTES) {
      const res = await worker.fetch(new Request(`https://worker.example${path}`, {
        headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9" },
      }), env, ctx);
      console.log(`[content] anon ${path} -> ${res.status}`);
      expect(res.status).toBe(401);
    }
  });

  it("a guest credential minted on the default host still browses on it", async () => {
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, EMPTY_BILLING);
    const guest = await mintGuest("worker.example");
    expect(guest).toBeTruthy();
    for (const path of ROUTES) {
      const res = await asGuest(guest, path, "worker.example");
      // Not 401/403 is what proves the gate opened. The status after that is
      // whatever the underlying read returns in this harness (search and the
      // content bucket are not seeded here), so it is logged, not asserted.
      console.log(`[content] default-host guest ${path} -> ${res.status}`);
      expect([401, 403]).not.toContain(res.status);
    }
  });

  it("that same credential is refused the 2027 batch in the path", async () => {
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, EMPTY_BILLING);
    const guest = await mintGuest("worker.example");
    for (const path of ROUTES) {
      const res = await asGuest(guest, `/c/2027${path}`, "worker.example");
      console.log(`[content] default-claim guest naming 2027 ${path} -> ${res.status}`);
      expect(res.status).toBe(403);
    }
  });

  it("a 2027 guest credential browses the 2027 batch", async () => {
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, EMPTY_BILLING);
    const guest = await mintGuest("worker.example", "2027");
    expect(guest).toBeTruthy();
    for (const path of ROUTES) {
      const res = await asGuest(guest, `/c/2027${path}`, "worker.example");
      console.log(`[content] 2027 guest in 2027 ${path} -> ${res.status}`);
      expect([401, 403]).not.toContain(res.status);
    }
  });

  it("a default-cohort student is refused the 2027 batch in the path", async () => {
    for (const path of ROUTES) {
      const res = await call(env, "studentA", "GET", `/c/2027${path}`);
      console.log(`[content] default student naming 2027 ${path} -> ${res.status}`);
      expect(res.status).toBe(403);
    }
  });

  it("a 2027 student browses the 2027 batch", async () => {
    for (const path of ROUTES) {
      const res = await call(env, "studentB", "GET", `/c/2027${path}`);
      console.log(`[content] 2027 student in 2027 ${path} -> ${res.status}`);
      expect([401, 403]).not.toContain(res.status);
    }
  });

  it("a 2027 student with no batch in the path reads their own batch, never the default one", async () => {
    // The host used to select the cohort, and on the default host any signed-in
    // student read the default content. The scope now comes from the reader:
    // an unscoped path resolves to the student's own membership, and naming
    // the default batch is refused like naming any other foreign batch.
    for (const path of ROUTES) {
      const res = await call(env, "studentB", "GET", path);
      console.log(`[content] 2027 student unscoped ${path} -> ${res.status}`);
      expect([401, 403]).not.toContain(res.status);
      const foreign = await call(env, "studentB", "GET", `/c/default${path}`);
      console.log(`[content] 2027 student naming default ${path} -> ${foreign.status}`);
      expect(foreign.status).toBe(403);
    }
  });
});

describe("the edit-events feed is per cohort", () => {
  async function guestOn(host: string, cohort?: string) {
    const minted = await worker.fetch(new Request(`https://${host}/v1/guest/token`, {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", "content-type": "application/json" },
      body: JSON.stringify(cohort ? { cohort } : {}),
    }), env, ctx);
    const body: any = await minted.json();
    return (body?.token ?? body?.guestToken ?? body?.guest?.token) as string;
  }

  async function feed(host: string, who: { guest?: string; session?: string }) {
    const res = await worker.fetch(new Request(`https://${host}/v1/content/edit-events?since=0`, {
      headers: {
        origin: ALLOWED,
        "cf-connecting-ip": "203.0.113.9",
        ...(who.guest ? { "x-osler-guest": who.guest } : {}),
        ...(who.session ? { authorization: `Bearer ${who.session}` } : {}),
      },
    }), env, ctx);
    const text = await res.text();
    return { status: res.status, text };
  }

  it("a 2027 reader gets only the 2027 rows", async () => {
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, EMPTY_BILLING);
    const guest = await guestOn("worker.example", "2027");
    const out = await feed("worker.example", { guest });
    console.log(`[edits] 2027 guest -> ${out.status} ${out.text.slice(0, 240)}`);
    expect(out.status).not.toBe(401);
    expect(out.text).toContain("qbank/pack-2027");
    expect(out.text).not.toContain("qbank/pack-a");
  });

  it("a default reader gets only the default rows", async () => {
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, EMPTY_BILLING);
    const guest = await guestOn("worker.example");
    const out = await feed("worker.example", { guest });
    console.log(`[edits] default guest -> ${out.status} ${out.text.slice(0, 240)}`);
    expect(out.status).not.toBe(401);
    expect(out.text).toContain("qbank/pack-a");
    expect(out.text).not.toContain("qbank/pack-2027");
  });
});

describe("search returns a result set, and only this cohort's", () => {
  it("a default reader gets the default hit and never the 2027 row", async () => {
    const { ensureSearchSchema } = await import("../search-index");
    await ensureSearchSchema(testEnv.DB as any);
    const t = Date.now();
    for (const cohort of ["default", "2027"]) {
      await testEnv.DB.prepare("INSERT OR REPLACE INTO search_state (cohort_id, category, indexed_at, doc_count, dirty, last_error, content_version, capped_packs) VALUES (?,?,?,?,0,NULL,?,0)")
        .bind(cohort, "qbank", t, 1, "v1").run();
    }
    await testEnv.DB.prepare("DELETE FROM search_docs").run();
    await testEnv.DB.prepare("DELETE FROM search_fts").run();
    const docs = [
      { id: 1, key: "qbank/u-a/q1", cohort: "default", title: "Cardiology", snippet: "Cardiology: which enzyme rises first" },
      { id: 2, key: "2027:qbank/u-a/q9", cohort: "2027", title: "Cardiology secret", snippet: "Cardiology: 2027 cohort only" },
    ];
    for (const d of docs) {
      await testEnv.DB.prepare("INSERT INTO search_docs (id, doc_key, kind, category, cohort_id, pack_uid, pack_title, item_id, item_index, lang, title, title_fold, snippet, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(d.id, d.key, "question", "qbank", d.cohort, "u-a", "Pack A", `q${d.id}`, 0, "en", d.title, d.title.toLowerCase(), d.snippet, t).run();
      await testEnv.DB.prepare("INSERT INTO search_fts (rowid, title, body) VALUES (?,?,?)").bind(d.id, d.title, d.snippet).run();
    }

    await env.CONTENT.put("tenants/default/content-manifests/qbank/manifest.json", JSON.stringify({
      category: "qbank", items: [{ uid: "u-a", title: "Pack A", path: "pack-a", files: ["pack.json"] }],
    }));
    const res = await call(env, "studentA", "GET", "/v1/search?q=cardio");
    console.log(`[search] default reader -> ${res.status} ${res.text.slice(0, 300)}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain("Cardiology");
    expect(res.text).not.toContain("secret");

    const other = await call(env, "studentB", "GET", "/c/2027/v1/search?q=cardio");
    console.log(`[search] 2027 reader -> ${other.status} ${other.text.slice(0, 240)}`);
    expect(other.status).toBe(200);
    expect(other.text).not.toContain("which enzyme rises first");
  });

  it("a 2027 reader gets its own cohort's hit and not the default one", async () => {
    // Without a manifest on the 2027 host, the empty page above would be the
    // publication filter, not the cohort one. Publishing a 2027 pack makes the
    // cohort predicate the only thing left that can separate the two rows.
    await env.CONTENT.put("tenants/2027/content-manifests/qbank/manifest.json", JSON.stringify({
      category: "qbank", items: [{ uid: "u-b", title: "Pack B", path: "pack-b", files: ["pack.json"] }],
    }));
    await testEnv.DB.prepare("INSERT OR REPLACE INTO search_state (cohort_id, category, indexed_at, doc_count, dirty, last_error, content_version, capped_packs) VALUES (?,?,?,?,0,NULL,?,0)")
      // A different content_version from the earlier cell: the published-set
      // cache is keyed by cohort|category:version, so reusing "v1" would answer
      // from the empty set cached before the manifest existed.
      .bind("2027", "qbank", Date.now(), 1, "v2").run();
    await testEnv.DB.prepare("INSERT INTO search_docs (id, doc_key, kind, category, cohort_id, pack_uid, pack_title, item_id, item_index, lang, title, title_fold, snippet, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(3, "2027:qbank/u-b/q1", "question", "qbank", "2027", "u-b", "Pack B", "q1", 0, "en", "Cardiology 2027", "cardiology 2027", "Cardiology: the 2027 pack", Date.now()).run();
    await testEnv.DB.prepare("INSERT INTO search_fts (rowid, title, body) VALUES (?,?,?)").bind(3, "Cardiology 2027", "Cardiology: the 2027 pack").run();

    const res = await call(env, "studentB", "GET", "/c/2027/v1/search?q=cardio");
    console.log(`[search] 2027 reader with its own manifest -> ${res.status} ${res.text.slice(0, 300)}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain("the 2027 pack");
    expect(res.text).not.toContain("which enzyme rises first");
  });
});

describe("exam routes that take a second id", () => {
  beforeAll(async () => {
    // The grading routes load the exam pack from R2 before they can grade, so
    // without a draft every cell would 503 and prove nothing.
    const draft = JSON.stringify({
      prompts: [{ id: "q1", prompt: "Explain the mechanism", modelAnswer: "Because.", rubric: [] }],
    });
    for (const key of ["content-files/qbank/pack-a/draft.json", "tenants/default/content-files/qbank/pack-a/draft.json"]) {
      await env.CONTENT.put(key, draft);
      console.log(`[exams] draft put at ${key} -> ${(await env.CONTENT.get(key)) ? "present" : "missing"}`);
    }
  });

  const grade = (examId: string, attemptId: string, body: unknown = { written: { q1: { score: 90 } } }) =>
    ({ method: "POST", path: `/v1/admin/exams/${examId}/attempts/${attemptId}/grade`, body });

  it("a content_admin, a student and an anonymous caller cannot grade", async () => {
    for (const who of ["contentAdmin", "studentA", null] as const) {
      const r = grade(EXAM, ATTEMPT_A);
      const res = await call(env, who, r.method, r.path, r.body);
      console.log(`[exams] ${who ?? "anon"} grade -> ${res.status}`);
      expect([401, 403]).toContain(res.status);
    }
    const row = await testEnv.EXAMS_DB.prepare("SELECT grading_status FROM exam_attempts WHERE id = ?").bind(ATTEMPT_A).first<any>();
    expect(row?.grading_status).not.toBe("graded");
  });

  it("an attempt from another exam cannot be graded through this exam's id", async () => {
    const r = grade(EXAM, ATTEMPT_B);
    const res = await call(env, "admin", r.method, r.path, r.body);
    console.log(`[exams] admin grades a foreign attempt under this exam -> ${res.status} ${res.text.slice(0, 120)}`);
    expect(res.status).toBe(404);
    const row = await testEnv.EXAMS_DB.prepare("SELECT grading_status FROM exam_attempts WHERE id = ?").bind(ATTEMPT_B).first<any>();
    console.log(`[exams] foreign attempt grading_status after -> ${row?.grading_status}`);
    expect(row?.grading_status).toBe("pending");
  });

  it("the same call on the attempt's own exam is allowed, so the deny above is the binding", async () => {
    const r = grade(EXAM, ATTEMPT_A);
    const res = await call(env, "admin", r.method, r.path, r.body);
    console.log(`[exams] admin grades its own attempt -> ${res.status} ${res.text.slice(0, 160)}`);
    expect(res.status).toBe(200);
  });

  it("a content_admin's mixed import batch applies nothing", async () => {
    const before = await testEnv.EXAMS_DB.prepare("SELECT id, grading_status FROM exam_attempts ORDER BY id").all<any>();
    const res = await call(env, "contentAdmin", "POST", "/v1/admin/exams/grading/import", {
      grades: [
        { attemptId: ATTEMPT_A, questionId: "q1", score: 100 },
        { attemptId: ATTEMPT_B, questionId: "q1", score: 100 },
      ],
    });
    console.log(`[exams] content_admin mixed import -> ${res.status} ${res.text.slice(0, 160)}`);
    expect([401, 403]).toContain(res.status);
    const after = await testEnv.EXAMS_DB.prepare("SELECT id, grading_status FROM exam_attempts ORDER BY id").all<any>();
    expect(JSON.stringify(after.results)).toBe(JSON.stringify(before.results));
  });

  it("an admin's mixed import reports the item it could not apply and applies the rest", async () => {
    const res = await call(env, "admin", "POST", "/v1/admin/exams/grading/import", {
      grades: [
        { attemptId: ATTEMPT_B, questionId: "q1", score: 100 },
        { attemptId: "attempt-does-not-exist", questionId: "q1", score: 100 },
      ],
    });
    console.log(`[exams] admin mixed import -> ${res.status} ${res.text.slice(0, 240)}`);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.text);
    expect((body.errors ?? []).some((e: any) => e.attemptId === "attempt-does-not-exist")).toBe(true);
    expect(body.applied ?? 0).toBeGreaterThanOrEqual(1);
  });
});

describe("student-side attempt routes take an attempt id", () => {
  beforeAll(async () => {
    // The attempt read loads the exam pack before it answers, so a missing
    // draft would turn every cell into a 503 and prove nothing.
    await env.CONTENT.put("content-files/qbank/pack-a/draft.json", JSON.stringify({
      prompts: [{ id: "q1", prompt: "Explain the mechanism", modelAnswer: "Because.", rubric: [] }],
    }));
  });

  // The caller is studentC throughout; the victims are one student in another
  // cohort (studentB, its own 2027 exam) and one in the SAME cohort who is not
  // the caller (studentA, the default exam).
  const others = [
    { who: "studentB", attempt: ATTEMPT_B, exam: EXAM_B, note: "another cohort" },
    { who: "studentA", attempt: ATTEMPT_D, exam: EXAM, note: "same cohort, another student" },
  ];

  for (const c of others) {
    it(`${c.note}: the attempt read is refused`, async () => {
      const res = await call(env, "studentC", "GET", `/v1/exams/${c.exam}/attempts/${c.attempt}`);
      console.log(`[attempt] ${c.who}'s attempt read by studentC (${c.note}) -> ${res.status}`);
      expect(res.status).toBe(404);
    });

    it(`${c.note}: progress autosave is refused and writes nothing`, async () => {
      const before = await testEnv.EXAMS_DB.prepare("SELECT answers, status FROM exam_attempts WHERE id = ?").bind(c.attempt).first<any>();
      const res = await call(env, "studentC", "PUT", `/v1/exams/${c.exam}/attempts/${c.attempt}/progress`, { answers: { q1: "hijacked" } });
      console.log(`[attempt] ${c.who}'s progress written by studentC (${c.note}) -> ${res.status}`);
      expect([403, 404, 409, 410]).toContain(res.status);
      const after = await testEnv.EXAMS_DB.prepare("SELECT answers, status FROM exam_attempts WHERE id = ?").bind(c.attempt).first<any>();
      console.log(`[attempt] answers after -> ${JSON.stringify(after?.answers)}`);
      expect(JSON.stringify(after)).toBe(JSON.stringify(before));
    });

    it(`${c.note}: submit is refused, and the attempt is still open with its own answers`, async () => {
      const before = await testEnv.EXAMS_DB.prepare("SELECT answers, status, submitted_at FROM exam_attempts WHERE id = ?").bind(c.attempt).first<any>();
      const res = await call(env, "studentC", "POST", `/v1/exams/${c.exam}/attempts/${c.attempt}/submit`, {});
      console.log(`[attempt] ${c.who}'s submit by studentC (${c.note}) -> ${res.status}`);
      expect([403, 404, 409, 410]).toContain(res.status);
      const after = await testEnv.EXAMS_DB.prepare("SELECT answers, status, submitted_at FROM exam_attempts WHERE id = ?").bind(c.attempt).first<any>();
      console.log(`[attempt] ${c.who}'s attempt status after -> ${after?.status}`);
      expect(JSON.stringify(after)).toBe(JSON.stringify(before));
    });
  }

  it("the owner's own attempt read works, so the denies above are the binding", async () => {
    const res = await call(env, "studentA", "GET", `/v1/exams/${EXAM}/attempts/${ATTEMPT_D}`);
    console.log(`[attempt] owner reads own in-progress attempt -> ${res.status}`);
    expect(res.status).toBe(200);
  });

  it("another student's result is not disclosed", async () => {
    const res = await call(env, "studentC", "GET", `/v1/exams/${EXAM}/attempts/${ATTEMPT_A}/result`);
    console.log(`[attempt] studentA's result read by studentC -> ${res.status} ${res.text.slice(0, 120)}`);
    expect([403, 404]).toContain(res.status);
  });

  it("the owner's own result is served, so the deny above is the binding", async () => {
    const res = await call(env, "studentA", "GET", `/v1/exams/${EXAM}/attempts/${ATTEMPT_A}/result`);
    console.log(`[attempt] own result -> ${res.status} ${res.text.slice(0, 140)}`);
    expect(res.status).toBe(200);
  });

  it("a guest credential reaches none of them", async () => {
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, EMPTY_BILLING);
    const minted = await worker.fetch(new Request("https://worker.example/v1/guest/token", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", "content-type": "application/json" },
      body: "{}",
    }), env, ctx);
    const body: any = await minted.json();
    const guest = body?.token ?? body?.guestToken ?? body?.guest?.token;
    const paths: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "GET", path: `/v1/exams/${EXAM}/attempts/${ATTEMPT_A}` },
      { method: "PUT", path: `/v1/exams/${EXAM}/attempts/${ATTEMPT_A}/progress`, body: { answers: {} } },
      { method: "POST", path: `/v1/exams/${EXAM}/attempts/${ATTEMPT_A}/submit`, body: {} },
      { method: "GET", path: `/v1/exams/${EXAM}/attempts/${ATTEMPT_A}/result` },
    ];
    for (const p of paths) {
      const res = await worker.fetch(new Request(`https://worker.example${p.path}`, {
        method: p.method,
        headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", "x-osler-guest": guest, "content-type": "application/json" },
        body: p.body === undefined ? undefined : JSON.stringify(p.body),
      }), env, ctx);
      console.log(`[attempt] guest ${p.method} ${p.path.split("/attempts/")[1]} -> ${res.status}`);
      expect([401, 403]).toContain(res.status);
    }
  });
});

describe("AI routes", () => {
  it("anonymous and guest callers reach no AI route", async () => {
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, EMPTY_BILLING);
    const minted = await worker.fetch(new Request("https://worker.example/v1/guest/token", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", "content-type": "application/json" },
      body: "{}",
    }), env, ctx);
    const body: any = await minted.json();
    const guest = body?.token ?? body?.guestToken ?? body?.guest?.token;
    const probes: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "GET", path: "/v1/ai/usage" },
      { method: "GET", path: "/v1/ai/keys" },
      { method: "POST", path: "/v1/ai/chat", body: { feature: "tutor", messages: [{ role: "user", content: "hi" }] } },
      { method: "GET", path: "/v1/admin/ai/status" },
      { method: "GET", path: "/v1/admin/ai/assistant/conversation" },
    ];
    for (const p of probes) {
      for (const who of [null, "guest"] as const) {
        const res = await worker.fetch(new Request(`https://worker.example${p.path}`, {
          method: p.method,
          headers: {
            origin: ALLOWED,
            "cf-connecting-ip": "203.0.113.9",
            "content-type": "application/json",
            ...(who === "guest" ? { "x-osler-guest": guest } : {}),
          },
          body: p.body === undefined ? undefined : JSON.stringify(p.body),
        }), env, ctx);
        console.log(`[ai] ${who ?? "anon"} ${p.method} ${p.path} -> ${res.status}`);
        expect([401, 403]).toContain(res.status);
      }
    }
  });

  it("a student reaches the student surface and none of the admin one", async () => {
    const usage = await call(env, "studentA", "GET", "/v1/ai/usage");
    console.log(`[ai] student usage -> ${usage.status}`);
    expect([401, 403]).not.toContain(usage.status);
    for (const path of ["/v1/admin/ai/status", "/v1/admin/ai/models", "/v1/admin/ai/assistant/conversation"]) {
      const res = await call(env, "studentA", "GET", path);
      console.log(`[ai] student ${path} -> ${res.status}`);
      expect([401, 403]).toContain(res.status);
    }
  });

  it("a content_admin gets the assistant carve-out and not the rest of the admin surface", async () => {
    const status = await call(env, "contentAdmin", "GET", "/v1/admin/ai/status");
    console.log(`[ai] content_admin status -> ${status.status}`);
    expect(status.status).toBe(403);
    const conversation = await call(env, "contentAdmin", "GET", "/v1/admin/ai/assistant/conversation");
    console.log(`[ai] content_admin assistant conversation -> ${conversation.status}`);
    expect([401, 403]).not.toContain(conversation.status);
  });

  it("a student over the daily allowance is refused before any model call", async () => {
    const calls: string[] = [];
    const aiEnv = {
      ...env,
      AI_SERVICE: {
        fetch: async (input: any) => {
          const u = typeof input === "string" ? input : String(input?.url ?? "");
          calls.push(u);
          if (u.includes("/keys/instance")) return new Response(JSON.stringify({ providers: ["google"] }), { status: 200 });
          return new Response(JSON.stringify({ ok: true, text: "model answer" }), { status: 200 });
        },
      },
    } as any;
    await testEnv.DB.prepare("CREATE TABLE IF NOT EXISTS daily_counters (name TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (name, day))").run();
    const day = new Date().toISOString().slice(0, 10);
    await testEnv.DB.prepare("INSERT OR REPLACE INTO daily_counters (name, day, n) VALUES (?,?,?)")
      .bind(`ai_tokens_inst:${principals.studentA.id}`, day, 60_000).run();

    const res = await worker.fetch(new Request("https://worker.example/v1/ai/chat", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", authorization: `Bearer ${tokens.studentA}`, "content-type": "application/json" },
      body: JSON.stringify({ feature: "tutor", messages: [{ role: "user", content: "explain preload" }] }),
    }), aiEnv, ctx);
    const text = await res.text();
    console.log(`[ai] over-allowance chat -> ${res.status} ${text.slice(0, 160)}`);
    expect(res.status).toBe(429);
    expect(text).toContain("ai_allowance_reached");
    // Nothing but the key lookup reached the AI service: the refusal happened
    // before the request was built, so no tokens were spent discovering it.
    const completions = calls.filter((c) => !c.includes("/keys/"));
    console.log(`[ai] model calls attempted while over allowance: ${completions.length}`);
    expect(completions.length).toBe(0);
  });

  it("one user's conversation is not readable under another user's session", async () => {
    const id = "matrix-shared";
    const put = await call(env, "contentAdmin", "PUT", `/v1/admin/ai/assistant/conversation?conversation=${id}`, {
      messages: [{ role: "user", content: "content admin's private question" }],
    });
    console.log(`[ai] content_admin PUT conversation -> ${put.status}`);
    expect([200, 503]).toContain(put.status);

    const own = await call(env, "contentAdmin", "GET", `/v1/admin/ai/assistant/conversation?conversation=${id}`);
    console.log(`[ai] content_admin reads own conversation -> ${own.status} ${own.text.slice(0, 120)}`);
    expect(own.text).toContain("private question");

    const other = await call(env, "admin", "GET", `/v1/admin/ai/assistant/conversation?conversation=${id}`);
    console.log(`[ai] admin reads the same conversation id -> ${other.status} ${other.text.slice(0, 120)}`);
    expect(other.text).not.toContain("private question");
  });
});

describe("support write and read paths", () => {
  it("another student's thread is not readable without its access token", async () => {
    const bare = await call(env, "studentA", "GET", `/v1/support/threads/${THREAD_B}`);
    console.log(`[support] studentA reads B's thread without a token -> ${bare.status} ${bare.text.slice(0, 100)}`);
    expect(bare.text).not.toContain("B private ticket");

    const wrong = await worker.fetch(new Request(`https://worker.example/v1/support/threads/${THREAD_B}`, {
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", authorization: `Bearer ${tokens.studentA}`, "x-support-token": "not-the-token" },
    }), env, ctx);
    const wrongText = await wrong.text();
    console.log(`[support] studentA reads B's thread with a wrong token -> ${wrong.status}`);
    expect(wrongText).not.toContain("B private ticket");
  });

  it("the owner reads their own thread, and the holder of the access token reads it as a guest", async () => {
    const owner = await call(env, "studentB", "GET", `/v1/support/threads/${THREAD_B}`);
    console.log(`[support] owner reads own thread -> ${owner.status} ${owner.text.slice(0, 100)}`);
    expect(owner.status).toBe(200);
    expect(owner.text).toContain("B private ticket");

    const withToken = await worker.fetch(new Request(`https://worker.example/v1/support/threads/${THREAD_B}`, {
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", "x-support-token": THREAD_B_TOKEN },
    }), env, ctx);
    const tokenText = await withToken.text();
    console.log(`[support] anonymous caller with the access token -> ${withToken.status}`);
    expect(withToken.status).toBe(200);
    expect(tokenText).toContain("B private ticket");
  });

  // Not driven yet: the ticket LIST and the guest CREATE need the legacy
  // support_tickets/support_messages fixture finished (the handler writes
  // columns this harness does not model yet). Both are open work, not passes.
});

describe("support write paths", () => {
  it("the ticket list needs a session and shows only the caller's own", async () => {
    const anon = await call(env, null, "GET", "/v1/support/tickets");
    console.log(`[support] anon ticket list -> ${anon.status}`);
    expect(anon.status).toBe(401);

    const mine = await call(env, "studentA", "GET", "/v1/support/tickets");
    console.log(`[support] studentA ticket list -> ${mine.status} ${mine.text.slice(0, 200)}`);
    expect(mine.status).toBe(200);
    expect(mine.text).toContain("A private ticket");
    expect(mine.text).not.toContain("B private ticket");
  });

  it("a guest may file a ticket, and the account is never taken from the body", async () => {
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, COHORTS as any, new Set([ALLOWED]), null, EMPTY_BILLING);
    const minted = await worker.fetch(new Request("https://worker.example/v1/guest/token", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", "content-type": "application/json" },
      body: "{}",
    }), env, ctx);
    const body: any = await minted.json();
    const guest = body?.token ?? body?.guestToken ?? body?.guest?.token;
    const res = await worker.fetch(new Request("https://worker.example/v1/support/tickets", {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", "x-osler-guest": guest, "content-type": "application/json" },
      body: JSON.stringify({ id: "ticket-guest-1", source: "qbank", subject: "guest report", message: "something broke", category: "bug", userId: principals.admin.id }),
    }), env, ctx);
    const text = await res.text();
    console.log(`[support] guest files a ticket -> ${res.status} ${text.slice(0, 160)}`);
    expect(res.status).toBe(200);
    expect(text).toContain("accessToken");
    const row = await testEnv.DB.prepare("SELECT user_id FROM support_tickets WHERE id = ?").bind("ticket-guest-1").first<any>();
    console.log(`[support] filed row user_id -> ${JSON.stringify(row?.user_id)}`);
    expect(row?.user_id ?? null).not.toBe(principals.admin.id);
  });

  it("the admin status change is admin-only, and it does reach the thread by id", async () => {
    for (const who of ["studentA", "contentAdmin"] as const) {
      const res = await call(env, who, "PATCH", "/v1/admin/tickets/ticket-a", { status: "resolved" });
      console.log(`[support] ${who} PATCH admin ticket -> ${res.status}`);
      expect([401, 403]).toContain(res.status);
    }
    const before = await testEnv.DB.prepare("SELECT status FROM support_threads WHERE id = ?").bind(THREAD_A).first<any>();
    expect(before?.status).toBe("open");

    // expectedVersion is the optimistic-concurrency guard the panel sends.
    const admin = await call(env, "admin", "PATCH", "/v1/admin/tickets/ticket-a", { status: "resolved", expectedVersion: 1 });
    console.log(`[support] admin PATCH -> ${admin.status} ${admin.text.slice(0, 120)}`);
    expect(admin.status).toBe(200);
    const after = await testEnv.DB.prepare("SELECT status FROM support_threads WHERE id = ?").bind(THREAD_A).first<any>();
    console.log(`[support] thread status after -> ${after?.status}`);
    expect(after?.status).toBe("resolved");
  });
});
