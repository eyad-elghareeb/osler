/**
 * Isolate-level cache for R2 object METADATA (size + etag), used by the
 * Range path of `GET /v1/content/…`.
 *
 * ## Why this exists
 *
 * A `206 Partial Content` response needs the object's total size to build
 * `Content-Range: bytes <start>-<end>/<size>`, and the only way to learn it
 * is a metadata read. The current range handler therefore spends TWO R2
 * operations per seek — a `head()` for the size, then a ranged `get()` for the
 * bytes. Browsers seek aggressively: Chrome alone issues an initial probe
 * range, then a fresh range on every seek, and Safari re-probes after every
 * stall. A 200-student cohort pressing play at the same moment multiplies both
 * operations by 200.
 *
 * Size and etag for a given R2 key are effectively immutable for the lifetime
 * of a playback session — content is only replaced by a publish, which writes
 * a new object under a NEW key (versioned pack paths) rather than mutating an
 * existing one. So a short-lived per-isolate cache is safe: it collapses the
 * repeated `head()` for one isolate into a single R2 read, halving the
 * operations a seek storm costs, and it also gives the `If-None-Match`
 * short-circuit a value to compare against without touching R2 at all.
 *
 * ## What this is NOT
 *
 * It is not a body cache. Bytes still come from R2 (or the edge Cache API on
 * the non-range path). It is also deliberately per-isolate and short-TTL
 * rather than a Durable Object or KV mirror: the goal is to remove duplicate
 * metadata reads inside one isolate's request burst, not to build a
 * cross-PoP metadata service. A stale size can never be served, because every
 * cached entry is validated by its own TTL against a wall clock and the entry
 * is discarded outright on expiry.
 */

/** How long a size/etag pair may be reused inside one isolate. */
export const MEDIA_META_TTL_MS = 60_000;

/** Upper bound on tracked objects, so a pathological key space cannot grow
 *  the isolate's heap without limit. Eviction is oldest-first (Map preserves
 *  insertion order), which for a TTL cache is also approximately
 *  least-recently-stored first. */
export const MEDIA_META_MAX_ENTRIES = 256;

export interface ObjectMeta {
  /** Total object size in bytes — the denominator of `Content-Range`. */
  size: number;
  /** Quoted ETag, or null when R2 did not expose one. */
  etag: string | null;
  /** Epoch ms after which this entry must be re-read from R2. */
  expiresAt: number;
}

const cache = new Map<string, ObjectMeta>();

/** Read a cached entry, or null when absent or expired. Expired entries are
 *  deleted on access so a cold key does not leave a tombstone behind. */
export function getObjectMeta(key: string, t: number): ObjectMeta | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= t) {
    cache.delete(key);
    return null;
  }
  return hit;
}

export function setObjectMeta(key: string, size: number, etag: string | null, t: number): ObjectMeta {
  // Refresh insertion order so the eviction sweep below drops the coldest keys
  // rather than the ones a hot video just re-read.
  cache.delete(key);
  const entry: ObjectMeta = { size, etag, expiresAt: t + MEDIA_META_TTL_MS };
  cache.set(key, entry);
  if (cache.size > MEDIA_META_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  return entry;
}

/** Test seam — an isolate is long-lived, so tests need a clean slate. */
export function clearObjectMetaCache(): void {
  cache.clear();
}

export type RangeMetadata =
  | { kind: "ready"; meta: ObjectMeta; charged: boolean }
  | { kind: "missing" }
  | { kind: "throttled" };

/** Never spend an R2 HEAD on the range path without debiting the miss budget.
 * A cold request reuses that debit for its GET; a warm slice cache hit stays
 * free. Length-prefixing the cohort keeps memory keys separate even when
 * two hosts serve the same relative path. */
export async function rangeMetadata(args: {
  bucket: Pick<R2Bucket, "head">;
  key: string;
  cohort: string;
  at: number;
  allowMiss: () => boolean;
}): Promise<RangeMetadata> {
  const key = `${args.cohort.length}:${args.cohort}${args.key}`;
  const cached = getObjectMeta(key, args.at);
  if (cached) return { kind: "ready", meta: cached, charged: false };
  if (!args.allowMiss()) return { kind: "throttled" };
  const head = await args.bucket.head(args.key);
  if (!head) return { kind: "missing" };
  const etag = typeof head.etag === "string" && head.etag
    ? (head.etag.startsWith('"') ? head.etag : `"${head.etag}"`)
    : null;
  return { kind: "ready", meta: setObjectMeta(key, head.size, etag, args.at), charged: true };
}
