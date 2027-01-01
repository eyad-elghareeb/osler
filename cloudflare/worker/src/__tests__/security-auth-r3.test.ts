/**
 * Security AUTH lane, round 3 residuals (after #1060):
 *  1. Refresh-token reuse evidence: the cron prune deleted spent
 *     ancestors 7 days after revocation (and at expiry) while the
 *     descendant's 30-day idle window slides indefinitely, so a victim
 *     returning after a week replayed an ancestor the sweep had erased
 *     and the thief's descendant survived. Ancestors must outlive the
 *     family, not a fixed week.
 *  2. Push reassignment proof was keyed on the endpoint STRING: the
 *     same subscription spelled with a fragment, an upper-case host, an
 *     explicit :443, or a percent-encoded unreserved character was a
 *     different row, so a stranger could register the victim's device
 *     under their own account with their own keys. Endpoints (and key
 *     encodings) are canonicalised before the proof is decided.
 *  3. Analytics PII scrubbing missed the shapes this deployment
 *     actually sees: local (no country code) Egyptian mobile numbers,
 *     IPv6 addresses, percent-encoded emails, 14-16 digit identity /
 *     card numbers, and Osler's own two-segment session token
 *     (payload.signature — the JWT pattern demands three segments).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { EMPTY_BILLING } from "../entitlements";
import { handleAnalyticsIngest } from "../analytics";
import { cleanupStale } from "../cron";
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

const JWT_SECRET = "test-secret-auth-r3";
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
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": "203.0.113.78" };
  if (userId) headers.authorization = `Bearer ${tokens.get(userId)}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

beforeAll(async () => {
  const d = db();
  for (const t of ["users", "sessions", "refresh_tokens", "user_scopes", "api_tokens", "admin_audit", "push_subscriptions", "push_preferences", "analytics_events", "analytics_presence", "daily_counters", "account_deletion_intents",
    "oauth_states", "auth_handoffs", "password_reset_tokens", "email_verify_tokens", "login_codes", "mcp_oauth_codes", "login_failures", "email_log"]) {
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
  // Stubs for the other tables in the cron token-cleanup batch, so the
  // batch is not refused whole for a missing table.
  await d.prepare(`CREATE TABLE oauth_states (state TEXT PRIMARY KEY, expires_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE auth_handoffs (id TEXT PRIMARY KEY, expires_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE password_reset_tokens (id TEXT PRIMARY KEY, expires_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE email_verify_tokens (id TEXT PRIMARY KEY, expires_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE login_codes (id TEXT PRIMARY KEY, created_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE mcp_oauth_codes (code_hash TEXT PRIMARY KEY, expires_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE login_failures (identifier TEXT, ip TEXT, locked_until INTEGER, PRIMARY KEY (identifier, ip))`).run();
  await d.prepare(`CREATE TABLE email_log (id TEXT PRIMARY KEY, created_at INTEGER)`).run();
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

describe("refresh-token family evidence retention", () => {
  it("the cron prune keeps a spent ancestor while its family still has a live descendant", async () => {
    const d = db();
    const t = Date.now();
    const day = 86_400_000;
    const fam = `fam-live-${suffix}`;
    const deadFam = `fam-dead-${suffix}`;
    // Ancestor spent 8 days ago and already past its own expiry; the
    // descendant it rotated into is live for another 30 days.
    await d.prepare("INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, family_id, expires_at, created_at, revoked_at, last_used_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind(`rt-anc-${suffix}`, VICTIM, `hash-anc-${suffix}`, null, fam, t - day, t - 38 * day, t - 8 * day, t - 8 * day).run();
    await d.prepare("INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, family_id, expires_at, created_at, revoked_at, last_used_at) VALUES (?,?,?,?,?,?,?,NULL,?)")
      .bind(`rt-live-${suffix}`, VICTIM, `hash-live-${suffix}`, `s-${VICTIM}`, fam, t + 30 * day, t - 8 * day, t).run();
    // A family with no live member still prunes on the old schedule.
    await d.prepare("INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, family_id, expires_at, created_at, revoked_at, last_used_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind(`rt-dead-${suffix}`, VICTIM, `hash-dead-${suffix}`, null, deadFam, t - day, t - 38 * day, t - 8 * day, t - 8 * day).run();

    // Hour 00 UTC runs the token cleanup.
    await cleanupStale({ DB: d } as any, Date.UTC(2027, 0, 1, 0));

    const anc = await d.prepare("SELECT id FROM refresh_tokens WHERE id = ?").bind(`rt-anc-${suffix}`).first<any>();
    expect(anc, "spent ancestor of a live family must survive the prune").toBeTruthy();
    const live = await d.prepare("SELECT id FROM refresh_tokens WHERE id = ?").bind(`rt-live-${suffix}`).first<any>();
    expect(live).toBeTruthy();
    const dead = await d.prepare("SELECT id FROM refresh_tokens WHERE id = ?").bind(`rt-dead-${suffix}`).first<any>();
    expect(dead, "ancestor of a dead family still prunes").toBeNull();
  });

  it("replaying that ancestor after the prune still revokes the descendant", async () => {
    const d = db();
    const t = Date.now();
    const raw = `raw-ancestor-${suffix}-${"b".repeat(40)}`;
    const descendantRaw = `raw-descendant-${suffix}-${"c".repeat(40)}`;
    const fam = `fam-replay-${suffix}`;
    await d.prepare("INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, family_id, expires_at, created_at, revoked_at, last_used_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind(`rt-ranc-${suffix}`, VICTIM, await sha256b64(raw), null, fam, t - 86_400_000, t - 38 * 86_400_000, t - 8 * 86_400_000, t - 8 * 86_400_000).run();
    await d.prepare("INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, family_id, expires_at, created_at, revoked_at, last_used_at) VALUES (?,?,?,?,?,?,?,NULL,?)")
      .bind(`rt-rdesc-${suffix}`, VICTIM, await sha256b64(descendantRaw), `s-${VICTIM}`, fam, t + 30 * 86_400_000, t - 8 * 86_400_000, t).run();

    await cleanupStale({ DB: d } as any, Date.UTC(2027, 0, 1, 0));
    const replay = await call(null, "POST", "/v1/auth/refresh-token", { refreshToken: raw });
    expect(replay.status).toBe(401);
    const descendant = await d.prepare("SELECT revoked_at FROM refresh_tokens WHERE id = ?").bind(`rt-rdesc-${suffix}`).first<any>();
    expect(descendant.revoked_at, "descendant must die when the late ancestor resurfaces").not.toBeNull();
  });
});

describe("push endpoint canonicalisation", () => {
  const P256DH = b64url(new Uint8Array(65).fill(4));
  const AUTH = b64url(new Uint8Array(16).fill(7));
  const OTHER_P256DH = b64url(new Uint8Array(65).fill(9));
  const OTHER_AUTH = b64url(new Uint8Array(16).fill(3));
  const endpoint = `https://fcm.googleapis.com/fcm/send/victim-${suffix}`;

  it("spelling variants of the same endpoint cannot bypass the reassignment proof", async () => {
    const d = db();
    const t = Date.now();
    await d.prepare("INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
      .bind(`ps3-${suffix}`, VICTIM, endpoint, P256DH, AUTH, t, t).run();

    const variants = [
      `${endpoint}#attacker`,
      `https://FCM.GOOGLEAPIS.COM/fcm/send/victim-${suffix}`,
      `https://fcm.googleapis.com:443/fcm/send/victim-${suffix}`,
      `https://fcm.googleapis.com/fcm/send/%76ictim-${suffix}`,
    ];
    for (const variant of variants) {
      const steal = await call(ATTACKER, "POST", "/v1/push/subscriptions", { endpoint: variant, keys: { p256dh: OTHER_P256DH, auth: OTHER_AUTH } });
      expect(steal.status, `variant ${variant} must not register`).toBe(409);
    }
    const rows = await d.prepare("SELECT user_id, endpoint FROM push_subscriptions WHERE endpoint LIKE ?").bind(`%victim-${suffix}%`).all<any>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0].user_id).toBe(VICTIM);

    // The key holder presenting a variant spelling (and the keys in
    // padded standard base64) still proves possession and moves it.
    const padded = (v: string) => v.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (v.length % 4)) % 4);
    const move = await call(ATTACKER, "POST", "/v1/push/subscriptions", {
      endpoint: `${endpoint}#shared-device`,
      keys: { p256dh: padded(P256DH), auth: padded(AUTH) },
    });
    expect(move.status).toBe(200);
    const moved = await d.prepare("SELECT user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE endpoint LIKE ?").bind(`%victim-${suffix}%`).all<any>();
    expect(moved.results).toHaveLength(1);
    expect(moved.results[0].user_id).toBe(ATTACKER);
    expect(moved.results[0].endpoint).toBe(endpoint);
    expect(moved.results[0].p256dh).toBe(P256DH);
    expect(moved.results[0].auth).toBe(AUTH);
  });
});

describe("analytics PII scrubbing, round 3 shapes", () => {
  const post = (body: unknown) => handleAnalyticsIngest(
    new Request("https://app.example/v1/analytics/events", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }),
    { DB: db() } as any, ALLOWED, log,
  );

  it("local phone, IPv6, encoded email, identity digits and the two-segment session token never store", async () => {
    const d = db();
    // An Osler-shaped session token: base64url payload + signature,
    // with -/_ breaking the long-base64 runs the old patterns relied on.
    const payload = b64url(enc.encode(JSON.stringify({ sub: VICTIM, sid: `s-${VICTIM}`, role: "student", exp: 1893456000 })));
    const sessionToken = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
    const res = await post({
      sessionId: "01012345678",
      events: [{
        type: "js_error",
        id: "22222222-3333-4444-8555-666666666666",
        path: "/users/john%40example.com/call/01012345678",
        detail: [
          "call 01012345678 or 0111 234 5678",
          "from 2001:db8:85a3::8a2e:370:7334",
          "mail john%40example.com",
          "national 29801011234567 card 4242 4242 4242 4242",
          `session ${sessionToken}`,
        ].join(" "),
      }],
    });
    expect(res.status).toBe(200);
    const row = await d.prepare("SELECT session_id, path, detail FROM analytics_events WHERE id = ?")
      .bind("22222222-3333-4444-8555-666666666666").first<any>();
    expect(row).toBeTruthy();
    const stored = JSON.stringify(row);
    for (const secret of [
      "01012345678", "0111 234 5678", "2001:db8", "john%40example.com",
      "29801011234567", "4242 4242 4242 4242", sessionToken, payload,
    ]) {
      expect(stored, `stored analytics must not contain ${secret}`).not.toContain(secret);
    }
    expect(row.session_id).not.toBe("01012345678");
  });
});
