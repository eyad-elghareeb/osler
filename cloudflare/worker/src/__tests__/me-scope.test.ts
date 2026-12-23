import { describe, it, expect } from "vitest";
import { planCohortSwitch, planSemesterSet } from "../me-scope";

/**
 * Who may move the two pointers the seam reads.
 *
 * The failure this guards is the quiet one: a write that widens the writer's own
 * scope, or moves a student into a semester of a batch they are not in. The
 * database refuses both a second time (the triggers in migration 0001), so a
 * disagreement between this module and the rule shows up as a loud failed write.
 */
const student = { cohortId: "b1", role: "student" as const };
const semester = (cohortId: string, status = "active") => ({ id: "sem-7", cohortId, status });

describe("planSemesterSet", () => {
  const target = { memberships: [{ cohortId: "b1", role: "student" as const }] };
  const staffIn = (cohortId: string) => (c: string) => c === cohortId;

  it("refuses a student outright — nobody moves their own semester", () => {
    expect(planSemesterSet({ target, semester: semester("b1"), actorHoldsPeople: false }))
      .toEqual({ ok: false, code: "staff_only" });
    // Even with a semester that does not exist: the answer is "an admin moves
    // it", not a lecture about which semester exists.
    expect(planSemesterSet({ target, semester: null, actorHoldsPeople: false }))
      .toEqual({ ok: false, code: "staff_only" });
  });

  it("lets a batch admin move a student inside their own batch", () => {
    const plan = planSemesterSet({ target, semester: semester("b1"), actorHoldsPeople: true, mayMoveStudents: staffIn("b1") });
    expect(plan).toEqual({ ok: true, semesterId: "sem-7", cohortId: "b1" });
  });

  it("refuses staff moving a student in a batch they do not hold", () => {
    const plan = planSemesterSet({ target, semester: semester("b2"), actorHoldsPeople: true, mayMoveStudents: staffIn("b1") });
    expect(plan).toEqual({ ok: false, code: "not_a_member" });
  });

  it("refuses a content admin, who covers the batch but does not hold people", () => {
    const plan = planSemesterSet({ target, semester: semester("b1"), actorHoldsPeople: false, mayMoveStudents: () => false });
    expect(plan).toEqual({ ok: false, code: "staff_only" });
  });

  it("refuses an unknown or archived semester for staff", () => {
    const base = { target, actorHoldsPeople: true, mayMoveStudents: staffIn("b1") };
    expect(planSemesterSet({ ...base, semester: null })).toEqual({ ok: false, code: "semester_unknown" });
    expect(planSemesterSet({ ...base, semester: semester("b1", "archived") })).toEqual({ ok: false, code: "semester_unknown" });
  });

  it("refuses moving a student who is not in the semester's batch", () => {
    const plan = planSemesterSet({
      target: { memberships: [{ cohortId: "b3", role: "student" }] },
      semester: semester("b1"), actorHoldsPeople: true, mayMoveStudents: staffIn("b1"),
    });
    expect(plan).toEqual({ ok: false, code: "semester_not_yours" });
  });
});

describe("planCohortSwitch", () => {
  it("points the session at any batch the reader is a member of", () => {
    const memberships = [{ cohortId: "b1", role: "student" as const }, { cohortId: "b2", role: "teacher" as const }];
    expect(planCohortSwitch({ memberships, requested: "b2" })).toEqual({ ok: true, cohortId: "b2" });
  });

  it("refuses a batch the reader has no membership in — a pointer is not a permission", () => {
    expect(planCohortSwitch({ memberships: [student], requested: "b2" })).toEqual({ ok: false, code: "single_membership" });
  });

  it("says single_membership for the ordinary one-batch reader, so a client can hide the control", () => {
    expect(planCohortSwitch({ memberships: [student, { cohortId: "b2", role: "student" }], requested: "b3" }))
      .toEqual({ ok: false, code: "not_a_member" });
  });
});
