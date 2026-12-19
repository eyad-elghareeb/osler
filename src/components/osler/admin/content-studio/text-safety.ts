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

/** Bidi embeddings/overrides/isolates and the implicit-direction marks. */
const BIDI_CONTROLS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function hasControlChars(text: string): boolean {
  return new RegExp(CONTROL_CHARS.source).test(text);
}

/** Remove controls and bidi formatting; letters of every script stay. */
export function stripUnsafeText(text: string): string {
  return text.replace(CONTROL_CHARS, "").replace(BIDI_CONTROLS, "");
}
