/**
 * Does revoking a session end its live socket?
 *
 * The upgrade route checks the session row once, at connect time (revoked or
 * expired sessions cannot open a socket). Nothing rechecked afterwards, and
 * nothing told the hub when a session ended — so a device that signed out, had
 * its password reset, was revoked by an admin, or belonged to a deleted account
 * kept its socket and kept receiving the account's pokes until the client chose
 * to close it.
 *
 * This drives the real worker, the real hub and a real socket: mint a ticket,
 * upgrade, receive a poke, revoke, and assert the socket is closed and the next
 * poke reaches nobody.
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { EMPTY_BILLING } from "../entitlements";
import worker from "../index";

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

const JWT_SECRET = "test-secret-for-realtime-revocation";
const ALLOWED = "https://app.example";
const USER = `u-rt-${crypto.randomUUID()}`;
let token = "";
let sessionId = "";

const ctx = { waitUntil: (p: Promise<unknown>) => p, passThroughOnException: () => {} } as any;
const env = { ...testEnv, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;

/** Each test gets its own session, so one test's revocation cannot 401 the next. */
async function freshSession(): Promise<{ token: string; sessionId: string }> {
  const db = testEnv.DB as any;
  const t = Date.now();
  const sid = `s-rt-${crypto.randomUUID()}`;
  const payload = b64url(enc.encode(JSON.stringify({ sub: USER, sid, role: "user", exp: Math.floor((t + 86_400_000) / 1000) })));
  const fresh = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
  await db.prepare("INSERT OR REPLACE INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
    .bind(sid, USER, await sha256b64(fresh), t + 86_400_000, t, t).run();
  return { token: fresh, sessionId: sid };
}

beforeAll(async () => {
  const db = testEnv.DB as any;
  await db.prepare(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, password_hash TEXT, password_salt TEXT, has_password INTEGER, email TEXT, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, last_seen_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS refresh_tokens (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, session_id TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_used_at INTEGER)`).run();
  const t = Date.now();
  // has_password = 0 keeps the deletion test off the password branch: this
  // fixture is about the socket, not about credentials.
  await db.prepare("INSERT OR REPLACE INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at, has_password) VALUES (?,?,?,?,?,?,?,?,0)")
    .bind(USER, USER, USER, "user", "default", 1, t, t).run();
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { default: "default", hosts: {} } as any, new Set([ALLOWED]), null, EMPTY_BILLING);
});

beforeEach(async () => {
  const fresh = await freshSession();
  token = fresh.token;
  sessionId = fresh.sessionId;
});

async function call(method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", authorization: `Bearer ${token}` };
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
    new Request(`https://worker.example/v1/realtime?ticket=${encodeURIComponent(ticket)}&conn=dev-a`, {
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", upgrade: "websocket" },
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

/** Wait for a condition instead of sleeping a fixed time.
 *
 *  `settle()` is fine for "let the frames arrive", but the close event travels
 *  through the hub, the socket and the runtime's event loop, and 25ms is not a
 *  guarantee on a loaded CI runner: this test failed there once with
 *  `expected undefined to be 1008` while passing locally, which reads exactly
 *  like the revocation being broken. Waiting for the condition keeps the
 *  assertion strict and removes the timing assumption. */
const waitFor = async (predicate: () => boolean, ms = 2000) => {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  return predicate();
};

describe("a revoked session's live socket", () => {
  it("is closed by logout, and the next poke reaches nobody", async () => {
    const socket = await openSocket();
    expect(socket.status).toBe(101);

    await poke();
    await settle();
    expect(socket.frames).toHaveLength(1);

    const logout = await call("POST", "/v1/auth/logout", {});
    expect(logout.status).toBe(200);

    // On the unpatched base this socket stayed open and the poke below landed:
    // a signed-out device kept watching the account.
    await waitFor(() => socket.closed != null);
    expect(socket.closed?.code).toBe(1008);
    await poke();
    await settle();
    expect(socket.frames).toHaveLength(1);
  });

  it("survives 'sign out other devices', because that session is the one asking", async () => {
    // A fix that closed everything on any revocation would sign the caller out
    // of their own live tab — the wrong shape, and the reason closeOthers exists.
    const socket = await openSocket();
    expect(socket.status).toBe(101);
    const revoked = await call("POST", "/v1/account/sessions/revoke-others", {});
    expect(revoked.status).toBe(200);
    await settle();
    expect(socket.closed).toBeNull();
    await poke();
    await settle();
    expect(socket.frames).toHaveLength(1);
  });

  it("is closed when that one session is revoked by id", async () => {
    const socket = await openSocket();
    expect(socket.status).toBe(101);
    const revoked = await call("DELETE", `/v1/account/sessions/${sessionId}`);
    expect(revoked.status).toBe(200);
    await settle();
    expect(socket.closed?.code).toBe(1008);
  });

  // Account deletion is deliberately not asserted here: the deletion pipeline
  // needs its own schema (intents, entitlements, content objects) to run, and
  // this file's fixture is three tables. That path's close is enforced by
  // scripts/audit-realtime-revocation.mjs and driven by the existing
  // account-deletion suite; a socket-level assertion for it belongs there.
});
