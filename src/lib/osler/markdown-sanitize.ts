/**
 * Neutralise dangerous link schemes in authored markdown before it reaches a
 * Markdown → DOM pipeline. The rehype article pipeline has its own protocol
 * allowlist, but Milkdown/Crepe parses raw markdown directly, so the same
 * guard has to run on that path too.
 */
const DANGEROUS_SCHEME = /^(?:javascript|data|vbscript|file):/i;

/** Decode numeric/named entities and drop control characters an author could
 *  hide a scheme behind (e.g. `jav&#x61;script:` or `java\tscript:`). */
function normaliseTarget(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&Tab;/gi, "\u0009")
    .replace(/&NewLine;/gi, "\u000a")
    .replace(/&colon;/gi, ":")
    .replace(/&sol;/gi, "/")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .replace(/^<|>$/g, "")
    .trim();
}

function isDangerous(raw: string, allowImageData = false): boolean {
  const target = normaliseTarget(raw);
  if (allowImageData && /^data:image\//i.test(target)) return false;
  return DANGEROUS_SCHEME.test(target);
}

/** Markdown inline links/images: `[label](target)` and `[label](<target>)`. */
function sanitizeInlineLinks(markdown: string): string {
  return markdown.replace(/(\!?\[[^\]]*\]\(\s*)([^)]+)(\s*\))/g,
    (full, head: string, targetAndTitle: string, tail: string) => {
      const isImage = head.startsWith("![");
      const target = targetAndTitle.trim().split(/\s+/)[0] ?? "";
      return isDangerous(target, isImage) ? `${head}#${tail}` : full;
    },
  );
}

/** Reference-style definitions: `[label]: javascript:…`. */
function sanitizeReferenceDefinitions(markdown: string): string {
  return markdown.replace(/^(\s*\[[^\]]+\]:[ \t]*)(\S[^\s]*)/gm,
    (full, head: string, target: string) => isDangerous(target) ? `${head}#` : full,
  );
}

/** Autolinks: `<javascript:alert(1)>`. */
function sanitizeAutolinks(markdown: string): string {
  return markdown.replace(/<([a-zA-Z][a-zA-Z0-9+.-]*:)[^\s>]*>/g,
    (full, scheme: string) => DANGEROUS_SCHEME.test(scheme) ? "<#>" : full,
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
      const bracket = src.lastIndexOf("[", offset - 1);
      const isImage = bracket >= 0 && src[bracket - 1] === "!";
      return isDangerous(target, isImage) ? `${open}#` : full;
    });
}
