/**
 * Minting a device's refresh token under the per-user cap.
 *
 * The mint used to read every live token the user held (up to the
 * twelve-device cap, oldest first), then batch the evictions for any
 * overflow beside the insert: two sequential D1 round-trips and
 * 1 + overflow + 1 statements on every login and every refresh-token
 * rotation, even though the usual case — room under the cap, nothing
 * to evict — needs neither the list nor the second trip.
 *
 * The cap is now decided inside the inserting statement, the same
 * shape `issueSession` already uses for sessions: one statement when
 * there is room. Only a refusal pays the old path — read the live
 * ids, evict the oldest overflow, insert — which is also where a
 * deletion-refused mint lands, so the evictions keep their deletion
 * guard and a deleting account still mints nothing and loses no
 * token on its way to being refused. A database that predates the
 * deletion-intent table (0022) retries unguarded, as before.
 *
 * Returns false only when the mint was refused (the account is being
 * deleted); the caller maps that to its refusal error. Statement and
 * row counts are pinned at the D1 boundary in efficiency-134.test.ts.
 */

import { deletionGuardSql, deletionIntentTableMissing } from "./mcp/auth";

export interface RefreshTokenMint {
  /** Row id for the new token. */
  id: string;
  userId: string;
  tokenHash: string;
  sessionId: string | null;
  expiresAt: number;
  nowMs: number;
  userAgent: string | null;
  /** Live tokens one user may hold; past it the oldest are evicted. */
  cap: number;
  /** Rotation family this token belongs to (reuse detection). A fresh
   *  sign-in starts a family named by its own row id; rotation inherits
   *  the spent token's family. Absent keeps the pre-family insert. */
  familyId?: string;
}

export async function mintRefreshToken(db: D1Database, mint: RefreshTokenMint): Promise<boolean> {
  const { id, userId, tokenHash, sessionId, expiresAt, nowMs, userAgent, cap, familyId } = mint;
  // Room under the cap, decided in the insert itself. The count reads
  // the same live rows the old pre-read listed; what it does not do
  // is return them, or hold the insert behind a second round-trip.
  // A database that predates migration 0081 has no family_id column:
  // the mint retries without it (reuse detection simply stays off until
  // the migration lands) rather than refusing every sign-in.
  let family = familyId !== undefined;
  const familyColumnMissing = (error: unknown) => /no such column:[^\n]*family_id|has no column named family_id/i.test(String((error as { message?: string })?.message ?? error));
  const insertCapped = (guard: boolean) => db.prepare(
    family
      ? `INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, family_id, expires_at, created_at, revoked_at, user_agent, last_used_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
     WHERE (SELECT COUNT(*) FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?) < ?${guard ? deletionGuardSql("?") : ""}`
      : `INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, expires_at, created_at, revoked_at, user_agent, last_used_at)
     SELECT ?, ?, ?, ?, ?, ?, NULL, ?, ?
     WHERE (SELECT COUNT(*) FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?) < ?${guard ? deletionGuardSql("?") : ""}`,
  ).bind(...[
    id, userId, tokenHash, sessionId, ...(family ? [familyId] : []), expiresAt, nowMs, userAgent, nowMs, userId, nowMs, cap,
    ...(guard ? [userId] : []),
  ]).run();
  let guard = true;
  let inserted;
  try {
    inserted = await insertCapped(true);
  } catch (error) {
    if (family && familyColumnMissing(error)) {
      family = false;
      try { inserted = await insertCapped(true); }
      catch (retryError) {
        if (!deletionIntentTableMissing(retryError)) throw retryError;
        guard = false;
        inserted = await insertCapped(false);
      }
    } else if (!deletionIntentTableMissing(error)) throw error;
    else {
      guard = false;
      inserted = await insertCapped(false);
    }
  }
  if (Number(inserted.meta?.changes ?? 0) > 0) return true;

  // Refused: the cap is full, or a deletion is in flight. The old
  // path answers both — list the live tokens oldest first, evict
  // exactly the overflow, and insert beside the evictions in one
  // batch. Under a deletion every statement's guard refuses, so
  // nothing is evicted and nothing mints, exactly as the batch
  // behaved when it ran first. With room to spare (a concurrent
  // revoke freed a slot after the capped insert counted) there is
  // no overflow to evict and the plain insert lands.
  const active = await db.prepare(
    "SELECT id, session_id FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at ASC",
  ).bind(userId, nowMs).all<{ id: string; session_id: string | null }>();
  const rows = active.results ?? [];
  const overflow = rows.length - (cap - 1);
  const batch: D1PreparedStatement[] = [];
  // The evicted devices' access sessions die with their refresh
  // tokens, in one statement ahead of the evictions: revoking only
  // the refresh path left the bound bearer answering for its full
  // TTL after the cap pushed the device out. Only when an evicted
  // token actually names a session, so the common eviction shape
  // (and a database whose tokens predate the binding) pays nothing.
  const evictedSessionIds = rows.slice(0, Math.max(overflow, 0))
    .map((row) => row.session_id).filter((sid): sid is string => !!sid);
  if (evictedSessionIds.length > 0) {
    batch.push(db.prepare(
      `UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL AND id IN (${evictedSessionIds.map(() => "?").join(", ")})${guard ? deletionGuardSql("?") : ""}`,
    ).bind(...(guard ? [nowMs, ...evictedSessionIds, userId] : [nowMs, ...evictedSessionIds])));
  }
  for (let i = 0; i < overflow; i++) {
    batch.push(db.prepare(`UPDATE refresh_tokens SET revoked_at = ? WHERE id = ?${guard ? deletionGuardSql("?") : ""}`)
      .bind(...(guard ? [nowMs, rows[i].id, userId] : [nowMs, rows[i].id])));
  }
  batch.push(
    db.prepare(
      family
        ? `INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, family_id, expires_at, created_at, revoked_at, user_agent, last_used_at) SELECT ?, ?, ?, ?, ?, ?, ?, NULL, ?, ? WHERE 1 = 1${guard ? deletionGuardSql("?") : ""}`
        : `INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, expires_at, created_at, revoked_at, user_agent, last_used_at) SELECT ?, ?, ?, ?, ?, ?, NULL, ?, ? WHERE 1 = 1${guard ? deletionGuardSql("?") : ""}`,
    ).bind(...[
      id, userId, tokenHash, sessionId, ...(family ? [familyId] : []), expiresAt, nowMs, userAgent, nowMs,
      ...(guard ? [userId] : []),
    ]),
  );
  const results = await db.batch(batch);
  return Number(results[results.length - 1]?.meta?.changes ?? 0) > 0;
}
