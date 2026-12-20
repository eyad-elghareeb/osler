/**
 * Find `Function("return this")` in minified client code and judge its shape.
 *
 * Why shape and not a package name: a production build ships no sourcemaps
 * (`productionBrowserSourceMaps: false` in next.config.ts), so a hit inside a
 * chunk cannot be traced back to the dependency it came from at scan time. What
 * can be decided without a map is whether the hit is the benign global-object
 * fallback or a bare string-to-code gadget.
 *
 * A hit is guarded when the printed window carries evidence that a global object
 * is proved to exist before the constructor can run. The evidence is one of:
 *
 *   - a typeof test on an expression paired with that same expression as a
 *     truthiness operand: `"object"==typeof t&&t`, `"object"==typeof t.e&&t.e`,
 *     `"u">typeof self&&self.self==self`, `typeof self&&self`, or the ternary
 *     `typeof globalThis<"u"?globalThis:Function("return this")()`;
 *   - `self.Object===Object&&self` (lodash's freeSelf test);
 *   - `self.self==self`.
 *
 * The expression in the typeof test does not have to be self, window or
 * globalThis. In a minified chunk it is usually a parameter or a member of one,
 * so the rule captures it and compares it with itself. That is what makes the
 * five shapes CI found on 11ed28a3 recogniseable: one of them has no typeof at
 * all, and two test a parameter called `t`.
 *
 * Everything else is bare and fails the audit — including `x||Function("return
 * this")()` with no global test in the window, and including a call whose
 * evidence sits outside the window. The window is the evidence scope, it is one
 * fixed size for every hit, and this module never grows it to find a test: what
 * a reader sees and what the rule judges are the same span by construction.
 *
 * A guarded hit is recognised by a local shape rule, not by proof of semantics.
 * The guards are minified identifiers defined elsewhere in the chunk, so what is
 * checked is the idiom in the window, not that the identifier holds a global. A
 * green means no bare Function("return this") in the shipped chunks and nothing
 * wider. What enforces "no eval in the client" is the browser: page scripts run
 * under a script-src with no 'unsafe-eval', so eval in a chunk is refused
 * whatever this says. This scan is the early alarm for the one shape a
 * dependency polyfill introduces.
 *
 * Blind spots, stated so a green is not read as more than it is:
 *
 *   - one needle. A library that builds a function from a string some other way
 *     (`new Function(...)` with a computed body, `eval`, `setTimeout("...")`, an
 *     indirect `[].filter.constructor(...)`) is not detected here;
 *   - the evidence is a window, not a parse. A bare call sitting within the
 *     window after a guarded shape inherits that shape's evidence and is reported
 *     guarded. The real idiom needs this leniency — lodash's `freeSelf` is
 *     declared in an earlier statement, so the guard and the call are separated
 *     by a `;` in the minified output — and closing the gap would take a parser
 *     rather than a regex. It is a false negative this rule accepts knowingly.
 */

const NEEDLE = /Function\s*\(\s*(["'])return this\1\s*\)/g;

/**
 * The evidence scope, printed on every hit and judged on every hit. One fixed
 * constant, never adaptive. 120 covers the widest of the five shapes CI found
 * with room to spare (the furthest-back evidence among them sits about 60
 * characters before the constructor).
 */
export const WINDOW_BEFORE = 120;
export const WINDOW_AFTER = 40;

/**
 * The shapes that count as proof that a global exists. Order matters only for
 * the label printed in the audit output.
 */
const GUARDS = [
  {
    name: "typeof test paired with the same operand",
    re: /typeof\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)[^;]{0,24}?(?:&&|\?)\s*\1\b/,
  },
  { name: "self.Object===Object", re: /\.Object\s*===?\s*Object\b/ },
  { name: "self.self==self", re: /\.self\s*==\s*self\b/ },
];

/** @returns {string|null} the name of the guard found in `before`, or null. */
export function guardIn(before) {
  for (const guard of GUARDS) if (guard.re.test(before)) return guard.name;
  return null;
}

/**
 * @param {string} text  chunk (or any JS) source
 * @param {string} [file] label copied onto every hit
 * @returns {{file: string, index: number, shape: "guarded"|"bare", guard: string|null, window: string}[]}
 */
export function scanChunkText(text, file = "") {
  const hits = [];
  NEEDLE.lastIndex = 0;
  let match;
  while ((match = NEEDLE.exec(text)) !== null) {
    const start = Math.max(0, match.index - WINDOW_BEFORE);
    const before = text.slice(start, match.index);
    const guard = guardIn(before);
    hits.push({
      file,
      index: match.index,
      shape: guard ? "guarded" : "bare",
      guard,
      window: text.slice(start, Math.min(text.length, match.index + match[0].length + WINDOW_AFTER)),
    });
  }
  return hits;
}
