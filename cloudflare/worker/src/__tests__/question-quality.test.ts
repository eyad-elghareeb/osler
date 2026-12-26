import { describe, it, expect, beforeEach } from "vitest";
import {
  parsePackAnswerKey,
  sessionItemDeltas,
  sessionItemCounters,
  difficultyIndex,
  pointBiserial,
  histogramQuantile,
  optionUptake,
  problemFlags,
  difficultyBand,
  discriminationBand,
  itemMetrics,
  emptyOptionMatrix,
  timeBucket,
  QQ_MIN_SAMPLE,
  QQ_DECILES,
  QQ_TIME_EDGES_MS,
  type ItemStatsRow,
  type SessionRecord,
} from "../question-quality";
import { resetQuestionQualityCache } from "../question-quality-ingest";

/** A stored row with everything at zero. */
function row(over: Partial<ItemStatsRow> = {}): ItemStatsRow {
  return {
    pack_uid: "pack-1",
    item_id: "q1",
    attempts: 0,
    correct: 0,
    wrong: 0,
    skipped: 0,
    ms_sum: 0,
    ms_count: 0,
    flag_count: 0,
    revealed_count: 0,
    options_json: "[]",
    time_json: "[]",
    updated_at: 0,
    ...over,
  };
}

/** A matrix where `shareCorrectByDecile[b]` of `perDecile` attempts got it right. */
function matrixWith(perDecile: number, shareCorrectByDecile: number[], options = 2): number[][] {
  const m = emptyOptionMatrix();
  for (let b = 0; b < QQ_DECILES; b++) {
    const correct = Math.round(perDecile * (shareCorrectByDecile[b] ?? 0));
    m[0][b] = correct;
    m[1][b] = perDecile - correct;
  }
  return m.slice(0, options).map((r) => r);
}

function session(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "s1",
    packUid: "pack-1",
    completedAt: 1_700_000_000_000,
    questionRefs: [
      { id: "q1", sourceUid: "pack-1" },
      { id: "q2", sourceUid: "pack-1" },
    ],
    answers: { 0: 0, 1: 1 },
    questionTimes: { q1: 20_000, q2: 90_000 },
    flagged: { 1: true },
    revealed: { 1: true },
    ...over,
  };
}

const KEY_BODY = JSON.stringify({
  questions: [
    { id: "q1", options: ["a", "b", "c", "d"], correct: 0 },
    { id: "q2", options: ["a", "b", "c", "d"], correct: 2 },
    { id: "q3", options: ["a", "b"], correct: [0, 1] },
    { id: "q4", options: ["a", "b"], correct: 9 },
  ],
});

beforeEach(() => resetQuestionQualityCache());

describe("parsePackAnswerKey", () => {
  it("reads single and multi-select keys and drops unusable items", () => {
    const key = parsePackAnswerKey(KEY_BODY)!;
    expect(key.items.get("q1")).toEqual({ correct: [0], options: 4 });
    expect(key.items.get("q3")).toEqual({ correct: [0, 1], options: 2 });
    // out-of-range key and a question with fewer than two options contribute nothing
    expect(key.items.has("q4")).toBe(false);
  });

  it("returns null for a missing or malformed body", () => {
    expect(parsePackAnswerKey(null)).toBeNull();
    expect(parsePackAnswerKey("not json")).toBeNull();
    expect(parsePackAnswerKey(JSON.stringify({ questions: [] }))).toBeNull();
  });
});

describe("sessionItemDeltas", () => {
  const keys = () => new Map([["pack-1", parsePackAnswerKey(KEY_BODY)!]]);

  it("ignores a session that has not finished", () => {
    expect(sessionItemDeltas(session({ completedAt: undefined }), keys())).toEqual([]);
  });

  it("grades answers, skips and timing, and puts the attempt in a score decile", () => {
    const deltas = sessionItemDeltas(session(), keys());
    expect(deltas).toHaveLength(2);
    const [q1, q2] = deltas;
    expect(q1).toMatchObject({ itemId: "q1", answered: true, correct: true, choice: 0, ms: 20_000, flagged: false });
    expect(q2).toMatchObject({ itemId: "q2", answered: true, correct: false, choice: 1, ms: 90_000, flagged: true, revealed: true });
    // One of two correct -> 0.5 -> decile 5
    expect(q1.bucket).toBe(5);
    expect(q2.bucket).toBe(5);
  });

  it("reads the composite questionTimes keys the client actually stamps", () => {
    // qbank-studio stamps `${sourceUid}|${id}` (questionTimeKey); reading
    // only the bare id dropped every current session's ms while attempts
    // still counted.
    const deltas = sessionItemDeltas(
      session({ questionTimes: { "pack-1|q1": 20_000, "pack-1|q2": 90_000 } }),
      keys(),
    );
    expect(deltas.map((d) => d.ms)).toEqual([20_000, 90_000]);
    const counters = sessionItemCounters(deltas);
    expect(counters.map((c) => [c.msSum, c.msCount])).toEqual([[20_000, 1], [90_000, 1]]);
    expect(counters.every((c) => c.timeBucket != null)).toBe(true);
  });

  it("keeps the legacy bare key as fallback, composite winning when both exist", () => {
    const deltas = sessionItemDeltas(
      session({ questionTimes: { q1: 11_000, "pack-1|q1": 20_000, q2: 90_000 } }),
      keys(),
    );
    expect(deltas.map((d) => d.ms)).toEqual([20_000, 90_000]);
  });

  it("treats an unanswered item as a skip and grades multi-select exactly", () => {
    const deltas = sessionItemDeltas(
      session({
        questionRefs: [{ id: "q1", sourceUid: "pack-1" }, { id: "q3", sourceUid: "pack-1" }],
        answers: {},
        multiAnswers: { 1: [1, 0] },
      }),
      keys(),
    );
    expect(deltas[0]).toMatchObject({ answered: false, correct: false, choice: null, choices: [] });
    expect(deltas[1]).toMatchObject({ answered: true, correct: true, choices: [0, 1], choice: null });
  });

  it("drops items whose pack has no key instead of guessing", () => {
    const deltas = sessionItemDeltas(
      session({ questionRefs: [{ id: "zz", sourceUid: "unknown-pack" }] }),
      keys(),
    );
    expect(deltas).toEqual([]);
  });
});

describe("sessionItemCounters", () => {
  it("turns a session into one counter delta per item with the cells to touch", () => {
    const keys = new Map([["pack-1", parsePackAnswerKey(KEY_BODY)!]]);
    const counters = sessionItemCounters(sessionItemDeltas(session(), keys));
    expect(counters).toHaveLength(2);
    const q1 = counters.find((c) => c.itemId === "q1")!;
    expect(q1).toMatchObject({ packUid: "pack-1", attempts: 1, correct: 1, wrong: 0, skipped: 0, msSum: 20_000, msCount: 1 });
    expect(q1.cells).toEqual([{ option: 0, bucket: 5 }]);
    expect(q1.timeBucket).toBe(timeBucket(20_000));
    const q2 = counters.find((c) => c.itemId === "q2")!;
    expect(q2).toMatchObject({ correct: 0, wrong: 1, flagCount: 1, revealCount: 1 });
    expect(q2.cells).toEqual([{ option: 1, bucket: 5 }]);
  });

  it("counts a skip once with no cell and no timing", () => {
    const keys = new Map([["pack-1", parsePackAnswerKey(KEY_BODY)!]]);
    const q1 = sessionItemCounters(sessionItemDeltas(session({ answers: {} }), keys)).find((c) => c.itemId === "q1")!;
    expect(q1).toMatchObject({ attempts: 1, skipped: 1, correct: 0, wrong: 0, cells: [] });
  });

  it("emits one delta per item even if a session repeats it", () => {
    const keys = new Map([["pack-1", parsePackAnswerKey(KEY_BODY)!]]);
    const deltas = sessionItemDeltas(
      session({
        questionRefs: [{ id: "q1", sourceUid: "pack-1" }, { id: "q1", sourceUid: "pack-1" }],
        answers: { 0: 0, 1: 0 },
      }),
      keys,
    );
    expect(sessionItemCounters(deltas)).toHaveLength(1);
  });

  it("records every selected option of a multi-select item", () => {
    const keys = new Map([["pack-1", parsePackAnswerKey(KEY_BODY)!]]);
    const counters = sessionItemCounters(
      sessionItemDeltas(
        session({ questionRefs: [{ id: "q3", sourceUid: "pack-1" }], answers: {}, multiAnswers: { 0: [1, 0] } }),
        keys,
      ),
    );
    expect(counters[0].cells.map((c) => c.option)).toEqual([0, 1]);
    expect(counters[0].cells.every((c) => c.bucket === 9)).toBe(true);
  });
});

describe("difficulty", () => {
  it("is the share of attempts that were correct, a skip counting as zero", () => {
    expect(difficultyIndex(row({ attempts: 10, correct: 4 }))).toBeCloseTo(0.4);
    expect(difficultyIndex(row({ attempts: 0 }))).toBeNull();
  });

  it("bands a p-value the way the panel labels it", () => {
    expect(difficultyBand(null)).toBe("unknown");
    expect(difficultyBand(0.1)).toBe("very_hard");
    expect(difficultyBand(0.3)).toBe("hard");
    expect(difficultyBand(0.6)).toBe("good");
    expect(difficultyBand(0.85)).toBe("easy");
    expect(difficultyBand(0.95)).toBe("too_easy");
  });
});

describe("pointBiserial", () => {
  it("is strongly positive when strong attempts get the item right", () => {
    const m = matrixWith(10, [0.1, 0.1, 0.2, 0.2, 0.3, 0.5, 0.7, 0.8, 0.9, 1]);
    const r = pointBiserial(m, [0])!;
    expect(r).toBeGreaterThan(0.5);
  });

  it("is negative when the key is what weak attempts pick", () => {
    const m = matrixWith(10, [1, 0.9, 0.8, 0.7, 0.5, 0.3, 0.2, 0.1, 0.1, 0]);
    const r = pointBiserial(m, [0])!;
    expect(r).toBeLessThan(0);
  });

  it("refuses to answer below the minimum sample", () => {
    // 10 attempts is far under QQ_MIN_SAMPLE
    const m = matrixWith(1, [0, 0, 0, 0, 0, 1, 1, 1, 1, 1]);
    expect(pointBiserial(m, [0])).toBeNull();
    const enough = matrixWith(Math.ceil(QQ_MIN_SAMPLE / QQ_DECILES), [0, 0, 0, 0, 0, 1, 1, 1, 1, 1]);
    expect(pointBiserial(enough, [0])).not.toBeNull();
  });

  it("is null when every attempt got it right (no variance)", () => {
    expect(pointBiserial(matrixWith(10, Array(QQ_DECILES).fill(1)), [0])).toBeNull();
  });
});

describe("histogramQuantile", () => {
  it("interpolates inside the bucket that holds the rank", () => {
    // 10 in the first bucket (0-5s) and 10 in the 15-30s bucket
    const hist = Array(QQ_TIME_EDGES_MS.length + 1).fill(0);
    hist[0] = 10;
    hist[2] = 10;
    expect(histogramQuantile(hist, 0.5)).toBeGreaterThan(0);
    expect(histogramQuantile(hist, 0.5)).toBeLessThan(QQ_TIME_EDGES_MS[2]);
    expect(histogramQuantile(hist, 0.9)!).toBeGreaterThan(histogramQuantile(hist, 0.5)!);
  });

  it("is null with no timing data", () => {
    expect(histogramQuantile(Array(4).fill(0), 0.5)).toBeNull();
  });
});

describe("optionUptake", () => {
  it("reports overall and upper-band share per option", () => {
    const m = emptyOptionMatrix();
    // key (0) taken by the top deciles only; distractor 1 by the bottom ones
    for (let b = 0; b < QQ_DECILES; b++) {
      if (b >= 7) m[0][b] = 10; else m[1][b] = 10;
    }
    const uptake = optionUptake(m, 2);
    expect(uptake[0].share).toBeCloseTo(0.3);
    expect(uptake[1].share).toBeCloseTo(0.7);
    expect(uptake[0].upperShare).toBeCloseTo(1);
    expect(uptake[1].upperShare).toBeCloseTo(0);
  });
});

describe("problemFlags", () => {
  const options = [
    { index: 0, chosen: 60, share: 0.6, upperShare: 0.5 },
    { index: 1, chosen: 40, share: 0.4, upperShare: 0.1 },
    { index: 2, chosen: 0, share: 0, upperShare: 0 },
    { index: 3, chosen: 0, share: 0, upperShare: 0 },
  ];

  it("says nothing at all below the minimum sample", () => {
    expect(problemFlags(row({ attempts: 5, correct: 0 }), { difficulty: 0, discrimination: -0.9, options }, [0])).toEqual([]);
  });

  it("flags an item that does not separate strong from weak attempts", () => {
    const flags = problemFlags(row({ attempts: 100, correct: 60 }), { difficulty: 0.6, discrimination: 0.05, options }, [0]);
    expect(flags.map((f) => f.code)).toContain("non_discriminating");
  });

  it("flags a distractor that the upper band picks as often as the key", () => {
    const bad = [
      { index: 0, chosen: 40, share: 0.4, upperShare: 0.3 },
      { index: 1, chosen: 50, share: 0.5, upperShare: 0.45 },
    ];
    const flags = problemFlags(row({ attempts: 100, correct: 40 }), { difficulty: 0.4, discrimination: 0.3, options: bad }, [0]);
    expect(flags.map((f) => f.code)).toContain("distractor_beats_key");
  });

  it("flags a single-answer item performing below chance with few skips", () => {
    const flags = problemFlags(row({ attempts: 100, correct: 18, skipped: 2 }), { difficulty: 0.18, discrimination: 0.2, options }, [0]);
    expect(flags.map((f) => f.code)).toContain("below_chance");
  });

  it("flags avoidance and dispute on skip and flag rates", () => {
    const skipped = problemFlags(row({ attempts: 100, correct: 40, skipped: 40 }), { difficulty: 0.4, discrimination: 0.3, options }, [0]);
    expect(skipped.map((f) => f.code)).toContain("disputed");
    const disputed = problemFlags(row({ attempts: 100, correct: 50, flag_count: 20 }), { difficulty: 0.5, discrimination: 0.3, options }, [0]);
    expect(disputed.map((f) => f.code)).toContain("disputed");
  });

  it("leaves a healthy item unflagged", () => {
    const flags = problemFlags(row({ attempts: 100, correct: 65 }), { difficulty: 0.65, discrimination: 0.45, options }, [0]);
    expect(flags).toEqual([]);
  });
});

describe("discriminationBand", () => {
  it("labels the Ebel bands", () => {
    expect(discriminationBand(null)).toBe("unknown");
    expect(discriminationBand(-0.1)).toBe("negative");
    expect(discriminationBand(0.05)).toBe("none");
    expect(discriminationBand(0.15)).toBe("weak");
    expect(discriminationBand(0.25)).toBe("marginal");
    expect(discriminationBand(0.35)).toBe("good");
    expect(discriminationBand(0.5)).toBe("excellent");
  });
});

describe("itemMetrics", () => {
  it("assembles the whole item page from one stored row", () => {
    const matrix = matrixWith(10, [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1]);
    const hist = Array(QQ_TIME_EDGES_MS.length + 1).fill(0);
    hist[1] = 50;
    hist[3] = 50;
    const metrics = itemMetrics(
      row({
        attempts: 100, correct: 55, wrong: 40, skipped: 5,
        ms_sum: 4_000_000, ms_count: 95, flag_count: 3, revealed_count: 1,
        options_json: JSON.stringify(matrix), time_json: JSON.stringify(hist),
      }),
      { correct: [0], options: 2 },
    );
    expect(metrics.difficulty).toBeCloseTo(0.55);
    expect(metrics.skipRate).toBeCloseTo(0.05);
    expect(metrics.flagRate).toBeCloseTo(0.03);
    expect(metrics.meanMs).toBe(42_105);
    expect(metrics.p50Ms).not.toBeNull();
    expect(metrics.discrimination).toBeGreaterThan(0.5);
    expect(metrics.insufficientSample).toBe(false);
    expect(metrics.severity).toBeNull();
    expect(metrics.options).toHaveLength(2);
  });

  it("surfaces a matrix that records fewer choices than answered attempts", () => {
    // 10 attempts per decile, half correct: the matrix holds 100 choices.
    const matrix = matrixWith(10, Array(QQ_DECILES).fill(0.5));
    const ok = itemMetrics(
      row({ attempts: 100, correct: 50, wrong: 40, skipped: 10, options_json: JSON.stringify(matrix) }),
      { correct: [0], options: 2 },
    );
    expect(ok.optionTotal).toBe(100);
    expect(ok.matrixMismatch).toBe(false); // 100 choices >= 90 answered
    const worse = matrix.map((cells) => cells.map((n) => Math.floor(n * 0.8)));
    const lost = itemMetrics(
      row({ attempts: 100, correct: 50, wrong: 40, skipped: 10, options_json: JSON.stringify(worse) }),
      { correct: [0], options: 2 },
    );
    expect(lost.matrixMismatch).toBe(true);
  });

  it("marks an item with too few attempts as an insufficient sample", () => {
    const metrics = itemMetrics(row({ attempts: 4, correct: 2, options_json: JSON.stringify(matrixWith(1, Array(10).fill(0.5))) }), { correct: [0], options: 2 });
    expect(metrics.insufficientSample).toBe(true);
    expect(metrics.discrimination).toBeNull();
    expect(metrics.severity).toBeNull();
  });
});
