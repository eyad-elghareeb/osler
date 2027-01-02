/**
 * Text safety for imported bundle metadata.
 *
 * Two problems, one place. Control characters (including NUL) have no business
 * in a title or an asset path, and they survive into R2 keys, DOM attributes
 * and log lines. Bidirectional overrides are the subtler one: U+202E makes the
 * rest of a string render right-to-left, so a pack titled
 * "Results\u202Egnp.exe" displays as "Resultsexe.png" in the admin list — an
 * operator reports "the app is broken", and nothing in the data looks wrong.
 *
 * Legitimate Arabic and Hebrew text is untouched: these ranges are the
 * formatting controls, not the letters.
 */

/** C0 and C1 controls, including NUL, tab, newline and DEL. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/** Bidi embeddings/overrides/isolates, the implicit-direction marks,
 *  and the rest of the invisible/format set identity names refuse
 *  (worker request-helpers validDisplayName): soft hyphen, combining
 *  grapheme joiner, Hangul fillers, Mongolian variation selectors,
 *  deprecated format controls, braille blank, halfwidth filler,
 *  specials and shorthand/musical format controls render as nothing
 *  while splitting a pack title in the admin list. ZWNJ/ZWJ stay —
 *  Arabic/Persian orthography and emoji sequencing. */
const BIDI_CONTROLS = /[\u00ad\u034f\u061c\u115f\u1160\u180b-\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\uffa0\ufff0-\ufff8\ufeff\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}]/gu;

export function hasControlChars(text: string): boolean {
  return new RegExp(CONTROL_CHARS.source).test(text);
}

/** Remove controls and bidi formatting; letters of every script stay. */
export function stripUnsafeText(text: string): string {
  return text.replace(CONTROL_CHARS, "").replace(BIDI_CONTROLS, "");
}
