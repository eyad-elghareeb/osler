/**
 * Find `Function("return this")` in minified client code and judge its shape.
 *
 * Why shape and not a package name: a production build ships no sourcemaps
 * (`productionBrowserSourceMaps: false` in next.config.ts), so a hit inside a
 * chunk cannot be traced back to the dependency it came from at scan time. What
 * can be decided without a map is whether the hit is the benign globalThis
 * fallback or a bare string-to-code gadget:
 *
 *   guarded  `typeof globalThis !== "undefined" ? globalThis : Function("return this")()`
 *            (minified: `typeof globalThis<"u"?globalThis:Function("return this")()`)
 *            The constructor is only reached on an engine with no `globalThis`,
 *            which no browser this app supports is. These dependencies ship it:
 *            mermaid, next, epubjs, pdfjs-dist, jspdf, recharts, @milkdown/crepe,
 *            html5-qrcode.
 *
 *   bare     every other occurrence: no globalThis guard in front of it. That is
 *            the shape a string-to-code gadget needs, so it fails the audit.
 *
 * Blind spots, stated so a green is not read as more than it is: this looks for
 * one needle. A library that builds a function from a string some other way
 * (`new Function(...)` with a computed body, `eval`, `setTimeout("...")`, an
 * indirect `[].filter.constructor(...)`) is not detected here. The audit answers
 * "no unguarded Function('return this') in the shipped chunks", nothing wider.
 */

const NEEDLE = /Function\s*\(\s*(["'])return this\1\s*\)/g;

/** The guard that makes the constructor unreachable in a browser. */
const GUARD = /globalThis[^;{}]{0,32}\?\s*globalThis\s*:\s*$/;

/**
 * @param {string} text  chunk (or any JS) source
 * @param {string} [file] label copied onto every hit
 * @returns {{file: string, index: number, shape: "guarded"|"bare", window: string}[]}
 */
export function scanChunkText(text, file = "") {
  const hits = [];
  NEEDLE.lastIndex = 0;
  let match;
  while ((match = NEEDLE.exec(text)) !== null) {
    const before = text.slice(Math.max(0, match.index - 96), match.index);
    hits.push({
      file,
      index: match.index,
      shape: GUARD.test(before) ? "guarded" : "bare",
      window: text.slice(
        Math.max(0, match.index - 56),
        Math.min(text.length, match.index + match[0].length + 32),
      ),
    });
  }
  return hits;
}
