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
  if (key.length > 1024) return "key too long";
  // Only the content keyspaces are writable, and keys must stay inside them —
  // reject traversal (`..`), backslash paths, and absolute paths so a bad or
  // malicious key can't create an object outside content-files/. Control
  // characters are rejected too: such a key is creatable yet never cleanly
  // servable, matching the read path's stance.
  const isContentKey = key.startsWith("content-files/") || key.startsWith("content-staging/") || key.startsWith("content-manifests/");
  const isSafePath = !key.includes("..") && !key.includes("\\") && !key.startsWith("/") && !/[\u0000-\u001f\u007f]/.test(key);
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
