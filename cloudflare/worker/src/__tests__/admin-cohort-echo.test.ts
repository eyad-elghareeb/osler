// The admin cohort echo: what each admin read says it answered for, and that no
// admin read is left unclassified (see src/admin-cohort.ts).
import { describe, expect, it } from "vitest";
import {
  ALL_COHORTS,
  CROSS_COHORT_ADMIN_READS,
  HOST_COHORT_ADMIN_READS,
  INSTANCE_WIDE,
  SCOPED_ADMIN_READS,
  adminCohortScope,
  cohortEchoFor,
} from "../admin-cohort";

const echo = (path: string, query = "", cohort = "default") =>
  cohortEchoFor(path, new URL(`https://school.example${path}${query}`), { COHORT: cohort });

describe("what an admin read says it answered for", () => {
  it("names the cohort a scoped read was asked for", () => {
    expect(echo("/v1/admin/question-banks", "?cohort=2027", "2026")).toBe("2027");
    expect(echo("/v1/admin/qbank-analysis/runs", "?cohort=2027")).toBe("2027");
  });

  it("says all when a scoped read was asked for every cohort", () => {
    expect(echo("/v1/admin/question-banks", "?cohort=all")).toBe(ALL_COHORTS);
    expect(echo("/v1/admin/qbank-analysis", "?cohort=ALL")).toBe(ALL_COHORTS);
  });

  it("accepts a name with surrounding space, and narrows on a malformed one", () => {
    expect(echo("/v1/admin/question-banks", "?cohort=%202027%20", "2026")).toBe("2027");
    // A name that survives trimming and matches the cohort-id rule is used as
    // given; anything else falls back to the request's own cohort.
    for (const bad of ["", "Two Thousand", "../etc", "a".repeat(80), "2027!"]) {
      expect(echo("/v1/admin/question-banks", `?cohort=${encodeURIComponent(bad)}`, "2026")).toBe("2026");
    }
  });

  it("says all for a cross-cohort list that was not narrowed", () => {
    // These lists answer for every cohort unless asked otherwise, and the echo
    // says exactly that - it is the state the Content Studio opens in.
    for (const path of ["/v1/admin/content", "/v1/admin/content/pending", "/v1/admin/users", "/v1/admin/invites", "/v1/admin/exams"]) {
      expect(echo(path)).toBe(ALL_COHORTS);
      expect(echo(path, "?cohort=all")).toBe(ALL_COHORTS);
    }
  });

  it("narrows the echo exactly as the read narrows", () => {
    // An echo that says `all` over a filtered response would be worse than no
    // echo, so these follow the same four cases as the scope itself.
    for (const path of ["/v1/admin/content", "/v1/admin/content/pending", "/v1/admin/users", "/v1/admin/invites", "/v1/admin/exams"]) {
      expect(echo(path, "?cohort=2027", "2026")).toBe("2027");
      expect(echo(path, "?cohort=Two%20Thousand", "2026")).toBe("2026");
    }
  });

  it("names the host cohort for a read that follows the host, parameter or not", () => {
    expect(echo("/v1/admin/content/r2-keys", "?cohort=all", "2026")).toBe("2026");
    expect(echo("/v1/admin/content/by-r2-key", "", "2027")).toBe("2027");
    expect(echo("/v1/admin/search/status", "?cohort=2027", "2026")).toBe("2026");
  });

  it("says instance for a read with no cohort dimension", () => {
    expect(echo("/v1/admin/stats")).toBe(INSTANCE_WIDE);
    expect(echo("/v1/admin/analytics/overview", "?cohort=2027")).toBe(INSTANCE_WIDE);
    expect(echo("/v1/admin/curriculum")).toBe(INSTANCE_WIDE);
  });

  it("classifies the longest matching path, so a storage read is not a list", () => {
    expect(echo("/v1/admin/content/r2-keys")).toBe("default");
    expect(echo("/v1/admin/content")).toBe(ALL_COHORTS);
  });
});

describe("the scope a narrowing read applies", () => {
  const scope = (requested: string | null, host = "2026") => adminCohortScope(host, requested, "co.cohort_id");

  it("adds no predicate when the parameter is absent, which is today's behaviour", () => {
    expect(scope(null)).toEqual({ all: true, cohort: ALL_COHORTS, clause: "", params: [] });
    expect(scope("")).toEqual({ all: true, cohort: ALL_COHORTS, clause: "", params: [] });
  });

  it("treats all as the same view spelled out", () => {
    expect(scope("all")).toEqual({ all: true, cohort: ALL_COHORTS, clause: "", params: [] });
    expect(scope("ALL")).toEqual({ all: true, cohort: ALL_COHORTS, clause: "", params: [] });
  });

  it("narrows to a named cohort, on the column it is given", () => {
    expect(scope("2027")).toEqual({ all: false, cohort: "2027", clause: " AND co.cohort_id = ?", params: ["2027"] });
    expect(adminCohortScope("2026", "2027", "e.cohort_id").clause).toBe(" AND e.cohort_id = ?");
  });

  it("narrows a malformed name to the request's own cohort rather than widening", () => {
    for (const bad of ["Two Thousand", "../etc", "2027!", "a".repeat(80)]) {
      expect(scope(bad)).toEqual({ all: false, cohort: "2026", clause: " AND co.cohort_id = ?", params: ["2026"] });
    }
  });
});
