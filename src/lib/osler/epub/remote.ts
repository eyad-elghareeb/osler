/**
 * Remote-resource blocking for EPUB sections.
 *
 * A book is untrusted input. epubjs sandboxes scripts (`allowScriptedContent:
 * false`) and our CSP forbids them, but neither stops *network* access: an
 * `<img src="https://host/pixel">`, a remote stylesheet, a remote font or a
 * `@import` all load from the reader's browser the moment the section renders.
 * That leaks the reader's IP and reading activity to whoever wrote the book,
 * and a stylesheet is worse than a pixel — attribute selectors plus a
 * background URL can exfiltrate the text on the page, one character at a time.
 *
 * The app CSP admits `https:` on purpose (authored question images need it),
 * so the block has to happen here: every section's serialized markup passes
 * through `stripRemoteResources` before epubjs hands it to the iframe, so the
 * request is never made rather than cancelled afterwards.
 *
 * Only automatic loads are rewritten. `<a href>` is left alone: it costs
 * nothing until the reader clicks, and the reader already routes link clicks
 * through its own handler.
 */

/** A URL that leaves the device. Protocol-relative counts: it inherits https. */
const REMOTE_URL = /^(?:https?:)?\/\//i;

/** The placeholder each element gets instead. Anything that cannot fetch. */
const FRAME_PLACEHOLDER = "about:blank";
const RESOURCE_PLACEHOLDER = "data:,";

/** Elements that fetch on render, and the attributes that do it. */
const LOADING_ATTRS: Record<string, { attrs: readonly string[]; placeholder: string }> = {
  img: { attrs: ["src", "srcset"], placeholder: RESOURCE_PLACEHOLDER },
  image: { attrs: ["href", "xlink:href"], placeholder: RESOURCE_PLACEHOLDER },
  use: { attrs: ["href", "xlink:href"], placeholder: RESOURCE_PLACEHOLDER },
  link: { attrs: ["href"], placeholder: RESOURCE_PLACEHOLDER },
  script: { attrs: ["src"], placeholder: RESOURCE_PLACEHOLDER },
  iframe: { attrs: ["src"], placeholder: FRAME_PLACEHOLDER },
  frame: { attrs: ["src"], placeholder: FRAME_PLACEHOLDER },
  embed: { attrs: ["src"], placeholder: FRAME_PLACEHOLDER },
  object: { attrs: ["data"], placeholder: FRAME_PLACEHOLDER },
  video: { attrs: ["src", "poster"], placeholder: RESOURCE_PLACEHOLDER },
  audio: { attrs: ["src"], placeholder: RESOURCE_PLACEHOLDER },
  source: { attrs: ["src", "srcset"], placeholder: RESOURCE_PLACEHOLDER },
  track: { attrs: ["src"], placeholder: RESOURCE_PLACEHOLDER },
  input: { attrs: ["src"], placeholder: RESOURCE_PLACEHOLDER },
};

const TAG = /<([a-zA-Z][\w:.-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
const ATTR = /([\w:.-]+)(\s*=\s*)("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

/** `svg:image` and `xlink:href` are matched by their local name. */
function localName(name: string): string {
  const colon = name.lastIndexOf(":");
  return (colon === -1 ? name : name.slice(colon + 1)).toLowerCase();
}

/** srcset is a comma-separated list; drop the remote candidates, keep the rest. */
function stripSrcset(value: string): string | null {
  const kept = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry && !REMOTE_URL.test(entry));
  return kept.length ? kept.join(", ") : null;
}

function rewriteTag(name: string, attrs: string, rule: { attrs: readonly string[]; placeholder: string }): { attrs: string; blocked: number } {
  let blocked = 0;
  const next = attrs.replace(ATTR, (whole, attrName: string, eq: string, _quoted: string, dq?: string, sq?: string, bare?: string) => {
    const local = localName(attrName);
    if (!rule.attrs.includes(local)) return whole;
    const value = dq ?? sq ?? bare ?? "";
    if (local === "srcset") {
      // A remote candidate can sit anywhere in the list, so the whole set is
      // filtered rather than tested at its head.
      const kept = stripSrcset(value);
      if (kept === value) return whole;
      blocked++;
      return `${attrName}${eq}"${kept ?? ""}"`;
    }
    if (!REMOTE_URL.test(value.trim())) return whole;
    blocked++;
    return `${attrName}${eq}"${rule.placeholder}"`;
  });
  return { attrs: next, blocked };
}

/** `url(https://…)` and `@import "https://…"` inside a style block or attribute. */
const CSS_URL = /url\(\s*(['"]?)(?:https?:)?\/\/[^)'"]*\1\s*\)/gi;
const CSS_IMPORT = /@import\s+(?:url\(\s*)?(['"])(?:https?:)?\/\/[^'"]*\1\s*\)?\s*;?/gi;

export interface StripResult {
  markup: string;
  /** How many remote references were neutralised — for logging and tests. */
  blocked: number;
}

/**
 * Neutralise every remote reference in one section's serialized markup.
 * Returns the markup unchanged when there is nothing to block, so the common
 * case costs one pass and no reallocation of the string's shape.
 */
export function stripRemoteResources(markup: string): StripResult {
  if (typeof markup !== "string" || !markup) return { markup, blocked: 0 };
  let blocked = 0;
  const rewritten = markup.replace(TAG, (whole, rawName: string, rawAttrs: string) => {
    const name = localName(rawName);
    const rule = LOADING_ATTRS[name];
    if (!rule) return whole;
    const result = rewriteTag(name, rawAttrs, rule);
    blocked += result.blocked;
    return result.blocked ? `<${rawName}${result.attrs}>` : whole;
  });
  const withoutCss = rewritten.replace(CSS_URL, () => {
    blocked++;
    return 'url("")';
  }).replace(CSS_IMPORT, () => {
    blocked++;
    return "";
  });
  return { markup: withoutCss, blocked };
}

/**
 * Register the block on a book's spine. epubjs builds every `Section` with the
 * spine's hooks, and `section.render()` resolves `section.output` *after* the
 * serialize hooks run — so assigning here is the supported way to change what
 * the iframe receives.
 */
export function installRemoteResourceBlock(book: {
  spine?: { hooks?: { serialize?: { register?: (fn: (output: string, section: { output?: string }) => void) => void } } };
}): void {
  const serialize = book?.spine?.hooks?.serialize;
  if (!serialize || typeof serialize.register !== "function") return;
  serialize.register((output: string, section: { output?: string }) => {
    const { markup, blocked } = stripRemoteResources(output);
    if (blocked) section.output = markup;
  });
}
