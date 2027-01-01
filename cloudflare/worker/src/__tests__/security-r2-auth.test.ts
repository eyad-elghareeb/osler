/**
 * Security round 2, AUTH lane residuals:
 *  1. Refresh-token reuse: replaying a rotated-away token (past the tab-race
 *     grace) revokes the whole token family and its sessions, so a stolen
 *     token that was rotated by the thief dies when the victim replays.
 *  2. Analytics: the daily cap is a hard bound (a batch straddling it stores
 *     only the remainder), and PII is scrubbed from path/metric/sessionId,
 *     not just detail.
 *  3. Push: an endpoint cannot be reassigned to another account without
 *     proving possession of the subscription keys; with the keys (shared
 *     device, second account) it still moves.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { EMPTY_BILLING } from "../entitlements";
import { handleAnalyticsIngest } from "../analytics";
import { dailyCounterCache, utcDateString } from "../shared/daily";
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

const JWT_SECRET = "test-secret-r2-auth";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID().slice(0, 8);
const B1 = `b1-${suffix}`;
const VICTIM = `u-victim-${suffix}`;
const ATTACKER = `u-attacker-${suffix}`;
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
const db = () => (testEnv as any).DB as D1Database;
const log = { info: () => {}, warn: () => {}, error: () => {}, requestId: "test", startedAt: 0 } as any;

async function call(userId: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": "203.0.113.77" };
  if (userId) headers.authorization = `Bearer ${tokens.get(userId)}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

beforeAll(async () => {
  const d = db();
  for (const t of ["users", "sessions", "refresh_tokens", "user_scopes", "api_tokens", "admin_audit", "push_subscriptions", "push_preferences", "analytics_events", "analytics_presence", "daily_counters", "account_deletion_intents"]) {
    await d.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await d.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE refresh_tokens (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, session_id TEXT, family_id TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_used_at INTEGER DEFAULT 0)`).run();
  await d.prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await d.prepare(`CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE push_subscriptions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, user_agent TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`).run();
  await d.prepare(`CREATE TABLE push_preferences (user_id TEXT PRIMARY KEY, content_enabled INTEGER NOT NULL DEFAULT 1, review_enabled INTEGER NOT NULL DEFAULT 0, reminder_time TEXT, timezone TEXT, due_count INTEGER NOT NULL DEFAULT 0, due_reported_at INTEGER, language TEXT, updated_at INTEGER NOT NULL)`).run();
  await d.prepare(`CREATE TABLE analytics_events (id TEXT PRIMARY KEY, session_id TEXT, event_type TEXT, path TEXT, metric_name TEXT, value REAL, detail TEXT, browser TEXT, device TEXT, connection TEXT, created_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE analytics_presence (session_id TEXT PRIMARY KEY, last_seen INTEGER)`).run();
  await d.prepare(`CREATE TABLE daily_counters (name TEXT, day TEXT, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (name, day))`).run();
  await d.prepare(`CREATE TABLE account_deletion_intents (id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, requested_at INTEGER NOT NULL, actor_id TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', username TEXT NOT NULL, email TEXT, sync_shard INTEGER NOT NULL DEFAULT 1, completed_at INTEGER, outcome TEXT, exam_step_ran INTEGER, exam_attempts_removed INTEGER, detail TEXT)`).run();
  const t = Date.now();
  for (const id of [VICTIM, ATTACKER]) {
    await d.prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(id, id, id, "student", B1, 1, t, t).run();
    const sid = `s-${id}`;
    const payload = b64url(enc.encode(JSON.stringify({ sub: id, sid, role: "student", exp: Math.floor((t + 7 * 86400_000) / 1000) })));
    const token = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
    tokens.set(id, token);
    await d.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
      .bind(sid, id, await sha256b64(token), t + 7 * 86400_000, t, t).run();
  }
  await adoptCohortSchema(d);
  await backfillCohortScope(d);
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { defaultCohort: B1, hosts: {}, ids: [B1] } as any, new Set([ALLOWED]), null, EMPTY_BILLING);
});

describe("refresh-token family reuse detection", () => {
  it("replaying a rotated token past the grace revokes the family and its sessions", async () => {
    const d = db();
    const t = Date.now();
    const raw = `raw-refresh-${suffix}-${"a".repeat(40)}`;
    await d.prepare("INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, family_id, expires_at, created_at, revoked_at, last_used_at) VALUES (?,?,?,?,?,?,?,NULL,?)")
      .bind(`rt1-${suffix}`, VICTIM, await sha256b64(raw), `s-${VICTIM}`, `fam-${suffix}`, t + 30 * 86400_000, t, t).run();

    const rotated = await call(null, "POST", "/v1/auth/refresh-token", { refreshToken: raw });
    expect(rotated.status).toBe(200);
    const nextRaw = rotated.json.refreshToken as string;
    expect(nextRaw).toBeTruthy();
    expect(nextRaw).not.toBe(raw);
    // The descendant inherits the family.
    const descendant = await d.prepare("SELECT family_id, session_id, revoked_at FROM refresh_tokens WHERE token_hash = ?")
      .bind(await sha256b64(nextRaw)).first<any>();
    expect(descendant.family_id).toBe(`fam-${suffix}`);
    expect(descendant.revoked_at).toBeNull();

    // Immediate replay is the two-tab race: refused, family untouched.
    const race = await call(null, "POST", "/v1/auth/refresh-token", { refreshToken: raw });
    expect(race.status).toBe(401);
    const stillLive = await d.prepare("SELECT revoked_at FROM refresh_tokens WHERE token_hash = ?")
      .bind(await sha256b64(nextRaw)).first<any>();
    expect(stillLive.revoked_at).toBeNull();

    // Replay after the grace is reuse: the whole family dies, including
    // the descendant's access session.
    await d.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE id = ?").bind(Date.now() - 10 * 60_000, `rt1-${suffix}`).run();
    const replay = await call(null, "POST", "/v1/auth/refresh-token", { refreshToken: raw });
    expect(replay.status).toBe(401);
    const dead = await d.prepare("SELECT revoked_at, session_id FROM refresh_tokens WHERE token_hash = ?")
      .bind(await sha256b64(nextRaw)).first<any>();
    expect(dead.revoked_at).not.toBeNull();
    const deadSession = await d.prepare("SELECT revoked_at FROM sessions WHERE id = ?").bind(dead.session_id).first<any>();
    expect(deadSession.revoked_at).not.toBeNull();
    // And the descendant token itself no longer rotates.
    const descendantUse = await call(null, "POST", "/v1/auth/refresh-token", { refreshToken: nextRaw });
    expect(descendantUse.status).toBe(401);
  });
});

describe("push endpoint reassignment proof", () => {
  const P256DH = b64url(new Uint8Array(65).fill(4));
  const AUTH = b64url(new Uint8Array(16).fill(7));
  const OTHER_P256DH = b64url(new Uint8Array(65).fill(9));
  const OTHER_AUTH = b64url(new Uint8Array(16).fill(3));
  const endpoint = `https://fcm.googleapis.com/fcm/send/victim-${suffix}`;

  it("a stranger with different keys cannot steal the endpoint; the key holder can move it", async () => {
    const d = db();
    const t = Date.now();
    await d.prepare("INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
      .bind(`ps-${suffix}`, VICTIM, endpoint, P256DH, AUTH, t, t).run();

    const steal = await call(ATTACKER, "POST", "/v1/push/subscriptions", { endpoint, keys: { p256dh: OTHER_P256DH, auth: OTHER_AUTH } });
    expect(steal.status).toBe(409);
    const row = await d.prepare("SELECT user_id, p256dh, auth FROM push_subscriptions WHERE endpoint = ?").bind(endpoint).first<any>();
    expect(row.user_id).toBe(VICTIM);
    expect(row.p256dh).toBe(P256DH);
    expect(row.auth).toBe(AUTH);

    // Same browser, second account: presenting the subscription's own
    // keys proves possession, so the endpoint moves.
    const move = await call(ATTACKER, "POST", "/v1/push/subscriptions", { endpoint, keys: { p256dh: P256DH, auth: AUTH } });
    expect(move.status).toBe(200);
    const moved = await d.prepare("SELECT user_id FROM push_subscriptions WHERE endpoint = ?").bind(endpoint).first<any>();
    expect(moved.user_id).toBe(ATTACKER);
  });
});

describe("analytics cap and PII scrubbing", () => {
  const post = (body: unknown) => handleAnalyticsIngest(
    new Request("https://app.example/v1/analytics/events", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }),
    { DB: db() } as any, ALLOWED, log,
  );
  const ev = (i: number, extra: Record<string, unknown> = {}) => ({
    type: "page_view", path: `/p/${i}`,
    id: `11111111-2222-4333-8444-${String(i).padStart(12, "0")}`,
    ...extra,
  });

  it("a batch straddling the daily cap stores only the remainder", async () => {
    const d = db();
    for (const key of Object.keys(dailyCounterCache)) delete dailyCounterCache[key];
    const day = utcDateString(Date.now());
    // Free-plan analytics cap is 12_000; leave room for exactly two.
    await d.prepare("INSERT INTO daily_counters (name, day, n) VALUES ('analytics', ?, 11998) ON CONFLICT(name, day) DO UPDATE SET n = 11998").bind(day).run();
    const res = await post({ sessionId: `cap-tab-${suffix}`, events: [ev(1), ev(2), ev(3), ev(4), ev(5)] });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.accepted).toBe(2);
    const counter = await d.prepare("SELECT n FROM daily_counters WHERE name = 'analytics' AND day = ?").bind(day).first<any>();
    expect(Number(counter.n)).toBe(12000);
    await d.prepare("DELETE FROM daily_counters WHERE name = 'analytics' AND day = ?").bind(day).run();
    for (const key of Object.keys(dailyCounterCache)) delete dailyCounterCache[key];
  });

  it("PII is scrubbed from path, metric, detail and sessionId before storage", async () => {
    const d = db();
    const res = await post({
      sessionId: "john@example.com",
      events: [ev(9, {
        type: "api_call",
        path: "/users/john@example.com/reset/123e4567-e89b-42d3-a456-426614174000",
        metric: "GET /v1/users/john@example.com",
        detail: "failed password=hunter2secret api_key=sk-live-abcdefghijklmnop for john@example.com from 203.0.113.9",
      })],
    });
    expect(res.status).toBe(200);
    const row = await d.prepare("SELECT session_id, path, metric_name, detail FROM analytics_events WHERE id = ?")
      .bind("11111111-2222-4333-8444-000000000009").first<any>();
    expect(row).toBeTruthy();
    const stored = JSON.stringify(row);
    expect(stored).not.toContain("john@example.com");
    expect(stored).not.toContain("hunter2secret");
    expect(stored).not.toContain("sk-live-abcdefghijklmnop");
    expect(stored).not.toContain("123e4567-e89b-42d3-a456-426614174000");
    expect(stored).not.toContain("203.0.113.9");
  });
});
