// publish-staged batch core — the logic behind POST
// /v1/admin/content/publish-staged, extracted so the batching and outcome
// classification can be unit tested without an R2 binding.
//
// Why this exists at all: each key costs 3 R2 ops (get, put, delete) and the
// free plan caps subrequests per invocation, so a run moves only the head of
// the sent list (MAX_PUBLISH_PER_RUN) and reports the rest as `remaining`.
// The admin UI loops, re-sending only its still-pending keys. An early version
// of that loop re-sent the FULL list every run, so run 2+ re-processed the
// same (already moved, silently skipped) head, published nothing new, and
// broke out — every manual publish moved exactly one batch and large folders
// needed repeated clicks to finish. The tests below pin the fixed protocol:
// pending-only sends, explicit failedKeys/skippedKeys, exact dst→staged
// mapping for moved keys.

/** One run moves at most this many keys (3 R2 ops each, under the cap). */
export const MAX_PUBLISH_PER_RUN = 14;

/** Minimal R2 surface the batch needs (real binding satisfies this).
 *
 *  Streams object bodies end to end: a staged video pack can be hundreds of
 *  megabytes, far past the 128 MB worker memory ceiling, so the copy must
 *  never `arrayBuffer()` the whole object. R2 `put` accepts the `get`
 *  stream directly. */
export interface StagedBucket {
  get(key: string): Promise<{ body: ReadableStream; httpMetadata?: { contentType?: string } } | null>;
  put(key: string, body: ReadableStream, opts?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  delete(key: string): Promise<unknown>;
}

export interface PublishStagedOutcome {
  /** Student-facing keys written this run (`content-files/...`). */
  published: string[];
  /** Refused + copy-failed count (matches failedKeys.length). */
  failed: number;
  /** Staged keys refused (bad category) or whose copy threw. Stays staged. */
  failedKeys: string[];
  /** Staged keys with no object behind them (already moved). Safe to drop. */
  skippedKeys: string[];
  /** Keys of the SENT list not attempted this run (head-batching). */
  remaining: number;
  /** True when the sent list was fully attempted with nothing refused. */
  complete: boolean;
  /** Categories touched by moved keys (caller regenerates one manifest each). */
  categories: string[];
}

/** Accept only in-keyspace, traversal-free staged keys. Segment-wise, so a
 *  shadow `//` or `.` segment cannot publish beside the checked key. */
export function isStagedKey(k: unknown): k is string {
  return (
    typeof k === "string" &&
    k.startsWith("content-staging/") &&
    !k.includes("\\") &&
    !/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069?#%]/.test(k) &&
    k.split("/").every((segment) => segment.trim() === segment && segment !== "" && segment !== "." && segment !== ".." && segment.toLowerCase() !== "__drafts__")
  );
}

/** Dedupe (a folder's staged children can be collected more than once) and
 *  drop folder placeholders that carry no student-facing content. */
export function dedupeStagedKeys(keys: string[]): string[] {
  return [...new Set(keys)].filter((k) => !k.endsWith("/") && !k.endsWith("/.keep"));
}

/** `content-staging/qbank/c/q.json` → `qbank/c/q.json`. */
export function stagedRel(key: string): string {
  return key.slice("content-staging/".length);
}

/** Staged key → student-facing destination key. */
export function stagedDst(key: string): string {
  return `content-files/${stagedRel(key)}`;
}

/** Move one head-batch from staging to student files. Never throws for a
 *  single bad key — refusals, missing sources and copy errors are reported
 *  per key so one rotten file can't abort the batch. */
export async function publishStagedBatch(
  content: StagedBucket,
  keys: string[],
  opts: {
    maxPerRun?: number;
    isCategory: (cat: string) => boolean;
    contentTypeFor: (rel: string) => string;
    onError?: (key: string, err: unknown) => void;
  },
): Promise<PublishStagedOutcome> {
  const max = opts.maxPerRun ?? MAX_PUBLISH_PER_RUN;
  const unique = dedupeStagedKeys(keys);
  const categories = new Set<string>();
  const published: string[] = [];
  const failedKeys: string[] = [];
  const skippedKeys: string[] = [];
  for (const key of unique.slice(0, max)) {
    const rel = stagedRel(key);
    const cat = rel.split("/")[0];
    // A bogus top-level segment must never reach the manifest regen — it
    // would create a junk manifest the student app may end up fetching.
    if (!cat || !opts.isCategory(cat)) {
      failedKeys.push(key);
      continue;
    }
    try {
      const src = await content.get(key);
      // Already moved by an earlier run (a retry overlaps the previous
      // head). Explicit, so the caller drops it instead of stalling on it.
      if (!src || !src.body) {
        skippedKeys.push(key);
        continue;
      }
      const dstKey = stagedDst(key);
      // Streamed copy — never buffered, so multi-hundred-megabyte staged
      // packs publish without touching the worker memory ceiling.
      await content.put(dstKey, src.body, { httpMetadata: { contentType: opts.contentTypeFor(rel) } });
      await content.delete(key);
      published.push(dstKey);
      categories.add(cat);
    } catch (e) {
      failedKeys.push(key);
      opts.onError?.(key, e);
    }
  }
  const remaining = Math.max(0, unique.length - max);
  return {
    published,
    failed: failedKeys.length,
    failedKeys,
    skippedKeys,
    remaining,
    complete: remaining === 0 && failedKeys.length === 0,
    categories: [...categories],
  };
}
