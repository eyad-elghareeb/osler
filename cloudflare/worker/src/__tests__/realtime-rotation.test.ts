/**
 * Does a socket survive the session rotation that replaced its session?
 *
 * Session rotation (access refresh, refresh-token rotation, password
 * change) issues a replacement session for the same device and deliberately
 * keeps the live socket. But the socket's attachment still named the OLD
 * session id, so every later single-session revocation — logout, "revoke
 * that device", the session-cap eviction — closed sockets by the NEW id and
 * missed the orphan. A stolen session that opened a socket, then watched the
 * victim rotate and sign out, kept receiving the account's pokes.
 *
 * The same orphaning applied to expiry: nothing rechecked the session row
 * after connect, so a socket whose session simply expired kept receiving
 * pokes for as long as the client kept pinging.
 *
 * This drives the real worker, hub and socket like realtime-revocation.
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { EMPTY_BILLING } from "../entitlements";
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

const JWT_SECRET = "rotation-test-secret";
const ALLOWED = "https://app.example";
const USER = `u-rot-${crypto.randomUUID()}`;
let token = "";
let sessionId = "";

const ctx = { waitUntil: (p: Promise<unknown>) => p, passThroughOnException: () => {} } as any;
const env = { ...testEnv, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;

async function freshSession(expiresInMs = 86_400_000): Promise<{ token: string; sessionId: string }> {
  const db = testEnv.DB as any;
  const t = Date.now();
  const sid = `s-rot-${crypto.randomUUID()}`;
  const payload = b64url(enc.encode(JSON.stringify({ sub: USER, sid, role: "user", exp: Math.floor((t + expiresInMs) / 1000) })));
  const fresh = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
  await db.prepare("INSERT OR REPLACE INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
    .bind(sid, USER, await sha256b64(fresh), t + expiresInMs, t, t).run();
  return { token: fresh, sessionId: sid };
}

beforeAll(async () => {
  const db = testEnv.DB as any;
  await db.prepare(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, password_hash TEXT, password_salt TEXT, has_password INTEGER, email TEXT, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, last_seen_at INTEGER, user_agent TEXT, active_cohort_id TEXT, active_semester_id TEXT)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS refresh_tokens (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, session_id TEXT, family_id TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_used_at INTEGER)`).run();
  const t = Date.now();
  await db.prepare("INSERT OR REPLACE INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at, has_password) VALUES (?,?,?,?,?,?,?,?,0)")
    .bind(USER, USER, USER, "user", "default", 1, t, t).run();
  await adoptCohortSchema(db);
  await backfillCohortScope(db);
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { default: "default", hosts: {} } as any, new Set([ALLOWED]), null, EMPTY_BILLING);
});

beforeEach(async () => {
  const fresh = await freshSession();
  token = fresh.token;
  sessionId = fresh.sessionId;
});

async function call(method: string, path: string, body?: unknown, bearer = token) {
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": "203.0.113.10", authorization: `Bearer ${bearer}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(
    new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env,
    ctx,
  );
  return { status: res.status, text: await res.clone().text() };
}

interface Socket {
  frames: string[];
  closed: { code?: number } | null;
  status: number;
}

async function openSocket(): Promise<Socket> {
  const minted = await call("POST", "/v1/realtime/ticket", {});
  expect(minted.status).toBe(200);
  const ticket = JSON.parse(minted.text).ticket as string;
  const res = await worker.fetch(
    new Request(`https://worker.example/v1/realtime?ticket=${encodeURIComponent(ticket)}&conn=dev-rot`, {
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.10", upgrade: "websocket" },
    }),
    env,
    ctx,
  );
  const socket: Socket = { frames: [], closed: null, status: res.status };
  const ws = (res as Response & { webSocket?: WebSocket | null }).webSocket;
  if (ws) {
    ws.accept();
    ws.addEventListener("message", (event) => socket.frames.push(String((event as MessageEvent).data)));
    ws.addEventListener("close", (event) => {
      socket.closed = { code: (event as CloseEvent).code };
    });
  }
  return socket;
}

const poke = () => testEnv.USER_SYNC_HUB.getByName(USER).notify("", ["flashcards"]);
const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
const waitFor = async (predicate: () => boolean, ms = 2000) => {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  return predicate();
};

describe("a socket whose session was rotated", () => {
  it("stays open across the rotation, then dies with the replacement session's logout", async () => {
    const socket = await openSocket();
    expect(socket.status).toBe(101);

    const refreshed = await call("POST", "/v1/auth/refresh", {});
    expect(refreshed.status, refreshed.text).toBe(200);
    const replacement = JSON.parse(refreshed.text).token as string;
    expect(replacement).toBeTruthy();
    expect(replacement).not.toBe(token);

    // Rotation is the same device continuing: the socket must not drop.
    await poke();
    expect(await waitFor(() => socket.frames.length === 1)).toBe(true);
    expect(socket.closed).toBeNull();

    // Logout revokes the REPLACEMENT session. On the unpatched base the
    // socket still named the spent session, so this close missed it and the
    // signed-out device kept receiving pokes.
    const logout = await call("POST", "/v1/auth/logout", {}, replacement);
    expect(logout.status).toBe(200);
    expect(await waitFor(() => socket.closed != null)).toBe(true);
    expect(socket.closed?.code).toBe(1008);
    await poke();
    await settle();
    expect(socket.frames).toHaveLength(1);
  });

  it("dies when the replacement session is revoked by id after a refresh-token rotation", async () => {
    const socket = await openSocket();
    expect(socket.status).toBe(101);

    const db = testEnv.DB as any;
    const raw = `rt-${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
    const t = Date.now();
    await db.prepare("INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, expires_at, created_at, revoked_at, last_used_at) VALUES (?,?,?,?,?,?,NULL,?)")
      .bind(`rtid-${crypto.randomUUID()}`, USER, await sha256b64(raw), sessionId, t + 86_400_000, t, t).run();

    const rotated = await call("POST", "/v1/auth/refresh-token", { refreshToken: raw });
    expect(rotated.status, rotated.text).toBe(200);
    const replacement = JSON.parse(rotated.text).token as string;
    const claims = JSON.parse(new TextDecoder().decode(
      Uint8Array.from(atob(replacement.split(".")[0].replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)),
    )) as { sid: string };

    await poke();
    expect(await waitFor(() => socket.frames.length === 1)).toBe(true);
    expect(socket.closed).toBeNull();

    const revoked = await call("DELETE", `/v1/account/sessions/${claims.sid}`, undefined, replacement);
    expect(revoked.status).toBe(200);
    expect(await waitFor(() => socket.closed != null)).toBe(true);
    expect(socket.closed?.code).toBe(1008);
  });

  it("is closed instead of poked once its session has expired", async () => {
    const short = await freshSession(2500);
    token = short.token;
    sessionId = short.sessionId;
    const socket = await openSocket();
    expect(socket.status).toBe(101);

    await poke();
    expect(await waitFor(() => socket.frames.length === 1)).toBe(true);

    // Let the session lapse with the socket still open and pinging. The next
    // poke must close it, not deliver to a session that no longer exists.
    await new Promise((resolve) => setTimeout(resolve, 2750));
    await poke();
    expect(await waitFor(() => socket.closed != null)).toBe(true);
    expect(socket.frames).toHaveLength(1);
  });
});
