/**
 * The two pointers the seam reads, and who may move them.
 *
 * `resolveCohortContext` answers "which batch and semester is this request
 * about" from three things: the URL, the membership rows, and two pointers —
 * `sessions.active_cohort_id` (which batch this session is working in) and
 * `users.semester_id` (which semester this student is studying in). Until
 * something writes them, a cohort-native instance has a seam that reads a
 * constant, so these are the writes.
 *
 * They are planned as pure functions and executed by the route, for one reason:
 * the decision has to be testable without a database. The failure they guard is
 * the one that never shows up in a smoke test — a write that quietly widens the
 * writer's own scope, or moves a student into a semester of a batch they are not
 * in.
 *
 * The database is the second line, not the first: migration 0001's triggers
 * refuse a `sessions.active_cohort_id` that is not a live membership and a
 * `users.semester_id` that is not a semester in one of the user's live batches.
 * A plan that this module approves and a trigger rejects is a bug in this
 * module, and the write fails loudly rather than half-applying.
 */

export type ScopeWriteRefusal = "not_a_member" | "semester_unknown" | "semester_not_yours" | "no_identity" | "staff_only" | "single_membership";

export type SemesterSetPlan =
  | { ok: true; semesterId: string; cohortId: string }
  | { ok: false; code: ScopeWriteRefusal };

/**
 * May this staff member put `target` into `semesterId`?
 *
 * Nobody moves their own semester. The invite sets it at enrolment and staff
 * holding the batch move it afterwards. The reason is publication timing: a
 * student who can move their own pointer can open the next semester's material
 * and exams before the college publishes them for that group, and a student's
 * access should not depend on when someone remembered to publish. The enrolment
 * record already knows the answer, so the student does not get a say.
 *
 * Staff means a role that HOLDS PEOPLE — `batch_admin` or `instance_admin` in
 * that batch. `covers` is not enough: a content admin covers their batch's
 * content and does not hold students.
 */
export function planSemesterSet(input: {
  /** The student being moved. */
  target: { memberships: { cohortId: string; role: "student" | "teacher" }[] };
  /** The semester row, when the caller already read it. */
  semester: { id: string; cohortId: string; status: string } | null;
  /** Does the actor hold a role that holds people anywhere? Asked first, so a
   *  student is told "an admin moves it" and not "no such semester". */
  actorHoldsPeople?: boolean;
  /** ...and in this particular batch? */
  mayMoveStudents?: (cohortId: string) => boolean;
}): SemesterSetPlan {
  if (!input.actorHoldsPeople) return { ok: false, code: "staff_only" };
  const semester = input.semester;
  if (!semester || semester.status !== "active") return { ok: false, code: "semester_unknown" };
  if (!input.mayMoveStudents?.(semester.cohortId)) return { ok: false, code: "not_a_member" };
  const memberOfBatch = input.target.memberships.some((m) => m.cohortId === semester.cohortId);
  return memberOfBatch ? { ok: true, semesterId: semester.id, cohortId: semester.cohortId } : { ok: false, code: "semester_not_yours" };
}

export type CohortSwitchPlan =
  | { ok: true; cohortId: string }
  | { ok: false; code: ScopeWriteRefusal };

/**
 * May this reader work in `cohortId` for this session?
 *
 * The session's active batch is not a permission — it is a pointer to one of the
 * batches the reader already holds. So the only question is membership: a
 * reader may point their session at any batch they are a live member of, and
 * nowhere else. That is also what keeps this from being a way to widen scope: a
 * batch admin whose grant covers one batch can point their session at another
 * batch only if they are a member of it, and then they are a student there.
 */
export function planCohortSwitch(input: {
  memberships: { cohortId: string; role: "student" | "teacher" }[];
  requested: string;
}): CohortSwitchPlan {
  const member = input.memberships.some((m) => m.cohortId === input.requested);
  // A member may always point the session at their own batch — including
  // a single-membership student, whose switch is the SEMESTER inside it.
  // Refusing that as `single_membership` is what left semester switching
  // URL-only, so any navigation dropped it (see planActiveSemesterSwitch).
  if (member) return { ok: true, cohortId: input.requested };
  if (input.memberships.length <= 1) return { ok: false, code: "single_membership" };
  return { ok: false, code: "not_a_member" };
}

export type ActiveSemesterPlan =
  | { ok: true; semesterId: string | null }
  | { ok: false; code: "semester_not_yours" | "semester_unknown" };

/**
 * May this student switch their session into `semesterId` of `cohortId`?
 *
 * This is the student's own pointer (`sessions.active_semester_id`), not
 * the enrolment pointer staff move (`planSemesterSet`): switching grants
 * nothing, it only selects among semesters already open to them — the
 * enrolled one, or one an admin approved a request for (the history row
 * approval writes). A closed semester refuses here exactly as the seam
 * refuses its URL, so the switcher can never become a way around the
 * request-and-approve door. `null` is batch-wide and always allowed.
 */
export function planActiveSemesterSwitch(input: {
  cohortId: string;
  semesterId: string | null;
  /** The membership's own semester pointer inside this cohort. */
  membershipSemesterId: string | null;
  /** users.semester_id, when it belongs to this cohort. */
  homeSemesterId: string | null;
  /** user_semesters rows: every semester opened to this student. */
  semesterHistory: readonly string[];
  /** Which cohort each history semester belongs to, when read. */
  semesterCohorts?: Record<string, string>;
}): ActiveSemesterPlan {
  const { semesterId } = input;
  if (semesterId === null) return { ok: true, semesterId: null };
  const owner = input.semesterCohorts?.[semesterId];
  if (owner && owner !== input.cohortId) return { ok: false, code: "semester_not_yours" };
  const open =
    semesterId === input.membershipSemesterId ||
    semesterId === input.homeSemesterId ||
    input.semesterHistory.includes(semesterId);
  return open ? { ok: true, semesterId } : { ok: false, code: "semester_not_yours" };
}
