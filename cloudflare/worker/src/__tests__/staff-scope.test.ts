import { describe, expect, it } from "vitest";
import { actorScopeFrom, parseGrantInput } from "../staff-scope";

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
  it("global: historical behaviour, malformed narrows to the request cohort", () => {
    expect(instance.filterFor("cohort_id", null, "2026")).toEqual({ ok: true, clause: "", params: [], cohort: "all" });
    expect(instance.filterFor("cohort_id", "2027", "2026").ok).toBe(true);
    expect(instance.filterFor("cohort_id", "!!", "2026")).toEqual({
      ok: true, clause: " AND cohort_id = ?", params: ["2026"], cohort: "2026",
    });
  });
  it("no batches means 1 = 0, never unfiltered", () => {
    const f = student.filterFor("cohort_id", null, "2026");
    expect(f.ok && f.clause).toContain("1 = 0");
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
