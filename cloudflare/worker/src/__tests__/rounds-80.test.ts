/**
 * Round 80: the cohort selector itself still widened/fell back, the
 * same family as rounds 62-79, plus three identity/search doors those
 * rounds had not reached. Absent keeps each default; a present-but-
 * blank/malformed/clipped spelling refuses (or fails closed in the
 * pure selectors) before any scan, listing or rollup.
 *
 * 1. Cohort selector: cohort= listed every cohort (cross lists), my
 *    batches (scoped actor) or the home cohort (banks), and a
 *    malformed name silently answered for the home cohort instead of
 *    the one named — a list lying about its scope.
 * 2. Student question stats: an over-long/control uid clipped to a
 *    different pack's peer percentages (admin door fixed round 79).
 * 3. Content search: q absent/blank ran the index for an empty
 *    query and q over 200 chars clipped to a different search.
 * 4. R2 keys: prefix= listed the whole tree answering ok.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Wiring the webhook dispatcher to its events remains pending.
 */
import { describe, expect, it } from "vitest";
import rawAdmin from "../admin.ts?raw";
import rawIndex from "../index.ts?raw";
import { adminCohortScope, cohortParamHonoured, cohortParamValid } from "../admin-cohort";
import { bankCohortScope } from "../question-banks";
import { actorScopeFrom } from "../staff-scope";
import { sourceText } from "./source-text";

const admin = sourceText(rawAdmin);
const index = sourceText(rawIndex);

describe("cohort param validity", () => {
  it("absent, all and a slug are valid; blank/malformed are not", () => {
    expect(cohortParamValid(null)).toBe(true);
    expect(cohortParamValid(undefined)).toBe(true);
    expect(cohortParamValid("all")).toBe(true);
    expect(cohortParamValid(" ALL ")).toBe(true);
    expect(cohortParamValid("2027")).toBe(true);
    expect(cohortParamValid("")).toBe(false);
    expect(cohortParamValid("   ")).toBe(false);
    expect(cohortParamValid("../../all")).toBe(false);
    expect(cohortParamValid("Two Thousand")).toBe(false);
    expect(cohortParamValid("a".repeat(80))).toBe(false);
  });

  it("only scoped/cross reads honour it; host/instance reads do not", () => {
    expect(cohortParamHonoured("/v1/admin/content")).toBe(true);
    expect(cohortParamHonoured("/v1/admin/users")).toBe(true);
    expect(cohortParamHonoured("/v1/admin/question-banks/abc")).toBe(true);
    expect(cohortParamHonoured("/v1/admin/exams")).toBe(true);
    expect(cohortParamHonoured("/v1/admin/content/r2-keys")).toBe(false);
    expect(cohortParamHonoured("/v1/admin/content/batches")).toBe(false);
    expect(cohortParamHonoured("/v1/admin/analytics/overview")).toBe(false);
    // Confined people/access reads honour it now: the handler filters
    // to the named batch instead of aggregating under a batch URL.
    expect(cohortParamHonoured("/v1/admin/semester-requests")).toBe(true);
    expect(cohortParamHonoured("/v1/admin/tickets")).toBe(true);
    expect(cohortParamHonoured("/v1/admin/stats")).toBe(true);
    expect(cohortParamHonoured("/v1/admin/ai/status")).toBe(false);
  });

  it("handleAdmin refuses before dispatch", () => {
    expect(admin).toContain("cohortParamHonoured(path)");
    expect(admin).toContain("cohort must name a cohort, all, or be omitted");
  });
});

describe("pure selectors fail closed, never widen or fall back", () => {
  it("adminCohortScope: blank/malformed matches nothing, absent is all", () => {
    expect(adminCohortScope("2026", null, "e.cohort_id")).toEqual({ all: true, cohort: "all", clause: "", params: [] });
    for (const bad of ["", "  ", "../../all", "2027!"]) {
      expect(adminCohortScope("2026", bad, "e.cohort_id")).toEqual({ all: false, cohort: "2026", clause: " AND 1 = 0", params: [] });
    }
  });

  it("staff filterFor/usersFilterFor: blank/malformed refuse for global and scoped", () => {
    const instance = actorScopeFrom({ legacyRole: "admin", grants: [] });
    const batch = actorScopeFrom({ legacyRole: "student", grants: [{ cohortId: "2026", role: "batch_admin" }] });
    for (const actor of [instance, batch]) {
      expect(actor.filterFor("cohort_id", "", "2026")).toEqual({ ok: false });
      expect(actor.filterFor("cohort_id", "!!", "2026")).toEqual({ ok: false });
      expect(actor.usersFilterFor("", "2026")).toEqual({ ok: false });
      expect(actor.usersFilterFor("!!", "2026")).toEqual({ ok: false });
    }
    expect(instance.filterFor("cohort_id", null, "2026").ok).toBe(true);
    expect(batch.filterFor("cohort_id", null, "2026").ok).toBe(true);
  });

  it("bankCohortScope: blank/malformed matches nothing, absent keeps home/mine", () => {
    const ctx = { cohort: "2026", cohortDefault: "2026", url: new URL("https://x.example/") };
    expect(bankCohortScope(ctx, null).cohort).toBe("2026");
    expect(bankCohortScope(ctx).cohort).toBe("2026");
    for (const bad of ["", "  ", "../../all"]) {
      const scope = bankCohortScope(ctx, bad);
      expect(scope.all).toBe(false);
      expect(scope.clause).toBe(" AND 1 = 0");
      const scoped = bankCohortScope({ ...ctx, actorBatches: ["2026"] }, bad);
      expect(scoped.clause).toBe(" AND 1 = 0");
    }
    expect(bankCohortScope({ ...ctx, actorBatches: ["2026"] }, null).mine).toBe(true);
  });
});

describe("student/search/storage identity params refuse instead of clipping or widening", () => {
  it("student qstats uid must survive sanitising unchanged", () => {
    expect(index).toContain("rawStatsUid !== null && sanitizeStatsId(rawStatsUid) !== rawStatsUid");
  });

  it("search q is required and capped, not clipped", () => {
    expect(index).toContain("q must name a search of at most 200 characters");
    expect(index).not.toContain('(url.searchParams.get("q") ?? "").slice(0, 200)');
  });

  it("r2-keys prefix= does not list the whole tree", () => {
    expect(admin).toContain("prefix must name a prefix or be omitted");
  });
});
