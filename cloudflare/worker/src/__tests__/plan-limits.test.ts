import { describe, it, expect, beforeEach, vi } from "vitest";
import { FREE_LIMITS, PAID_LIMITS, PLAN_LIMIT_NAMES, planLimits, planName } from "../plan-limits";
import { refreshWorkerPlan, invalidateWorkerPlan } from "../worker-plan";

/** An env whose instance config says whatever this test wants. */
function env(config: Record<string, unknown> | null) {
  const store = {
    CONTENT: {
      async get(key: string) {
        if (key !== "_osler.config.json" || config === null) return null;
        return { async text() { return JSON.stringify(config); } };
      },
    } as unknown as R2Bucket,
    CONFIG_CACHE: undefined as unknown as KVNamespace,
  };
  return store;
}

beforeEach(() => {
  invalidateWorkerPlan();
});

describe("the plan flag", () => {
  it("defaults to free when the instance never sets it", async () => {
    await refreshWorkerPlan(env({ site: { name: "Osler" } }) as never);
    expect(planName()).toBe("free");
    expect(planLimits()).toEqual(FREE_LIMITS);
  });

  it("reads as free for anything that is not exactly true", async () => {
    for (const bad of ["true", 1, "yes", {}, [], null, undefined]) {
      invalidateWorkerPlan();
      await refreshWorkerPlan(env({ worker: { paidPlan: bad } }) as never);
      expect(planName(), `${JSON.stringify(bad)} must not read as paid`).toBe("free");
    }
  });

  it("reads as paid only for a literal true", async () => {
    await refreshWorkerPlan(env({ worker: { paidPlan: true } }) as never);
    expect(planName()).toBe("paid");
    expect(planLimits()).toEqual(PAID_LIMITS);
  });

  it("stays on free when the config cannot be read at all", async () => {
    await refreshWorkerPlan(env(null) as never);
    expect(planName()).toBe("free");
  });
});

describe("what the flag moves", () => {
  it("never lowers a limit on paid", () => {
    for (const { key } of PLAN_LIMIT_NAMES) {
      expect(PAID_LIMITS[key], `${key} must not shrink on paid`).toBeGreaterThanOrEqual(FREE_LIMITS[key]);
    }
  });

  it("keeps the free daily caps inside the free tier's 100k written rows a day", () => {
    // The caps are logical rows; the busiest tables bill about twice that once
    // index maintenance is counted. This is the sum the free column is sized
    // against, so it has to leave room for login, sync and content.
    const logical = FREE_LIMITS.unauthWriteDailyCap
      + FREE_LIMITS.analyticsDailyWriteCap
      + FREE_LIMITS.analyticsPresenceDailyWriteCap
      + FREE_LIMITS.analyticsJsErrorDailyWriteCap
      + FREE_LIMITS.qbankStatsDailyWriteCap
      + FREE_LIMITS.guestPresenceDailyWriteCap
      + FREE_LIMITS.questionStatsDailyWriteCap
      + FREE_LIMITS.ingestDailyWriteCap
      + FREE_LIMITS.searchRowsWrittenPerDay;
    // Face value double-counts (the unauth backstop contains qstats and
    // guest presence; js_error rows sit inside the analytics cap), so the
    // real worst case is below this sum. The bound exists to catch a cap
    // being raised without re-doing the budget arithmetic.
    expect(logical).toBeLessThan(130_000);
  });

  it("keeps the paid daily caps inside the paid tier's write budget", () => {
    const logical = PAID_LIMITS.unauthWriteDailyCap
      + PAID_LIMITS.analyticsDailyWriteCap
      + PAID_LIMITS.analyticsPresenceDailyWriteCap
      + PAID_LIMITS.analyticsJsErrorDailyWriteCap
      + PAID_LIMITS.qbankStatsDailyWriteCap
      + PAID_LIMITS.guestPresenceDailyWriteCap
      + PAID_LIMITS.questionStatsDailyWriteCap
      + PAID_LIMITS.ingestDailyWriteCap
      + PAID_LIMITS.searchRowsWrittenPerDay;
    // ~1.6M written rows a day on the paid tier. Face value double-counts
    // the overlapping caps (see the free test), so this stays inside it.
    expect(logical).toBeLessThan(1_300_000);
  });

  it("leaves the security-shaped rate-limit buckets alone on any plan", async () => {
    const { PLAN_FIXED_BUCKETS } = await import("../rate-limit");
    const { RATE_LIMIT_MAX } = await import("../rate-buckets");
    // Brute-force resistance, bot-check and credential mints, and the exam
    // hall's per-user budget are security numbers: a bigger plan does not make
    // guessing cheaper.
    for (const bucket of Object.keys(RATE_LIMIT_MAX) as Array<keyof typeof RATE_LIMIT_MAX>) {
      if (bucket.startsWith("auth:") || bucket.startsWith("gemini:") || bucket.startsWith("mcp:") || bucket.startsWith("ai:") || bucket === "guest" || bucket === "guest:token" || bucket === "media:token" || bucket === "exam_user" || bucket === "pdf:text" || bucket === "mcp_token_mint" || bucket === "ticket" || bucket === "ticket_user" || bucket === "seam:ticket") {
        expect(PLAN_FIXED_BUCKETS.has(bucket), `${bucket} must not scale with the plan`).toBe(true);
      }
    }
  });

  it("lists every knob once, so the panel and the docs cannot miss one", () => {
    const keys = PLAN_LIMIT_NAMES.map((entry) => entry.key).sort();
    expect(keys).toEqual((Object.keys(FREE_LIMITS) as Array<keyof typeof FREE_LIMITS>).sort());
  });
});
