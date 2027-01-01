import { describe, it, expect, vi, afterEach } from "vitest";
import { refreshWorkerPlan, isPaidPlan, workerOpBudget, invalidateWorkerPlan, billingSettings, isBillingConfigKnown, FREE_SAFE_BUDGET, PAID_BUDGET, MAX_BUDGET } from "../worker-plan";
import { opBudget, ledgerFrom, opReserve } from "../backfill-scope";

function env(cfg: unknown, bulk?: string | number): any {
  return {
    CONTENT: { get: vi.fn(async () => ({ text: async () => JSON.stringify(cfg) })) },
    BULK_OP_BUDGET: bulk,
  };
}

afterEach(() => invalidateWorkerPlan());

describe("plan-aware budgets", () => {
  it("defaults to the free-safe 40 with no config and no override", async () => {
    const e = env({});
    await refreshWorkerPlan(e);
    expect(isPaidPlan()).toBe(false);
    expect(workerOpBudget(e)).toBe(FREE_SAFE_BUDGET);
    expect(opBudget(e)).toBe(FREE_SAFE_BUDGET);
    expect(ledgerFrom(e).cap).toBe(FREE_SAFE_BUDGET);
  });

  it("sizes 900 when worker.paidPlan is true", async () => {
    const e = env({ worker: { paidPlan: true } });
    await refreshWorkerPlan(e);
    expect(isPaidPlan()).toBe(true);
    expect(workerOpBudget(e)).toBe(PAID_BUDGET);
    expect(ledgerFrom(e).cap).toBe(900);
    expect(opReserve(900)).toBe(32);
  });

  it("an explicit numeric override wins but is clamped to 900", async () => {
    const e = env({ worker: { paidPlan: true } }, "1200");
    await refreshWorkerPlan(e);
    expect(workerOpBudget(e)).toBe(MAX_BUDGET);
    expect(workerOpBudget(env({}, "80"))).toBe(80);
  });

  it("a failed config read keeps the last known plan, even past the TTL", async () => {
    await refreshWorkerPlan(env({ worker: { paidPlan: true } }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
    try {
      const broken = env({});
      broken.CONTENT.get = vi.fn(async () => { throw new Error("R2 down"); });
      // readWorkerConfig swallows the failure and returns null — that must NOT
      // be treated as "plan is now free".
      await refreshWorkerPlan(broken);
      expect(isPaidPlan()).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("backs off failed refreshes without dropping the last known plan", async () => {
    const now = Date.now();
    await refreshWorkerPlan(env({ worker: { paidPlan: true } }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 120_000);
    try {
      const broken = env({});
      const get = vi.fn(async () => { throw new Error("R2 down"); });
      broken.CONTENT.get = get;
      await refreshWorkerPlan(broken);
      const initial = get.mock.calls.length;
      expect(initial).toBeGreaterThan(0);
      await refreshWorkerPlan(broken);
      expect(get).toHaveBeenCalledTimes(initial);
      expect(isPaidPlan()).toBe(true);
      clock.mockReturnValue(now + 126_000);
      await refreshWorkerPlan(env({}));
      expect(isPaidPlan()).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("an admin invalidation makes the next read re-resolve the flag", async () => {
    await refreshWorkerPlan(env({ worker: { paidPlan: true } }));
    invalidateWorkerPlan();
    await refreshWorkerPlan(env({}));
    expect(isPaidPlan()).toBe(false);
  });
});

describe("plan refresh coalescing", () => {
  it("a cold-isolate burst pays one config read, not one per request", async () => {
    const e = env({ worker: { paidPlan: true } });
    const slow = e.CONTENT.get;
    e.CONTENT.get = vi.fn(async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return slow(...args);
    });
    await Promise.all(Array.from({ length: 5 }, () => refreshWorkerPlan(e)));
    expect(isPaidPlan()).toBe(true);
    // Flags lookup + plan read share the parsed-config memo slot: one R2
    // read total for the whole burst.
    expect(e.CONTENT.get).toHaveBeenCalledTimes(1);
  });
});

describe("billing known vs unknown (cold-isolate fail-open)", () => {
  const paidCfg = { worker: { billing: { paidPacks: ["qbank/paid-pack"] } } };

  it("a missing config document is known-empty: a fresh instance sells nothing", async () => {
    const e = { CONTENT: { get: vi.fn(async () => null) } };
    await refreshWorkerPlan(e as any);
    expect(isBillingConfigKnown()).toBe(true);
    expect(billingSettings().paidPacks).toEqual([]);
  });

  it("a corrupt config on a cold isolate is unknown, and empty billing is not cached as known", async () => {
    const get = vi.fn(async () => ({ text: async () => "{not json" }));
    await refreshWorkerPlan({ CONTENT: { get } } as any);
    expect(isBillingConfigKnown()).toBe(false);
    expect(billingSettings().paidPacks).toEqual([]);
    // The retry backoff bounds re-reads, but nothing was cached for the
    // plan TTL: once the config answers, billing is the real catalogue.
    const reads = get.mock.calls.length;
    await refreshWorkerPlan({ CONTENT: { get } } as any);
    expect(get.mock.calls.length).toBe(reads);
    invalidateWorkerPlan();
    await refreshWorkerPlan(env(paidCfg));
    expect(isBillingConfigKnown()).toBe(true);
    expect(billingSettings().paidPacks).toEqual(["qbank/paid-pack"]);
  });

  it("a failed first read is unknown and recovers after the backoff, not the TTL", async () => {
    const now = Date.now();
    const broken = { CONTENT: { get: vi.fn(async () => { throw new Error("R2 down"); }) } };
    await refreshWorkerPlan(broken as any);
    expect(isBillingConfigKnown()).toBe(false);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 6_000);
    try {
      await refreshWorkerPlan(env(paidCfg));
      expect(isBillingConfigKnown()).toBe(true);
      expect(billingSettings().paidPacks).toEqual(["qbank/paid-pack"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("a non-object config document is unknown, not empty", async () => {
    const e = { CONTENT: { get: vi.fn(async () => ({ text: async () => "[1,2]" })) } };
    await refreshWorkerPlan(e as any);
    expect(isBillingConfigKnown()).toBe(false);
  });

  it("a later failure keeps the last known billing known", async () => {
    await refreshWorkerPlan(env(paidCfg));
    expect(isBillingConfigKnown()).toBe(true);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
    try {
      const broken = env({});
      broken.CONTENT.get = vi.fn(async () => { throw new Error("R2 down"); });
      await refreshWorkerPlan(broken);
      expect(isBillingConfigKnown()).toBe(true);
      expect(billingSettings().paidPacks).toEqual(["qbank/paid-pack"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("invalidation returns billing to unknown until the next read answers", async () => {
    await refreshWorkerPlan(env(paidCfg));
    invalidateWorkerPlan();
    expect(isBillingConfigKnown()).toBe(false);
  });
});
