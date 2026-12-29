import { describe, expect, it } from "vitest";
import { actorScopeFrom, confinePairsToNamed, isMissingUserCohortsTable, namedPairCovers, parseGrantInput, targetIsCohortMember, usersCohortPredicate } from "../staff-scope";

const batchAdmin = actorScopeFrom({ legacyRole: "student", grants: [{ cohortId: "2026", role: "batch_admin" }] });
const contentAdmin = actorScopeFrom({ legacyRole: "student", grants: [{ cohortId: "2026", role: "content_admin" }] });
const instance = actorScopeFrom({ legacyRole: "admin", grants: [] });
const legacyContent = actorScopeFrom({ legacyRole: "content_admin", grants: [] });
const student = actorScopeFrom({ legacyRole: "student", grants: [] });

describe("actor scope tiers", () => {
  it("a batch_admin manages and publishes in its batch only", () => {
    expect(batchAdmin.isStaff).toBe(true);
    expect(batchAdmin.isInstance).toBe(false);
    expect(batchAdmin.canManageBatch("2026")).toBe(true);
    expect(batchAdmin.canPublish("2026")).toBe(true);
    expect(batchAdmin.canManageBatch("2027")).toBe(false);
    expect(batchAdmin.canPublish("2027")).toBe(false);
    expect(batchAdmin.covers("shared")).toBe(false);
  });
  it("a scoped content_admin authors but never publishes or manages people", () => {
    expect(contentAdmin.canAuthor("2026")).toBe(true);
    expect(contentAdmin.canPublish("2026")).toBe(false);
    expect(contentAdmin.canManageBatch("2026")).toBe(false);
    expect(contentAdmin.covers("2027")).toBe(false);
  });
  it("legacy tiers keep their historical reach", () => {
    expect(instance.isInstance).toBe(true);
    expect(instance.covers("anything")).toBe(true);
    expect(legacyContent.covers("2027")).toBe(true);
    expect(legacyContent.canPublish("2027")).toBe(false);
    expect(student.isStaff).toBe(false);
  });
  it("granting is strictly downward and inside the batch", () => {
    expect(batchAdmin.mayGrant("content_admin", "2026")).toBe(true);
    expect(batchAdmin.mayGrant("content_admin", "2027")).toBe(false);
    expect(batchAdmin.mayGrant("batch_admin", "2026")).toBe(false);
    expect(batchAdmin.mayGrant("content_admin", null)).toBe(false);
    expect(contentAdmin.mayGrant("content_admin", "2026")).toBe(false);
    expect(instance.mayGrant("batch_admin", "2027")).toBe(true);
    expect(instance.mayGrant("instance_admin", null)).toBe(true);
  });
});

describe("list filter never widens past the actor", () => {
  it("scoped: absent/all means my batches, another batch is forbidden", () => {
    expect(batchAdmin.filterFor("co.cohort_id", null, "2026")).toEqual({
      ok: true, clause: " AND co.cohort_id IN (?)", params: ["2026"], cohort: "all",
    });
    expect(batchAdmin.filterFor("co.cohort_id", "all", "2026").ok).toBe(true);
    expect(batchAdmin.filterFor("co.cohort_id", "2027", "2026")).toEqual({ ok: false });
    expect(batchAdmin.filterFor("co.cohort_id", "2026", "2026")).toEqual({
      ok: true, clause: " AND co.cohort_id = ?", params: ["2026"], cohort: "2026",
    });
    expect(batchAdmin.filterFor("co.cohort_id", "not a slug!", "2026")).toEqual({ ok: false });
  });
  it("global: absent/all is unfiltered, blank/malformed refuse", () => {
    expect(instance.filterFor("cohort_id", null, "2026")).toEqual({ ok: true, clause: "", params: [], cohort: "all" });
    expect(instance.filterFor("cohort_id", "2027", "2026").ok).toBe(true);
    expect(instance.filterFor("cohort_id", "!!", "2026")).toEqual({ ok: false });
    expect(instance.filterFor("cohort_id", "", "2026")).toEqual({ ok: false });
  });
  it("no batches means 1 = 0, never unfiltered", () => {
    const f = student.filterFor("cohort_id", null, "2026");
    expect(f.ok && f.clause).toContain("1 = 0");
  });
});

describe("people list filter follows live memberships", () => {
  it("scoped absent/all means my batches by membership or home column", () => {
    expect(batchAdmin.usersFilterFor(null, "2026")).toEqual({
      ok: true,
      clause: " AND ((users.cohort_id = ? AND NOT EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = users.id AND uc.cohort_id = ?)) OR EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = users.id AND uc.cohort_id = ? AND uc.left_at IS NULL))",
      params: ["2026", "2026", "2026"],
      cohort: "all",
    });
    expect(batchAdmin.usersFilterFor("2027", "2026")).toEqual({ ok: false });
  });
  it("global absent stays unfiltered; a named cohort checks membership too", () => {
    expect(instance.usersFilterFor(null, "2026")).toEqual({ ok: true, clause: "", params: [], cohort: "all" });
    const named = instance.usersFilterFor("2027", "2026");
    expect(named.ok && named.clause).toContain("EXISTS (SELECT 1 FROM user_cohorts uc");
    expect(named.ok && named.clause).toContain("uc.left_at IS NULL");
    expect(named.ok && named.params).toEqual(["2027", "2027", "2027"]);
    // A left membership is a removal: the home column must not resurrect it.
    expect(named.ok && named.clause).toContain("NOT EXISTS");
  });
  it("several batches spell IN on both sides; none is 1 = 0", () => {
    expect(usersCohortPredicate(["2026", "mrcp"])).toEqual({
      clause: " AND ((users.cohort_id IN (?, ?) AND NOT EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = users.id AND uc.cohort_id IN (?, ?))) OR EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = users.id AND uc.cohort_id IN (?, ?) AND uc.left_at IS NULL))",
      params: ["2026", "mrcp", "2026", "mrcp", "2026", "mrcp"],
    });
    expect(usersCohortPredicate([])).toEqual({ clause: " AND 1 = 0", params: [] });
    expect(usersCohortPredicate(null)).toEqual({ clause: "", params: [] });
    const f = student.usersFilterFor(null, "2026");
    expect(f.ok && f.clause).toContain("1 = 0");
  });
  it("the pre-0044 spelling is the legacy column alone", () => {
    expect(usersCohortPredicate(["2026"], false)).toEqual({ clause: " AND users.cohort_id = ?", params: ["2026"] });
    expect(usersCohortPredicate(["2026", "mrcp"], false)).toEqual({
      clause: " AND users.cohort_id IN (?, ?)", params: ["2026", "mrcp"],
    });
    expect(isMissingUserCohortsTable(new Error("D1_ERROR: no such table: user_cohorts"))).toBe(true);
    expect(isMissingUserCohortsTable(new Error("no such table: users"))).toBe(false);
  });
});

describe("grant input", () => {
  it("binds batch tiers to a cohort and keeps instance global", () => {
    expect(parseGrantInput({ userId: "u1", role: "batch_admin", cohortId: "2026" }).ok).toBe(true);
    expect(parseGrantInput({ userId: "u1", role: "batch_admin" }).ok).toBe(false);
    expect(parseGrantInput({ userId: "u1", role: "instance_admin", cohortId: "2026" }).ok).toBe(false);
    expect(parseGrantInput({ userId: "u1", role: "content_admin", cohortId: "shared" }).ok).toBe(false);
    expect(parseGrantInput({ userId: "u1", role: "admin", cohortId: "2026" }).ok).toBe(false);
    expect(parseGrantInput({ role: "content_admin", cohortId: "2026" }).ok).toBe(false);
  });
});

describe("grant target membership", () => {
  // A fake for the one-statement membership decision (efficiency 113):
  // the CASE answers `member` from the membership rows and the legacy
  // mirror together. `memberships: null` is the pre-0044 instance with
  // no table, whose statement fails and falls back to the mirror read.
  const fakeDb = (memberships: { left_at: number | null }[] | null, mirror: string | null) => ({
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        all: async () => {
          if (memberships === null) throw new Error("no such table: user_cohorts");
          return { results: memberships };
        },
        first: async () => {
          if (sql.includes("AS member")) {
            if (memberships === null) throw new Error("no such table: user_cohorts");
            if (memberships.some((r) => r.left_at === null)) return { member: 1 };
            if (memberships.length > 0) return { member: 0 };
            return { member: mirror === args[1] ? 1 : 0 };
          }
          return sql.includes("FROM users") ? { cohort_id: mirror } : null;
        },
      }),
    }),
  }) as any;

  it("a live membership row is a member, whatever the mirror says", async () => {
    expect(await targetIsCohortMember(fakeDb([{ left_at: null }], "2027"), "u1", "2026")).toBe(true);
  });
  it("a left membership is a removal a stale mirror cannot resurrect", async () => {
    expect(await targetIsCohortMember(fakeDb([{ left_at: 123 }], "2026"), "u1", "2026")).toBe(false);
  });
  it("no membership row falls back to the legacy mirror", async () => {
    expect(await targetIsCohortMember(fakeDb([], "2026"), "u1", "2026")).toBe(true);
    expect(await targetIsCohortMember(fakeDb([], "2027"), "u1", "2026")).toBe(false);
    expect(await targetIsCohortMember(fakeDb([], null), "u1", "2026")).toBe(false);
  });
  it("a pre-membership instance answers from the mirror alone", async () => {
    expect(await targetIsCohortMember(fakeDb(null, "2026"), "u1", "2026")).toBe(true);
    expect(await targetIsCohortMember(fakeDb(null, "2027"), "u1", "2026")).toBe(false);
  });
});


describe("named workspace pair intersection", () => {
  const namedSem = { cohortId: "2026", semesterId: "2026-s1" };
  const namedBatch = { cohortId: "2026", semesterId: null };

  it("confines a global actor to the named pair, batch or semester", () => {
    expect(confinePairsToNamed(null, namedSem)).toEqual([namedSem]);
    expect(confinePairsToNamed(null, namedBatch)).toEqual([namedBatch]);
    expect(confinePairsToNamed(null, null)).toBeNull();
  });

  it("narrows whole-batch to the named semester, keeps the same semester, drops siblings", () => {
    expect(confinePairsToNamed([{ cohortId: "2026", semesterId: null }], namedSem)).toEqual([namedSem]);
    expect(confinePairsToNamed([{ cohortId: "2026", semesterId: "2026-s1" }], namedSem)).toEqual([namedSem]);
    expect(confinePairsToNamed([{ cohortId: "2026", semesterId: "2026-s2" }], namedSem)).toEqual([]);
    expect(confinePairsToNamed([{ cohortId: "2027", semesterId: null }], namedSem)).toEqual([]);
  });

  it("a named batch never widens a semester pair to the whole batch", () => {
    expect(confinePairsToNamed([{ cohortId: "2026", semesterId: "2026-s1" }], namedBatch))
      .toEqual([{ cohortId: "2026", semesterId: "2026-s1" }]);
  });

  it("batch-wide rows belong to the batch workspace, not a named semester", () => {
    expect(namedPairCovers(namedSem, "2026", "2026-s1")).toBe(true);
    expect(namedPairCovers(namedSem, "2026", "2026-s2")).toBe(false);
    expect(namedPairCovers(namedSem, "2026", null)).toBe(false);
    expect(namedPairCovers(namedBatch, "2026", null)).toBe(true);
    expect(namedPairCovers(namedBatch, "2026", "2026-s2")).toBe(true);
    expect(namedPairCovers(null, "2027", null)).toBe(true);
  });

  it("pair/users filters intersect the named pair instead of replacing the tier", () => {
    const semAdmin = actorScopeFrom({
      legacyRole: "student",
      grants: [{ cohortId: "2026", semesterId: "2026-s1", role: "batch_admin" }],
    });
    // Naming only the batch keeps the grant's slice.
    const batchNamed = semAdmin.pairFilterFor("co.cohort_id", "co.semester_id", "2026", "manage", namedBatch);
    expect(batchNamed.ok && batchNamed.params).toEqual(["2026", "2026-s1"]);
    // Naming the sibling semester is outside the tier: refused.
    expect(semAdmin.pairFilterFor("co.cohort_id", "co.semester_id", "2026", "manage",
      { cohortId: "2026", semesterId: "2026-s2" })).toEqual({ ok: false });
    // A selector naming another batch beside the workspace refuses.
    expect(instance.pairFilterFor("co.cohort_id", "co.semester_id", "2027", "manage", namedSem)).toEqual({ ok: false });
    const users = instance.usersFilterFor("2026", "2026", true, "manage", namedSem);
    expect(users.ok && users.params).toContain("2026-s1");
  });
});
