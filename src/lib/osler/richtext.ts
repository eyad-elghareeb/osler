/**
 * Osler rich-text helpers for content authored as a markdown subset.
 *
 * Used by the QBank / Bank / Written engines to render question stems,
 * choices, explanations, and passages. The renderer is intentionally a
 * narrow, safe subset (bold / italic / inline-code / links / line-breaks /
 * inline `![alt](src)` images) so authored content stays trustworthy
 * without pulling the full article markdown pipeline into the quiz bundle.
 *
 * Images resolve relative to the content pack folder. A bare filename
 * (e.g. `ecg.png`) is looked up in the pack's `images/` subfolder — the
 * location convention for content assets. Absolute URLs, `data:` URIs, and
 * paths starting with `/` are returned untouched.
 */

import { contentFileUrl } from "./content-url";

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

/** Block dangerous URL schemes; anything not http(s)/mailto/data:image or relative path is dropped. */
function safeUrl(url: string): string | null {
  const trimmed = url.trim();
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  if (/^\/\//i.test(trimmed)) return trimmed;
  if (/^data:image\/(png|jpeg|jpg|gif|webp|avif|bmp|svg\+xml);/i.test(trimmed)) return trimmed;
  // Allow relative filenames and paths (not containing an explicit scheme like javascript:)
  if (!/^[a-z0-9+.-]+:/i.test(trimmed)) return trimmed;
  return null;
}

/**
 * Render a small, safe markdown subset to HTML. Escapes first, then applies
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
 */
export function renderRichText(
  text: string,
  category: string,
  packPath: string,
  opts?: { imageSrc?: (url: string) => string; resolveAsset?: (src: string) => string | null },
): string {
  const imageSrc = opts?.imageSrc;
  const resolve = opts?.resolveAsset ?? ((src: string) => resolveContentAsset(src, category, packPath));
  if (!text) return "";
  // Pull inline markdown and HTML images out first so the escaping pass doesn't mangle them.
  const imgTokens: string[] = [];
  let src = text.replace(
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
  h = h.replace(/\n/g, "<br>");
  // Restore the image tokens.
  h = h.replace(/\u0000IMG(\d+)\u0000/g, (_m, i: string) => imgTokens[Number(i)] ?? "");
  return h;
}
