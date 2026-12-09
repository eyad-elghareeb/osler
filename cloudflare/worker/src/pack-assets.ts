// Publish-time asset copy: list a pack's asset folders and copy every object
// into the student-facing published directory.
//
// Two failures this module exists to stop hiding:
//
//   1. A get() that came back empty, or threw, was `return`ed away. The publish
//      reported success, the pack shipped without that image, and the gap only
//      surfaced later as a random 404 in the student app.
//   2. One rejected copy rejected its Promise.all chunk, which aborted the rest
//      of the copy inside hybridPublish's catch. Every asset after the bad one
//      was left behind, again behind a successful publish.
//
// The copy now reports every key it could not copy, and the caller puts that in
// the publish response and the audit row instead of a console line. The listing
// is the source of truth: whatever sits under `<r2_key_base>/<folder>/` is what
// students should get, whether or not the pack body mentions it.

import { guessImageContentType } from "./r2-keys";
import { listingPageCap, opReserve, type OpLedger } from "./backfill-scope";

export interface AssetCopyFailure {
  /** Source key that was listed but not copied. */
  key: string;
  reason: string;
}

export interface AssetCopyResult {
  /** Destination keys written. */
  written: string[];
  /** Listed objects that did not reach the destination, with why. */
  failed: AssetCopyFailure[];
  /** Objects the listing returned, before folder-marker filtering. */
  scanned: number;
  /** True when the invocation budget stopped the walk before the last page. */
  truncated: boolean;
}

/** The slice of the R2 binding this module needs. */
export interface AssetBucket {
  list(opts: { prefix: string; limit?: number; cursor?: string }): Promise<{
    objects?: { key: string }[];
    truncated?: boolean;
    cursor?: string;
  } | null>;
  get(key: string): Promise<{ body: unknown } | null>;
  put(key: string, value: unknown, opts?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
}

const CHUNK_SIZE = 8;

/**
 * Copy every object under `<srcPrefix><folder>/` to `<dstPrefix><folder>/`.
 *
 * Never throws for a single bad object: each copy is isolated, so one unreadable
 * file cannot stop the rest of the pack. `failed` is the signal the caller has to
 * surface; an empty `failed` with `truncated: false` is a complete copy.
 */
export async function copyPackAssets(
  env: { CONTENT?: unknown },
  srcPrefix: string,
  dstPrefix: string,
  folders: readonly string[],
  log?: OpLedger,
): Promise<AssetCopyResult> {
  const result: AssetCopyResult = { written: [], failed: [], scanned: 0, truncated: false };
  const r2 = env.CONTENT as AssetBucket | undefined;
  if (!r2) {
    result.failed.push({ key: srcPrefix, reason: "content storage not configured" });
    return result;
  }
  const reserve = log ? opReserve(log.cap) : 0;
  for (const folder of folders) {
    const srcFolder = `${srcPrefix}${folder}/`;
    let cursor: string | undefined = undefined;
    for (let page = 0; page < (log ? listingPageCap(log, reserve) : 5); page++) {
      if (log && log.used >= log.cap - reserve) {
        result.truncated = true;
        break;
      }
      if (log) log.used += 1;
      const listed = await r2.list({ prefix: srcFolder, limit: 1000, cursor });
      const items = (listed?.objects || []).filter((o) => {
        const rel = String(o.key).slice(srcFolder.length);
        return rel && !rel.endsWith("/");
      });
      result.scanned += items.length;
      for (let i = 0; i < items.length; i += CHUNK_SIZE) {
        if (log && log.used >= log.cap - reserve) {
          result.truncated = true;
          break;
        }
        const chunk = items.slice(i, i + CHUNK_SIZE);
        await Promise.all(
          chunk.map(async (item) => {
            const rel = String(item.key).slice(srcFolder.length);
            const dstKey = `${dstPrefix}${folder}/${rel}`;
            try {
              const src = await r2.get(item.key);
              if (!src || !src.body) {
                result.failed.push({ key: item.key, reason: "object missing or has no body" });
                return;
              }
              await r2.put(dstKey, src.body, { httpMetadata: { contentType: guessImageContentType(rel) } });
              if (log) log.used += 2;
              result.written.push(dstKey);
            } catch (e: any) {
              result.failed.push({ key: item.key, reason: String(e?.message ?? e) });
            }
          }),
        );
      }
      if (result.truncated) break;
      if (!listed?.truncated) break;
      cursor = listed.cursor;
    }
    if (result.truncated) break;
  }
  return result;
}

/**
 * Asset names a pack body references by relative path: `"src": "images/x.jpg"`
 * in stations.json, `![](images/x.jpg)` in markdown, `media/clip.mp4` in a video
 * pack. Only bare relative references count; an absolute URL or a data URI is
 * not something this copy is responsible for.
 */
export function referencedAssetNames(body: string, folder: string): string[] {
  const out = new Set<string>();
  if (!body) return [];
  const re = new RegExp(`(?:^|[\\s"'(])${folder}/([^\\s"'()<>]+\\.(?:jpe?g|png|gif|webp|avif|svg|mp4|webm|m4a|mp3))`, "gi");
  for (const m of body.matchAll(re)) {
    const name = m[1];
    if (name && !/^[a-z]+:/i.test(name)) out.add(name);
  }
  return [...out];
}

/**
 * Referenced assets that did not reach the published folder. A non-empty list
 * means the pack published with images its own body points at, which is exactly
 * the state that used to be discovered by a student.
 */
export function missingReferencedAssets(
  body: string,
  written: string[],
  dstPrefix: string,
  folder: string,
): string[] {
  const prefix = `${dstPrefix}${folder}/`;
  const have = new Set(written.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)));
  return referencedAssetNames(body, folder).filter((name) => !have.has(name));
}
