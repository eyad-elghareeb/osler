/**
 * Osler rich-text helpers for content authored as a markdown subset.
 *
 * Used by the QBank / Bank / Written engines to render question stems,
 * choices, explanations, and passages. The renderer is intentionally a
 * narrow, safe subset (bold / italic / inline-code / links / line-breaks /
 * GFM tables / inline `![alt](src)` images) so authored content stays
 * trustworthy without pulling the full article markdown pipeline into the quiz
 * bundle. Tables are emitted with the shared `.osler-table` surface, so a table
 * inside a question reads exactly like one inside an article.
 *
 * Images resolve relative to the content pack folder. A bare filename
 * (e.g. `ecg.png`) is looked up in the pack's `images/` subfolder — the
 * location convention for content assets. Absolute URLs, `data:` URIs, and
 * paths starting with `/` are returned untouched.
 */

import { contentFileUrl } from "./content-url";

/** A GFM delimiter row: `|---|:---:|` — at least one dash per cell, and one
 *  or more cells: GFM allows a single-column table (`|---|`), which the full
 *  article pipeline renders, so this subset must too. A bare `---` is a
 *  horizontal rule, not a delimiter row, hence the separate pipe check at the
 *  call site. */
const TABLE_DELIMITER = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;

/** Split one table row into cells, honouring `\|` as a literal pipe. */
function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

/** Read the alignment of each column from the delimiter row. */
function alignments(delimiter: string): ("start" | "center" | "end")[] {
  return splitRow(delimiter).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    return left && right ? "center" : right ? "end" : "start";
  });
}

/** A cell is numeric when it is only digits/spaces with common separators. */
function isNumericCell(value: string): boolean {
  const t = value.trim();
  return t.length > 0 && /^[-+]?[\d.,]+%?$/.test(t);
}

/**
 * Replace GFM table blocks with real `<table>` markup.
 *
 * The input is already HTML-escaped and inline-formatted, so cells can be
 * emitted verbatim without re-escaping. Column count is the header's: a short
 * body row is padded and a long one trimmed, which is what GFM renderers do
 * and what keeps a malformed row from shifting every later column.
 */
export function renderTables(input: string): string {
  if (!input.includes("|")) return input;
  const lines = input.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const header = lines[i];
    const delimiter = lines[i + 1];
    const isTableHead =
      header.includes("|") &&
      !!delimiter &&
      delimiter.includes("|") &&
      delimiter.includes("-") &&
      TABLE_DELIMITER.test(delimiter);
    if (!isTableHead) {
      out.push(header);
      i++;
      continue;
    }
    const headers = splitRow(header);
    const align = alignments(delimiter);
    const rows: string[][] = [];
    let j = i + 2;
    // A body row is any following line with a pipe; a blank line ends the table.
    while (j < lines.length && lines[j].includes("|") && lines[j].trim() !== "") {
      rows.push(splitRow(lines[j]));
      j++;
    }
    const alignAttr = (index: number) => {
      const a = align[index];
      return a && a !== "start" ? ` style="text-align:${a}"` : "";
    };
    const head = headers
      .map((cell, index) => `<th scope="col"${alignAttr(index)}>${cell}</th>`)
      .join("");
    const body = rows
      .map((row) => {
        const cells = headers
          .map((_, index) => {
            const value = row[index] ?? "";
            // tabular figures for figures — a column of numbers aligned on the
            // decimal is the entire point of a data table.
            const numeric = isNumericCell(value) ? ' class="numeric"' : "";
            return `<td${numeric}${alignAttr(index)}>${value}</td>`;
          })
          .join("");
        return `<tr>${cells}</tr>`;
      })
      .join("");
    out.push(
      `<div class="osler-table-scroll"><table class="osler-table"><thead><tr>${head}</tr></thead>${body ? `<tbody>${body}</tbody>` : ""}</table></div>`,
    );
    i = j;
  }
  return out.join("\n");
}

/** Resolve an asset (image) src against a content pack folder. */
export function resolveContentAsset(
  src: string,
  category: string,
  packPath: string,
): string {
  if (!src) return src;
  if (/^(https?:)?\/\//.test(src) || src.startsWith("data:") || src.startsWith("/")) {
    return src;
  }
  // Bare filename → resolve against the pack's images/ subfolder.
  const base = src.includes("/") ? src : `images/${src}`;
  return contentFileUrl(category, `${packPath}${base}`);
}

/** Escape a string for safe use inside a double-quoted HTML attribute. */
function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Block dangerous URL schemes; anything not http(s)/mailto/data:image or relative path is dropped.
 *  Judged on the compact form, like safe-url.ts: the URL parser strips
 *  tabs/newlines anywhere and leading C0 controls, so a control-prefixed
 *  or tab-split javascript: spelling is that scheme wearing a control
 *  character — the anchored scheme test read both as relative paths
 *  and let them through. The original spelling returns (a relative
 *  filename may legitimately carry spaces); only the verdict reads
 *  the compact copy. */
function safeUrl(url: string): string | null {
  const trimmed = url.trim();
  const compact = trimmed.replace(/[\u0000-\u0020\u007f]/g, "");
  if (/^(https?:|mailto:)/i.test(compact)) return trimmed;
  if (/^\/\//i.test(compact)) return trimmed;
  if (/^data:image\/(png|jpeg|jpg|gif|webp|avif|bmp|svg\+xml);/i.test(compact)) return trimmed;
  // Allow relative filenames and paths (not containing an explicit scheme like javascript:)
  if (!/^[a-z0-9+.-]+:/i.test(compact)) return trimmed;
  return null;
}

/**
 * Strip the markup the subset cannot render, for callers that would otherwise
 * show the author's source to a student.
 *
 * The subset has no math and no headings, so an explanation written as
 * `### Dose` plus `$$P_1 = \frac{a}{a+c}$$` comes out with the hashes and the
 * delimiters visible. The full pipeline typesets it; when that pipeline is
 * unavailable this keeps the words and drops the notation marks, which reads as
 * plain text instead of looking broken. TeX bodies stay verbatim — dropping the
 * backslashes would change what the formula says.
 *
 * Fenced code is left alone: there `$$` is literal content, not markup.
 */
function stripUnrenderedMarkup(markdown: string): string {
  const fenced: string[] = [];
  const masked = markdown.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, (block) => {
    fenced.push(block);
    return `\u0000FENCE${fenced.length - 1}\u0000`;
  });
  const stripped = masked
    // $$…$$ display math, and the bracket forms the full renderer lifts to it.
    .replace(/\$\$([\s\S]*?)\$\$/g, (_m, tex: string) => tex.trim())
    .replace(/\\\[([\s\S]*?)\\\]/g, (_m, tex: string) => tex.trim())
    .replace(/\\\(([\s\S]*?)\\\)/g, (_m, tex: string) => tex)
    // Single-$ inline math, only when the span looks like TeX. A bare $ is a
    // currency sign in authored content ("$5 … $10") and stays put.
    .replace(/\$([^$\n]*[\\^_{}][^$\n]*)\$/g, (_m, tex: string) => tex)
    // ATX headings: keep the words, drop the hashes.
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+(.*?)[ \t]*#*[ \t]*$/gm, "$1");
  return stripped.replace(/\u0000FENCE(\d+)\u0000/g, (_m, i: string) => fenced[Number(i)] ?? "");
}

/**
 * bold / italic / inline-code / links / line-breaks. Inline images
 * `![alt](src)` and `<img src="...">` are extracted before escaping so their
 * markup survives, then resolved against the pack folder or direct CDN URLs.
 * The resolved src is attribute-escaped and scheme-checked.
 *
 * `opts.resolveAsset`, when provided, REPLACES `resolveContentAsset` for image
 * sources — it receives the authored `src` (not the resolved URL) and returns
 * the URL to emit. Returning `null` drops the image entirely, which is how a
 * surface with no base for this asset yet (a report preview whose pack has not
 * resolved) says so instead of emitting a broken `<img>`. The admin editors use
 * it to resolve a pack's images against the R2 key they are actually editing (a
 * draft that was never published, or a managed object whose draft assets live
 * under `content/<id>/images/`) instead of the student-facing published URL.
 *
 * `opts.imageSrc`, when provided, rewrites each resolved image URL right
 * before it is attribute-escaped — used by the Anki exporter to map resolved
 * URLs to bare media filenames.
 *
 * `opts.plainFallback`, when true, first strips the markup the subset cannot
 * render (math delimiters, ATX heading hashes) so a surface that uses this as
 * the fallback for the full pipeline shows plain text instead of author source.
 * It is opt-in because the Anki exporter and the admin previews want the
 * authored text untouched.
 */
export function renderRichText(
  text: string,
  category: string,
  packPath: string,
  opts?: {
    imageSrc?: (url: string) => string;
    resolveAsset?: (src: string) => string | null;
    plainFallback?: boolean;
  },
): string {
  const imageSrc = opts?.imageSrc;
  const resolve = opts?.resolveAsset ?? ((src: string) => resolveContentAsset(src, category, packPath));
  if (!text) return "";
  // The IMG/FENCE token sentinels are NUL-wrapped; authored text carrying
  // one (`\u0000IMG0\u0000`) would forge a token and duplicate the rendered
  // image/fence at restore time. Strip forged tokens from the source —
  // only these two shapes, because callers legitimately pass their own
  // NUL tokens (flashcard CLZ) through this renderer.
  text = text.replace(/\u0000(?:IMG|FENCE)\d+\u0000/g, "");
  // Pull inline markdown and HTML images out first so the escaping pass doesn't mangle them.
  const imgTokens: string[] = [];
  let src = (opts?.plainFallback ? stripUnrenderedMarkup(text) : text).replace(
    /!\[([^\]]*)\]\(([^\s)]+)\)/g,
    (_full, alt: string, url: string) => {
      const checked = safeUrl(url);
      if (!checked) return "";
      const resolved = resolve(checked);
      if (!resolved) return "";
      const finalSrc = escapeAttr(imageSrc ? imageSrc(resolved) : resolved);
      const altAttr = escapeAttr(alt ?? "");
      // decoding="async" keeps image decode off the critical path so long
      // question/article bodies don't hitch mid-scroll when images settle.
      imgTokens.push(`<img src="${finalSrc}" alt="${altAttr}" loading="lazy" decoding="async" class="max-h-96 w-auto min-h-24 rounded-lg mx-auto my-2 cursor-zoom-in bg-muted/40">`);
      return `\u0000IMG${imgTokens.length - 1}\u0000`;
    },
  );

  src = src.replace(
    /<img\s+([^>]*?)src=["']([^"']+)["']([^>]*?)\/?>/gi,
    (_full, before: string, url: string, after: string) => {
      const checked = safeUrl(url);
      if (!checked) return "";
      const resolved = resolve(checked);
      if (!resolved) return "";
      const finalSrc = escapeAttr(imageSrc ? imageSrc(resolved) : resolved);
      const altMatch = `${before} ${after}`.match(/alt=["']([^"']*)["']/i);
      const altAttr = escapeAttr(altMatch ? altMatch[1] : "");
      imgTokens.push(`<img src="${finalSrc}" alt="${altAttr}" loading="lazy" decoding="async" class="max-h-96 w-auto min-h-24 rounded-lg mx-auto my-2 cursor-zoom-in bg-muted/40">`);
      return `\u0000IMG${imgTokens.length - 1}\u0000`;
    },
  );

  let h = src
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  // Inline code (before other inline rules so its content isn't re-processed).
  h = h.replace(/`([^`]+)`/g, "<code>$1</code>");
  // Bold, then italic.
  h = h.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  h = h.replace(/(^|[^*])\*(?!\*)([^*]+?)\*(?!\*)/g, "$1<em>$2</em>");
  // Markdown links [label](url). The escaped text can't contain raw quotes,
  // but the URL itself is still scheme-checked before being href'd.
  h = h.replace(
    /\[([^\]]+)\]\((https?:&#47;&#47;[^\s)]+|https?:\/\/[^\s)]+)\)/g,
    (_m, label: string, url: string) => {
      // The text was HTML-escaped above, so a plain "https://" may have
      // survived verbatim; entity-encoded slashes come from authored input.
      // split/join on purpose: String.replaceAll is missing on iOS 12 and
      // this runs in the render path of every markdown card.
      const candidate = url.split("&#47;").join("/");
      return safeUrl(candidate)
        ? `<a href="${escapeAttr(candidate)}" target="_blank" rel="noopener noreferrer nofollow">${label}</a>`
        : label;
    },
  );
  // GFM tables, before newlines become <br>: a pipe-delimited question stem is
  // otherwise shown as raw text with pipes and dashes. Runs on the already-
  // escaped + inline-formatted string, so cells keep their bold/italic/links.
  h = renderTables(h);
  // A lone trailing backslash is a line-continuation artifact from authored
  // sources (PDF/OCR extraction). It is invisible in markdown and reads as a
  // stray glyph in the rendered question, so drop it at a line end.
  h = h.replace(/\\\n/g, "\n");
  h = h.replace(/\n/g, "<br>");
  // Restore the image tokens.
  h = h.replace(/\u0000IMG(\d+)\u0000/g, (_m, i: string) => imgTokens[Number(i)] ?? "");
  return h;
}
