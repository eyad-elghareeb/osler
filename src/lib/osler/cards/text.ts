import { CARD_FONT_STACK } from "./tokens";
import type { CardDirection, CardSpec } from "./types";

/**
 * The resolved poster typeface.
 *
 * next/font generates a hashed family name for Cairo and exposes it as the
 * `--font-cairo` variable, so we read that back instead of guessing the
 * name - the canvas then shapes Arabic with the same face the page uses.
 */
let cachedStack: string | null = null;

export function cardFontStack(): string {
  if (cachedStack) return cachedStack;
  if (typeof window === "undefined") return CARD_FONT_STACK;
  // next/font attaches cairo.variable to <body>, so the custom property
  // exists there — NOT on <html>. Custom properties inherit downward only;
  // reading documentElement here used to yield an empty string and silently
  // painted every Arabic card in the OS fallback face.
  const host = document.body ?? document.documentElement;
  const value = getComputedStyle(host).getPropertyValue("--font-cairo").trim();
  cachedStack = value ? `${value}, ${CARD_FONT_STACK}` : CARD_FONT_STACK;
  return cachedStack;
}

/**
 * Make sure the weights the card uses are loaded before the first paint -
 * otherwise the poster is laid out with a fallback face and only reflows
 * when the real one arrives.
 */
export async function ensureCardFonts(): Promise<void> {
  if (typeof document === "undefined" || !document.fonts) return;
  const family = cardFontStack();
  // document.fonts.load defaults its sample text to a single space, which
  // lives in the LATIN subset. Cairo ships per-unicode-range @font-face rules,
  // so the Arabic subset would stay unloaded and the first Arabic paint would
  // use the fallback face. Sample both scripts explicitly.
  const sample = "مرحبا بالعالم abc XYZ 0123";
  await Promise.all(
    [400, 600, 700, 800, 900].map((weight) =>
      document.fonts.load(`${weight} 100px ${family}`, sample).catch(() => undefined),
    ),
  );
  await document.fonts.ready.catch(() => undefined);
}

export interface TextStyle {
  weight: number;
  size: number;
  /** Multiplier of the font size. */
  lineHeight: number;
}

export interface FitOptions {
  maxWidth: number;
  maxLines: number;
  /** Largest size to try. */
  size: number;
  /** Smallest size to fall back to before the text overflows. */
  minSize: number;
  lineHeight: number;
  weight: number;
  /**
   * Try to keep the text on ONE line by shrinking it, before falling back to
   * the line budget. The hero line of a card reads best as a single band.
   */
  preferSingleLine?: boolean;
}

/**
 * Set the canvas font. The family is a quoted stack so the browser picks the
 * first family it actually has; Cairo is loaded by the app, so Arabic shapes
 * with the real face.
 */
export function setFont(ctx: CanvasRenderingContext2D, style: TextStyle, family = cardFontStack()) {
  ctx.font = `${style.weight} ${style.size}px ${family}`;
}

/**
 * Split a line of text into words that fit `maxWidth`.
 *
 * Word wrapping is the same for Arabic and Latin - both break on spaces - and
 * the canvas shapes each line when it is drawn, so the measured width of a
 * shaped Arabic run is what the browser will actually paint.
 */
export function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = words[0];
  for (let i = 1; i < words.length; i++) {
    const candidate = `${current} ${words[i]}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i];
    }
  }
  lines.push(current);
  return lines;
}

/**
 * Shrink the type until the copy fits the box.
 *
 * The card is a fixed composition, so an over-long headline has to give way -
 * there is no scroll. We step the size down until the text fits the line
 * budget, and report the overflow so the studio can warn the admin instead
 * of silently shipping a clipped card.
 */
export function fitText(ctx: CanvasRenderingContext2D, text: string, options: FitOptions) {
  const set = (size: number) =>
    setFont(ctx, { weight: options.weight, size, lineHeight: options.lineHeight });

  if (options.preferSingleLine) {
    // Shrink until the whole string fits on one line, down to the floor.
    let size = options.size;
    set(size);
    while (size > options.minSize && ctx.measureText(text).width > options.maxWidth) {
      size -= Math.max(1, Math.round(size * 0.04));
      set(size);
    }
    if (ctx.measureText(text).width <= options.maxWidth) {
      return { lines: [text], size, overflow: false };
    }
  }

  let size = options.size;
  let lines = [text];
  while (size > options.minSize) {
    set(size);
    lines = wrapText(ctx, text, options.maxWidth);
    if (lines.length <= options.maxLines) break;
    size -= Math.max(1, Math.round(size * 0.04));
  }
  set(size);
  lines = wrapText(ctx, text, options.maxWidth);
  return { lines, size, overflow: lines.length > options.maxLines };
}

export interface DrawLinesOptions {
  /** Left edge (LTR) / right edge (RTL) / centre, depending on `align`. */
  x: number;
  /** Top of the first line. */
  y: number;
  align: "start" | "center" | "end";
  direction: CardDirection;
  size: number;
  lineHeight: number;
  weight: number;
  color: string;
  family?: string;
  /** Paint with a gradient instead of a flat colour. */
  gradient?: CanvasGradient;
}

/**
 * Draw a block of already-wrapped lines.
 *
 * `align: "start"` means the inline start of the text direction, so an RTL
 * card's headline hugs its right edge without the caller knowing the
 * direction.
 */
export function drawLines(ctx: CanvasRenderingContext2D, lines: string[], options: DrawLinesOptions) {
  if (lines.length === 0) return 0;
  const { direction } = options;
  ctx.save();
  setFont(ctx, { weight: options.weight, size: options.size, lineHeight: options.lineHeight }, options.family);
  ctx.direction = direction;
  ctx.textBaseline = "top";
  ctx.textAlign = options.align === "center" ? "center" : options.align === "start" ? (direction === "rtl" ? "right" : "left") : direction === "rtl" ? "left" : "right";
  ctx.fillStyle = options.gradient ?? options.color;
  const step = options.size * options.lineHeight;
  lines.forEach((line, i) => ctx.fillText(line, options.x, options.y + i * step));
  ctx.restore();
  return lines.length * step;
}

/** Width of a single line at the given style. */
export function measureWidth(ctx: CanvasRenderingContext2D, text: string, style: TextStyle, family = cardFontStack()) {
  setFont(ctx, style, family);
  return ctx.measureText(text).width;
}

/**
 * Does this string read as Arabic? Used to auto-detect the card's direction
 * from the copy the admin typed.
 */
export function looksArabic(text: string) {
  return /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text);
}

/**
 * The direction a card is actually laid out in.
 *
 * "auto" reads the copy: an Arabic headline lays the card out right-to-left,
 * a Latin one left-to-right, and the device cluster mirrors with it.
 */
export function effectiveDirection(spec: CardSpec): CardDirection {
  if (spec.directionMode === "rtl" || spec.directionMode === "ltr") return spec.directionMode;
  const copy = `${spec.headline.title} ${spec.headline.accent} ${spec.headline.support ?? ""}`;
  return looksArabic(copy) ? "rtl" : "ltr";
}
