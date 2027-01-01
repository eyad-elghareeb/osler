/**
 * Mermaid, rendered behind a sandbox boundary.
 *
 * Mermaid's bundle carries `Function("return this")`, the globalThis fallback
 * that several dependencies share. In a browser it short-circuits on `self` and
 * the constructor is never called — measured, not assumed: the e2e renders with
 * the frame's 'unsafe-eval' removed. So this sandbox is defence in depth rather
 * than a requirement, and it is worth keeping for the other reasons below (an
 * opaque origin, no network, a sanitised string coming back) plus one: the app
 * itself then needs no eval even if a library's code path changes.
 * The frame's allowance is kept deliberately: the negative control passed for a
 * flowchart, one diagram type out of the several the editor offers, and an eval
 * allowance inside an opaque-origin frame with no network is cheap. A run across
 * every diagram type the editor offers is what would let it be dropped.
 * The engine moved into `public/mermaid-frame.html`, loaded in an iframe with
 * `sandbox="allow-scripts"` and no `allow-same-origin`:
 *
 *   - the frame's origin is opaque, so it cannot read this document, its
 *     storage or its cookies;
 *   - its CSP block (public/_headers) sets `connect-src 'none'`, so it has no
 *     network at all;
 *   - the only way in or out is a postMessage of `{osler, id, code}` in and
 *     `{osler, id, svg|error}` back.
 *
 * The app itself therefore runs with no `'unsafe-eval'`, and the eval lives in
 * a document that holds nothing worth stealing and can reach nothing.
 *
 * Two properties are load-bearing and are pinned by tests:
 *   - `parseMermaidMessage` only accepts an answer whose id matches the request
 *     that is outstanding, so one preview can never receive another's diagram;
 *   - `sanitizeMermaidSvg` keeps only an allowlist of SVG elements and
 *     attributes (no script elements, event handlers or scriptable URLs)
 *     before the string reaches `dangerouslySetInnerHTML`, because the SVG
 *     now crosses a trust boundary.
 */

import { cssUnescape, OVERLAY_CSS_PROPS, scrubCssDeclarations } from "./css-scrub";

export const MERMAID_FRAME_PATH = "/mermaid-frame.html";
export const MERMAID_FRAME_TIMEOUT_MS = 20_000;

export interface MermaidRenderOptions {
  theme?: "default" | "dark";
  fontFamily?: string;
  timeoutMs?: number;
}

interface Pending {
  resolve: (svg: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** One frame per document, created on first use. */
interface FrameState {
  iframe: HTMLIFrameElement;
  ready: boolean;
  seq: number;
  pending: Map<string, Pending>;
  /** Requests made before the frame finished loading. The frame is created on
   *  first use, so the very first render always races its own iframe: a
   *  postMessage sent to a window whose document is still about:blank is
   *  delivered to a page with no listener and is lost. Queue instead. */
  queued: Array<() => void>;
}

let state: FrameState | null = null;

/** The answer a frame message carries, or null when it is not an answer to the
 *  request `id`. Pure, so the protocol is testable without a DOM. */
export function parseMermaidMessage(
  data: unknown,
  id: string,
): { svg: string } | { error: string } | null {
  if (!data || typeof data !== "object") return null;
  const message = data as { osler?: unknown; id?: unknown; svg?: unknown; error?: unknown };
  if (message.id !== id) return null;
  if (message.osler === "mermaid-rendered" && typeof message.svg === "string") {
    return { svg: message.svg };
  }
  if (message.osler === "mermaid-error") {
    return { error: typeof message.error === "string" && message.error ? message.error : "render failed" };
  }
  return null;
}

/**
 * Strip everything in a rendered diagram that could execute. Mermaid runs with
 * `securityLevel: "strict"`, which already drops scripts from labels — this is
 * the second lock, applied on the app side, because the string arrives from a
 * different (opaque) origin and is about to be injected as HTML.
 *
 * The filter parses the markup and keeps an allowlist, because the previous
 * regex blocklist read attributes the way a person does, not the way the HTML
 * parser does: `<svg/onload=…>`, `<g class="x"onclick=…>` and
 * `href="&#106;avascript:…"` all survived it verbatim — a slash or a closing
 * quote separates attributes just as well as a space, and character references
 * in a URL are decoded before the scheme is judged. Where no DOM exists (the
 * worker test runtime), a hardened regex fallback covers the same cases.
 */
const SVG_TAGS = new Set([
  "svg", "g", "defs", "marker", "path", "rect", "circle", "ellipse", "line",
  "polyline", "polygon", "text", "tspan", "textpath", "title", "desc",
  "clippath", "lineargradient", "radialgradient", "stop", "pattern", "mask",
  "filter", "symbol", "view", "switch", "image", "use", "a", "style",
  "feblend", "fecolormatrix", "fecomponenttransfer", "fefunca", "fefuncb",
  "fefuncg", "fefuncr", "fecomposite", "feconvolvematrix", "fediffuselighting",
  "fedistantlight", "fedisplacementmap", "fedropshadow", "feflood",
  "fegaussianblur", "femerge", "femergenode", "femorphology", "feoffset",
  "fepointlight", "fespecularlighting", "fespotlight", "fetile", "feturbulence",
]);

/** Presentation/geometry attributes mermaid emits, compared lower-cased
 *  (`viewBox` and friends keep their case in the DOM). Anything else — every
 *  `on*` handler, `formaction`, `ping`, `data` — is dropped. */
const SVG_ATTRS = new Set([
  "id", "class", "style", "transform", "opacity", "display", "visibility",
  "overflow", "color", "fill", "fill-opacity", "fill-rule", "stroke",
  "stroke-width", "stroke-opacity", "stroke-dasharray", "stroke-dashoffset",
  "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "clip-path",
  "clip-rule", "mask", "filter", "pointer-events", "font-family", "font-size",
  "font-weight", "font-style", "letter-spacing", "word-spacing", "text-anchor",
  "text-decoration", "dominant-baseline", "alignment-baseline", "baseline-shift",
  "white-space", "direction", "unicode-bidi", "writing-mode", "kerning",
  "paint-order", "shape-rendering", "text-rendering", "image-rendering",
  "color-interpolation", "color-interpolation-filters", "flood-color",
  "flood-opacity", "lighting-color", "stop-color", "stop-opacity",
  "marker-start", "marker-mid", "marker-end", "markerwidth", "markerheight",
  "markerunits", "refx", "refy", "orient", "viewbox", "preserveaspectratio",
  "xmlns", "xmlns:xlink", "version", "role", "tabindex", "focusable",
  "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "width",
  "height", "points", "d", "dx", "dy", "rotate", "textlength", "lengthadjust",
  "pathlength", "startoffset", "side", "method", "spacing", "offset",
  "gradientunits", "gradienttransform", "spreadmethod", "fx", "fy", "fr",
  "patternunits", "patterncontentunits", "patterntransform", "clippathunits",
  "maskunits", "maskcontentunits", "filterunits", "primitiveunits",
  "xchannelselector", "ychannelselector", "in", "in2", "result", "mode",
  "type", "values", "tablevalues", "slope", "intercept", "amplitude",
  "exponent", "seed", "numoctaves", "basefrequency", "stitchtiles",
  "kernelmatrix", "kernelunitlength", "divisor", "bias", "targetx", "targety",
  "edgemode", "preservealpha", "surfacescale", "diffuseconstant",
  "specularconstant", "specularexponent", "limitingconeangle", "azimuth",
  "elevation", "pointsatx", "pointsaty", "pointsatz", "stddeviation", "scale",
  "operator", "k1", "k2", "k3", "k4", "radius", "order", "systemlanguage",
]);

/** Declarations that can move a diagram over the page or load a resource.
 *  Mermaid's own rules are scoped to the diagram id and use none of these.
 *  Judged after CSS unescaping (css-scrub.ts): `\70 osition:fixed` and
 *  `background:\75 rl(…)` are the same declarations wearing escapes, and a
 *  literal-text filter let both through. url(#fragment) stays — it is a
 *  paint-server reference inside the diagram. */
function scrubDeclarations(css: string): string {
  return scrubCssDeclarations(css, { bannedProps: OVERLAY_CSS_PROPS, allowFragmentUrl: true });
}

/** Split a selector list on its top-level commas (commas inside :is(…) or
 *  an attribute value do not separate selectors). */
function splitSelectorList(prelude: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < prelude.length; i++) {
    const ch = prelude[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(prelude.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(prelude.slice(start));
  return parts;
}

/** True when a selector can only match inside the diagram. Mermaid prefixes
 *  every selector with the diagram id (`#id .node rect`), so the anchor must
 *  be the FIRST compound — merely containing a `#` somewhere also admitted
 *  `:root:has(#x)` and `[href="#"]`, which style the whole page. A top-level
 *  sibling combinator escapes just as surely (`#id ~ div` matches the app
 *  chrome beside the svg), and `:has()` can reach siblings from inside, so
 *  both are refused. Judged unescaped, like the declarations. */
function isDiagramScopedSelector(selector: string): boolean {
  const judged = cssUnescape(selector).trim();
  if (!judged.startsWith("#")) return false;
  if (/:has\s*\(/i.test(judged)) return false;
  let depth = 0;
  let quote = "";
  for (const ch of judged) {
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (ch === "~" || ch === "+")) return false;
  }
  return true;
}

/** The only @keyframes names mermaid itself emits. Any other name redefines
 *  a global animation for the whole page (the last definition wins), so a
 *  diagram must not be able to name one — `osler-shimmer` included. */
const MERMAID_KEYFRAMES = new Set(["dash", "edge-animation-frame"]);

/** Keep only rules scoped to the diagram (see isDiagramScopedSelector): an
 *  unscoped rule in an inline <svg> styles the whole page. Exported for the
 *  regression test, which has no DOM to reach it through sanitizeMermaidSvg. */
export function scrubMermaidStyleSheet(css: string, keyframes = false): string {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let out = "";
  let i = 0;
  while (i < clean.length) {
    const open = clean.indexOf("{", i);
    const semi = clean.indexOf(";", i);
    if (semi >= 0 && (open < 0 || semi < open)) {
      // A statement (@import, @charset, …) — none of them belong in a diagram.
      i = semi + 1;
      continue;
    }
    if (open < 0) break;
    const prelude = clean.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < clean.length && depth > 0) {
      if (clean[j] === "{") depth += 1;
      else if (clean[j] === "}") depth -= 1;
      j += 1;
    }
    const block = clean.slice(open + 1, j - 1);
    i = j;
    if (/^@(media|supports|layer)\b/i.test(prelude)) {
      const inner = scrubMermaidStyleSheet(block, keyframes);
      if (inner) out += `${prelude}{${inner}}`;
    } else if (/^@(-[a-z]+-)?keyframes\b/i.test(prelude)) {
      const name = cssUnescape(prelude.replace(/^@(-[a-z]+-)?keyframes\b/i, "")).trim().replace(/^["']|["']$/g, "");
      if (!MERMAID_KEYFRAMES.has(name)) continue;
      const inner = scrubMermaidStyleSheet(block, true);
      if (inner) out += `${prelude}{${inner}}`;
    } else if (prelude.startsWith("@")) {
      continue; // @font-face and friends load resources; drop them.
    } else if (keyframes || splitSelectorList(prelude).every(isDiagramScopedSelector)) {
      const decls = scrubDeclarations(block);
      if (decls.trim()) out += `${prelude}{${decls}}`;
    }
  }
  return out;
}

/** A URL a diagram may carry: an internal fragment, a web/mail link on <a>,
 *  or a raster data URI on <image>. External images and scriptable schemes
 *  are refused — the frame itself has no network, so neither may its answer. */
function safeSvgUrl(tag: string, value: string): boolean {
  const compact = value.replace(/[\u0000-\u0020]/g, "");
  if (compact.startsWith("#")) return true;
  if (tag === "a") return /^(https?:|mailto:)/i.test(compact);
  if (tag === "image") return /^data:image\/(png|jpe?g|gif|webp);/i.test(compact);
  return false;
}

function sanitizeWithDom(svg: string): string | null {
  if (typeof DOMParser === "undefined") return null;
  const doc = new DOMParser().parseFromString(svg, "text/html");
  const root = doc.body?.querySelector("svg");
  if (!root) return "";
  const walk = (node: Node): void => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === 8) { // comment
        child.remove();
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child as Element;
      const tag = el.localName.toLowerCase();
      if (!SVG_TAGS.has(tag)) {
        el.remove();
        continue;
      }
      for (const attr of [...el.attributes]) {
        const name = attr.name.toLowerCase();
        if (name === "href" || name === "xlink:href") {
          if (!safeSvgUrl(tag, attr.value)) el.removeAttribute(attr.name);
        } else if (name === "style") {
          const scrubbed = scrubDeclarations(attr.value);
          if (scrubbed.trim()) el.setAttribute(attr.name, scrubbed);
          else el.removeAttribute(attr.name);
        } else if (
          !SVG_ATTRS.has(name)
          && !name.startsWith("data-")
          && !name.startsWith("aria-")
        ) {
          el.removeAttribute(attr.name);
        } else if (/url\s*\(\s*(?!#)/i.test(cssUnescape(attr.value))) {
          // fill/clip-path/marker references point inside the diagram or not at all.
          el.removeAttribute(attr.name);
        }
      }
      if (tag === "style") el.textContent = scrubMermaidStyleSheet(el.textContent ?? "");
      else walk(el);
    }
  };
  // The root's own attributes go through the same filter as its children's.
  const holder = doc.createElement("div");
  holder.appendChild(root);
  walk(holder);
  return root.outerHTML;
}

/** Decode the character references a URL can hide its scheme behind. */
function decodeUrlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16) % 0x110000))
    .replace(/&#(\d+);?/g, (_m, dec: string) => String.fromCodePoint(Number(dec) % 0x110000))
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n")
    .replace(/&colon;/gi, ":");
}

const DANGEROUS_TAGS =
  "script|foreignobject|iframe|object|embed|form|button|input|select|textarea" +
  "|math|annotation-xml|animate|animatetransform|animatemotion|set|handler" +
  "|listener|base|meta|link|audio|video|source|track|details|dialog|img" +
  "|frame|frameset|applet|portal";

/** No-DOM fallback (worker tests, SSR): the same refusals, by pattern. */
function sanitizeWithRegex(svg: string): string {
  return svg
    // No DOM here means no way to judge CSS the way the parser will, so
    // style elements and style attributes are dropped outright rather than
    // pattern-matched: `:root:has(#x){…}`, `\70 osition:fixed` and a
    // redefined global @keyframes all survived this fallback verbatim.
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "")
    .replace(/<style\b[^>]*\/?>/gi, "")
    .replace(/([\s/"'`])style\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "$1")
    // Paired dangerous elements, contents and all.
    .replace(new RegExp(`<(${DANGEROUS_TAGS})\\b[^>]*>[\\s\\S]*?</\\1\\s*>`, "gi"), "")
    // Self-closing or stray tags of the same set.
    .replace(new RegExp(`</?(${DANGEROUS_TAGS})\\b[^>]*/?>`, "gi"), "")
    // Inline handlers. The separator before the name can be whitespace, a
    // slash, or the closing quote of the previous attribute — the parser
    // accepts all three, so the filter has to as well.
    .replace(/(^|[\s/"'`])on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "$1")
    // Scriptable URLs, judged after entity decoding, in every attribute a
    // browser will navigate or load from.
    .replace(
      /\b(href|xlink:href|src|formaction|action|data|poster|background|cite|ping)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi,
      (full, _name: string, raw: string) => {
        const value = decodeUrlEntities(raw.replace(/^["']|["']$/g, ""))
          .replace(/[\u0000-\u0020]/g, "");
        return /^(javascript|vbscript|data:text\/html)/i.test(value) ? "" : full;
      },
    );
}

export function sanitizeMermaidSvg(svg: string): string {
  return sanitizeWithDom(svg) ?? sanitizeWithRegex(svg);
}

function ensureFrame(): FrameState {
  if (state) return state;
  const iframe = document.createElement("iframe");
  iframe.src = MERMAID_FRAME_PATH;
  // No allow-same-origin on purpose: the frame must not be able to reach this
  // document. allow-scripts is the whole point (it is where eval is allowed).
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.setAttribute("aria-hidden", "true");
  iframe.setAttribute("tabindex", "-1");
  iframe.title = "Diagram renderer";
  iframe.style.cssText = "position:fixed;width:0;height:0;border:0;left:-9999px;top:-9999px;visibility:hidden";
  const created: FrameState = { iframe, ready: false, seq: 0, pending: new Map(), queued: [] };
  window.addEventListener("message", (event) => {
    // The frame's origin is "null" (opaque), so origin is not the check that
    // matters — the source identity is.
    if (event.source !== created.iframe.contentWindow) return;
    const data = event.data as { osler?: unknown } | null;
    if (data && data.osler === "mermaid-ready") {
      created.ready = true;
      const queued = created.queued.splice(0);
      for (const send of queued) send();
      return;
    }
    for (const [id, entry] of created.pending) {
      const answer = parseMermaidMessage(data, id);
      if (!answer) continue;
      clearTimeout(entry.timer);
      created.pending.delete(id);
      if ("svg" in answer) entry.resolve(sanitizeMermaidSvg(answer.svg));
      else entry.reject(new Error(answer.error));
      return;
    }
  });
  document.body.appendChild(iframe);
  state = created;
  return created;
}

/**
 * Render mermaid source to a sanitised SVG string.
 *
 * Rejects with a message the caller can show ("the diagram could not be
 * rendered") rather than hanging or resolving empty: the two preview surfaces
 * both need to say something, and a blank diagram reads as a broken editor.
 */
export function renderMermaidInFrame(code: string, options: MermaidRenderOptions = {}): Promise<string> {
  if (typeof document === "undefined") {
    return Promise.reject(new Error("diagrams can only be rendered in the browser"));
  }
  const frame = ensureFrame();
  const id = `m${(frame.seq += 1)}-${Date.now().toString(36)}`;
  const timeoutMs = options.timeoutMs ?? MERMAID_FRAME_TIMEOUT_MS;
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      frame.pending.delete(id);
      reject(new Error("the diagram renderer did not answer in time"));
    }, timeoutMs);
    frame.pending.set(id, { resolve, reject, timer });
    const send = () => {
      try {
        frame.iframe.contentWindow?.postMessage(
          {
            osler: "mermaid-render",
            id,
            code: code.trim() || "graph TD\n  A --> B",
            theme: options.theme ?? (document.documentElement.classList.contains("dark") ? "dark" : "default"),
            fontFamily: options.fontFamily ?? "",
          },
          "*",
        );
      } catch (error) {
        clearTimeout(timer);
        frame.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    if (frame.ready) send();
    else frame.queued.push(send);
  });
}

