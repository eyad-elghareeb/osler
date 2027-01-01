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
function le32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
function ascii(b: Uint8Array, o: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += String.fromCharCode(b[o + i]);
  return out;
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

function bmpSize(b: Uint8Array): ImageDimensions | null {
  // "BM", then the DIB header size at 14 decides where the dimensions sit:
  // BITMAPCOREHEADER (12) stores u16s, every later header stores i32s and a
  // negative height is a top-down bitmap, not a negative size.
  if (b.length < 26) return null;
  const dibSize = le32(b, 14);
  if (dibSize === 12) {
    return { format: "bmp", width: le16(b, 18), height: le16(b, 20) };
  }
  if (dibSize < 40) return null;
  const width = le32(b, 18) | 0;
  const height = le32(b, 22) | 0;
  if (width <= 0 || height === 0) return null;
  return { format: "bmp", width, height: Math.abs(height) };
}

/** Walk ISO-BMFF boxes in [start, end) looking for the first `ispe`
 *  (image spatial extents: version/flags, then u32 width/height), descending
 *  only the container boxes an AVIF still image nests it under
 *  (meta > iprp > ipco). Bounded in boxes visited and depth: the header is
 *  attacker-chosen, and a probe that walks a crafted box tree forever is a
 *  worse hole than the one it closes. Box sizes are honoured, never scanned
 *  past — a coincidental "ispe" inside mdat is pixel data, not a header. */
function ispeSize(b: Uint8Array, start: number, end: number, depth: number, budget: { boxes: number }): ImageDimensions | null {
  let o = start;
  while (o + 8 <= end && budget.boxes > 0) {
    budget.boxes -= 1;
    let size = be32(b, o);
    const type = ascii(b, o + 4, 4);
    let header = 8;
    if (size === 1) {
      // 64-bit largesize; anything past the buffer is not a header we hold.
      if (o + 16 > end) return null;
      const hi = be32(b, o + 8);
      const lo = be32(b, o + 12);
      if (hi !== 0) return null;
      size = lo;
      header = 16;
    } else if (size === 0) {
      size = end - o; // box runs to the end of its container
    }
    if (size < header || o + size > end) return null;
    if (type === "ispe") {
      if (size < header + 12) return null;
      return { format: "avif", width: be32(b, o + header + 4), height: be32(b, o + header + 8) };
    }
    if (depth < 4 && (type === "meta" || type === "iprp" || type === "ipco")) {
      // meta is a full box: 4 bytes of version/flags precede its children.
      const childStart = o + header + (type === "meta" ? 4 : 0);
      const found = ispeSize(b, childStart, o + size, depth + 1, budget);
      if (found) return found;
    }
    o += size;
  }
  return null;
}

function avifSize(b: Uint8Array): ImageDimensions | null {
  // ftyp first: major brand, then compatible brands. Only an AVIF-family
  // brand is probed — an MP4 carries ispe-shaped boxes too and is not an
  // image a reader decodes into pixels.
  if (b.length < 16 || ascii(b, 4, 4) !== "ftyp") return null;
  const ftypSize = be32(b, 0);
  if (ftypSize < 16 || ftypSize > b.length) return null;
  const brands = new Set<string>();
  for (let o = 8; o + 4 <= ftypSize; o += 4) {
    if (o !== 12) brands.add(ascii(b, o, 4)); // 12 is the minor version
  }
  if (!brands.has("avif") && !brands.has("avis") && !brands.has("mif1") && !brands.has("mif2")) return null;
  return ispeSize(b, ftypSize, b.length, 0, { boxes: 256 });
}

/** Header-only dimension read. Returns null for a format it does not know. */
export function imageDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (!bytes || bytes.length < 12) return null;
  try {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return pngSize(bytes);
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return gifSize(bytes);
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegSize(bytes);
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return webpSize(bytes);
    if (bytes[0] === 0x42 && bytes[1] === 0x4d) return bmpSize(bytes);
    if (bytes.length >= 12 && ascii(bytes, 4, 4) === "ftyp") return avifSize(bytes);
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
