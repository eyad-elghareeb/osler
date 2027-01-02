// ---------------------------------------------------------------------------
// Osler Cloud Worker — realtime sync hub (WebSocket pokes)
//
// Poke-only channel: no sync data ever flows over the socket — clients keep
// using the idempotent HTTP sync (pull / merge / 409-conflict machinery).
//
// Free-tier economics: sockets hibernate between pokes (zero duration while
// idle); client "ping" heartbeats are answered at the edge via
// setWebSocketAutoResponse and never wake the object; billed requests are
// therefore ≈ connects + one notify() RPC per sync push + actual pokes at the
// 20:1 message ratio — a rounding error against the 100k/day DO budget.
//
// Abuse bounds: upgrades require a 60-second ticket minted from an
// authenticated, non-revoked session (ticket endpoint is rate-limited per
// IP); sockets per user are capped; every client message other than the exact
// "ping" heartbeat reaches webSocketMessage and closes the socket, so a
// hostile client cannot loop wake-ups.
// ---------------------------------------------------------------------------

import { DurableObject } from "cloudflare:workers";
import { SYNC_KINDS } from "./sync-docs";

export const REALTIME_TICKET_TTL_MS = 60_000;
// Sockets per user are bounded by their devices (MAX_SESSIONS_PER_USER
// server-side) plus open tabs; 24 is generous headroom above that and stops a
// runaway client from hoarding hibernation slots.
export const MAX_HUB_SOCKETS = 24;
// Pokes improve latency only: clients still poll for content and exam updates.
export const MAX_REALTIME_POKE_FANOUT = 64;
// Poke frames list the kinds that changed; sync has 9 kinds, so anything
// longer is a bug or abuse — clamp it.
const MAX_POKE_KINDS = 32;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Token helpers are mirrored from index.ts (they are module-private there, and
// the entry module must never be imported from below).

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = new Uint8Array(bytes);
  let str = "";
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    str += String.fromCharCode.apply(null, [...arr.subarray(i, i + chunk)]);
  }
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function unb64url(value: string): Uint8Array {
  const decoded = atob(value.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((value.length + 3) % 4));
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i += 1) bytes[i] = decoded.charCodeAt(i);
  return bytes;
}

async function hmac(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}

/** Constant-time string comparison (used for HMAC signatures). */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

export interface RealtimeTicket {
  ticket: string;
  expiresAt: number;
}

/**
 * Mint a short-lived one-way ticket the browser can hand to the WebSocket
 * upgrade (browsers cannot set an Authorization header on WS requests). Same
 * `payload.hmac` token format as session tokens, but with a `typ: "rt"` claim
 * so the two can never be confused for each other in either direction.
 */
export async function mintRealtimeTicket(
  secrets: { JWT_SECRET: string },
  sessionId: string,
  userId: string,
  opts: { ttlMs?: number } = {},
): Promise<RealtimeTicket> {
  const expiresAt = Date.now() + (opts.ttlMs ?? REALTIME_TICKET_TTL_MS);
  const payload = b64url(encoder.encode(JSON.stringify({ sub: userId, sid: sessionId, typ: "rt", exp: Math.floor(expiresAt / 1000) })));
  return { ticket: `${payload}.${await hmac(payload, secrets.JWT_SECRET)}`, expiresAt };
}

/** Verify a realtime ticket's signature, type and freshness. Does NOT check
 *  the D1 session row — callers must do that (revocation lives in D1). */
export async function verifyRealtimeTicket(secrets: { JWT_SECRET: string }, ticket: string): Promise<{ userId: string; sessionId: string } | null> {
  if (!ticket || ticket.length > 1024) return null;
  const parts = ticket.split(".");
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  if (!payload || !signature || !timingSafeEqual(signature, await hmac(payload, secrets.JWT_SECRET))) return null;
  try {
    const claims = JSON.parse(decoder.decode(unb64url(payload))) as { typ?: unknown; sub?: unknown; sid?: unknown; exp?: unknown };
    // Inverted expiry comparison: `Number(...) <= Date.now()` would accept a
    // missing/NaN exp (NaN comparisons are always false).
    if (claims?.typ !== "rt" || typeof claims.sub !== "string" || typeof claims.sid !== "string" || !(Number(claims.exp) > Date.now() / 1000)) return null;
    return { userId: claims.sub, sessionId: claims.sid };
  } catch {
    return null;
  }
}

interface SocketAttachment {
  /** Client-generated connection id used to skip the socket that caused a push. */
  conn: string;
  /** The session that opened this socket, so a revocation can close it.
   *  Rotation reassigns it to the replacement session (reassignSession). */
  sid: string;
  /** When that session expires. A socket is never poked past it: the
   *  session row is checked once at connect, so without this a socket whose
   *  session simply lapsed kept receiving pokes while the client pinged.
   *  Absent on sockets opened before this field shipped. */
  exp?: number;
}

/** Tag every socket with its session, so closeSession can find them without a scan. */
export function sessionTag(sid: string): string {
  return `sid:${sid}`;
}

/** Connection ids and session ids are opaque; anything else is treated as absent. */
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * One hub per user (`getByName(userId)` — deterministic routing). Holds the
 * user's device sockets and broadcasts poke frames; persists nothing, so it
 * never writes a storage row and hibernates for free between pokes.
 */
export class UserSyncHub extends DurableObject<Record<string, unknown>> {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    // Answer client heartbeat pings at the edge: no wake-up, no duration, no
    // billed request — the single most important free-tier optimization here.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }
    if (this.ctx.getWebSockets().length >= MAX_HUB_SOCKETS) {
      return new Response("Too many connections", { status: 429 });
    }
    const params = new URL(request.url).searchParams;
    const rawConn = params.get("conn") ?? "";
    const conn = OPAQUE_ID.test(rawConn) ? rawConn : "";
    const rawSid = params.get("sid") ?? "";
    const sid = OPAQUE_ID.test(rawSid) ? rawSid : "";
    const rawExp = Number(params.get("exp"));
    const exp = Number.isSafeInteger(rawExp) && rawExp > 0 ? rawExp : undefined;
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [conn || "anon", sid ? sessionTag(sid) : "sid:none"]);
    (pair[1] as WebSocket & { serializeAttachment(attachment: unknown): void }).serializeAttachment({ conn, sid, exp } satisfies SocketAttachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  // Heartbeat pings never reach here — setWebSocketAutoResponse handles them
  // without waking the object. Anything that DOES arrive is a protocol
  // violation (or a deliberate wake-up flood): close immediately so it can
  // never loop. Each wake is billed at the 20:1 message ratio, so this guard
  // is what caps a hostile client's burn at one twentieth of a request.
  // (An exact "ping" is tolerated as a no-op rather than closed: if the
  // auto-response pair were ever unavailable, closing would turn every
  // heartbeat into a reconnect storm.)
  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === "ping") return;
    try {
      ws.close(1008, "unexpected message");
    } catch {
      // already closing/closed
    }
  }

  /**
   * RPC: after a device pushes progress, poke every OTHER connected device.
   * `origin` is the pushing connection's id (empty/unknown → broadcast to all).
   * Sends are best-effort: a socket that errored between enumeration and send
   * must not fail the caller's sync response.
   */
  async notify(origin: string, kinds: string[]): Promise<void> {
    const safeKinds = kinds.filter((k) => (SYNC_KINDS as readonly string[]).includes(k)).slice(0, MAX_POKE_KINDS);
    if (safeKinds.length === 0) return;
    await this.broadcast(origin, { t: "sync", kinds: safeKinds });
  }

  /**
   * RPC: close every socket that belongs to one session.
   *
   * The upgrade route checks the session row once, at connect time; a socket
   * that is already open never looks at D1 again. Without this, revoking a
   * session (logout, an admin revoke, a password change) left that device's
   * socket open and receiving pokes until the client chose to close it — the
   * device was signed out and still watching the account's activity.
   */
  async closeSession(sid: string): Promise<void> {
    if (!sid) return;
    // A socket with no session id is unidentifiable: no revocation can
    // ever name it, so every session close takes it too rather than
    // sparing exactly the connection a sign-out cannot reach.
    this.closeMatching((socket) => {
      const attachment = socket.deserializeAttachment() as SocketAttachment | null;
      return !attachment?.sid || attachment.sid === sid;
    });
  }

  /** RPC: close every socket except the one belonging to `sid`. */
  async closeOthers(sid: string): Promise<void> {
    this.closeMatching((socket) => (socket.deserializeAttachment() as SocketAttachment | null)?.sid !== sid);
  }

  /**
   * RPC: move every socket from a spent session to its replacement.
   *
   * Rotation (access refresh, refresh-token rotation, password change)
   * issues a new session for the same device and keeps the socket — but the
   * attachment still named the OLD session, so a later logout, single-device
   * revoke or cap eviction, all keyed by the NEW id, missed it: a signed-out
   * device kept receiving the account's pokes. Reassigning at rotation keeps
   * the socket's identity equal to the session that currently authorizes it.
   */
  async reassignSession(fromSid: string, toSid: string, expiresAt?: number): Promise<void> {
    if (!OPAQUE_ID.test(fromSid) || !OPAQUE_ID.test(toSid) || fromSid === toSid) return;
    const exp = typeof expiresAt === "number" && Number.isSafeInteger(expiresAt) && expiresAt > 0 ? expiresAt : undefined;
    for (const socket of this.ctx.getWebSockets()) {
      try {
        const ws = socket as WebSocket & {
          deserializeAttachment<T>(): unknown;
          serializeAttachment(attachment: unknown): void;
        };
        const attachment = ws.deserializeAttachment<SocketAttachment>() as SocketAttachment | null;
        if (attachment?.sid !== fromSid) continue;
        ws.serializeAttachment({ conn: attachment.conn, sid: toSid, exp: exp ?? attachment.exp } satisfies SocketAttachment);
      } catch {
        // Unreadable attachment: close rather than keep an unidentifiable
        // socket the next revocation could not name either.
        try { (socket as WebSocket).close(1008, "session ended"); } catch { /* already closing */ }
      }
    }
  }

  /** RPC: close every socket on this hub — account deletion, a password reset
   *  applied to the whole account, an admin revoking all of a user's sessions. */
  async closeAll(): Promise<void> {
    this.closeMatching(() => true);
  }

  private closeMatching(predicate: (socket: WebSocket) => boolean): void {
    for (const socket of this.ctx.getWebSockets()) {
      let matches = false;
      try {
        matches = predicate(socket as WebSocket);
      } catch {
        // A socket with no readable attachment is closed rather than kept: an
        // unidentifiable connection is exactly what a revocation should not spare.
        matches = true;
      }
      if (!matches) continue;
      try {
        (socket as WebSocket).close(1008, "session ended");
      } catch {
        // already closing or closed
      }
    }
  }

  /** Notify a user's devices that a support thread changed. */
  async notifySupport(origin: string, threadId: string): Promise<void> {
    await this.broadcast(origin, { t: "support", threadId });
  }

  /** Notify every device that published content changed. Clients invalidate
   *  their content-version stamp and refresh manifests immediately instead of
   *  waiting for the next poll. A missed frame is backstopped by the poll. */
  async notifyContent(version: string): Promise<void> {
    await this.broadcast("", { t: "content", version });
  }

  /** Notify a user's devices that an exam changed state — grades released, or
   *  the exam was converted to a normal pack. The client treats it as a cue
   *  to re-pull /v1/exams and refresh notifications; a missed frame is
   *  backstopped by the notification poll. */
  async notifyExam(origin: string, examId: string): Promise<void> {
    await this.broadcast(origin, { t: "exam", examId });
  }

  private async broadcast(origin: string, frame: unknown): Promise<void> {
    const encoded = JSON.stringify(frame);
    const nowMs = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const attachment = (ws as WebSocket & { deserializeAttachment<T>(): unknown }).deserializeAttachment<SocketAttachment>() as SocketAttachment | null;
        // No session id: nothing can revoke this socket by name, so it
        // must not keep receiving the account's pokes. Close it here,
        // the first poke after it connected, instead of broadcasting
        // to an unidentifiable connection forever.
        if (!attachment?.sid) {
          try { ws.close(1008, "session ended"); } catch { /* already closing */ }
          continue;
        }
        // The session behind this socket has lapsed: close instead of
        // poking. Expiry has no revocation call site to close sockets from,
        // so the first poke after it is where the socket ends.
        if (attachment?.exp && attachment.exp <= nowMs) {
          try { ws.close(1008, "session ended"); } catch { /* already closing */ }
          continue;
        }
        if (origin && attachment?.conn === origin) continue;
        ws.send(encoded);
      } catch {
        // Broken/half-closed socket (or missing attachment) — the next sync
        // pull reconciles it.
      }
    }
  }
}
