import type { Plugin } from "unified";
import { CALLOUT_DEFAULT_TITLES, parseCalloutMarker } from "./callouts";
import { loadCategoryTree, fetchWithLocalFallback } from "./content";
import { contentFileUrl, localContentUrl, cacheBust } from "./content-url";
import { loadConfig } from "./config";
import { currentContentVersion } from "./content-version";
import { withMediaToken } from "./media-token";
import { authoredHtmlScrubber } from "./css-scrub";
import type { ContentTreeNode, ContentLang } from "./types";

/**
 * Bounded cache of fully parsed articles by content-version + path. Opening
 * an article otherwise re-runs the whole unified pipeline (remark-gfm +
 * sanitize) on the main thread every time — a visible hitch on long reads
 * and on every revisit. The version stamp in the key retires entries
 * automatically whenever content is published; the Map evicts oldest-first
 * past the cap.
 */
const ARTICLE_HTML_CACHE_MAX = 25;
const articleHtmlCache = new Map<string, Article>();

function articleCacheKey(filePath: string): string {
  try {
    return `${currentContentVersion() ?? ""}::${filePath}`;
  } catch {
    return filePath;
  }
}

function cacheParsedArticle(key: string, article: Article): Article {
  articleHtmlCache.set(key, article);
  if (articleHtmlCache.size > ARTICLE_HTML_CACHE_MAX) {
    const oldest = articleHtmlCache.keys().next();
    if (!oldest.done) articleHtmlCache.delete(oldest.value);
  }
  return article;
}

/** Base URL for library article files. */
function libraryBaseUrl(): string {
  return contentFileUrl("library", "");
}

/** Final URL for one library file: the base plus the path, cache-busted where
 *  the caller wants it, and carrying the content credential.
 *
 *  The credential goes on HERE, after concatenation, and that is the whole
 *  point: a directory base must not carry a query (the caller appends the path
 *  to it), so `libraryBaseUrl()` returns a bare prefix. Everything that ends up
 *  in a `<PdfViewer url>`, an EPUB open, or an `<a href>` download goes through
 *  this function — pdf.js and the book reader fetch the URL with no headers, so
 *  a URL without a credential is a 401 on every cloud instance. */
function libraryFileUrl(filePath: string, opts?: { bust?: boolean }): string {
  const url = `${libraryBaseUrl()}${filePath}`;
  return withMediaToken(opts?.bust ? cacheBust(url) : url);
}

export type ArticleContentType = "md" | "pdf" | "html" | "epub";

/**
 * Resolve an image src used inside a library article against the article's
 * own folder. Mirrors the QBank/Flashcard convention: bare filenames and
 * `images/<name>` are looked up in the `<articleDir>/images/` subfolder next
 * to the `.md` file; absolute URLs, `data:` URIs, and `/`-rooted paths are
 * returned untouched.
 *
 * The result is percent-encoded: the Milkdown reader rewrites `![alt](src)`
 * destinations BEFORE markdown parsing, and a raw space (e.g. the
 * "ENT E-book/" folder) makes the destination invalid so the raw syntax
 * renders as text. encodeURI keeps `://`, `/`, `?`, `&`, `=` intact while
 * escaping spaces to `%20`, which browsers, the Worker (decodeURIComponent),
 * and static hosts all resolve back to the R2 key.
 */
export function resolveArticleAsset(src: string, articleDir: string): string {
  if (!src) return src;
  if (/^(https?:)?\/\//.test(src) || src.startsWith("data:") || src.startsWith("/")) {
    return src;
  }
  const base = src.includes("/") ? src : `images/${src}`;
  return encodeURI(withMediaToken(cacheBust(`${libraryBaseUrl()}${articleDir}${base}`)));
}

/** Directory part of an article file path ("" when root-level). */
export function articleDirOf(filePath: string): string {
  return filePath.includes("/")
    ? filePath.slice(0, filePath.lastIndexOf("/") + 1)
    : "";
}

export interface ArticleMeta {
  /** Relative file path from library root (e.g. "cardiology/ischemic-syndrome/stemi.md") */
  file: string;
  /** Extracted from frontmatter (md) or filename */
  title: string;
  specialty?: string;
  system?: string;
  readTimeMin?: number;
  tags?: string[];
  /** Language the article body is authored in. `en` if not specified. */
  lang?: ContentLang;
  /** Content type. Defaults to "md". */
  contentType?: ArticleContentType;
}

/**
 * Sidecar metadata stored NEXT TO the article file as
 * `<basename>.meta.json` — lets the admin editor manage metadata through
 * form fields without ever touching the .md body (frontmatter conflicts
 * with the WYSIWYG editor). When present, sidecar fields override
 * frontmatter.
 */
export interface ArticleSidecarMeta {
  title?: string;
  specialty?: string;
  system?: string;
  readTimeMin?: number;
  tags?: string[];
  lang?: ContentLang;
}

/** R2/URL path of an article's sidecar meta file. */
export function articleSidecarPathFor(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  const dir = slash >= 0 ? filePath.slice(0, slash + 1) : "";
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath;
  const dot = base.lastIndexOf(".");
  return `${dir}${dot > 0 ? base.slice(0, dot) : base}.meta.json`;
}

// Negative-cached sidecar lookups — most articles have no sidecar yet and
// we don't want every listAllArticles() run to re-request the same 404s.
const sidecarCache = new Map<string, ArticleSidecarMeta | null>();

async function fetchSidecarMeta(filePath: string): Promise<ArticleSidecarMeta | null> {
  const sidePath = articleSidecarPathFor(filePath);
  if (sidecarCache.has(sidePath)) return sidecarCache.get(sidePath)!;
  let result: ArticleSidecarMeta | null = null;
  try {
    // Cloud instances read the Worker copy (the admin writes sidecars there;
    // there is no bundled content, so a local probe only produces a 404 that
    // Chrome logs even when caught). Self-hosted instances without a Worker
    // resolve both URLs to the same local file and skip the duplicate. Either
    // way a missing sidecar costs at most one logged 404.
    const remoteUrl = contentFileUrl("library", sidePath);
    const localUrl = localContentUrl("library", sidePath);
    const orderedUrls =
      remoteUrl !== localUrl ? [remoteUrl, localUrl] : [localUrl];
    let res: Response | null = null;
    for (const url of orderedUrls) {
      let r: Response;
      try {
        r = await fetch(url);
      } catch {
        // Offline/DNS — the other source may still answer (SW cache).
        continue;
      }
      // A 404 is authoritative: the source of truth has no sidecar, so don't
      // probe the fallback just to log a second 404 for the same file.
      if (r.ok || r.status === 404) {
        if (r.ok) res = r;
        break;
      }
      // Any other status (5xx, …) — fall through to the next source.
    }
    if (res?.ok) {
      const parsed = JSON.parse(await res.text());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        result = parsed as ArticleSidecarMeta;
      }
    }
  } catch {}
  sidecarCache.set(sidePath, result);
  return result;
}

/** Merge sidecar fields over frontmatter-derived meta (sidecar wins). */
function applySidecarMeta(meta: ArticleMeta, side: ArticleSidecarMeta | null): void {
  if (!side) return;
  if (typeof side.title === "string" && side.title.trim()) meta.title = side.title.trim();
  if (typeof side.specialty === "string" && side.specialty.trim()) meta.specialty = side.specialty.trim();
  if (typeof side.system === "string" && side.system.trim()) meta.system = side.system.trim();
  if (Number.isFinite(side.readTimeMin) && (side.readTimeMin as number) > 0) meta.readTimeMin = Number(side.readTimeMin);
  if (Array.isArray(side.tags)) meta.tags = side.tags.map(String).filter(Boolean);
  if (side.lang === "ar" || side.lang === "en") meta.lang = side.lang;
}

/** Invalidate cached sidecar lookups (called after admin edits). */
export function clearSidecarCache(sidePath?: string): void {
  if (sidePath) sidecarCache.delete(sidePath);
  else sidecarCache.clear();
}

/** Invalidate all library article caches. */
export function clearArticlesCache(): void {
  treeCache = null;
  leafArticleCache = null;
  listAllArticlesPending = null;
  articlesCacheGeneration += 1;
  sidecarCache.clear();
  articleHtmlCache.clear();
}

export interface Article extends ArticleMeta {
  content: string;
  html: string;
  /** Full URL to the raw file (used for PDF/HTML iframes). */
  fileUrl?: string;
}

let treeCache: ContentTreeNode[] | null = null;
let leafArticleCache: Map<string, ArticleMeta[]> | null = null;
/** In-flight `listAllArticles()` walk, shared so concurrent callers await one
 *  download pass instead of each starting their own. */
let listAllArticlesPending: Promise<ArticleMeta[]> | null = null;
/** Bumped on every cache invalidation. A walk that started before a publish must
 *  not repopulate the cache with pre-publish metadata after the clear — clearing
 *  the promise reference alone does not stop the walk from assigning on finish. */
let articlesCacheGeneration = 0;

function parseFrontmatter(md: string): { meta: Record<string, unknown>; body: string } {
  const lines = md.split("\n");
  if (lines[0]?.trim() !== "---") return { meta: {}, body: md };

  let end = 1;
  while (end < lines.length && lines[end]?.trim() !== "---") end++;

  const fm: Record<string, unknown> = {};
  let lastKey = "";

  for (let i = 1; i < end; i++) {
    const line = lines[i];
    const kvMatch = line.match(/^(\w+):\s*(.*)/);
    if (kvMatch) {
      lastKey = kvMatch[1];
      const val = kvMatch[2].trim();
      if (val) {
        fm[lastKey] = val;
      } else {
        fm[lastKey] = [];
      }
    } else if (lastKey && line.match(/^\s+-\s+/)) {
      const item = line.replace(/^\s+-\s+/, "").trim();
      if (Array.isArray(fm[lastKey])) {
        (fm[lastKey] as string[]).push(item);
      }
    }
  }

  const body = lines.slice(end + 1).join("\n").trim();
  return { meta: fm, body };
}

/**
 * Remark plugin: upgrades Obsidian-style callout blockquotes
 * (`> [!warning] Title`) into styled `<blockquote class="osler-callout
 * osler-callout--warning" data-callout="warning">` elements with a title
 * paragraph. The marker line is stripped from the body; when no custom
 * title is given, the type's default label (CALLOUT_DEFAULT_TITLES) is
 * used. Blockquotes that don't carry a marker pass through untouched.
 */
const remarkCallouts: Plugin<[]> = () => (tree: any) => {
  function titleParagraph(text: string) {
    return {
      type: "paragraph",
      data: { hProperties: { className: ["osler-callout-title"] } },
      children: [{ type: "text", value: text }],
    };
  }

  function transformCallout(node: any): void {
    const first = node.children?.[0];
    if (!first || first.type !== "paragraph") return;
    const textNode = first.children?.[0];
    if (!textNode || textNode.type !== "text") return;

    const [firstLine, ...restLines] = String(textNode.value).split("\n");
    const parsed = parseCalloutMarker(firstLine);
    if (!parsed) return;

    const title = parsed.title ?? CALLOUT_DEFAULT_TITLES[parsed.type] ?? parsed.type;
    const remainder = restLines.join("\n").trim();

    if (!remainder) {
      // The marker was the paragraph's first line and nothing followed it.
      if (first.children.length > 1) {
        // Inline siblings continue the paragraph — drop only the marker text.
        first.children = [titleParagraph(title), ...first.children.slice(1)];
      } else {
        node.children = [titleParagraph(title), ...node.children.slice(1)];
      }
    } else {
      textNode.value = remainder;
      node.children = [titleParagraph(title), ...node.children];
    }

    node.data = {
      ...node.data,
      hName: "blockquote",
      hProperties: {
        ...(node.data?.hProperties ?? {}),
        className: ["osler-callout", `osler-callout--${parsed.type}`],
        "data-callout": parsed.type,
      },
    };
  }

  function walk(node: any): void {
    if (node.type === "blockquote") transformCallout(node);
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child);
    }
  }
  walk(tree);
};

/**
 * Rehype plugin: converts ```mermaid fenced blocks into
 * <div class="osler-mermaid" data-diagram="…encoded…"> placeholders.
 * The client-side renderer picks these up after hydration.
 */
const rehypeMermaid: Plugin<[]> = () => (tree: any) => {
  function walk(node: any, parent: any, index: number) {
    if (
      node.type === "element" &&
      node.tagName === "pre" &&
      parent !== null
    ) {
      const code = node.children?.find(
        (c: any) => c.type === "element" && c.tagName === "code"
      );
      if (code) {
        const cls: string[] = (code.properties?.className as string[]) ?? [];
        if (cls.some((c) => c === "language-mermaid")) {
          const text: string = code.children
            .filter((c: any) => c.type === "text")
            .map((c: any) => c.value as string)
            .join("");
          parent.children[index] = {
            type: "element",
            tagName: "div",
            properties: {
              className: ["osler-mermaid"],
              "data-diagram": encodeURIComponent(text),
            },
            children: [],
          };
          return; // don't recurse into replaced node
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) {
        walk(node.children[i], node, i);
      }
    }
  }
  walk(tree, null, 0);
};

/**
 * Rehype plugin: rewrite image `src` attributes so relative references
 * resolve against the article's own folder (where its `images/` subfolder
 * lives). Absolute URLs, `data:` URIs, and `/`-rooted paths pass through.
 */
const rehypeArticleImages: Plugin<[string]> = (articleDir: string) => (tree: any) => {
  function walk(node: any) {
    if (
      node.type === "element" &&
      node.tagName === "img" &&
      node.properties?.src
    ) {
      node.properties.src = resolveArticleAsset(node.properties.src, articleDir);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child);
    }
  }
  walk(tree);
};

/**
 * Lazy markdown pipeline — unified/remark/rehype weigh ~200KB minified and
 * are needed only when an article body actually renders to HTML. Every route
 * imports this module transitively (via content.ts), so a static import
 * would tax login/dashboard first paint for a feature used only when
 * opening an article. The dynamic imports below split the pipeline into a
 * separate chunk fetched on first render; concurrent renders share one
 * in-flight load via the cached promise.
 */
interface MarkdownPipeline {
  unified: (typeof import("unified"))["unified"];
  remarkParse: any;
  remarkGfm: any;
  remarkRehype: any;
  rehypeRaw: any;
  rehypeSanitize: any;
  rehypeStringify: any;
  defaultSchema: any;
}

let pipelinePromise: Promise<MarkdownPipeline> | null = null;

function loadMarkdownPipeline(): Promise<MarkdownPipeline> {
  pipelinePromise ??= (async (): Promise<MarkdownPipeline> => {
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
      defaultSchema: sanitizeMod.defaultSchema,
    };
  })();
  return pipelinePromise;
}

/**
 * Sanitizer schema: extends GitHub's default with everything the article
 * pipeline actually renders — GFM tables/strikethrough/tasklists, code
 * attributes used by syntax highlighting, and the mermaid placeholder div
 * produced by rehypeMermaid (its data-diagram payload is re-encoded text,
 * decoded only for diagram rendering, never injected as HTML). Raw HTML in
 * authored content is parsed by rehypeRaw but every tag not listed here and
 * every on* / javascript: URL is dropped before it can reach the DOM.
 *
 * Built from the lazily loaded defaultSchema on first render (see above).
 */
let sanitizeSchema: any = null;

function getSanitizeSchema(defaultSchema: any): any {
  sanitizeSchema ??= {
    ...defaultSchema,
    tagNames: [
      ...(defaultSchema.tagNames ?? []),
      "div",
      "figure",
      "figcaption",
      "details",
      "summary",
      "video",
      "audio",
      "source",
      "iframe",
    ],
    attributes: {
      ...defaultSchema.attributes,
      "*": [...(defaultSchema.attributes?.["*"] ?? []), "className", "dir", "lang"],
      // hast-util-sanitize only honours `data*` wildcards for data attributes,
      // not individually named ones.
      div: ["className", "data-diagram", "data*"],
      // Security attributes are OWNED by the Milkdown node view — never let
      // authored HTML dictate sandbox/allow/allowfullscreen, even in the
      // secondary (PDF/highlight) pipeline.
      iframe: ["src", "title", "width", "height", "data-preset"],
      blockquote: ["className", "data-callout"],
      span: ["className"],
      code: [...(defaultSchema.attributes?.code ?? []), "className"],
      th: ["style", "align"],
      td: ["style", "align"],
      video: ["src", "controls", "poster", "width", "height", "preload"],
      audio: ["src", "controls"],
      source: ["src", "type"],
      img: [...(defaultSchema.attributes?.img ?? []), "loading", "decoding"],
    },
    protocols: { ...defaultSchema.protocols, src: ["http", "https", "mailto"] },
  };
  return sanitizeSchema;
}

async function mdToHtml(md: string, articleDir: string): Promise<string> {
  const p = await loadMarkdownPipeline();
  const result = await p.unified()
    .use(p.remarkParse)
    .use(p.remarkGfm)
    .use(remarkCallouts)
    .use(p.remarkRehype, { allowDangerousHtml: true })
    .use(p.rehypeRaw)
    .use(p.rehypeSanitize, getSanitizeSchema(p.defaultSchema))
    // Cell styles are value-scrubbed and authored iframes pinned to the
    // authored-frame sandbox in the serialized HTML itself (css-scrub.ts) —
    // this pipeline had neither, so a cell could carry position:fixed and a
    // frame could carry a bare same-origin src into any injecting surface.
    .use(authoredHtmlScrubber as never)
    .use(rehypeMermaid)
    .use(rehypeArticleImages, articleDir)
    .use(p.rehypeStringify)
    .process(md);
  return String(result);
}

function extOf(file: string): string {
  return file.split(".").pop()?.toLowerCase() ?? "";
}

/**
 * Load the library content tree. Cached after first call.
 *
 * `force` is the stale-banner retry: it re-fetches the manifest past every
 * cache. A failed forced refresh keeps the tree already on screen (the
 * assignment below only runs on success). The caller clears the article
 * metadata caches after a forced refresh lands fresh, so the rebuilt list
 * walks the new tree instead of the local one.
 */
export async function loadArticleTree(options?: { force?: boolean }): Promise<ContentTreeNode[]> {
  if (treeCache && !options?.force) return treeCache;
  treeCache = await loadCategoryTree("library", options);
  return treeCache;
}

/** List all leaf nodes in the library tree (flattened). */
export async function listLeafNodes(): Promise<ContentTreeNode[]> {
  const tree = await loadArticleTree();
  const result: ContentTreeNode[] = [];
  function walk(nodes: ContentTreeNode[]) {
    for (const n of nodes) {
      if (n.items.length === 0) result.push(n);
      else walk(n.items);
    }
  }
  walk(tree);
  return result;
}

/**
 * Does this markdown-named file actually hold a standalone HTML document?
 *
 * A calculator, an interactive figure or an exported page saved as `index.md`
 * is classified by extension alone, so it went to the markdown reader: the
 * doctype/head/body tags are not markdown, and even where raw HTML survives,
 * the sanitizer strips the inline `<script>`, leaving a page that paints but is
 * dead. An `.md` extension must not decide this.
 *
 * Deliberately narrow — a prose article may contain an HTML *fragment*, and that
 * must keep rendering as markdown. A complete document (doctype or a root `<html>`
 * element) is not ambiguous.
 */
export function looksLikeHtmlDocument(text: string): boolean {
  return /^\s*(<!DOCTYPE\s+html|<html[\s>])/i.test(text);
}

/**
 * Direction and language for a standalone HTML article document.
 *
 * The document's own root attributes describe the body it holds, so they win;
 * the article's metadata (frontmatter, sidecar, or the content node it sits in)
 * fills the gaps. `ContentLang` is only ever `en` or `ar`, so a document that
 * declares any other language still reads left-to-right.
 */
export function htmlDocumentDirection(html: string, lang?: ContentLang): { dir: "ltr" | "rtl"; lang: ContentLang } {
  const attrs = /<html\b([^>]*)>/i.exec(html)?.[1] ?? "";
  const read = (name: string): string => {
    const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(attrs);
    return (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim().toLowerCase();
  };
  const docLang = read("lang");
  const docDir = read("dir");
  const metaLang: ContentLang = lang === "ar" ? "ar" : "en";
  const resolvedLang: ContentLang = docLang.startsWith("ar") || metaLang === "ar" ? "ar" : "en";
  const resolvedDir: "ltr" | "rtl" = docDir === "rtl" || docDir === "ltr"
    ? (docDir as "ltr" | "rtl")
    : resolvedLang === "ar" ? "rtl" : "ltr";
  return { dir: resolvedDir, lang: resolvedLang };
}

/**
 * Stamp `dir` and `lang` onto an HTML article's root element before it goes
 * into an `<iframe srcDoc>`. The iframe element's own `dir`/`lang` do not reach
 * the embedded document — its root element is the only place that counts — so
 * an Arabic HTML article would otherwise render left-to-right inside an Arabic
 * app. A bare fragment has no root element to carry the attributes and is
 * returned untouched.
 */
export function withHtmlDocumentDirection(html: string, lang?: ContentLang): string {
  const root = /<html\b[^>]*>/i.exec(html);
  if (!root) return html;
  const { dir, lang: resolvedLang } = htmlDocumentDirection(html, lang);
  const stripped = root[0]
    .replace(/\s+lang\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, "")
    .replace(/\s+dir\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, "")
    .replace(/\s*\/?>$/, "");
  const next = `${stripped} lang="${resolvedLang}" dir="${dir}">`;
  return html.slice(0, root.index) + next + html.slice(root.index + root[0].length);
}

/**
 * Read one library file's text, or null when it cannot be read.
 *
 * The library index walks every article file, and a single unreachable file
 * must not fail the whole walk: the walk rejects as one promise, so one
 * stalled fetch used to empty the entire list — and, at the call sites that
 * do not guard the promise, escape as an unhandled rejection that the
 * analytics panel recorded as an Osler client error.
 */
async function fetchLibraryText(filePath: string): Promise<string | null> {
  try {
    const res = await fetchWithLocalFallback(
      contentFileUrl("library", filePath),
      localContentUrl("library", filePath),
    );
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

/** Fetch and parse metadata from files in a leaf node (md, pdf, html). */
async function loadLeafMeta(node: ContentTreeNode): Promise<ArticleMeta[]> {
  await loadConfig();
  const files = node.files ?? [];
  const results = await Promise.all(
    files.map(async (file) => {
      const ext = extOf(file);
      const filePath = `${node.path}${file}`;

      if (ext === "pdf") {
        const meta: ArticleMeta = {
          file: filePath,
          title: file.replace(/\.pdf$/, "").replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
          specialty: node.title,
          lang: node.lang ?? "en",
          contentType: "pdf" as ArticleContentType,
        };
        // A PDF is managed exactly like an article: the admin PDF shelf writes
        // `<file>.meta.json`, so its title has to be read here or the shelf
        // would show a file name the admin cannot change.
        applySidecarMeta(meta, await fetchSidecarMeta(filePath));
        return meta;
      }

      if (ext === "epub") {
        // EPUB books: list view uses the filename only (no unzip); the full
        // OPF metadata (title/creator) is read by the book reader on open and
        // the sidecar still overrides per-field when present.
        const meta: ArticleMeta = {
          file: filePath,
          title: file.replace(/\.epub$/, "").replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
          specialty: node.title,
          lang: node.lang ?? "en",
          contentType: "epub" as ArticleContentType,
        };
        return meta;
      }

      if (ext === "html") {
        const text = await fetchLibraryText(filePath);
        if (text === null) return null;
        // Extract <title> from HTML if present
        const titleMatch = text.match(/<title[^>]*>([^<]+)<\/title>/i);
        return {
          file: filePath,
          title: titleMatch?.[1]?.trim() ?? file.replace(/\.html$/, "").replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
          specialty: node.title,
          lang: node.lang ?? "en",
          contentType: "html" as ArticleContentType,
        } as ArticleMeta;
      }

      // Default: markdown — list view uses frontmatter only (no sidecar fetch)
      // to avoid N× 404s for articles without a sidecar. Full sidecar merge
      // happens in loadArticleContent() when the article is actually opened.
      const text = await fetchLibraryText(filePath);
      if (text === null) return null;
      // A complete HTML document saved with a .md name is an HTML article, and
      // it has to be listed as one or the reader picks the wrong renderer.
      if (looksLikeHtmlDocument(text)) {
        const titleMatch = text.match(/<title[^>]*>([^<]+)<\/title>/i);
        return {
          file: filePath,
          title: titleMatch?.[1]?.trim() ?? file.replace(/\.(md|html)$/, "").replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
          specialty: node.title,
          lang: node.lang ?? "en",
          contentType: "html" as ArticleContentType,
        } as ArticleMeta;
      }
      const { meta } = parseFrontmatter(text);
      const articleMeta: ArticleMeta = {
        file: filePath,
        title: (meta.title as string) ?? file.replace(/\.md$/, ""),
        specialty: meta.specialty as string | undefined,
        system: meta.system as string | undefined,
        readTimeMin: meta.readTimeMin ? Number(meta.readTimeMin) : undefined,
        tags: meta.tags as string[] | undefined,
        lang: (meta.lang === "ar" || meta.lang === "en") ? meta.lang : (node.lang ?? "en"),
        contentType: "md",
      };
      return articleMeta;
    })
  );
  return results.filter((r): r is ArticleMeta => r !== null);
}

/**
 * Build ArticleMeta[] purely from the manifest tree — slug titles, folder
 * specialty, no network fetches. Lets the library list paint instantly and
 * enrich once `listAllArticles()` resolves with real frontmatter metadata.
 */
export function articlesFromManifestTree(tree: ContentTreeNode[]): ArticleMeta[] {
  const result: ArticleMeta[] = [];
  function walk(nodes: ContentTreeNode[]) {
    for (const node of nodes) {
      if (node.items.length === 0 && (node.files?.length ?? 0) > 0) {
        for (const file of node.files ?? []) {
          const ext = extOf(file);
          const slug = file.replace(/\.[a-z0-9]+$/i, "").replace(/-/g, " ");
          result.push({
            file: `${node.path}${file}`,
            title: slug.replace(/\b\w/g, (c) => c.toUpperCase()),
            specialty: node.title,
            lang: node.lang ?? "en",
            contentType: ext === "pdf" || ext === "html" || ext === "epub" ? ext : "md",
          });
        }
      } else {
        walk(node.items);
      }
    }
  }
  walk(tree);
  return result;
}

/**
 * Expand article files into selectable leaf nodes while preserving the
 * manifest's folder hierarchy. The library hub and in-session picker both use
 * this shape so folders never collapse into a flat article list. Folders
 * whose entire subtree holds exactly one article are replaced by that
 * article — a level that never branches is visual noise, not structure.
 */
export function buildArticleDisplayTree(
  tree: ContentTreeNode[],
  articles: ArticleMeta[],
): ContentTreeNode[] {
  const metaByFile = new Map(articles.map((article) => [article.file, article]));

  function enrich(nodes: ContentTreeNode[]): ContentTreeNode[] {
    const out: ContentTreeNode[] = [];
    for (const node of nodes) {
      if (!node.path && (node.files?.length ?? 0) > 0) {
        for (const file of node.files ?? []) {
          const meta = metaByFile.get(file);
          out.push({
            uid: file,
            title: meta?.title ?? file.replace(/\.(md|pdf|html|epub)$/, "").replace(/-/g, " "),
            type: "library",
            path: "",
            items: [],
          });
        }
        if (node.items.length > 0) out.push(...enrich(node.items));
        continue;
      }
      if (node.items.length === 0 && (node.files?.length ?? 0) > 0) {
        const fileChildren = (node.files ?? []).map((file) => {
          const filePath = `${node.path}${file}`;
          const meta = metaByFile.get(filePath);
          return {
            uid: filePath,
            title: meta?.title ?? file.replace(/\.(md|pdf|html|epub)$/, "").replace(/-/g, " "),
            type: "library" as const,
            path: node.path,
            items: [],
          };
        });
        out.push({ ...node, items: fileChildren });
        continue;
      }
      out.push(node.items.length > 0 ? { ...node, items: enrich(node.items) } : node);
    }
    return out;
  }

  function flattenSingleArticleFolders(nodes: ContentTreeNode[]): ContentTreeNode[] {
    return nodes.flatMap((node) => {
      if (node.items.length === 0) return [node];
      const items = flattenSingleArticleFolders(node.items);
      if (items.length === 1 && items[0].items.length === 0) return items;
      return [{ ...node, items }];
    });
  }

  return flattenSingleArticleFolders(enrich(tree));
}

/** Return all articles across all library leaf nodes, with metadata only (no html). */
export async function listAllArticles(): Promise<ArticleMeta[]> {
  if (leafArticleCache) {
    return Array.from(leafArticleCache.values()).flat();
  }
  // Built into a local map and published only once complete, with the in-flight
  // promise shared. The previous version assigned the shared cache *before* the
  // loop, so a second caller arriving mid-walk saw a non-null cache holding
  // zero or few leaves and returned that truncated list as final — the dashboard
  // then rendered a permanently incomplete "featured" row, and
  // loadNodeArticles(), which checks `leafArticleCache.has(uid)` per node, found
  // the not-yet-reached leaves missing and re-downloaded those article bodies in
  // full. Two callers landing together is not hypothetical: the dashboard, the
  // library hub, the search index and the idle prefetcher all request this.
  listAllArticlesPending ??= (async () => {
    const generation = articlesCacheGeneration;
    const built = new Map<string, ArticleMeta[]>();
    const leaves = await listLeafNodes();
    const all: ArticleMeta[] = [];
    for (const leaf of leaves) {
      const metas = await loadLeafMeta(leaf);
      // Set unconditionally, including for an empty result: `has(uid)` is how
      // loadNodeArticles knows a node was already walked, so omitting empties
      // would make it re-fetch that node's bodies on every call.
      built.set(leaf.uid, metas);
      all.push(...metas);
    }
    // A publish landed mid-walk: the caller still gets the list it asked for,
    // but the result must not become the cache the next reader sees.
    if (generation === articlesCacheGeneration) leafArticleCache = built;
    return all;
  })().finally(() => { listAllArticlesPending = null; });
  return listAllArticlesPending;
}

/** Synchronous getter for articles already loaded into memory. */
export function getCachedAllArticles(): ArticleMeta[] | null {
  if (!leafArticleCache) return null;
  return Array.from(leafArticleCache.values()).flat();
}

/** Fetch and parse a single file into an Article (with html). Parsed bodies
 *  are cached (see articleHtmlCache) so revisits skip the fetch + unified
 *  parse entirely. */
export async function loadArticleContent(filePath: string): Promise<Article | null> {
  // Basename-only deep links (shared links, bookmarks, cross-links) carry no
  // folder — resolve against the manifest before anything else so the body,
  // sidecar, and fileUrl lookups below can't 404 on a bare filename.
  if (!filePath.includes("/")) {
    try {
      const leaves = await listLeafNodes();
      const hitPath = leaves
        .flatMap((n) => (n.files ?? []).map((f) => `${n.path}${f}`))
        .find((p) => p === filePath || p.endsWith(`/${filePath}`));
      if (hitPath) filePath = hitPath;
    } catch {}
  }
  const key = articleCacheKey(filePath);
  const hit = articleHtmlCache.get(key);
  if (hit) return hit;

  await loadConfig();
  const ext = extOf(filePath);

  if (ext === "pdf") {
    const shell: Article = {
      file: filePath.split("/").pop() ?? "",
      title: (filePath.split("/").pop() ?? "").replace(/\.pdf$/, "").replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
      content: "",
      html: "",
      fileUrl: libraryFileUrl(filePath),
      lang: (await lookupNodeLangForFile(filePath)) ?? "en",
      contentType: "pdf",
    };
    applySidecarMeta(shell, await fetchSidecarMeta(filePath));
    return cacheParsedArticle(key, shell);
  }

  if (ext === "epub") {
    // EPUB bodies are parsed client-side by the book reader (see
    // src/lib/osler/epub.ts) straight from `fileUrl` — the Article shell
    // only carries identity + sidecar-merged metadata for the hub/headers.
    // The URL carries the content-version stamp so repeat opens serve from
    // the SW CacheFirst handler instead of re-downloading the whole archive.
    const shell: Article = {
      file: filePath.split("/").pop() ?? "",
      title: (filePath.split("/").pop() ?? "").replace(/\.epub$/i, "").replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
      content: "",
      html: "",
      fileUrl: libraryFileUrl(filePath, { bust: true }),
      lang: (await lookupNodeLangForFile(filePath)) ?? "en",
      contentType: "epub",
    };
    applySidecarMeta(shell, await fetchSidecarMeta(filePath));
    return cacheParsedArticle(key, shell);
  }

  if (ext === "html") {
    const text = await fetchLibraryText(filePath);
    if (text === null) return null;
    const titleMatch = text.match(/<title[^>]*>([^<]+)<\/title>/i);
    return cacheParsedArticle(key, {
      file: filePath.split("/").pop() ?? "",
      title: titleMatch?.[1]?.trim() ?? (filePath.split("/").pop() ?? "").replace(/\.html$/, "").replace(/-/g, " "),
      content: text,
      html: text,
      fileUrl: libraryFileUrl(filePath),
      lang: (await lookupNodeLangForFile(filePath)) ?? "en",
      contentType: "html",
    });
  }

  // Default: markdown
  const text = await fetchLibraryText(filePath);
  if (text === null) return null;
  // An HTML document saved under a .md name (an interactive calculator, an
  // exported figure) is not markdown. Classified by extension it went to the
  // markdown reader, where the sanitizer strips its inline <script> — so it
  // painted and never worked. Serve it as the standalone document it is.
  if (looksLikeHtmlDocument(text)) {
    const titleMatch = text.match(/<title[^>]*>([^<]+)<\/title>/i);
    return cacheParsedArticle(key, {
      file: filePath.split("/").pop() ?? "",
      title: titleMatch?.[1]?.trim() ?? (filePath.split("/").pop() ?? "").replace(/\.md$/, "").replace(/-/g, " "),
      content: text,
      html: text,
      fileUrl: libraryFileUrl(filePath),
      lang: (await lookupNodeLangForFile(filePath)) ?? "en",
      contentType: "html",
    });
  }
  const { meta, body } = parseFrontmatter(text);
  const articleDir = filePath.includes("/")
    ? filePath.slice(0, filePath.lastIndexOf("/") + 1)
    : "";
  const html = await mdToHtml(body, articleDir);
  const nodeLang = await lookupNodeLangForFile(filePath);
  const article: Article = {
    file: filePath.split("/").pop() ?? "",
    title: (meta.title as string) ?? "Untitled",
    specialty: meta.specialty as string | undefined,
    system: meta.system as string | undefined,
    readTimeMin: meta.readTimeMin ? Number(meta.readTimeMin) : undefined,
    tags: meta.tags as string[] | undefined,
    lang: (meta.lang === "ar" || meta.lang === "en")
      ? meta.lang
      : (nodeLang ?? "en"),
    content: body,
    html,
    contentType: "md",
  };
  applySidecarMeta(article, await fetchSidecarMeta(filePath));
  return cacheParsedArticle(key, article);
}

/**
 * Load one PDF from the PDF shelf's own storage category.
 *
 * The shelf is a category of its own (`pdf/`), so it cannot go through the
 * library article loader: the base URL and the sidecar path both belong to a
 * different folder. Everything else is the same shape a library PDF has.
 */
export async function loadPdfContent(filePath: string): Promise<Article | null> {
  const key = `pdf::${articleCacheKey(filePath)}`;
  const hit = articleHtmlCache.get(key);
  if (hit) return hit;
  const base = contentFileUrl("pdf", "");
  const shell: Article = {
    file: filePath.split("/").pop() ?? "",
    title: (filePath.split("/").pop() ?? "").replace(/\.pdf$/i, "").replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
    content: "",
    html: "",
    fileUrl: withMediaToken(`${base}${filePath}`),
    lang: "en",
    contentType: "pdf",
  };
  try {
    const res = await fetchWithLocalFallback(
      contentFileUrl("pdf", pdfSidecarPathFor(filePath)),
      localContentUrl("pdf", pdfSidecarPathFor(filePath)),
    );
    if (res.ok) {
      const parsed = JSON.parse(await res.text());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        applySidecarMeta(shell, parsed as ArticleSidecarMeta);
      }
    }
  } catch {
    // No sidecar is the normal case: the file name is the title.
  }
  return cacheParsedArticle(key, shell);
}

/** `<file>.pdf` → `<file>.meta.json` beside it. */
function pdfSidecarPathFor(filePath: string): string {
  return filePath.replace(/\.[^./]+$/, ".meta.json");
}

/** Best-effort lookup of a content node's `lang` for a given article path. */
async function lookupNodeLangForFile(filePath: string): Promise<ContentLang | undefined> {
  try {
    const leaves = await listLeafNodes();
    const leaf = leaves.find((n) => (n.files ?? []).some((f) => `${n.path}${f}` === filePath));
    return leaf?.lang;
  } catch {
    return undefined;
  }
}

/** Load articles in a leaf node (metadata only). */
export async function loadNodeArticles(node: ContentTreeNode): Promise<ArticleMeta[]> {
  if (leafArticleCache?.has(node.uid)) {
    return leafArticleCache.get(node.uid)!;
  }
  const metas = await loadLeafMeta(node);
  if (leafArticleCache) leafArticleCache.set(node.uid, metas);
  return metas;
}

