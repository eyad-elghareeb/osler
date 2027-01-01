/**
 * My Content image intake. Every image — imported data URL or a file the
 * student picked — is sniffed by magic bytes, decoded, and re-encoded
 * through a canvas before storage. Re-encoding strips EXIF/metadata and
 * any payload appended to the file; SVG and remote URLs never get in.
 * Stored form is a Blob; base64 exists only at the JSON boundary and in
 * the player pool.
 */

import {
  CAPS, decodeDataUrl, imageTooLarge, sniffImageMime, type MyImageRef, type PendingImage,
} from "./model";
import { newId } from "./db";

const MAX_DIMENSION = 4096;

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

/** Decode + re-encode one image blob. Throws on anything undecodable. */
export async function reencodeImage(source: Blob): Promise<Blob> {
  const bitmap = await decodeToBitmap(source);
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
  if (!ctx) throw new Error("image could not be processed on this device");
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  if ("close" in bitmap) bitmap.close();
  const encode = (type: string, quality?: number) => new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, type, quality);
  });
  // WebP keeps diagrams small; JPEG is the universal fallback, PNG last.
  const blob = await encode("image/webp", 0.85) ?? await encode("image/jpeg", 0.88) ?? await encode("image/png");
  if (!blob) throw new Error("image could not be processed on this device");
  if (blob.size > CAPS.imageBytes) throw new Error("image is too large after processing");
  return blob;
}

/** Validate + re-encode a pending (data URL) image for storage. */
export async function storePendingImage(pending: PendingImage): Promise<StoredImage> {
  const decoded = decodeDataUrl(pending.dataUrl);
  if (!decoded || sniffImageMime(decoded.bytes) !== pending.mime) {
    throw new Error("image type does not match its bytes");
  }
  // Header dimensions before decode: a small file can declare a huge
  // canvas and the bitmap allocation happens inside createImageBitmap.
  if (imageTooLarge(decoded.bytes, pending.mime)) {
    throw new Error("image dimensions exceed the supported size");
  }
  const blob = await reencodeImage(new Blob([decoded.bytes as BlobPart], { type: pending.mime }));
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
  if (imageTooLarge(bytes, mime)) throw new Error("image dimensions exceed the supported size");
  const blob = await reencodeImage(new Blob([bytes as BlobPart], { type: mime }));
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
