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
 *  page that is about 13pt, which reads at the same size as the body text. */
export const TEXT_BOX_SIZE_FRACTION = 0.021;

/** The tightest a box may be dragged to the page's edges, in points. */
export const TEXT_BOX_MARGIN_PT = 6;

/** Which way a page reads. A box takes the page's direction rather than the
 *  student's: in an Arabic chapter the box grows leftwards from the tap and its
 *  lines start at the right edge, because that is where the page's own words
 *  start. */
export type TextDirection = "ltr" | "rtl";

/** Hebrew, Arabic, Syriac, Thaana, NKo and the Arabic presentation forms. */
const RTL_LETTER =
  /[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F\u0750-\u077F\u0780-\u07BF\u07C0-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const LTR_LETTER = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]/;

/** The direction a page reads in, from its own text. Digits, punctuation and
 *  whitespace say nothing either way, so a page of numbers stays left to right
 *  and a page whose letters are mostly Arabic reads right to left. A page with
 *  no letters at all is left to right, which is what a blank page looks like. */
export function pageDirection(text: string): TextDirection {
  let rtl = 0;
  let ltr = 0;
  for (const character of text) {
    if (RTL_LETTER.test(character)) rtl += 1;
    else if (LTR_LETTER.test(character)) ltr += 1;
  }
  return rtl > ltr ? "rtl" : "ltr";
}

export interface BoxAnchor {
  page: number;
  widthPt: number;
  heightPt: number;
  x: number;
  y: number;
  width: number;
  size: number;
  dir: TextDirection;
}

function clamp(value: number, low: number, high: number): number {
  if (high < low) return low;
  return Math.min(Math.max(value, low), high);
}

/** A new box, placed so the corner the page starts at is under the tap and its
 *  width stays on the page. On a left-to-right page that corner is the top-left
 *  and the box opens to the right of the finger; on a right-to-left page it is
 *  the top-right and the box opens to the left, so the first word typed lands
 *  where a reader looks for the start of a line. Either way a tap too near the
 *  edge the box would run off is opened the other way instead of hanging off
 *  the sheet, which is what a person expects and what a fixed width would not
 *  do. */
export function placeTextBox(
  point: { x: number; y: number },
  page: { widthPt: number; heightPt: number; page: number },
  dir: TextDirection = "ltr",
): BoxAnchor {
  const width = Math.max(24, page.widthPt * TEXT_BOX_WIDTH_FRACTION);
  const size = Math.max(6, page.widthPt * TEXT_BOX_SIZE_FRACTION);
  const margin = TEXT_BOX_MARGIN_PT;
  const left = dir === "rtl" ? point.x - width : point.x;
  const x = clamp(left, margin, Math.max(margin, page.widthPt - width - margin));
  const y = clamp(point.y, margin, Math.max(margin, page.heightPt - size - margin));
  return { page: page.page, widthPt: page.widthPt, heightPt: page.heightPt, x, y, width, size, dir };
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

/** The narrowest a box may be dragged, in multiples of its type size: about
 *  six characters, which is the point below which a box is a sliver rather
 *  than a column of text. */
export const TEXT_BOX_MIN_WIDTH_FACTOR = 6;

/** A box resized by a drag of its corner, in points of width.
 *
 *  The edge the page starts at stays put: on a left-to-right page the box
 *  grows to the right from its left edge, and on a right-to-left page it grows
 *  to the left from its right edge, which is the edge the words start at. The
 *  width is held between a readable minimum and the page's margin, and the
 *  height follows from the text, so a wider box is a shorter one.
 */
export function resizeTextBox(box: BoxAnchor, dw: number): BoxAnchor {
  const margin = TEXT_BOX_MARGIN_PT;
  const min = Math.max(24, box.size * TEXT_BOX_MIN_WIDTH_FACTOR);
  const right = box.x + box.width;
  const room = box.dir === "rtl" ? right - margin : box.widthPt - box.x - margin;
  const width = clamp(box.width + dw, min, Math.max(min, room));
  const x = box.dir === "rtl" ? right - width : box.x;
  return { ...box, x, width };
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
      dir: box.dir,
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
    x: number; y: number; width: number; size: number; dir: string; text: string;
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
      // A box written before the page's direction was recorded reads left to
      // right, which is how it was placed.
      dir: anchor.dir === "rtl" ? "rtl" : "ltr",
    },
    text: typeof anchor.text === "string" ? anchor.text : "",
    colour: typeof item.color === "string" && item.color ? item.color : "#000000",
  };
}
