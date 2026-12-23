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

/** A schema that predates `sessions.active_cohort_id`. Narrow on purpose: any
 *  other "no such column" is a real failure and must not be swallowed. */
function isMissingActiveCohort(error: unknown): boolean {
  return /no such column: s\.active_cohort_id|no such column: active_cohort_id/i.test(String((error as { message?: string })?.message ?? error));
}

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
  // Two optional columns ride this read, and each degrades on its own: a Worker
  // deployed before `sessions.active_cohort_id` or before `user_scopes` exists
  // must still answer, and losing one must not cost the other. They are tracked
  // separately for that reason — dropping both because one is missing would
  // demote a content admin (no `_scopes`) or send a reader to the wrong batch
  // (no active cohort), and either would be debugged in the wrong file.
  const sessionSql = (withScopes: boolean, withActiveCohort: boolean) =>
    "SELECT s.id as _sid, s.last_seen_at as _last_seen, " +
    (withActiveCohort ? "s.active_cohort_id AS active_cohort_id, " : "") +
    (withScopes ? "(SELECT group_concat(scope) FROM user_scopes WHERE user_id = u.id) AS _scopes, " : "") +
    "u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?";
  const tokenHash = await sha256(token);
  let row: Record<string, unknown> | null = null;
  let withScopes = true;
  let withActiveCohort = true;
  for (;;) {
    try {
      row = await env.DB.prepare(sessionSql(withScopes, withActiveCohort)).bind(claims.sid, tokenHash, now()).first<Record<string, unknown>>();
      break;
    } catch (error) {
      // Only a missing column or table is expected here (the migration has not
      // run, or this is a test schema built by hand). Anything else is a
      // database failure and must not be read as "this account has no scopes":
      // that would demote a content admin for one request.
      if (withScopes && isMissingScopeTable(error)) { withScopes = false; continue; }
      if (withActiveCohort && isMissingActiveCohort(error)) { withActiveCohort = false; continue; }
      throw error;
    }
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
  const { _sid, _last_seen, _scopes, active_cohort_id, ...userFields } = row as Record<string, unknown> & { _scopes?: unknown };
  const role = effectiveRole(userFields.role as string | undefined, parseScopes(_scopes));
  return {
    sessionId: claims.sid,
    // The batch this session is working in. `users.cohort_id` is the account's
    // home batch and does not move when a reader switches; this does, which is
    // why every per-batch decision reads this one.
    activeCohortId: typeof active_cohort_id === "string" && active_cohort_id ? active_cohort_id : null,
    user: { ...userFields, role } as unknown as UserRow,
  };
}
