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

  it("accepts a name with surrounding space; blank/malformed echo host, never all", () => {
    expect(echo("/v1/admin/question-banks", "?cohort=%202027%20", "2026")).toBe("2027");
    // Blank/malformed is refused with a 400 by the handler (round 80);
    // the echo on that refusal names the host, never `all`.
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
    expect(echo("/v1/admin/ai/status", "?cohort=2027")).toBe(INSTANCE_WIDE);
    expect(echo("/v1/admin/ai/caps")).toBe(INSTANCE_WIDE);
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
  });

  it("treats all as the same view spelled out", () => {
    expect(scope("all")).toEqual({ all: true, cohort: ALL_COHORTS, clause: "", params: [] });
    expect(scope("ALL")).toEqual({ all: true, cohort: ALL_COHORTS, clause: "", params: [] });
  });

  it("narrows to a named cohort, on the column it is given", () => {
    expect(scope("2027")).toEqual({ all: false, cohort: "2027", clause: " AND co.cohort_id = ?", params: ["2027"] });
    expect(adminCohortScope("2026", "2027", "e.cohort_id").clause).toBe(" AND e.cohort_id = ?");
  });

  it("fails closed on a blank/malformed name rather than widening or falling back", () => {
    for (const bad of ["", "  ", "Two Thousand", "../etc", "2027!", "a".repeat(80)]) {
      expect(scope(bad)).toEqual({ all: false, cohort: "2026", clause: " AND 1 = 0", params: [] });
    }
  });
});

import { adminWriteKind } from "../admin-cohort";

describe("admin write kind and echo honesty", () => {
  const writeEcho = (path: string, query = "", cohort = "2026", method = "POST") =>
    cohortEchoFor(path, new URL(`https://school.example${path}${query}`), { COHORT: cohort }, method);

  it("classifies authoring, target and instance writes", () => {
    expect(adminWriteKind("/v1/admin/content")).toBe("authoring");
    expect(adminWriteKind("/v1/admin/content/upload-file")).toBe("authoring");
    expect(adminWriteKind("/v1/admin/content/11111111-1111-4111-8111-000000000001/approve")).toBe("target");
    expect(adminWriteKind("/v1/admin/question-banks")).toBe("authoring");
    expect(adminWriteKind("/v1/admin/question-banks/bank-1")).toBe("target");
    expect(adminWriteKind("/v1/admin/exams")).toBe("authoring");
    expect(adminWriteKind("/v1/admin/exams/folders")).toBe("authoring");
    expect(adminWriteKind("/v1/admin/exams/exam-1/release")).toBe("target");
    expect(adminWriteKind("/v1/admin/curriculum")).toBe("authoring");
    expect(adminWriteKind("/v1/admin/cohorts")).toBe("instance");
    expect(adminWriteKind("/v1/admin/config")).toBe("instance");
    expect(adminWriteKind("/v1/admin/billing/plans")).toBe("instance");
    expect(adminWriteKind("/v1/admin/tokens")).toBe("instance");
    expect(adminWriteKind("/v1/admin/ai/caps")).toBe("instance");
    expect(adminWriteKind("/v1/admin/users/user-1")).toBe("instance");
    expect(adminWriteKind("/v1/admin/invites")).toBe("instance");
    expect(adminWriteKind("/v1/admin/staff-grants")).toBe("instance");
  });

  it("confined people/access reads echo the named batch, all pathless", () => {
    for (const path of [
      "/v1/admin/tickets", "/v1/admin/access/requests", "/v1/admin/access/semester-requests",
      "/v1/admin/semester-requests", "/v1/admin/entitlements", "/v1/admin/billing/access",
      "/v1/admin/badges", "/v1/admin/question-flags", "/v1/admin/stats",
    ]) {
      expect(echo(path, "?cohort=2027", "2026")).toBe("2027");
      expect(echo(path)).toBe(ALL_COHORTS);
      // Named workspace with no surviving ?cohort= still echoes the batch.
      expect(cohortEchoFor(path, new URL(`https://school.example${path}`), { COHORT: "2027", WORKSPACE_NAMED: true })).toBe("2027");
    }
  });

  it("named-workspace people/access writes echo the batch; instance acts stay instance", () => {
    const named = (path: string, method = "POST") =>
      cohortEchoFor(path, new URL(`https://school.example${path}`), { COHORT: "2027", WORKSPACE_NAMED: true }, method);
    for (const [path, method] of [
      ["/v1/admin/tickets/t1", "PATCH"], ["/v1/admin/users/u1", "PATCH"],
      ["/v1/admin/invites", "POST"], ["/v1/admin/staff-grants", "POST"],
      ["/v1/admin/access/requests/decide", "POST"], ["/v1/admin/semester-requests/r1/approve", "POST"],
      ["/v1/admin/entitlements", "POST"], ["/v1/admin/question-flags/status", "PATCH"],
      ["/v1/admin/question-flags/recompute", "POST"], ["/v1/admin/cohorts/2027/semesters", "POST"],
      ["/v1/admin/cohorts/2027", "PATCH"], ["/v1/admin/semesters/2027-s1", "PATCH"],
      ["/v1/admin/announcements", "POST"],
    ] as const) {
      expect(named(path, method)).toBe("2027");
    }
    expect(named("/v1/admin/question-flags/settings", "PUT")).toBe(INSTANCE_WIDE);
    expect(named("/v1/admin/ai/instance-key", "PUT")).toBe(INSTANCE_WIDE);
    expect(named("/v1/admin/ai/assistant", "POST")).toBe("2027");
    expect(named("/v1/admin/config", "PUT")).toBe(INSTANCE_WIDE);
    expect(named("/v1/admin/cohorts", "POST")).toBe(INSTANCE_WIDE);
    expect(named("/v1/admin/config", "PUT")).toBe(INSTANCE_WIDE);
    expect(named("/v1/admin/billing/plans", "PUT")).toBe(INSTANCE_WIDE);
  });

  it("only workspace-bound writes claim a batch", () => {
    expect(writeEcho("/v1/admin/content", "?cohort=2026")).toBe("2026");
    expect(writeEcho("/v1/admin/config", "?cohort=2026", "2026", "PUT")).toBe(INSTANCE_WIDE);
    expect(writeEcho("/v1/admin/cohorts")).toBe(INSTANCE_WIDE);
    expect(writeEcho("/v1/admin/users/user-1", "", "2026", "PATCH")).toBe(INSTANCE_WIDE);
    expect(writeEcho("/v1/admin/question-banks/bank-1", "?cohort=all", "2026", "PATCH")).toBe(ALL_COHORTS);
    expect(writeEcho("/v1/admin/question-banks/bank-1", "?cohort=2027", "2027", "PATCH")).toBe("2027");
  });
});
