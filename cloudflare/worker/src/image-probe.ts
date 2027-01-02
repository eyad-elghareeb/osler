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
 * refuse the absurd, not to gatekeep formats. A RECOGNISED image whose
 * dimensions the available bytes cannot prove is a different answer —
 * `imageCeilingRefusal` refuses it. Several doors probe only a head slice
 * (the raw asset PUT, backfill adoption, multipart part 1), and a JPEG or
 * AVIF can push its dimension header past any head with metadata padding:
 * reading that as "unknown format" let a gigapixel header sail through
 * every head-only door while the whole-file doors refused the same bytes.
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
  // appears before it, so the walk is short even for a large file. The walk
  // stops at SOS/EOI: a frame header after the scan data is not this image's
  // dimensions, and scanning entropy bytes for a coincidental SOF marker
  // would invent a verdict. No SOF in the bytes held means unverifiable
  // (truncated, or padded past the head a door buffered), never "fine".
  let o = 2;
  while (o + 1 < b.length) {
    if (b[o] !== 0xff) return null; // markers are contiguous before SOS
    let marker = b[o + 1];
    while (marker === 0xff && o + 2 < b.length) { o++; marker = b[o + 1]; } // fill bytes
    if (marker === 0x00 || marker === 0xd9 || marker === 0xda) return null; // stuffed byte / EOI / SOS
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      o += 2;
      continue;
    }
    if (o + 3 >= b.length) return null;
    const length = be16(b, o + 2);
    if (length < 2) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (o + 8 >= b.length) return null;
      return { format: "jpeg", width: be16(b, o + 7), height: be16(b, o + 5) };
    }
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

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * The image format these bytes provably are, or null. Signatures are exact
 * enough that a non-image is never claimed: RIFF alone is a container (a
 * WAV passes), "BM"/"GIF" as prose is not a bitmap/GIF (reserved fields and
 * the version stamp must agree), and an AVIF claim needs an AVIF-family
 * brand, not any ISO-BMFF box.
 */
export function recognisedImageFormat(bytes: Uint8Array): string | null {
  if (!bytes || bytes.length < 6) return null;
  if (PNG_SIGNATURE.every((byte, i) => bytes[i] === byte)) return "png";
  const head6 = ascii(bytes, 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") return "gif";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "webp";
  if (
    bytes[0] === 0x42 && bytes[1] === 0x4d && bytes.length >= 18 &&
    bytes[6] === 0 && bytes[7] === 0 && bytes[8] === 0 && bytes[9] === 0 &&
    [12, 40, 52, 56, 108, 124].includes(le32(bytes, 14))
  ) return "bmp";
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === "ftyp") {
    const ftypSize = be32(bytes, 0);
    if (ftypSize >= 16) {
      // Brands already in hand count even when the head slice ends inside
      // the ftyp box — the claim is proven, the dimensions are not.
      for (let o = 8; o + 4 <= Math.min(ftypSize, bytes.length); o += 4) {
        if (o === 12) continue; // minor version
        const brand = ascii(bytes, o, 4);
        if (brand === "avif" || brand === "avis" || brand === "mif1" || brand === "mif2") return "avif";
      }
    }
  }
  return null;
}

/** Header-only dimension read. Returns null for a format it does not know,
 *  and for a recognised image whose header the bytes held cannot prove. */
export function imageDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (!bytes || bytes.length < 12) return null;
  try {
    switch (recognisedImageFormat(bytes)) {
      case "png": return pngSize(bytes);
      case "gif": return gifSize(bytes);
      case "jpeg": return jpegSize(bytes);
      case "webp": return webpSize(bytes);
      case "bmp": return bmpSize(bytes);
      case "avif": return avifSize(bytes);
      default: return null;
    }
  } catch {
    return null;
  }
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

/**
 * The one refusal every upload door asks for: too many pixels, or a
 * recognised image whose dimensions these bytes cannot prove.
 *
 * The second half is the fail-closed leg. Doors that hold the whole file
 * meet it only on a truncated/corrupt image; doors that hold a head slice
 * (raw asset PUT, backfill adoption, multipart part 1) meet it whenever
 * metadata padding pushes the dimension header past the slice — exactly
 * the shape that used to read as "unknown format" and pass a gigapixel
 * header the whole-file doors refused. The author re-exports (which drops
 * the padding) and uploads again; nothing legitimate is resized or
 * re-encoded here. A non-image still passes untouched.
 */
export function imageCeilingRefusal(bytes: Uint8Array): string | null {
  const dim = imageDimensions(bytes);
  if (dim && dim.width > 0 && dim.height > 0) return imageTooLargeMessage(dim);
  if (!recognisedImageFormat(bytes)) return null;
  return (
    `Image dimensions could not be verified from its header — the file may be truncated ` +
    `or carry an oversized metadata header. Re-export it and upload again. ` +
    `(The limit is ${MAX_IMAGE_SIDE} px per side and ${MAX_IMAGE_PIXELS / 1e6} MP.)`
  );
}

/** Throw `ImageTooLargeError` when an image's header declares more pixels than
 *  any reader can decode, or when a recognised image's dimensions cannot be
 *  verified from the bytes held. Header-only, and a no-op for anything that
 *  is not a recognised image. */
export function assertImageCeiling(bytes: Uint8Array): void {
  const message = imageCeilingRefusal(bytes);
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
