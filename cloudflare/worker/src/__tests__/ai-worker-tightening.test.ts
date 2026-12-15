import { describe, expect, it } from "vitest";
import { estimateCostUsd, findModel, isPeak } from "../../../ai-worker/src/catalog.ts";
import { buildUpstream, estimateTokens, isRetryable } from "../../../ai-worker/src/providers.ts";

// What was tightened on the DeepSeek path without a key to test it against:
// peak pricing, the output ceiling, cache isolation, the call deadline and the
// provider's answers about a key. Each of these is a place where a live call
// could have cost more than the panel said, or waited longer than a student
// would.

const flash = findModel("deepseek/deepseek-flash")!;
const pro = findModel("deepseek/deepseek-v4-pro")!;
const usage = { input: 1_000_000, output: 0, cachedInput: 0 };

describe("DeepSeek: peak pricing is counted, not ignored", () => {
  it("doubles the price inside a peak window on a weekday", () => {
    // 02:00 UTC on Monday 14 December 2026 is inside 01:00-04:00.
    const peak = new Date("2026-12-14T02:00:00Z");
    expect(isPeak(flash, peak)).toBe(true);
    expect(estimateCostUsd(flash, usage, peak)).toBeCloseTo(0.3, 9);
    expect(estimateCostUsd(flash, usage, new Date("2026-12-14T12:00:00Z"))).toBeCloseTo(0.15, 9);
  });

  it("charges the off-peak rate at the edges of the window", () => {
    expect(isPeak(flash, new Date("2026-12-14T00:59:00Z"))).toBe(false);
    expect(isPeak(flash, new Date("2026-12-14T04:00:00Z"))).toBe(false);
    expect(isPeak(flash, new Date("2026-12-14T06:00:00Z"))).toBe(true);
    expect(isPeak(flash, new Date("2026-12-14T10:00:00Z"))).toBe(false);
  });

  it("keeps the weekend off-peak all day", () => {
    // Saturday 19 and Sunday 20 December 2026.
    expect(isPeak(flash, new Date("2026-12-19T02:00:00Z"))).toBe(false);
    expect(isPeak(flash, new Date("2026-12-20T07:00:00Z"))).toBe(false);
  });

  it("applies the same windows to v4-pro, at its own prices", () => {
    const peak = new Date("2026-12-14T07:00:00Z");
    expect(estimateCostUsd(pro, usage, peak)).toBeCloseTo(1.32, 9);
    expect(estimateCostUsd(pro, usage, new Date("2026-12-14T12:00:00Z"))).toBeCloseTo(0.66, 9);
  });

  it("leaves a provider with no peak windows alone", () => {
    const openai = findModel("openai/gpt-6-luna")!;
    const at = new Date("2026-12-14T02:00:00Z");
    expect(isPeak(openai, at)).toBe(false);
    expect(estimateCostUsd(openai, usage, at)).toBeCloseTo(0.1, 9);
  });
});

describe("DeepSeek: what the request carries", () => {
  it("sends the user id so the provider's prompt cache is isolated per student", () => {
    const built = buildUpstream(flash, { body: {}, stream: false, gateway: null, userId: "user-42" });
    expect(built.body.user_id).toBe("user-42");
  });

  it("does not send a field a provider has not asked for", () => {
    const openai = findModel("openai/gpt-6-luna")!;
    const built = buildUpstream(openai, { body: {}, stream: false, gateway: null, userId: "user-42" });
    expect(built.body.user_id).toBeUndefined();
  });
});

describe("DeepSeek: failure modes are mapped, not guessed", () => {
  it("does not retry an answer about the key", () => {
    for (const status of [401, 402, 403, 429]) expect(isRetryable(status)).toBe(false);
  });

  it("retries only what a second attempt could fix", () => {
    for (const status of [408, 425, 500, 502, 503, 504]) expect(isRetryable(status)).toBe(true);
    expect(isRetryable(400)).toBe(false);
    expect(isRetryable(404)).toBe(false);
  });

  it("estimates a token count from text when the provider reported none", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("a".repeat(401))).toBe(101);
  });
});
