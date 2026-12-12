/**
 * Where a typed box sits on a page, and how big it is.
 *
 * A text mark is a box in PDF points, not a run of characters placed by the
 * page's own text engine: the student taps a spot, types, and the box wraps at
 * a width that belongs to the page rather than to the screen. Everything here
 * is arithmetic on those points, so it can be tested without a browser and
 * without a font: the reader draws the box with the browser's own text layout
 * and asks this file only where the box is and whether a tap landed inside it.
 */

/** How wide a new box is, as a fraction of the page width. Wide enough for a
 *  sentence beside a diagram, narrow enough to leave the page readable. */
export const TEXT_BOX_WIDTH_FRACTION = 0.34;

/** The type size of a new box, as a fraction of the page width. On a 612pt
 *  page that is about 11pt, which reads at the same size as the body text. */
export const TEXT_BOX_SIZE_FRACTION = 0.019;

/** The tightest a box may be dragged to the page's edges, in points. */
export const TEXT_BOX_MARGIN_PT = 6;

export interface BoxAnchor {
  page: number;
  widthPt: number;
  heightPt: number;
  x: number;
  y: number;
  width: number;
  size: number;
}

function clamp(value: number, low: number, high: number): number {
  if (high < low) return low;
  return Math.min(Math.max(value, low), high);
}

/** A new box, placed so its top-left corner is at the tap and its width stays
 *  on the page. A tap near the right edge opens the box to the left of the
 *  finger instead of hanging it off the page, which is what a person expects
 *  and what a fixed width would not do. */
export function placeTextBox(
  point: { x: number; y: number },
  page: { widthPt: number; heightPt: number; page: number },
): BoxAnchor {
  const width = Math.max(24, page.widthPt * TEXT_BOX_WIDTH_FRACTION);
  const size = Math.max(6, page.widthPt * TEXT_BOX_SIZE_FRACTION);
  const margin = TEXT_BOX_MARGIN_PT;
  const x = clamp(point.x, margin, Math.max(margin, page.widthPt - width - margin));
  const y = clamp(point.y, margin, Math.max(margin, page.heightPt - size - margin));
  return { page: page.page, widthPt: page.widthPt, heightPt: page.heightPt, x, y, width, size };
}

/** How tall a box is for the text in it. One line is one size, and every line
 *  after the first is 1.35 of it, which is the line height the reader draws
 *  with; the reader measures the wrap itself, so this is the height used when
 *  there is no layout to ask, such as a mark list or a hit test. */
export function boxHeight(text: string, width: number, size: number): number {
  const lineHeight = size * 1.35;
  const perLine = Math.max(1, Math.floor(width / (size * 0.52)));
  let lines = 0;
  for (const paragraph of text.split("\n")) {
    lines += Math.max(1, Math.ceil(paragraph.length / perLine));
  }
  return Math.max(lineHeight, lines * lineHeight);
}

/** Whether a point in page points is inside the box, with a little slack so a
 *  box with one word in it is still easy to hit. */
export function pointInBox(box: BoxAnchor, text: string, point: { x: number; y: number }): boolean {
  const pad = Math.max(4, box.size * 0.5);
  const height = boxHeight(text, box.width, box.size);
  return (
    point.x >= box.x - pad &&
    point.x <= box.x + box.width + pad &&
    point.y >= box.y - pad &&
    point.y <= box.y + height + pad
  );
}

/** A box moved by a drag, kept on the page. */
export function moveTextBox(box: BoxAnchor, text: string, dx: number, dy: number): BoxAnchor {
  const margin = TEXT_BOX_MARGIN_PT;
  const height = boxHeight(text, box.width, box.size);
  const x = clamp(box.x + dx, margin, Math.max(margin, box.widthPt - box.width - margin));
  const y = clamp(box.y + dy, margin, Math.max(margin, box.heightPt - height - margin));
  return { ...box, x, y };
}

/** The box as a fraction of the page, for drawing over a rendered page at any
 *  zoom. The reader positions everything else this way, so a box lands in the
 *  same place as the ink around it. */
export function boxRect(box: BoxAnchor, text: string) {
  return {
    left: box.x / box.widthPt,
    top: box.y / box.heightPt,
    width: box.width / box.widthPt,
    height: boxHeight(text, box.width, box.size) / box.heightPt,
  };
}

/** A typed box as the record it is stored as, in the same shape the strokes and
 *  the highlights use: one annotation per box, so a box can be moved, edited
 *  and deleted on its own and two devices cannot overwrite each other's.
 *
 *  `id` is minted by the caller and carried in the record id, exactly as a
 *  stroke's is, so the same box keeps the same name across a reload. */
export function textAnnotation(input: {
  source: { type: "pdf"; path: string; title?: string };
  box: BoxAnchor;
  text: string;
  colour: string;
  id: string;
  now: number;
}) {
  const { source, box, text, colour, id, now } = input;
  return {
    id,
    kind: "text" as const,
    source,
    anchor: {
      kind: "textbox" as const,
      page: box.page,
      widthPt: box.widthPt,
      heightPt: box.heightPt,
      x: box.x,
      y: box.y,
      width: box.width,
      size: box.size,
      text,
    },
    color: colour,
    createdAt: now,
    updatedAt: now,
    schema: 1,
  };
}

/** A record read back into the box it draws, or null when the record is not a
 *  typed box or has no geometry. An empty one is a box the student opened and
 *  left; it is still returned, because the reader has to show it so it can be
 *  typed into or thrown away. */
export function readTextBox(item: {
  kind?: string;
  anchor?: unknown;
  color?: string;
}): { box: BoxAnchor; text: string; colour: string } | null {
  const anchor = item?.anchor as Partial<{
    kind: string; page: number; widthPt: number; heightPt: number;
    x: number; y: number; width: number; size: number; text: string;
  }> | null;
  if (item?.kind !== "text" || !anchor || anchor.kind !== "textbox") return null;
  if (
    typeof anchor.page !== "number" ||
    typeof anchor.widthPt !== "number" ||
    typeof anchor.heightPt !== "number" ||
    typeof anchor.x !== "number" ||
    typeof anchor.y !== "number" ||
    typeof anchor.width !== "number" ||
    typeof anchor.size !== "number"
  ) {
    return null;
  }
  return {
    box: {
      page: anchor.page,
      widthPt: anchor.widthPt,
      heightPt: anchor.heightPt,
      x: anchor.x,
      y: anchor.y,
      width: anchor.width,
      size: anchor.size,
    },
    text: typeof anchor.text === "string" ? anchor.text : "",
    colour: typeof item.color === "string" && item.color ? item.color : "#000000",
  };
}
