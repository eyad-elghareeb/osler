/**
 * Session identity: the bearer check every authenticated route runs first.
 *
 * Below every seam because all of them need it - the fetch handler, the admin
 * router, the content routes and the analytics ingest. It is also what the
 * content-access check calls, so moving analytics or content without this would
 * have dragged a second copy of the session check into another module.
 *
 * Imports `../env` and `../core` only.
 */
import type { Env, SessionRow, UserRow } from "../env";
import { decoder, hmac, now, sha256, timingSafeEqual, unb64url } from "../core";

export const SESSION_BEAT_INTERVAL_MS = 5 * 60 * 1000;

export function writeSessionHeartbeat(db: D1Database, sessionId: string, at: number): Promise<D1Result> {
  return db.prepare(
    `UPDATE sessions SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL AND expires_at > ?
     AND (last_seen_at IS NULL OR last_seen_at < ?)`,
  ).bind(at, sessionId, at, at - SESSION_BEAT_INTERVAL_MS).run();
}

export async function requireUser(request: Request, env: Env, ctx?: ExecutionContext): Promise<SessionRow | null> {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token || !env.JWT_SECRET) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature || !timingSafeEqual(signature, await hmac(payload, env.JWT_SECRET))) return null;
  let claims: any;
  try { claims = JSON.parse(decoder.decode(unb64url(payload))); } catch { return null; }
  if (!claims?.sub || !claims?.sid || Number(claims.exp) * 1000 <= now()) return null;
  const row = await env.DB.prepare("SELECT s.id as _sid, s.last_seen_at as _last_seen, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?")
    .bind(claims.sid, await sha256(token), now()).first<Record<string, unknown>>();
  if (!row) return null;
  // Throttled "last seen" heartbeat backing the session/device manager.
  // Advisory only, so it rides `waitUntil` instead of the critical path — a
  // D1 write the response never needed to wait for. A beat lost to a dying
  // isolate only leaves last_seen_at stale until the next request, which
  // re-triggers it; without a context (tests, internal callers) it awaits as
  // before.
  //
  // The interval is SESSION_BEAT_INTERVAL_MS and it is a D1 row-write budget
  // decision, not a freshness one. Every authenticated request costs at most
  // one UPDATE, so the daily write count is bounded by
  // (sessions × 86,400 / interval) — at one minute, 200 students studying 8h
  // spent ~59,000 rows/day on this alone, more than all of analytics, and D1's
  // 100,000 rows/day is ACCOUNT-WIDE (and hard-fails queries since 2026-09-01
  // rather than degrading). Nothing reads this column at minute resolution: the
  // device manager renders it as a human "last active" time and orders devices
  // by it, and the token-refresh path that extends `expires_at` never consults
  // it. Five minutes keeps that UI honest and cuts the write 5x.
  const lastSeen = Number(row._last_seen ?? 0);
  const at = now();
  if (!lastSeen || at - lastSeen > SESSION_BEAT_INTERVAL_MS) {
    const beat = writeSessionHeartbeat(env.DB, claims.sid, at);
    if (ctx) ctx.waitUntil(beat.catch(() => undefined));
    else await beat;
  }
  const { _sid, _last_seen, ...userFields } = row;
  return { sessionId: claims.sid, user: userFields as unknown as UserRow };
}
