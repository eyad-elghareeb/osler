import { describe, it, expect } from "vitest";

import { MAX_DOCUMENT_BYTES } from "../sync-docs";
import {
  PLAIN_ROW_WHILE_SINGLE,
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
    // flashcards joined the segmented set when notes did: every per-user kind
    // that grows with use has to split, or it 400s at 2MB and can never shrink
    // itself back under the cap (see sync-segmentation-coverage.test.ts).
    expect(isSegmentRow("flashcards:1")).toBe(true);
    // A plain row is not a numbered segment, whatever kind it belongs to.
    expect(isSegmentRow("flashcards")).toBe(false);
    expect(isSegmentRow("notes")).toBe(false);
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
    const { segments, deleteKinds } = packKindSegments("qbank", { a: { v: 1 } }, ["qbank:1", "qbank:2", "qbank:3", "qbank:4"]);
    expect(segments.map((s) => s.kind)).toEqual(["qbank:1"]);
    expect(deleteKinds).toEqual(["qbank:2", "qbank:3", "qbank:4"]);
  });

  it("returns no segments for an emptied kind and deletes all existing rows", () => {
    const { segments, deleteKinds } = packKindSegments("qbank", {}, ["qbank:1", "qbank:2"]);
    expect(segments).toHaveLength(0);
    expect(deleteKinds).toEqual(["qbank:1", "qbank:2"]);
  });

  it("deletes a gapped zombie segment by its actual row name, not by count", () => {
    // notes:3 with no notes:1/notes:2 is ONE existing segment row, so a count
    // said "delete notes:1" and the zombie survived every re-pack — while the
    // read predicate (kind = 'notes' OR kind LIKE 'notes:%') kept serving its
    // records on every pull, resurrecting them after each shrink.
    const { segments, deleteKinds } = packKindSegments("notes", { a: { v: 1 } }, ["notes", "notes:3"]);
    expect(segments.map((s) => s.kind)).toEqual(["notes"]);
    expect(deleteKinds).toEqual(["notes:3"]);
    // Same gap on a numbered-row kind: rows 1 and 3, new layout is row 1
    // alone, so row 3 goes — not the nonexistent row 2 a count would name.
    const qbank = packKindSegments("qbank", { a: { v: 1 } }, ["qbank:1", "qbank:3"]);
    expect(qbank.segments.map((s) => s.kind)).toEqual(["qbank:1"]);
    expect(qbank.deleteKinds).toEqual(["qbank:3"]);
  });

  it("deletes malformed sibling rows the read predicate would serve", () => {
    // Every name the read SQL matches (kind = 'notes' OR kind LIKE 'notes:%',
    // and SQLite LIKE is ASCII case-insensitive) must leave with the re-pack
    // unless it is part of the new layout — including names splitSegmentKind
    // rejects, which the old count never even saw. Rows of other kinds, and
    // kinds that merely share a prefix, are not this kind's to delete.
    const existing = [
      "notes",
      "notes:abc",
      "notes:0",
      "notes:01",
      "notes:",
      "notes:2:extra",
      "NOTES:3",
      "notes2:1",
      "notes-extra",
      "flashcards:9",
    ];
    const { segments, deleteKinds } = packKindSegments("notes", { a: { v: 1 } }, existing);
    expect(segments.map((s) => s.kind)).toEqual(["notes"]);
    expect(deleteKinds).toEqual(["notes:abc", "notes:0", "notes:01", "notes:", "notes:2:extra", "NOTES:3"]);
  });

  it("deletes the legacy plain row when the new layout is numbered", () => {
    const { segments, deleteKinds } = packKindSegments("qbank", { a: { v: 1 } }, ["qbank", "qbank:1"]);
    expect(segments.map((s) => s.kind)).toEqual(["qbank:1"]);
    expect(deleteKinds).toEqual(["qbank"]);
  });

  it("empties every row the read predicate matches, plain and malformed alike", () => {
    const { segments, deleteKinds } = packKindSegments("notes", {}, ["notes", "notes:3", "notes:abc", "qbank:1"]);
    expect(segments).toHaveLength(0);
    expect(deleteKinds).toEqual(["notes", "notes:3", "notes:abc"]);
  });
});

describe("sync orchestrator: annotations past the document ceiling", () => {
  /** A record shaped like the ones the reader stores, padded to a realistic
   *  stroke: 40 points of packed ink is about 900 bytes on the wire. */
  const stroke = (i: number) => ({
    id: `chapter-1.pdf#ink#1#s${i}`,
    kind: "ink",
    source: { type: "pdf", path: "cardiology/chapter-1.pdf" },
    anchor: { kind: "ink", page: 0, widthPt: 612, heightPt: 792, points: Array.from({ length: 120 }, (_, n) => 65535 - n * 37 - i) },
    color: "#1b1f24",
    createdAt: 1765000000000 + i,
    updatedAt: 1765000000000 + i,
    schema: 1,
  });

  it("is segmented now, so a dense document can never wedge the whole sync", () => {
    expect(SEGMENTED_KINDS.has("annotations")).toBe(true);
    expect(isSegmentRow("annotations:2")).toBe(true);
    expect(baseKindOfRow("annotations:2")).toBe("annotations");
  });

  it("packs a document past MAX_DOCUMENT_BYTES into segments that reassemble to the same records", () => {
    // A student's week: enough strokes that the whole document passes the
    // 2MB ceiling the unsegmented path threw on.
    const records: Record<string, unknown> = {};
    for (let i = 0; i < 2_600; i++) records[`chapter-1.pdf#ink#1#s${i}`] = stroke(i);
    const whole = JSON.stringify(records);
    expect(encoder.encode(whole).length).toBeGreaterThan(MAX_DOCUMENT_BYTES);

    const { segments } = packKindSegments("annotations", records);
    expect(segments.length).toBeGreaterThan(1);
    // Every segment is under the ceiling on its own — that is the whole point:
    // each one is a row the store accepts.
    for (const segment of segments) {
      expect(encoder.encode(segment.json).length).toBeLessThanOrEqual(MAX_DOCUMENT_BYTES);
      expect(segment.kind).toMatch(/^annotations:\d+$/);
    }
    // Nothing is lost and nothing is stored twice: reading the segments back
    // gives exactly the records that went in.
    const reassembled: Record<string, unknown> = {};
    for (const segment of segments) Object.assign(reassembled, JSON.parse(segment.json));
    expect(Object.keys(reassembled).sort()).toEqual(Object.keys(records).sort());
    expect(reassembled).toEqual(records);
  });

  it("keeps a light document on the plain row, so nothing changes for a few strokes", () => {
    const records = { "chapter-1.pdf#ink#1#s1": stroke(1), "chapter-1.pdf#ink#1#s2": stroke(2) };
    const { segments, deleteKinds } = packKindSegments("annotations", records);
    expect(segments).toHaveLength(1);
    expect(segments[0].kind).toBe("annotations");
    expect(isSegmentRow(segments[0].kind)).toBe(false);
    expect(JSON.parse(segments[0].json)).toEqual(records);
    expect(deleteKinds).toEqual([]);
    // qbank and the rest keep the numbered rows they have always had.
    expect(PLAIN_ROW_WHILE_SINGLE.has("qbank")).toBe(false);
    expect(packKindSegments("qbank", { a: { v: 1 } }).segments[0].kind).toBe("qbank:1");
  });

  it("deletes the numbered rows when a document shrinks back to one segment", () => {
    const { segments, deleteKinds } = packKindSegments("annotations", { "chapter-1.pdf#ink#1#s1": stroke(1) }, ["annotations:1", "annotations:2", "annotations:3"]);
    expect(segments.map((s) => s.kind)).toEqual(["annotations"]);
    expect(deleteKinds).toEqual(["annotations:1", "annotations:2", "annotations:3"]);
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
