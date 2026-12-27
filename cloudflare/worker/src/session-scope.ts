/**
 * Which batch a session stands in when it is minted.
 *
 * The scope of a request comes from three places, and this is the first one for
 * anyone signed in: `sessions.active_cohort_id`. A session is minted knowing
 * which batch it is for, and every request that carries it inherits that batch
 * without naming it again — the path prefix (`/c/<batch>/…`) exists for content
 * URLs and for switching, not because an account has to repeat itself.
 *
 * The rule, in order:
 *
 *   1. Their PRIMARY live membership. Since 0059 a student may hold several
 *      (their batch plus group cohorts an admin checked for them); a fresh
 *      session lands at home — the primary — and the student switches from
 *      there. The preference order is the primary flag, then the oldest
 *      membership, so the answer never depends on row order.
 *   2. Otherwise nothing — which is only legal for someone who answers to the
 *      whole instance (a live global `staff_grants` row). The schema states that
 *      rule in a trigger; this module decides which of the two cases holds.
 *
 * A user with no membership and no global grant is REFUSED at login rather than
 * given a session that can read nothing. An instance admin can fix a missing
 * membership; a session that silently answers 403 on every route cannot be
 * diagnosed by the person holding it.
 */

export type SessionCohort =
  | { cohortId: string; why: "membership" }
  | { cohortId: null; why: "global" }
  | { cohortId: null; why: "none" };

/** Thrown when a login cannot be given a batch. Mapped to a 403 with
 *  `no_membership` at the top of the Worker, never to a 500. */
export class SessionScopeRefused extends Error {
  readonly code = "no_membership" as const;
  constructor() {
    super("This account is not in a batch yet");
    this.name = "SessionScopeRefused";
  }
}

export async function resolveSessionCohort(db: D1Database, userId: string): Promise<SessionCohort> {
  // One statement, not a two-statement batch: the primary membership
  // and the global-grant probe are two scalar answers about the same
  // account, and this runs on every session mint. Precedence is
  // unchanged — a live membership wins over a global grant, exactly
  // as reading the batch in order did.
  const row = await db
    .prepare(
      `SELECT (SELECT cohort_id FROM user_cohorts
                WHERE user_id = ? AND left_at IS NULL
                ORDER BY is_primary DESC, joined_at, cohort_id LIMIT 1) AS cohort_id,
              EXISTS (SELECT 1 FROM staff_grants
                       WHERE user_id = ? AND cohort_id IS NULL AND revoked_at IS NULL) AS is_global`,
    )
    .bind(userId, userId)
    .first<{ cohort_id: string | null; is_global: number }>();
  if (row?.cohort_id) return { cohortId: String(row.cohort_id), why: "membership" };
  if (Number(row?.is_global ?? 0) === 1) return { cohortId: null, why: "global" };
  return { cohortId: null, why: "none" };
}
