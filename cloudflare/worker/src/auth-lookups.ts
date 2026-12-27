/**
 * Sign-in lookups, one statement each.
 *
 * Four sign-in paths each paid two sequential D1 statements where one
 * carries the answer (efficiency 112): the Google invite gate asked
 * "identity?" and then "email?", the OAuth callback read its state row
 * and then deleted it, the handoff consume read the ticket and then
 * its user, and a login-code verify stamped the address verified and
 * then re-read the user it had just updated. Each fold keeps the same
 * answers, refusals and fallbacks; the statement counts are pinned at
 * the D1 boundary in efficiency-auth-lookups.test.ts.
 */

import type { UserRow } from "./env";

/**
 * Whether a Google sign-in lands on an existing account — by linked
 * identity or by email. The invite gate only applies to the creation
 * case: someone already inside the instance signs in as they always
 * did. One statement; the identity-then-email order only ever mattered
 * as a short-circuit, and the boolean is the same either way.
 */
export async function googleAccountExists(
  db: D1Database,
  claims: { sub: string; email?: string | null },
): Promise<boolean> {
  const row = await db.prepare(
    `SELECT EXISTS(SELECT 1 FROM auth_identities WHERE provider = 'google' AND provider_subject = ?)
         OR EXISTS(SELECT 1 FROM users WHERE email = ? COLLATE NOCASE) AS found`,
  ).bind(claims.sub, String(claims.email || "").toLowerCase()).first<{ found: number }>();
  return !!row?.found;
}

/**
 * Spend an OAuth state row and answer with it, in one statement. The
 * callback used to SELECT the row and then DELETE it — two statements,
 * and a replayed callback racing the first could read the same state
 * before either delete landed. DELETE ... RETURNING spends it
 * atomically: exactly one caller gets the row. An expired or unknown
 * state answers null and, as before, is left for the cron prune.
 */
export async function spendOauthState(
  db: D1Database,
  state: string,
  nowMs: number,
): Promise<any | null> {
  return await db.prepare(
    "DELETE FROM oauth_states WHERE state = ? AND expires_at > ? RETURNING *",
  ).bind(state, nowMs).first<any>() ?? null;
}

/**
 * The user a sign-in handoff ticket belongs to, with the ticket's id
 * for the spend that follows session issuance. One JOIN statement; a
 * missing, spent or expired ticket and a deleted user all answer
 * null, exactly the refusals the two reads produced. The ticket is
 * NOT spent here — issuance still happens first, so a transient
 * failure leaves the ticket retryable.
 */
export async function readHandoffUser(
  db: D1Database,
  ticketHash: string,
  nowMs: number,
): Promise<{ handoffId: string; user: UserRow } | null> {
  const row = await db.prepare(
    `SELECT h.id AS handoff_id, u.* FROM auth_handoffs h
       JOIN users u ON u.id = h.user_id
      WHERE h.ticket_hash = ? AND h.used_at IS NULL AND h.expires_at > ?`,
  ).bind(ticketHash, nowMs).first<any>();
  if (!row) return null;
  const { handoff_id: handoffId, ...user } = row;
  return { handoffId, user: user as UserRow };
}

/**
 * Stamp an address verified (keeping an earlier stamp) and answer
 * with the fresh user row, in one statement. Completing a login code
 * proves the mailbox, which is the same thing a Google link proves.
 * A failed stamp falls back to the re-read the route always did, and
 * then to the row the caller already holds — verification stamping
 * must never block the sign-in it follows.
 */
export async function markEmailVerified(
  db: D1Database,
  user: UserRow,
  nowMs: number,
): Promise<UserRow> {
  try {
    const fresh = await db.prepare(
      "UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ? RETURNING *",
    ).bind(nowMs, user.id).first<UserRow>();
    return fresh ?? user;
  } catch {
    return await db.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first<UserRow>() ?? user;
  }
}
