/**
 * Neutralise dangerous link schemes in authored markdown before it reaches a
 * Markdown → DOM pipeline. The rehype article pipeline has its own protocol
 * allowlist, but Milkdown/Crepe parses raw markdown directly, so the same
 * guard has to run on that path too.
 */
const DANGEROUS_SCHEME = /^(?:javascript|data|vbscript|file):/i;

/** Markdown inline links: `[label](target)` and `[label](<target>)`. */
function sanitizeInlineLinks(markdown: string): string {
  return markdown.replace(/(\[[^\]]*\]\(\s*)(<?)([^)>\s]+)(>?)(\s*"[^"]*")?(\s*\))/g,
    (_full, head: string, open: string, target: string, close: string, title: string | undefined, tail: string) =>
      DANGEROUS_SCHEME.test(target.replace(/^<|>$/g, ""))
        ? `${head}${open}#${close}${title ?? ""}${tail}`
        : _full,
  );
}

/** Raw anchor tags occasionally present in imported articles. */
function sanitizeAnchorTags(markdown: string): string {
  return markdown.replace(/(<a\b[^>]*?\bhref\s*=\s*)(["'])([^"']*)\2/gi,
    (_full, head: string, quote: string, href: string) =>
      DANGEROUS_SCHEME.test(href.trim()) ? `${head}${quote}#${quote}` : _full,
  );
}

/** Safe to call on any markdown string; images and code fences are untouched. */
export function sanitizeMarkdownLinks(markdown: string): string {
  return sanitizeAnchorTags(sanitizeInlineLinks(markdown));
}
