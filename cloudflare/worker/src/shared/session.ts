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
import { effectiveRole, isMissingScopeTable, parseScopes } from "../roles";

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
  // One read, and it carries the scope rows: the effective role is derived from
  // `users.role` plus `user_scopes`, and deriving it here means every gate below
  // keeps reading `session.user.role` while a revoked scope takes effect on the
  // very next request - there is no session-lifetime copy of the grants.
  //
  // The scope subquery is the one part that depends on migration 0042. A Worker
  // deployed before the migration would otherwise 500 on every authenticated
  // request, so a failed read retries without it and treats the user as having
  // no scopes; the table is the only thing that is missing.
  const sessionSql = (withScopes: boolean) =>
    "SELECT s.id as _sid, s.last_seen_at as _last_seen, " +
    (withScopes ? "(SELECT group_concat(scope) FROM user_scopes WHERE user_id = u.id) AS _scopes, " : "") +
    "u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?";
  const tokenHash = await sha256(token);
  let row: Record<string, unknown> | null;
  try {
    row = await env.DB.prepare(sessionSql(true)).bind(claims.sid, tokenHash, now()).first<Record<string, unknown>>();
  } catch (error) {
    // Only the missing table is expected here (migration 0042 has not run, or
    // this is a test schema built by hand). Anything else is a database failure
    // and must not be read as "this account has no scopes": that would demote a
    // content admin for one request and be debugged in the wrong file.
    if (!isMissingScopeTable(error)) throw error;
    row = await env.DB.prepare(sessionSql(false)).bind(claims.sid, tokenHash, now()).first<Record<string, unknown>>();
  }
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
  const { _sid, _last_seen, _scopes, ...userFields } = row as Record<string, unknown> & { _scopes?: unknown };
  const role = effectiveRole(userFields.role as string | undefined, parseScopes(_scopes));
  return { sessionId: claims.sid, user: { ...userFields, role } as unknown as UserRow };
}
