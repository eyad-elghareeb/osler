// Large-file upload rules — pure, no env, no I/O. The admin upload routes own
// the requests; this module owns the arithmetic and the validation, so the part
// planning and the key guard can be unit tested without an R2 binding.
//
// Why this exists at all: the original single-request upload endpoint
// base64-encoded the whole file into one JSON body. That inflates the payload by
// a third, the endpoint caps the body at 30 MB, and the platform caps a request
// at 100 MB — so the practical ceiling was ~22 MB and a 100 MB upload could not
// land at any size. R2 multipart removes all three limits: parts are raw binary,
// each request carries 8 MB, and the only ceiling left is R2's object size.

/** Validate a key for a direct R2 content write. Returns an error message, or
 *  null when the key is safe to write.
 *
 *  Shared by the single-request upload endpoint and the multipart endpoints so
 *  the two cannot drift: the multipart flow re-supplies the key on every part,
 *  and a check that only ran at init would let a client stage parts and then
 *  complete an upload under a key that was never validated. */
export function contentWriteKeyError(key: string): string | null {
  if (!key) return "key required";
  // R2's key limit is bytes, not characters: an Arabic name can pass a
  // character count and still fail mid-batch at the bucket.
  if (new TextEncoder().encode(key).length > 1024) return "key too long";
  // Only the content keyspaces are writable, and keys must stay inside them.
  // Segment-wise, not substring: `a..b.json` is a legitimate name, while an
  // empty segment (`//`), a `.` segment, or a `__drafts__` overlay segment
  // creates a shadow key beside the real one that duplicate checks and
  // manifests never see. Control and bidi/zero-width characters are rejected
  // too: such a key is creatable yet never cleanly servable, and a bidi
  // control can make one extension display as another.
  const isContentKey = key.startsWith("content-files/") || key.startsWith("content-staging/") || key.startsWith("content-manifests/");
  const segments = key.split("/");
  const isSafePath =
    !key.includes("\\") &&
    !key.startsWith("/") &&
    !/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069?#%]/.test(key) &&
    segments.length > 1 &&
    segments.every((segment) => segment.trim() === segment && segment !== "" && segment !== "." && segment !== ".." && segment.toLowerCase() !== "__drafts__");
  if (!isContentKey || !isSafePath) return "Invalid key";
  return null;
}

/** R2 requires every part except the last to be at least 5 MB, and an upload
 *  may carry at most 10,000 parts (verified against the R2 multipart limits,
 *  Sep 2026 — the 1,000 figure that floats around is the listParts page
 *  size, not the parts ceiling). `complete` rejects a short non-final part. */
export const MULTIPART_MIN_PART_BYTES = 5 * 1024 * 1024;
export const MULTIPART_MAX_PARTS = 10_000;
/** Per-request ceiling for one part. Not an R2 limit — this only stops a single
 *  request from being arbitrarily large; the client is told to use 8 MB. */
export const MULTIPART_MAX_PART_BYTES = 64 * 1024 * 1024;
/** The part size the server asks clients for. 8 MB puts a 100 MB file at 13
 *  requests and a 1 GB file at 128, both far inside the part ceiling, while each
 *  individual request stays an order of magnitude below the platform's
 *  request-body limit. */
export const MULTIPART_DEFAULT_PART_BYTES = 8 * 1024 * 1024;
/** Absolute ceiling for one assembled upload. R2 itself allows terabytes, but
 *  instance content is packs, figures and video-scale files — 5 GiB stops
 *  absurdity while leaving every legitimate upload far below it. Enforced
 *  against server-observed staged bytes at complete time (and incrementally
 *  per part), never against the client-declared size, which is advisory. */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;
/** Cap on concurrent in-flight uploads per admin. Init is cheap and the admin
 *  rate bucket is generous, so without this a looping client mints unbounded
 *  R2 multipart uploads, each of which bills staged parts until aborted. */
export const MAX_INFLIGHT_UPLOADS = 10;
/** In-flight uploads untouched for longer than this are aborted by the cron
 *  sweep. A crashed browser tab never calls abort, and the Workers R2 API
 *  exposes no listMultipartUploads — without D1-tracked expiry those staged
 *  parts would bill forever. 24h is far beyond any legitimate upload. */
export const UPLOAD_EXPIRY_MS = 24 * 60 * 60 * 1000;

/** A staged part as the server observed it: the request body length recorded
 *  at PUT time, keyed so retries upsert idempotently instead of
 *  double-counting. Never client claims — the complete leg validates the
 *  assembly against these rows, which is what makes the floor and total
 *  checks real enforcement rather than advisory arithmetic. */
export interface StagedPartSize {
  partNumber: number;
  sizeBytes: number;
}

/** Validate a completion against server-observed staged sizes.
 *
 *  Returns an error message, or null when R2 should accept the assembly.
 *  Mirrors R2's own rules (non-final parts >= 5 MB and equal-sized) so a
 *  misbehaving client fails here with a 400 naming the problem, instead of
 *  failing deep inside R2 after the whole transfer — with one deliberate
 *  tightening: part numbers need not be contiguous after part 1 (R2 allows
 *  gaps), but part 1 itself is required, every listed part must have been
 *  staged under this upload, and the assembled total must fit
 *  MAX_UPLOAD_BYTES. Part 1 is the only part whose head the image ceiling
 *  probed at staging time; a completion omitting it assembled a file whose
 *  real header (in part 2) was never probed, so a gigapixel image staged
 *  behind a benign part 1 published unchecked. */
export function completePartsError(
  parts: Array<{ partNumber: number; etag: string }>,
  staged: StagedPartSize[],
): string | null {
  if (parts.length === 0) return "at least one part is required";
  if (parts.length > MULTIPART_MAX_PARTS) return "too many parts";
  const seen = new Set<number>();
  for (const p of parts) {
    if (!Number.isInteger(p.partNumber) || p.partNumber < 1 || p.partNumber > MULTIPART_MAX_PARTS || !p.etag) {
      return "invalid parts payload";
    }
    if (seen.has(p.partNumber)) return "duplicate part numbers";
    seen.add(p.partNumber);
  }
  if (!seen.has(1)) return "first part is required";
  const stagedByNumber = new Map(staged.map((s) => [s.partNumber, s.sizeBytes]));
  for (const n of seen) {
    if (!stagedByNumber.has(n)) return "part was never staged";
  }
  const max = Math.max(...seen);
  const nonFinal = [...seen].filter((n) => n !== max);
  const sizes = nonFinal.map((n) => stagedByNumber.get(n) as number);
  if (sizes.some((s) => s < MULTIPART_MIN_PART_BYTES)) return "non-final part below the 5 MB minimum";
  if (sizes.length > 0 && sizes.some((s) => s !== sizes[0])) return "non-final parts must be equal-sized";
  const total = [...seen].reduce((sum, n) => sum + (stagedByNumber.get(n) as number), 0);
  if (total > MAX_UPLOAD_BYTES) return "upload exceeds the size limit";
  return null;
}

/** Decide how a direct R2 content write reaches students.
 *
 *  Pure routing so it can be unit tested; the routes own the R2 calls.
 *  - content-staging/ is invisible until published: nothing to do.
 *  - content-manifests/ is operator-owned bytes: preserve them exactly and
 *    just move the version, so versioned clients refetch instead of sitting
 *    on the year-immutable cached copy. (Regenerating here would derive the
 *    manifest from content-files/ and clobber the hand edit.)
 *  - content-files/ under a known category: regenerate that category's
 *    manifest (which embeds a version bump). Unknown category: bump anyway
 *    so changed pack bytes still move every cache. */
export function manifestPropagationForKey(key: string): { regenCategory: string | null; bump: boolean } {
  if (key.startsWith("content-staging/")) return { regenCategory: null, bump: false };
  if (key.startsWith("content-manifests/")) return { regenCategory: null, bump: true };
  if (key.startsWith("content-files/")) {
    const cat = key.slice("content-files/".length).split("/")[0];
    return { regenCategory: cat || null, bump: true };
  }
  return { regenCategory: null, bump: false };
}

/** How a file of `totalBytes` splits into parts of `partSize`.
 *
 *  Returns an error message, or null when the upload is representable. Two
 *  things can make it unrepresentable: a file that would need more than the
 *  10,000-part ceiling (at 8 MB parts that is ~80 GB, so unreachable in
 *  practice but cheap to refuse rather than to fail deep inside R2), and a
 *  part size below the protocol floor, which would make every part except the
 *  last invalid. */
export function planParts(totalBytes: number, partSize: number): string | null {
  if (!Number.isFinite(totalBytes) || totalBytes < 0) return "invalid size";
  if (!Number.isInteger(partSize) || partSize < MULTIPART_MIN_PART_BYTES) return "invalid part size";
  if (totalBytes === 0) return "empty file";
  if (Math.ceil(totalBytes / partSize) > MULTIPART_MAX_PARTS) return "too many parts";
  return null;
}

/** Ceiling for one raw (non-JSON) asset PUT. The asset door is the video
 *  path — raw binary, no base64 — so the cap sits at the platform's own
 *  request-body ceiling rather than the 30 MB JSON budget: it refuses the
 *  unbounded stream the route used to hand R2 (and names the limit in a
 *  413 the editor can show) without taking a working video upload away.
 *  Anything larger belongs on the multipart path, whose ceiling is
 *  MAX_UPLOAD_BYTES. */
export const MAX_ASSET_RAW_BYTES = 100 * 1024 * 1024;
/** How much of a raw asset is buffered before the write so the image
 *  ceiling can judge its header. 1 MiB covers a JPEG frame header behind
 *  large APP segments and an AVIF meta box; the rest streams. */
export const ASSET_HEAD_BYTES = 1024 * 1024;

export class AssetBodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Asset body exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
    this.name = "AssetBodyTooLargeError";
  }
}

export interface BoundedAssetBody {
  /** Bytes to hand R2: buffered when the whole body fit in the head (or
   *  arrived chunked with no declared length), a counted stream otherwise. */
  body: Uint8Array | ReadableStream;
  /** The first bytes, for the image-dimension probe. */
  head: Uint8Array;
}

/**
 * Prepare a raw asset body for R2 under a hard cap, with its head in hand.
 *
 * The route used to pass `request.body` straight to R2: no size bound of
 * its own and no chance to probe the image header, so the pixel ceiling
 * every other door enforces did not exist here. Buffering the whole body
 * to fix that would put a 100 MB video in Worker memory, so only the head
 * is buffered; the remainder streams through a counter that errors the
 * write the moment the cap is crossed, and a declared Content-Length
 * past the cap is refused before a byte is read. A chunked body (no
 * declared length — not what a browser File upload sends) is buffered
 * under the same cap, because R2 needs a length for a streamed put.
 */
export async function prepareBoundedAssetBody(
  request: Request,
  maxBytes: number = MAX_ASSET_RAW_BYTES,
): Promise<BoundedAssetBody> {
  const declaredHeader = request.headers.get("content-length");
  const declared = declaredHeader === null ? null : Number(declaredHeader);
  if (declared !== null && (!Number.isSafeInteger(declared) || declared < 0)) {
    throw new AssetBodyTooLargeError(maxBytes);
  }
  if (declared !== null && declared > maxBytes) throw new AssetBodyTooLargeError(maxBytes);
  if (!request.body) return { body: new Uint8Array(0), head: new Uint8Array(0) };
  if (declared === null) {
    let bytes: Uint8Array;
    try {
      bytes = await readBinaryBody(request, maxBytes);
    } catch {
      throw new AssetBodyTooLargeError(maxBytes);
    }
    return { body: bytes, head: bytes.subarray(0, ASSET_HEAD_BYTES) };
  }
  const reader = request.body.getReader();
  const headChunks: Uint8Array[] = [];
  let headBytes = 0;
  let exhausted = false;
  try {
    while (headBytes < ASSET_HEAD_BYTES && headBytes < declared) {
      const { done, value } = await reader.read();
      if (done) { exhausted = true; break; }
      headChunks.push(value);
      headBytes += value.byteLength;
      if (headBytes > maxBytes) throw new AssetBodyTooLargeError(maxBytes);
    }
  } catch (error) {
    try { await reader.cancel(); } catch { }
    reader.releaseLock();
    throw error;
  }
  const head = new Uint8Array(headBytes);
  let at = 0;
  for (const chunk of headChunks) { head.set(chunk, at); at += chunk.byteLength; }
  if (exhausted || headBytes >= declared) {
    // The whole body is the head. A body longer than declared cannot
    // arrive (the platform frames it), but a short one is buffered as-is
    // and R2 stores what actually came.
    reader.releaseLock();
    return { body: head, head };
  }
  let counted = headBytes;
  let headSent = false;
  const countedStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!headSent) {
        headSent = true;
        controller.enqueue(head);
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        reader.releaseLock();
        controller.close();
        return;
      }
      counted += value.byteLength;
      if (counted > maxBytes) {
        try { await reader.cancel(); } catch { }
        reader.releaseLock();
        controller.error(new AssetBodyTooLargeError(maxBytes));
        return;
      }
      controller.enqueue(value);
    },
    async cancel() {
      try { await reader.cancel(); } catch { }
      reader.releaseLock();
    },
  });
  // R2 streamed puts need a known length; FixedLengthStream also errors
  // the write if the body does not match its declared length.
  const fixed = new FixedLengthStream(declared);
  const body = countedStream.pipeThrough(fixed);
  return { body, head };
}

/** Read a binary request body with a hard byte cap, streamed so an oversized
 *  body is rejected as it arrives rather than after being buffered whole. */
export async function readBinaryBody(request: Request, maxBytes: number): Promise<Uint8Array> {
  const body = request.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error("Request body is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
  return out;
}
