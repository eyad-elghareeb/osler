// ---------------------------------------------------------------------------
// Header and envelope hygiene for the relay, kept separate from the SMTP
// machinery so it can be tested without a socket (same reason auth.ts
// exists).
//
// Why this file exists: the recipient check used to be one regex excluding
// whitespace and a handful of specials, so C0 controls, parentheses,
// brackets and backslashes reached the `To:` header and the SMTP
// `RCPT TO:` line verbatim. Message construction (display-name quoting,
// RFC 2047 encoding) lives in mail.ts; what remains here is deciding
// which addresses and subjects may reach it at all.
// ---------------------------------------------------------------------------

/** RFC 5322 atext: the characters a dot-atom local part may carry. */
const ATEXT = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+$/;
/** One DNS label: alphanumerics and interior hyphens. */
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

/**
 * A single clean envelope address, or null. Dot-atom local part, dotted
 * domain of DNS labels, ASCII only (SMTPUTF8 is never negotiated with
 * Gmail, so a non-ASCII address could only fail later and louder), and
 * the RFC 5321 path ceiling. Anything else is refused before it can
 * reach a header or an SMTP command line.
 */
export function cleanAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const to = raw.trim();
  if (!to || to.length > 254) return null;
  const at = to.lastIndexOf("@");
  if (at <= 0 || at !== to.indexOf("@")) return null;
  const local = to.slice(0, at);
  const domain = to.slice(at + 1);
  if (local.length > 64) return null;
  if (!local.split(".").every((part) => ATEXT.test(part))) return null;
  const labels = domain.split(".");
  if (labels.length < 2) return null;
  if (!labels.every((label) => label.length <= 63 && LABEL.test(label))) return null;
  return to;
}

/** Bidi/zero-width spoofing characters: a subject (or display name)
 *  carrying them displays as different text than it contains. The
 *  same set identity names refuse (worker request-helpers
 *  validDisplayName): soft hyphen, combining grapheme joiner, Hangul
 *  fillers, Mongolian variation selectors, deprecated format
 *  controls, braille blank, halfwidth filler, specials and the
 *  shorthand/musical format controls all render as nothing in an
 *  inbox list. ZWNJ/ZWJ stay — real Arabic/Persian orthography and
 *  emoji sequencing, as in a display name. Keep the sets in step. */
export const INVISIBLE_CHARS = /[\u00AD\u034F\u061C\u115F\u1160\u180B-\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\u2800\u3164\uFFA0\uFFF0-\uFFF8\uFEFF\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}]/gu;

/** A subject as one header line: breaks and controls (C0 and C1)
 *  become spaces, bidi/zero-width spoofing characters are removed,
 *  and the length cap never halves an emoji. */
export function cleanSubject(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(INVISIBLE_CHARS, "").replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
    .slice(0, 500).replace(/[\ud800-\udbff]$/, "");
}
