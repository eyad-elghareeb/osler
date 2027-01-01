/**
 * Neutralise dangerous link schemes in authored markdown before it reaches a
 * Markdown → DOM pipeline. The rehype article pipeline has its own protocol
 * allowlist, but Milkdown/Crepe parses raw markdown directly, so the same
 * guard has to run on that path too.
 *
 * Also home of `stripMarkdownDestinations`, the stricter My Content rule:
 * local content makes no network requests, so EVERY image/link destination
 * (inline, reference, angle-bracket, entity-obfuscated, bare URL, relative
 * path) is removed and only the label text survives.
 *
 * Both passes are linear. Bracket/paren matching and next-`>`/next-space
 * lookups are precomputed in one sweep each, the scanner jumps over every
 * destination it has judged, and scheme checks read only a bounded prefix.
 * The previous regex implementation was quadratic on unclosed brackets
 * (`[[[[…` rescanned to end-of-input per bracket) — a 200k article of
 * brackets hung the tab.
 */

const DANGEROUS_SCHEMES = new Set(["javascript", "data", "vbscript", "file"]);
const ASCII_PUNCT = new Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");

type Range = [number, number];

/** Matching `]` for each `[` and matching `)` for each `(`, -1 when none.
 *  Backslash-escaped brackets/parens do not pair. One stack sweep each. */
function matchPairs(text: string, open: string, close: string, code: Range[] = []): Int32Array {
  const match = new Int32Array(text.length).fill(-1);
  const stack: number[] = [];
  let codeIndex = 0;
  for (let i = 0; i < text.length; i += 1) {
    while (codeIndex < code.length && i >= code[codeIndex][1]) codeIndex += 1;
    if (codeIndex < code.length && i >= code[codeIndex][0]) {
      i = code[codeIndex][1] - 1;
      continue;
    }
    const ch = text[i];
    // Only ASCII punctuation can be backslash-escaped (CommonMark):
    // "\h" is a literal backslash before a live "h", so skipping the
    // next character unconditionally hid "\https://…" autolinks.
    if (ch === "\\" && i + 1 < text.length && ASCII_PUNCT.has(text[i + 1])) { i += 1; continue; }
    if (ch === open) stack.push(i);
    else if (ch === close) {
      const start = stack.pop();
      if (start !== undefined) match[start] = i;
    }
  }
  return match;
}

/** next[i] = smallest index >= i holding `ch`, or -1. Reverse sweep. */
function nextIndexOf(text: string, ch: string): Int32Array {
  const next = new Int32Array(text.length + 1).fill(-1);
  let seen = -1;
  for (let i = text.length - 1; i >= 0; i -= 1) {
    if (text[i] === ch) seen = i;
    next[i] = seen;
  }
  return next;
}

/** Ranges that render as code (fenced blocks, inline spans): link syntax
 *  inside them is literal text, never a destination, so both passes
 *  preserve them verbatim. Linear: fence scan by line, inline spans by
 *  pairing backtick runs through a next-same-length table. */
function codeRanges(text: string): Range[] {
  const fences: Range[] = [];
  let fence: { char: string; length: number; start: number } | null = null;
  let lineStart = 0;
  while (lineStart <= text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(lineStart, lineEnd);
    const match = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    // A backtick fence's info string may not contain backticks
    // (CommonMark): "```a`b" is a paragraph, and treating it as a
    // fence preserved the live links below it as "code".
    if (!fence && match && !(match[1][0] === "`" && match[2].includes("`"))) {
      fence = { char: match[1][0], length: match[1].length, start: lineStart };
    } else if (fence && match && match[1][0] === fence.char
      && match[1].length >= fence.length && !match[2].trim()) {
      fences.push([fence.start, lineEnd]);
      fence = null;
    }
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  if (fence) fences.push([fence.start, text.length]);

  const runs: Array<{ start: number; end: number; length: number }> = [];
  let fenceIndex = 0;
  for (let i = 0; i < text.length; i += 1) {
    while (fenceIndex < fences.length && i >= fences[fenceIndex][1]) fenceIndex += 1;
    if (fenceIndex < fences.length && i >= fences[fenceIndex][0]) {
      i = fences[fenceIndex][1] - 1;
      continue;
    }
    if (text[i] !== "`") continue;
    let end = i + 1;
    while (text[end] === "`") end += 1;
    // An escaped backtick is literal text, not a code-span opener:
    // `\` [x](javascript:…) \`` renders the link live, so counting the
    // escaped tick as a run opener preserved a dangerous destination
    // as "code". An odd run of preceding backslashes escapes the
    // first tick of the run; the rest of the run is still live.
    let backslashes = 0;
    for (let j = i - 1; j >= 0 && text[j] === "\\"; j -= 1) backslashes += 1;
    const start = backslashes % 2 === 1 ? i + 1 : i;
    if (end > start) runs.push({ start, end, length: end - start });
    i = end - 1;
  }
  // A code span lives inside one inline context: it cannot cross a
  // paragraph break or another block (heading, list item, blockquote,
  // fence, table row, HTML block, reference/footnote definition), and
  // a table pipe ends its cell. Pairing runs across such a boundary
  // preserved a live link in the next block as "code" — the renderer
  // sees two unmatched backticks and a working destination between
  // them. Segment each run by the boundaries in the gap before it;
  // gaps are disjoint, so the scan stays linear. Over-segmenting only
  // ever strips a destination inside genuine code, never the reverse.
  const BLOCK_BOUNDARY = /\n[ \t\r]*\n|\n[ ]{0,3}(?:>[ \t]?[ ]{0,3})?(?:#{1,6}(?:[ \t]|$)|[-+*][ \t]|\d{1,9}[.)][ \t]|`{3,}|~{3,}|<[!/a-zA-Z]|\[[^\]\n]{1,500}\]:|(?:[-*_][ \t]*){3,}(?:\n|$)|={2,}[ \t]*(?:\n|$)|-{2,}[ \t]*(?:\n|$)|\|)/;
  const segments = new Int32Array(runs.length);
  let segment = 0;
  for (let i = 0; i < runs.length; i += 1) {
    if (i > 0) {
      const gap = text.slice(runs[i - 1].end, runs[i].start);
      if (gap.includes("|") || BLOCK_BOUNDARY.test(gap)) segment += 1;
    }
    segments[i] = segment;
  }
  const nextSame = new Int32Array(runs.length).fill(-1);
  const lastOfLength = new Map<string, number>();
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const key = `${segments[i]}:${runs[i].length}`;
    nextSame[i] = lastOfLength.get(key) ?? -1;
    lastOfLength.set(key, i);
  }
  const spans: Range[] = [];
  for (let i = 0; i < runs.length;) {
    const close = nextSame[i];
    if (close > i) {
      spans.push([runs[i].start, runs[close].end]);
      i = close + 1;
    } else {
      i += 1;
    }
  }
  const merged: Range[] = [];
  let a = 0;
  let b = 0;
  while (a < fences.length || b < spans.length) {
    if (b >= spans.length || (a < fences.length && fences[a][0] < spans[b][0])) {
      merged.push(fences[a]); a += 1;
    } else {
      merged.push(spans[b]); b += 1;
    }
  }
  return merged;
}

interface ScanContext {
  text: string;
  bracketMatch: Int32Array;
  parenMatch: Int32Array;
  nextGt: Int32Array;
  nextLt: Int32Array;
  code: Range[];
}

function scanContext(text: string): ScanContext {
  const code = codeRanges(text);
  return {
    text,
    bracketMatch: matchPairs(text, "[", "]", code),
    parenMatch: matchPairs(text, "(", ")", code),
    nextGt: nextIndexOf(text, ">"),
    nextLt: nextIndexOf(text, "<"),
    code,
  };
}

const ENTITY_RE = /^&#(?:x([0-9a-f]+)|(\d+));/i;
const NAMED_ENTITIES: Record<string, string> = {
  tab: "\t", newline: "\n", colon: ":", sol: "/",
};

/**
 * The normalised scheme prefix of a destination: entities decoded,
 * backslash escapes undone, control characters dropped, angle brackets
 * and leading whitespace skipped — so `jav&#x61;script:`, `java\tscript:`
 * and `< javascript&colon;…>` all read as `javascript`. Reads at most a
 * bounded prefix: a scheme longer than 32 normalised characters, or one
 * interrupted by whitespace, is not a scheme. Returns the lowercased
 * text before the first `:` plus, for the data:image exemption, enough
 * of what follows it.
 */
function schemePrefix(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length && out.length < 48) {
    const ch = raw[i];
    if (ch === "&") {
      const entity = ENTITY_RE.exec(raw.slice(i, i + 16));
      if (entity) {
        const code = entity[1] ? parseInt(entity[1], 16) : Number(entity[2]);
        if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
          out += String.fromCodePoint(code);
          i += entity[0].length;
          continue;
        }
      }
      const named = /^&(tab|newline|colon|sol);/i.exec(raw.slice(i, i + 10));
      if (named) {
        out += NAMED_ENTITIES[named[1].toLowerCase()];
        i += named[0].length;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length) {
      out += raw[i + 1];
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/[\u0000-\u001f\u007f]/g, "").trim().replace(/^<+/, "").trim().toLowerCase();
}

function isDangerousDestination(raw: string, allowImageData = false): boolean {
  const prefix = schemePrefix(raw);
  const colon = prefix.indexOf(":");
  if (colon <= 0 || colon > 32) return false;
  const scheme = prefix.slice(0, colon);
  if (/\s/.test(scheme)) return false;
  if (allowImageData && prefix.startsWith("data:image/")) return false;
  return DANGEROUS_SCHEMES.has(scheme);
}

interface LinkShape {
  /** Index of `[` (the `!` of an image sits at open-1). */
  open: number;
  isImage: boolean;
  /** First index after the whole construct (destination included). */
  end: number;
  /** Destination range to judge/replace/delete: inline `(…)` contents or
   *  the reference `[…]` including its brackets. */
  destStart: number;
  destEnd: number;
  kind: "inline" | "reference";
}

/** If a link/image construct starts at `i` (`[` or `![`), describe it. */
function linkAt(ctx: ScanContext, i: number): LinkShape | null {
  const { text } = ctx;
  const isImage = text[i] === "!" && text[i + 1] === "[";
  const open = isImage ? i + 1 : i;
  if (text[open] !== "[") return null;
  const close = ctx.bracketMatch[open];
  if (close < 0) return null;
  const after = close + 1;
  if (text[after] === "(") {
    const parenClose = ctx.parenMatch[after];
    if (parenClose < 0) return null;
    return {
      open, isImage, end: parenClose + 1,
      destStart: after + 1, destEnd: parenClose, kind: "inline",
    };
  }
  if (text[after] === "[") {
    const refClose = ctx.bracketMatch[after];
    if (refClose < 0) return null;
    return {
      open, isImage, end: refClose + 1,
      destStart: after, destEnd: refClose + 1, kind: "reference",
    };
  }
  return null;
}

interface ReferenceDefinition {
  /** Start of the definition (first non-space of the line). */
  start: number;
  /** Destination token range. */
  destStart: number;
  destEnd: number;
  /** End of the definition line (title included, newline excluded). */
  lineEnd: number;
  label: string;
}

/** A reference definition `[label]: destination "title"` whose `[` is at
 *  `open`, with the destination allowed on the next line. Null when the
 *  shape does not hold (a shortcut reference, a footnote use, prose). */
function referenceDefinitionAt(ctx: ScanContext, open: number): ReferenceDefinition | null {
  const { text } = ctx;
  const close = ctx.bracketMatch[open];
  if (close < 0 || text[close + 1] !== ":") return null;
  let i = close + 2;
  // Spaces/tabs, then optionally one newline and its indentation.
  while (text[i] === " " || text[i] === "\t") i += 1;
  if (text[i] === "\n" || (text[i] === "\r" && text[i + 1] === "\n")) {
    i += text[i] === "\r" ? 2 : 1;
    // The destination line repeats its container markers
    // ("> [x]:\n> https://…"): skip them or the "destination" read
    // here is the ">" itself and the real one is never judged.
    for (;;) {
      while (text[i] === " " || text[i] === "\t") i += 1;
      if (text[i] !== ">") break;
      i += 1;
      if (text[i] === " " || text[i] === "\t") i += 1;
    }
  }
  if (i >= text.length || text[i] === "\n") return null;
  let destEnd: number;
  if (text[i] === "<") {
    const gt = ctx.nextGt[i];
    if (gt < 0) return null;
    destEnd = gt + 1;
  } else {
    destEnd = i;
    while (destEnd < text.length && !/\s/.test(text[destEnd])) destEnd += 1;
  }
  let lineEnd = destEnd;
  while (lineEnd < text.length && text[lineEnd] !== "\n") lineEnd += 1;
  return {
    start: open, destStart: i, destEnd, lineEnd,
    label: text.slice(open + 1, close),
  };
}

/** True when `i` opens a block: only indentation and container
 *  markers (blockquote `>`, list bullets/numbers, in any nesting)
 *  precede it on its line. A reference definition inside a blockquote
 *  or list item is still a definition — and usable from outside the
 *  container — so "> [x]: https://…" and "- [x]: https://…" must be
 *  judged exactly like the top-level spelling. */
const DEFINITION_PREFIX = /^[ ]{0,3}(?:>[ ]?|(?:[-+*]|\d{1,9}[.)])[ ]+|[ ]{1,3}(?=[>\-+*0-9]))*$/;
function atDefinitionStart(text: string, i: number): boolean {
  // A definition prefix is short; a longer line prefix is prose.
  // Scan back at most that far so a bracket-dense long line stays
  // linear instead of rescanning to its start per bracket.
  let lineStart = i;
  while (lineStart > 0 && text[lineStart - 1] !== "\n") {
    lineStart -= 1;
    if (i - lineStart > 64) return false;
  }
  return DEFINITION_PREFIX.test(text.slice(lineStart, i));
}

interface Edit { start: number; end: number; replacement: string }

function applyEdits(text: string, edits: Edit[]): string {
  if (!edits.length) return text;
  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start < cursor) continue; // nested inside an earlier edit
    parts.push(text.slice(cursor, edit.start), edit.replacement);
    cursor = edit.end;
  }
  parts.push(text.slice(cursor));
  return parts.join("");
}

/**
 * Safe to call on any markdown string; normal links, relative paths and
 * image data URIs are left untouched, dangerous schemes point at `#`.
 */
export function sanitizeMarkdownLinks(markdown: string): string {
  if (!markdown) return markdown;
  const ctx = scanContext(markdown);
  const { text } = ctx;
  const edits: Edit[] = [];
  // Destination ranges already judged: the scanner steps into labels (a
  // wrapped image must be checked on its own) but jumps destinations.
  // Code ranges are jumped whole: their contents render literally.
  const skip = new Map<number, number>(ctx.code);
  let i = 0;
  while (i < text.length) {
    const jump = skip.get(i);
    if (jump !== undefined) { i = jump; continue; }
    const ch = text[i];
    if (ch === "\\" && ASCII_PUNCT.has(text[i + 1] ?? "")) { i += 2; continue; }

    if (ch === "[" || (ch === "!" && text[i + 1] === "[")) {
      const open = ch === "!" ? i + 1 : i;
      if (ch === "[" && atDefinitionStart(text, i)) {
        const def = referenceDefinitionAt(ctx, i);
        // A footnote definition is prose: judging its first word as a
        // destination and jumping the line skipped live links inside it.
        if (def && !def.label.startsWith("^")) {
          if (isDangerousDestination(text.slice(def.destStart, def.destEnd))) {
            edits.push({ start: def.destStart, end: def.destEnd, replacement: "#" });
          }
          i = def.lineEnd;
          continue;
        }
      }
      const link = linkAt(ctx, i);
      if (link && link.kind === "inline") {
        const dest = text.slice(link.destStart, link.destEnd);
        if (isDangerousDestination(dest, link.isImage)) {
          edits.push({ start: link.destStart, end: link.destEnd, replacement: "#" });
        }
        skip.set(link.destStart - 1, link.end);
        i = open + 1; // into the label: nested images/links judge themselves
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "<") {
      const gt = ctx.nextGt[i];
      // No length cap: a tag padded past a cap is still a tag, and its
      // href must be judged. The no-`<`-inside guard keeps the slices
      // disjoint, so total work stays linear.
      if (gt > i && (ctx.nextLt[i + 1] === -1 || ctx.nextLt[i + 1] > gt)) {
        const inner = text.slice(i + 1, gt);
        // Raw anchor tag: judge its href, keep the tag.
        const anchor = /^a\b[^>]*?\bhref\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i.exec(inner);
        if (anchor) {
          const value = anchor[1];
          const href = value.replace(/^["']|["']$/g, "");
          if (isDangerousDestination(href)) {
            const valueStart = i + 1 + anchor.index + anchor[0].length - value.length;
            edits.push({ start: valueStart, end: valueStart + value.length, replacement: '"#"' });
          }
          i = gt + 1;
          continue;
        }
        // Autolink: no whitespace inside the brackets.
        if (!/\s/.test(inner) && isDangerousDestination(inner)) {
          edits.push({ start: i, end: gt + 1, replacement: "<#>" });
          i = gt + 1;
          continue;
        }
      }
      i += 1;
      continue;
    }

    i += 1;
  }
  return applyEdits(text, edits);
}

function normaliseRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Labels with a reference definition somewhere in the text (outside
 *  code, footnotes excluded). Only a defined reference is a link: an
 *  undefined `[label][ref]` or `[label]` renders literally and stays. */
function definedReferenceLabels(ctx: ScanContext): Set<string> {
  const labels = new Set<string>();
  const { text } = ctx;
  let codeIndex = 0;
  let lineStart = 0;
  while (lineStart <= text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    while (codeIndex < ctx.code.length && lineStart >= ctx.code[codeIndex][1]) codeIndex += 1;
    const inCode = codeIndex < ctx.code.length && lineStart >= ctx.code[codeIndex][0];
    if (!inCode) {
      const match = /^[ ]{0,3}(?:>[ ]?|(?:[-+*]|\d{1,9}[.)])[ ]+|[ ]{1,3}(?=[>\-+*0-9]))*\[([^\]]{1,500})\]:/.exec(text.slice(lineStart, lineEnd));
      if (match && !match[1].startsWith("^")) labels.add(normaliseRefLabel(match[1]));
    }
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  return labels;
}

const BARE_URL_RE = /^(?:https?|ftp)(?::|&#(?:58|x3a);|&colon;)(?:\/|&#(?:47|x2f);|&sol;){2}/i;
const BARE_WWW_RE = /^www\./i;

/** End of a bare URL starting at `i`, or -1. Consumes to whitespace or a
 *  bracket/quote delimiter; trailing sentence punctuation stays. */
function bareUrlEnd(text: string, i: number): number {
  const head = text.slice(i, i + 32);
  if (!BARE_URL_RE.test(head) && !BARE_WWW_RE.test(head)) return -1;
  let end = i;
  while (end < text.length && !/[\s<>\[\]()"'`]/.test(text[end])) end += 1;
  while (end > i && /[.,;:!?]/.test(text[end - 1])) end -= 1;
  return end > i ? end : -1;
}

/**
 * Remove every markdown destination, keeping link labels (images drop
 * whole): inline and
 * reference links/images (any scheme, relative path, angle brackets,
 * entity-obfuscated), reference definitions, autolinks, bare URLs
 * (including entity-colon spellings), and raw HTML tags (their text
 * content stays). Footnote definitions keep their text — bare URLs
 * inside them are still stripped. Linear, like the sanitizer above.
 */
export function stripMarkdownDestinations(markdown: string): string {
  if (!markdown) return markdown;
  const ctx = scanContext(markdown);
  const { text } = ctx;
  const edits: Edit[] = [];
  const skip = new Map<number, number>(ctx.code);
  const definedRefs = definedReferenceLabels(ctx);
  let i = 0;
  while (i < text.length) {
    const jump = skip.get(i);
    if (jump !== undefined) { i = jump; continue; }
    const ch = text[i];
    if (ch === "\\" && ASCII_PUNCT.has(text[i + 1] ?? "")) { i += 2; continue; }

    if (ch === "[" || (ch === "!" && text[i + 1] === "[")) {
      const open = ch === "!" ? i + 1 : i;
      if (ch === "[" && atDefinitionStart(text, i)) {
        const def = referenceDefinitionAt(ctx, i);
        if (def && !def.label.startsWith("^")) {
          edits.push({ start: i, end: def.lineEnd, replacement: "" });
          i = def.lineEnd;
          continue;
        }
      }
      const link = linkAt(ctx, i);
      if (link) {
        if (link.kind === "reference") {
          // Reference labels are capped at 500 chars in definitions;
          // longer slices are never defined (and slicing/normalising a
          // 100k label per bracket would be quadratic).
          const refLength = link.destEnd - link.destStart - 2;
          const labelLength = ctx.bracketMatch[open] - open - 1;
          const refLabel = refLength > 0 && refLength <= 500
            ? text.slice(link.destStart + 1, link.destEnd - 1)
            : refLength === 0 && labelLength <= 500
              ? text.slice(open + 1, ctx.bracketMatch[open])
              : null;
          if (refLabel === null || !definedRefs.has(normaliseRefLabel(refLabel))) {
            i += 1; // undefined reference renders literally
            continue;
          }
        }
        if (link.isImage) {
          // Images drop whole, alt text included: the images field is
          // the only image channel.
          edits.push({ start: i, end: link.end, replacement: "" });
          i = link.end;
          continue;
        }
        // Delete the opener and the `](destination)` / `][reference]`
        // tail; the label between them is scanned on its own (nested
        // images and bare URLs inside a label go too).
        edits.push({ start: i, end: open + 1, replacement: "" });
        const tailStart = ctx.bracketMatch[open];
        edits.push({ start: tailStart, end: link.end, replacement: "" });
        skip.set(tailStart, link.end);
        i = open + 1;
        continue;
      }
      // Shortcut reference (`[click]` / `![x]` with a definition
      // elsewhere): unwrap the link, drop the image. Undefined
      // brackets are literal prose and stay.
      const close = ctx.bracketMatch[open];
      if (close > open && close - open <= 501
        && definedRefs.has(normaliseRefLabel(text.slice(open + 1, close)))) {
        if (ch === "!") {
          edits.push({ start: i, end: close + 1, replacement: "" });
          i = close + 1;
        } else {
          edits.push({ start: i, end: open + 1, replacement: "" });
          edits.push({ start: close, end: close + 1, replacement: "" });
          skip.set(close, close + 1);
          i = open + 1;
        }
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "<") {
      const gt = ctx.nextGt[i];
      const next = text[i + 1] ?? "";
      if (gt > i && (ctx.nextLt[i + 1] === -1 || ctx.nextLt[i + 1] > gt) && /[a-zA-Z!?/]/.test(next)) {
        // HTML tag/comment or autolink: the whole bracket goes, text
        // around it stays. (`a < b > c` is prose: space after `<`.)
        // No length cap: padding a tag past a cap kept its destination.
        edits.push({ start: i, end: gt + 1, replacement: "" });
        i = gt + 1;
        continue;
      }
      if (gt > i && gt - i <= 8192 && (ctx.nextLt[i + 1] === -1 || ctx.nextLt[i + 1] > gt) && !/\s/.test(text.slice(i + 1, gt))
        && text.slice(i + 1, gt).includes("@")) {
        edits.push({ start: i, end: gt + 1, replacement: "" }); // email autolink
        i = gt + 1;
        continue;
      }
      if (gt === -1 && /[a-zA-Z/]/.test(next)) {
        // Unterminated tag at the end (`<img src=…`): its attributes
        // must not survive as text a later pass could reassemble.
        edits.push({ start: i, end: text.length, replacement: "" });
        i = text.length;
        continue;
      }
      i += 1;
      continue;
    }

    // Bare URL/email autolink. GFM autolinks after almost any
    // non-letter ("a=https://…", "*https://…*", "x;www.…",
    // "\https://…" — a backslash before a letter escapes nothing),
    // not only after whitespace or an opening bracket, and a bare
    // email address becomes a mailto: link. A preceding letter means
    // the text is one word ("xhttps://…") and renders literally.
    if (i === 0 || !/\p{L}/u.test(text[i - 1])) {
      if (ch === "h" || ch === "H" || ch === "f" || ch === "F" || ch === "w" || ch === "W") {
        const end = bareUrlEnd(text, i);
        if (end > 0) {
          edits.push({ start: i, end, replacement: "" });
          i = end;
          continue;
        }
      }
      if (/[A-Za-z0-9]/.test(ch)
        && (i === 0 || !/[A-Za-z0-9._%+\-@]/.test(text[i - 1]))) {
        const email = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/
          .exec(text.slice(i, i + 320));
        if (email) {
          const end = i + email[0].replace(/[-.]+$/, "").length;
          edits.push({ start: i, end, replacement: "" });
          i = end;
          continue;
        }
      }
    }

    i += 1;
  }
  return applyEdits(text, edits);
}
