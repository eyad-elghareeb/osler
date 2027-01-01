// ---------------------------------------------------------------------------
// Header and envelope hygiene for the relay, kept separate from the SMTP
// machinery so it can be tested without a socket (same reason auth.ts
// exists).
//
// Why this file exists: the recipient check used to be one regex excluding
// whitespace and a handful of specials, so C0 controls, parentheses,
// brackets and backslashes reached the `To:` header and the SMTP
// `RCPT TO:` line verbatim; the display name (FROM_NAME, which the setup
// UI lets an admin type) went into `From:` with no cleaning at all, so a
// value carrying CRLF or `<someone@else>` broke out of its header; and a
// subject that was itself an RFC 2047 encoded-word went out raw, so mail
// clients displayed a different subject from the one that was logged.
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

/**
 * RFC 2047: encode a header value as =?UTF-8?B?…?= so Arabic subjects
 * survive every relay. Plain printable ASCII goes out raw — an
 * encoded-word wrapper around plain "Osler" is an unusual fingerprint
 * that spam filters notice on a cold sender — unless the value carries
 * header syntax of its own (angle brackets, quotes, an encoded-word
 * literal, controls), in which case encoding is what keeps it one
 * value in one header.
 */
export function encodeHeaderValue(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value) && !/[<>"\\]/.test(value) && !value.includes("=?")) {
    return value;
  }
  return `=?UTF-8?B?${btoa(unescape(encodeURIComponent(value)))}?=`;
}

/** A subject as one header line: breaks and controls become spaces. */
export function cleanSubject(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u001F\u007F]+/g, " ").slice(0, 500);
}
