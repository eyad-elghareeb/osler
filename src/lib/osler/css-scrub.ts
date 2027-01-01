/**
 * Shared scrubber for authored CSS declarations that survive into the app
 * document: table-cell `style` attributes in the markdown pipelines and the
 * `<style>`/style attributes of a rendered mermaid diagram.
 *
 * The sanitizers upstream of these surfaces judge tags and attributes, never
 * CSS values, so a declaration list is judged here instead: anything that can
 * move its element over the page (positioning, stacking, transforms on a
 * cell) or load a resource (`url()`, `image-set()`, …) is dropped, and the
 * rest — authored shading, alignment, diagram paint — is kept verbatim.
 *
 * Judging happens on the spelling the CSS parser will see, not the spelling
 * in the source. CSS escapes decode inside identifiers and function names,
 * so `\70 osition:fixed` IS `position:fixed` and `background:\75 rl(…)`
 * IS a `url()` load; comments likewise vanish before parsing, so
 * a commented `url(…)` is judged as the load it collapses to. A filter
 * matched the literal text let both spellings through.
 */

import { AUTHORED_FRAME_SANDBOX } from "./frame-sandbox";

/** CSS escapes: `\:` is a colon, `\/` a slash, `\68 ` an `h`. */
export function cssUnescape(value: string): string {
  return value.replace(/\\(?:([0-9a-f]{1,6})\s?|(.))/gi, (_whole, hex?: string, ch?: string) => {
    if (!hex) return ch ?? "";
    const code = parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD";
  });
}

/** The form a declaration is judged in: comments gone, escapes decoded. */
function judged(value: string): string {
  return cssUnescape(value.replace(/\/\*[\s\S]*?\*\//g, ""));
}

/** Declarations that can move an element over the page or load a resource.
 *  Shared by every authored-CSS surface; a surface may ban more. */
export const OVERLAY_CSS_PROPS: ReadonlySet<string> = new Set([
  "position", "inset", "inset-block", "inset-inline",
  "inset-block-start", "inset-block-end", "inset-inline-start", "inset-inline-end",
  "top", "left", "right", "bottom", "z-index",
  "behavior", "-moz-binding",
]);

/** A table cell has no legitimate transform: `scale(50)` paints it over the
 *  whole question without any positioning declaration. (A diagram node, by
 *  contrast, is placed by its transform, so mermaid does not ban these.) */
export const CELL_CSS_PROPS: ReadonlySet<string> = new Set([
  ...OVERLAY_CSS_PROPS,
  "transform", "translate", "scale", "rotate", "zoom",
]);

export interface ScrubCssOptions {
  /** Property names to drop (compared after unescaping, lower-cased). */
  bannedProps: ReadonlySet<string>;
  /** Keep `url(#fragment)` paint-server references (diagram fills). Any
   *  other `url()` is a network load and always drops. */
  allowFragmentUrl?: boolean;
}

/** Drop the declarations a surface may not carry; keep the rest verbatim. */
export function scrubCssDeclarations(css: string, options: ScrubCssOptions): string {
  return css
    .split(";")
    .filter((decl) => {
      const colon = decl.indexOf(":");
      if (colon < 0) return decl.trim() === "";
      const prop = judged(decl.slice(0, colon)).trim().toLowerCase();
      if (options.bannedProps.has(prop)) return false;
      const value = judged(decl.slice(colon + 1));
      // Whitespace inside a function name is not valid CSS, but judging the
      // compact form costs nothing and refuses the spelling either way.
      const compact = value.replace(/[\u0000-\u0020]/g, "");
      if (/expression\(|javascript:|vbscript:|-moz-binding/i.test(compact)) return false;
      // image-set()/cross-fade() load their string form with no url() at all.
      if (/(?:-webkit-)?image-set\(|cross-fade\(/i.test(compact)) return false;
      const urls = compact.match(/url\([^)]*\)?/gi) ?? [];
      return urls.every((url) => options.allowFragmentUrl === true && /^url\(["']?#/i.test(url));
    })
    .join(";");
}

interface HastNode {
  type?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: unknown[];
}

/**
 * Rehype plugin for the markdown pipelines, run on the sanitized tree:
 *
 *   - th/td `style` values go through the declaration scrubber above (the
 *     schema permits the attribute for authored shading/alignment but never
 *     judges its values);
 *   - an authored `<iframe>` is pinned to the authored-frame sandbox with no
 *     referrer. The schema deliberately strips authored sandbox/allow
 *     attributes so content cannot dictate its own frame rights — but then
 *     the serialized HTML carried a bare, unsandboxed frame, and any surface
 *     that injects this HTML would load a same-origin `src` with the app's
 *     origin. The rights are owned here instead, in the output itself.
 */
export function authoredHtmlScrubber() {
  const visit = (node: HastNode): void => {
    if (node.type === "element") {
      if (node.tagName === "th" || node.tagName === "td") {
        const style = node.properties?.style;
        if (typeof style === "string") {
          const scrubbed = scrubCssDeclarations(style, { bannedProps: CELL_CSS_PROPS });
          if (scrubbed.trim()) node.properties!.style = scrubbed;
          else delete node.properties!.style;
        }
      } else if (node.tagName === "iframe") {
        node.properties = {
          ...(node.properties ?? {}),
          sandbox: AUTHORED_FRAME_SANDBOX,
          referrerPolicy: "no-referrer",
        };
        delete node.properties.srcDoc;
        delete node.properties.allow;
        delete node.properties.allowFullScreen;
      }
    }
    for (const child of node.children ?? []) visit(child as HastNode);
  };
  return (tree: unknown) => visit(tree as HastNode);
}
