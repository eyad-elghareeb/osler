/**
 * Round 54: three check-then-act gaps of the same family as rounds 51-53.
 *
 * 1. PATCH /v1/admin/users/:id without a role fell back to the STORED role
 *    column. A content_admin is stored as `student` plus a user_scopes row,
 *    so a name/cohort-only edit silently demoted them (scope row deleted,
 *    global staff grant revoked) — and a batch_admin, who may not touch role
 *    tiers at all, could do it with a name-only PATCH.
 * 2. POST /v1/exports read the pending queue, deduped/capped in memory, then
 *    inserted unguarded. Concurrent identical requests (double-tap, client
 *    retry) each queued their own build; concurrent distinct ones walked
 *    past the queue cap.
 * 3. Two review-outbox flushes carrying the same client_review_id both read
 *    "not stored yet", and the loser's whole batch died on the unique index
 *    — every other review in it rolled back and the device retried.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { EMPTY_BILLING } from "../entitlements";
import { applyReviewBatch, type ReviewRequestItem } from "../reviews";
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

const JWT_SECRET = "rounds54-secret";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID().slice(0, 8);
const B1 = `b1-${suffix}`;
const ADMIN = `u-inst-${suffix}`;
const CONTENT = `u-content-${suffix}`;
const EXPORTER = `u-exp-${suffix}`;
const CONFIG = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" }, cohorts: { default: B1, hosts: {} } } });
const store = new Map<string, string>([["_osler.config.json", CONFIG]]);
const bucket = {
  // The flashcard manifest read throws transiently, so a queued export's
  // prompt build leaves the row 'building' (pending) instead of failing
  // terminally and draining the queue mid-race.
  get: async (key: string) => (key.includes("flashcard/manifest")
    ? { text: async () => { throw new Error("transient store failure"); }, json: async () => { throw new Error("transient store failure"); }, body: null, httpMetadata: {}, customMetadata: {}, arrayBuffer: async () => { throw new Error("transient store failure"); } }
    : store.has(key) ? { text: async () => store.get(key)!, body: new Response(store.get(key)!).body, httpMetadata: {}, customMetadata: {}, arrayBuffer: async () => enc.encode(store.get(key)!) } : null),
  head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e" } : null),
  put: async (key: string, v: any) => void store.set(key, typeof v === "string" ? v : await new Response(v).text()),
  delete: async (key: string) => void store.delete(key),
  list: async (o: { prefix?: string } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k, size: store.get(k)!.length, etag: "e" })), truncated: false, delimitedPrefixes: [] }),
};
const env = { ...testEnv, CONTENT: bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
const tokens = new Map<string, string>();

async function call(userId: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": "203.0.113.10", authorization: `Bearer ${tokens.get(userId)}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, text, json };
}

beforeAll(async () => {
  const db = testEnv.DB;
  for (const t of ["users", "sessions", "user_scopes", "api_tokens", "admin_audit", "apkg_exports", "cards", "card_reviews"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await db.prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE apkg_exports (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT, scope TEXT, scope_ref TEXT, status TEXT, created_at INTEGER, include_media INTEGER, r2_key TEXT, bytes INTEGER, card_count INTEGER, media_count INTEGER, expires_at INTEGER, claimed_at INTEGER, error TEXT)`).run();
  await db.prepare(`CREATE TABLE cards (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT, state TEXT, due_at INTEGER, stability REAL, difficulty REAL, elapsed_days REAL, scheduled_days REAL, learning_step INTEGER, reps INTEGER, lapses INTEGER, last_review_at INTEGER, updated_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE card_reviews (id TEXT PRIMARY KEY, card_id TEXT, user_id TEXT, cohort_id TEXT, semester_id TEXT, rating INTEGER, state_before TEXT, state_after TEXT, due_at INTEGER, stability REAL, difficulty REAL, elapsed_days REAL, scheduled_days REAL, duration_ms INTEGER, params_id TEXT, reviewed_at INTEGER, client_review_id TEXT)`).run();
  await db.prepare(`CREATE UNIQUE INDEX card_reviews_client_id ON card_reviews(user_id, client_review_id) WHERE client_review_id IS NOT NULL`).run();
  const t = Date.now();
  for (const [id, role] of [[ADMIN, "admin"], [CONTENT, "student"], [EXPORTER, "student"]] as const) {
    await db.prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(id, id, id, role, B1, 1, t, t).run();
    const sid = `s-${id}`;
    const payload = b64url(enc.encode(JSON.stringify({ sub: id, sid, role, exp: Math.floor((t + 7 * 86400_000) / 1000) })));
    const token = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
    tokens.set(id, token);
    await db.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
      .bind(sid, id, await sha256b64(token), t + 7 * 86400_000, t, t).run();
  }
  // The content_admin tier: stored `student`, scope row carries the tier.
  await db.prepare("INSERT INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES (?, 'content_admin', ?, ?)")
    .bind(CONTENT, t, ADMIN).run();
  await adoptCohortSchema(db);
  await backfillCohortScope(db);
  await db.prepare("INSERT INTO staff_grants (id, user_id, cohort_id, role, granted_by, granted_at, note) VALUES (?, ?, NULL, 'content_admin', ?, ?, 'synced')")
    .bind(`g-${CONTENT}`, CONTENT, ADMIN, t).run();
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { defaultCohort: B1, hosts: {}, ids: [B1] } as any, new Set([ALLOWED]), null, EMPTY_BILLING);
});

describe("round 54", () => {
  it("a name-only admin PATCH does not demote a content_admin", async () => {
    const res = await call(ADMIN, "PATCH", `/v1/admin/users/${CONTENT}`, { displayName: "Renamed Content" });
    expect(res.status).toBe(200);
    expect(res.json?.role).toBe("content_admin");
    expect(res.json?.displayName).toBe("Renamed Content");
    const scope = await testEnv.DB.prepare("SELECT scope FROM user_scopes WHERE user_id = ?").bind(CONTENT).first<any>();
    expect(scope?.scope).toBe("content_admin");
    const grant = await testEnv.DB.prepare("SELECT revoked_at FROM staff_grants WHERE user_id = ? AND cohort_id IS NULL").bind(CONTENT).first<any>();
    expect(grant?.revoked_at ?? null).toBeNull();
  });

  it("an unknown role word is refused, not silently treated as the stored column", async () => {
    const res = await call(ADMIN, "PATCH", `/v1/admin/users/${CONTENT}`, { role: "superadmin" });
    expect(res.status).toBe(400);
    const scope = await testEnv.DB.prepare("SELECT scope FROM user_scopes WHERE user_id = ?").bind(CONTENT).first<any>();
    expect(scope?.scope).toBe("content_admin");
  });

  it("concurrent identical export requests queue exactly one build", async () => {
    const results = await Promise.all([0, 1, 2, 3].map(() =>
      call(EXPORTER, "POST", "/v1/exports", { scope: "all", includeMedia: true })));
    expect(results.map((r) => r.status)).toEqual([202, 202, 202, 202]);
    const ids = new Set(results.map((r) => r.json?.id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.json?.deduplicated).length).toBe(3);
    const row = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM apkg_exports WHERE user_id = ?").bind(EXPORTER).first<any>();
    expect(Number(row.n)).toBe(1);
  });

  it("concurrent distinct exports cannot walk past the queue cap", async () => {
    // One pending from the twin test; seed three more distinct pending rows
    // so the queue stands at four of five, then race two new requests.
    const t = Date.now();
    for (let i = 0; i < 3; i++) {
      await testEnv.DB.prepare(
        "INSERT INTO apkg_exports (id, user_id, cohort_id, semester_id, scope, scope_ref, status, created_at, include_media) VALUES (?, ?, ?, NULL, 'pack', ?, 'queued', ?, 1)",
      ).bind(`seed-${i}-${suffix}`, EXPORTER, B1, `pack-${i}`, t).run();
    }
    const results = await Promise.all([
      call(EXPORTER, "POST", "/v1/exports", { scope: "pack", scopeRef: "pack-a", includeMedia: true }),
      call(EXPORTER, "POST", "/v1/exports", { scope: "pack", scopeRef: "pack-b", includeMedia: true }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([202, 429]);
    const row = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS n FROM apkg_exports WHERE user_id = ? AND status IN ('queued','building')",
    ).bind(EXPORTER).first<any>();
    expect(Number(row.n)).toBe(5);
  });

  it("two outbox flushes with the same client review id both succeed, one as duplicate", async () => {
    const db = testEnv.DB;
    await db.prepare("INSERT INTO cards (id, user_id, cohort_id, semester_id, state, last_review_at) VALUES (?, ?, ?, 'sem-7', 'review', 1000)")
      .bind(`card-${suffix}`, EXPORTER, B1).run();
    const item: ReviewRequestItem = {
      cardId: `card-${suffix}`, rating: 3, reviewedAt: 2_000, clientReviewId: `dev-${suffix}`, durationMs: 900,
      state: { state: "review", dueAt: 90_000, stability: 2.5, difficulty: 5, elapsedDays: 1, scheduledDays: 3, learningStep: 0, reps: 4, lapses: 1 },
    };
    const input = { db, userId: EXPORTER, readableCohorts: [B1], reviews: [item], nowMs: 3_000 };
    const [a, b] = await Promise.all([applyReviewBatch(input), applyReviewBatch(input)]);
    expect(a.accepted + b.accepted).toBe(1);
    expect(a.duplicates + b.duplicates).toBe(1);
    const row = await db.prepare("SELECT COUNT(*) AS n FROM card_reviews WHERE user_id = ?").bind(EXPORTER).first<any>();
    expect(Number(row.n)).toBe(1);
  });
});
