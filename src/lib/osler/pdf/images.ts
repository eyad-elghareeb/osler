/**
 * Image handling for the PDF engines.
 *
 * jsPDF embeds raster formats only. A pack's clinical figures are often
 * SVG (ECG traces, anatomy diagrams), so every asset is rasterized to PNG
 * before it reaches the page.
 *
 * Two routes, because the formats behave differently:
 *   - RASTER (png/jpeg/webp/gif) — `createImageBitmap` decodes it
 *     directly, then a canvas re-encodes it as PNG.
 *   - SVG — `createImageBitmap` does not decode SVG blobs reliably, so it
 *     goes through an `<img>` element, which rasterizes the vector at the
 *     SVG's own intrinsic size.
 *
 * The pixel dimensions travel with the data so the layout can size the
 * image without decoding it again — the height estimate and the draw have
 * to agree on the box, or the page overflows its footer.
 */

import type { PdfImage } from "./types";

/** Raster formats `createImageBitmap` handles. */
const RASTER_TYPES = /^image\/(png|jpe?g|webp|gif|bmp|avif)$/i;

/**
 * The largest edge a rasterized figure may have.
 *
 * A 3000-pixel ECG trace embeds as a megabyte of PNG and buys nothing on
 * an A4 page — the printed figure is a fraction of the column width. The
 * raster is capped so the document stays a reasonable size.
 */
const MAX_RASTER_EDGE = 1600;

/** Scale a raster down to the cap, keeping its aspect. */
function fitRaster(width: number, height: number): { w: number; h: number } {
  const longest = Math.max(width, height);
  if (longest <= MAX_RASTER_EDGE) return { w: width, h: height };
  const scale = MAX_RASTER_EDGE / longest;
  return { w: Math.round(width * scale), h: Math.round(height * scale) };
}

/**
 * Rasterize an image URL into a PNG data URL plus its pixel size.
 *
 * Returns null when the asset cannot be fetched or decoded — a missing
 * figure must never take the whole export down, so the caller draws the
 * question without it.
 */
export async function fetchPdfImage(url: string, alt?: string): Promise<PdfImage | null> {
  if (!url) return null;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    const type = blob.type || guessType(url);
    if (type === "image/svg+xml" || /\.svg(\?|$)/i.test(url)) {
      return await rasterizeSvg(blob, alt);
    }
    if (!RASTER_TYPES.test(type)) return null;
    return await rasterizeBitmap(blob, alt);
  } catch {
    return null;
  }
}

/** Decode a raster blob through createImageBitmap. */
async function rasterizeBitmap(blob: Blob, alt?: string): Promise<PdfImage | null> {
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(blob);
    if (!bitmap.width || !bitmap.height) return null;
    const size = fitRaster(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = size.w;
    canvas.height = size.h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, size.w, size.h);
    return { data: canvas.toDataURL("image/png"), width: size.w, height: size.h, alt };
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

/**
 * Decode an SVG blob through an `<img>` element.
 *
 * An SVG with no intrinsic width/height rasterizes to 0×0 in some
 * browsers; the natural size is read from the element's `width`/`height`
 * attributes and, failing that, the viewBox, with a sane fallback so the
 * figure is still printed.
 */
async function rasterizeSvg(blob: Blob, alt?: string): Promise<PdfImage | null> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    // Wait for the LOAD event, not `decode()`: an SVG blob can reject
    // `decode()` while still loading fine, and a rejected decode leaves
    // naturalWidth at 0 — the figure would silently disappear.
    await new Promise<void>((resolve) => {
      if (img.complete) {
        resolve();
        return;
      }
      img.addEventListener("load", () => resolve(), { once: true });
      img.addEventListener("error", () => resolve(), { once: true });
    });
    if (!img.naturalWidth && !img.width) return null;

    const width = img.naturalWidth || img.width || svgIntrinsicSize(await blob.text(), "width") || 600;
    const height = img.naturalHeight || img.height || svgIntrinsicSize(await blob.text(), "height") || 400;
    const size = fitRaster(width, height);

    const canvas = document.createElement("canvas");
    canvas.width = size.w;
    canvas.height = size.h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, size.w, size.h);
    return { data: canvas.toDataURL("image/png"), width: size.w, height: size.h, alt };
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Read a numeric `width`/`height` (or viewBox extent) out of the SVG text. */
function svgIntrinsicSize(text: string, axis: "width" | "height"): number | null {
  const attr = text.match(new RegExp(`\\b${axis}\\s*=\\s*["']?\\s*([\\d.]+)`, "i"));
  if (attr) return parseFloat(attr[1]);
  const viewBox = text.match(/viewBox\s*=\s*["']\s*[\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  if (viewBox) {
    const value = axis === "width" ? viewBox[1] : viewBox[2];
    const n = parseFloat(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

/** Guess a content type from the URL when the server sends none. */
function guessType(url: string): string {
  if (/\.svg(\?|$)/i.test(url)) return "image/svg+xml";
  if (/\.jpe?g(\?|$)/i.test(url)) return "image/jpeg";
  if (/\.webp(\?|$)/i.test(url)) return "image/webp";
  if (/\.gif(\?|$)/i.test(url)) return "image/gif";
  return "image/png";
}

/**
 * The box an image occupies on the page, in millimetres.
 *
 * The image is scaled to fit the column width and to stay within a share
 * of the page's height, and is never enlarged past its natural size — a
 * small icon blown up to column width prints as a blur.
 */
export function imageBox(
  image: { width: number; height: number },
  maxW: number,
  maxH: number,
): { w: number; h: number } {
  if (!image.width || !image.height) return { w: 0, h: 0 };
  const scale = Math.min(maxW / image.width, maxH / image.height, 1);
  return { w: image.width * scale, h: image.height * scale };
}
