/**
 * Final workspace-confinement blockers (PR #912): a NAMED workspace
 * (`/c/<batch>/…`) confines even an instance admin on the people/access
 * surfaces that used to aggregate silently under a batch URL, body
 * cohort ids outside the named batch refuse on panel and MCP, a
 * NULL-cohort content row is the default cohort everywhere, a phantom
 * semester selector refuses at the seam, by-id content byte actions
 * rebind to the row's own prefix, access approval defaults to the
 * selected workspace, and the cohort echo says what actually happened
 * (announcements POST, question flags, confined reads/writes).
 *
 * Pathless remains the instance/global door throughout.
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

const JWT_SECRET = "workspace-confinement-final-secret";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID().slice(0, 8);
const B1 = `w1-${suffix}`;
const B2 = `w2-${suffix}`;
const S1 = `${B1}-s1`;
const S2 = `${B2}-s1`;
const ADMIN = `u-admin-${suffix}`;
const ST1 = `u-st1-${suffix}`;
const ST2 = `u-st2-${suffix}`;
const TE1 = `u-te1-${suffix}`;
const TE2 = `u-te2-${suffix}`;
const TE3 = `u-te3-${suffix}`;
const NULL_OBJ = "11111111-1111-4111-8111-0000000000aa";

const store = new Map<string, string>([
  ["_osler.config.json", JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" }, cohorts: { default: B2, hosts: {} } } })],
]);
const bucket = {
  get: async (key: string) => (store.has(key)
    ? { text: async () => store.get(key)!, body: new Response(store.get(key)!).body, size: store.get(key)!.length, etag: "e", httpMetadata: {}, customMetadata: {}, arrayBuffer: async () => enc.encode(store.get(key)!) }
    : null),
  head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e" } : null),
  put: async (key: string, v: any) => void store.set(key, typeof v === "string" ? v : await new Response(v).text()),
  delete: async (key: string) => void store.delete(key),
  list: async (o: { prefix?: string } = {}) => ({
    objects: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k, size: store.get(k)!.length, etag: "e" })),
    truncated: false, delimitedPrefixes: [],
  }),
};
const env = { ...testEnv, CONTENT: bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
let adminToken = "";
let mcpToken = "";
let cohortToken = "";

async function call(method: string, path: string, body?: unknown, bearer?: string) {
  const headers: Record<string, string> = {
    origin: ALLOWED, "cf-connecting-ip": "203.0.113.23",
    authorization: `Bearer ${bearer ?? adminToken}`,
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(
    new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env, ctx,
  );
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, text, json, echo: res.headers.get("x-osler-cohort"), semEcho: res.headers.get("x-osler-semester") };
}
const mcp = (path: string, name: string, args: unknown) =>
  call("POST", path, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, mcpToken);
const mcpErr = (r: any) => r.json?.result?.isError === true;
const mcpText = (r: any) => String(r.json?.result?.content?.[0]?.text ?? r.text);

const db = () => testEnv.DB;
const one = (sql: string, ...binds: unknown[]) => db().prepare(sql).bind(...binds).first<any>();

beforeAll(async () => {
  const d = db();
  for (const t of [
    "users", "sessions", "user_scopes", "api_tokens", "content_objects",
    "support_tickets", "support_threads", "entitlements", "admin_audit",
    "guest_presence", "invites", "access_requests", "semester_requests",
    "question_flags", "question_flag_settings", "announcements",
    "refresh_tokens", "auth_identities",
  ]) {
    await d.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await d.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, semester_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, password_hash TEXT, password_salt TEXT, email_verified_at INTEGER, gemini_api_key TEXT, gemini_model TEXT, gemini_max_wait INTEGER)`).run();
  await d.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE refresh_tokens (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE auth_identities (id TEXT PRIMARY KEY, user_id TEXT, provider TEXT, provider_subject TEXT, created_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await d.prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE content_objects (id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT, status TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, submitted_at INTEGER, reviewed_by TEXT, reviewed_at INTEGER, rejection_reason TEXT, scheduled_publish_at INTEGER, scheduled_unpublish_at INTEGER, published_r2_key TEXT, published_body_sha1 TEXT, origin_r2_key TEXT, target_path TEXT, cohort_id TEXT, semester_id TEXT, language TEXT)`).run();
  await d.prepare(`CREATE TABLE support_tickets (id TEXT PRIMARY KEY, user_id TEXT, username TEXT, source TEXT, category TEXT, subject TEXT, message TEXT, context TEXT, status TEXT DEFAULT 'open', reply TEXT, created_at INTEGER, updated_at INTEGER, resolved_at INTEGER, thread_id TEXT, version INTEGER DEFAULT 1, deleted_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE support_threads (id TEXT PRIMARY KEY, user_id TEXT, username TEXT, cohort_id TEXT, status TEXT DEFAULT 'open', version INTEGER DEFAULT 1, created_at INTEGER, updated_at INTEGER, resolved_at INTEGER, deleted_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE entitlements (id TEXT PRIMARY KEY, subject_type TEXT, subject_id TEXT, kind TEXT, item_key TEXT, source TEXT DEFAULT 'manual', note TEXT, granted_by TEXT, granted_at INTEGER, expires_at INTEGER, revoked_at INTEGER, revoked_by TEXT, cohort_id TEXT, semester_id TEXT)`).run();
  await d.prepare(`CREATE TABLE admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE guest_presence (aid TEXT PRIMARY KEY, cohort_id TEXT, display_name TEXT, first_seen_at INTEGER, last_seen_at INTEGER, report_count INTEGER DEFAULT 1)`).run();
  await d.prepare(`CREATE TABLE invites (id TEXT PRIMARY KEY, code_hash TEXT, code_hint TEXT, cohort_id TEXT, semester_id TEXT, role TEXT DEFAULT 'student', note TEXT, max_uses INTEGER DEFAULT 1, uses INTEGER DEFAULT 0, expires_at INTEGER, revoked_at INTEGER, created_by TEXT, created_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE access_requests (id TEXT PRIMARY KEY, name TEXT, email TEXT, cohort_id TEXT, note TEXT, status TEXT DEFAULT 'pending', created_at INTEGER, decided_at INTEGER, decided_by TEXT, invite_id TEXT)`).run();
  await d.prepare(`CREATE TABLE semester_requests (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT, status TEXT DEFAULT 'pending', created_at INTEGER, decided_at INTEGER, decided_by TEXT)`).run();
  await d.prepare(`CREATE TABLE question_flag_settings (id INTEGER PRIMARY KEY, enabled INTEGER DEFAULT 1, threshold REAL DEFAULT 0.1, min_attempts INTEGER DEFAULT 30, updated_by TEXT, updated_at INTEGER DEFAULT 0)`).run();
  await d.prepare(`CREATE TABLE question_flags (source TEXT, cohort_id TEXT, semester_id TEXT, pack_uid TEXT, item_id TEXT, status TEXT DEFAULT 'open', note TEXT, attempts INTEGER DEFAULT 0, answered INTEGER DEFAULT 0, correct INTEGER DEFAULT 0, wilson_low REAL, wilson_high REAL, discrimination REAL, upper_answered INTEGER, upper_correct_rate REAL, correct_rate REAL, reasons_json TEXT DEFAULT '[]', options_json TEXT DEFAULT '[]', severity TEXT, still_suspicious INTEGER DEFAULT 1, first_seen_at INTEGER, last_seen_at INTEGER, status_changed_at INTEGER, status_changed_by TEXT, answered_at_status INTEGER DEFAULT 0, PRIMARY KEY (source, cohort_id, semester_id, pack_uid, item_id))`).run();
  await d.prepare(`CREATE TABLE announcements (id TEXT PRIMARY KEY, cohort_id TEXT, semester_id TEXT, title TEXT, body_md TEXT, level TEXT DEFAULT 'info', status TEXT DEFAULT 'draft', pinned INTEGER DEFAULT 0, publish_at INTEGER, expires_at INTEGER, created_by TEXT, created_at INTEGER, updated_at INTEGER)`).run();

  const t = Date.now();
  const people: Array<[string, string, string]> = [
    [ADMIN, "admin", B1], [ST1, "student", B1], [ST2, "student", B2],
    [TE1, "student", B1], [TE2, "student", B2], [TE3, "student", B1],
  ];
  for (const [id, role, cohort] of people) {
    await d.prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)")
      .bind(id, id, id, role, cohort, t, t).run();
  }
  const sid = `s-${ADMIN}`;
  const payload = b64url(enc.encode(JSON.stringify({ sub: ADMIN, sid, role: "admin", exp: Math.floor((t + 7 * 86400_000) / 1000) })));
  adminToken = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
  await d.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
    .bind(sid, ADMIN, await sha256b64(adminToken), t + 7 * 86400_000, t, t).run();

  await adoptCohortSchema(d);
  await backfillCohortScope(d);
  // The legacy default cohort and each batch's semester registry rows.
  await d.prepare("INSERT OR IGNORE INTO cohorts (id, label, kind, created_at, updated_at) VALUES ('default', 'Default', 'batch', ?, ?)").bind(t, t).run();
  for (const [sem, cohort] of [[S1, B1], [`${B1}-s2`, B1], [S2, B2], ["default-s1", "default"]] as const) {
    await d.prepare("INSERT OR IGNORE INTO semesters (id, cohort_id, slug, label, created_at, updated_at) VALUES (?,?,?,?,?,?)")
      .bind(sem, cohort, sem, sem, t, t).run();
  }

  // Tickets: one open per batch, one resolved in B2 for the delete probe.
  for (const [ticket, cohort, user, status] of [
    [`ticket-b1-${suffix}`, B1, ST1, "open"],
    [`ticket-b2-${suffix}`, B2, ST2, "open"],
    [`ticket-b2-done-${suffix}`, B2, ST2, "resolved"],
  ] as const) {
    await d.prepare("INSERT INTO support_threads (id, user_id, username, cohort_id, status, version, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)")
      .bind(`thread-${ticket}`, user, user, cohort, status, t, t).run();
    await d.prepare("INSERT INTO support_tickets (id, user_id, username, source, category, subject, message, status, created_at, updated_at, thread_id, version) VALUES (?,?,?,?,?,?,?,?,?,?,?,1)")
      .bind(ticket, user, user, "app", "bug", `subject-${cohort}`, `message-${cohort}`, status, t, t, `thread-${ticket}`).run();
  }

  // Content: pending per batch (badges), B2 draft/published/semester
  // rows for the rebind probes, and a legacy NULL-cohort draft.
  const objects: Array<[string, string, string | null, string | null, string | null]> = [
    [`obj-pend-b1-${suffix}`, "pending", B1, null, null],
    [`obj-pend-b2-${suffix}`, "pending", B2, null, null],
    [`obj-draft-b2-${suffix}`, "draft", B2, null, null],
    [`obj-pub-b2-${suffix}`, "published", B2, null, "content-files/qbank/pub-b2/questions.json"],
    [`obj-pub-b2sem-${suffix}`, "published", B2, S2, "content-files/qbank/pub-b2sem/questions.json"],
    [`obj-del-b2-${suffix}`, "draft", B2, null, null],
    [NULL_OBJ, "draft", null, null, null],
  ];
  for (const [id, status, cohort, semester, publishedKey] of objects) {
    await d.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, submitted_at, published_r2_key, target_path, cohort_id, semester_id, language) VALUES (?,?, 'quiz', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'en')")
      .bind(id, `content/quiz/${id}`, id, status, ADMIN, t, t, t, publishedKey, id, cohort, semester).run();
  }
  store.set(`tenants/${B2}/content/quiz/obj-pub-b2-${suffix}/published.json`, "{}");
  store.set(`tenants/${B2}/content-files/qbank/pub-b2/questions.json`, "live-b2");
  store.set(`tenants/${B1}/content-files/qbank/pub-b2/questions.json`, "live-b1-namesake");
  store.set(`tenants/${B2}/s/${S2}/content-files/qbank/pub-b2sem/questions.json`, "live-b2sem");
  store.set(`tenants/${B2}/content/quiz/obj-del-b2-${suffix}/draft.json`, "del-b2");
  store.set(`tenants/${B1}/content/quiz/obj-del-b2-${suffix}/draft.json`, "del-b1-namesake");
  store.set(`tenants/default/content/quiz/${NULL_OBJ}/draft.json`, JSON.stringify({ title: "legacy" }));

  await d.prepare("INSERT INTO guest_presence (aid, cohort_id, display_name, first_seen_at, last_seen_at) VALUES (?,?,?,?,?)")
    .bind(`guest-${suffix}`, B2, "Guest Two", t, t).run();

  for (const [id, cohort] of [[`invite-b1-${suffix}`, B1], [`invite-b2-${suffix}`, B2]] as const) {
    await d.prepare("INSERT INTO invites (id, code_hash, code_hint, cohort_id, max_uses, uses, created_by, created_at) VALUES (?,?,?,?,1,0,?,?)")
      .bind(id, `hash-${id}`, "hint", cohort, ADMIN, t).run();
  }
  for (const [id, cohort] of [
    [`req-b1-${suffix}`, B1], [`req-b2-${suffix}`, B2],
    [`req-null-${suffix}`, null], [`req-null2-${suffix}`, null],
  ] as const) {
    await d.prepare("INSERT INTO access_requests (id, name, email, cohort_id, status, created_at) VALUES (?,?,?,?, 'pending', ?)")
      .bind(id, id, `${id}@example.test`, cohort, t).run();
  }
  await d.prepare("INSERT INTO semester_requests (id, user_id, cohort_id, semester_id, status, created_at) VALUES (?,?,?,?, 'pending', ?)")
    .bind(`semreq-b1-${suffix}`, ST1, B1, `${B1}-s2`, t).run();
  await d.prepare("INSERT INTO semester_requests (id, user_id, cohort_id, semester_id, status, created_at) VALUES (?,?,?,?, 'pending', ?)")
    .bind(`semreq-b2-${suffix}`, ST2, B2, S2, t).run();

  for (const [id, subjectType, subjectId, cohort] of [
    [`ent-b1-${suffix}`, "user", ST1, B1],
    [`ent-b2-${suffix}`, "user", ST2, B2],
    [`ent-global-${suffix}`, "user", ST1, null],
    [`ent-cohort-b2-${suffix}`, "cohort", B2, null],
  ] as const) {
    await d.prepare("INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, granted_by, granted_at, cohort_id) VALUES (?,?,?, 'plan', 'pro', ?, ?, ?)")
      .bind(id, subjectType, subjectId, ADMIN, t, cohort).run();
  }
  for (const [id, user, cohort, role] of [
    [`grant-admin-${suffix}`, ADMIN, null, "instance_admin"],
    [`grant-b1-${suffix}`, TE1, B1, "content_admin"],
    [`grant-ba1-${suffix}`, TE1, B1, "batch_admin"],
    [`grant-b2-${suffix}`, TE2, B2, "content_admin"],
    [`grant-global-${suffix}`, TE3, null, "content_admin"],
  ] as const) {
    await d.prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, granted_by, granted_at) VALUES (?,?,?,?,?,?)")
      .bind(id, user, role, cohort, ADMIN, t).run();
  }
  for (const cohort of [B1, B2]) {
    await d.prepare("INSERT INTO question_flags (source, cohort_id, semester_id, pack_uid, item_id, status, attempts, correct, first_seen_at, last_seen_at, status_changed_at) VALUES ('tutor', ?, '', ?, 'q1', 'open', 50, 2, ?, ?, ?)")
      .bind(cohort, `pack-${cohort}`, t, t, t).run();
  }

  resetCacheFlags();
  invalidateWorkerPlan();
  // Config default is B2 on purpose: approval with no body/request
  // cohort must land in the SELECTED workspace (B1), not the config.
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { defaultCohort: B2, hosts: {}, ids: [B1, B2, "default"] } as any, new Set([ALLOWED]), null,
    parseBillingSettings({ plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD" }], paidPacks: [] }));

  // A cohort (batch) admin of B1 with their own session, for the
  // AI/System super-admin-only probes.
  const csid = `s-${TE1}`;
  const cpayload = b64url(enc.encode(JSON.stringify({ sub: TE1, sid: csid, role: "student", exp: Math.floor((t + 7 * 86400_000) / 1000) })));
  cohortToken = `${cpayload}.${await hmacb64(cpayload, JWT_SECRET)}`;
  await d.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
    .bind(csid, TE1, await sha256b64(cohortToken), t + 7 * 86400_000, t, t).run();

  const mint = await call("POST", "/v1/admin/tokens", { name: "confinement agent", scope: "admin" });
  expect(mint.status).toBe(201);
  mcpToken = mint.json.token;
});

describe("named workspace confines panel tickets and badges", () => {
  it("list/thread/PATCH/DELETE stay in the named batch; pathless is the instance door", async () => {
    const list = await call("GET", `/c/${B1}/v1/admin/tickets`);
    expect(list.status).toBe(200);
    expect(list.text).toContain(`ticket-b1-${suffix}`);
    expect(list.text).not.toContain(`ticket-b2-${suffix}`);
    expect(list.json.openCount).toBe(1);
    expect(list.echo).toBe(B1);

    const thread = await call("GET", `/c/${B1}/v1/admin/tickets/ticket-b2-${suffix}/thread`);
    expect(thread.status).toBe(403);
    expect(thread.text).not.toContain(`message-${B2}`);

    const patch = await call("PATCH", `/c/${B1}/v1/admin/tickets/ticket-b2-${suffix}`, { expectedVersion: 1, status: "resolved", reply: "hijack" });
    expect(patch.status).toBe(403);
    expect(patch.echo).toBe(B1);
    const row = await one("SELECT status, reply FROM support_tickets WHERE id = ?", `ticket-b2-${suffix}`);
    expect(row.status).toBe("open");
    expect(row.reply).toBeFalsy();

    const del = await call("DELETE", `/c/${B1}/v1/admin/tickets/ticket-b2-done-${suffix}`);
    expect(del.status).toBe(403);
    const still = await one("SELECT deleted_at FROM support_tickets WHERE id = ?", `ticket-b2-done-${suffix}`);
    expect(still.deleted_at).toBeFalsy();

    const own = await call("PATCH", `/c/${B1}/v1/admin/tickets/ticket-b1-${suffix}`, { expectedVersion: 1, reply: "on it" });
    expect(own.status).toBe(200);

    const pathless = await call("GET", "/v1/admin/tickets");
    expect(pathless.text).toContain(`ticket-b2-${suffix}`);
    expect(pathless.echo).toBe("all");
  });

  it("badges count only the named batch and echo it", async () => {
    const badges = await call("GET", `/c/${B1}/v1/admin/badges`);
    expect(badges.status).toBe(200);
    expect(badges.json.pendingCount).toBe(1);
    expect(badges.json.openTicketCount).toBe(1);
    expect(badges.json.semesterRequestCount).toBe(1);
    expect(badges.echo).toBe(B1);
  });
});

describe("named workspace confines panel people/access lists", () => {
  it("access requests list/decide, semester requests decide", async () => {
    const list = await call("GET", `/c/${B1}/v1/admin/access/requests`);
    expect(list.status).toBe(200);
    expect(list.text).toContain(`req-b1-${suffix}`);
    expect(list.text).not.toContain(`req-b2-${suffix}`);
    expect(list.text).not.toContain(`req-null-${suffix}`);
    expect(list.echo).toBe(B1);

    const denyOther = await call("POST", `/c/${B1}/v1/admin/access/requests/decide`, { id: `req-b2-${suffix}`, decision: "deny" });
    expect(denyOther.status).toBe(403);
    expect((await one("SELECT status FROM access_requests WHERE id = ?", `req-b2-${suffix}`)).status).toBe("pending");

    const approveIntoOther = await call("POST", `/c/${B1}/v1/admin/access/requests/decide`, { id: `req-b1-${suffix}`, decision: "approve", cohortId: B2 });
    expect(approveIntoOther.status).toBe(403);
    expect((await one("SELECT status FROM access_requests WHERE id = ?", `req-b1-${suffix}`)).status).toBe("pending");

    const semList = await call("GET", `/c/${B1}/v1/admin/semester-requests`);
    expect(semList.text).toContain(`semreq-b1-${suffix}`);
    expect(semList.text).not.toContain(`semreq-b2-${suffix}`);
    expect(semList.echo).toBe(B1);
    const semDecideOther = await call("POST", `/c/${B1}/v1/admin/access/semester-requests/decide`, { id: `semreq-b2-${suffix}`, decision: "approve" });
    expect(semDecideOther.status).toBe(403);
    expect((await one("SELECT status FROM semester_requests WHERE id = ?", `semreq-b2-${suffix}`)).status).toBe("pending");
  });

  it("access approval defaults to the selected workspace, not the config default", async () => {
    // Pathless: admin's selected workspace is B1, config default is B2.
    const approve = await call("POST", "/v1/admin/access/requests/decide", { id: `req-null-${suffix}`, decision: "approve" });
    expect(approve.status).toBe(200);
    expect(approve.json.cohortId).toBe(B1);
    const invite = await one("SELECT cohort_id FROM invites WHERE id = ?", approve.json.inviteId);
    expect(invite.cohort_id).toBe(B1);
  });

  it("entitlements list/grant/delete and billing access stay in the named batch", async () => {
    const list = await call("GET", `/c/${B1}/v1/admin/entitlements?subjectType=user&subjectId=${ST1}`);
    expect(list.status).toBe(200);
    expect(list.text).toContain(`ent-b1-${suffix}`);
    expect(list.text).not.toContain(`ent-global-${suffix}`);
    expect(list.echo).toBe(B1);

    const listOther = await call("GET", `/c/${B1}/v1/admin/entitlements?subjectType=user&subjectId=${ST2}`);
    expect(listOther.status).toBe(403);
    const listCohortOther = await call("GET", `/c/${B1}/v1/admin/entitlements?subjectType=cohort&subjectId=${B2}`);
    expect(listCohortOther.status).toBe(403);

    const grantOther = await call("POST", `/c/${B1}/v1/admin/entitlements`, { subjectType: "user", subjectId: ST1, kind: "plan", planId: "pro", cohortId: B2 });
    expect(grantOther.status).toBe(403);
    const grantGlobal = await call("POST", `/c/${B1}/v1/admin/entitlements`, { subjectType: "user", subjectId: ST1, kind: "plan", planId: "pro" });
    expect(grantGlobal.status).toBe(403);
    const grantOwn = await call("POST", `/c/${B1}/v1/admin/entitlements`, { subjectType: "cohort", subjectId: B1, kind: "plan", planId: "pro" });
    expect(grantOwn.status).toBe(200);

    const revokeOther = await call("DELETE", `/c/${B1}/v1/admin/entitlements/ent-b2-${suffix}`);
    expect(revokeOther.status).toBe(404);
    expect((await one("SELECT revoked_at FROM entitlements WHERE id = ?", `ent-b2-${suffix}`)).revoked_at).toBeFalsy();
    const revokeGlobal = await call("DELETE", `/c/${B1}/v1/admin/entitlements/ent-global-${suffix}`);
    expect(revokeGlobal.status).toBe(404);

    const view = await call("GET", `/c/${B1}/v1/admin/billing/access?userId=${ST1}&allScopes=1`);
    expect(view.status).toBe(200);
    expect(view.json.cohortId).toBe(B1);
    expect(view.text).not.toContain(`ent-global-${suffix}`);
    expect(view.echo).toBe(B1);
    const viewOther = await call("GET", `/c/${B1}/v1/admin/billing/access?userId=${ST2}`);
    expect(viewOther.status).toBe(403);
    const viewAskedOther = await call("GET", `/c/${B1}/v1/admin/billing/access?userId=${ST1}&cohortId=${B2}`);
    expect(viewAskedOther.status).toBe(403);
  });

  it("guest rows hide in a named workspace; staff grants drop the global OR", async () => {
    const named = await call("GET", `/c/${B1}/v1/admin/users`);
    expect(named.status).toBe(200);
    expect(named.json.guestTotal).toBe(0);
    expect(named.text).not.toContain("Guest Two");
    expect(named.text).not.toContain(ST2);
    const pathless = await call("GET", "/v1/admin/users");
    expect(pathless.json.guestTotal).toBe(1);
    expect(pathless.text).toContain("Guest Two");

    const grants = await call("GET", `/c/${B1}/v1/admin/staff-grants`);
    expect(grants.status).toBe(200);
    expect(grants.text).toContain(`grant-b1-${suffix}`);
    expect(grants.text).not.toContain(`grant-b2-${suffix}`);
    expect(grants.text).not.toContain(`grant-global-${suffix}`);
    expect(grants.echo).toBe(B1);
    const grantsPathless = await call("GET", "/v1/admin/staff-grants");
    expect(grantsPathless.text).toContain(`grant-global-${suffix}`);
  });

  it("users by-id is confined to the named batch", async () => {
    const other = await call("GET", `/c/${B1}/v1/admin/users/${ST2}`);
    expect(other.status).toBe(403);
    const own = await call("GET", `/c/${B1}/v1/admin/users/${ST1}`);
    expect(own.status).toBe(200);
    const patchMove = await call("PATCH", `/c/${B1}/v1/admin/users/${ST1}`, { cohortId: B2 });
    expect(patchMove.status).toBe(403);
    expect((await one("SELECT cohort_id FROM users WHERE id = ?", ST1)).cohort_id).toBe(B1);
  });
});

describe("body cohort ids refuse outside the named workspace (panel)", () => {
  it("invite mint/revoke, grant_staff, create_semester", async () => {
    const mintOther = await call("POST", `/c/${B1}/v1/admin/invites`, { cohortId: B2 });
    expect(mintOther.status).toBe(403);
    const mintOwn = await call("POST", `/c/${B1}/v1/admin/invites`, {});
    expect(mintOwn.status).toBe(201);
    expect(mintOwn.json.cohortId).toBe(B1);
    expect(mintOwn.echo).toBe(B1);

    const revokeOther = await call("POST", `/c/${B1}/v1/admin/invites/revoke`, { id: `invite-b2-${suffix}` });
    expect(revokeOther.status).toBe(404);
    expect((await one("SELECT revoked_at FROM invites WHERE id = ?", `invite-b2-${suffix}`)).revoked_at).toBeFalsy();

    const grantOther = await call("POST", `/c/${B1}/v1/admin/staff-grants`, { userId: TE2, role: "content_admin", cohortId: B2 });
    expect(grantOther.status).toBe(403);
    const grantGlobal = await call("POST", `/c/${B1}/v1/admin/staff-grants`, { userId: TE1, role: "content_admin", cohortId: null });
    expect(grantGlobal.status).toBe(403);
    const revokeGrantOther = await call("DELETE", `/c/${B1}/v1/admin/staff-grants/grant-b2-${suffix}`);
    expect(revokeGrantOther.status).toBe(404);
    expect((await one("SELECT revoked_at FROM staff_grants WHERE id = ?", `grant-b2-${suffix}`)).revoked_at).toBeFalsy();

    const semesterOther = await call("POST", `/c/${B1}/v1/admin/cohorts/${B2}/semesters`, { slug: "s9", label: "S9" });
    expect(semesterOther.status).toBe(403);
    const semesterOwn = await call("POST", `/c/${B1}/v1/admin/cohorts/${B1}/semesters`, { slug: "s9", label: "S9" });
    expect(semesterOwn.status).toBe(201);
    expect(semesterOwn.echo).toBe(B1);
  });
});

describe("MCP named workspace confinement", () => {
  it("list_users body cohort cannot override; get/update/revoke confine", async () => {
    const override = await mcp(`/c/${B1}/v1/mcp`, "list_users", { cohortId: B2 });
    expect(mcpErr(override)).toBe(true);
    expect(mcpText(override)).toContain("outside the named workspace");
    const own = await mcp(`/c/${B1}/v1/mcp`, "list_users", {});
    expect(mcpErr(own)).toBe(false);
    expect(own.text).toContain(ST1);
    expect(own.text).not.toContain(ST2);

    const getOther = await mcp(`/c/${B1}/v1/mcp`, "get_user", { id: ST2 });
    expect(mcpErr(getOther)).toBe(true);
    const updateOther = await mcp(`/c/${B1}/v1/mcp`, "update_user", { id: ST2, displayName: "Hijack" });
    expect(mcpErr(updateOther)).toBe(true);
    const moveOther = await mcp(`/c/${B1}/v1/mcp`, "update_user", { id: ST1, cohortId: B2 });
    expect(mcpErr(moveOther)).toBe(true);
    expect((await one("SELECT cohort_id FROM users WHERE id = ?", ST1)).cohort_id).toBe(B1);
    const revokeOther = await mcp(`/c/${B1}/v1/mcp`, "revoke_user_sessions", { id: ST2 });
    expect(mcpErr(revokeOther)).toBe(true);
    const getOwn = await mcp(`/c/${B1}/v1/mcp`, "get_user", { id: ST1 });
    expect(mcpErr(getOwn)).toBe(false);
  });

  it("invite/grant/semester/access body cohorts refuse outside the named batch", async () => {
    expect(mcpErr(await mcp(`/c/${B1}/v1/mcp`, "create_invite", { cohortId: B2 }))).toBe(true);
    expect(mcpErr(await mcp(`/c/${B1}/v1/mcp`, "revoke_invite", { id: `invite-b2-${suffix}` }))).toBe(true);
    expect(mcpErr(await mcp(`/c/${B1}/v1/mcp`, "grant_staff", { userId: TE2, role: "content_admin", cohortId: B2 }))).toBe(true);
    expect(mcpErr(await mcp(`/c/${B1}/v1/mcp`, "grant_staff", { userId: TE1, role: "content_admin", cohortId: null }))).toBe(true);
    expect(mcpErr(await mcp(`/c/${B1}/v1/mcp`, "revoke_staff_grant", { id: `grant-b2-${suffix}` }))).toBe(true);
    expect(mcpErr(await mcp(`/c/${B1}/v1/mcp`, "create_semester", { cohortId: B2, slug: "s8" }))).toBe(true);
    expect(mcpErr(await mcp(`/c/${B1}/v1/mcp`, "list_staff_grants", { cohortId: B2 }))).toBe(true);
    const grants = await mcp(`/c/${B1}/v1/mcp`, "list_staff_grants", {});
    expect(grants.text).toContain(`grant-b1-${suffix}`);
    expect(grants.text).not.toContain(`grant-global-${suffix}`);
    expect(mcpErr(await mcp(`/c/${B1}/v1/mcp`, "decide_access_request", { id: `req-b2-${suffix}`, decision: "deny" }))).toBe(true);
    expect(mcpErr(await mcp(`/c/${B1}/v1/mcp`, "decide_access_request", { id: `req-b1-${suffix}`, decision: "approve", cohortId: B2 }))).toBe(true);
    expect((await one("SELECT status FROM access_requests WHERE id = ?", `req-b1-${suffix}`)).status).toBe("pending");
    const accessList = await mcp(`/c/${B1}/v1/mcp`, "list_access_requests", {});
    expect(accessList.text).toContain(`req-b1-${suffix}`);
    expect(accessList.text).not.toContain(`req-b2-${suffix}`);
  });
});

describe("null-cohort content is the default cohort", () => {
  it("by-id and list agree on panel and MCP", async () => {
    const namedOther = await call("GET", `/c/${B1}/v1/admin/content/${NULL_OBJ}`);
    expect(namedOther.status).toBe(404);
    const namedDefault = await call("GET", `/c/default/v1/admin/content/${NULL_OBJ}`);
    expect(namedDefault.status).toBe(200);
    expect(namedDefault.json.body).toContain("legacy");

    const listDefault = await call("GET", "/v1/admin/content?status=draft&cohort=default");
    expect(listDefault.text).toContain(NULL_OBJ);
    const listB1 = await call("GET", `/v1/admin/content?status=draft&cohort=${B1}`);
    expect(listB1.text).not.toContain(NULL_OBJ);

    const mcpDefault = await mcp("/c/default/v1/mcp", "get_content_object", { id: NULL_OBJ });
    expect(mcpErr(mcpDefault)).toBe(false);
    const mcpB1 = await mcp(`/c/${B1}/v1/mcp`, "get_content_object", { id: NULL_OBJ });
    expect(mcpErr(mcpB1)).toBe(true);
  });
});

describe("phantom semester selector", () => {
  it("refuses a semester that is not in the registry under the named batch", async () => {
    const phantom = await call("GET", `/c/${B1}/s/${B1}-nope/v1/admin/badges`);
    expect(phantom.status).toBe(403);
    expect(phantom.json.code).toBe("semester_forbidden");
    const real = await call("GET", `/c/${B1}/s/${S1}/v1/admin/badges`);
    expect(real.status).toBe(200);
    // Another batch's real semester is still phantom under this batch.
    const sibling = await call("GET", `/c/${B1}/s/${S2}/v1/admin/badges`);
    expect(sibling.status).toBe(403);
    // shared/default get no exemption: the semester must exist there.
    const shared = await call("GET", "/c/shared/s/whatever-1/v1/admin/badges");
    expect(shared.status).toBe(403);
    const defaultPhantom = await call("GET", "/c/default/s/nope-1/v1/admin/badges");
    expect(defaultPhantom.status).toBe(403);
    const defaultReal = await call("GET", "/c/default/s/default-s1/v1/admin/badges");
    expect(defaultReal.status).toBe(200);
    // Present-but-unusable segments are selectors, not absent ones.
    const invalid = await call("GET", `/c/${B1}/s/!!!/v1/admin/badges`);
    expect(invalid.status).toBe(403);
    const invalidCohort = await call("GET", "/c/!!!/v1/admin/badges");
    expect(invalidCohort.status).toBe(404);
  });
});

describe("content by-id byte actions rebind to the row prefix", () => {
  it("draft write pathless and under ?cohort=all lands in the row batch", async () => {
    const draftBody = JSON.stringify({ title: "B2 draft", questions: [] });
    const put = await call("PUT", `/v1/admin/content/obj-draft-b2-${suffix}/draft`, undefined);
    // call() JSON-encodes bodies; send the draft raw instead.
    expect(put.status).not.toBe(200);
    const raw = async (path: string) => {
      const res = await worker.fetch(new Request(`https://worker.example${path}`, {
        method: "PUT",
        headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.23", authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: draftBody,
      }), env, ctx);
      return res.status;
    };
    expect(await raw(`/v1/admin/content/obj-draft-b2-${suffix}/draft`)).toBe(200);
    expect(store.get(`tenants/${B2}/content/quiz/obj-draft-b2-${suffix}/draft.json`)).toBe(draftBody);
    expect(store.has(`tenants/${B1}/content/quiz/obj-draft-b2-${suffix}/draft.json`)).toBe(false);
    store.delete(`tenants/${B2}/content/quiz/obj-draft-b2-${suffix}/draft.json`);
    expect(await raw(`/v1/admin/content/obj-draft-b2-${suffix}/draft?cohort=all`)).toBe(200);
    expect(store.get(`tenants/${B2}/content/quiz/obj-draft-b2-${suffix}/draft.json`)).toBe(draftBody);
    expect(store.has(`tenants/${B1}/content/quiz/obj-draft-b2-${suffix}/draft.json`)).toBe(false);
  });

  it("unpublish deletes the row batch's live key, not the home namesake", async () => {
    const unpub = await call("POST", `/v1/admin/content/obj-pub-b2-${suffix}/unpublish?cohort=all`, {});
    expect(unpub.status).toBe(200);
    expect(store.has(`tenants/${B2}/content-files/qbank/pub-b2/questions.json`)).toBe(false);
    expect(store.get(`tenants/${B1}/content-files/qbank/pub-b2/questions.json`)).toBe("live-b1-namesake");
  });

  it("unpublish of a semester row deletes under the semester prefix", async () => {
    const unpub = await call("POST", `/v1/admin/content/obj-pub-b2sem-${suffix}/unpublish`, {});
    expect(unpub.status).toBe(200);
    expect(store.has(`tenants/${B2}/s/${S2}/content-files/qbank/pub-b2sem/questions.json`)).toBe(false);
  });

  it("delete removes the row batch's bytes and leaves the home namesake", async () => {
    const del = await call("DELETE", `/v1/admin/content/obj-del-b2-${suffix}?cohort=all`);
    expect(del.status).toBe(200);
    expect(store.has(`tenants/${B2}/content/quiz/obj-del-b2-${suffix}/draft.json`)).toBe(false);
    expect(store.get(`tenants/${B1}/content/quiz/obj-del-b2-${suffix}/draft.json`)).toBe("del-b1-namesake");
    expect(await one("SELECT id FROM content_objects WHERE id = ?", `obj-del-b2-${suffix}`)).toBeFalsy();
  });
});

describe("echo honesty", () => {
  it("announcements POST echoes the batch it landed in", async () => {
    const post = await call("POST", `/c/${B1}/v1/admin/announcements`, { title: "Hello", bodyMd: "Body" });
    expect(post.status).toBe(201);
    expect(post.json.cohort).toBe(B1);
    expect(post.echo).toBe(B1);
  });

  it("question flags echo the named batch; settings stay instance", async () => {
    const list = await call("GET", `/c/${B1}/v1/admin/question-flags`);
    expect(list.status).toBe(200);
    expect(list.text).toContain(`pack-${B1}`);
    expect(list.text).not.toContain(`pack-${B2}`);
    expect(list.echo).toBe(B1);

    const patchOther = await call("PATCH", `/c/${B1}/v1/admin/question-flags/status`, {
      source: "tutor", cohortId: B2, semesterId: "", packUid: `pack-${B2}`, itemId: "q1", status: "confirmed",
    });
    expect(patchOther.status).toBe(403);
    expect(patchOther.echo).toBe(B1);

    const patchOwn = await call("PATCH", `/c/${B1}/v1/admin/question-flags/status`, {
      source: "tutor", cohortId: B1, semesterId: "", packUid: `pack-${B1}`, itemId: "q1", status: "confirmed",
    });
    expect(patchOwn.status).toBe(200);
    expect(patchOwn.echo).toBe(B1);

    const recompute = await call("POST", `/c/${B1}/v1/admin/question-flags/recompute`, {});
    expect(recompute.echo).toBe(B1);

    const settings = await call("PUT", `/c/${B1}/v1/admin/question-flags/settings`, { threshold: 0.2 });
    expect(settings.status).toBe(403);
    expect(settings.json.code).toBe("instance_door_required");
    expect(settings.echo).toBe("instance");
  });
});

describe("general AI/System: super admin, instance door only", () => {
  it("admin AI refuses a named workspace and a cohort admin; pathless super admin works, echo instance", async () => {
    for (const [method, path, body] of [
      ["GET", `/c/${B1}/v1/admin/ai/status`, undefined],
      ["GET", `/c/${B1}/v1/admin/ai/caps`, undefined],
      ["GET", `/c/${B1}/v1/admin/ai/usage/daily`, undefined],
      ["PUT", `/c/${B1}/v1/admin/ai/instance-key`, { provider: "gemini", key: "x" }],
    ] as const) {
      const r = await call(method, path, body);
      expect(r.status, path).toBe(403);
      expect(r.json.code, path).toBe("instance_door_required");
      expect(r.echo, path).toBe("instance");
    }
    const cohort = await call("GET", "/v1/admin/ai/status", undefined, cohortToken);
    expect(cohort.status).toBe(403);
    expect(cohort.echo).toBe("instance");
    // The assistant is the workspace tool, not AI config: staff keep
    // it in their batch (no AI binding in this fixture, so 503), and
    // it echoes the batch it answers for.
    const cohortAssistant = await call("POST", `/c/${B1}/v1/admin/ai/assistant`, { messages: [{ role: "user", content: "hi" }] }, cohortToken);
    expect(cohortAssistant.status).toBe(503);
    expect(cohortAssistant.echo).toBe(B1);

    const pathless = await call("GET", "/v1/admin/ai/status");
    expect(pathless.status).toBe(200);
    expect(pathless.echo).toBe("instance");
  });

  it("system routes refuse a named workspace; stats confine instead; plan reads stay", async () => {
    for (const [method, path, body] of [
      ["GET", `/c/${B1}/v1/admin/health`, undefined],
      ["GET", `/c/${B1}/v1/admin/config`, undefined],
      ["GET", `/c/${B1}/v1/admin/audit`, undefined],
      ["GET", `/c/${B1}/v1/admin/analytics/overview`, undefined],
      ["GET", `/c/${B1}/v1/admin/webhooks`, undefined],
      ["GET", `/c/${B1}/v1/admin/email`, undefined],
      ["GET", `/c/${B1}/v1/admin/instance/version`, undefined],
      ["PUT", `/c/${B1}/v1/admin/billing/plans`, { plans: [] }],
      ["POST", `/c/${B1}/v1/admin/cohorts`, { id: "nope-batch", label: "Nope" }],
    ] as const) {
      const r = await call(method, path, body);
      expect(r.status, path).toBe(403);
      expect(r.json.code, path).toBe("instance_door_required");
      expect(r.echo, path).toBe("instance");
    }
    const plans = await call("GET", `/c/${B1}/v1/admin/billing/plans`);
    expect(plans.status).toBe(200);
    expect(plans.echo).toBe("instance");

    const namedStats = await call("GET", `/c/${B1}/v1/admin/stats`);
    expect(namedStats.status).toBe(200);
    expect(namedStats.echo).toBe(B1);
    const allStats = await call("GET", "/v1/admin/stats");
    expect(allStats.status).toBe(200);
    expect(allStats.echo).toBe("all");
    expect(namedStats.json.userCount).toBeLessThan(allStats.json.userCount);
    expect(namedStats.json.ticketTotalCount).toBeLessThan(allStats.json.ticketTotalCount);
  });

  it("MCP system tools refuse a named workspace; overview drops the user total there", async () => {
    for (const [name, args] of [
      ["read_config", {}],
      ["update_config", { config: {} }],
      ["get_audit_trail", {}],
      ["get_analytics_overview", {}],
      ["get_js_errors", {}],
      ["list_publish_batches", {}],
      ["undo_publish_batch", { batchId: "batch-x" }],
    ] as const) {
      const r = await mcp(`/c/${B1}/v1/mcp`, name, args);
      expect(mcpErr(r), name).toBe(true);
      expect(mcpText(r), name).toContain("instance-wide system tool");
    }
    const overview = await mcp(`/c/${B1}/v1/mcp`, "get_instance_overview", {});
    expect(mcpErr(overview)).toBe(false);
    expect(mcpText(overview)).not.toContain('"users"');
    const pathlessOverview = await mcp("/v1/mcp", "get_instance_overview", {});
    expect(mcpText(pathlessOverview)).toContain('"users"');
  });
});


/**
 * Named-semester workspace consistency: `/c/<batch>/s/<semester>/…`
 * confines content/users/tickets/badges and the MCP lists/by-id/body
 * to that slice, as exams/banks already did — while the batch
 * workspace (`/c/<batch>/…`, Eyad's chosen workspace; the super admin
 * switches batches at the top) stays whole-batch, batch-wide rows
 * included, even when the admin's own semester pointer sits in one
 * semester. Batch-wide rows belong to the batch workspace alone
 * (question flags keep their documented exception: shared content is
 * the semester's to fix too). Seeded here, after the suites above, so
 * their exact batch counts stand.
 */
describe("named semester confines consistently", () => {
  const SIB = `${B1}-s2`;
  const U1 = `u-sem1-${suffix}`;
  const U2 = `u-sem2-${suffix}`;
  const U0 = `u-sem0-${suffix}`;
  const SEM = `/c/${B1}/s/${S1}`;
  const BATCH = `/c/${B1}`;
  const DRAFT_S1 = "22222222-2222-4222-8222-0000000000a1";
  const DRAFT_SIB = "22222222-2222-4222-8222-0000000000a2";
  const DRAFT_BATCH = "22222222-2222-4222-8222-0000000000a3";

  beforeAll(async () => {
    const d = db();
    const t = Date.now();
    for (const [id, semester] of [[U1, S1], [U2, SIB], [U0, null]] as const) {
      await d.prepare("INSERT INTO users (id, username, display_name, role, cohort_id, semester_id, sync_shard, created_at, updated_at) VALUES (?,?,?,'student',?,?,1,?,?)")
        .bind(id, id, id, B1, semester, t, t).run();
      await d.prepare("INSERT INTO user_cohorts (user_id, cohort_id, semester_id, is_primary, joined_at) VALUES (?,?,?,1,?)")
        .bind(id, B1, semester, t).run();
    }
    // The super admin's own pointer sits in S1: the batch workspace
    // must still answer whole-batch (fallback is not naming).
    await d.prepare("UPDATE users SET semester_id = ? WHERE id = ?").bind(S1, ADMIN).run();
    await d.prepare("UPDATE user_cohorts SET semester_id = ? WHERE user_id = ? AND cohort_id = ?").bind(S1, ADMIN, B1).run();

    for (const [id, status, semester] of [
      [`obj-pend-sem1-${suffix}`, "pending", S1],
      [`obj-pend-sem2-${suffix}`, "pending", SIB],
      [DRAFT_S1, "draft", S1],
      [DRAFT_SIB, "draft", SIB],
      [DRAFT_BATCH, "draft", null],
    ] as const) {
      await d.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, submitted_at, target_path, cohort_id, semester_id, language) VALUES (?,?, 'quiz', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'en')")
        .bind(id, `content/quiz/${id}`, id, status, ADMIN, t, t, t, id, B1, semester).run();
    }
    store.set(`tenants/${B1}/s/${S1}/content/quiz/${DRAFT_S1}/draft.json`, JSON.stringify({ title: "s1 draft" }));
    store.set(`tenants/${B1}/s/${SIB}/content/quiz/${DRAFT_SIB}/draft.json`, JSON.stringify({ title: "sib draft" }));
    store.set(`tenants/${B1}/content/quiz/${DRAFT_BATCH}/draft.json`, JSON.stringify({ title: "batch draft" }));

    for (const [ticket, user] of [
      [`ticket-sem1-${suffix}`, U1],
      [`ticket-sem2-${suffix}`, U2],
      [`ticket-sem0-${suffix}`, U0],
    ] as const) {
      await d.prepare("INSERT INTO support_threads (id, user_id, username, cohort_id, status, version, created_at, updated_at) VALUES (?,?,?,?, 'open', 1, ?, ?)")
        .bind(`thread-${ticket}`, user, user, B1, t, t).run();
      await d.prepare("INSERT INTO support_tickets (id, user_id, username, source, category, subject, message, status, created_at, updated_at, thread_id, version) VALUES (?,?,?, 'app', 'bug', ?, ?, 'open', ?, ?, ?, 1)")
        .bind(ticket, user, user, `subject-${ticket}`, `message-${ticket}`, t, t, `thread-${ticket}`).run();
    }

    for (const [id, semester] of [
      [`invite-sem1-${suffix}`, S1], [`invite-sem2-${suffix}`, SIB], [`invite-semb-${suffix}`, null],
    ] as const) {
      await d.prepare("INSERT INTO invites (id, code_hash, code_hint, cohort_id, semester_id, max_uses, uses, created_by, created_at) VALUES (?,?,?,?,?,1,0,?,?)")
        .bind(id, `hash-${id}`, "hint", B1, semester, ADMIN, t).run();
    }
    for (const [id, user, semester] of [
      [`grant-sem1-${suffix}`, U1, S1], [`grant-sem2-${suffix}`, U2, SIB],
    ] as const) {
      await d.prepare("INSERT INTO staff_grants (id, user_id, role, cohort_id, semester_id, granted_by, granted_at) VALUES (?,?, 'content_admin', ?, ?, ?, ?)")
        .bind(id, user, B1, semester, ADMIN, t).run();
    }
    for (const [id, user, semester] of [
      [`ent-sem1-${suffix}`, U1, S1], [`ent-sem2-${suffix}`, U2, SIB], [`ent-semb-${suffix}`, U1, null],
    ] as const) {
      await d.prepare("INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, granted_by, granted_at, cohort_id, semester_id) VALUES (?, 'user', ?, 'plan', 'pro', ?, ?, ?, ?)")
        .bind(id, user, ADMIN, t, B1, semester).run();
    }
    await d.prepare("INSERT INTO semester_requests (id, user_id, cohort_id, semester_id, status, created_at) VALUES (?,?,?,?, 'pending', ?)")
      .bind(`semreq-sem1-${suffix}`, U0, B1, S1, t).run();
    for (const [semester, pack] of [[S1, `pack-sem1-${suffix}`], [SIB, `pack-sem2-${suffix}`]] as const) {
      await d.prepare("INSERT INTO question_flags (source, cohort_id, semester_id, pack_uid, item_id, status, attempts, correct, first_seen_at, last_seen_at, status_changed_at) VALUES ('tutor', ?, ?, ?, 'q1', 'open', 50, 2, ?, ?, ?)")
        .bind(B1, semester, pack, t, t, t).run();
    }
    for (const id of [`req-sem-${suffix}`, `req-sem2-${suffix}`, `req-sem-mcp-${suffix}`, `req-sem-mcp2-${suffix}`]) {
      await d.prepare("INSERT INTO access_requests (id, name, email, cohort_id, status, created_at) VALUES (?,?,?,?, 'pending', ?)")
        .bind(id, id, `${id}@example.test`, B1, t).run();
    }
  });

  it("panel content/users/tickets/badges slice to the named semester; batch workspace stays whole", async () => {
    const badges = await call("GET", `${SEM}/v1/admin/badges`);
    expect(badges.status).toBe(200);
    expect(badges.json.pendingCount).toBe(1);
    expect(badges.json.openTicketCount).toBe(1);
    expect(badges.json.semesterRequestCount).toBe(1);
    expect(badges.echo).toBe(B1);
    expect(badges.semEcho).toBe(S1);

    const content = await call("GET", `${SEM}/v1/admin/content?status=all&limit=100`);
    expect(content.text).toContain(DRAFT_S1);
    expect(content.text).not.toContain(DRAFT_SIB);
    expect(content.text).not.toContain(DRAFT_BATCH);
    const batchContent = await call("GET", `${BATCH}/v1/admin/content?status=all&limit=100`);
    expect(batchContent.text).toContain(DRAFT_S1);
    expect(batchContent.text).toContain(DRAFT_SIB);
    expect(batchContent.text).toContain(DRAFT_BATCH);
    expect(batchContent.semEcho).toBeNull();

    const pending = await call("GET", `${SEM}/v1/admin/content/pending`);
    expect(pending.text).toContain(`obj-pend-sem1-${suffix}`);
    expect(pending.text).not.toContain(`obj-pend-sem2-${suffix}`);
    expect(pending.text).not.toContain(`obj-pend-b1-${suffix}`);

    expect((await call("GET", `${SEM}/v1/admin/content?status=all&semester=${SIB}`)).status).toBe(403);
    expect((await call("GET", `${SEM}/v1/admin/content?status=all&semester=batch`)).status).toBe(403);
    expect((await call("GET", `${SEM}/v1/admin/content?status=all&semester=${S1}`)).status).toBe(200);

    expect((await call("GET", `${SEM}/v1/admin/content/${DRAFT_S1}`)).status).toBe(200);
    expect((await call("GET", `${SEM}/v1/admin/content/${DRAFT_SIB}`)).status).toBe(404);
    expect((await call("GET", `${SEM}/v1/admin/content/${DRAFT_BATCH}`)).status).toBe(404);
    expect((await call("GET", `${BATCH}/v1/admin/content/${DRAFT_SIB}`)).status).toBe(200);

    const users = await call("GET", `${SEM}/v1/admin/users?limit=100`);
    expect(users.text).toContain(U1);
    expect(users.text).not.toContain(U2);
    expect(users.text).not.toContain(U0);
    expect(users.text).not.toContain(ST1);
    const batchUsers = await call("GET", `${BATCH}/v1/admin/users?limit=100`);
    expect(batchUsers.text).toContain(U2);
    expect(batchUsers.text).toContain(U0);
    expect((await call("GET", `${SEM}/v1/admin/users/${U1}`)).status).toBe(200);
    expect((await call("GET", `${SEM}/v1/admin/users/${U2}`)).status).toBe(403);
    expect((await call("GET", `${SEM}/v1/admin/users/${U0}`)).status).toBe(403);

    const tickets = await call("GET", `${SEM}/v1/admin/tickets`);
    expect(tickets.text).toContain(`ticket-sem1-${suffix}`);
    expect(tickets.text).not.toContain(`ticket-sem2-${suffix}`);
    expect(tickets.text).not.toContain(`ticket-sem0-${suffix}`);
    expect(tickets.text).not.toContain(`ticket-b1-${suffix}`);
    expect((await call("GET", `${SEM}/v1/admin/tickets/ticket-sem2-${suffix}/thread`)).status).toBe(403);
    expect((await call("PATCH", `${SEM}/v1/admin/tickets/ticket-sem2-${suffix}`, { expectedVersion: 1, reply: "hijack" })).status).toBe(403);
    const batchTickets = await call("GET", `${BATCH}/v1/admin/tickets`);
    expect(batchTickets.text).toContain(`ticket-sem2-${suffix}`);
    expect(batchTickets.text).toContain(`ticket-sem0-${suffix}`);

    // Flags: the semester slice plus batch-wide flags, never sibling.
    const flags = await call("GET", `${SEM}/v1/admin/question-flags`);
    expect(flags.text).toContain(`pack-sem1-${suffix}`);
    expect(flags.text).toContain(`pack-${B1}`);
    expect(flags.text).not.toContain(`pack-sem2-${suffix}`);
  });

  it("panel body/by-id writes cannot escape the named semester", async () => {
    const invites = await call("GET", `${SEM}/v1/admin/invites`);
    expect(invites.text).toContain(`invite-sem1-${suffix}`);
    expect(invites.text).not.toContain(`invite-sem2-${suffix}`);
    expect(invites.text).not.toContain(`invite-semb-${suffix}`);
    expect((await call("POST", `${SEM}/v1/admin/invites`, { semesterId: SIB })).status).toBe(403);
    expect((await call("POST", `${SEM}/v1/admin/invites`, { semesterId: null })).status).toBe(403);
    const mint = await call("POST", `${SEM}/v1/admin/invites`, {});
    expect(mint.status).toBe(201);
    expect(mint.json.semesterId).toBe(S1);
    expect((await call("POST", `${SEM}/v1/admin/invites/revoke`, { id: `invite-sem2-${suffix}` })).status).toBe(404);

    const grants = await call("GET", `${SEM}/v1/admin/staff-grants`);
    expect(grants.text).toContain(`grant-sem1-${suffix}`);
    expect(grants.text).not.toContain(`grant-sem2-${suffix}`);
    expect(grants.text).not.toContain(`grant-b1-${suffix}`);
    expect((await call("POST", `${SEM}/v1/admin/staff-grants`, { userId: U0, role: "content_admin", cohortId: B1 })).status).toBe(403);
    expect((await call("POST", `${SEM}/v1/admin/staff-grants`, { userId: U0, role: "content_admin", cohortId: B1, semesterId: SIB })).status).toBe(403);
    expect((await call("DELETE", `${SEM}/v1/admin/staff-grants/grant-sem2-${suffix}`)).status).toBe(404);

    const semReqs = await call("GET", `${SEM}/v1/admin/semester-requests`);
    expect(semReqs.text).toContain(`semreq-sem1-${suffix}`);
    expect(semReqs.text).not.toContain(`semreq-b1-${suffix}`);
    expect((await call("POST", `${SEM}/v1/admin/access/semester-requests/decide`, { id: `semreq-b1-${suffix}`, decision: "approve" })).status).toBe(403);

    const approveSibling = await call("POST", `${SEM}/v1/admin/access/requests/decide`, { id: `req-sem2-${suffix}`, decision: "approve", semesterId: SIB });
    expect(approveSibling.status).toBe(403);
    const approve = await call("POST", `${SEM}/v1/admin/access/requests/decide`, { id: `req-sem-${suffix}`, decision: "approve" });
    expect(approve.status).toBe(200);
    expect(approve.json.semesterId).toBe(S1);

    const ents = await call("GET", `${SEM}/v1/admin/entitlements?subjectType=user&subjectId=${U1}`);
    expect(ents.text).toContain(`ent-sem1-${suffix}`);
    expect(ents.text).not.toContain(`ent-semb-${suffix}`);
    expect((await call("POST", `${SEM}/v1/admin/entitlements`, { subjectType: "user", subjectId: U1, kind: "plan", planId: "pro", cohortId: B1 })).status).toBe(403);
    expect((await call("DELETE", `${SEM}/v1/admin/entitlements/ent-semb-${suffix}`)).status).toBe(404);
    const billing = await call("GET", `${SEM}/v1/admin/billing/access?userId=${U1}&allScopes=1`);
    expect(billing.status).toBe(200);
    expect(billing.json.semesterId).toBe(S1);
    expect(billing.text).not.toContain(`ent-semb-${suffix}`);
    expect((await call("GET", `${SEM}/v1/admin/billing/access?userId=${U2}`)).status).toBe(403);
    expect((await call("GET", `${SEM}/v1/admin/billing/access?userId=${U1}&semesterId=${SIB}`)).status).toBe(403);

    expect((await call("POST", `${SEM}/v1/admin/cohorts/${B1}/semesters`, { slug: "s10", label: "S10" })).status).toBe(403);

    // Announcements land where the workspace names, not where the
    // author's own pointer sits.
    const semPost = await call("POST", `${SEM}/v1/admin/announcements`, { title: "Sem", bodyMd: "Body" });
    expect(semPost.status).toBe(201);
    expect(semPost.json.semester).toBe(S1);
    expect(semPost.semEcho).toBe(S1);
    const batchPost = await call("POST", `${BATCH}/v1/admin/announcements`, { title: "Batch", bodyMd: "Body" });
    expect(batchPost.status).toBe(201);
    expect(batchPost.json.semester).toBeNull();
  });

  it("MCP lists/by-id/body slice to the named semester", async () => {
    const list = await mcp(`${SEM}/v1/mcp`, "list_content_objects", { status: "all", limit: 100 });
    expect(mcpErr(list)).toBe(false);
    expect(list.text).toContain(DRAFT_S1);
    expect(list.text).not.toContain(DRAFT_SIB);
    expect(list.text).not.toContain(DRAFT_BATCH);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "list_content_objects", { semesterId: SIB }))).toBe(true);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "list_content_objects", { semesterId: "batch" }))).toBe(true);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "get_content_object", { id: DRAFT_S1 }))).toBe(false);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "get_content_object", { id: DRAFT_SIB }))).toBe(true);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "get_content_object", { id: DRAFT_BATCH }))).toBe(true);
    const batchList = await mcp(`${BATCH}/v1/mcp`, "list_content_objects", { status: "all", limit: 100 });
    expect(batchList.text).toContain(DRAFT_SIB);
    expect(batchList.text).toContain(DRAFT_BATCH);

    const users = await mcp(`${SEM}/v1/mcp`, "list_users", { limit: 100 });
    expect(users.text).toContain(U1);
    expect(users.text).not.toContain(U2);
    expect(users.text).not.toContain(U0);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "get_user", { id: U2 }))).toBe(true);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "get_user", { id: U1 }))).toBe(false);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "update_user", { id: U2, displayName: "Hijack" }))).toBe(true);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "revoke_user_sessions", { id: U2 }))).toBe(true);

    const tickets = await mcp(`${SEM}/v1/mcp`, "list_tickets", {});
    expect(tickets.text).toContain(`ticket-sem1-${suffix}`);
    expect(tickets.text).not.toContain(`ticket-sem2-${suffix}`);
    expect(tickets.text).not.toContain(`ticket-sem0-${suffix}`);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "get_ticket", { id: `ticket-sem2-${suffix}` }))).toBe(true);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "update_ticket", { id: `ticket-sem2-${suffix}`, reply: "hijack" }))).toBe(true);

    const invites = await mcp(`${SEM}/v1/mcp`, "list_invites", {});
    expect(invites.text).toContain(`invite-sem1-${suffix}`);
    expect(invites.text).not.toContain(`invite-sem2-${suffix}`);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "create_invite", { semesterId: SIB }))).toBe(true);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "revoke_invite", { id: `invite-sem2-${suffix}` }))).toBe(true);

    const grants = await mcp(`${SEM}/v1/mcp`, "list_staff_grants", {});
    expect(grants.text).toContain(`grant-sem1-${suffix}`);
    expect(grants.text).not.toContain(`grant-sem2-${suffix}`);
    expect(grants.text).not.toContain(`grant-b1-${suffix}`);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "grant_staff", { userId: U0, role: "content_admin", cohortId: B1 }))).toBe(true);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "grant_staff", { userId: U0, role: "content_admin", cohortId: B1, semesterId: SIB }))).toBe(true);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "revoke_staff_grant", { id: `grant-sem2-${suffix}` }))).toBe(true);
    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "create_semester", { cohortId: B1, slug: "s11" }))).toBe(true);

    expect(mcpErr(await mcp(`${SEM}/v1/mcp`, "decide_access_request", { id: `req-sem-mcp2-${suffix}`, decision: "approve", semesterId: SIB }))).toBe(true);
    const approve = await mcp(`${SEM}/v1/mcp`, "decide_access_request", { id: `req-sem-mcp-${suffix}`, decision: "approve" });
    expect(mcpErr(approve)).toBe(false);
    expect(approve.text).toContain(S1);
  });
});
