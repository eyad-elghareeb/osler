import { describe, it, expect, vi, afterEach } from "vitest";
import {
  AE_MAX_POINTS_PER_INVOCATION,
  aeAnswersSince,
  aeItemTiming,
  instanceTag,
  learningAeEnabled,
  learningFlagOn,
  resetLearningAeCache,
  samplePoints,
  sessionPoints,
  writeLearningPoints,
  type LearningAeEnv,
  type LearningPoint,
} from "../question-quality-ae";

function env(over: Partial<LearningAeEnv> = {}): LearningAeEnv {
  return {
    LEARNING_AE: { writeDataPoint: vi.fn() } as unknown as AnalyticsEngineDataset,
    CONTENT: { get: vi.fn(async () => ({ text: async () => JSON.stringify({ worker: { analytics: { learning: "ae" } } }) })) } as any,
    CF_ACCOUNT_ID: "a".repeat(32),
    CF_ANALYTICS_TOKEN: "token",
    WORKER_URL: "https://osler-test.example.workers.dev",
    ...over,
  };
}

const point = (over: Partial<LearningPoint> = {}): LearningPoint => ({
  kind: "study.answer",
  index: "pack:p1",
  pack: "p1",
  item: "q1",
  chosen: "0",
  source: "qbank",
  mode: "timed",
  correct: 1,
  ms: 12_000,
  revealed: 0,
  ...over,
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetLearningAeCache();
});

describe("learningFlagOn", () => {
  it("accepts only the exact opt-in string", () => {
    expect(learningFlagOn("ae")).toBe(true);
    // Everything else is OFF, so a misconfiguration can never start writes.
    for (const value of [undefined, null, false, true, "off", "d1", "AE", "ae ", 1, {}, ["ae"]]) {
      expect(learningFlagOn(value)).toBe(false);
    }
  });
});

describe("learningAeEnabled", () => {
  it("needs the binding AND the opt-in", async () => {
    expect(await learningAeEnabled(env())).toBe(true);
    expect(await learningAeEnabled(env({ LEARNING_AE: undefined }))).toBe(false);
    const off = env({
      CONTENT: { get: vi.fn(async () => ({ text: async () => JSON.stringify({ worker: { analytics: { learning: "off" } } }) })) } as any,
    });
    expect(await learningAeEnabled(off)).toBe(false);
  });

  it("stays off when the config cannot be read", async () => {
    const broken = env({ CONTENT: { get: vi.fn(async () => { throw new Error("r2 down"); }) } as any });
    expect(await learningAeEnabled(broken)).toBe(false);
  });
});

describe("writeLearningPoints", () => {
  it("writes nothing at all without the binding", () => {
    const result = writeLearningPoints(env({ LEARNING_AE: undefined }), "inst", [point()]);
    expect(result).toEqual({ written: 0, dropped: 1, reason: "no_binding" });
  });

  it("never touches the dataset when there is nothing to write", () => {
    const ds = { writeDataPoint: vi.fn() } as unknown as AnalyticsEngineDataset;
    expect(writeLearningPoints(env({ LEARNING_AE: ds }), "inst", []).written).toBe(0);
    expect((ds.writeDataPoint as any)).not.toHaveBeenCalled();
  });

  it("maps a point onto the documented columns", () => {
    const ds = { writeDataPoint: vi.fn() } as unknown as AnalyticsEngineDataset;
    writeLearningPoints(env({ LEARNING_AE: ds }), "inst-1", [point()]);
    expect((ds.writeDataPoint as any)).toHaveBeenCalledTimes(1);
    const arg = (ds.writeDataPoint as any).mock.calls[0][0];
    // blob1 is the instance tag, blob3 the item; the kind is a numeric code.
    expect(arg.blobs.slice(0, 4)).toEqual(["inst-1", "p1", "q1", "0"]);
    expect(arg.doubles).toEqual([1, 1, 12_000, 0]);
    expect(arg.indexes).toEqual(["pack:p1"]);
  });

  it("stops at the per-invocation ceiling instead of failing the call", () => {
    const ds = { writeDataPoint: vi.fn() } as unknown as AnalyticsEngineDataset;
    const many = Array.from({ length: AE_MAX_POINTS_PER_INVOCATION + 40 }, () => point());
    const result = writeLearningPoints(env({ LEARNING_AE: ds }), "inst", many);
    expect(result.written).toBe(AE_MAX_POINTS_PER_INVOCATION);
    expect(result.dropped).toBe(40);
    expect(result.reason).toBe("over_ceiling");
  });

  it("reports what landed when the dataset throws mid-write", () => {
    const writeDataPoint = vi.fn()
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => { throw new Error("binding failed"); });
    const ds = { writeDataPoint } as unknown as AnalyticsEngineDataset;
    const result = writeLearningPoints(env({ LEARNING_AE: ds }), "inst", [point(), point(), point()]);
    expect(result).toMatchObject({ written: 1, dropped: 2, reason: "error" });
  });

  it("keeps every point unsampled by default", () => {
    const ds = { writeDataPoint: vi.fn() } as unknown as AnalyticsEngineDataset;
    writeLearningPoints(env({ LEARNING_AE: ds }), "inst", [point(), point(), point()]);
    expect((ds.writeDataPoint as any)).toHaveBeenCalledTimes(3);
  });
});

describe("samplePoints", () => {
  it("keeps every Nth point and is a no-op at interval 1", () => {
    const list = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(samplePoints(list, 1)).toHaveLength(10);
    expect(samplePoints(list, 3)).toEqual([1, 4, 7, 10]);
    expect(samplePoints(list, 0)).toHaveLength(10); // clamped
  });
});

describe("sessionPoints", () => {
  it("builds one answer point per item, with no identity in it", () => {
    const points = sessionPoints("pack-9", [
      { itemId: "q1", correct: true, answered: true, choice: 2, ms: 9000, revealed: false, flagged: false },
      { itemId: "q2", correct: false, answered: false, choice: null, ms: null, revealed: true, flagged: true },
    ], { mode: "timed" });
    expect(points).toHaveLength(2);
    expect(points[0]).toMatchObject({ kind: "study.answer", index: "pack:pack-9", item: "q1", chosen: "2", correct: 1, ms: 9000 });
    expect(points[1]).toMatchObject({ item: "q2", chosen: "", correct: 0, ms: 0, revealed: 1, extra: "flagged" });
    // nothing user-shaped ever appears
    const serialized = JSON.stringify(points);
    expect(serialized).not.toMatch(/user|email|username|@/i);
  });

  it("returns nothing for a session with no pack", () => {
    expect(sessionPoints("", [])).toEqual([]);
  });
});

describe("instanceTag", () => {
  it("derives a stable tag from the instance's own origin", () => {
    expect(instanceTag({ WORKER_URL: "https://osler-mu61.example.workers.dev" })).toBe("osler-mu61.example.workers.dev");
    expect(instanceTag({ ALLOWED_ORIGIN: "https://app.example.com" })).toBe("app.example.com");
    // never empty: an empty filter would match every instance on the account
    expect(instanceTag({})).toBe("unconfigured");
    expect(instanceTag({ WORKER_URL: "not a url" })).toBe("not a url");
  });
});

describe("AE reads", () => {
  it("returns null when the flag is off, without calling the API", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const off = env({
      CONTENT: { get: vi.fn(async () => ({ text: async () => JSON.stringify({ worker: { analytics: { learning: "off" } } }) })) } as any,
    });
    expect(await aeItemTiming(off, { inst: "i", pack: "p" })).toBeNull();
    expect(await aeAnswersSince(off, { inst: "i", pack: "p" })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns null on an API error so the caller falls back to D1", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
    expect(await aeItemTiming(env(), { inst: "i", pack: "p" })).toBeNull();
  });

  it("maps per-item quantiles and filters on the instance and the pack", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: [{ item: "q1", p50: 8000, p90: 21000, n: 42 }] }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const timing = await aeItemTiming(env(), { inst: "osler-test.example.workers.dev", pack: "p1" });
    expect(timing?.get("q1")).toEqual({ p50Ms: 8000, p90Ms: 21000, samples: 42 });
    const sql = String((fetchMock.mock.calls[0] as any)[1].body);
    expect(sql).toContain("quantileExactWeighted(0.5)");
    expect(sql).toContain("_sample_interval");
    expect(sql).toContain("blob1 = 'osler-test.example.workers.dev'");
    expect(sql).toContain("blob2 = 'p1'");
  });

  it("escapes a quote in a pack id instead of building a broken query", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) }));
    vi.stubGlobal("fetch", fetchMock);
    await aeAnswersSince(env(), { inst: "i", pack: "p'1" });
    expect(String((fetchMock.mock.calls[0] as any)[1].body)).toContain("blob2 = 'p''1'");
  });
});
