/**
 * Markdown drawing for the PDF engine.
 *
 * `markdownBox` in doc.ts owns the callout surface (tint, label, accent rail);
 * this module owns what goes inside it. It turns the block list from
 * `markdown.ts` into wrapped lines of styled runs and draws them with the same
 * fonts, leading and tokens the rest of the engine uses, right-aligned when the
 * content is Arabic.
 *
 * Measure and draw are the same traversal over the same wrapped lines, because
 * the engine reserves height before it draws: if the two disagree by a line,
 * the box overruns the footer (the bug class the image box comment in doc.ts
 * warns about).
 */
import { bidiReorder, hasArabic, shapeArabicLetters } from "@/lib/osler/arabic";
import type { PdfDoc } from "./doc";
import { parseMarkdownBlocks, type MdBlock, type MdInline } from "./markdown";
import { F } from "./fonts";
import { lh, sp } from "./layout";
import { C, R, edge, type RGB } from "./tokens";
import { normalizeText } from "./text";

type Style = { bold: boolean; italic: boolean; code: boolean; strike: boolean };

type Run = { text: string; style: Style; /** drawn verbatim (a bullet glyph) */ marker?: boolean };

type Line = { runs: Run[]; width: number; /** list gutter reserved before the text */ gutter?: number };

/** How one block's text is styled at this size. */
type BlockStyle = {
  size: number;
  color: RGB;
  /** Left edge of the text, in mm from the box's text origin. */
  indent: number;
  lineFactor: number;
  /** Vertical air above the block, in mm. */
  gap: number;
};

const EMPTY_STYLE: Style = { bold: false, italic: false, code: false, strike: false };

/**
 * Width of text as it will actually be drawn.
 *
 * The engine's `doc.text` shapes and bidi-reorders every Arabic string before
 * jsPDF sees it, and presentation-form glyphs are not the same width as the
 * logical ones. Measuring the logical string left each Arabic segment short and
 * the next one drew over it, so the measurement runs the same pipeline.
 */
const drawnWidth = (pdf: PdfDoc, text: string): number => {
  const visual = hasArabic(text) ? bidiReorder(shapeArabicLetters(text)) : text;
  return pdf.doc.getTextWidth(visual);
};

/**
 * Width of a space, in the font currently set on the document.
 *
 * `getTextWidth(" ")` returns 0 (jsPDF measures a lone space as nothing), and
 * that zero is what printed "**Raised CRP and WBC**" as "RaisedCRPandWBC": run
 * boundaries are exactly where the pen advances by measurement instead of by
 * the drawn string. The difference between "| |" and "||" is the real advance.
 */
const spaceWidth = (pdf: PdfDoc): number =>
  pdf.doc.getTextWidth("| |") - pdf.doc.getTextWidth("||");

/**
 * Width of a whole string, spaces included.
 *
 * jsPDF's own `getTextWidth` under-reports the space advance in the embedded
 * webfonts (it returns 0 for a lone space), so a string measured as one call
 * came out short: right-aligned Arabic lines overran their edge and cells
 * carrying a space pushed past their padding. Each space-free chunk is measured
 * with the font's own metrics and every gap between them with `spaceWidth`.
 */
const measure = (pdf: PdfDoc, text: string): number => {
  const chunks = text.split(" ");
  let w = 0;
  chunks.forEach((chunk, index) => {
    if (index > 0) w += spaceWidth(pdf);
    if (chunk) w += drawnWidth(pdf, chunk);
  });
  return w;
};

const runStyle = (run: MdInline): Style => ({
  bold: Boolean(run.bold),
  italic: Boolean(run.italic),
  code: Boolean(run.code),
  strike: Boolean(run.strike),
});

/** Font and jsPDF style for a run: Arabic has one weight, Latin has the pair. */
export function fontFor(run: Run, arabic: boolean): { font: string; style: string } {
  if (run.style.code) return { font: "courier", style: run.style.bold ? "bold" : "normal" };
  if (arabic) return { font: F.Ar, style: run.style.bold ? "bold" : "normal" };
  // The emphasis face is registered as a named weight ("Poppins-Medium"), and a
  // named weight family is only ever registered in the "normal" style. Asking it
  // for "bold" made jsPDF log "Unable to look up font label" on every bold run
  // and fall back to whatever face was already selected, so emphasis printed in
  // the body font on some lines and in Poppins on others.
  const single = F.Bb.includes("-") ? "normal" : null;
  if (run.style.bold && run.style.italic) return { font: F.Bb, style: single ?? "bolditalic" };
  if (run.style.bold) return { font: F.Bb, style: single ?? "bold" };
  if (run.style.italic) return { font: F.Bi, style: "italic" };
  return { font: F.B, style: "normal" };
}

/**
 * Wrap styled runs to a width, word by word.
 *
 * Per-run wrapping (jsPDF's own `splitTextToSize`) cannot carry the style of
 * the run across the wrap, so the words are measured here with the run's own
 * font and size and assembled into lines of runs.
 */
export function wrapRuns(pdf: PdfDoc, runs: Run[], maxW: number, size: number): Line[] {
  const d = pdf.doc;
  const lines: Line[] = [];
  let current: Run[] = [];
  let width = 0;

  const pushLine = () => {
    // A line never ends on the space that pushed it over: in an Arabic line
    // that space turns into a leading gap in visual order and pulls the text
    // off its right edge.
    while (current.length > 0 && current[current.length - 1].text.trim() === "") {
      current.pop();
      width -= spaceWidth(pdf);
    }
    lines.push({ runs: current, width });
    current = [];
    width = 0;
  };

  for (const run of runs) {
    const arabic = hasArabic(run.text);
    const { font, style } = fontFor(run, arabic);
    d.setFont(font, style);
    d.setFontSize(size);
    // Split on spaces but keep them: a line break drops the leading space.
    const words = run.text.split(/(\s+)/);
    for (const word of words) {
      if (!word) continue;
      if (/^\s+$/.test(word)) {
        // A space is kept as its own run so the line keeps its measured width;
        // the draw pass advances the cursor for it instead of asking jsPDF to
        // render whitespace, which it drops.
        if (current.length > 0) {
          current.push({ text: " ", style: run.style });
          width += spaceWidth(pdf);
        }
        continue;
      }
      const text = word;
      const w = drawnWidth(pdf, normalizeText(text));
      if (width + w > maxW && current.length > 0) {
        pushLine();
      }
      // The marker flag has to survive wrapping: the draw pass places a bullet
      // on the reading-start edge instead of letting it flow with the words.
      current.push({ text, style: run.style, ...(run.marker ? { marker: true } : {}) });
      width += w;
    }
  }
  if (current.length) pushLine();
  return lines.length ? lines : [{ runs: [], width: 0 }];
}

const inlineToRuns = (inline: MdInline[]): Run[] =>
  inline.map((part) => ({ text: part.text, style: runStyle(part) }));

/** The text origin of a box body: left in Latin, right in Arabic. */
/**
 * Merge adjacent runs that share a style into one draw call.
 *
 * The wrapper splits text into word and space runs to wrap it, but drawing each
 * word separately loses the font's own word spacing in Arabic (the shaped width
 * of a word and the advance jsPDF applies are not identical). One draw per
 * style segment restores it and matches how the rest of the engine draws text.
 */
function coalesce(runs: Run[]): Run[] {
  const out: Run[] = [];
  for (const run of runs) {
    const last = out[out.length - 1];
    const sameStyle =
      last &&
      !last.marker &&
      !run.marker &&
      last.style.bold === run.style.bold &&
      last.style.italic === run.style.italic &&
      last.style.code === run.style.code &&
      last.style.strike === run.style.strike;
    if (sameStyle) {
      last.text += run.text;
      continue;
    }
    out.push({ ...run });
  }
  return out;
}

/**
 * The text of an Arabic line, with a space where an Arabic run meets a Latin
 * one and the author wrote none.
 *
 * `**CRP** و**WBC**` joins to "CRP وWBC". In a right-to-left line the waw then
 * sits flush against the Latin acronym and reads as part of it, which is how a
 * printed "CRP وWBC" came back described as "WBCg CRP": the conjunction looked
 * like a stray Latin letter. Arabic typography separates the two, and a line
 * drawn as one string cannot rely on a run boundary to do it.
 */
export function joinArabicLine(runs: { text: string }[]): string {
  return runs
    .map((run, index) => {
      const prev = index > 0 ? runs[index - 1].text : "";
      const needsSpace =
        index > 0 &&
        !/\s$/.test(prev) &&
        !/^\s/.test(run.text) &&
        hasArabic(prev) !== hasArabic(run.text) &&
        (hasArabic(prev) || hasArabic(run.text));
      return (needsSpace ? " " : "") + run.text;
    })
    .join("");
}

const alignOf = (arabic: boolean): "left" | "right" => (arabic ? "right" : "left");

/** Style for each block kind, derived from the body size and the type scale. */
function styleFor(block: MdBlock, body: number, density: number): BlockStyle {
  const gap = (mm: number) => sp(mm, density);
  switch (block.kind) {
    case "heading":
      return {
        size: body * (block.level === 1 ? 1.34 : block.level === 2 ? 1.2 : 1.1),
        color: C.INK,
        indent: 0,
        lineFactor: 1.3,
        gap: gap(block.level === 1 ? 2.6 : 2.1),
      };
    case "list":
      return { size: body, color: C.SLATE, indent: 3.6, lineFactor: 1.45, gap: gap(1.4) };
    case "code":
      return { size: body * 0.94, color: C.INK, indent: 0, lineFactor: 1.35, gap: gap(1.6) };
    case "table":
      return { size: body * 0.94, color: C.SLATE, indent: 0, lineFactor: 1.3, gap: gap(1.8) };
    case "hr":
      return { size: body, color: C.SLATE, indent: 0, lineFactor: 1, gap: gap(1.8) };
    default:
      return { size: body, color: C.SLATE, indent: 0, lineFactor: 1.45, gap: gap(1.2) };
  }
}

/** The wrapped lines of a block, at the width the box body actually has. */
function blockLines(pdf: PdfDoc, block: MdBlock, maxW: number, style: BlockStyle): Line[] {
  const width = maxW - style.indent;
  switch (block.kind) {
    case "heading":
    case "paragraph":
      return wrapRuns(pdf, inlineToRuns(block.inline), width, style.size);
    case "list": {
      // A right-aligned Arabic line overshoots its anchor by roughly a tenth of
      // its own width (getTextWidth under-measures shaped Arabic), so the Arabic
      // gutter has to clear the marker even on the widest item. Latin lines are
      // placed by measurement and need only the marker's own width.
      const markerW = block.items.some((item) => item.some((part) => hasArabic(part.text))) ? 7 : 5;
      const lines: Line[] = [];
      block.items.forEach((item, index) => {
        const marker = block.ordered ? `${index + 1}.` : "\u2022";
        const itemLines = wrapRuns(pdf, inlineToRuns(item), width - markerW, style.size);
        itemLines.forEach((line, lineIndex) => {
          // The marker lives in a fixed gutter that is reserved, never measured:
          // a marker placed by measurement drifted into the first word.
          const runs: Run[] =
            lineIndex === 0
              ? [{ text: marker, style: { ...EMPTY_STYLE }, marker: true }, ...line.runs]
              : line.runs;
          lines.push({ runs, width: line.width + markerW, gutter: markerW });
        });
      });
      return lines.length ? lines : [{ runs: [], width: 0 }];
    }
    case "code":
      return block.lines.map((codeLine) => {
        const runs: Run[] = [{ text: codeLine || " ", style: { ...EMPTY_STYLE, code: true } }];
        return { runs, width: width };
      });
    case "table":
      return tableLines(pdf, block, maxW, style);
    default:
      return [];
  }
}

/** Cell insets in mm: horizontal inside a column, vertical inside a row. */
const CELL_PAD = 1.8;
const ROW_PAD = 1.1;
/** Extra air under the tinted header band, so its rows are not flush with it. */
const HEADER_EXTRA = 0.4;

// This is the markdown-callout table: the written model answer inside a box.
// The article and notes PDF has a second, unrelated table drawer in
// generators/article.ts with equal-width columns (fw / colCount, so 50/50 for
// two columns). Nothing here changes it, and nothing there changes this.

type TableBlock = Extract<MdBlock, { kind: "table" }>;
type TableGeom = { columns: number; widths: number[]; headerRows: number; rowLines: number[] };

/** Narrowest a column may be drawn: an empty column still needs a hairline. */
const MIN_COL = 6;

/**
 * The x of every internal column divider, in mm.
 *
 * A divider is the left edge of the column to its right, in whichever direction
 * the table reads: an Arabic table puts its first authored column at the right
 * edge, so its line is measured from the right. Drawing them all from the left
 * put an Arabic table's only divider in the middle of the detail column as soon
 * as the label column was wide enough to read.
 */
export function tableDividers(widths: number[], x: number, maxW: number, rtl: boolean): number[] {
  const dividers: number[] = [];
  let left = x;
  for (let c = 0; c < widths.length - 1; c++) {
    left += widths[c];
    dividers.push(rtl ? x + maxW - (left - x) : left);
  }
  return dividers;
}

/**
 * One column geometry for wrapping and drawing.
 *
 * Column widths start at the widest single word each column holds and share out
 * what is left in proportion to how much longer its longest cell is than that.
 * Scaling pure max-content widths to the box instead gave the label column of an
 * Item/Detail table a few millimetres: the labels are one word each
 * ("Pathogenesis"), a word cannot wrap, and the detail column's paragraphs
 * carried so much of the table's natural width that the label column was left
 * narrower than its own text - so every label printed straight through the
 * detail beside it.
 *
 * Measure and draw both come through here: when the two disagreed the header
 * sat in one set of columns and the cells in another. Each row is measured in
 * the face it is drawn in - the header in the medium weight, the body in the
 * body face - so a header cell cannot come out wider than its column.
 */
function tableGeom(pdf: PdfDoc, block: TableBlock, maxW: number, style: BlockStyle): TableGeom {
  const d = pdf.doc;
  const columns = Math.max(block.header.length, ...block.rows.map((row) => row.length), 1);
  // floor: the widest unbreakable word in the column, which is the narrowest the
  // column can be without its text spilling into the next one.
  const floor: number[] = new Array(columns).fill(MIN_COL);
  // natural: the widest whole cell, which is how wide the column would be if the
  // table had all the room in the world.
  const natural: number[] = new Array(columns).fill(0);
  const rows = [block.header, ...block.rows];
  rows.forEach((row, rowIndex) => {
    d.setFont(rowIndex === 0 ? F.Bb : F.B, "normal");
    d.setFontSize(style.size);
    for (let c = 0; c < columns; c++) {
      const text = normalizeText(row[c] ?? "");
      natural[c] = Math.max(natural[c], measure(pdf, text) + CELL_PAD * 2);
      let widestWord = 0;
      for (const word of text.split(/\s+/)) {
        if (word) widestWord = Math.max(widestWord, measure(pdf, word));
      }
      floor[c] = Math.max(floor[c], widestWord + CELL_PAD * 2);
    }
  });
  // The table spans the box: every column keeps its floor, and the room left
  // over goes to the columns that want more, in proportion to how much more they
  // want. A column holding only single words asks for nothing extra, so the
  // paragraph beside it takes the rest.
  const floorTotal = floor.reduce((sum, w) => sum + w, 0);
  let widths: number[];
  if (floorTotal >= maxW) {
    // Not even the words fit: shrink every column by the same factor rather than
    // let one of them take the table. The words then overrun their own column,
    // which is the only thing left to give up when the box is that narrow.
    widths = floor.map((w) => (w / floorTotal) * maxW);
  } else {
    const extra = natural.map((w, c) => Math.max(0, w - floor[c]));
    const extraTotal = extra.reduce((sum, w) => sum + w, 0);
    const spare = maxW - floorTotal;
    widths = floor.map((w, c) =>
      w + (extraTotal > 0 ? (extra[c] / extraTotal) * spare : spare / columns),
    );
  }
  // Land the last column exactly on the box edge, so the outer hairline is not
  // off by the rounding of the shares above.
  widths[columns - 1] += maxW - widths.reduce((sum, w) => sum + w, 0);
  const depth = (row: string[] | undefined) => {
    let deepest = 1;
    for (let c = 0; c < columns; c++) {
      deepest = Math.max(deepest, wrapRuns(pdf, [{ text: row?.[c] ?? "", style: EMPTY_STYLE }], Math.max(6, widths[c] - CELL_PAD * 2), style.size).length);
    }
    return deepest;
  };
  const headerRows = depth(block.header);
  return { columns, widths, headerRows, rowLines: block.rows.map((row) => depth(row)) };
}

/** Height in mm of the drawn table, padding included. */
function tableHeight(pdf: PdfDoc, block: TableBlock, maxW: number, style: BlockStyle): number {
  const geom = tableGeom(pdf, block, maxW, style);
  const rowH = lh(style.size, style.lineFactor) + ROW_PAD;
  // A row that wraps is taller than one line: reserving one pitch per row let
  // the table's last hairline land on whatever followed it.
  return geom.headerRows * rowH + HEADER_EXTRA + geom.rowLines.reduce((sum, n) => sum + n, 0) * rowH;
}

/**
 * Table cells, wrapped to their column and padded into one line per row.
 *
 * Runs come back in authored column order; the draw pass owns the right-to-left
 * mirroring.
 */
function tableLines(pdf: PdfDoc, block: TableBlock, maxW: number, style: BlockStyle): Line[] {
  const geom = tableGeom(pdf, block, maxW, style);
  const lines: Line[] = [];
  [block.header, ...block.rows].forEach((row) => {
    let deepest = 1;
    const cells = row.map((cell, c) => {
      const cellLines = wrapRuns(pdf, [{ text: cell ?? "", style: EMPTY_STYLE }], Math.max(6, geom.widths[c] - CELL_PAD * 2), style.size);
      deepest = Math.max(deepest, cellLines.length);
      return cellLines;
    });
    for (let i = 0; i < deepest; i++) {
      const runs: Run[] = [];
      cells.forEach((cellLines) => {
        const cellLine = cellLines[i];
        runs.push({ text: (cellLine?.runs ?? []).map((r) => r.text).join(""), style: { ...EMPTY_STYLE } });
      });
      lines.push({ runs, width: maxW });
    }
  });
  return lines;
}

/** Height in mm of every block, at this width and body size. */
export function measureMarkdownBlocks(pdf: PdfDoc, blocks: MdBlock[], maxW: number, body: number, density: number): number {
  let h = 0;
  for (const block of blocks) {
    const style = styleFor(block, body, density);
    if (block.kind === "hr") {
      h += style.gap + 1.6;
      continue;
    }
    const lines = blockLines(pdf, block, maxW, style);
    // A table draws rows at their own pitch, padding included; reserving only
    // the text height let the table's last hairline land on the paragraph after
    // it.
    const extra = block.kind === "table" ? tableHeight(pdf, block, maxW, style) - lines.length * lh(style.size, style.lineFactor) : 0;
    h += style.gap + lines.length * lh(style.size, style.lineFactor) + extra;
    // Air under a table, or the next paragraph reads as one of its rows.
    if (block.kind === "table") h += sp(1.6, density);
  }
  return h;
}

/** Draw the blocks from `y`, returning the y after the last one. */
export function drawMarkdownBlocks(pdf: PdfDoc, blocks: MdBlock[], x: number, y: number, maxW: number, body: number, density: number): number {
  const d = pdf.doc;
  let cursor = y;
  for (const block of blocks) {
    const style = styleFor(block, body, density);
    cursor += style.gap;
    if (block.kind === "hr") {
      d.setDrawColor(...edge(C.SLATE, C.WHITE));
      d.setLineWidth(0.2);
      d.line(x, cursor, x + maxW, cursor);
      cursor += 1.6;
      continue;
    }
    const lines = blockLines(pdf, block, maxW, style);
    const lineH = lh(style.size, style.lineFactor);
    const arabic = lines.some((line) => line.runs.some((run) => hasArabic(run.text)));
    const align = alignOf(arabic);

    if (block.kind === "code") {
      const boxH = lines.length * lineH + 2.4;
      d.setFillColor(...edge(C.SLATE, C.WHITE));
      d.setDrawColor(...edge(C.SLATE, C.WHITE));
      d.setLineWidth(0.2);
      d.roundedRect(x + style.indent, cursor, maxW - style.indent, boxH, R.tile, R.tile, "S");
      cursor += 1.2;
    }

    if (block.kind === "table") {
      drawTable(pdf, block, lines, x, cursor, maxW, style, lineH);
      // The drawn table is taller than its text: rows carry padding and a
      // wrapped row is taller than one line. Advancing by the text height alone
      // is what let the last hairline land on the paragraph after it.
      cursor += tableHeight(pdf, block, maxW, style) + sp(1.6, density);
      continue;
    }

    lines.forEach((line, index) => {
      const baseline = cursor + style.size * 0.3528 * 0.78 + index * lineH;
      const segments = coalesce(line.runs);
      const marker = segments.find((run) => run.marker);
      const body = segments.filter((run) => !run.marker);
      const gutter = line.gutter ?? 0;
      const arabicLine = body.some((run) => hasArabic(run.text));

      const drawRun = (run: Run, atX: number) => {
        const runArabic = hasArabic(run.text);
        const { font, style: fontStyle } = fontFor(run, runArabic);
        d.setFont(font, fontStyle);
        d.setFontSize(style.size);
        d.setTextColor(...(run.style.code ? C.INK : style.color));
        const text = normalizeText(run.text);
        d.text(text, atX, baseline);
        return measure(pdf, text);
      };

      // The marker sits in the reserved gutter, never in the text flow.
      if (marker) {
        d.setFont(F.B, "normal");
        d.setFontSize(style.size);
        d.setTextColor(...style.color);
        // Placed by measurement rather than jsPDF's align, so the marker can
        // never drift onto the first word: Arabic puts it on the right edge,
        // Latin on the left one.
        if (arabicLine) d.text(marker.text, x + maxW, baseline, { align: "right" });
        else d.text(marker.text, x + style.indent, baseline);
      }

      // An Arabic line is drawn as one string through the engine's own text
      // path: per-segment placement needs the drawn width of a shaped Arabic
      // run, and jsPDF does not report it. Emphasis is therefore dropped inside
      // a mixed Arabic line (the style of the first run is kept) and preserved
      // everywhere else.
      if (arabicLine && body.length > 0) {
        // One string, anchored with jsPDF's own right alignment, the way every
        // other Arabic surface in the engine draws (see the feature checklist in
        // doc.ts): getTextWidth under-measures shaped Arabic, so placing the
        // line by measurement drifted it off the edge it was aligned to, while
        // the engine's own alignment keeps the font's spacing intact. The line
        // can overshoot its anchor by a millimetre or two, which the list gutter
        // below absorbs.
        const text = normalizeText(joinArabicLine(body));
        const { font, style: fontStyle } = fontFor({ text, style: body[0].style }, true);
        d.setFont(font, fontStyle);
        d.setFontSize(style.size);
        d.setTextColor(...style.color);
        d.text(text, x + maxW - gutter, baseline, { align: "right" });
        return;
      }

      let cursorX = x + style.indent + gutter;
      for (const run of body) {
        // A run boundary is where the pen advances by measurement, and
        // normalizeText trims: a segment such as "Raised " drew "Raised" and
        // lost the space that separated it from the bold "CRP" after it. The
        // whitespace around each segment is measured and advanced explicitly.
        const trimmed = normalizeText(run.text);
        const lead = (run.text.match(/^\s+/) ?? [""])[0].length;
        const trail = (run.text.match(/\s+$/) ?? [""])[0].length;
        cursorX += spaceWidth(pdf) * lead;
        if (trimmed) {
          cursorX += drawRun({ text: trimmed, style: run.style }, cursorX);
          if (run.style.strike) {
            d.setDrawColor(...C.SLATE);
            d.setLineWidth(0.2);
            const w = measure(pdf, trimmed);
            const lineY = baseline - style.size * 0.3528 * 0.3;
            d.line(cursorX - w, lineY, cursorX, lineY);
          }
        }
        cursorX += spaceWidth(pdf) * trail;
      }
    });
    cursor += lines.length * lineH;
  }
  return cursor;
}

/**
 * Table ink: header row on a tint, hairlines between rows, cells inset from
 * their column edges.
 *
 * Rows carry their own vertical padding, and the header band is only as tall as
 * its own text plus that padding: a band sized to the row pitch, or rows drawn
 * flush, read as a block of text rather than a table.
 */
function drawTable(
  pdf: PdfDoc,
  block: TableBlock,
  lines: Line[],
  x: number,
  y: number,
  maxW: number,
  style: BlockStyle,
  lineH: number,
): void {
  const d = pdf.doc;
  const geom = tableGeom(pdf, block, maxW, style);
  const rowH = lineH + ROW_PAD;
  const headerH = geom.headerRows * rowH + HEADER_EXTRA;
  const tableH = headerH + geom.rowLines.reduce((sum, n) => sum + n, 0) * rowH;
  const ascent = style.size * 0.3528 * 0.78;

  d.setFillColor(...edge(C.SLATE, C.WHITE));
  d.roundedRect(x, y, maxW, headerH, R.tile, R.tile, "F");

  // An Arabic table reads right to left: the first authored column sits at the
  // right edge, not the left. The column offsets are authored left to right, so
  // a right-to-left column's own edge is the box edge minus everything before it.
  const rtlTable = block.header.some((cell) => hasArabic(cell));
  const offsets: number[] = [];
  geom.widths.reduce((acc, w) => {
    offsets.push(acc);
    return acc + w;
  }, 0);
  const columnLeft = (c: number) =>
    rtlTable ? x + maxW - offsets[c] - geom.widths[c] : x + offsets[c];

  d.setDrawColor(...edge(C.SLATE, C.WHITE));
  d.setLineWidth(0.2);
  for (const divider of tableDividers(geom.widths, x, maxW, rtlTable)) {
    d.line(divider, y, divider, y + tableH);
  }
  for (let i = 1; i <= geom.headerRows; i++) {
    d.line(x, y + i * rowH, x + maxW, y + i * rowH);
  }
  let ruleY = y + headerH;
  geom.rowLines.forEach((count) => {
    ruleY += count * rowH;
    d.line(x, ruleY, x + maxW, ruleY);
  });
  // Each wrapped line belongs to a row and to a line inside it, so the baseline
  // follows the row's own height instead of a flat pitch.
  const tops: number[] = [];
  for (let i = 0; i < geom.headerRows; i++) tops.push(y + i * rowH);
  let bodyTop = y + headerH;
  geom.rowLines.forEach((count) => {
    for (let i = 0; i < count; i++) tops.push(bodyTop + i * rowH);
    bodyTop += count * rowH;
  });
  lines.forEach((line, index) => {
    const inHeader = index < geom.headerRows;
    const rowTop = tops[index] ?? y;
    const baseline = rowTop + ROW_PAD + ascent;
    line.runs.forEach((run, c) => {
      if (c >= geom.columns) return;
      const cellLeft = columnLeft(c);
      const arabic = hasArabic(run.text);
      const font = inHeader ? (arabic ? F.Ar : F.Bb) : arabic ? F.Ar : F.B;
      // F.Bb is already the medium weight, so a Latin header cell asks for
      // "normal": asking Poppins-Medium for "bold" logs a missing-font warning
      // and falls back. Arabic needs the real bold face.
      d.setFont(font, inHeader && arabic ? "bold" : "normal");
      d.setFontSize(style.size);
      d.setTextColor(...(inHeader ? C.INK : style.color));
      const text = normalizeText(run.text);
      if (!text) return;
      // A Latin cell inside an Arabic table keeps its own left-to-right shape.
      if (arabic) d.text(text, cellLeft + geom.widths[c] - CELL_PAD, baseline, { align: "right" });
      else d.text(text, cellLeft + CELL_PAD, baseline);
    });
  });
}

export { parseMarkdownBlocks, tableGeom };
export type { MdBlock };
