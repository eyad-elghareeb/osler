import { describe, it, expect } from "vitest";
import {
  ANONYMOUS_IDENTITY,
  DEFAULT_ACCESS_POLICY,
  SHARED_COHORT,
  accessPreset,
  cohortScopeClause,
  contentScopeClause,
  guestPickerCohorts,
  guestPickerSemesters,
  inviteDecidesCohort,
  mayCreateAccount,
  mayMintGuest,
  mayWriteInCohort,
  normalizeAccessPolicy,
  normalizeCohortId,
  pathWithoutCohort,
  policyForPreset,
  readableCohortsFor,
  resolveCohortContext,
  scopeFromPath,
  staffScope,
  type AccessPolicy,
  type ReaderIdentity,
} from "../cohort-context";

const policy = (over: Partial<AccessPolicy> = {}): AccessPolicy => ({ ...DEFAULT_ACCESS_POLICY, ...over });

const student = (over: Partial<ReaderIdentity> = {}): ReaderIdentity => ({
  kind: "account",
  userId: "u1",
  memberships: [{ cohortId: "2027", role: "student" }],
  activeCohortId: "2027",
  semesterId: "s7",
  semesterHistory: ["s7"],
  grants: [],
  emailVerified: true,
  ...over,
});

const globalAdmin = (over: Partial<ReaderIdentity> = {}) =>
  student({ grants: [{ cohortId: null, role: "instance_admin" }], ...over });

describe("cohort ids", () => {
  it("accepts the slug the database accepts", () => {
    expect(normalizeCohortId("2027")).toBe("2027");
    expect(normalizeCohortId("fall-2027")).toBe("fall-2027");
    expect(normalizeCohortId(" 2027 ")).toBe("2027");
  });

  it("accepts mixed case by lowercasing it", () => {
    // A cohort id arrives from a URL someone typed or pasted. The registry only
    // ever stores the lowercase form (cohorts.id has a CHECK), so two spellings
    // that differ only by case can only name one row. Refusing "Batch2027"
    // would turn a pasted link into a 404 that explains nothing, so the rule is
    // normalise, not reject — and the design doc says so.
    expect(normalizeCohortId("Batch2027")).toBe("batch2027");
    expect(normalizeCohortId("FALL-2027")).toBe("fall-2027");
  });

  it("refuses what cannot be a slug at all", () => {
    expect(normalizeCohortId("Cardiology 2027")).toBeNull();
    expect(normalizeCohortId("2027/../2026")).toBeNull();
    expect(normalizeCohortId("")).toBeNull();
    expect(normalizeCohortId(null)).toBeNull();
    expect(normalizeCohortId(2027)).toBeNull();
  });
});

describe("resolveCohortContext", () => {
  it("refuses an anonymous request: there is no host fallback and no default cohort", () => {
    expect(resolveCohortContext({ identity: ANONYMOUS_IDENTITY, policy: policy() })).toEqual({
      ok: false,
      code: "no_identity",
    });
  });

  it("resolves a student to their batch and their current semester", () => {
    expect(resolveCohortContext({ identity: student(), policy: policy() })).toEqual({
      ok: true,
      cohortId: "2027",
      semesterId: "s7",
      source: "session",
      readableCohorts: ["2027", SHARED_COHORT],
      readableSemesters: ["s7"],
      role: "student",
      staffRoles: [],
    });
  });

  it("refuses a URL batch the student does not belong to", () => {
    expect(resolveCohortContext({ identity: student(), policy: policy(), requested: "2026" })).toEqual({
      ok: false,
      code: "cohort_forbidden",
    });
  });

  it("lets a student open a past semester they were enrolled in, and refuses one they were not", () => {
    const moved = student({ semesterId: "s8", semesterHistory: ["s7", "s8"] });
    expect(resolveCohortContext({ identity: moved, policy: policy(), requestedSemester: "s7" })).toMatchObject({
      ok: true,
      semesterId: "s7",
    });
    expect(resolveCohortContext({ identity: moved, policy: policy(), requestedSemester: "s9" })).toEqual({
      ok: false,
      code: "semester_forbidden",
    });
  });

  it("falls back to the current semester when the URL names none", () => {
    const moved = student({ semesterId: "s8", semesterHistory: ["s7", "s8"] });
    expect(resolveCohortContext({ identity: moved, policy: policy() })).toMatchObject({ ok: true, semesterId: "s8" });
  });

  it("refuses an account with no live membership", () => {
    expect(resolveCohortContext({ identity: student({ memberships: [] }), policy: policy() })).toEqual({
      ok: false,
      code: "no_membership",
    });
  });

  it("refuses an unproven address only when the instance requires proof", () => {
    const unverified = student({ emailVerified: false });
    expect(resolveCohortContext({ identity: unverified, policy: policy() })).toMatchObject({ ok: true });
    expect(resolveCohortContext({ identity: unverified, policy: policy({ requireEmailVerified: true }) })).toEqual({
      ok: false,
      code: "email_unverified",
    });
  });

  it("lets a global admin with no membership act in the shared cohort", () => {
    const admin = globalAdmin({ memberships: [] });
    expect(resolveCohortContext({ identity: admin, policy: policy() })).toMatchObject({
      ok: true,
      cohortId: SHARED_COHORT,
      source: "staff",
    });
  });

  it("lets a global admin name any known batch, and a batch admin only their own", () => {
    expect(
      resolveCohortContext({ identity: globalAdmin(), policy: policy(), requested: "2026", knownCohorts: ["2026", "2027"] }),
    ).toMatchObject({ ok: true, cohortId: "2026", source: "staff" });

    const batchAdmin = student({ grants: [{ cohortId: "2027", role: "batch_admin" }], memberships: [] });
    expect(resolveCohortContext({ identity: batchAdmin, policy: policy(), requested: "2027" })).toMatchObject({
      ok: true,
      cohortId: "2027",
    });
    expect(resolveCohortContext({ identity: batchAdmin, policy: policy(), requested: "2026" })).toEqual({
      ok: false,
      code: "cohort_forbidden",
    });
  });

  it("reports an unknown cohort as unknown rather than forbidden when it can", () => {
    expect(
      resolveCohortContext({ identity: globalAdmin(), policy: policy(), requested: "2026", knownCohorts: ["2027"] }),
    ).toEqual({ ok: false, code: "cohort_unknown" });
  });

  it("treats a non-slug URL cohort as unknown, never as a path to traverse", () => {
    expect(resolveCohortContext({ identity: student(), policy: policy(), requested: "../2026" })).toEqual({
      ok: false,
      code: "cohort_unknown",
    });
  });

  it("resolves a guest from the credential claims, and refuses a different batch or semester", () => {
    const guest: ReaderIdentity = {
      kind: "guest",
      userId: null,
      guestCohortId: "2027",
      guestSemesterId: "s7",
    };
    expect(resolveCohortContext({ identity: guest, policy: policy() })).toMatchObject({
      ok: true,
      cohortId: "2027",
      semesterId: "s7",
      source: "guest",
      role: null,
    });
    expect(resolveCohortContext({ identity: guest, policy: policy(), requested: "2026" })).toEqual({
      ok: false,
      code: "cohort_forbidden",
    });
    expect(resolveCohortContext({ identity: guest, policy: policy(), requestedSemester: "s8" })).toEqual({
      ok: false,
      code: "semester_forbidden",
    });
  });

  it("acts in one active cohort of several, primary by default, semester per cohort", () => {
    // Batch 61 (primary, semester s10) plus MRCP, a group cohort 62 also
    // reaches. Switching changes the whole scope; MRCP has no semester of
    // its own, so 61's pointer must not leak into it.
    const multi = student({
      memberships: [
        { cohortId: "mrcp", role: "student", semesterId: null },
        { cohortId: "batch-61", role: "student", isPrimary: true, semesterId: "batch-61-s10" },
      ],
      activeCohortId: null,
      semesterId: "batch-61-s10",
      semesterHistory: ["batch-61-s10"],
      semesterCohorts: { "batch-61-s10": "batch-61" },
    });
    expect(resolveCohortContext({ identity: multi, policy: policy() })).toMatchObject({
      ok: true, cohortId: "batch-61", semesterId: "batch-61-s10",
      readableCohorts: ["batch-61", SHARED_COHORT],
    });
    expect(resolveCohortContext({ identity: { ...multi, activeCohortId: "mrcp" }, policy: policy() })).toMatchObject({
      ok: true, cohortId: "mrcp", semesterId: null,
      readableCohorts: ["mrcp", SHARED_COHORT],
    });
    // A URL naming 61's semester while acting in MRCP is refused, not
    // resolved into a scope whose writes would fail their foreign key.
    expect(resolveCohortContext({
      identity: { ...multi, activeCohortId: "mrcp" }, policy: policy(), requestedSemester: "batch-61-s10",
    })).toEqual({ ok: false, code: "semester_forbidden" });
    // And a cohort nobody checked for them stays forbidden.
    expect(resolveCohortContext({ identity: multi, policy: policy(), requested: "batch-62" })).toEqual({
      ok: false, code: "cohort_forbidden",
    });
  });

  it("refuses a guest credential that carries no cohort", () => {
    const guest: ReaderIdentity = { kind: "guest", userId: null, guestCohortId: null };
    expect(resolveCohortContext({ identity: guest, policy: policy() })).toEqual({ ok: false, code: "no_membership" });
  });
});

describe("staff scope: the one guard", () => {
  it("covers every batch for a global grant, and only its own for a batch grant", () => {
    expect(staffScope(globalAdmin()).covers("2026")).toBe(true);
    const batchAdmin = student({ grants: [{ cohortId: "2027", role: "batch_admin" }] });
    expect(staffScope(batchAdmin).covers("2027")).toBe(true);
    expect(staffScope(batchAdmin).covers("2026")).toBe(false);
    expect(staffScope(student()).covers("2027")).toBe(false);
  });

  it("filters a list to the scope, and to nothing when there is no scope", () => {
    expect(staffScope(globalAdmin()).filterClause("cohort_id")).toEqual({ sql: "1 = 1", params: [] });
    expect(staffScope(student()).filterClause("cohort_id")).toEqual({ sql: "1 = 0", params: [] });
    expect(staffScope(student({ grants: [{ cohortId: "2026", role: "content_admin" }, { cohortId: "2027", role: "batch_admin" }] })).filterClause("cohort_id")).toEqual({
      sql: "cohort_id IN (?, ?)",
      params: ["2026", "2027"],
    });
  });

  it("cannot widen its own scope when granting", () => {
    const batchAdmin = staffScope(student({ grants: [{ cohortId: "2027", role: "batch_admin" }] }));
    // inside their batch, granting a role they administer: allowed
    expect(batchAdmin.mayGrant("content_admin", "2027")).toBe(true);
    // another batch: refused
    expect(batchAdmin.mayGrant("content_admin", "2026")).toBe(false);
    // a global role: refused, and instance_admin can only be global
    expect(batchAdmin.mayGrant("instance_admin", null)).toBe(false);
    expect(batchAdmin.mayGrant("instance_admin", "2027")).toBe(false);

    // A scoped admin can never create a peer at their own level.
    expect(batchAdmin.mayGrant("batch_admin", "2027")).toBe(false);

    const global = staffScope(globalAdmin());
    expect(global.mayGrant("instance_admin", null)).toBe(true);
    expect(global.mayGrant("content_admin", "2026")).toBe(true);

    // A global content admin is still only a content admin.
    const globalContent = staffScope(student({ grants: [{ cohortId: null, role: "content_admin" }] }));
    expect(globalContent.mayGrant("content_admin", "2027")).toBe(false);
    expect(globalContent.mayGrant("content_admin", null)).toBe(false);

    // a content admin cannot mint an admin of their own
    const content = staffScope(student({ grants: [{ cohortId: "2027", role: "content_admin" }] }));
    expect(content.mayGrant("content_admin", "2027")).toBe(false);
    expect(content.mayGrant("batch_admin", "2027")).toBe(false);
  });
});

describe("read scope", () => {
  it("is always the reader's cohort plus the shared one, never a sibling", () => {
    expect(readableCohortsFor("2027")).toEqual(["2027", SHARED_COHORT]);
    expect(readableCohortsFor(SHARED_COHORT)).toEqual([SHARED_COHORT]);
  });

  it("builds a WHERE fragment with one placeholder per cohort", () => {
    expect(cohortScopeClause("cohort_id", ["2027", "shared"])).toEqual({
      sql: "cohort_id IN (?, ?)",
      params: ["2027", "shared"],
    });
  });

  it("scopes content to the batch, the semester or the whole batch, plus shared", () => {
    expect(contentScopeClause({ cohortColumn: "cohort_id", semesterColumn: "semester_id", cohortId: "4", semesterId: "s7" })).toEqual({
      sql: "((cohort_id = ? AND (semester_id IS NULL OR semester_id = ?)) OR cohort_id = ?)",
      params: ["4", "s7", SHARED_COHORT],
    });
    expect(contentScopeClause({ cohortColumn: "cohort_id", semesterColumn: "semester_id", cohortId: "4", semesterId: null })).toEqual({
      sql: "((cohort_id = ? AND semester_id IS NULL) OR cohort_id = ?)",
      params: ["4", SHARED_COHORT],
    });
  });
});

describe("access policy", () => {
  it("maps the two switches to the three named states and back", () => {
    expect(accessPreset(policy())).toBe("guests_and_accounts");
    expect(accessPreset(policy({ accessMode: "invite", guests: "open" }))).toBe("guests_only");
    expect(accessPreset(policy({ accessMode: "invite", guests: "closed" }))).toBe("invite_only");
    expect(accessPreset(policy({ guests: "closed" }))).toBe("accounts_only");
    for (const preset of ["guests_and_accounts", "guests_only", "invite_only", "accounts_only"] as const) {
      expect(accessPreset(policyForPreset(preset))).toBe(preset);
    }
  });

  it("closes guest minting only when the guest switch is closed", () => {
    expect(mayMintGuest(policy())).toBe(true);
    expect(mayMintGuest(policy({ accessMode: "invite" }))).toBe(true);
    expect(mayMintGuest(policy({ accessMode: "invite", guests: "closed" }))).toBe(false);
  });

  it("requires an invite in invite mode, and lets the invite decide the cohort", () => {
    expect(mayCreateAccount(policy(), null)).toEqual({ ok: true, viaInvite: false });
    expect(mayCreateAccount(policy({ accessMode: "invite" }), null)).toEqual({ ok: false, code: "invite_required" });
    expect(mayCreateAccount(policy({ accessMode: "invite" }), { id: "inv1" })).toEqual({ ok: true, viaInvite: true });
    expect(inviteDecidesCohort(policy({ accessMode: "invite" }))).toBe(true);
    expect(inviteDecidesCohort(policy())).toBe(false);
  });

  it("reads an unambiguous 1 as on, and lets a corrupt row fail open", () => {
    // "1" is not a corrupt value. It is what a hand-edited row or a JSON-seeded
    // one says when the admin turned the switch on, and reading it as false
    // would silently disable a policy someone set.
    expect(
      normalizeAccessPolicy({ access_mode: "INVITE", guests: "closed", require_email: "1", require_email_verified: 1 }),
    ).toMatchObject({
      // Only the literal "invite" turns the gate on: a hand-edited "INVITE" must
      // not be read as "open" one day and "invite" the next.
      accessMode: "open",
      guests: "closed",
      requireEmail: true,
      requireEmailVerified: true,
    });
    // A JSON boolean is unambiguous too.
    expect(normalizeAccessPolicy({ require_email: true }).requireEmail).toBe(true);
    // Genuinely corrupt values read as OFF. On a college instance at 8am on
    // exam day the failure we want is an unverified reader, not every
    // unverified student locked out by a typo in a row.
    for (const corrupt of ["yes", 2, -1, null, undefined, {}, []]) {
      expect(normalizeAccessPolicy({ require_email: corrupt, require_email_verified: corrupt })).toMatchObject({
        requireEmail: false,
        requireEmailVerified: false,
      });
    }
    expect(normalizeAccessPolicy(null)).toEqual(DEFAULT_ACCESS_POLICY);
  });
});

describe("guests and writes", () => {
  it("lists only active, listed, guest-open, non-instance cohorts", () => {
    const rows = [
      { id: "2027", kind: "batch", status: "active", listed: 1, guest_open: 1, sort_order: 2 },
      { id: "2026", kind: "batch", status: "active", listed: 1, guest_open: 1, sort_order: 1 },
      { id: "2025", kind: "batch", status: "archived", listed: 1, guest_open: 1 },
      { id: "2028", kind: "batch", status: "active", listed: 0, guest_open: 1 },
      { id: "exam", kind: "batch", status: "active", listed: 1, guest_open: 0 },
      { id: "shared", kind: "instance", status: "active", listed: 1, guest_open: 1 },
    ];
    expect(guestPickerCohorts(rows).map((r) => r.id)).toEqual(["2026", "2027"]);
  });

  it("lists a batch's semesters by the same two flags", () => {
    const rows = [
      { id: "s7", cohort_id: "4", status: "active", listed: 1, guest_open: 1, sort_order: 1 },
      { id: "s8", cohort_id: "4", status: "active", listed: 1, guest_open: 1, sort_order: 2 },
      { id: "s9", cohort_id: "4", status: "active", listed: 0, guest_open: 1 },
      { id: "s1", cohort_id: "3", status: "active", listed: 1, guest_open: 1 },
    ];
    expect(guestPickerSemesters(rows, "4").map((r) => r.id)).toEqual(["s7", "s8"]);
  });

  it("lets staff write in their batch and nobody else", () => {
    const resolution = resolveCohortContext({
      identity: student({ grants: [{ cohortId: "2027", role: "content_admin" }] }),
      policy: policy(),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(mayWriteInCohort({ identity: student(), resolution })).toBe(false);
    expect(mayWriteInCohort({ identity: student({ grants: [{ cohortId: "2027", role: "content_admin" }] }), resolution })).toBe(true);
    expect(mayWriteInCohort({ identity: { kind: "guest", userId: null }, resolution })).toBe(false);
    expect(mayWriteInCohort({ identity: globalAdmin(), resolution })).toBe(true);
  });
});

describe("scope in the path", () => {
  it("reads both segments and strips them for routing", () => {
    expect(scopeFromPath("/c/4/s/7/v1/content/qbank/x.json")).toEqual({ cohortId: "4", semesterId: "7" });
    expect(scopeFromPath("/c/4/v1/content/x.json")).toEqual({ cohortId: "4", semesterId: null });
    expect(scopeFromPath("/v1/content/x.json")).toEqual({ cohortId: null, semesterId: null });
    expect(scopeFromPath("/c/Cardiology%202027/x")).toEqual({ cohortId: null, semesterId: null });
    expect(pathWithoutCohort("/c/4/s/7/v1/content/qbank/x.json")).toBe("/v1/content/qbank/x.json");
    expect(pathWithoutCohort("/c/4/v1/health")).toBe("/v1/health");
    expect(pathWithoutCohort("/c/4")).toBe("/");
    expect(pathWithoutCohort("/v1/health")).toBe("/v1/health");
  });
});
