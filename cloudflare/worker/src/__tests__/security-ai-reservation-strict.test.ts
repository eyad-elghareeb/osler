import { describe, expect, it } from "vitest";
import { reserveUsage } from "../ai";
import { bumpDailyCounters, bumpDailyCountersStrict } from "../shared/daily";
import { webhookHostAllowed } from "../webhook-url";
import { legacyVoiceSessionSeconds } from "../ai-policy";
import { customModelEntry } from "../../../ai-worker/src/catalog.ts";

/**
 * Security lane (AI budget): a reservation is only a reservation if the
 * write landed. The best-effort counter bump swallowed D1 failures, so
 * reserve-then-check degraded to check-then-record exactly when the
 * ledger was sick: the check read the old total, passed, and parallel
 * calls each spent against the same remaining allowance.
 */

describe("strict reservation bump", () => {
  it("reserveUsage uses the strict bump and propagates its failure", async () => {
    let bestEffortCalls = 0;
    const ctx = {
      env: {},
      bumpDailyCounter: async () => undefined,
      bumpDailyCounters: async () => { bestEffortCalls += 1; },
      bumpDailyCountersStrict: async () => { throw new Error("D1 unavailable"); },
    } as any;
    await expect(
      reserveUsage(ctx, "instance", "student-1", "tutor", { tokens: 100, micros: 50 }),
    ).rejects.toThrow("D1 unavailable");
    expect(bestEffortCalls).toBe(0);
  });

  it("bumpDailyCountersStrict throws when the batch fails; the best-effort bump still swallows", async () => {
    const env = {
      DB: {
        prepare: () => ({ bind: () => ({}) }),
        batch: async () => { throw new Error("batch failed"); },
      },
    } as any;
    await expect(bumpDailyCountersStrict(env, [["ai_cost_micros_inst:u1", 10]]))
      .rejects.toThrow("batch failed");
    await expect(bumpDailyCounters(env, [["ai_cost_micros_inst:u1", 10]]))
      .resolves.toBeUndefined();
  });
});

describe("legacy voice minutes reservation", () => {
  it("clamps the session to the minutes left, refuses below the floor", () => {
    // 10-minute cap, 9 used, 10-minute ceiling: one minute, not ten.
    expect(legacyVoiceSessionSeconds(9 * 60_000, 10, 600, 30)).toBe(60);
    expect(legacyVoiceSessionSeconds(0, 10, 600, 30)).toBe(600);
    expect(legacyVoiceSessionSeconds(10 * 60_000, 10, 600, 30)).toBe(0);
    expect(legacyVoiceSessionSeconds(9 * 60_000 + 45_000, 10, 600, 30)).toBe(0);
    // No cap: the ceiling stands.
    expect(legacyVoiceSessionSeconds(999 * 60_000, null, 600, 30)).toBe(600);
  });
});

describe("discovery probe host limit", () => {
  it("honours a caller-named per-host limit, keyed by registrable domain", () => {
    const at = Date.now();
    const host = `probe-${Math.random().toString(36).slice(2)}.example.net`;
    for (let i = 0; i < 3; i += 1) {
      expect(webhookHostAllowed(`a${i}.${host}`, at, 3)).toBe(true);
    }
    expect(webhookHostAllowed(`fresh.${host}`, at, 3)).toBe(false);
  });
});

describe("custom provider base normalization", () => {
  it("stores the canonical base the key-scope comparison vetted", () => {
    const entry = customModelEntry({
      id: "custom-one",
      baseUrl: "https://provider.example/api/%2e%2e/other/",
      model: { model: "m1", priceIn: 1, priceOut: 2 },
    });
    expect(entry?.customBaseUrl).toBe("https://provider.example/other");
  });
});
