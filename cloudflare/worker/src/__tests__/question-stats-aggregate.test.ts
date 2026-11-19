import { describe, expect, it } from "vitest";
import {
  groupChoiceRows,
  qstatsMinSample,
  toPercentages,
  QBANK_STATS_DEFAULT_MIN_SAMPLE,
} from "../question-stats-aggregate";

describe("question stats aggregation", () => {
  it("builds dense choice arrays and preserves the option-count drift guard", () => {
    const stats = groupChoiceRows([
      { qid: "q1", choice: 0, options_count: 4, count: 6 },
      { qid: "q1", choice: 2, options_count: 4, count: 4 },
    ], 5);
    expect(stats.q1).toEqual({ c: [6, 0, 4], t: 10, oc: 4 });
  });

  it("drops questions below the privacy minimum and out-of-range choices", () => {
    const stats = groupChoiceRows([
      { qid: "tiny", choice: 0, options_count: 4, count: 2 },
      { qid: "bad", choice: 99, options_count: 4, count: 50 },
      { qid: "ok", choice: 1, options_count: 4, count: 8 },
    ], 5);
    expect(Object.keys(stats)).toEqual(["ok"]);
  });

  it("min sample falls back safely and can be overridden per instance", () => {
    expect(qstatsMinSample({})).toBe(QBANK_STATS_DEFAULT_MIN_SAMPLE);
    expect(qstatsMinSample({ QBANK_STATS_MIN_SAMPLE: "nope" })).toBe(QBANK_STATS_DEFAULT_MIN_SAMPLE);
    expect(qstatsMinSample({ QBANK_STATS_MIN_SAMPLE: "1" })).toBe(1);
    expect(qstatsMinSample({ QBANK_STATS_MIN_SAMPLE: "999" })).toBe(50);
  });

  it("percentages always sum to 100 even with thirds", () => {
    const stats = groupChoiceRows([
      { qid: "q1", choice: 0, options_count: 3, count: 1 },
      { qid: "q1", choice: 1, options_count: 3, count: 1 },
      { qid: "q1", choice: 2, options_count: 3, count: 1 },
    ], 0);
    const pct = toPercentages(stats).q1;
    expect(pct.reduce((a, b) => a + b, 0)).toBe(100);
    expect(pct).toEqual([34, 33, 33]);
  });

  it("handles a zero total without dividing by zero", () => {
    expect(toPercentages({ q1: { c: [], t: 0, oc: 0 } })).toEqual({ q1: [] });
  });

  it("precomputes whole percentages aligned with the dense choice array", () => {
    const stats = groupChoiceRows([
      { qid: "q1", choice: 0, options_count: 3, count: 1 },
      { qid: "q1", choice: 1, options_count: 3, count: 2 },
      { qid: "q1", choice: 2, options_count: 3, count: 1 },
    ], 0);
    expect(toPercentages(stats)).toEqual({ q1: [25, 50, 25] });
  });
});
