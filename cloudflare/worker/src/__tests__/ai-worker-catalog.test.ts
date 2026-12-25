import { describe, expect, it } from "vitest";
import {
  MODEL_CATALOG,
  clampMaxTokens,
  estimateCostUsd,
  findModel,
  isSupportedProvider,
  modelKind,
  modelsOfKind,
} from "../../../ai-worker/src/catalog.ts";

const flash = findModel("deepseek/deepseek-flash")!;

// DeepSeek doubles its rates in two weekday windows (01:00-04:00 and
// 06:00-10:00 UTC), and estimateCostUsd reads the clock when no instant is
// given. Pinning one here keeps these tests about the arithmetic instead of
// about what time the suite happened to run: unpinned, they failed every
// weekday morning and passed every evening. On 17 Dec at 07:35 UTC the code
// returned exactly 2x the expected figure, which was the multiplier doing its
// job while the assertion expected the off-peak price.
const OFF_PEAK = new Date("2026-12-16T12:00:00Z"); // Wednesday, noon UTC
const PEAK = new Date("2026-12-16T07:00:00Z"); // Wednesday, inside 06:00-10:00

describe("AI worker: cost estimation", () => {
  it("prices a 900-in, 400-out explanation at the off-peak rate", () => {
    // 900 * 0.15/M + 400 * 0.60/M = 0.000135 + 0.00024
    expect(estimateCostUsd(flash, { input: 900, output: 400, cachedInput: 0 }, OFF_PEAK)).toBeCloseTo(0.000375, 9);
  });

  it("doubles that price inside DeepSeek's peak window", () => {
    const usage = { input: 900, output: 400, cachedInput: 0 };
    const offPeak = estimateCostUsd(flash, usage, OFF_PEAK);
    expect(estimateCostUsd(flash, usage, PEAK)).toBeCloseTo(offPeak * 2, 9);
  });

  it("leaves the weekend at the off-peak rate", () => {
    // Saturday 07:00 UTC sits inside a peak window but not on a peak day.
    const saturday = new Date("2026-12-19T07:00:00Z");
    const usage = { input: 900, output: 400, cachedInput: 0 };
    expect(estimateCostUsd(flash, usage, saturday)).toBeCloseTo(estimateCostUsd(flash, usage, OFF_PEAK), 9);
  });

  it("bills cached input at its own rate", () => {
    const uncached = estimateCostUsd(flash, { input: 1000, output: 0, cachedInput: 0 }, OFF_PEAK);
    const cached = estimateCostUsd(flash, { input: 1000, output: 0, cachedInput: 1000 }, OFF_PEAK);
    expect(cached).toBeLessThan(uncached);
    // 1000 cached tokens at $0.003 per 1M
expect(cached).toBeCloseTo(0.000003, 12);
  });

  it("never reports a free call for real tokens", () => {
    for (const entry of MODEL_CATALOG) {
      expect(estimateCostUsd(entry, { input: 1, output: 1, cachedInput: 0 })).toBeGreaterThan(0);
    }
  });
});

describe("AI worker: catalog integrity", () => {
  it("gives every model a provider this worker can reach", () => {
    for (const entry of MODEL_CATALOG) expect(isSupportedProvider(entry.provider)).toBe(true);
  });

  it("uses provider/model ids that agree with their provider field", () => {
    for (const entry of MODEL_CATALOG) expect(entry.id.startsWith(`${entry.provider}/`)).toBe(true);
  });

  it("has no duplicate ids", () => {
    const ids = MODEL_CATALOG.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("refuses an unknown model", () => {
    expect(findModel("nobody/nothing")).toBeNull();
  });

  it("catalogues Gemini Decision 2 as a decision model, not a chat model", () => {
    const decision = findModel("google/gemini-decision-2")!;
    expect(decision).not.toBeNull();
    expect(modelKind(decision)).toBe("decision");
    expect(decision.priceOut).toBe(0);
    expect(modelsOfKind("decision")).toEqual([decision]);
    expect(modelsOfKind("chat")).not.toContain(decision);
    // ~600 input tokens a written answer, zero output: well under a cent.
    expect(estimateCostUsd(decision, { input: 600, output: 0, cachedInput: 0 })).toBeCloseTo(0.00006, 9);
  });
});

describe("AI worker: output cap", () => {
  it("falls back to a small default rather than a model maximum", () => {
    expect(clampMaxTokens(flash, undefined)).toBe(2_048);
    expect(clampMaxTokens(flash, "lots")).toBe(2_048);
    expect(clampMaxTokens(flash, -5)).toBe(2_048);
  });

  it("honours a sane request and caps an insane one", () => {
    expect(clampMaxTokens(flash, 512)).toBe(512);
    // The app's own ceiling, not the model's 384K maximum: an answer that long
    // is a bug, and a bill nobody approved.
    expect(clampMaxTokens(flash, 999_999)).toBe(8_192);
    expect(clampMaxTokens(flash, 8_192)).toBe(8_192);
  });
});
