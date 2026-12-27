/**
 * Neutralise dangerous link schemes in authored markdown before it reaches a
 * Markdown → DOM pipeline. The rehype article pipeline has its own protocol
 * allowlist, but Milkdown/Crepe parses raw markdown directly, so the same
 * guard has to run on that path too.
 */
const DANGEROUS_SCHEME = /^(?:javascript|data|vbscript|file):/i;

function entity(match: string, codePoint: number): string {
  // A malformed article must never throw during render.
  return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10FFFF
    ? String.fromCodePoint(codePoint)
    : match;
}

/** Decode entities/backslashes and drop control characters an author could
 *  hide a scheme behind (e.g. `jav&#x61;script:` or `java\tscript:`). */
function normaliseTarget(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);/gi, (m, hex: string) => entity(m, parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (m, dec: string) => entity(m, Number(dec)))
    .replace(/&Tab;/gi, "\u0009")
    .replace(/&NewLine;/gi, "\u000a")
    .replace(/&colon;/gi, ":")
    .replace(/&sol;/gi, "/")
    // CommonMark unescapes `\:` before interpreting a link destination.
    .replace(/\\([\\`*_{}[\]()#+\-.!>:])/g, "$1")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .replace(/^<|>$/g, "")
    .trim();
}

/** The destination (not an optional title) of an inline-link payload. */
function firstTarget(raw: string): string {
  return normaliseTarget(raw).split(/\s+/)[0] ?? "";
}

function isDangerous(raw: string, allowImageData = false): boolean {
  const target = normaliseTarget(raw);
  if (allowImageData && /^data:image\//i.test(target)) return false;
  return DANGEROUS_SCHEME.test(target);
}

/** Markdown inline links/images: `[label](target)` and `[label](<target>)`. */
function sanitizeInlineLinks(markdown: string): string {
  // Images first, with the data:image exemption. Then ordinary links, whose
  // regex must not start at the `[` of an `![` or a wrapped image's data URI
  // would be judged as a link target.
  const images = markdown.replace(/(\!?\[[^\]]*\]\(\s*)([^)]+)(\s*\))/g,
    (full, head: string, targetAndTitle: string, tail: string) => {
      // Plain `![alt](` starts with `!`; a nested `[![img](` contributes a
      // leading `[` instead — accept both shapes before sparing data: URIs.
      const open = head.lastIndexOf("[");
      const isImage = head.startsWith("![") || (open > 0 && head[open - 1] === "!");
      return isDangerous(firstTarget(targetAndTitle), isImage) ? `${head}#${tail}` : full;
    },
  );
  return images.replace(/(?<!!)(\[[^\]]*\]\(\s*)([^)]+)(\s*\))/g,
    (full, head: string, targetAndTitle: string, tail: string) => {
      const open = head.lastIndexOf("[");
      // A nested image was already vetted by the image pass; its link wrapper
      // is checked by the final sweep instead.
      if (open > 0 && head[open - 1] === "!") return full;
      return isDangerous(firstTarget(targetAndTitle)) ? `${head}#${tail}` : full;
    },
  );
}

/** Reference-style definitions: `[label]: javascript:…`. CommonMark
 *  also lets the destination sit on the next line (`[label]:\n  javascript:…`),
 *  which the same-line shape alone left intact. */
function sanitizeReferenceDefinitions(markdown: string): string {
  return markdown.replace(/^(\s*\[[^\]]+\]:[ \t]*(?:\r?\n[ \t]*)?)(\S[^\s]*)/gm,
    (full, head: string, target: string) => isDangerous(target) ? `${head}#` : full,
  );
}

/** Autolinks: `<javascript:alert(1)>` — including entity-obfuscated schemes. */
function sanitizeAutolinks(markdown: string): string {
  return markdown.replace(/<([^\s>]+)>/g,
    (full, target: string) => isDangerous(target) ? "<#>" : full,
  );
}

/** Raw anchor tags occasionally present in imported articles. */
function sanitizeAnchorTags(markdown: string): string {
  return markdown.replace(/(<a\b[^>]*?\bhref\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/gi,
    (full, head: string, value: string) => {
      const href = value.replace(/^["']|["']$/g, "");
      return isDangerous(href) ? `${head}"#"` : full;
    },
  );
}

/** Safe to call on any markdown string; normal links, relative paths and
 *  image data URIs are left untouched. */
export function sanitizeMarkdownLinks(markdown: string): string {
  let result = sanitizeInlineLinks(markdown);
  result = sanitizeReferenceDefinitions(result);
  result = sanitizeAutolinks(result);
  result = sanitizeAnchorTags(result);
  // A link wrapping an image, e.g. `[![img](https://x)](javascript:…)`,
  // swallows the inner `](` in the first pass — sweep the closing syntax once
  // more so the outer target is still checked.
  return result.replace(/(\]\(\s*)([^\s)]+)/g,
    (full, open: string, target: string, offset: number, src: string) => {
      // Walk back with bracket-depth balancing: for a link wrapping an image
      // the nearest `[` is the INNER image's, which must not grant the outer
      // link a data: exemption.
      let depth = 0;
      let isImage = false;
      for (let i = offset - 1; i >= 0; i--) {
        if (src[i] === "]") depth++;
        else if (src[i] === "[") {
          if (depth === 0) { isImage = src[i - 1] === "!"; break; }
          depth--;
        }
      }
      return isDangerous(target, isImage) ? `${open}#` : full;
    });
}
