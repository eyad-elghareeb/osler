// Sync HEAD summarization — pure, no env, no I/O. `getSyncHead` (index.ts)
// owns the queries; this module owns the arithmetic, so per-kind timestamps,
// counts, the storage total and the record_count backfill decision can be unit
// tested without standing up D1 (mirrors the split in web-vitals.ts).
//
// Why the split matters for performance: the reconcile HEAD (`GET /v1/sync?head=true`)
// runs on every startup, Sync Now, offline→online transition and 401/409
// recovery — it is the highest-frequency authenticated call. Its first query
// selects metadata only (kind, raw_bytes, record_count, updated_at); payloads,
// which can total megabytes per user, are fetched solely for rows whose count
// was never recorded, and only once per row ever.

import { baseKindOfRow } from "./sync-orchestrator";
import { RETIRED_SYNC_KINDS, SYNC_KINDS, base64ToBytes, gunzipBytes } from "./sync-docs";

/** One row of the metadata pass — everything the HEAD needs except payloads. */
export interface HeadMetaRow {
  kind: string;
  raw_bytes: number | null;
  record_count: number | null;
  updated_at: number | null;
}

export interface HeadSummary {
  timestamps: Record<string, number>;
  counts: Record<string, number>;
  usedBytes: number;
  /**
   * Exact row kinds (segments included — `"qbank:2"`, not `"qbank"`) whose
   * record_count was never recorded and must be learned from one payload
   * parse each. Empty once every legacy row has been backfilled, after which
   * the HEAD is pure SQL with zero payload bytes transferred.
   */
  backfillKinds: string[];
}

/**
 * Fold metadata rows into per-kind timestamps/counts plus the storage total.
 * Segment rows fold into their logical kind (newest timestamp wins, counts
 * sum), so clients see the same per-kind view as the document batch.
 */
const RETIRED = new Set<string>(RETIRED_SYNC_KINDS);

export function summarizeHeadMeta(rows: HeadMetaRow[]): HeadSummary {
  const timestamps: Record<string, number> = {};
  const counts: Record<string, number> = {};
  for (const k of SYNC_KINDS) { timestamps[k] = 0; counts[k] = 0; }
  let usedBytes = 0;
  const backfillKinds: string[] = [];
  for (const row of rows) {
    // Retired legacy rows are dead weight the next PUT lazily deletes — the
    // storage total must not bill them, or the quota widget alone of the
    // three sync surfaces (HEAD, pull, PUT projection) over-reports.
    if (RETIRED.has(baseKindOfRow(row.kind ?? ""))) continue;
    usedBytes += Number(row.raw_bytes || 0);
    const count = Number(row.record_count ?? 0);
    // A row whose count was never recorded needs one payload parse to learn
    // it — but only when it can actually hold records. A trivially-empty doc
    // (`{}`, 2 raw bytes) is skipped so emptied kinds never re-parse.
    if (!count && Number(row.raw_bytes || 0) > 2) backfillKinds.push(row.kind);
    const base = baseKindOfRow(row.kind ?? "");
    if (typeof row.updated_at === "number") timestamps[base] = Math.max(timestamps[base] ?? 0, row.updated_at);
    counts[base] = (counts[base] ?? 0) + count;
  }
  return { timestamps, counts, usedBytes, backfillKinds };
}

/**
 * Parse one backfill payload into its record count: the number of keys of a
 * plain-object doc, 0 for an empty or non-object doc. THROWS on corrupt input
 * (bad base64, failed gunzip, invalid JSON) — the caller treats that as
 * "contribute 0 and do not cache", so a corrupt row stays re-parseable
 * instead of being cemented at 0. That throw-vs-zero distinction is the whole
 * contract; do not collapse it.
 */
export async function countHeadPayload(payload: string, compressed: number): Promise<number> {
  const json = compressed ? await gunzipBytes(base64ToBytes(payload)) : payload;
  const parsed = JSON.parse(json);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed).length : 0;
}
