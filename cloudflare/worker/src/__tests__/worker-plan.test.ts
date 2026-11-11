import { describe, it, expect, beforeEach } from "vitest";
import { planFromConfig, currentPlan, invalidatePlan, refreshPlan } from "../worker-plan";

/** A stand-in R2 binding that serves one config document. */
function fakeBucket(doc: unknown | null): { CONTENT: { get: (key: string) => Promise<{ text: () => Promise<string> } | null> }; reads: number } {
  const bucket = {
    reads: 0,
    CONTENT: {
      async get(key: string) {
        bucket.reads += 1;
        if (doc === null) return null;
        return { text: async () => JSON.stringify(doc) };
      },
    },
  };
  return bucket as never;
}

describe("planFromConfig", () => {
  it("reads an explicit true", () => {
    expect(planFromConfig({ worker: { paidPlan: true } })).toBe("paid");
  });

  it("treats anything else as free", () => {
    // The flag declares a fact about the Cloudflare account, so a typo must
    // never buy a bigger budget than the plan actually grants.
    expect(planFromConfig({ worker: { paidPlan: false } })).toBe("free");
    expect(planFromConfig({ worker: { paidPlan: "true" } })).toBe("free");
    expect(planFromConfig({ worker: { paidPlan: 1 } })).toBe("free");
    expect(planFromConfig({ worker: {} })).toBe("free");
    expect(planFromConfig({ worker: null })).toBe("free");
    expect(planFromConfig({ worker: [] })).toBe("free");
    expect(planFromConfig({})).toBe("free");
    expect(planFromConfig(null)).toBe("free");
    expect(planFromConfig("paid")).toBe("free");
    expect(planFromConfig([{ worker: { paidPlan: true } }])).toBe("free");
  });
});

describe("refreshPlan", () => {
  beforeEach(() => invalidatePlan());

  it("resolves the plan from the instance config", async () => {
    const bucket = fakeBucket({ worker: { paidPlan: true } });
    expect(await refreshPlan(bucket)).toBe("paid");
    expect(currentPlan()).toBe("paid");
  });

  it("falls back to free when there is no config at all", async () => {
    const bucket = fakeBucket(null);
    expect(await refreshPlan(bucket)).toBe("free");
    expect(currentPlan()).toBe("free");
  });

  it("keeps the last known plan when the read fails", async () => {
    // A paid instance, then a broken bucket: the plan must not flip to free
    // mid-import because R2 hiccuped.
    await refreshPlan(fakeBucket({ worker: { paidPlan: true } }));
    invalidatePlan();
    const broken = {
      CONTENT: {
        async get() {
          throw new Error("R2 unavailable");
        },
      },
    } as never;
    expect(await refreshPlan(broken)).toBe("paid");
    expect(currentPlan()).toBe("paid");
  });

  it("caches the read and re-reads after an invalidation", async () => {
    const bucket = fakeBucket({ worker: { paidPlan: true } });
    await refreshPlan(bucket);
    await refreshPlan(bucket);
    expect(bucket.reads).toBe(1);
    invalidatePlan();
    await refreshPlan(bucket);
    expect(bucket.reads).toBe(2);
  });
});
