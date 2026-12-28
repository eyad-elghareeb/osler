/**
 * Where the PDF mark-up bar lives.
 *
 * The bar is adjustable, not fixed at the bottom: Eyad drags it (or its
 * minimised icon) and it snaps to the nearest of twelve anchors — the
 * middle and the two ends of each of the four edges, so "right side,
 * near the bottom" is a place it can be, not just "right". Docked on
 * the left or right it stands vertical; on the top or bottom it lies
 * horizontal, the way every dock a hand already knows behaves.
 *
 * The choice is a preference on the account, like the pens: it lives in
 * the settings store, which syncs, so the bar is where the student left
 * it on the next device too. Anchors are named, never pixels: a corner
 * on an iPad is the same corner on a phone, where the same pixel offset
 * would be off the page.
 */

export type ToolbarEdge = "top" | "bottom" | "left" | "right";
export type ToolbarAlign = "start" | "center" | "end";

export interface ToolbarDock {
  edge: ToolbarEdge;
  align: ToolbarAlign;
}

/** The settings record the dock is remembered in. A settings key, so it
 *  travels with the account's synced preferences. */
export const TOOLBAR_DOCK_KEY = "annotations:toolbar-dock:v1";

export const DEFAULT_TOOLBAR_DOCK: ToolbarDock = { edge: "bottom", align: "center" };

const EDGES: ToolbarEdge[] = ["top", "bottom", "left", "right"];
const ALIGNS: ToolbarAlign[] = ["start", "center", "end"];

/** Every anchor the bar can snap to. */
export const TOOLBAR_DOCKS: ToolbarDock[] = EDGES.flatMap((edge) =>
  ALIGNS.map((align) => ({ edge, align })),
);

export function isVerticalDock(dock: ToolbarDock): boolean {
  return dock.edge === "left" || dock.edge === "right";
}

/** Whatever was stored, made into a dock: a corrupt or older record
 *  falls back to the bottom-centre bar the reader has always had. */
export function readToolbarDock(raw: string | null | undefined): ToolbarDock {
  if (!raw) return { ...DEFAULT_TOOLBAR_DOCK };
  try {
    const parsed = JSON.parse(raw) as Partial<ToolbarDock>;
    if (
      parsed &&
      EDGES.includes(parsed.edge as ToolbarEdge) &&
      ALIGNS.includes(parsed.align as ToolbarAlign)
    ) {
      return { edge: parsed.edge as ToolbarEdge, align: parsed.align as ToolbarAlign };
    }
  } catch {
    // A hand-edited record is not a reason to lose the bar.
  }
  return { ...DEFAULT_TOOLBAR_DOCK };
}

export function serialiseToolbarDock(dock: ToolbarDock): string {
  return JSON.stringify(dock);
}

/**
 * The anchor a drag ends on: the nearest of the twelve to where the
 * hand let go, measured against the stage the bar floats over. The
 * point is the bar's centre as dropped, in stage fractions (0–1), so
 * the same gesture lands the same way at any size. Corners are real
 * anchors, so dragging to the bottom-right corner docks bottom-end —
 * or right-end, whichever the hand was nearer — never a compromise
 * floating in space.
 */
export function snapToolbarDock(point: { x: number; y: number }): ToolbarDock {
  const x = Math.min(1, Math.max(0, point.x));
  const y = Math.min(1, Math.max(0, point.y));
  // Anchor centres, inset a little from the very edge the way the bar
  // itself floats inset from it.
  const near = 0.06;
  const far = 1 - near;
  // Along-edge anchors sit in from the corners, so "right, near the
  // bottom" and "bottom, near the right" are different places a hand
  // can mean, not the same point with two names.
  const along = (align: ToolbarAlign) => (align === "start" ? 0.18 : align === "end" ? 0.82 : 0.5);
  let best: ToolbarDock = { ...DEFAULT_TOOLBAR_DOCK };
  let bestDistance = Infinity;
  for (const dock of TOOLBAR_DOCKS) {
    const anchor =
      dock.edge === "top"
        ? { x: along(dock.align), y: near }
        : dock.edge === "bottom"
          ? { x: along(dock.align), y: far }
          : dock.edge === "left"
            ? { x: near, y: along(dock.align) }
            : { x: far, y: along(dock.align) };
    const distance = Math.hypot(x - anchor.x, y - anchor.y);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = dock;
    }
  }
  return best;
}

/**
 * Where the bar itself sits, as CSS lengths. One home for these: the bar
 * places itself with them and the marks panel anchors clear of the bar
 * with them, so the two cannot drift apart — a panel anchored to where
 * the bar used to be is a panel the bar covers.
 */
export const BAR_EDGE_OFFSET = "0.625rem";
export const BAR_TOP_OFFSET = "calc(var(--osler-top-inset, 0px) + 3.75rem)";
export const BAR_BOTTOM_OFFSET =
  "calc(var(--osler-float-bottom, 0px) + max(0.625rem, env(safe-area-inset-bottom, 0px)))";

/**
 * Where the marks panel floats for a dock: toward the page from the bar,
 * never under it. The panel used to sit at the bottom inline-end corner
 * whatever the dock, so a right-docked bar stood over its text, colour
 * dots and remove buttons. The bar is 54px thick (a 44px target, 8px of
 * padding, 2px of border); the panel keeps a 10px gap beyond that.
 *
 * Edges are physical, matching the bar: a bar the hand put on the right
 * stays on the right in Arabic, and its panel opens to the left of it.
 * Along a horizontal bar the panel takes the inline end, so it follows
 * the reading direction the way the More button that opened it does.
 */
export function marksPanelStyle(dock: ToolbarDock): Record<string, string> {
  // Bar thickness (54px) plus the gap (10px), beyond the bar's own offset.
  const clear = "4rem";
  if (dock.edge === "bottom") {
    return { bottom: `calc(${BAR_BOTTOM_OFFSET} + ${clear})`, insetInlineEnd: "0.5rem" };
  }
  if (dock.edge === "top") {
    return { top: `calc(${BAR_TOP_OFFSET} + ${clear})`, insetInlineEnd: "0.5rem" };
  }
  const along: Record<string, string> =
    dock.align === "start"
      ? { top: BAR_TOP_OFFSET }
      : dock.align === "end"
        ? { bottom: BAR_BOTTOM_OFFSET }
        : { top: "50%", transform: "translateY(-50%)" };
  // Edge offset (10px) + bar thickness (54px) + gap (10px).
  const side = "4.625rem";
  return dock.edge === "left" ? { left: side, ...along } : { right: side, ...along };
}
