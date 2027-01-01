import { describe, it, expect } from "vitest";
import {
  ATTEMPT_BATCH_MAX,
  EMPTY_ITEM_STATS,
  MIN_PEER_SET,
  applyAttemptBatch,
  bucketOf,
  bumpItemStats,
  parseAttemptItem,
  parseItemStats,
  percentileFor,
  timeBucket,
  type AttemptItemInput,
} from "../attempts";

/**
 * The percentile, and the ingest that feeds it.
 *
 * The current product ships a fabricated number (`Math.round(pct * 0.9 + 5)` in
 * three places including the PDF export), so the value of this code is entirely
 * in the rules it refuses: no peer set, no percentile; a histogram that does not
 * add up, no percentile; a replayed session counted once.
 */

describe("bucketOf", () => {
  it("puts 0-9.9 in the first bucket and 100 in the last", () => {
    expect(bucketOf(0)).toBe(0);
    expect(bucketOf(9.9)).toBe(0);
    expect(bucketOf(10)).toBe(1);
    expect(bucketOf(99.9)).toBe(9);
    expect(bucketOf(100)).toBe(9);
  });

  it("clamps nonsense rather than producing a bucket that does not exist", () => {
    expect(bucketOf(Number.NaN)).toBe(0);
    expect(bucketOf(-40)).toBe(0);
    expect(bucketOf(1e9)).toBe(9);
  });
});

describe("percentileFor", () => {
  const spread = (n: number, bucket: number) => {
    const buckets = new Array(10).fill(0);
    buckets[bucket] = n;
    return buckets;
  };

  it("says nothing at all below the peer floor", () => {
    // 29 peers: a decile is one person, so the answer is no answer.
    expect(percentileFor({ percent: 95, buckets: spread(MIN_PEER_SET - 1, 9), peers: MIN_PEER_SET - 1 })).toBeNull();
  });

  it("answers at exactly the floor", () => {
    const buckets = spread(29, 0);
    buckets[9] = 1; // this student
    expect(percentileFor({ percent: 95, buckets, peers: 30 })).toBe(96.7);
  });

  it("gives the mid-rank inside a tie rather than the top of it", () => {
    // Everyone on the same score: 29 others share it, so half of them are below.
    expect(percentileFor({ percent: 50, buckets: spread(30, 5), peers: 30 })).toBe(48.3);
  });

  it("refuses when the histogram does not add up to the peer count", () => {
    // A stale histogram is worse than none: it would describe people who are
    // not in the set, or miss people who are.
    expect(percentileFor({ percent: 50, buckets: spread(30, 5), peers: 31 })).toBeNull();
  });

  it("counts only real numbers in the histogram, and refuses one that excludes the student", () => {
    // NaN counts as zero, so the set adds up to 30 — but the student's own
    // bucket is empty, which means the histogram does not describe them. The
    // number it would produce is a 100th percentile that means nothing.
    const buckets = new Array(10).fill(0);
    buckets[0] = 30;
    buckets[3] = Number.NaN;
    expect(percentileFor({ percent: 50, buckets, peers: 30 })).toBeNull();
  });
});

describe("parseAttemptItem", () => {
  const valid = { source: "session", sessionId: "s1", packUid: "pack-a", itemId: "q1", correct: true, skipped: false, chosen: "2", ms: 9000 };

  it("accepts a complete item", () => {
    const parsed = parseAttemptItem(valid);
    expect(parsed).toMatchObject({ ok: true, item: { source: "session", sessionId: "s1", packUid: "pack-a", itemId: "q1", correct: true, chosen: "2", ms: 9000 } });
  });

  it("refuses an unknown source, and any item missing its identity", () => {
    expect(parseAttemptItem({ ...valid, source: "chat" })).toEqual({ ok: false, code: "invalid_source" });
    expect(parseAttemptItem({ ...valid, sessionId: "" })).toEqual({ ok: false, code: "invalid_item" });
    expect(parseAttemptItem({ ...valid, packUid: undefined })).toEqual({ ok: false, code: "invalid_item" });
  });

  it("refuses a truthy-string flag rather than recording the opposite (rounds-69)", () => {
    expect(parseAttemptItem({ ...valid, correct: "yes", skipped: 1 })).toEqual({
      ok: false,
      code: "invalid_item_flags",
    });
    expect(parseAttemptItem({ ...valid, correct: 1, skipped: 0 })).toMatchObject({
      ok: true,
      item: { correct: true, skipped: false },
    });
  });
});

describe("timeBucket", () => {
  it("buckets by the boundaries the analysis reads", () => {
    expect(timeBucket(0)).toBe(0);
    expect(timeBucket(4_999)).toBe(0);
    expect(timeBucket(5_000)).toBe(1);
    expect(timeBucket(15_000)).toBe(2);
    expect(timeBucket(30_000)).toBe(3);
    expect(timeBucket(60_000)).toBe(4);
    expect(timeBucket(null)).toBe(0);
  });
});

describe("bumpItemStats", () => {
  const item = (over: Partial<AttemptItemInput> = {}): AttemptItemInput => ({
    source: "session", sessionId: "s1", packUid: "pack-a", itemId: "q1",
    correct: true, skipped: false, chosen: "1", ms: 6_000, flagged: false, revealed: false, ...over,
  });

  it("counts attempts, correctness, timing, flags and reveals", () => {
    const next = bumpItemStats(EMPTY_ITEM_STATS, item({ correct: false, chosen: "3", ms: 40_000, flagged: true, revealed: true }), 4);
    expect(next).toMatchObject({ attempts: 1, correct: 0, wrong: 1, skipped: 0, msSum: 40_000, msCount: 1, flagCount: 1, revealedCount: 1 });
    expect(next.times[3]).toBe(1);
    expect(next.options[3][4]).toBe(1);
  });

  it("counts a skip as neither correct nor wrong", () => {
    const next = bumpItemStats(EMPTY_ITEM_STATS, item({ correct: false, skipped: true, chosen: null }), 0);
    expect(next).toMatchObject({ attempts: 1, correct: 0, wrong: 0, skipped: 1 });
  });

  it("puts no timing bucket on an item with no ms", () => {
    // Untimed/skipped is not "answered in under 5s": it must not inflate
    // the fastest histogram cell.
    const next = bumpItemStats(EMPTY_ITEM_STATS, item({ ms: null, skipped: true, chosen: null, correct: false }), 0);
    expect(next).toMatchObject({ attempts: 1, skipped: 1, msSum: 0, msCount: 0 });
    expect(next.times).toEqual([]);
  });

  it("does not mutate the counters it was given", () => {
    const before = JSON.stringify(EMPTY_ITEM_STATS);
    bumpItemStats(EMPTY_ITEM_STATS, item(), 3);
    expect(JSON.stringify(EMPTY_ITEM_STATS)).toBe(before);
  });

  it("grows the option matrix to the chosen index and the timing array to the bucket", () => {
    const next = bumpItemStats(EMPTY_ITEM_STATS, item({ chosen: "7", ms: 90_000 }), 9);
    expect(next.options).toHaveLength(8);
    expect(next.options[7][9]).toBe(1);
    expect(next.times).toHaveLength(5);
    expect(next.times[4]).toBe(1);
  });

  it("ignores a chosen value that is not an option index", () => {
    const next = bumpItemStats(EMPTY_ITEM_STATS, item({ chosen: "A" }), 1);
    expect(next.options).toEqual([]);
  });
});

describe("parseItemStats", () => {
  it("reads stored JSON back, and survives a hand-edited row", () => {
    expect(parseItemStats({ options_json: "[[0,1]]", times_json: "[3,0]" })).toEqual({ options: [[0, 1]], times: [3, 0] });
    expect(parseItemStats({ options_json: "not json", times_json: null })).toEqual({ options: [], times: [] });
    expect(parseItemStats(null)).toEqual({ options: [], times: [] });
  });
});

/** A D1 stub: batch() reports `changes` per statement, and for the
 *  attempt_items insert it echoes the bound item_ids as RETURNING rows
 *  when the inserts are meant to land — that returned set is what the
 *  idempotency check reads. */
function fakeDb(changesPerInsert: number) {
  const batches: number[] = [];
  const batchSql: string[][] = [];
  const db = {
    prepare: (sql: string) => ({
      bind: (...binds: unknown[]) => ({
        __sql: sql, __binds: binds,
        all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 0 } }),
      }),
    }),
    async batch(list: Array<{ __sql?: string; __binds?: unknown[] }>) {
      batches.push(list.length);
      batchSql.push(list.map((stmt) => stmt.__sql ?? ""));
      return list.map((stmt) => {
        if (changesPerInsert > 0 && stmt.__sql?.includes("INSERT OR IGNORE INTO attempt_items")) {
          // item_id is bind 9 of every 17-bind row.
          const binds = stmt.__binds ?? [];
          const results = [];
          for (let i = 8; i < binds.length; i += 17) results.push({ item_id: binds[i] });
          return { meta: { changes: results.length }, results };
        }
        return { meta: { changes: changesPerInsert }, results: [] };
      });
    },
  };
  return { db: db as any, batches, batchSql };
}

describe("applyAttemptBatch", () => {
  const item: AttemptItemInput = {
    source: "session", sessionId: "s1", packUid: "pack-a", itemId: "q1",
    correct: true, skipped: false, chosen: "1", ms: 5_000, flagged: false, revealed: false,
  };
  const base = { userId: "u1", cohortId: "b1", semesterId: "sem-7", source: "session" as const, sessionId: "s1", packUid: "pack-a", percent: 80, nowMs: 1_000 };

  it("counts a replay as duplicates and writes nothing derived", async () => {
    const { db, batches, batchSql } = fakeDb(0);
    const result = await applyAttemptBatch({ ...base, db, items: [item] });
    expect(result).toMatchObject({ inserted: 0, duplicates: 1 });
    // One batch: the aggregate-bound count, the session marker and the
    // inserts. The bound count (today's markers, read before this
    // session's marker lands) rides the same batch — no extra trip —
    // and is the only statement the security bound added. No score,
    // histogram or item-stat writes.
    expect(batches).toEqual([3]);
    expect(batchSql[0][0]).toContain("COUNT(*)");
    expect(batchSql[0][0]).toContain("attempt_session_markers");
    expect(batchSql[0][1]).toContain("INSERT OR IGNORE INTO attempt_session_markers");
  });

  it("writes the score, the histogram bucket and the item counters when the items land", async () => {
    const { db, batches } = fakeDb(1);
    const result = await applyAttemptBatch({ ...base, db, items: [item] });
    expect(result).toMatchObject({ inserted: 1, duplicates: 0 });
    // bound count+marker+inserts, then score+bucket+one counter upsert
    // in one atomic batch — no counter read round-trip any more.
    expect(batches).toEqual([3, 3]);
  });

  it("still records the items when the client reported no percentage", async () => {
    const { db, batches } = fakeDb(1);
    const result = await applyAttemptBatch({ ...base, db, percent: null, items: [item] });
    expect(result.inserted).toBe(1);
    // No histogram bucket without a percentage: a bucket would be invented.
    expect(batches).toEqual([3, 2]);
  });

  it("caps a batch at the write budget", () => {
    expect(ATTEMPT_BATCH_MAX).toBeLessThanOrEqual(200);
  });
});
