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

/**
 * A URL that leaves the device, judged the way the browser's URL parser
 * will judge it — not by its spelling. The section document's base is a
 * blob:/about: URL, so `https:host/path` with no slashes at all is already
 * an absolute remote URL there; backslashes count as slashes for special
 * schemes (`https:\\host`, `\\host`); tabs and newlines anywhere in the
 * value are stripped before parsing (`ht&#9;tps://…`); and leading C0
 * controls and spaces are dropped. Local references are relative, `data:`
 * or `blob:` — none of them starts with an http(s) scheme or a slash pair,
 * so those two shapes are the whole test.
 */
function isRemoteUrl(raw: string): boolean {
  const value = decodeEntities(raw)
    .replace(/[\t\n\r]/g, "")
    .replace(/^[\u0000-\u0020]+/, "");
  return /^https?:/i.test(value) || /^[/\\]{2}/.test(value);
}

/** The character references a serialized attribute can carry a scheme
 *  behind. One pass, so `&amp;#9;` (a literal `&#9;` in the value) is not
 *  decoded twice into the tab it merely spells. */
function decodeEntities(value: string): string {
  return value.replace(
    /&(?:#x([0-9a-f]+)|#(\d+)|(tab|newline|colon|sol|bsol|amp));/gi,
    (whole, hex?: string, dec?: string, named?: string) => {
      if (named) {
        return { tab: "\t", newline: "\n", colon: ":", sol: "/", bsol: "\\", amp: "&" }[
          named.toLowerCase() as "tab" | "newline" | "colon" | "sol" | "bsol" | "amp"
        ];
      }
      const code = hex ? parseInt(hex, 16) : Number(dec);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    },
  );
}

/** CSS escapes: `\:` is a colon, `\/` a slash, `\68 ` an `h`. A stylesheet
 *  that spells its tracker `url(https\:\/\/host)` fetches exactly what the
 *  plain spelling fetches. */
function cssUnescape(value: string): string {
  return value.replace(/\\(?:([0-9a-f]{1,6})\s?|(.))/gi, (_whole, hex?: string, ch?: string) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : (ch ?? ""),
  );
}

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
  // A remote <base> fetches nothing itself; it re-points every relative
  // reference after it at the network, including the ones this table
  // just judged local. about:blank cannot serve as a base, so the
  // document's own base takes over again.
  base: { attrs: ["href"], placeholder: FRAME_PLACEHOLDER },
  // The legacy presentational attribute still maps to background-image.
  body: { attrs: ["background"], placeholder: RESOURCE_PLACEHOLDER },
  table: { attrs: ["background"], placeholder: RESOURCE_PLACEHOLDER },
  tr: { attrs: ["background"], placeholder: RESOURCE_PLACEHOLDER },
  td: { attrs: ["background"], placeholder: RESOURCE_PLACEHOLDER },
  th: { attrs: ["background"], placeholder: RESOURCE_PLACEHOLDER },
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
    .filter((entry) => entry && !isRemoteUrl(entry));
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
    if (!isRemoteUrl(value)) return whole;
    blocked++;
    return `${attrName}${eq}"${rule.placeholder}"`;
  });
  return { attrs: next, blocked };
}

/**
 * A refresh `<meta>` navigates the section by itself — no click, no script
 * rights needed. Only a remote target is neutralised (the `content` is
 * emptied, so the refresh itself goes with it); a bare timed reload of the
 * same section is the book's own business.
 */
function rewriteMetaRefresh(attrs: string): { attrs: string; blocked: number } {
  let equiv = "";
  let content: string | null = null;
  for (const match of attrs.matchAll(new RegExp(ATTR.source, "g"))) {
    const value = match[4] ?? match[5] ?? match[6] ?? "";
    if (localName(match[1]) === "http-equiv") equiv = decodeEntities(value).trim().toLowerCase();
    if (localName(match[1]) === "content") content = value;
  }
  if (equiv !== "refresh" || content === null) return { attrs, blocked: 0 };
  const target = /url\s*=\s*(.+)$/i.exec(decodeEntities(content))?.[1]?.trim().replace(/^['"]|['"]$/g, "");
  if (!target || !isRemoteUrl(target)) return { attrs, blocked: 0 };
  const next = attrs.replace(ATTR, (whole, attrName: string, eq: string) =>
    localName(attrName) === "content" ? `${attrName}${eq}""` : whole,
  );
  return { attrs: next, blocked: 1 };
}

/** `url(…)` and `@import "…"` inside a style block or attribute. The
 *  target is captured and judged after CSS unescaping, so an escaped
 *  spelling cannot walk past a plain-text match. */
const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi;
const CSS_IMPORT = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^\s;]+))\s*\)?\s*;?/gi;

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
    if (name === "meta") {
      const result = rewriteMetaRefresh(rawAttrs);
      blocked += result.blocked;
      return result.blocked ? `<${rawName}${result.attrs}>` : whole;
    }
    const rule = LOADING_ATTRS[name];
    if (!rule) return whole;
    const result = rewriteTag(name, rawAttrs, rule);
    blocked += result.blocked;
    return result.blocked ? `<${rawName}${result.attrs}>` : whole;
  });
  const withoutCss = rewritten
    .replace(CSS_IMPORT, (whole, dq?: string, sq?: string, bare?: string) => {
      if (!isRemoteUrl(cssUnescape(dq ?? sq ?? bare ?? ""))) return whole;
      blocked++;
      return "";
    })
    .replace(CSS_URL, (whole, dq?: string, sq?: string, bare?: string) => {
      if (!isRemoteUrl(cssUnescape(dq ?? sq ?? bare ?? ""))) return whole;
      blocked++;
      return 'url("")';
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
