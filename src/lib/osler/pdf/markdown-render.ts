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

type Line = { runs: Run[]; width: number };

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
  if (run.style.bold && run.style.italic) return { font: F.Bb, style: "bolditalic" };
  if (run.style.bold) return { font: F.Bb, style: "bold" };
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
          width += drawnWidth(pdf, " ");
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
      const markerW = 4.2;
      const lines: Line[] = [];
      block.items.forEach((item, index) => {
        const marker = block.ordered ? `${index + 1}.` : "\u2022";
        const itemLines = wrapRuns(pdf, inlineToRuns(item), width - markerW, style.size);
        itemLines.forEach((line, lineIndex) => {
          // jsPDF trims a trailing space off a drawn run, so the marker keeps
          // its own width and the gutter is a separate space run.
          const prefix: Run[] =
            lineIndex === 0
              ? [
                  { text: marker, style: { ...EMPTY_STYLE }, marker: true },
                  { text: "  ", style: { ...EMPTY_STYLE } },
                ]
              : [{ text: " ".repeat(marker.length + 2), style: { ...EMPTY_STYLE } }];
          lines.push({ runs: [...prefix, ...line.runs], width: line.width + markerW });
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

/**
 * Table cells, wrapped to their column and padded into one line per row.
 *
 * Column widths follow the widest natural cell in each column, then scale to
 * the available width, so a two-word header does not get the same space as a
 * full sentence.
 */
function tableLines(pdf: PdfDoc, block: Extract<MdBlock, { kind: "table" }>, maxW: number, style: BlockStyle): Line[] {
  const d = pdf.doc;
  const columns = Math.max(block.header.length, ...block.rows.map((row) => row.length), 1);
  const natural: number[] = new Array(columns).fill(8);
  const all = [block.header, ...block.rows];
  d.setFont(F.B, "normal");
  d.setFontSize(style.size);
  for (const row of all) {
    for (let c = 0; c < columns; c++) {
      const text = normalizeText(row[c] ?? "");
      natural[c] = Math.max(natural[c], d.getTextWidth(text) + 4);
    }
  }
  const total = natural.reduce((sum, w) => sum + w, 0);
  const widths = total > maxW ? natural.map((w) => (w / total) * maxW) : natural;

  const lines: Line[] = [];
  all.forEach((row) => {
    let deepest = 1;
    const cells = row.map((cell, c) => {
      const cellLines = wrapRuns(pdf, [{ text: cell ?? "", style: EMPTY_STYLE }], Math.max(6, widths[c] - 2.4), style.size);
      deepest = Math.max(deepest, cellLines.length);
      return cellLines;
    });
    for (let i = 0; i < deepest; i++) {
      const runs: Run[] = [];
      let width = 0;
      cells.forEach((cellLines, c) => {
        const cellLine = cellLines[i];
        runs.push({ text: (cellLine?.runs ?? []).map((r) => r.text).join(""), style: { ...EMPTY_STYLE } });
        width += widths[c];
      });
      lines.push({ runs, width });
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
    h += style.gap + lines.length * lh(style.size, style.lineFactor) + (block.kind === "table" ? 2.2 : 0);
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
      cursor += lines.length * lineH + 2.2;
      continue;
    }

    lines.forEach((line, index) => {
      const baseline = cursor + style.size * 0.3528 * 0.78 + index * lineH;
      const segments = coalesce(line.runs);
      const marker = segments.find((run) => run.marker);
      const body = segments.filter((run) => !run.marker);
      const arabicLine = body.some((run) => hasArabic(run.text));

      const drawRun = (run: Run, atX: number, alignRight: boolean) => {
        const runArabic = hasArabic(run.text);
        const { font, style: fontStyle } = fontFor(run, runArabic);
        d.setFont(font, fontStyle);
        d.setFontSize(style.size);
        d.setTextColor(...(run.style.code ? C.INK : style.color));
        const text = run.marker ? run.text : normalizeText(run.text);
        if (alignRight) d.text(text, atX, baseline, { align: "right" });
        else d.text(text, atX, baseline);
        return drawnWidth(pdf, text);
      };

      // An Arabic line is drawn as ONE string through the engine's own text
      // path. Per-segment placement needs the drawn width of a shaped Arabic
      // run, and jsPDF does not report it: measuring the shaped string returns
      // less than the glyphs actually advance, so the next segment starts
      // inside the previous one (verified on a generated sample). One draw
      // keeps shaping and word spacing correct, so inline emphasis is dropped
      // inside a mixed Arabic line and kept everywhere else. A line whose runs
      // all share one style keeps that style, so a fully bold Arabic line stays
      // bold.
      if (arabicLine && (body.length > 1 || marker)) {
        const text = body.map((run) => run.text).join("");
        const rightEdge = marker ? x + maxW - drawnWidth(pdf, marker.text) - 2.2 : x + maxW;
        if (marker) drawRun(marker, x + maxW, true);
        drawRun({ text, style: body[0].style }, rightEdge, true);
        return;
      }

      let cursorX = arabic ? x + maxW : x + style.indent;
      for (const run of segments) {
        if (!run.marker && run.text.trim() === "") {
          // Whitespace: advance the pen only (see wrapRuns).
          const spaceW = drawnWidth(pdf, run.text);
          cursorX += arabic ? -spaceW : spaceW;
          continue;
        }
        if (arabic) {
          const runW = drawnWidth(pdf, normalizeText(run.text));
          cursorX -= runW;
          drawRun(run, cursorX, false);
        } else {
          cursorX += drawRun(run, cursorX, false);
        }
        if (run.style.strike) {
          d.setDrawColor(...C.SLATE);
          d.setLineWidth(0.2);
          const lineY = baseline - style.size * 0.3528 * 0.3;
          const w = drawnWidth(pdf, normalizeText(run.text));
          d.line(arabic ? cursorX : cursorX - w, lineY, arabic ? cursorX + w : cursorX, lineY);
        }
      }
    });
    cursor += lines.length * lineH;
  }
  return cursor;
}

/**
 * Table ink: header row on a tint, hairlines between rows.
 *
 * Cells are drawn from the column edges the line builder already used, so the
 * rules line up with the text even when a column was scaled to fit.
 */
function drawTable(
  pdf: PdfDoc,
  block: Extract<MdBlock, { kind: "table" }>,
  lines: Line[],
  x: number,
  y: number,
  maxW: number,
  style: BlockStyle,
  lineH: number,
): void {
  const d = pdf.doc;
  const columns = Math.max(block.header.length, ...block.rows.map((row) => row.length), 1);
  const headerLines = blockLines(pdf, { kind: "table", header: block.header, rows: [] }, maxW, style).length;
  const totalLines = lines.length;
  const widths: number[] = new Array(columns).fill(maxW / columns);
  const tableH = totalLines * lineH;

  d.setFillColor(...edge(C.SLATE, C.WHITE));
  d.roundedRect(x, y, maxW, Math.min(headerLines * lineH + 1.2, tableH), R.tile, R.tile, "F");

  d.setDrawColor(...edge(C.SLATE, C.WHITE));
  d.setLineWidth(0.2);
  let cursorX = x;
  for (let c = 1; c < columns; c++) {
    cursorX += widths[c - 1];
    d.line(cursorX, y, cursorX, y + tableH);
  }
  for (let i = 1; i <= totalLines; i++) {
    const lineY = y + i * lineH;
    d.line(x, lineY, x + maxW, lineY);
  }

  // An Arabic table reads right to left: the first authored column sits at the
  // right edge, not the left.
  const rtlTable = block.header.some((cell) => hasArabic(cell));
  lines.forEach((line, index) => {
    const baseline = y + style.size * 0.3528 * 0.78 + index * lineH;
    let cellX = x;
    const ordered = rtlTable ? [...line.runs].reverse() : line.runs;
    ordered.forEach((run, position) => {
      const c = rtlTable ? columns - 1 - position : position;
      const arabic = hasArabic(run.text);
      const bold = index < headerLines;
      const font = bold ? (arabic ? F.Ar : F.Bb) : arabic ? F.Ar : F.B;
      d.setFont(font, bold ? "bold" : "normal");
      d.setFontSize(style.size);
      d.setTextColor(...(bold ? C.INK : style.color));
      const text = normalizeText(run.text);
      // Same rule as body runs: draw left-aligned at the cell's own start, so a
      // Latin cell inside an Arabic table is not mirrored.
      if (arabic) d.text(text, cellX + widths[c] - 1.2 - d.getTextWidth(text), baseline);
      else d.text(text, cellX + 1.2, baseline);
      cellX += widths[c];
    });
  });
}

export { parseMarkdownBlocks };
export type { MdBlock };
