import type { D1Database } from "@cloudflare/workers-types";
import {
  readEntitlementsForUser,
  resolveAccess,
  liveRows,
  type EntitlementRow,
  type BillingSettings,
} from "./entitlements";

/* Moving a student from one cohort to another.
 *
 * The move itself is one UPDATE of users.cohort_id, and that is all it used to
 * be. Everything else in the instance resolves against the CURRENT cohort, so a
 * bare UPDATE silently: strands an in-progress exam attempt (the sweep expires
 * it and grades whatever was autosaved), drops the cohort's plan from under a
 * paying student, and swaps content visibility with no record of what changed.
 *
 * This module answers the two questions that must be settled BEFORE the column
 * moves: may this student be moved at all right now, and exactly which grants
 * change when they are. The caller writes the column only on `ok`.
 */

export interface CohortMoveEntitlements {
  /** Plan in force before the move, null for the free tier. */
  planFrom: string | null;
  /** Plan in force after it. */
  planTo: string | null;
  /** Pack ids the student loses. */
  packsLost: string[];
  /** Pack ids the student gains. */
  packsGained: string[];
  /** Cohort-scoped grants that stop applying, named so the admin sees them. */
  cohortGrantsDropped: Array<{ kind: "plan" | "pack"; itemKey: string; cohort: string }>;
  /** Cohort-scoped grants that start applying. */
  cohortGrantsApplied: Array<{ kind: "plan" | "pack"; itemKey: string; cohort: string }>;
}

export type CohortMovePlan =
  | { ok: true; entitlements: CohortMoveEntitlements }
  | { ok: false; code: "attempt_in_progress" | "same_cohort"; error: string; exams: string[] };

function cohortOf(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  return text || "default";
}

/**
 * Decide whether a cohort move may proceed, and what it changes.
 *
 * An in-progress attempt on an exam in the OLD cohort blocks the move: that
 * attempt can no longer be submitted once the student's cohort changes (start
 * and the exam list are cohort-gated), and the alternative — expiring it and
 * grading from the autosave — decides a student's mark for them. The refusal
 * names the exam so the admin knows what to wait for.
 */
export async function planCohortMove(input: {
  db: D1Database;
  /** The exams database, when the instance has one. Without it there are no
   *  attempts to strand and the move is free to proceed. */
  examsDb?: D1Database | null;
  billing: BillingSettings;
  nowMs: number;
  userId: string;
  fromCohort: string | null;
  toCohort: string;
}): Promise<CohortMovePlan> {
  const from = cohortOf(input.fromCohort);
  const to = cohortOf(input.toCohort);
  if (from === to) {
    return { ok: false, code: "same_cohort", error: "The student is already in that cohort", exams: [] };
  }

  if (input.examsDb) {
    const rows = await input.examsDb
      .prepare(
        `SELECT e.title AS title, e.cohort_id AS cohort_id
         FROM exam_attempts a JOIN exams e ON e.id = a.exam_id
         WHERE a.user_id = ? AND a.status = 'in_progress'`,
      )
      .bind(input.userId)
      .all<any>();
    const blocking = (rows.results ?? [])
      .filter((row) => cohortOf(row.cohort_id) === from)
      .map((row) => String(row.title ?? "an exam"));
    if (blocking.length > 0) {
      const named = blocking.slice(0, 3).join(", ");
      // The refusal has to leave the admin with a next step, not just a no:
      // ask the student to submit, or wait for the deadline and let the sweep
      // close it. Both routes clear the block on their own.
      const tail =
        "Nothing was changed. Ask the student to submit, or wait for the attempt's deadline: the exam sweep closes it and the block clears on its own.";
      return {
        ok: false,
        code: "attempt_in_progress",
        error:
          blocking.length === 1
            ? `This student has an exam attempt in progress on ${named}, so the cohort cannot change yet. ${tail}`
            : `This student has ${blocking.length} exam attempts in progress (${named}), so the cohort cannot change yet. ${tail}`,
        exams: blocking,
      };
    }
  }

  const before = await readEntitlementsForUser(input.db, input.userId, from);
  const after = await readEntitlementsForUser(input.db, input.userId, to);
  const beforeAccess = resolveAccess(before, input.billing, input.nowMs);
  const afterAccess = resolveAccess(after, input.billing, input.nowMs);

  const packsLost = [...beforeAccess.packs].filter((id) => !afterAccess.packs.has(id)).sort();
  const packsGained = [...afterAccess.packs].filter((id) => !beforeAccess.packs.has(id)).sort();
  // The cohort's own grants, named: a user-scoped grant follows the student and
  // is deliberately absent from both lists, because nothing about it changed.
  const named = (rows: EntitlementRow[], cohort: string) =>
    liveRows(rows, input.nowMs)
      .filter((row) => row.subject_type === "cohort" && cohortOf(row.subject_id) === cohort)
      .map((row) => ({ kind: row.kind, itemKey: row.item_key, cohort }));

  return {
    ok: true,
    entitlements: {
      planFrom: beforeAccess.plan?.id ?? null,
      planTo: afterAccess.plan?.id ?? null,
      packsLost,
      packsGained,
      cohortGrantsDropped: named(before, from),
      cohortGrantsApplied: named(after, to),
    },
  };
}
