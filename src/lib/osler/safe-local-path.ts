/**
 * Same-origin path guards for redirect targets a link can carry (`?next=`
 * after login, `?from=` back out of the PDF reader).
 *
 * Deliberately dependency-free, like `pdf-file`: the login page, the route
 * guard and the route table all need this one rule, and none of them should
 * pull a heavier module in for it. It used to be copied into the login page
 * and the route guard with a "must match exactly" note — and both copies
 * missed the spelling the service worker's push-navigate guard already knew:
 * the URL parser strips tabs and newlines anywhere in the string, so
 * "/\t/evil.example" resolves to https://evil.example/, a protocol-relative
 * host wearing a control character. Control characters are therefore refused
 * anywhere in the target, not just checked at the front.
 */

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * Validate that a `next` redirect target is a same-origin relative path.
 * Blocks open-redirect via `?next=https://evil.com`, `?next=//evil.com` and
 * the control-character spellings of the latter (`?next=/%09/evil.com`).
 * Also rejects `next=/login` to prevent infinite redirect loops.
 */
export function isSafeLocalPath(input: string | null | undefined): input is string {
  if (!input || typeof input !== "string") return false;
  if (input.length === 0 || input.length > 1024) return false;
  if (CONTROL_CHARACTERS.test(input)) return false;
  if (!input.startsWith("/")) return false;
  if (input.startsWith("//")) return false;
  if (input.startsWith("/\\")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input)) return false;
  // Reject next=/login (or /login?...) to prevent redirect loops.
  if (input === "/login" || input.startsWith("/login?") || input.startsWith("/login/")) return false;
  return true;
}

/** A return path is only ever a same-origin absolute path. Anything
 *  else — a scheme, a protocol-relative host, a backslash trick, a
 *  control-character spelling of one — is not a place inside Osler and
 *  is dropped, so a shared `?from=` link cannot turn the reader's back
 *  button into an open redirect. */
export function safeReturnPath(raw: string | null | undefined): string | null {
  if (!raw || CONTROL_CHARACTERS.test(raw)) return null;
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return null;
  return raw;
}
