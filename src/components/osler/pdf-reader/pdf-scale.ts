/**
 * PDF reader arithmetic — the part that can be wrong without looking wrong.
 *
 * The viewer itself is pdf.js; these are the numbers around it: how big a page
 * is drawn, what the zoom buttons do, and which page the reader is on. Each
 * one is pure so a test can pin it down, because every failure here shows up
 * as "the page is slightly too wide" or "the page number is one behind", which
 * nobody reports and everybody notices.
 */

export interface PageSize {
  /** PDF points, before any zoom. */
  width: number;
  height: number;
}

/** The zoom ladder the buttons step through. Not continuous: a reader that
 *  can stop at 137% feels broken, and a fit-width scale is inserted on top of
 *  this ladder when it is in use. */
export const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;

export const MIN_SCALE = 0.25;
export const MAX_SCALE = 6;

/** Space kept either side of the page when it is fitted to the viewport. */
export const FIT_PADDING = 32;

export function clampScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

/**
 * The scale that makes the page exactly as wide as the space it is drawn in,
 * less the padding. A page is never drawn wider than its container, because
 * horizontal scrolling inside a document is the single clearest "this is a web
 * page" signal a reader can give.
 */
export function fitScale(page: PageSize, viewportWidth: number, padding: number = FIT_PADDING): number {
  if (!(page.width > 0) || !(viewportWidth > 0)) return 1;
  const usable = Math.max(1, viewportWidth - padding);
  return clampScale(usable / page.width);
}

/** The next step up or down the ladder, from wherever the reader is now,
 *  including from a fit-width scale that is not on the ladder at all. */
export function stepZoom(scale: number, direction: 1 | -1): number {
  const current = clampScale(scale);
  const epsilon = 0.001;
  // The ends of the ladder are the ends of the buttons: a button that jumps
  // past the last rung to a scale nobody chose reads as a glitch.
  const top = ZOOM_STEPS[ZOOM_STEPS.length - 1];
  const bottom = ZOOM_STEPS[0];
  if (direction > 0) {
    const next = ZOOM_STEPS.find((step) => step > current + epsilon);
    return clampScale(next ?? top);
  }
  const lower = [...ZOOM_STEPS].reverse().find((step) => step < current - epsilon);
  return clampScale(lower ?? bottom);
}

/** How long the document must be still before the sharp re-raster starts. Long
 *  enough that a flick does not re-raster mid-motion, short enough that a
 *  reader who stops to read is not left with a soft page. */
export const SCROLL_SETTLE_MS = 160;
