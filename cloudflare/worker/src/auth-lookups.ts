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
 *
 * Efficiency 114 adds three more: the Google username probe asked
 * "taken?" once per candidate (up to fifty sequential statements),
 * the email-verify confirm read its token and then the account's
 * current address, and a profile save re-read the row it had just
 * updated. Counts pinned in efficiency-114.test.ts.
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
 * NOT spent here — the caller CAS-spends it before minting (and
 * un-spends on a mint failure, so a transient failure stays
 * retryable).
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
 * with the fresh user row, in one statement. The caller decides
 * whether mailbox proof alone may stamp: it must not while the
 * account holds a password set before that proof, or a
 * pre-registered account's attacker-chosen password would be
 * activated by the mailbox owner's code sign-in (round 8). A failed
 * stamp falls back to the re-read the route always did, and then to
 * the row the caller already holds — verification stamping must
 * never block the sign-in it follows.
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

/**
 * The first free username derived from a Google address: the local
 * part, then `-1`, `-2`, … The probe used to ask "taken?" once per
 * candidate, sequentially — a common local part on a busy instance
 * paid a statement per collision, up to fifty. Candidates are now
 * checked ten at a time in one `IN (…)` statement, so the usual
 * no-collision and shallow-collision cases answer in one statement
 * (the same count as before when nothing collided, without probing
 * all fifty names), twenty-five collisions answer in three instead
 * of twenty-six, and the all-taken fallback is reached in five
 * instead of fifty. The candidate sequence and the fallback are
 * unchanged; `username` carries COLLATE NOCASE, so the IN list
 * matches case-insensitively exactly as the per-candidate probe did.
 */
export async function availableGoogleUsername(
  db: D1Database,
  email: string,
  fallback: () => string,
): Promise<string> {
  const seed = (email.split("@")[0].toLowerCase().replace(/[^a-z0-9_.-]/g, "-").replace(/^-+|-+$/g, "") || "google-user").slice(0, 26);
  const candidates = Array.from({ length: 50 }, (_, suffix) =>
    suffix ? `${seed.slice(0, 32 - String(suffix).length - 1)}-${suffix}` : seed);
  for (let start = 0; start < candidates.length; start += 10) {
    const chunk = candidates.slice(start, start + 10);
    const rows = await db.prepare(
      `SELECT username FROM users WHERE username IN (${chunk.map(() => "?").join(", ")})`,
    ).bind(...chunk).all<{ username: string }>();
    const taken = new Set((rows.results ?? []).map((row) => row.username.toLowerCase()));
    const free = chunk.find((candidate) => !taken.has(candidate));
    if (free) return free;
  }
  return fallback();
}

/**
 * A live email-verify token with the account's CURRENT address, in
 * one statement. The confirm route read the token and then the user
 * to check the link was issued for the address the account still
 * holds; one LEFT JOIN answers both, and a deleted account answers
 * `current_email: null` — the same "different address" refusal the
 * second read produced. An unknown, spent or expired token answers
 * null, as before. The account's password state rides along: the
 * confirm route must know whether a password set before mailbox
 * proof would be activated by the stamp (round 8).
 */
export async function readEmailVerifyToken(
  db: D1Database,
  tokenHash: string,
  nowMs: number,
): Promise<{
  id: string; user_id: string; email: string | null; current_email: string | null;
  has_password: number | null; email_verified_at: number | null;
  password_hash: string | null; password_salt: string | null;
} | null> {
  return await db.prepare(
    `SELECT t.id, t.user_id, t.email, u.email AS current_email,
            u.has_password, u.email_verified_at, u.password_hash, u.password_salt
       FROM email_verify_tokens t
       LEFT JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ? AND t.used_at IS NULL AND t.expires_at > ?`,
  ).bind(tokenHash, nowMs).first<any>() ?? null;
}

/**
 * Save a profile edit and answer with the fresh user row, in one
 * statement. The route updated the row and then re-read it for the
 * account payload; UPDATE … RETURNING carries the same row (and the
 * caller's own write, not a concurrent edit that landed between).
 * A duplicate address still throws for the caller's 409.
 *
 * Guarded on the snapshot the save was computed from (rounds 119):
 * absent fields were filled from that row, so a bare `WHERE id = ?`
 * let a stale save overwrite an edit that landed in between — a
 * name-only save racing an address move restored the old address and
 * its verified stamp, undoing the move with no proof. The snapshot
 * fields (not updated_at alone) are the guard, so a race inside the
 * same millisecond is still caught; IS keeps NULL email/verification
 * comparable. A row that moved (or vanished) answers null and the
 * caller refuses, writing nothing else.
 */
export async function updateAccountProfile(
  db: D1Database,
  input: {
    userId: string;
    displayName: string;
    email: string | null;
    emailVerifiedAt: number | null;
    nowMs: number;
    expected: {
      displayName: string;
      email: string | null;
      emailVerifiedAt: number | null;
      updatedAt: number | null;
    };
  },
): Promise<UserRow | null> {
  return await db.prepare(
    `UPDATE users SET display_name = ?, email = ?, email_verified_at = ?, updated_at = ?
      WHERE id = ? AND display_name IS ? AND email IS ? AND email_verified_at IS ? AND updated_at IS ?
      RETURNING *`,
  ).bind(
    input.displayName, input.email, input.emailVerifiedAt, input.nowMs, input.userId,
    input.expected.displayName, input.expected.email,
    input.expected.emailVerifiedAt, input.expected.updatedAt,
  ).first<UserRow>() ?? null;
}
