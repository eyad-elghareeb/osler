/**
 * Round 55: two caps decided by a read the insert did not repeat, and a
 * support follow-up that never reopened its thread.
 *
 * 1. POST /v1/push/subscriptions counted the student's other endpoints,
 *    then upserted unguarded: concurrent subscribes from distinct devices
 *    each saw room under the ten-device cap and all landed.
 * 2. createSemesterRequest counted pending requests, then inserted with
 *    only the same-semester twin guarded: concurrent asks for distinct
 *    semesters walked past the pending cap the same way.
 * 3. A support follow-up appended its message but left the thread row
 *    resolved with its old updated_at, so the reopened conversation read
 *    "Resolved" and stayed buried in the student's list. Worse, a fresh
 *    ticket whose client-chosen id equalled a stranger's thread id joined
 *    that thread outright — the follow-up gate only checked the thread
 *    named in context, never the id the ticket itself carried.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { EMPTY_BILLING } from "../entitlements";
import { createSemesterRequest, resetSemesterRequestsSchemaCache } from "../semester-requests";
import { handleSupportTicketCreate } from "../support";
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

const JWT_SECRET = "rounds55-test-secret";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID().slice(0, 8);
const B1 = `b1-${suffix}`;
const PUSHER = `u-push-${suffix}`;
const FULL = `u-full-${suffix}`;
const ASKER = `u-ask-${suffix}`;
const OWNER = `u-owner-${suffix}`;
const STRANGER = `u-stranger-${suffix}`;
const CONFIG = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" }, cohorts: { default: B1, hosts: {} } } });
const store = new Map<string, string>([["_osler.config.json", CONFIG]]);
const bucket = {
  get: async (key: string) => (store.has(key) ? { text: async () => store.get(key)!, body: new Response(store.get(key)!).body, httpMetadata: {}, customMetadata: {}, arrayBuffer: async () => enc.encode(store.get(key)!) } : null),
  head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e" } : null),
  put: async (key: string, v: any) => void store.set(key, typeof v === "string" ? v : await new Response(v).text()),
  delete: async (key: string) => void store.delete(key),
  list: async (o: { prefix?: string } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k, size: store.get(k)!.length, etag: "e" })), truncated: false, delimitedPrefixes: [] }),
};
const env = { ...testEnv, CONTENT: bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED, VAPID_PUBLIC_KEY: "pub", VAPID_PRIVATE_KEY: "priv" } as any;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
const tokens = new Map<string, string>();
const log = { warn: () => {}, error: () => {}, info: () => {} } as any;

// 65-byte p256dh and 16-byte auth, base64url, as the route demands.
const P256DH = b64url(new Uint8Array(65).fill(4));
const AUTH = b64url(new Uint8Array(16).fill(7));
const endpoint = (n: string) => `https://fcm.googleapis.com/fcm/send/${n}-${suffix}`;

async function subscribe(userId: string, ep: string) {
  const res = await worker.fetch(new Request("https://worker.example/v1/push/subscriptions", {
    method: "POST",
    headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.55", authorization: `Bearer ${tokens.get(userId)}`, "content-type": "application/json" },
    body: JSON.stringify({ endpoint: ep, keys: { p256dh: P256DH, auth: AUTH } }),
  }), env, ctx);
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

const sessionFor = (id: string) => ({ user: { id, username: id, display_name: id, role: "student" } }) as any;
async function fileTicket(userId: string, body: unknown) {
  const res = await handleSupportTicketCreate(new Request("https://worker.example/v1/support/tickets", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }), env, sessionFor(userId), ALLOWED, log);
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

beforeAll(async () => {
  const db = testEnv.DB;
  for (const t of ["users", "sessions", "user_scopes", "api_tokens", "admin_audit", "push_subscriptions", "push_preferences", "support_tickets", "support_threads", "support_messages", "semester_requests", "user_semesters", "semesters"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  resetSemesterRequestsSchemaCache();
  await db.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await db.prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE push_subscriptions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, user_agent TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`).run();
  await db.prepare(`CREATE TABLE push_preferences (user_id TEXT PRIMARY KEY, content_enabled INTEGER NOT NULL DEFAULT 1, review_enabled INTEGER NOT NULL DEFAULT 0, reminder_time TEXT, timezone TEXT, due_count INTEGER NOT NULL DEFAULT 0, due_reported_at INTEGER, language TEXT, updated_at INTEGER NOT NULL)`).run();
  await db.prepare(`CREATE TABLE support_tickets (id TEXT PRIMARY KEY, thread_id TEXT, user_id TEXT, username TEXT, source TEXT, category TEXT, subject TEXT, message TEXT, context TEXT, status TEXT, version INTEGER, access_token_hash TEXT, created_at INTEGER, updated_at INTEGER, ticket_no INTEGER, reply TEXT, resolved_at INTEGER, deleted_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE support_threads (id TEXT PRIMARY KEY, user_id TEXT, username TEXT, access_token_hash TEXT, source TEXT, category TEXT, subject TEXT, context TEXT, status TEXT, version INTEGER, created_at INTEGER, updated_at INTEGER, resolved_at INTEGER, deleted_at INTEGER, ticket_no INTEGER, cohort_id TEXT)`).run();
  await db.prepare(`CREATE TABLE support_messages (id TEXT PRIMARY KEY, thread_id TEXT, author_type TEXT, author_id TEXT, message TEXT, created_at INTEGER, deleted_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE semesters (id TEXT PRIMARY KEY, cohort_id TEXT, slug TEXT, label TEXT, status TEXT, listed INTEGER)`).run();
  await db.prepare(`CREATE TABLE user_semesters (user_id TEXT, semester_id TEXT)`).run();
  const t = Date.now();
  for (const id of [PUSHER, FULL, ASKER, OWNER, STRANGER]) {
    await db.prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(id, id, id, "student", B1, 1, t, t).run();
    const sid = `s-${id}`;
    const payload = b64url(enc.encode(JSON.stringify({ sub: id, sid, role: "student", exp: Math.floor((t + 7 * 86400_000) / 1000) })));
    const token = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
    tokens.set(id, token);
    await db.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
      .bind(sid, id, await sha256b64(token), t + 7 * 86400_000, t, t).run();
  }
  await adoptCohortSchema(db);
  await backfillCohortScope(db);
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { defaultCohort: B1, hosts: {}, ids: [B1] } as any, new Set([ALLOWED]), null, EMPTY_BILLING);
});

describe("round 55", () => {
  it("concurrent push subscribes cannot walk past the ten-device cap", async () => {
    const db = testEnv.DB;
    const t = Date.now();
    for (let i = 0; i < 9; i++) {
      await db.prepare("INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(`seed-${i}-${suffix}`, PUSHER, endpoint(`seed${i}`), P256DH, AUTH, t, t).run();
    }
    const results = await Promise.all([0, 1, 2, 3].map((i) => subscribe(PUSHER, endpoint(`race${i}`))));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 400)).toHaveLength(3);
    const n = await db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?").bind(PUSHER).first<any>();
    expect(Number(n.n)).toBe(10);
  });

  it("re-subscribing an existing endpoint at the cap still works", async () => {
    const db = testEnv.DB;
    const t = Date.now();
    for (let i = 0; i < 10; i++) {
      await db.prepare("INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(`full-${i}-${suffix}`, FULL, endpoint(`full${i}`), P256DH, AUTH, t, t).run();
    }
    const again = await subscribe(FULL, endpoint("full0"));
    expect(again.status).toBe(200);
    const eleventh = await subscribe(FULL, endpoint("full-new"));
    expect(eleventh.status).toBe(400);
    const n = await db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?").bind(FULL).first<any>();
    expect(Number(n.n)).toBe(10);
  });

  it("concurrent semester asks cannot walk past the pending cap", async () => {
    const db = testEnv.DB;
    const t = Date.now();
    // Membership in B1 (backfill made one from users.cohort_id) plus
    // thirteen listed semesters; nine asks already pending.
    for (let i = 0; i < 13; i++) {
      await db.prepare("INSERT INTO semesters (id, cohort_id, slug, label, status, listed) VALUES (?,?,?,?, 'active', 1)")
        .bind(`${B1}-s${i}`, B1, `s${i}`, `Semester ${i}`).run();
    }
    const ask = (i: number) => createSemesterRequest(db, {
      userId: ASKER, cohortId: B1, semesterId: `${B1}-s${i}`, homeSemesterId: null, nowMs: t, newId: () => crypto.randomUUID(),
    });
    for (let i = 0; i < 9; i++) expect((await ask(i)).kind).toBe("created");
    const raced = await Promise.all([9, 10, 11, 12].map(ask));
    expect(raced.filter((r) => r.kind === "created")).toHaveLength(1);
    expect(raced.filter((r) => r.kind === "too_many_pending")).toHaveLength(3);
    const n = await db.prepare("SELECT COUNT(*) AS n FROM semester_requests WHERE user_id = ? AND status = 'pending'").bind(ASKER).first<any>();
    expect(Number(n.n)).toBe(10);
    // A repeat ask for a semester already pending still answers with
    // the existing request, cap or no cap.
    expect((await ask(0)).kind).toBe("already_pending");
  });

  it("a follow-up reopens its resolved thread and bumps it", async () => {
    const db = testEnv.DB;
    const rootId = `root-${suffix}`;
    const filed = await fileTicket(OWNER, { id: rootId, category: "bug", source: "settings", subject: "Broken", message: "It broke" });
    expect(filed.status).toBe(200);
    const resolvedAt = Date.now() - 60_000;
    await db.prepare("UPDATE support_threads SET status = 'resolved', resolved_at = ?, updated_at = ?, version = 3 WHERE id = ?")
      .bind(resolvedAt, resolvedAt, rootId).run();
    const follow = await fileTicket(OWNER, {
      id: `follow-${suffix}`, category: "bug", source: "settings", subject: "Re: Broken", message: "Still broken",
      context: { threadId: rootId },
    });
    expect(follow.status).toBe(200);
    const thread = await db.prepare("SELECT status, resolved_at, updated_at, version FROM support_threads WHERE id = ?").bind(rootId).first<any>();
    expect(thread.status).toBe("open");
    expect(thread.resolved_at).toBeNull();
    expect(Number(thread.updated_at)).toBeGreaterThan(resolvedAt);
    expect(Number(thread.version)).toBe(4);
  });

  it("a ticket id colliding with a stranger's thread does not join it", async () => {
    const db = testEnv.DB;
    const victimThread = `victim-${suffix}`;
    const t = Date.now() - 60_000;
    await db.prepare("INSERT INTO support_threads (id, user_id, username, source, category, subject, status, version, created_at, updated_at) VALUES (?,?,?,?,?,?,'open',1,?,?)")
      .bind(victimThread, OWNER, OWNER, "settings", "bug", "Mine", t, t).run();
    await db.prepare("INSERT INTO support_messages (id, thread_id, author_type, author_id, message, created_at) VALUES (?,?, 'user', ?, 'owner words', ?)")
      .bind(`${victimThread}:user`, victimThread, OWNER, t).run();
    // No context.threadId at all: the ticket's own id names the thread.
    const filed = await fileTicket(STRANGER, { id: victimThread, category: "bug", source: "settings", subject: "Injected", message: "stranger words" });
    expect(filed.status).toBe(200);
    const messages = await db.prepare("SELECT message FROM support_messages WHERE thread_id = ?").bind(victimThread).all<any>();
    expect((messages.results ?? []).map((m: any) => m.message)).toEqual(["owner words"]);
    const thread = await db.prepare("SELECT user_id, subject, updated_at FROM support_threads WHERE id = ?").bind(victimThread).first<any>();
    expect(thread.user_id).toBe(OWNER);
    expect(thread.subject).toBe("Mine");
    expect(Number(thread.updated_at)).toBe(t);
    // The stranger's report still filed, in a thread of its own.
    const ticket = await db.prepare("SELECT thread_id FROM support_tickets WHERE id = ?").bind(victimThread).first<any>();
    expect(ticket.thread_id).not.toBe(victimThread);
    const own = await db.prepare("SELECT user_id FROM support_threads WHERE id = ?").bind(ticket.thread_id).first<any>();
    expect(own?.user_id).toBe(STRANGER);
  });
});
