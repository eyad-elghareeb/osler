import { describe, it, expect } from "vitest";
import { countHeadPayload, summarizeHeadMeta } from "../sync-head";
import { gzipString } from "../sync-docs";

const meta = (kind: string, raw: number | null, count: number | null, updatedAt: number | null = 0) => ({
  kind,
  raw_bytes: raw,
  record_count: count,
  updated_at: updatedAt,
});

describe("summarizeHeadMeta", () => {
  it("starts every known kind at zero so absent kinds still serialize", () => {
    const out = summarizeHeadMeta([]);
    expect(out.usedBytes).toBe(0);
    expect(out.backfillKinds).toEqual([]);
    expect(out.timestamps.qbank).toBe(0);
    expect(out.counts.flashcards).toBe(0);
  });

  it("sums storage and folds segment rows into their logical kind", () => {
    const out = summarizeHeadMeta([
      meta("qbank:1", 1000, 40, 100),
      meta("qbank:2", 800, 35, 200),
      meta("flashcards", 500, 10, 150),
    ]);
    expect(out.usedBytes).toBe(2300);
    expect(out.counts.qbank).toBe(75);
    expect(out.timestamps.qbank).toBe(200);
    expect(out.counts.flashcards).toBe(10);
    expect(out.backfillKinds).toEqual([]);
  });

  it("flags only rows whose count was never recorded and can hold records", () => {
    const out = summarizeHeadMeta([
      meta("qbank", 5000, 0),
      meta("notes", 2, 0),
      meta("flashcards", 900, 12),
    ]);
    // `notes` is a trivially-empty `{}` — parsing it could never learn
    // anything, so it must not join the backfill list and re-parse forever.
    expect(out.backfillKinds).toEqual(["qbank"]);
    // Unrecorded kinds contribute 0 to the count until phase 2 learns them —
    // the summary must not invent a number in the meantime.
    expect(out.counts.qbank).toBe(0);
    expect(out.counts.flashcards).toBe(12);
  });

  it("treats null columns as zero instead of NaN-poisoning the totals", () => {
    const out = summarizeHeadMeta([meta("qbank", null, null, null)]);
    expect(out.usedBytes).toBe(0);
    expect(out.counts.qbank).toBe(0);
    expect(out.backfillKinds).toEqual([]);
  });

  it("does not bill retired legacy rows — the quota widget must match the PUT projection", () => {
    const out = summarizeHeadMeta([
      meta("highlights", 45_000, 900, 100),
      meta("writtenDrafts", 12_000, 4, 120),
      meta("qbank", 2_000, 40, 200),
    ]);
    expect(out.usedBytes).toBe(2000);
    expect(out.counts.qbank).toBe(40);
    expect(out.counts.highlights).toBe(undefined);
    expect(out.timestamps.highlights).toBe(undefined);
  });
});

describe("countHeadPayload", () => {
  it("counts the keys of a plain-object doc", async () => {
    await expect(countHeadPayload(JSON.stringify({ a: 1, b: 2, c: 3 }), 0)).resolves.toBe(3);
  });

  it("reads through gzip exactly like the document batch does", async () => {
    const raw = JSON.stringify({ a: 1, b: 2 });
    await expect(countHeadPayload(await gzipString(raw), 1)).resolves.toBe(2);
  });

  it("returns 0 — without throwing — for empty and non-object docs", async () => {
    await expect(countHeadPayload("{}", 0)).resolves.toBe(0);
    await expect(countHeadPayload("[1,2]", 0)).resolves.toBe(0);
    await expect(countHeadPayload("null", 0)).resolves.toBe(0);
  });

  // The throw-vs-zero distinction is the backfill contract: a corrupt row must
  // contribute 0 WITHOUT being cached at 0, so it stays re-parseable. If this
  // ever resolves instead of rejecting, corrupt rows get cemented.
  it("throws on corrupt input so the caller skips the cache write", async () => {
    await expect(countHeadPayload("{nope", 0)).rejects.toThrow();
    await expect(countHeadPayload("!!!not-base64!!!", 1)).rejects.toThrow();
  });
});
