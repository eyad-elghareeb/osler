import { describe, it, expect } from "vitest";

import {
  SEGMENT_SOFT_CAP_BYTES,
  SEGMENTED_KINDS,
  baseKindOfRow,
  isSegmentRow,
  packKindSegments,
  segmentKind,
  splitSegmentKind,
  unchangedSegmentKinds,
} from "../sync-orchestrator";

const encoder = new TextEncoder();

describe("sync orchestrator: kind mapping", () => {
  it("splits segment kinds and rejects malformed ones", () => {
    expect(splitSegmentKind("qbank:2")).toEqual({ base: "qbank", index: 2 });
    expect(splitSegmentKind("qbank")).toBeNull();
    expect(splitSegmentKind("qbank:")).toBeNull();
    expect(splitSegmentKind("qbank:x")).toBeNull();
    expect(splitSegmentKind("qbank:0")).toBeNull();
    expect(splitSegmentKind(":2")).toBeNull();
  });

  it("treats only segmented kinds' numbered rows as segments", () => {
    expect(SEGMENTED_KINDS.has("qbank")).toBe(true);
    // sessions became segmented for the same reason qbank is: an attempt
    // history over one row's 2MB cap could otherwise never sync again — the
    // write 400s mid-loop before ANY kind of the batch is stored.
    expect(SEGMENTED_KINDS.has("sessions")).toBe(true);
    expect(isSegmentRow("qbank:1")).toBe(true);
    expect(isSegmentRow("qbank:10")).toBe(true);
    expect(isSegmentRow("sessions:1")).toBe(true);
    expect(isSegmentRow("flashcards:1")).toBe(false);
    expect(isSegmentRow("flashcards")).toBe(false);
    expect(baseKindOfRow("qbank:3")).toBe("qbank");
    expect(baseKindOfRow("qbank")).toBe("qbank");
    expect(baseKindOfRow("sessions")).toBe("sessions");
    expect(baseKindOfRow("sessions:2")).toBe("sessions");
    expect(baseKindOfRow("flashcards:5")).toBe("flashcards");
    expect(segmentKind("qbank", 2)).toBe("qbank:2");
  });
});

describe("sync orchestrator: packing", () => {
  it("packs a small kind into a single segment", () => {
    const records = { a: { v: 1 }, b: { v: 2 } };
    const { segments, deleteKinds } = packKindSegments("qbank", records);
    expect(segments).toHaveLength(1);
    expect(segments[0].kind).toBe("qbank:1");
    expect(segments[0].records).toEqual(records);
    expect(JSON.parse(segments[0].json)).toEqual(records);
    expect(deleteKinds).toEqual([]);
  });

  it("fills segments one by one, starting a new one at 85% occupancy", () => {
    const records: Record<string, unknown> = {};
    for (let i = 0; i < 40; i++) records[`question-${i}`] = { pad: "x".repeat(100_000) };
    const { segments, deleteKinds } = packKindSegments("qbank", records);
    expect(segments.length).toBeGreaterThan(1);
    // Every segment but the last sits just under the soft cap (the crossing
    // record moved on); the last holds the remainder.
    for (let i = 0; i < segments.length - 1; i++) {
      const bytes = encoder.encode(segments[i].json).length;
      expect(bytes).toBeGreaterThan(SEGMENT_SOFT_CAP_BYTES - 250_000);
      expect(bytes).toBeLessThanOrEqual(SEGMENT_SOFT_CAP_BYTES + 250_000);
    }
    // Records are disjoint across segments and nothing is lost.
    const keys = segments.flatMap((s) => Object.keys(s.records));
    expect(new Set(keys).size).toBe(keys.length);
    expect(Object.keys(records).sort()).toEqual(keys.sort());
    expect(deleteKinds).toEqual([]);
  });

  it("gives a single oversized record its own segment", () => {
    const big = { pad: "y".repeat(SEGMENT_SOFT_CAP_BYTES + 1_000) };
    const { segments } = packKindSegments("qbank", { big, small: { v: 1 } });
    expect(segments).toHaveLength(2);
    expect(segments[0].records.big).toBe(big);
    expect(segments[1].records.small).toEqual({ v: 1 });
  });

  it("marks segment rows beyond the new layout for deletion", () => {
    const { segments, deleteKinds } = packKindSegments("qbank", { a: { v: 1 } }, 4);
    expect(segments.map((s) => s.kind)).toEqual(["qbank:1"]);
    expect(deleteKinds).toEqual(["qbank:2", "qbank:3", "qbank:4"]);
  });

  it("returns no segments for an emptied kind and deletes all existing rows", () => {
    const { segments, deleteKinds } = packKindSegments("qbank", {}, 2);
    expect(segments).toHaveLength(0);
    expect(deleteKinds).toEqual(["qbank:1", "qbank:2"]);
  });
});

describe("sync orchestrator: unchanged segments", () => {
  const storedOf = (segments: Array<{ kind: string; json: string }>) =>
    new Map(segments.map((s) => [s.kind, s.json] as [string, string]));

  it("marks every segment unchanged when storage matches the new pack", () => {
    const { segments } = packKindSegments("qbank", { a: { v: 1 }, b: { v: 2 } });
    expect(unchangedSegmentKinds(segments, storedOf(segments))).toEqual(new Set(["qbank:1"]));
  });

  it("marks only the differing segment as changed", () => {
    const before = packKindSegments("qbank", { a: { v: 1 }, b: { v: 2 } }).segments;
    const after = packKindSegments("qbank", { a: { v: 1 }, b: { v: 3 } }).segments;
    expect(after).toHaveLength(1);
    expect(unchangedSegmentKinds(after, storedOf(before))).toEqual(new Set());
  });

  it("keeps prefix segments byte-identical when records are appended", () => {
    // The premise the write-skipping relies on: merge appends new keys, so
    // repacking only extends the tail. Build a multi-segment pack, then grow
    // it — every segment but the last must survive untouched.
    const records: Record<string, unknown> = {};
    for (let i = 0; i < 40; i++) records[`question-${i}`] = { pad: "x".repeat(100_000) };
    const before = packKindSegments("qbank", records).segments;
    expect(before.length).toBeGreaterThan(1);
    const grown: Record<string, unknown> = { ...records, "question-new": { v: 1 } };
    const after = packKindSegments("qbank", grown).segments;
    const unchanged = unchangedSegmentKinds(after, storedOf(before));
    for (let i = 0; i < before.length - 1; i++) {
      expect(unchanged.has(before[i].kind)).toBe(true);
    }
  });

  it("rewrites segments missing from storage and ignores surplus stored rows", () => {
    const { segments } = packKindSegments("qbank", { a: { v: 1 } });
    // Nothing stored: everything is new.
    expect(unchangedSegmentKinds(segments, new Map())).toEqual(new Set());
    // A stored row beyond the new layout (shrink tail) never marks anything.
    const stored = new Map([["qbank:1", segments[0].json], ["qbank:2", "{}"]]);
    expect(unchangedSegmentKinds(segments, stored)).toEqual(new Set(["qbank:1"]));
  });

  it("returns an empty set for an empty pack", () => {
    expect(unchangedSegmentKinds([], new Map([["qbank:1", "{}"]]))).toEqual(new Set());
  });
});
