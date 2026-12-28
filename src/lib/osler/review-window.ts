/**
 * The review list's render window.
 *
 * With 1400+ questions the Review tab mounted every row at once — tens of
 * thousands of DOM nodes, a layout pass over the whole list on first paint,
 * and a full-list re-render on every j/k press. The list now renders in
 * chunks: one chunk on open, another each time the student scrolls near the
 * end of what is rendered (or asks for more), until the whole list is on
 * screen. Nothing is unmounted as they scroll back, so scroll position,
 * expanded explanations and find-in-page over what has rendered all behave
 * exactly as before; rows also carry `content-visibility: auto` in the
 * component, so the chunks already scrolled past cost no layout or paint.
 *
 * This module is the arithmetic only — pure, no DOM — so the invariants can
 * be pinned by `scripts/test-review-window.mjs`: the first chunk is bounded
 * however large the list is, growing never overshoots, the keyboard cursor
 * is always inside the rendered window (End included), a collapsed group
 * consumes no window and no flat indexes, and group slicing keeps flat
 * indexes contiguous so the cursor, the position readout and the row
 * numbers cannot drift apart.
 *
 * Why not true windowing (unmounting offscreen rows)? Rows are variable
 * height prose under sticky group headers; a spacer-based window would need
 * measured heights, would break find-in-page and screen-reader traversal of
 * rendered rows, and would fight the scroll anchoring the keyboard cursor
 * relies on. Chunked growth plus content-visibility gets the same first
 * paint and scroll cost without any of that.
 */

/** Rows rendered per chunk. Roughly four phone screens of review rows, so
 *  the sentinel fires well before the student reaches the end, and small
 *  enough that mounting a chunk is never a visible hitch. */
export const REVIEW_CHUNK = 60;

/** How many rows mount when the list opens. */
export function initialVisible(total: number): number {
  return Math.min(Math.max(total, 0), REVIEW_CHUNK);
}

/** Grow the window by one chunk, never past the end of the list. */
export function growVisible(current: number, total: number): number {
  return Math.min(total, current + REVIEW_CHUNK);
}

/**
 * The window that keeps `cursor` rendered. Stepping past the rendered end
 * grows by a chunk; jumping to End renders through the last row; moving
 * back up never shrinks a window the student already scrolled open.
 */
export function visibleForCursor(cursor: number, current: number, total: number): number {
  if (cursor < current) return Math.min(current, total);
  return Math.min(total, Math.max(current + REVIEW_CHUNK, cursor + 1));
}

export interface WindowedGroup<R> {
  key: string;
  /** Flat index of this group's first row among the uncollapsed rows. */
  start: number;
  /** The rows of this group inside the window (a head slice, in order). */
  rows: R[];
}

export interface ReviewWindow<R> {
  groups: WindowedGroup<R>[];
  /** Rows rendered across all groups. */
  shown: number;
  /** Uncollapsed rows not yet rendered. Collapsed rows are hidden by the
   *  student's choice, not unrendered, so they never count here. */
  remaining: number;
}

/**
 * Slice each group to the window. Groups past the window keep their slot
 * (the component still draws their header with the full count) but render
 * no rows; a collapsed group renders no rows and consumes neither window
 * nor flat indexes, matching the flat list the cursor walks.
 */
export function windowGroups<R>(
  groups: readonly { key: string; rows: readonly R[] }[],
  collapsed: ReadonlySet<string>,
  visible: number,
): ReviewWindow<R> {
  let start = 0;
  let shown = 0;
  let remaining = 0;
  const out = groups.map((group) => {
    if (collapsed.has(group.key)) return { key: group.key, start, rows: [] as R[] };
    const take = Math.max(0, Math.min(group.rows.length, visible - shown));
    const rows = group.rows.slice(0, take);
    const windowed = { key: group.key, start, rows };
    start += group.rows.length;
    shown += take;
    remaining += group.rows.length - take;
    return windowed;
  });
  return { groups: out, shown, remaining };
}
