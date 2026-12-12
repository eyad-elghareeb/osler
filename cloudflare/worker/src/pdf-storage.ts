import { guessImageContentType, r2KeyTooLong } from "./r2-keys";

export function pdfDocumentMetaKey(key: string): string | null {
  return (/^(?:content-files|content-staging)\/pdf\//.test(key) && /\.pdf$/i.test(key))
    ? key.slice(0, -4) + ".meta.json"
    : null;
}

/** A PDF and its title metadata move together. Never replace an existing
 * object, even if it appears after the initial destination check. Only delete
 * source keys once every destination copy is in place. */
export async function movePdfDocument(
  bucket: R2Bucket, from: string, to: string,
): Promise<"moved" | "missing" | "conflict" | "invalid"> {
  const fromMeta = pdfDocumentMetaKey(from);
  const toMeta = pdfDocumentMetaKey(to);
  if (!fromMeta || !toMeta || r2KeyTooLong(toMeta)) return "invalid";
  const source = await bucket.get(from);
  if (!source) return "missing";
  if (from === to) return "moved";
  const meta = await bucket.get(fromMeta);
  // Reserve the sidecar name too, even if nothing needs copying there. An
  // orphaned target sidecar would otherwise silently give the PDF a wrong title.
  if (await bucket.head(toMeta)) return "conflict";
  const noReplace = new Headers({ "If-None-Match": "*" });
  const pdfCopy = await bucket.put(to, source.body, {
    onlyIf: noReplace,
    httpMetadata: { ...source.httpMetadata, contentType: "application/pdf" },
    customMetadata: source.customMetadata,
  });
  if (!pdfCopy) return "conflict";
  if (meta) {
    let metaCopy: R2Object | null;
    try {
      metaCopy = await bucket.put(toMeta, meta.body, {
        onlyIf: noReplace,
        httpMetadata: { ...meta.httpMetadata, contentType: guessImageContentType(toMeta) },
        customMetadata: meta.customMetadata,
      });
    } catch (error) {
      await bucket.delete(to);
      throw error;
    }
    if (!metaCopy) {
      await bucket.delete(to);
      return "conflict";
    }
  }
  await bucket.delete(meta ? [from, fromMeta] : from);
  return "moved";
}

/** Remove the companion metadata only if this PDF exists. A stale delete
 * must not erase a future upload's metadata or another standalone object. */
export async function deletePdfDocumentOrKey(bucket: R2Bucket, key: string): Promise<void> {
  const meta = pdfDocumentMetaKey(key);
  await bucket.delete(meta && await bucket.head(key) ? [key, meta] : key);
}
