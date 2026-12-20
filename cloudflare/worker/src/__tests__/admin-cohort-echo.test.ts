// The admin cohort echo: what each admin read says it answered for, and that no
// admin read is left unclassified (see src/admin-cohort.ts).
import { describe, expect, it } from "vitest";
import {
  ALL_COHORTS,
  CROSS_COHORT_ADMIN_READS,
  HOST_COHORT_ADMIN_READS,
  INSTANCE_WIDE,
  SCOPED_ADMIN_READS,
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

  it("says all for a cross-cohort list even when asked for one cohort", () => {
    // The Content Studio lists every cohort's rows: that is what it returns, so
    // that is what it must say, whatever the request asked for.
    expect(echo("/v1/admin/content", "?cohort=2027")).toBe(ALL_COHORTS);
    expect(echo("/v1/admin/users")).toBe(ALL_COHORTS);
    expect(echo("/v1/admin/invites")).toBe(ALL_COHORTS);
    expect(echo("/v1/admin/exams")).toBe(ALL_COHORTS);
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
