/**
 * What a highlight actually covers, in words.
 *
 * A selection gives us boxes, not text: one box per line, and a selection that
 * runs over a page break gives boxes on both pages. Asking the selection for
 * its string therefore answers the wrong question twice: every mark on every
 * page would quote the whole selection, including the part on the other page,
 * and the words are what a note made from the mark will show later.
 *
 * So the quote comes from the text under the mark's own boxes: the text layer's
 * spans whose line the box covers, in reading order.
 */

/** A box on a page, normalised 0–1 across the page's own box. */
export interface NormalBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One span of the page's text layer, as a box and the words in it. */
export interface TextSpan {
  box: NormalBox;
  text: string;
}

/** The words a set of highlight boxes covers, joined in reading order.
 *
 *  A span counts when the highlight covers its line and overlaps it sideways:
 *  a highlight that starts halfway along a line still quotes the whole line,
 *  which is what a reader means by "this sentence is marked". */
export function textInRects(spans: TextSpan[], rects: number[]): string {
  const hits: TextSpan[] = [];
  for (let i = 0; i + 3 < rects.length; i += 4) {
    const x = rects[i];
    const y = rects[i + 1];
    const w = rects[i + 2];
    const h = rects[i + 3];
    const midY = y + h / 2;
    for (const span of spans) {
      if (!span.text.trim()) continue;
      const spanMid = span.box.y + span.box.h / 2;
      if (spanMid < y || spanMid > y + h) continue;
      const overlap = Math.min(x + w, span.box.x + span.box.w) - Math.max(x, span.box.x);
      if (overlap <= 0) continue;
      if (!hits.includes(span)) hits.push(span);
    }
    void midY;
  }
  // Reading order: top to bottom, then left to right. The text layer's own
  // order is close but not guaranteed once a page has several columns.
  hits.sort((a, b) => (Math.abs(a.box.y - b.box.y) < 0.004 ? a.box.x - b.box.x : a.box.y - b.box.y));
  return hits
    .map((span) => span.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
