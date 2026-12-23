/**
 * A pack revoked while a student has it open.
 *
 * The content routes resolve entitlements per request, and a paid response is
 * never cached, so the very next request after a revocation must be refused
 * while the bytes already delivered stay on the device (they cannot be taken
 * back, and nothing here pretends otherwise). The assertion that matters is
 * the pair: 200 with `no-store` before, 403 after, with no cached copy in
 * between for the next caller.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { parseBillingSettings } from "../entitlements";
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
  b64url(
    await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), enc.encode(v)),
  );

const JWT_SECRET = "test-secret-for-pack-revocation";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID();
const STUDENT = `u-revoke-${suffix}`;
const GRANT = `g-revoke-${suffix}`;

const CONFIG = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" }, billing: { paidPacks: ["qbank/pack-a"] } } });

const billing = parseBillingSettings({ plans: [], paidPacks: ["qbank/pack-a"] });

const content = (() => {
  const store = new Map<string, string>([
    ["_osler.config.json", CONFIG],
    ["tenants/default/content-files/qbank/pack-a/pack.json", '{"questions":[{"id":"q1","question":"Q","options":["A","B"],"correct":0}]}'],
  ]);
  return {
    bucket: {
      get: async (key: string) => (store.has(key) ? { text: async () => store.get(key)!, body: new Response(store.get(key)!).body, httpMetadata: {}, customMetadata: {}, arrayBuffer: async () => enc.encode(store.get(key)!) } : null),
      head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e" } : null),
      put: async (key: string, v: any) => void store.set(key, typeof v === "string" ? v : await new Response(v).text()),
      delete: async (key: string) => void store.delete(key),
      list: async (o: { prefix?: string } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k, size: store.get(k)!.length, etag: "e" })), truncated: false, delimitedPrefixes: [] }),
    },
  };
})();

const env = { ...testEnv, CONTENT: content.bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
let token = "";

async function seed() {
  const db = testEnv.DB;
  const t = Date.now();
  await db.prepare(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS entitlements (
    id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
    kind TEXT NOT NULL, item_key TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual', note TEXT,
    granted_by TEXT, granted_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER, revoked_by TEXT
  )`).run();
  await db.prepare("INSERT OR REPLACE INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .bind(STUDENT, STUDENT, STUDENT, "user", "default", 1, t, t).run();
  const sid = `s-${STUDENT}`;
  const payload = b64url(enc.encode(JSON.stringify({ sub: STUDENT, sid, role: "user", exp: Math.floor((t + 86400_000) / 1000) })));
  token = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
  await db.prepare("INSERT OR REPLACE INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
    .bind(sid, STUDENT, await sha256b64(token), t + 86400_000, t, t).run();
  await adoptCohortSchema(db);
  await backfillCohortScope(db);
}

async function get(path: string) {
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { method: "GET", headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", authorization: `Bearer ${token}` } }), env, ctx);
  return { status: res.status, headers: res.headers, text: await res.clone().text() };
}

beforeAll(async () => {
  await seed();
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(true, 0, ACCESS_OPEN, undefined, undefined, undefined, billing);
});

describe("a paid pack revoked mid-session", () => {
  it("serves it while the grant is live, then refuses the very next request", async () => {
    await testEnv.DB.prepare("INSERT OR REPLACE INTO entitlements (id, subject_type, subject_id, kind, item_key, source, granted_at) VALUES (?, 'user', ?, 'pack', 'qbank/pack-a', 'manual', ?)")
      .bind(GRANT, STUDENT, Date.now()).run();

    const before = await get("/v1/content/qbank/pack-a/pack.json");
    expect(before.status).toBe(200);
    // A paid response must never be stored where the next caller could get it.
    expect(before.headers.get("x-osler-paid")).toBe("1");
    expect((before.headers.get("cache-control") ?? "").toLowerCase()).toContain("no-store");

    await testEnv.DB.prepare("UPDATE entitlements SET revoked_at = ? WHERE id = ?").bind(Date.now(), GRANT).run();

    const after = await get("/v1/content/qbank/pack-a/pack.json");
    expect(after.status).toBe(403);
    expect(after.text).not.toContain("questions");
  });
});
