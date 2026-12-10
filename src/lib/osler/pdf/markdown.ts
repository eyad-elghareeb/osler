/**
 * Markdown parsing for the PDF engine.
 *
 * The written-exam model answer is authored in markdown (headings, bold,
 * bullets, numbered steps, tables, code), but the PDF engine used to flatten it
 * through `stripMd()` before drawing, so an answer came out as one italic
 * paragraph with the structure deleted. This module turns that markdown into a
 * small block list the engine can measure and draw: no HTML, no DOM, no
 * dependencies, so it runs the same in the browser and in a node smoke test.
 *
 * Deliberately a subset — what an answer actually uses:
 *   - ATX headings `#`, `##`, `###`
 *   - paragraphs, with soft line breaks kept as spaces and hard breaks
 *     (a line ending in two spaces, or a blank line) as separate lines
 *   - bullet lists (`-`, `*`, `+`) and ordered lists (`1.`, `1)`)
 *   - fenced code blocks (``` and ~~~)
 *   - pipe tables with a `---` separator row
 *   - horizontal rules
 *   - inline `**bold**`, `*italic*` / `_italic_`, `` `code` ``, `~~strike~~`
 *
 * Anything else stays literal text, which is the safe failure: an unsupported
 * construct still prints, it just does not get styling.
 */

export type MdInline = {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
};

export type MdBlock =
  | { kind: "heading"; level: 1 | 2 | 3; inline: MdInline[] }
  | { kind: "paragraph"; inline: MdInline[] }
  | { kind: "list"; ordered: boolean; items: MdInline[][] }
  | { kind: "code"; lines: string[] }
  | { kind: "table"; header: string[]; rows: string[][] }
  | { kind: "hr" };

const HEADING = /^(#{1,6})\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*(\d{1,3})[.)]\s+(.*)$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const FENCE = /^\s*(```|~~~)/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

/** Split a table row into cells, honouring `\|` escapes and outer pipes. */
export function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cell += "|";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(cell.trim());
      cell = "";
      continue;
    }
    cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

/**
 * Inline runs for one line of text.
 *
 * A single pass with a tiny state machine rather than regex replaces: nested
 * emphasis (`**bold *and italic***`) and Arabic text next to punctuation both
 * need the closing marker to be found from the opening one, and chained
 * regexes get that wrong in ways that are hard to see on the page.
 */
export function parseInline(text: string): MdInline[] {
  const runs: MdInline[] = [];
  const push = (value: string, state: { bold?: boolean; italic?: boolean; code?: boolean; strike?: boolean }) => {
    if (!value) return;
    const last = runs[runs.length - 1];
    if (
      last &&
      Boolean(last.bold) === Boolean(state.bold) &&
      Boolean(last.italic) === Boolean(state.italic) &&
      Boolean(last.code) === Boolean(state.code) &&
      Boolean(last.strike) === Boolean(state.strike)
    ) {
      last.text += value;
      return;
    }
    runs.push({
      text: value,
      ...(state.bold ? { bold: true } : {}),
      ...(state.italic ? { italic: true } : {}),
      ...(state.code ? { code: true } : {}),
      ...(state.strike ? { strike: true } : {}),
    });
  };

  const state: { bold?: boolean; italic?: boolean; code?: boolean; strike?: boolean } = {};
  let buffer = "";
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);

    // Inline code wins over every other marker: `**` inside backticks is text.
    if (rest[0] === "`") {
      const close = rest.indexOf("`", 1);
      if (close > 0) {
        push(buffer, state);
        buffer = "";
        push(rest.slice(1, close), { ...state, code: true });
        i += close + 1;
        continue;
      }
    }
    if (rest.startsWith("**") || rest.startsWith("__")) {
      push(buffer, state);
      buffer = "";
      state.bold = !state.bold;
      i += 2;
      continue;
    }
    if (rest.startsWith("~~")) {
      push(buffer, state);
      buffer = "";
      state.strike = !state.strike;
      i += 2;
      continue;
    }
    if (rest[0] === "*" || rest[0] === "_") {
      // A `*` between two non-spaces is arithmetic (`2*3`) unless the same
      // delimiter closes later: Arabic emphasis is routinely written without
      // spaces around it (`و*حمى* منذ`), so the pair has to be looked for.
      const before = text[i - 1] ?? " ";
      const after = text[i + 1] ?? " ";
      const tight = !/\s/.test(after) && !/\s/.test(before);
      if (tight && text.indexOf(rest[0], i + 2) === -1) {
        buffer += rest[0];
        i += 1;
        continue;
      }
      push(buffer, state);
      buffer = "";
      state.italic = !state.italic;
      i += 1;
      continue;
    }
    buffer += rest[0];
    i += 1;
  }
  push(buffer, state);
  return runs;
}

/** Parse a markdown string into the blocks the PDF engine draws. */
export function parseMarkdownBlocks(src: string): MdBlock[] {
  const lines = (src ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = line.match(FENCE);
    if (fence) {
      const marker = fence[1];
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(marker)) {
        body.push(lines[i]);
        i++;
      }
      i++; // closing fence
      blocks.push({ kind: "code", lines: body.length ? body : [""] });
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      const level = Math.min(heading[1].length, 3) as 1 | 2 | 3;
      blocks.push({ kind: "heading", level, inline: parseInline(heading[2].trim()) });
      i++;
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ kind: "hr" });
      i++;
      continue;
    }

    // A table needs a header row followed by the `---` separator.
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const header = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push({ kind: "table", header, rows });
      continue;
    }

    if (BULLET.test(line) || ORDERED.test(line)) {
      const ordered = ORDERED.test(line);
      const items: MdInline[][] = [];
      while (i < lines.length) {
        const bullet = lines[i].match(BULLET);
        const numbered = lines[i].match(ORDERED);
        const match = ordered ? numbered : bullet;
        if (!match) break;
        const content = ordered ? match[2] : match[1];
        items.push(parseInline(content.trim()));
        i++;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    // Paragraph: consecutive non-blank lines that are not another block start.
    const paragraph: string[] = [];
    while (i < lines.length) {
      const next = lines[i];
      if (!next.trim()) break;
      if (HEADING.test(next) || BULLET.test(next) || ORDERED.test(next) || RULE.test(next) || FENCE.test(next)) break;
      if (next.includes("|") && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1])) break;
      paragraph.push(next.trim());
      i++;
    }
    blocks.push({ kind: "paragraph", inline: parseInline(paragraph.join(" ")) });
  }

  return blocks;
}

/** True when the string carries markdown the engine would otherwise flatten. */
export function hasMarkdownBlocks(src: string): boolean {
  return parseMarkdownBlocks(src).some((block) => block.kind !== "paragraph");
}
