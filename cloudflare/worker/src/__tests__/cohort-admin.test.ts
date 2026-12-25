import { describe, expect, it } from "vitest";
import { parseCohortPatch, parseCreateCohort, parseCreateSemester, planMembershipChecklist } from "../cohort-admin";

// Creating a batch/semester from the panel: the id rules are the storage
// rules, `shared` is never an admin's to create, and a semester's global id
// defaults to `<cohort>-<slug>` so s9/s10 can exist in every batch.

describe("parseCreateCohort", () => {
  it("normalizes the id and defaults the label to it", () => {
    const parsed = parseCreateCohort({ id: " Batch-2027 " });
    expect(parsed.ok && parsed.value).toEqual({
      id: "batch-2027", label: "batch-2027", kind: "batch",
      listed: true, guestOpen: true, startsOn: null, endsOn: null, sortOrder: 0,
    });
  });

  it("refuses the reserved cohort and non-slugs", () => {
    expect(parseCreateCohort({ id: "shared" }).ok).toBe(false);
    expect(parseCreateCohort({ id: "Batch 2027" }).ok).toBe(false);
    expect(parseCreateCohort({ id: "" }).ok).toBe(false);
    expect(parseCreateCohort({ id: "ok", kind: "instance" }).ok).toBe(false);
  });

  it("bounds label, flags and dates", () => {
    expect(parseCreateCohort({ id: "ok", label: "x".repeat(81) }).ok).toBe(false);
    expect(parseCreateCohort({ id: "ok", listed: "yes" }).ok).toBe(false);
    expect(parseCreateCohort({ id: "ok", startsOn: "2026-09-01", endsOn: "2026-08-01" }).ok).toBe(false);
    const parsed = parseCreateCohort({ id: "ok", label: "Batch 61", listed: false, guestOpen: 0, sortOrder: 9 });
    expect(parsed.ok && parsed.value).toMatchObject({ label: "Batch 61", listed: false, guestOpen: false, sortOrder: 9 });
  });
});

describe("parseCreateSemester", () => {
  it("defaults the global id to cohort-slug", () => {
    const parsed = parseCreateSemester({ slug: "s10", label: "Semester 10" }, "test-batch-61");
    expect(parsed.ok && parsed.value).toMatchObject({ id: "test-batch-61-s10", slug: "s10", label: "Semester 10" });
  });

  it("accepts an explicit id and refuses a bad slug", () => {
    const parsed = parseCreateSemester({ id: "test61-s9", slug: "s9" }, "test-batch-61");
    expect(parsed.ok && parsed.value.id).toBe("test61-s9");
    expect(parseCreateSemester({ slug: "Semester 9" }, "test-batch-61").ok).toBe(false);
    expect(parseCreateSemester({}, "test-batch-61").ok).toBe(false);
  });
});

describe("parseCohortPatch", () => {
  it("carries only the named fields", () => {
    expect(parseCohortPatch({ listed: false })).toEqual({ ok: true, value: { listed: false } });
    expect(parseCohortPatch({ status: "archived", label: "Old batch" })).toEqual({
      ok: true, value: { status: "archived", label: "Old batch" },
    });
  });

  it("refuses an empty or invalid patch", () => {
    expect(parseCohortPatch({}).ok).toBe(false);
    expect(parseCohortPatch({ status: "deleted" }).ok).toBe(false);
    expect(parseCohortPatch({ label: "  " }).ok).toBe(false);
  });
});

describe("group cohorts and the membership checklist", () => {
  it("a group cohort (shared content like MRCP) starts closed to guests", () => {
    const parsed = parseCreateCohort({ id: "mrcp", label: "MRCP", kind: "group" });
    expect(parsed.ok && parsed.value).toMatchObject({ kind: "group", guestOpen: false, listed: true });
    const opened = parseCreateCohort({ id: "mrcp", kind: "group", guestOpen: true });
    expect(opened.ok && opened.value.guestOpen).toBe(true);
  });

  const registry = [
    { id: "batch-61", kind: "batch", status: "active" },
    { id: "batch-62", kind: "batch", status: "active" },
    { id: "mrcp", kind: "group", status: "active" },
    { id: "shared", kind: "instance", status: "active" },
    { id: "batch-60", kind: "batch", status: "archived" },
  ];

  it("checks a student into their batch plus MRCP, primary named", () => {
    expect(planMembershipChecklist({
      requested: ["batch-61", "mrcp", "mrcp"], primaryId: "batch-61",
      registry, current: ["batch-61"],
    })).toEqual({
      ok: true, cohortIds: ["batch-61", "mrcp"], primaryId: "batch-61",
      added: ["mrcp"], removed: [],
    });
  });

  it("refuses empty, shared, unknown, archived-new and a primary outside the set", () => {
    const base = { registry, current: ["batch-61"] };
    expect(planMembershipChecklist({ ...base, requested: [], primaryId: null }))
      .toMatchObject({ ok: false, code: "cohorts_empty" });
    expect(planMembershipChecklist({ ...base, requested: ["batch-61", "shared"], primaryId: "batch-61" }))
      .toMatchObject({ ok: false, code: "cohort_shared" });
    expect(planMembershipChecklist({ ...base, requested: ["batch-99"], primaryId: "batch-99" }))
      .toMatchObject({ ok: false, code: "cohort_unknown" });
    expect(planMembershipChecklist({ ...base, requested: ["batch-61", "batch-60"], primaryId: "batch-61" }))
      .toMatchObject({ ok: false, code: "cohort_archived" });
    expect(planMembershipChecklist({ ...base, requested: ["mrcp"], primaryId: "batch-61" }))
      .toMatchObject({ ok: false, code: "primary_not_member" });
  });

  it("lets an archived cohort be kept, and reports removals", () => {
    expect(planMembershipChecklist({
      requested: ["batch-60", "mrcp"], primaryId: "mrcp",
      registry, current: ["batch-60", "batch-61"],
    })).toEqual({
      ok: true, cohortIds: ["batch-60", "mrcp"], primaryId: "mrcp",
      added: ["mrcp"], removed: ["batch-61"],
    });
  });
});
