/**
 * Image dimension probe — header only, no decode.
 *
 * A 200 KB PNG can declare 100,000 × 100,000 pixels. Nothing in the worker
 * looked, so the file was stored and every reader's browser then tried to
 * allocate gigabytes decoding it. The dimensions sit in the header of every
 * format we accept, so the ceiling costs a few dozen bytes of parsing at
 * upload time instead of a dead tab later.
 *
 * Unrecognised formats return `null` and are allowed: the probe exists to
 * refuse the absurd, not to gatekeep formats.
 */

/** Per-side ceiling, in pixels. */
export const MAX_IMAGE_SIDE = 12_000;
/** Total-pixel ceiling. 40 MP is well past a 4K scan and short of a bomb. */
export const MAX_IMAGE_PIXELS = 40_000_000;

export interface ImageDimensions {
  format: string;
  width: number;
  height: number;
}

function be16(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}
function be32(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
function le16(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}
function le24(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
}

function pngSize(b: Uint8Array): ImageDimensions | null {
  // 89 50 4E 47 0D 0A 1A 0A, then an 8-byte chunk header for IHDR.
  if (b.length < 24) return null;
  if (b[12] !== 0x49 || b[13] !== 0x48 || b[14] !== 0x44 || b[15] !== 0x52) return null;
  return { format: "png", width: be32(b, 16), height: be32(b, 20) };
}

function gifSize(b: Uint8Array): ImageDimensions | null {
  if (b.length < 10) return null;
  return { format: "gif", width: le16(b, 6), height: le16(b, 8) };
}

function jpegSize(b: Uint8Array): ImageDimensions | null {
  // Walk the marker chain to the first start-of-frame; entropy-coded data never
  // appears before it, so the walk is short even for a large file.
  let o = 2;
  while (o + 9 < b.length) {
    if (b[o] !== 0xff) {
      o++;
      continue;
    }
    const marker = b[o + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      o += 2;
      continue;
    }
    const length = be16(b, o + 2);
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      return { format: "jpeg", width: be16(b, o + 7), height: be16(b, o + 5) };
    }
    if (length < 2) return null;
    o += 2 + length;
  }
  return null;
}

function webpSize(b: Uint8Array): ImageDimensions | null {
  if (b.length < 30) return null;
  const chunk = String.fromCharCode(b[12], b[13], b[14], b[15]);
  if (chunk === "VP8X") {
    return { format: "webp", width: le24(b, 24) + 1, height: le24(b, 27) + 1 };
  }
  if (chunk === "VP8 ") {
    return { format: "webp", width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff };
  }
  if (chunk === "VP8L") {
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
    return { format: "webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

/** Header-only dimension read. Returns null for a format it does not know. */
export function imageDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (!bytes || bytes.length < 12) return null;
  try {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return pngSize(bytes);
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return gifSize(bytes);
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegSize(bytes);
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return webpSize(bytes);
  } catch {
    return null;
  }
  return null;
}

/**
 * Refusal message for an image past the ceiling, or null when it is fine.
 * The numbers are in the sentence: the author has to know what to resize to.
 */
export function imageTooLargeMessage(dim: ImageDimensions | null): string | null {
  if (!dim) return null;
  const pixels = dim.width * dim.height;
  if (dim.width <= MAX_IMAGE_SIDE && dim.height <= MAX_IMAGE_SIDE && pixels <= MAX_IMAGE_PIXELS) return null;
  return (
    `Image is ${dim.width}×${dim.height} (${(pixels / 1e6).toFixed(1)} MP) — ` +
    `the limit is ${MAX_IMAGE_SIDE} px per side and ${MAX_IMAGE_PIXELS / 1e6} MP. Resize it and upload again.`
  );
}

/** A refusal the caller must answer as a client error, not a server fault.
 *  Every door that accepts bytes imports this, so the HTTP status is decided
 *  by the type rather than by matching words in a sentence. */
export class ImageTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageTooLargeError";
  }
}

/** Throw `ImageTooLargeError` when an image's header declares more pixels than
 *  any reader can decode. Header-only, format-blind, and a no-op for anything
 *  that is not a recognised image. */
export function assertImageCeiling(bytes: Uint8Array): void {
  const message = imageTooLargeMessage(imageDimensions(bytes));
  if (message) throw new ImageTooLargeError(message);
}

/** What a screen actually needs: a question figure is drawn at most one full
 *  column wide on a 2x display, which is ~2560 device pixels. Past that the
 *  extra pixels are downloaded and decoded for nothing. Advisory only — a
 *  radiology film may legitimately be opened at 100% — so nothing refuses on
 *  these numbers; they exist so a caller can say what it stored. */
export const DISPLAY_SANE_SIDE = 2560;
export const DISPLAY_SANE_PIXELS = 4_000_000;

/** A sentence for an image that is legal but far bigger than any display, or
 *  null when it is within a sane size (or is not a recognised image). */
export function imageDisplayAdvisory(dim: ImageDimensions | null): string | null {
  if (!dim) return null;
  const pixels = dim.width * dim.height;
  const longSide = Math.max(dim.width, dim.height);
  const overSide = longSide > DISPLAY_SANE_SIDE;
  const overPixels = pixels > DISPLAY_SANE_PIXELS;
  if (!overSide && !overPixels) return null;
  // Name the limit that was actually crossed, with both numbers, because the
  // caller has to know what to do next: "too large" tells an agent nothing.
  const crossed = [
    ...(overSide ? [`the long side is ${longSide} px against a ${DISPLAY_SANE_SIDE} px ceiling`] : []),
    ...(overPixels ? [`it is ${(pixels / 1e6).toFixed(1)} MP against a ${DISPLAY_SANE_PIXELS / 1e6} MP budget`] : []),
  ].join(" and ");
  return (
    `Stored as-is at ${dim.width}×${dim.height}: ${crossed}. ` +
    `A figure is drawn at most ${DISPLAY_SANE_SIDE} px wide on a 2x display, so every student downloads and decodes the extra pixels. ` +
    `Consider resizing to ${DISPLAY_SANE_SIDE} px on the long side before uploading — nothing here shrinks it.`
  );
}
