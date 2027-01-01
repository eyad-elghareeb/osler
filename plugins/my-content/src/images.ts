/**
 * My Content image intake. Every image — imported data URL or a file the
 * student picked — is sniffed by magic bytes, decoded, and re-encoded
 * through a canvas before storage. Re-encoding strips EXIF/metadata and
 * any payload appended to the file; SVG and remote URLs never get in.
 * Stored form is a Blob; base64 exists only at the JSON boundary and in
 * the player pool.
 */

import { CAPS, decodeDataUrl, imageWithinPixelCap, sniffImageMime, type MyImageRef, type PendingImage } from "./model";
import { newId } from "./db";

const MAX_DIMENSION = 4096; // re-encode target; the decode cap is CAPS.imagePixels

export interface StoredImage {
  ref: MyImageRef;
  blob: Blob;
}

async function decodeToBitmap(blob: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === "function") {
    return createImageBitmap(blob);
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("image could not be decoded"));
      img.src = url;
    });
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Decode + re-encode one image. The header dimensions are checked
 *  against the pixel cap BEFORE decode, so a small file claiming
 *  gigapixels is refused without allocating its bitmap. Throws on
 *  anything undecodable or over the cap. */
export async function reencodeImage(bytes: Uint8Array, mime: string): Promise<Blob> {
  if (!imageWithinPixelCap(bytes, mime)) {
    throw new Error("image dimensions are not supported");
  }
  const bitmap = await decodeToBitmap(new Blob([bytes as BlobPart], { type: mime }));
  const width = "naturalWidth" in bitmap ? bitmap.naturalWidth : bitmap.width;
  const height = "naturalHeight" in bitmap ? bitmap.naturalHeight : bitmap.height;
  if (!width || !height || width > CAPS.imageDimension || height > CAPS.imageDimension
    || width * height > CAPS.imagePixels) {
    if ("close" in bitmap) bitmap.close();
    throw new Error("image dimensions are not supported");
  }
  const scale = Math.min(1, MAX_DIMENSION / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    if ("close" in bitmap) bitmap.close();
    throw new Error("image could not be processed on this device");
  }
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  if ("close" in bitmap) bitmap.close();
  const encode = (type: string, quality?: number) => new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, type, quality);
  });
  // WebP keeps diagrams small; JPEG is the universal fallback, PNG
  // last. A first encoding over the byte cap is not a refusal yet:
  // a noisy photo can exceed it as WebP/PNG and fit easily as JPEG,
  // so every candidate is tried and the first that fits wins.
  let oversized = false;
  for (const [type, quality] of [
    ["image/webp", 0.85], ["image/jpeg", 0.88], ["image/jpeg", 0.7], ["image/png", undefined],
  ] as Array<[string, number | undefined]>) {
    const blob = await encode(type, quality);
    if (!blob) continue;
    if (blob.size <= CAPS.imageBytes) return blob;
    oversized = true;
  }
  throw new Error(oversized
    ? "image is too large after processing"
    : "image could not be processed on this device");
}

/** Validate + re-encode a pending (data URL) image for storage. */
export async function storePendingImage(pending: PendingImage): Promise<StoredImage> {
  const decoded = decodeDataUrl(pending.dataUrl);
  if (!decoded || sniffImageMime(decoded.bytes) !== pending.mime) {
    throw new Error("image type does not match its bytes");
  }
  const blob = await reencodeImage(decoded.bytes, pending.mime);
  return {
    blob,
    ref: {
      id: newId("img"),
      alt: pending.alt,
      caption: pending.caption,
      mime: blob.type,
      bytes: blob.size,
    },
  };
}

/** Validate + re-encode a file the student picked in the manual form. */
export async function storePickedImage(file: File): Promise<StoredImage> {
  if (file.size > CAPS.imageBytes) throw new Error("image is too large");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const mime = sniffImageMime(bytes);
  if (!mime) throw new Error("only PNG, JPEG, WebP or GIF images are supported");
  const blob = await reencodeImage(bytes, mime);
  return { blob, ref: { id: newId("img"), mime: blob.type, bytes: blob.size } };
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
