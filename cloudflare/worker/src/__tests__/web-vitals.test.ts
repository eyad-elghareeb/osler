import { describe, it, expect } from "vitest";
import {
  aggregateClsRoutes,
  aggregateMetrics,
  aggregateShiftSources,
  percentile,
  shiftSourceSelectors,
  UNATTRIBUTED_CLS_ROUTE,
  type VitalRow,
} from "../web-vitals";

const clsRow = (value: number, path: string | null, sources?: string[]): VitalRow => ({
  metric_name: "CLS",
  value,
  path,
  detail: sources ? JSON.stringify({ sources: sources.map((selector) => ({ selector, value })) }) : null,
});

describe("percentile", () => {
  it("is null for an empty sample", () => {
    expect(percentile([], 75)).toBeNull();
  });
  it("indexes a sorted array without going out of range at p100", () => {
    expect(percentile([1, 2, 3, 4], 0)).toBe(1);
    expect(percentile([1, 2, 3, 4], 100)).toBe(4);
  });
});

describe("aggregateMetrics", () => {
  it("computes percentiles per metric, sorted by name", () => {
    const out = aggregateMetrics([
      { metric_name: "TTFB", value: 200 },
      { metric_name: "TTFB", value: 400 },
      { metric_name: "CLS", value: 0.1 },
      { metric_name: "CLS", value: 0.2 },
    ]);
    expect(out.map((m) => m.name)).toEqual(["CLS", "TTFB"]);
    expect(out[0]).toMatchObject({ count: 2, min: 0.1, max: 0.2 });
  });

  // A null metric or value would otherwise become a `null` bucket and render as
  // a nameless row in the panel.
  it("drops rows with no metric name or a non-numeric value", () => {
    const out = aggregateMetrics([
      { metric_name: null, value: 5 },
      { metric_name: "CLS", value: null },
      { metric_name: "CLS", value: NaN },
      { metric_name: "CLS", value: 0.1 },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ name: "CLS", count: 1 });
  });

  it("returns an empty list when the window has no samples", () => {
    expect(aggregateMetrics([])).toEqual([]);
  });
});

describe("shiftSourceSelectors", () => {
  it("reads the selectors the collector recorded", () => {
    const detail = JSON.stringify({ sources: [{ selector: "div.card", value: 0.3 }, { selector: "header", value: 0.1 }] });
    expect(shiftSourceSelectors(detail)).toEqual(["div.card", "header"]);
  });

  // `detail` is a scrubbed, size-capped string on a shared telemetry table. A
  // truncated write or a hand-edited row must degrade to "no attribution",
  // never take the analytics panel down.
  it("returns nothing rather than throwing on malformed input", () => {
    expect(shiftSourceSelectors("not json{{{")).toEqual([]);
    expect(shiftSourceSelectors("")).toEqual([]);
    expect(shiftSourceSelectors(null)).toEqual([]);
    expect(shiftSourceSelectors(undefined)).toEqual([]);
    expect(shiftSourceSelectors('{"sources":"nope"}')).toEqual([]);
    expect(shiftSourceSelectors("[]")).toEqual([]);
    expect(shiftSourceSelectors(JSON.stringify({ sources: [null, 7, {}] }))).toEqual([]);
  });

  it("caps the list length and rejects an implausibly long selector", () => {
    const many = JSON.stringify({ sources: Array.from({ length: 9 }, (_, i) => ({ selector: `el${i}` })) });
    expect(shiftSourceSelectors(many)).toHaveLength(3);
    expect(shiftSourceSelectors(JSON.stringify({ sources: [{ selector: "x".repeat(200) }] }))).toEqual([]);
  });
});

describe("aggregateClsRoutes", () => {
  it("ignores non-CLS rows", () => {
    expect(aggregateClsRoutes([{ metric_name: "TTFB", value: 900, path: "/" }])).toEqual([]);
  });

  // NOTE on the expected p75: `percentile` is the pre-existing shared helper
  // (it backs every admin analytics panel), and it indexes the sorted array as
  // floor(p/100 * (n-1)). For n=2 that is floor(0.75) = 0, so p75 reads the LOWER
  // value. Nearest-rank would give 0.4. The quirk is inherited, not introduced —
  // changing it would restate every historical reading in the panel, which is a
  // separate decision. Asserted here so a future change to the helper is caught.
  it("percentiles per route", () => {
    const out = aggregateClsRoutes([
      clsRow(0.4, "/qbank/:id"),
      clsRow(0.2, "/qbank/:id"),
      clsRow(0.01, "/library/:id"),
    ]);
    const qbank = out.find((r) => r.path === "/qbank/:id")!;
    expect(qbank).toMatchObject({ count: 2, p50: 0.2, p75: 0.2, max: 0.4 });
  });

  // The whole point of the panel: name the worst screen, not the busiest one.
  it("orders by worst p75, not by sample count", () => {
    const out = aggregateClsRoutes([
      ...Array.from({ length: 20 }, () => clsRow(0.01, "/busy-but-fine")),
      clsRow(0.9, "/one-bad-view"),
    ]);
    expect(out[0].path).toBe("/one-bad-view");
  });

  it("keeps pre-instrumentation rows visible under an explicit bucket", () => {
    const out = aggregateClsRoutes([clsRow(0.3, null), clsRow(0.1, "/qbank/:id")]);
    expect(out.some((r) => r.path === UNATTRIBUTED_CLS_ROUTE)).toBe(true);
  });

  it("caps the list and breaks ties deterministically", () => {
    const rows = Array.from({ length: 20 }, (_, i) => clsRow(0.5, `/route-${String(i).padStart(2, "0")}`));
    const first = aggregateClsRoutes(rows);
    expect(first).toHaveLength(8);
    expect(aggregateClsRoutes(rows).map((r) => r.path)).toEqual(first.map((r) => r.path));
  });
});

describe("aggregateShiftSources", () => {
  it("counts occurrences and sums the CLS each contributed", () => {
    const out = aggregateShiftSources([
      clsRow(0.4, "/a", ["div.sticky-bar"]),
      clsRow(0.2, "/b", ["div.sticky-bar"]),
      clsRow(0.05, "/c", ["img.poster"]),
    ]);
    expect(out[0]).toEqual({ selector: "div.sticky-bar", count: 2, total: 0.6 });
    expect(out[1]).toEqual({ selector: "img.poster", count: 1, total: 0.05 });
  });

  it("ignores non-finite values instead of poisoning a selector total", () => {
    const out = aggregateShiftSources([
      clsRow(0.4, "/a", ["div.sticky-bar"]),
      clsRow(Number.NaN, "/a", ["div.sticky-bar"]),
      clsRow(Number.POSITIVE_INFINITY, "/a", ["div.sticky-bar"]),
    ]);
    expect(out).toEqual([{ selector: "div.sticky-bar", count: 1, total: 0.4 }]);
  });

  it("ignores rows with no attribution and rows that are not CLS", () => {
    const out = aggregateShiftSources([
      clsRow(0.5, "/a"),
      { metric_name: "TTFB", value: 800, detail: JSON.stringify({ sources: [{ selector: "div.x" }] }) },
    ]);
    expect(out).toEqual([]);
  });
});
