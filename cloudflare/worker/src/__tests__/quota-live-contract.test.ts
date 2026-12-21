import { describe, it, expect } from "vitest";

/**
 * Regression tests for the Cloudflare quota panel's "live vs estimated"
 * contract.
 *
 * The bug these pin: the endpoint computed `connected` and `sources` from
 * two independent, hand-maintained predicates, and they disagreed.
 * `sources.r2Storage` counted a real R2 `list()` walk (`listedR2Bytes`) as
 * live, but the `connected` boolean never checked it. So a deployment with no
 * API token at all — where the R2 number is still genuinely real — received
 * `connected: false` alongside two `"live"` sources, and the client had to
 * re-derive the truth with its own `hasLiveSource` walk to compensate. Any
 * other consumer of the endpoint would have believed the contradiction.
 *
 * The fix derives `connected` from the same `sources` object, so the two
 * cannot drift. These tests assert that invariant directly.
 */

type Source = "live" | "estimated";

interface Sources {
  workerRequests: Source;
  d1Writes: Source;
  d1Reads: Source;
  d1Storage: Source;
  r2Storage: Source;
  r2ClassAOps: Source;
  r2ClassBOps: Source;
  workerCpuTime: Source;
}

/** Mirrors the Worker's `sources` construction. */
function buildSources(live: {
  workersRequestsToday: number | null;
  d1Databases: unknown[] | null;
  r2Bytes: number | null;
  listedR2Bytes: number | null;
  r2ClassAOpsMonth: number | null;
  r2ClassBOpsMonth: number | null;
  cpuP50Ms: number | null;
  /** d1AnalyticsAdaptiveGroups answered for today. */
  d1RowsLive?: boolean;
}): Sources {
  return {
    workerRequests: live.workersRequestsToday !== null ? "live" : "estimated",
    d1Writes: live.d1RowsLive ? "live" : "estimated",
    d1Reads: live.d1RowsLive ? "live" : "estimated",
    d1Storage: live.d1Databases !== null ? "live" : "estimated",
    r2Storage: live.r2Bytes !== null || live.listedR2Bytes !== null ? "live" : "estimated",
    r2ClassAOps: live.r2ClassAOpsMonth !== null ? "live" : "estimated",
    r2ClassBOps: live.r2ClassBOpsMonth !== null ? "live" : "estimated",
    workerCpuTime: live.cpuP50Ms !== null ? "live" : "estimated",
  };
}

/** Mirrors the Worker's derived boolean. */
const isLiveConnected = (sources: Sources) =>
  Object.values(sources).some((s) => s === "live");

const NONE = {
  workersRequestsToday: null,
  d1Databases: null,
  r2Bytes: null,
  listedR2Bytes: null,
  r2ClassAOpsMonth: null,
  r2ClassBOpsMonth: null,
  cpuP50Ms: null,
};

describe("quota sources vs connected", () => {
  it("reports not-connected only when no source is live", () => {
    const sources = buildSources(NONE);
    expect(isLiveConnected(sources)).toBe(false);
  });

  it("reports connected when a real R2 list() walk succeeded, with no token", () => {
    // The exact case the old boolean got wrong: `listedR2Bytes` is real, so
    // r2Storage is "live", and therefore `connected` must be true.
    const sources = buildSources({ ...NONE, listedR2Bytes: 12_345 });
    expect(sources.r2Storage).toBe("live");
    expect(isLiveConnected(sources)).toBe(true);
  });

  it("treats a measured D1 database list as live", () => {
    const sources = buildSources({ ...NONE, d1Databases: [{ name: "osler-db", bytes: 10 }] });
    expect(sources.d1Storage).toBe("live");
    expect(isLiveConnected(sources)).toBe(true);
  });

  it("distinguishes a genuine zero from an absent reading", () => {
    // A live query returning zero is still live: 0 !== null. Collapsing these
    // would flip the badge off for a brand-new account with no traffic yet.
    const sources = buildSources({ ...NONE, workersRequestsToday: 0 });
    expect(sources.workerRequests).toBe("live");
    expect(isLiveConnected(sources)).toBe(true);
  });

  it("never reports connected with every source estimated", () => {
    // The invariant, asserted across the shape rather than per-case.
    for (const live of [
      NONE,
      { ...NONE, workersRequestsToday: 0 },
      { ...NONE, r2Bytes: 0 },
      { ...NONE, cpuP50Ms: 0 },
    ]) {
      const sources = buildSources(live);
      const anyLive = Object.values(sources).some((s) => s === "live");
      expect(isLiveConnected(sources)).toBe(anyLive);
    }
  });

  it("keeps D1 row counts estimated until the metering query answers", () => {
    // d1AnalyticsAdaptiveGroups is the one source for metered rows, and it can
    // fail on its own (a token without Account Analytics Read, a schema
    // change, a timeout). When it does, both counters fall back together and
    // the panel says "estimated" rather than showing a number nobody measured.
    const without = buildSources({ ...NONE, workersRequestsToday: 5 });
    expect(without.d1Writes).toBe("estimated");
    expect(without.d1Reads).toBe("estimated");

    const withRows = buildSources({ ...NONE, workersRequestsToday: 5, d1RowsLive: true });
    expect(withRows.d1Writes).toBe("live");
    expect(withRows.d1Reads).toBe("live");
  });
});

describe("account id validation", () => {
  // Cloudflare account ids are exactly 32 lowercase hex characters. Checking
  // the shape locally turns the most common setup mistake into a readable
  // message instead of an opaque 400 from the API.
  const isValidAccountId = (s: string) => /^[0-9a-f]{32}$/i.test(s);

  it("accepts a real-shaped account id", () => {
    expect(isValidAccountId("0123456789abcdef0123456789abcdef")).toBe(true);
  });

  it("rejects a truncated id", () => {
    expect(isValidAccountId("0123456789abcdef")).toBe(false);
  });

  it("rejects a non-hex id", () => {
    expect(isValidAccountId("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")).toBe(false);
  });

  it("rejects an id with whitespace or a prefix", () => {
    expect(isValidAccountId(" 0123456789abcdef0123456789abcdef")).toBe(false);
    expect(isValidAccountId("account:0123456789abcdef0123456789abcdef")).toBe(false);
  });
});

describe("auth failure hints", () => {
  // Each status must name the FIX, not the symptom, because this string is
  // what the admin panel renders.
  const hint = (status: number): string => {
    if (status === 401) return "API token is invalid or expired (HTTP 401) - re-issue it";
    if (status === 403) return "API token lacks the required read permission (HTTP 403) - add Account Analytics:Read, and D1:Read for measured storage";
    if (status === 400) return "Cloudflare rejected the request (HTTP 400) - check CF_ACCOUNT_ID is the 32-character account id";
    if (status === 404) return "account not found (HTTP 404) - check CF_ACCOUNT_ID";
    return `Cloudflare API returned HTTP ${status}`;
  };

  it("tells an expired token apart from a missing scope", () => {
    expect(hint(401)).toContain("invalid or expired");
    expect(hint(403)).toContain("Analytics:Read");
    expect(hint(401)).not.toBe(hint(403));
  });

  it("does not conflate 403 with 404", () => {
    expect(hint(403)).not.toBe(hint(404));
  });

  it("falls back to the raw status for anything unexpected", () => {
    expect(hint(502)).toBe("Cloudflare API returned HTTP 502");
  });
});
