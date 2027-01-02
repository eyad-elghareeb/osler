// Web-vitals aggregation — pure, no env, no I/O. The /v1/admin/analytics/
// web-vitals handler owns the queries; this module owns the arithmetic, so the
// percentiles, the per-route CLS split and the shift-source rollup can be unit
// tested without standing up D1 (mirrors the split in support-threads.ts).
//
// Why the CLS split exists at all: a single instance-wide CLS percentile is
// unactionable. On the live instance p75 was 0.178 and p95 1.555, but every
// stored row carried a NULL path, so no screen could be named. Splitting by the
// route the shift was observed on is what turns "the site shifts" into "this
// screen shifts", and the element selectors say what moved.

/** p50/p75/p95 over a sorted ascending array; null for an empty one. */
export function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.floor((p / 100) * (sortedAsc.length - 1)));
  return sortedAsc[idx];
}

export interface VitalRow {
  metric_name: string | null;
  value: number | null;
  path?: string | null;
  detail?: string | null;
}

export interface VitalMetric {
  name: string;
  count: number;
  min: number | null;
  p50: number | null;
  p75: number | null;
  p95: number | null;
  max: number | null;
}

export interface ClsRoute {
  path: string;
  count: number;
  p50: number | null;
  p75: number | null;
  max: number | null;
}

export interface ShiftSource {
  selector: string;
  count: number;
  total: number;
}

/** Bucket for rows stored before CLS carried a path (the Sep 2026 change), so
 *  historical and current samples stay visible side by side instead of the old
 *  ones silently vanishing from the breakdown. */
export const UNATTRIBUTED_CLS_ROUTE = "(unattributed)";

/**
 * Pull the shift-element selectors out of a CLS event's stored detail.
 *
 * Defensive by necessity, not by taste: `detail` is a PII-scrubbed,
 * size-capped JSON *string* that older rows, hand-written rows and truncated
 * writes can all leave malformed. One bad row must not take the whole analytics
 * panel down, so anything unparseable yields no selectors rather than throwing.
 */
export function shiftSourceSelectors(detail: unknown): string[] {
  if (typeof detail !== "string" || !detail) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(detail);
  } catch {
    return [];
  }
  const sources = (parsed as { sources?: unknown } | null)?.sources;
  if (!Array.isArray(sources)) return [];
  return sources
    .map((s) => (s && typeof s === "object" ? String((s as { selector?: unknown }).selector ?? "") : ""))
    // The length cap mirrors the collector: a selector is structure only, and
    // an absurdly long one is a bug in the caller, not a datum worth charting.
    .filter((s) => s.length > 0 && s.length <= 120)
    .slice(0, 3);
}

/** Instance-wide percentiles per metric, alphabetical by name. */
export function aggregateMetrics(rows: VitalRow[]): VitalMetric[] {
  const byMetric = new Map<string, number[]>();
  for (const row of rows) {
    const name = row.metric_name;
    if (!name || typeof row.value !== "number" || !isFinite(row.value)) continue;
    const bucket = byMetric.get(name) ?? [];
    bucket.push(row.value);
    byMetric.set(name, bucket);
  }
  return [...byMetric.keys()].sort().map((name) => {
    const sorted = byMetric.get(name)!.sort((a, b) => a - b);
    return {
      name,
      count: sorted.length,
      min: sorted[0] ?? null,
      p50: percentile(sorted, 50),
      p75: percentile(sorted, 75),
      p95: percentile(sorted, 95),
      max: sorted[sorted.length - 1] ?? null,
    };
  });
}

/**
 * CLS split by route, worst p75 first.
 *
 * Sorting by p75 rather than by count is deliberate: the point of the panel is
 * to name the worst screen, so a long tail of healthy routes must never bury
 * it. Ties break toward the larger sample, then alphabetically, so the ordering
 * is stable across reloads instead of jittering on equal values.
 */
export function aggregateClsRoutes(rows: VitalRow[], limit = 8): ClsRoute[] {
  const byRoute = new Map<string, number[]>();
  for (const row of rows) {
    if (row.metric_name !== "CLS" || typeof row.value !== "number" || !isFinite(row.value)) continue;
    const route = row.path || UNATTRIBUTED_CLS_ROUTE;
    const bucket = byRoute.get(route) ?? [];
    bucket.push(row.value);
    byRoute.set(route, bucket);
  }
  return [...byRoute.entries()]
    .map(([path, values]) => {
      const sorted = values.sort((a, b) => a - b);
      return {
        path,
        count: sorted.length,
        p50: percentile(sorted, 50),
        p75: percentile(sorted, 75),
        max: sorted[sorted.length - 1] ?? null,
      };
    })
    .sort((a, b) => (b.p75 ?? 0) - (a.p75 ?? 0) || b.count - a.count || a.path.localeCompare(b.path))
    .slice(0, limit);
}

/**
 * Which elements actually moved, ranked by how often they were the dominant
 * source. `total` is the summed CLS they contributed, so a rare-but-violent
 * shift and a frequent-but-tiny one are both visible.
 */
export function aggregateShiftSources(rows: VitalRow[], limit = 8): ShiftSource[] {
  const seen = new Map<string, { count: number; total: number }>();
  for (const row of rows) {
    // Same finite guard as the two aggregators above: one NaN/Infinity
    // row poisoned its selector's total into NaN, which serialises as
    // null and blanks the panel cell it lands in.
    if (row.metric_name !== "CLS" || typeof row.value !== "number" || !isFinite(row.value)) continue;
    for (const selector of shiftSourceSelectors(row.detail)) {
      const entry = seen.get(selector) ?? { count: 0, total: 0 };
      entry.count += 1;
      entry.total += row.value;
      seen.set(selector, entry);
    }
  }
  return [...seen.entries()]
    .map(([selector, entry]) => ({ selector, count: entry.count, total: Number(entry.total.toFixed(3)) }))
    .sort((a, b) => b.count - a.count || a.selector.localeCompare(b.selector))
    .slice(0, limit);
}
