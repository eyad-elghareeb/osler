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
import { createRetryingLoader } from "./lazy-module";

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

/**
 * A dynamic import that failed is a network fact, not a code fact: name the
 * module so the console error says which chunk is missing instead of the
 * browser's generic "Loading chunk failed".
 */
class PipelineLoadError extends Error {
  readonly moduleName: string;

  constructor(moduleName: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`markdown pipeline module "${moduleName}" failed to load: ${detail}`);
    this.name = "PipelineLoadError";
    this.moduleName = moduleName;
    this.cause = cause;
  }
}

async function importPipelineModule<T>(name: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    throw new PipelineLoadError(name, error);
  }
}

const loadPipeline = createRetryingLoader(async (): Promise<Pipeline> => {
  const [
    { unified },
    { default: remarkParse },
    { default: remarkGfm },
    { default: remarkRehype },
    { default: rehypeRaw },
    sanitizeMod,
    { default: rehypeStringify },
  ] = await Promise.all([
    importPipelineModule("unified", () => import("unified")),
    importPipelineModule("remark-parse", () => import("remark-parse")),
    importPipelineModule("remark-gfm", () => import("remark-gfm")),
    importPipelineModule("remark-rehype", () => import("remark-rehype")),
    importPipelineModule("rehype-raw", () => import("rehype-raw")),
    importPipelineModule("rehype-sanitize", () => import("rehype-sanitize")),
    importPipelineModule("rehype-stringify", () => import("rehype-stringify")),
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
});

/**
 * KaTeX math support — the SAME katex module the Milkdown Crepe reader/editor
 * bundles (pinned `0.18.4` in package.json so npm dedupes the two, plus the
 * same `katex.min.css` imported globally in globals.css, so styled math costs
 * no extra assets even when the Milkdown editor chunk is not loaded. `remark-math` runs in the
 * remark phase; rendering happens AFTER sanitization on the `code.language-math`
 * leaves it produced, so the sanitizer never has to whitelist KaTeX's markup
 * and KaTeX's own output stays intact.
 */
interface MathSupport {
  remarkMath: unknown;
  katex: (typeof import("katex"))["default"];
}

const loadMath = createRetryingLoader(
  async (): Promise<MathSupport> =>
    Promise.all([
      importPipelineModule("remark-math", () => import("remark-math")),
      importPipelineModule("katex", () => import("katex")),
    ]).then(([{ default: remarkMath }, { default: katex }]) => ({ remarkMath, katex })),
);

/** Cheap pre-test so packs whose content never mentions `$` never load it. A
 * false positive only costs one tiny lazy import; real math detection is
 * remark-math's job. */
const MATH_HINT = /\\[[(]|```math|\$[^\n$]/;

/**
 * A bare `%` inside a math span starts a TeX comment that swallows the rest
 * of the line — authored content writes "5.0%" as a literal percent, which
 * would truncate every formula that uses one. Escapes unescaped percents.
 */
function escapeBarePercent(span: string): string {
  let out = "";
  for (let i = 0; i < span.length; i++) {
    out += span[i] === "%" && span[i - 1] !== "\\" ? "\\%" : span[i];
  }
  return out;
}

/** …applied to the delimiters remark-math parses: $$…$$ blocks (both authored
 * and lifted from same-liners via blockifyInlineDisplayMath) and single-$
 * inline spans left over after normalizeBracketDelimiters converts the bracket
 * forms. */
function escapePercentInMath(md: string): string {
  return md.replace(
    /(\$\$[\s\S]*?\$\$|\$[^\n$]+?\$)/g,
    (span: string) => escapeBarePercent(span),
  );
}

/**
 * LaTeX bracket delimiters get destroyed by markdown's escape stage before
 * remark-math ever sees them (`\[x\]` becomes a bare `[x]` — brackets were
 * already stripped on the pre-math renderer, the difference is now they can be
 * *rendered* instead). remark-math only parses `$`/`$$` forms, so lift authored
 * `\(…\)` and `\[…\]` to their dollar equivalents on the markdown side. Skips
 * fenced and indented code, where both parenthesis forms are literal.
 */
function normalizeBracketDelimiters(md: string): string {
  const lines = md.split("\n");
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence || /^[ ]{4,}|\t/.test(line)) continue;
    lines[i] = line
      .replace(/\\\(((?:[^\\)]|\\.)+?)\\\)/g, (_m, tex: string) => `$${tex}$`)
      .replace(/\\\[((?:[^\n\\]|\\.)+?)\\\]/g, (_m, tex: string) => `\n$$\n${tex}\n$$\n`);
  }
  return lines.join("\n");
}

/**
 * remark-math only treats `$$…$$` as display math when the delimiters sit on
 * their own lines; on one line inside aentence ("Risk: $$a/b$$ is 5x") it
 * becomes INLINE math, which cramps fractions and overlaps its struts when the
 * line wraps on a phone. Content packs author formulas inline, so lift every
 * same-line $$…$$ to its own block: the label's remaining sentence starts a new
 * paragraph, which reads like the source document the pack was transcribed
 * from. Skips fenced and indented code, where $$ is literal.
 */
function blockifyInlineDisplayMath(md: string): string {
  const lines = md.split("\n");
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence || /^[ ]{4,}|\t/.test(line)) continue;
    lines[i] = line.replace(/\$\$([^$]+?)\$\$/g, (_m, tex: string) => `\n$$\n${tex}\n$$\n`);
  }
  return lines.join("\n");
}

/** With throwOnError:false KaTeX itself returns error markup instead of
 * throwing, but other internal errors can still throw — catch them and keep
 * the original node, never blank the formula. */
function renderTex(katex: MathSupport["katex"], tex: string, display: boolean): string | null {
  try {
    return katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: "ignore" });
  } catch {
    return null;
  }
}

/** Render the `code.language-math` nodes remark-rehype emitted (inline math as
 * a bare code, display math wrapped in a `<pre>`) into KaTeX HTML. Runs after
 * rehype-sanitize, so output is trusted library markup, and emits a `raw` node
 * rehype-stringify passes through verbatim — the same `htmlAndMathml` output
 * the Crepe reader produces, styled by the globally imported katex.min.css.
 * Attached as `.use(texRenderer, { katex })`, matching rehype plugins. */
interface TexOptions {
  katex: MathSupport["katex"];
}

function texRenderer(options: TexOptions) {
  const katex = options?.katex;
  return (tree: unknown) => {
    const nodeText = (node: { children?: Array<{ type: string; value?: string }> }): string =>
      (node.children ?? []).map((c) => (c.type === "text" ? (c.value ?? "") : "")).join("");

    const visit = (parent: { children?: unknown[] }) => {
      const children = (parent.children ?? []) as Array<{
        type: string;
        tagName?: string;
        value?: string;
        properties?: { className?: unknown };
        children?: Array<{ type: string; value?: string }>;
      }>;
      for (let i = 0; i < children.length; i++) {
        const node = children[i];
        if (node.type !== "element") continue;
        const classes = Array.isArray(node.properties?.className)
          ? (node.properties!.className as string[])
          : [];
        const isLanguageMath = (el: { tagName?: string; properties?: { className?: unknown } }) =>
          el.tagName === "code"
          && Array.isArray(el.properties?.className)
          && (el.properties!.className as string[]).includes("language-math");

        // Display math: <pre><code class="language-math">…</code></pre> —
        // replace the whole block so no <pre> box wraps the formula.
        if (node.tagName === "pre" && node.children?.length === 1 && isLanguageMath(node.children[0] as never)) {
          const tex = nodeText(node.children[0] as { children?: Array<{ type: string; value?: string }> });
          const html = renderTex(katex, tex, true);
          if (html !== null) children[i] = { type: "raw", value: html };
          continue;
        }
        // Inline math: <code class="language-math">…</code>
        if (isLanguageMath(node)) {
          const tex = nodeText(node);
          const html = renderTex(katex, tex, false);
          if (html !== null) children[i] = { type: "raw", value: html };
          continue;
        }
        if (node.children) visit(node);
      }
    };
    visit(tree as never);
  };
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
    // `data:` is allowed so the admin student-preview can inline private draft
    // assets as data URIs without changing the player's image resolution.
    // Scope: hast-util-sanitize's schema permits `src` only on <img> (no
    // iframe/object/embed), and browsers do not run scripts in an <img> data
    // URI, so this widening cannot execute authored markup. Preview output is
    // explicitly excluded from the module render cache (see above).
    protocols: { ...(base.protocols as Record<string, string[]>), src: ["http", "https", "mailto", "data"] },
  };
}

/** Declarations an authored table cell may not carry: anything that moves
 *  the cell over the page or loads a resource. The sanitizer permits the
 *  `style` attribute on th/td (authored shading/alignment) but never judges
 *  its values, so `position:fixed;inset:0;z-index:9999` pinned a cell over
 *  the whole question and `background:url(…)` phoned home on render — the
 *  same banned set the mermaid scrubber enforces (mermaid-frame.ts). */
const BANNED_CELL_CSS_PROPS = new Set([
  "position", "inset", "top", "left", "right", "bottom", "z-index",
  "behavior", "-moz-binding",
]);

function scrubCellStyle(css: string): string {
  return css
    .split(";")
    .filter((decl) => {
      const colon = decl.indexOf(":");
      if (colon < 0) return decl.trim() === "";
      const prop = decl.slice(0, colon).trim().toLowerCase();
      const value = decl.slice(colon + 1);
      if (BANNED_CELL_CSS_PROPS.has(prop)) return false;
      return !/url\s*\(/i.test(value)
        && !/expression\s*\(|javascript:|-moz-binding/i.test(value);
    })
    .join(";");
}

/** Rehype plugin: scrub th/td `style` values after sanitization. Runs on
 *  the sanitized tree, so it only ever sees the attributes the schema
 *  already allowed; a style left empty is removed outright. */
function cellStyleScrubber() {
  const visit = (node: { type?: string; tagName?: string; properties?: Record<string, unknown>; children?: unknown[] }) => {
    if (node.type === "element" && (node.tagName === "th" || node.tagName === "td")) {
      const style = node.properties?.style;
      if (typeof style === "string") {
        const scrubbed = scrubCellStyle(style);
        if (scrubbed.trim()) node.properties!.style = scrubbed;
        else delete node.properties!.style;
      }
    }
    for (const child of node.children ?? []) visit(child as never);
  };
  return (tree: unknown) => visit(tree as never);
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
 * A plugin import that fails rejects with `PipelineLoadError` naming the
 * module: that is a network failure the caller can retry, and the loaders are
 * reset on rejection so the retry really does re-fetch. Anything else (the
 * pipeline loaded but this text broke it) cannot be fixed by retrying, so it is
 * logged and the synchronous subset's HTML is returned instead — a question is
 * never blanked. The subset is passed `plainFallback`, so it shows the source
 * as plain text rather than printing `$$` and `###` at the student.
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
  const fallback = renderRichText(markdown, category, packPath, { plainFallback: true });
  if (!markdown.trim()) return fallback;
  // Admin preview inlines private draft images as data URIs. Never put those
  // base64 strings in (or as the key of) the module-global render cache — they
  // would evict real student entries and duplicate megabytes in memory.
  const cacheable = !markdown.includes("data:image/");
  const key = JSON.stringify([category, packPath, markdown]);
  const cached = cacheable ? cache.get(key) : undefined;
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
    let prepared = markdown.replace(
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
    // Math: gated on a cheap dollar/delimiter probe so packs whose content
    // never uses `$` never fetch the katex chunk. remark-math runs in the
    // remark phase; rendering happens after sanitize (texRenderer) so the
    // sanitizer never has to whitelist KaTeX's markup.
    const math = MATH_HINT.test(prepared) ? await loadMath() : null;
    if (math) {
      prepared = normalizeBracketDelimiters(prepared);
      prepared = blockifyInlineDisplayMath(prepared);
      prepared = escapePercentInMath(prepared);
    }
    let chain = p.unified()
      .use(p.remarkParse as never)
      .use(p.remarkGfm as never);
    // single-$ TEXT math stays on (the micromark default) because
    // normalizeBracketDelimiters lifts authored \(…\) to $…$ and that inline
    // form must parse. The trade-off: bare "$5 … $10" could parse as a
    // formula — today's packs contain zero single-$ instances, and authors
    // escape currency as \$ when it ever matters.
    if (math) chain = chain.use(math.remarkMath as never);
    chain = chain
      .use(p.remarkRehype as never, { allowDangerousHtml: true })
      .use(p.rehypeRaw as never)
      .use(p.rehypeSanitize as never, schemaFor(p.defaultSchema))
      .use(cellStyleScrubber as never);
    if (math) chain = chain.use(texRenderer as never, { katex: math.katex });
    const file = await chain
      // Raw nodes at this point are only texRenderer's KaTeX output (rehype-raw
      // consumed every other raw span before sanitize) — serialized verbatim so
      // the formula markup survives; without this it would render entities.
      .use(p.rehypeStringify as never, math ? { allowDangerousHtml: true } : {})
      .process(prepared);
    const html = String(file);
    if (cacheable) cache.set(key, html);
    if (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return html;
  } catch (error) {
    if (error instanceof PipelineLoadError) {
      // Retriable: the caller retries with backoff, and the loader slot is
      // already clear for that attempt. Logged once per attempt so a device
      // that keeps failing leaves a trail naming the chunk.
      console.error(
        `[osler] markdown pipeline unavailable (${error.moduleName}): ${error.message}`,
      );
      throw error;
    }
    // Never let a renderer failure blank a question.
    console.error("[osler] markdown render failed; showing the plain-text fallback", error);
    return fallback;
  }
}
