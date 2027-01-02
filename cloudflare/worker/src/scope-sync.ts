/**
 * Keeping the scope rows in step with the legacy mirrors.
 *
 * The seam resolves a reader from `user_cohorts` + `staff_grants`
 * (request-scope.ts), but the write paths that predate it still speak the
 * old chain's language: registration stamps `users.cohort_id`, the admin
 * panel moves that column and writes `users.role` / `user_scopes`. Left
 * alone, an account created after the seam landed would hold a cohort
 * column and no membership, and its first login would be refused
 * `no_membership` — the exact failure session-scope.ts exists to surface
 * early. So every legacy write that decides a batch or a tier also writes
 * the scope row, here, in one place both panels and both signup doors
 * share.
 *
 * A database that has not applied 0044 has none of these tables. That is
 * the one failure swallowed: the legacy write already landed, and the
 * migration's backfill will derive the scope rows from it. Any other
 * error is the caller's to see — a silently unscoped account is worse
 * than a failed admin edit.
 */

import { normalizeCohortId } from "./cohort-context";

function isMissingScopeTables(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /no such table:\s*(cohorts|user_cohorts|staff_grants|semesters|user_semesters)\b/i.test(message);
}

async function bestEffortOnMissingTables(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (!isMissingScopeTables(error)) throw error;
  }
}

/** The batch a legacy cohort value names, or the default batch. 'shared'
 *  is the reserved instance cohort, never a membership. */
export function membershipCohort(raw: string | null | undefined): string {
  const id = normalizeCohortId(typeof raw === "string" ? raw.trim() : raw);
  return id && id !== "shared" ? id : "default";
}

async function ensureCohortRow(db: D1Database, cohortId: string, nowMs: number): Promise<void> {
  await db
    .prepare(
      "INSERT OR IGNORE INTO cohorts (id, label, kind, listed, guest_open, created_at, updated_at) VALUES (?, ?, 'batch', 1, 1, ?, ?)",
    )
    .bind(cohortId, cohortId, nowMs, nowMs)
    .run();
}

/**
 * The primary membership, in the named batch — and ONLY the primary.
 *
 * Since 0059 a student may hold several live memberships (their batch plus
 * group cohorts an admin checked for them, MRCP being the shape). The
 * legacy writes that call this — registration, an invite, the admin panel's
 * cohort column — name the PRIMARY batch, so this moves the primary flag
 * and nothing else: closing the other rows here would let a routine role
 * edit silently strip a student's MRCP access. Removing a membership is
 * the checklist's job (`setMemberships` below), never a side effect.
 *
 * Sessions standing in the OLD primary follow to the new one (they were
 * minted reading that batch as "home"); a session the student deliberately
 * switched into a group cohort stays where they put it.
 */
export async function syncMembership(
  db: D1Database,
  input: { userId: string; cohortId: string | null | undefined; source: "manual" | "invite" | "self"; grantedBy?: string | null; nowMs: number },
): Promise<void> {
  const cohortId = membershipCohort(input.cohortId);
  await bestEffortOnMissingTables(async () => {
    await ensureCohortRow(db, cohortId, input.nowMs);
    // Which cohort is home right now, read before the flag moves: sessions
    // standing there follow the primary, sessions switched into a group
    // cohort stay. The membership upsert must land BEFORE the session
    // update — the fresh chain's trigger refuses a session pointing at a
    // cohort that is not yet a live membership.
    const previous = await db
      .prepare("SELECT cohort_id FROM user_cohorts WHERE user_id = ? AND left_at IS NULL AND is_primary = 1 LIMIT 1")
      .bind(input.userId)
      .first<{ cohort_id: string }>()
      .catch(() => null);
    const statements = [
      db
        .prepare("UPDATE user_cohorts SET is_primary = 0 WHERE user_id = ? AND left_at IS NULL AND cohort_id <> ?")
        .bind(input.userId, cohortId),
      db
        .prepare(
          `INSERT INTO user_cohorts (user_id, cohort_id, role, is_primary, source, joined_at, granted_by)
           VALUES (?, ?, 'student', 1, ?, ?, ?)
           ON CONFLICT(user_id, cohort_id) DO UPDATE SET left_at = NULL, is_primary = 1`,
        )
        .bind(input.userId, cohortId, input.source, input.nowMs, input.grantedBy ?? null),
    ];
    if (previous?.cohort_id && previous.cohort_id !== cohortId) {
      statements.push(
        db
          .prepare("UPDATE sessions SET active_cohort_id = ? WHERE user_id = ? AND revoked_at IS NULL AND active_cohort_id = ?")
          .bind(cohortId, input.userId, previous.cohort_id),
      );
    }
    await db.batch(statements);
    if (previous?.cohort_id && previous.cohort_id !== cohortId) {
      // The home semester pointer belongs to the primary cohort: a move
      // that left it naming the old batch's semester made every reader
      // that trusts it (the switcher's home, the seam's fallback) point
      // across the wall. Repoint it at the new primary membership's own
      // semester (or NULL), and clear a switched-to session semester
      // that no longer belongs to the session's cohort. Both columns
      // are younger than some databases; missing means nothing to fix.
      await db
        .prepare(
          `UPDATE users SET semester_id = (
             SELECT uc.semester_id FROM user_cohorts uc
              WHERE uc.user_id = users.id AND uc.cohort_id = ? AND uc.left_at IS NULL
           ), updated_at = ?
            WHERE id = ?`,
        )
        .bind(cohortId, input.nowMs, input.userId)
        .run()
        .catch((error) => {
          if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
        });
      await db
        .prepare(
          `UPDATE sessions SET active_semester_id = NULL
            WHERE user_id = ? AND revoked_at IS NULL AND active_semester_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM semesters s WHERE s.id = sessions.active_semester_id AND s.cohort_id = sessions.active_cohort_id)`,
        )
        .bind(input.userId)
        .run()
        .catch((error) => {
          if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
        });
    }
  });
}

/**
 * Set a student's live memberships to exactly the admin's checklist.
 *
 * The caller validated the set (`planMembershipChecklist`: known, active,
 * primary inside the set, never `shared`). This writes it in one batch:
 * unchecked rows close with `left_at` (history — attempts, cards and scores
 * in that cohort stay, access ends), checked rows open or reopen keeping
 * their role, exactly one primary, and the legacy mirror
 * (`users.cohort_id`) follows the primary. Sessions standing in a removed
 * cohort land on the primary rather than pointing at a closed membership
 * (the fresh chain's trigger would refuse the close otherwise); sessions
 * anywhere else are untouched, so an admin edit does not yank a student
 * out of the cohort they are studying in.
 *
 * `users.semester_id` is the primary cohort's semester pointer: when the
 * primary changes or its semester's cohort was unchecked, it is repointed
 * at the primary membership's own semester (or NULL) so it never names a
 * semester of a cohort the student just left.
 */
export async function setMemberships(
  db: D1Database,
  input: { userId: string; cohortIds: string[]; primaryId: string; grantedBy?: string | null; nowMs: number },
): Promise<void> {
  const { userId, cohortIds, primaryId, nowMs } = input;
  const placeholders = cohortIds.map(() => "?").join(", ");
  // Which cohort is home right now, read before the flag moves: a
  // primary change repoints the home semester below, while a checklist
  // edit that keeps the primary leaves the pointer exactly as it was.
  const previousPrimary = await db
    .prepare("SELECT cohort_id FROM user_cohorts WHERE user_id = ? AND left_at IS NULL AND is_primary = 1 LIMIT 1")
    .bind(userId)
    .first<{ cohort_id: string }>()
    .catch(() => null);
  // Order is load-bearing (fresh-chain triggers + one_primary):
  // demote, upsert the checked set, repoint sessions out of removed
  // cohorts onto the now-live primary, then close the unchecked rows.
  await db.batch([
    db
      .prepare("UPDATE user_cohorts SET is_primary = 0 WHERE user_id = ? AND left_at IS NULL AND cohort_id <> ?")
      .bind(userId, primaryId),
    ...cohortIds.map((cohortId) =>
      db
        .prepare(
          `INSERT INTO user_cohorts (user_id, cohort_id, role, is_primary, source, joined_at, granted_by)
           VALUES (?, ?, 'student', ?, 'manual', ?, ?)
           ON CONFLICT(user_id, cohort_id) DO UPDATE SET left_at = NULL, is_primary = excluded.is_primary`,
        )
        .bind(userId, cohortId, cohortId === primaryId ? 1 : 0, nowMs, input.grantedBy ?? null),
    ),
    db
      .prepare(
        `UPDATE sessions SET active_cohort_id = ?
          WHERE user_id = ? AND revoked_at IS NULL AND active_cohort_id IS NOT NULL
            AND active_cohort_id NOT IN (${placeholders})`,
      )
      .bind(primaryId, userId, ...cohortIds),
    db
      .prepare(
        `UPDATE user_cohorts SET left_at = ?, is_primary = 0
          WHERE user_id = ? AND left_at IS NULL AND cohort_id NOT IN (${placeholders})`,
      )
      .bind(nowMs, userId, ...cohortIds),
  ]);
  // The legacy mirror follows the primary where the column exists (the
  // upgraded chain); the fresh chain has no users.cohort_id at all.
  await db
    .prepare("UPDATE users SET cohort_id = ?, updated_at = ? WHERE id = ?")
    .bind(primaryId, nowMs, userId)
    .run()
    .catch((error) => {
      if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
    });
  // Sessions repointed out of a removed cohort must not keep that
  // cohort's switched-to semester (the seam would fall back anyway;
  // clearing keeps the stored pointer truthful). Pre-0070: no column.
  await db
    .prepare(
      `UPDATE sessions SET active_semester_id = NULL
        WHERE user_id = ? AND revoked_at IS NULL AND active_semester_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM semesters s WHERE s.id = sessions.active_semester_id AND s.cohort_id = sessions.active_cohort_id)`,
    )
    .bind(userId)
    .run()
    .catch((error) => {
      if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
    });
  // The semester pointer, after the memberships land. `users.semester_id`
  // is the PRIMARY cohort's semester, so when the primary moved it is
  // repointed at the new primary membership's own semester (or NULL) —
  // keeping the old batch checked must not leave the home pointer naming
  // that batch's semester. When the primary stayed, the pointer is only
  // repaired if it names a cohort that was unchecked. Best-effort on the
  // per-membership column: a pre-0059 legacy database has nowhere to read
  // the primary's semester from.
  const primaryMoved = !!previousPrimary?.cohort_id && previousPrimary.cohort_id !== primaryId;
  try {
    await db
      .prepare(
        `UPDATE users SET semester_id = (
           SELECT uc.semester_id FROM user_cohorts uc
            WHERE uc.user_id = users.id AND uc.cohort_id = ? AND uc.left_at IS NULL
         ), updated_at = ?
          WHERE id = ?${primaryMoved ? "" : ` AND semester_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM semesters s JOIN user_cohorts uc ON uc.cohort_id = s.cohort_id
               WHERE s.id = users.semester_id AND uc.user_id = users.id AND uc.left_at IS NULL
            )`}`,
      )
      .bind(primaryId, nowMs, userId)
      .run();
  } catch (error) {
    if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
  }
}

/**
 * The staff grant a legacy tier means, with the reach it always had:
 * `admin` is instance-wide, `content_admin` was global because the old
 * chain had nowhere to bind it to a batch, and `student` revokes both.
 * Only the global rows this sync owns are touched — a batch-scoped grant
 * an admin made deliberately is not a legacy mirror and survives a role
 * edit here.
 */
export async function syncStaffGrant(
  db: D1Database,
  input: { userId: string; role: string; grantedBy?: string | null; nowMs: number },
): Promise<void> {
  const wanted = input.role === "admin" ? "instance_admin" : input.role === "content_admin" ? "content_admin" : null;
  await bestEffortOnMissingTables(async () => {
    await db
      .prepare(
        "UPDATE staff_grants SET revoked_at = ?, revoked_by = ? WHERE user_id = ? AND cohort_id IS NULL AND revoked_at IS NULL AND role <> ?",
      )
      .bind(input.nowMs, input.grantedBy ?? null, input.userId, wanted ?? "")
      .run();
    if (!wanted) return;
    await db
      .prepare(
        `INSERT INTO staff_grants (id, user_id, cohort_id, role, granted_by, granted_at, note)
         SELECT ?, ?, NULL, ?, ?, ?, 'synced from the legacy role tier'
         WHERE NOT EXISTS (
           SELECT 1 FROM staff_grants
           WHERE user_id = ? AND cohort_id IS NULL AND role = ? AND revoked_at IS NULL
         )`,
      )
      .bind(`sync-${input.userId}-${wanted}-${input.nowMs}`, input.userId, wanted, input.grantedBy ?? null, input.nowMs, input.userId, wanted)
      .run();
  });
}

/**
 * The legacy mirror of a global grant, cleared when that grant is
 * revoked. Revoking the row alone changed nothing the account could
 * do while `users.role` / `user_scopes` still named the tier:
 * actorScopeFrom re-adds the global power from the mirror on every
 * request, so the offboarding revoke was a label. Only the tier the
 * revoked grant named is cleared — an instance revoke leaves a
 * content scope the account separately holds, and a content revoke
 * leaves a legacy admin an admin. A grant-only account has no mirror
 * and both writes are no-ops.
 */
export async function clearLegacyGlobalTier(
  db: D1Database,
  input: { userId: string; role: string; nowMs: number },
): Promise<void> {
  if (input.role === "instance_admin") {
    await db
      .prepare("UPDATE users SET role = 'student', updated_at = ? WHERE id = ? AND role = 'admin'")
      .bind(input.nowMs, input.userId)
      .run();
  } else if (input.role === "content_admin") {
    await db
      .prepare("DELETE FROM user_scopes WHERE user_id = ? AND scope = 'content_admin'")
      .bind(input.userId)
      .run()
      .catch((error) => {
        if (!/no such table:\s*user_scopes\b/i.test(error instanceof Error ? error.message : String(error))) throw error;
      });
  }
}

/**
 * Put a student in a semester: the pointer the seam reads
 * (`users.semester_id`) plus the history row that keeps the semester's
 * content reachable after the pointer later moves. Only a semester that
 * belongs to the student's own batch is written — the check is in the
 * UPDATE itself, so an invite naming another batch's semester enrols the
 * student in the batch and no semester, never across the wall.
 */
export async function syncSemester(
  db: D1Database,
  input: { userId: string; cohortId: string; semesterId: string | null | undefined; nowMs: number },
): Promise<boolean> {
  if (!input.semesterId) return false;
  let applied = false;
  await bestEffortOnMissingTables(async () => {
    const semester = await db
      .prepare("SELECT id FROM semesters WHERE id = ? AND cohort_id = ? AND status = 'active'")
      .bind(input.semesterId, membershipCohort(input.cohortId))
      .first<{ id: string }>()
      .catch(() => null);
    if (!semester) return;
    await db.batch([
      db.prepare("UPDATE users SET semester_id = ?, updated_at = ? WHERE id = ?").bind(semester.id, input.nowMs, input.userId),
      db
        .prepare(
          "INSERT INTO user_semesters (user_id, semester_id, joined_at) VALUES (?, ?, ?) ON CONFLICT(user_id, semester_id) DO UPDATE SET left_at = NULL",
        )
        .bind(input.userId, semester.id, input.nowMs),
    ]);
    // The per-membership pointer (0059 / fresh 0001): which semester this
    // student is in WITHIN this cohort, so switching cohorts reads each
    // cohort's own semester. A pre-0059 legacy database has no column;
    // the global pointer above is all it can hold, and the seam falls
    // back to it only for the cohort it belongs to.
    await db
      .prepare("UPDATE user_cohorts SET semester_id = ? WHERE user_id = ? AND cohort_id = ? AND left_at IS NULL")
      .bind(semester.id, input.userId, membershipCohort(input.cohortId))
      .run()
      .catch((error) => {
        if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
      });
    applied = true;
  });
  return applied;
}

/**
 * A staff semester move inside ONE cohort (PUT /v1/me/semester).
 *
 * The seam reads the per-membership pointer first
 * (`user_cohorts.semester_id`), so that is the row this must move; the
 * history row keeps the semester reachable after the pointer moves on.
 * `users.semester_id` is the PRIMARY cohort's pointer (see
 * setMemberships), so it follows only when the cohort being moved is
 * the primary — a move inside a secondary cohort (MRCP) must not
 * clobber the batch semester the student returns to. The primary check
 * is in the UPDATE itself, so a checklist edit racing this move cannot
 * make the global pointer name the wrong cohort's semester. A legacy
 * database with no live primary row (pre-0044) keeps the old behaviour:
 * the global pointer is all it has.
 */
export async function setStudentSemester(
  db: D1Database,
  input: { userId: string; cohortId: string; semesterId: string; nowMs: number },
): Promise<void> {
  const cohortId = membershipCohort(input.cohortId);
  await db.batch([
    db
      .prepare(
        "INSERT INTO user_semesters (user_id, semester_id, joined_at) VALUES (?, ?, ?) ON CONFLICT(user_id, semester_id) DO UPDATE SET left_at = NULL",
      )
      .bind(input.userId, input.semesterId, input.nowMs),
    db
      .prepare(
        `UPDATE users SET semester_id = ?, updated_at = ? WHERE id = ?
           AND (NOT EXISTS (
                  SELECT 1 FROM user_cohorts
                   WHERE user_id = ? AND left_at IS NULL AND is_primary = 1
                )
                OR EXISTS (
                  SELECT 1 FROM user_cohorts
                   WHERE user_id = ? AND cohort_id = ? AND left_at IS NULL AND is_primary = 1
                ))`,
      )
      .bind(input.semesterId, input.nowMs, input.userId, input.userId, input.userId, cohortId),
  ]);
  // The per-membership pointer (0059): a pre-0059 legacy database has
  // no column, and the global pointer above is all it can hold.
  await db
    .prepare("UPDATE user_cohorts SET semester_id = ? WHERE user_id = ? AND cohort_id = ? AND left_at IS NULL")
    .bind(input.semesterId, input.userId, cohortId)
    .run()
    .catch((error) => {
      if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
    });
}
