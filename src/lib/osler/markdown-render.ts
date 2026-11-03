/**
 * Full-GFM markdown rendering for question content.
 *
 * `richtext.ts` renders a deliberately small, synchronous subset so a question
 * stem can be painted on the first frame with no pipeline in the bundle. That
 * subset is fast but it is hand-rolled, and hand-rolled means "tables work" is
 * the only thing fixed — strikethrough, autolinks, nested lists, task lists,
 * blockquotes and escaping edge cases stay unhandled.
 *
 * So this module runs the SAME unified pipeline the article renderer uses
 * (remark-parse → remark-gfm → remark-rehype → rehype-raw → rehype-sanitize →
 * rehype-stringify), which means a table in a question is parsed by exactly the
 * code that parses a table in an article. The pipeline is dynamically imported,
 * so it stays out of the initial bundle and is fetched only when a question
 * actually needs it, and results are cached per text so scrolling back to a
 * question is free.
 *
 * Consumers render the synchronous subset first and swap in this result, so
 * there is never an empty frame while the pipeline loads.
 */

import { resolveContentAsset, renderRichText } from "./richtext";

interface Pipeline {
  unified: (typeof import("unified"))["unified"];
  remarkParse: unknown;
  remarkGfm: unknown;
  remarkRehype: unknown;
  rehypeRaw: unknown;
  rehypeSanitize: unknown;
  rehypeStringify: unknown;
  defaultSchema: Record<string, unknown>;
}

let pipelinePromise: Promise<Pipeline> | null = null;

function loadPipeline(): Promise<Pipeline> {
  pipelinePromise ??= (async (): Promise<Pipeline> => {
    const [
      { unified },
      { default: remarkParse },
      { default: remarkGfm },
      { default: remarkRehype },
      { default: rehypeRaw },
      sanitizeMod,
      { default: rehypeStringify },
    ] = await Promise.all([
      import("unified"),
      import("remark-parse"),
      import("remark-gfm"),
      import("remark-rehype"),
      import("rehype-raw"),
      import("rehype-sanitize"),
      import("rehype-stringify"),
    ]);
    return {
      unified,
      remarkParse,
      remarkGfm,
      remarkRehype,
      rehypeRaw,
      rehypeSanitize: sanitizeMod.default,
      rehypeStringify,
      defaultSchema: sanitizeMod.defaultSchema as Record<string, unknown>,
    };
  })();
  return pipelinePromise;
}

/**
 * Sanitize schema: the defaults plus what GFM tables need. Without the `align`
 * attribute a column's `:---:` alignment is parsed and then stripped, which is
 * how a right-aligned numeric column silently becomes left-aligned.
 */
function schemaFor(base: Record<string, unknown>): Record<string, unknown> {
  const attributes = (base.attributes ?? {}) as Record<string, unknown>;
  return {
    ...base,
    attributes: {
      ...attributes,
      th: [...((attributes.th as string[]) ?? []), "style", "align"],
      td: [...((attributes.td as string[]) ?? []), "style", "align"],
      img: [...((attributes.img as string[]) ?? []), "loading", "decoding"],
    },
    tagNames: [
      ...((base.tagNames as string[]) ?? []),
      "table",
      "thead",
      "tbody",
      "tfoot",
      "tr",
      "th",
      "td",
      "caption",
      "colgroup",
      "col",
      "del",
      "input",
    ],
    protocols: { ...(base.protocols as Record<string, string[]>), src: ["http", "https", "mailto"] },
  };
}

/**
 * Bounded cache. A session touches maybe dozens of distinct question stems, and
 * an unbounded map would retain every string ever rendered — on a device that
 * has already scrolled a few thousand questions.
 */
const CACHE_LIMIT = 300;
const cache = new Map<string, string>();

function escapeAttributeValue(value: string, quote: string): string {
  const escapedQuote = quote === "\"" ? /\"/g : /'/g;
  return value.replace(/&/g, "&amp;").replace(escapedQuote, quote === "\"" ? "&quot;" : "&#39;");
}

/** Absolute / data URLs pass through; a bare filename resolves in the pack's images/ folder. */
function resolveImage(src: string, category: string, packPath: string): string | null {
  const resolved = resolveContentAsset(src, category, packPath);
  return resolved || null;
}

/**
 * Render markdown to sanitized HTML with full GFM support.
 *
 * Returns the synchronous subset's HTML unchanged when the pipeline fails, so a
 * missing plugin can never leave a question blank.
 *
 * The serialize step emits a `\n` after every block element; call sites must
 * not render question HTML inside a `white-space: pre-wrap` container or those
 * newlines show as extra empty lines between sections (the explanation card
 * once did exactly that — double spacing on every paragraph boundary).
 */
export async function renderFullMarkdown(
  markdown: string,
  category: string,
  packPath: string,
): Promise<string> {
  const fallback = renderRichText(markdown, category, packPath);
  if (!markdown.trim()) return fallback;
  const key = JSON.stringify([category, packPath, markdown]);
  const cached = cache.get(key);
  if (cached !== undefined) {
    // Refresh LRU position.
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  try {
    const p = await loadPipeline();
    // Images are rewritten on the markdown side before parsing, which keeps the
    // resolver in one place (richtext) instead of duplicating the pack-relative
    // rules inside a rehype plugin.
    const prepared = markdown.replace(
      /!\[([^\]]*)\]\(([^\s)]+)\)/g,
      (full, alt: string, url: string) => {
        const resolved = resolveImage(url, category, packPath);
        return resolved ? `![${alt}](${resolved})` : "";
      },
    ).replace(
      /<img\b([^>]*?)\bsrc=(["'])([^"']+)\2([^>]*)>/gi,
      (_full, before: string, quote: string, url: string, after: string) => {
        const resolved = resolveImage(url, category, packPath);
        return resolved ? `<img${before}src=${quote}${escapeAttributeValue(resolved, quote)}${quote}${after}>` : "";
      },
    );
    const file = await p.unified()
      .use(p.remarkParse as never)
      .use(p.remarkGfm as never)
      .use(p.remarkRehype as never, { allowDangerousHtml: true })
      .use(p.rehypeRaw as never)
      .use(p.rehypeSanitize as never, schemaFor(p.defaultSchema))
      .use(p.rehypeStringify as never)
      .process(prepared);
    const html = String(file);
    cache.set(key, html);
    if (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return html;
  } catch {
    // Never let a renderer failure blank a question.
    return fallback;
  }
}
