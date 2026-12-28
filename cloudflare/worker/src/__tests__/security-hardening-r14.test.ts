/**
 * Round-14 hardening boundaries, driven through the real Worker.
 *
 * Each case is a door that answered the wrong principal before this round:
 * a content_admin publishing straight into the student keyspace, the
 * attempts/percentile pair ignoring the paid verdict the qbank-stats door
 * already asks, an admin announcement route shadowed by the admin
 * namespace, and a malformed percent-escape answering 500.
 */
import { describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { clearR2JsonMemo, resetCacheFlags } from "../caching";
import { invalidateWorkerPlan } from "../worker-plan";
import { clearPublishedCache } from "../search-index";
import { clearScoreBucketsMemo, parseAttemptItem } from "../attempts";
import { parseReviewItem } from "../reviews";
import worker from "../index";
import { adoptCohortSchema, backfillCohortScope } from "./helpers/schema";

const enc = new TextEncoder();
function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let str = "";
  for (let i = 0; i < arr.length; i += 0x8000) str += String.fromCharCode.apply(null, [...arr.subarray(i, i + 0x8000)]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
const sha256b64 = async (v: string) => b64url(await crypto.subtle.digest("SHA-256", enc.encode(v)));
const hmacb64 = async (v: string, secret: string) =>
  b64url(await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), enc.encode(v)));

const JWT_SECRET = "test-secret-for-security-hardening-r14";
const ALLOWED = "https://app.example";
const GEMINI_KEY = b64url(new Uint8Array(32).fill(7));
const PAID_PACK = "qbank/paid-pack";
const PAID_UID = "pk-paid-r14";
const FREE_UID = "pk-free-r14";
const SEMESTER = "sem-r14";

const CONFIG = JSON.stringify({
  site: { name: "Osler" },
  worker: {
    access: { mode: "open" },
    cohorts: { default: "default", hosts: {} },
    billing: {
      plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD / month", packIds: [PAID_PACK] }],
      paidPacks: [PAID_PACK],
    },
  },
});
const MANIFEST = JSON.stringify({
  category: "qbank",
  items: [
    { title: "Paid pack", uid: PAID_UID, type: "quiz", path: "paid-pack", questionCount: 1, files: ["pack.json"] },
    { title: "Free pack", uid: FREE_UID, type: "quiz", path: "free-pack", questionCount: 1, files: ["pack.json"] },
  ],
});

function makeContent() {
  const store = new Map<string, string>([
    ["_osler.config.json", CONFIG],
    ["tenants/default/content-manifests/qbank/manifest.json", MANIFEST],
    ["tenants/default/content-files/qbank/paid-pack/pack.json", '{"questions":[]}'],
  ]);
  return {
    store,
    bucket: {
      get: async (key: string) =>
        store.has(key)
          ? { text: async () => store.get(key)!, body: new Response(store.get(key)!).body, httpMetadata: {}, arrayBuffer: async () => enc.encode(store.get(key)!) }
          : null,
      head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e1" } : null),
      put: async (key: string, value: any) => void store.set(key, typeof value === "string" ? value : String(value)),
      delete: async (key: string) => void store.delete(key),
      list: async (opts: { prefix?: string } = {}) => ({
        objects: [...store.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).map((key) => ({ key })),
        truncated: false,
        delimitedPrefixes: [],
      }),
    },
  };
}

async function seed(db: D1Database) {
  for (const table of [
    "users", "user_scopes", "sessions", "entitlements", "content_edit_events",
    "attempt_items", "attempt_session_markers", "pack_scores", "score_buckets",
    "question_item_stats", "announcements", "admin_audit",
  ]) {
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
  await db.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await db.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE entitlements (id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, kind TEXT NOT NULL, item_key TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual', note TEXT, granted_by TEXT, granted_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER, revoked_by TEXT)`).run();
  await db.prepare(`CREATE TABLE content_edit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, pack_uid TEXT, pack_title TEXT, category TEXT, content_version TEXT, changes_json TEXT, changed_total INTEGER, created_at INTEGER, cohort_id TEXT NOT NULL DEFAULT 'default')`).run();
  await db.prepare(`CREATE TABLE attempt_items (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT, source TEXT, session_id TEXT, exam_id TEXT, pack_uid TEXT, item_id TEXT, item_index INTEGER, correct INTEGER, skipped INTEGER, chosen TEXT, ms INTEGER, flagged INTEGER, revealed INTEGER, created_at INTEGER, UNIQUE (user_id, source, session_id, item_id))`).run();
  await db.prepare(`CREATE TABLE attempt_session_markers (user_id TEXT, cohort_id TEXT, semester_id TEXT, source TEXT, session_id TEXT, pack_uid TEXT, created_at INTEGER, PRIMARY KEY (user_id, cohort_id, semester_id, source, session_id, pack_uid))`).run();
  await db.prepare(`CREATE TABLE pack_scores (user_id TEXT, cohort_id TEXT, semester_id TEXT, pack_uid TEXT, attempts INTEGER, best_percent REAL, last_percent REAL, last_at INTEGER, PRIMARY KEY (user_id, cohort_id, semester_id, pack_uid))`).run();
  await db.prepare(`CREATE TABLE score_buckets (cohort_id TEXT, semester_id TEXT, source TEXT, item_key TEXT, bucket INTEGER, n INTEGER, PRIMARY KEY (cohort_id, semester_id, source, item_key, bucket))`).run();
  await db.prepare(`CREATE TABLE question_item_stats (cohort_id TEXT, semester_id TEXT, pack_uid TEXT, item_id TEXT, attempts INTEGER, correct INTEGER, wrong INTEGER, skipped INTEGER, ms_sum INTEGER, ms_count INTEGER, flag_count INTEGER, revealed_count INTEGER, options_json TEXT, time_json TEXT, updated_at INTEGER, PRIMARY KEY (cohort_id, semester_id, pack_uid, item_id))`).run();
  await db.prepare(`CREATE TABLE announcements (id TEXT PRIMARY KEY, cohort_id TEXT, semester_id TEXT, title TEXT, body_md TEXT, level TEXT, status TEXT, pinned INTEGER, publish_at INTEGER, expires_at INTEGER, created_by TEXT, created_at INTEGER, updated_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
  const t = Date.now();
  const user = (id: string, role: string) =>
    db.prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(id, id, id, role, "default", 1, t, t).run();
  await user("u-free", "student");
  await user("u-rich", "student");
  await user("u-ca", "student");
  await user("u-admin", "admin");
  await db.prepare("INSERT INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES ('u-ca', 'content_admin', ?, 'seed')").bind(t).run();
  await adoptCohortSchema(db);
  await backfillCohortScope(db);
  // One semester every seeded account is studying in, so the attempts and
  // percentile routes resolve a scope instead of refusing for want of one.
  await db.prepare("INSERT OR IGNORE INTO semesters (id, cohort_id, slug, label, created_at, updated_at) VALUES (?, 'default', ?, 'Semester', ?, ?)")
    .bind(SEMESTER, SEMESTER, t, t).run();
  await db.prepare("UPDATE users SET semester_id = ?").bind(SEMESTER).run();
  for (const id of ["u-free", "u-rich", "u-ca", "u-admin"]) {
    await db.prepare("INSERT OR IGNORE INTO user_semesters (user_id, semester_id, joined_at) VALUES (?, ?, ?)").bind(id, SEMESTER, t).run();
  }
  // The admin holds the instance grant the announcement placement asks for;
  // the content_admin holds only their own batch.
  const grantCols = await db.prepare("PRAGMA table_info(staff_grants)").all<{ name: string }>();
  const cols = new Set((grantCols.results ?? []).map((r) => r.name));
  const grant = async (userId: string, cohortId: string | null, role: string) => {
    const names = ["user_id", "cohort_id", "role", "granted_at"].filter((c) => cols.has(c));
    const values: Record<string, unknown> = { user_id: userId, cohort_id: cohortId, role, granted_at: t };
    await db.prepare(`INSERT INTO staff_grants (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
      .bind(...names.map((n) => values[n])).run();
  };
  await grant("u-admin", null, "instance_admin");
  await grant("u-ca", "default", "content_admin");
}

async function sessionToken(db: D1Database, userId: string, role = "user") {
  const sid = `s-${userId}`;
  const t = Date.now();
  const payload = b64url(enc.encode(JSON.stringify({ sub: userId, sid, role, exp: Math.floor((t + 7 * 86400_000) / 1000) })));
  const token = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
  await db.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at, active_cohort_id) VALUES (?,?,?,?,?,NULL,?,'default')")
    .bind(sid, userId, await sha256b64(token), t + 7 * 86400_000, t, t).run();
  return token;
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
function call(env: any, path: string, init: RequestInit = {}) {
  return worker.fetch(
    new Request(`https://worker.example${path}`, {
      ...init,
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.14", ...(init.headers as any) },
    }),
    env,
    ctx,
  );
}
const authed = (token: string, body?: unknown): RequestInit => ({
  method: body === undefined ? "GET" : "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function instance() {
  const db = testEnv.DB as unknown as D1Database;
  resetCacheFlags();
  invalidateWorkerPlan();
  clearPublishedCache();
  clearR2JsonMemo();
  clearScoreBucketsMemo();
  const content = makeContent();
  const env = { DB: db, CONTENT: content.bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED, GEMINI_ENCRYPTION_KEY: GEMINI_KEY } as any;
  await seed(db);
  return { db, content, env };
}

describe("content_admin uploads stage, they do not publish", () => {
  it("refuses a content_admin writing the student keyspace or the manifests, and lets staging and admin through", async () => {
    const { db, content, env } = await instance();
    const ca = await sessionToken(db, "u-ca");

    for (const key of [
      "content-files/qbank/paid-pack/pack.json",
      "content-files/notifications/announcements.json",
      "content-manifests/qbank/manifest.json",
    ]) {
      const res = await call(env, "/v1/admin/content/upload-file", authed(ca, { key, body: "PWNED" }));
      expect({ key, status: res.status }).toEqual({ key, status: 403 });
    }
    expect([...content.store.values()]).not.toContain("PWNED");

    const staged = await call(env, "/v1/admin/content/upload-file", authed(ca, { key: "content-staging/qbank/draft.json", body: "{}" }));
    expect(staged.status).toBe(200);

    const admin = await sessionToken(db, "u-admin", "admin");
    const direct = await call(env, "/v1/admin/content/upload-file?cohort=default", authed(admin, { key: "content-files/qbank/paid-pack/pack.json", body: "{}" }));
    expect(direct.status).toBe(200);
  });

  it("refuses a content_admin opening a multipart upload into the student keyspace", async () => {
    const { db, env } = await instance();
    const ca = await sessionToken(db, "u-ca");
    const res = await call(env, "/v1/admin/content/upload-multipart", authed(ca, { key: "content-files/qbank/paid-pack/video.mp4", size: 1024 }));
    expect(res.status).toBe(403);
  });
});

describe("the attempts and percentile doors ask the paid verdict", () => {
  async function seedScores(db: D1Database) {
    const t = Date.now();
    for (const userId of ["u-free", "u-rich"]) {
      await db.prepare("INSERT INTO pack_scores (user_id, cohort_id, semester_id, pack_uid, attempts, best_percent, last_percent, last_at) VALUES (?, 'default', ?, ?, 1, 90, 90, ?)")
        .bind(userId, SEMESTER, PAID_UID, t).run();
    }
    await db.prepare("INSERT INTO score_buckets (cohort_id, semester_id, source, item_key, bucket, n) VALUES ('default', ?, 'pack', ?, 9, 40)")
      .bind(SEMESTER, PAID_UID).run();
    await db.prepare("INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, source, granted_at) VALUES ('e-r14', 'user', 'u-rich', 'pack', ?, 'manual', ?)")
      .bind(PAID_PACK, t).run();
  }

  it("refuses the percentile for a paid pack to an unentitled student, serves the entitled one", async () => {
    const { db, env } = await instance();
    await seedScores(db);
    const free = await sessionToken(db, "u-free");
    // Same 404 as an unpublished uid: no existence oracle on a uid door.
    const unknown = await call(env, `/v1/stats/percentile?pack=pk-withdrawn-r14`, authed(free));
    const unknownBody = await unknown.text();
    expect(unknown.status).toBe(404);
    const asFree = await call(env, `/v1/stats/percentile?pack=${PAID_UID}`, authed(free));
    expect(asFree.status).toBe(404);
    expect(await asFree.text()).toBe(unknownBody);

    const rich = await sessionToken(db, "u-rich");
    const asRich = await call(env, `/v1/stats/percentile?pack=${PAID_UID}`, authed(rich));
    expect(asRich.status).toBe(200);
    expect(await asRich.json()).toMatchObject({ peers: 40 });
  });

  it("refuses an attempt report for a paid pack from an unentitled student, writing nothing", async () => {
    const { db, env } = await instance();
    await seedScores(db);
    const report = (token: string, packUid: string, sessionId: string) =>
      call(env, "/v1/attempts", authed(token, {
        source: "session",
        sessionId,
        packUid,
        percent: 100,
        items: [{ source: "session", sessionId, packUid, itemId: "q1", correct: true, skipped: false, flagged: false, revealed: false }],
      }));

    const free = await sessionToken(db, "u-free");
    const asFree = await report(free, PAID_UID, "sess-free-r14");
    expect(asFree.status).toBe(404);
    const asFreeBody = await asFree.text();
    const rows = await db.prepare("SELECT COUNT(*) AS n FROM attempt_items WHERE pack_uid = ?").bind(PAID_UID).first<{ n: number }>();
    expect(Number(rows?.n)).toBe(0);

    const withdrawn = await report(free, "pk-withdrawn-r14", "sess-withdrawn-r14");
    expect(withdrawn.status).toBe(404);
    expect(await withdrawn.text()).toBe(asFreeBody);

    const rich = await sessionToken(db, "u-rich");
    const asRich = await report(rich, PAID_UID, "sess-rich-r14");
    expect(asRich.status).toBe(200);

    const freePack = await report(free, FREE_UID, "sess-free-pack-r14");
    expect(freePack.status).toBe(200);
  });
});

describe("the admin announcement route is reachable", () => {
  it("lets an admin post into their batch instead of answering the namespace 404", async () => {
    const { db, env } = await instance();
    const admin = await sessionToken(db, "u-admin", "admin");
    const res = await call(env, "/v1/admin/announcements?cohort=default", authed(admin, { title: "Exam moved", bodyMd: "Room 4" }));
    expect(res.status).toBe(201);
    const row = await db.prepare("SELECT cohort_id, title, status FROM announcements").first<any>();
    expect(row).toMatchObject({ cohort_id: "default", title: "Exam moved", status: "published" });
  });

  it("still refuses a student", async () => {
    const { db, env } = await instance();
    const free = await sessionToken(db, "u-free");
    const res = await call(env, "/v1/admin/announcements", authed(free, { title: "Nope", bodyMd: "Nope" }));
    expect(res.status).toBe(403);
  });
});

describe("malformed escapes and absurd numbers are client errors, not 500s", () => {
  it("answers 400 for a support thread id that is not valid percent-encoding", async () => {
    const { env } = await instance();
    const res = await call(env, "/v1/support/threads/%E0%A4%A");
    expect(res.status).toBe(400);
  });

  it("caps attempt timing/index instead of storing an unbounded integer", () => {
    const parsed = parseAttemptItem({
      source: "session", sessionId: "s", packUid: "p", itemId: "q1",
      itemIndex: 1e15, ms: 1e15, correct: true, skipped: false, flagged: false, revealed: false,
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.item.ms === null || (parsed.item.ms as number) <= 7 * 24 * 3600_000).toBe(true);
      expect(parsed.item.itemIndex === null || (parsed.item.itemIndex as number) <= 100_000).toBe(true);
    }
  });

  it("refuses a review dated far in the future or with negative scheduling counters", () => {
    const state = { state: "review", dueAt: Date.now() + 86400_000, stability: 1, difficulty: 5, elapsedDays: 1, scheduledDays: 1, learningStep: 0, reps: 1, lapses: 0 };
    const future = parseReviewItem({ cardId: "c1", rating: 3, reviewedAt: Date.now() + 365 * 86400_000, state });
    expect(future.ok).toBe(false);
    const negative = parseReviewItem({ cardId: "c1", rating: 3, reviewedAt: Date.now(), state: { ...state, reps: -5 } });
    expect(negative.ok).toBe(false);
  });
});
