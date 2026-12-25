import { describe, expect, it } from "vitest";
import {
  AI_FEATURES,
  DEFAULT_ALLOWANCE,
  allowanceFor,
  cachePolicyFor,
  featureConfig,
  fromMicroUsd,
  overAllowance,
  readAiSettings,
  resolveFunding,
  targetsFromModels,
  toMicroUsd,
} from "../ai-policy";

describe("AI funding: who pays", () => {
  it("uses the student's key whenever they have one for that provider", () => {
    expect(
      resolveFunding({ featureEnabled: true, providerAllowed: true, hasStudentKey: true, hasInstanceKey: true }),
    ).toBe("student");
  });

  it("falls back to the instance key only when the student has none", () => {
    expect(
      resolveFunding({ featureEnabled: true, providerAllowed: true, hasStudentKey: false, hasInstanceKey: true }),
    ).toBe("instance");
  });

  it("is off, not borrowed, when neither exists", () => {
    // The locked rule: no key anywhere means the feature is off. There is no
    // branch that spends the other payer's account.
    expect(
      resolveFunding({ featureEnabled: true, providerAllowed: true, hasStudentKey: false, hasInstanceKey: false }),
    ).toBe("off");
  });

  it("is off when the feature is disabled, even if a key exists", () => {
    expect(
      resolveFunding({ featureEnabled: false, providerAllowed: true, hasStudentKey: true, hasInstanceKey: true }),
    ).toBe("off");
  });

  it("is off when the provider is not one the admin allows", () => {
    expect(
      resolveFunding({ featureEnabled: true, providerAllowed: false, hasStudentKey: true, hasInstanceKey: true }),
    ).toBe("off");
  });
});

describe("AI funding: the ceiling belongs to whoever pays", () => {
  const settings = readAiSettings({});

  it("gives a student-funded call no instance ceiling at all", () => {
    // Constraint: the instance must never refuse a call it is not paying for.
    expect(allowanceFor("student", featureConfig(settings, "tutor"), settings)).toBeNull();
  });

  it("gives an instance-funded call the configured daily allowance", () => {
    expect(allowanceFor("instance", featureConfig(settings, "tutor"), settings)).toEqual(DEFAULT_ALLOWANCE);
  });

  it("lets a feature carry its own allowance", () => {
    const custom = readAiSettings({ features: { grade: { allowance: { tokensPerDay: 5_000, usdPerDay: 2 } } } });
    expect(allowanceFor("instance", featureConfig(custom, "grade"), custom)).toEqual({
      tokensPerDay: 5_000,
      usdPerDay: 2,
    });
  });
});

describe("AI budget enforcement", () => {
  it("never refuses when there is no allowance to spend", () => {
    expect(overAllowance({ tokensToday: 10_000_000, usdToday: 99 }, null)).toEqual({ over: false });
  });

  it("refuses at the token ceiling", () => {
    expect(overAllowance({ tokensToday: DEFAULT_ALLOWANCE.tokensPerDay, usdToday: 0 }, DEFAULT_ALLOWANCE)).toEqual({
      over: true,
      reason: "tokens",
    });
  });

  it("refuses at the spend ceiling", () => {
    expect(overAllowance({ tokensToday: 1, usdToday: DEFAULT_ALLOWANCE.usdPerDay }, DEFAULT_ALLOWANCE)).toEqual({
      over: true,
      reason: "spend",
    });
  });

  it("allows a call under both ceilings", () => {
    expect(
      overAllowance(
        { tokensToday: DEFAULT_ALLOWANCE.tokensPerDay - 1, usdToday: DEFAULT_ALLOWANCE.usdPerDay - 0.01 },
        DEFAULT_ALLOWANCE,
      ),
    ).toEqual({ over: false });
  });
});

describe("AI cache policy", () => {
  const settings = readAiSettings({ features: { explain: { cache: true, cacheTtlSec: 3600 } } });

  it("is off for a student-funded call even when the feature opted in", () => {
    expect(cachePolicyFor("student", featureConfig(settings, "explain"))).toEqual({ enabled: false });
  });

  it("follows the feature for an instance-funded call", () => {
    expect(cachePolicyFor("instance", featureConfig(settings, "explain"))).toEqual({ enabled: true, ttlSec: 3600 });
  });

  it("is off by default, because a cached answer is shared between students", () => {
    const defaults = readAiSettings({});
    for (const feature of AI_FEATURES) {
      expect(cachePolicyFor("instance", featureConfig(defaults, feature))).toEqual({ enabled: false });
    }
  });
});

describe("AI settings parsing", () => {
  it("falls back to defaults for a missing or hostile section", () => {
    for (const raw of [null, undefined, "nope", 42, []]) {
      const settings = readAiSettings(raw);
      expect(settings.providers).toEqual(["google"]);
      expect(settings.logPayloads).toBe(false);
      expect(featureConfig(settings, "tutor")).not.toBeNull();
    }
  });

  it("defaults every feature to Google, the instance provider", () => {
    const settings = readAiSettings({});
    expect(settings.providers).toEqual(["google"]);
    for (const feature of AI_FEATURES) {
      // Decisions grading is the one non-chat feature: its Google default is
      // the decision model, not Flash-Lite.
      expect(featureConfig(settings, feature)?.model).toBe(
        feature === "decisions" ? "google/gemini-decision-2" : "google/gemini-3.5-flash-lite",
      );
    }
    expect(settings.voice?.model).toBe("google/gemini-4-live");
  });

  it("refuses a feature the app does not ship", () => {
    expect(featureConfig(readAiSettings({}), "delete_everything")).toBeNull();
  });

  it("treats a payload-logging flag as opt-in only", () => {
    expect(readAiSettings({ logPayloads: "true" }).logPayloads).toBe(false);
    expect(readAiSettings({ logPayloads: true }).logPayloads).toBe(true);
  });

  it("only accepts a gateway with both an account and an id", () => {
    expect(readAiSettings({ gateway: { accountId: "a" } }).gateway).toBeNull();
    expect(readAiSettings({ gateway: { accountId: "a", id: "g" } }).gateway).toEqual({ accountId: "a", id: "g" });
  });
});

describe("AI targets", () => {
  it("splits provider/model ids and keeps fallback order", () => {
    expect(targetsFromModels("deepseek/deepseek-flash", ["openai/gpt-6-luna"])).toEqual([
      { provider: "deepseek", model: "deepseek/deepseek-flash" },
      { provider: "openai", model: "openai/gpt-6-luna" },
    ]);
  });

  it("ignores a model id with no provider prefix", () => {
    expect(targetsFromModels("deepseek-flash", undefined)).toEqual([]);
  });
});

describe("micro-dollar accounting", () => {
  it("round-trips without drifting", () => {
    expect(toMicroUsd(0.000375)).toBe(375);
    expect(fromMicroUsd(375)).toBe(0.000375);
    expect(toMicroUsd(0)).toBe(0);
    expect(toMicroUsd(-1)).toBe(0);
  });

  it("keeps a thousand small calls exact", () => {
    let micros = 0;
    for (let i = 0; i < 1_000; i += 1) micros += toMicroUsd(0.000375);
    expect(micros).toBe(375_000);
    expect(fromMicroUsd(micros)).toBe(0.375);
  });
});
