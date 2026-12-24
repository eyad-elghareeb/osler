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
 * One live primary membership, in the named batch. A move closes the old
 * row (history kept, `left_at` stamped) rather than deleting it, and
 * reopens the target row if the account is moving back. Live sessions
 * follow the account: they were minted standing in the old batch, and
 * leaving them there would keep reading it until they expire.
 */
export async function syncMembership(
  db: D1Database,
  input: { userId: string; cohortId: string | null | undefined; source: "manual" | "invite" | "self"; grantedBy?: string | null; nowMs: number },
): Promise<void> {
  const cohortId = membershipCohort(input.cohortId);
  await bestEffortOnMissingTables(async () => {
    await ensureCohortRow(db, cohortId, input.nowMs);
    await db.batch([
      db
        .prepare("UPDATE user_cohorts SET left_at = ?, is_primary = 0 WHERE user_id = ? AND left_at IS NULL AND cohort_id <> ?")
        .bind(input.nowMs, input.userId, cohortId),
      db
        .prepare(
          `INSERT INTO user_cohorts (user_id, cohort_id, role, is_primary, source, joined_at, granted_by)
           VALUES (?, ?, 'student', 1, ?, ?, ?)
           ON CONFLICT(user_id, cohort_id) DO UPDATE SET left_at = NULL, is_primary = 1`,
        )
        .bind(input.userId, cohortId, input.source, input.nowMs, input.grantedBy ?? null),
      db
        .prepare("UPDATE sessions SET active_cohort_id = ? WHERE user_id = ? AND revoked_at IS NULL")
        .bind(cohortId, input.userId),
    ]);
  });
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
    applied = true;
  });
  return applied;
}
