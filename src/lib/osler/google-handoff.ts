/**
 * Binding a Google sign-in handoff to the browser that started it.
 *
 * The callback hands the app a single-use ticket in the URL fragment and
 * the app consumes it on load. Unbound, that ticket is a login-CSRF /
 * session-fixation link: anyone can mint one for their own account (start
 * Google sign-in, stop at the callback), send the fragment URL to a
 * victim, and the victim's browser signs itself into the attacker's
 * account — entering notes and progress there, or simply losing the
 * session it had.
 *
 * So starting the flow stores a fresh random nonce in this browser and
 * sends it to the worker's start route, which echoes it through the
 * OAuth state into the callback fragment (`#cloudAuth=<ticket>&bind=
 * <nonce>`) and binds the stored ticket hash to it. The app only
 * auto-consumes a fragment whose nonce is the one it stored, still
 * fresh; a ticket minted in another browser carries that browser's
 * nonce (or none) and is refused without being spent.
 */

/** localStorage key for the pending nonce (via `@/lib/osler/local`). */
export const GOOGLE_HANDOFF_BIND_KEY = "osler-google-handoff-bind";

/** How long a stored nonce stays usable — the worker's OAuth state TTL. */
export const GOOGLE_HANDOFF_BIND_TTL_MS = 10 * 60 * 1000;

/** The nonce shape both sides accept: opaque, URL-safe, unguessable. */
export const GOOGLE_HANDOFF_BIND_SHAPE = /^[A-Za-z0-9_-]{16,128}$/;

/** A fresh nonce for one Google sign-in attempt. */
export function newGoogleHandoffBind(): string {
  return `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, "");
}

/** What starting the flow stores, stamped so a stale nonce cannot be
 *  replayed by a later link. */
export function googleHandoffBindRecord(bind: string, nowMs: number): string {
  return JSON.stringify({ bind, at: nowMs });
}

/** The nonce in a `#cloudAuth=<ticket>&bind=<nonce>` fragment, or null. */
export function cloudAuthBindFromHash(hash: string): string | null {
  const match = hash.match(/^#cloudAuth=[^&]+&bind=([^&]+)/);
  if (!match) return null;
  try {
    const bind = decodeURIComponent(match[1]);
    return GOOGLE_HANDOFF_BIND_SHAPE.test(bind) ? bind : null;
  } catch {
    return null;
  }
}

/**
 * True only when the fragment's nonce is exactly the fresh one this
 * browser stored when it started the flow. Anything else — no stored
 * nonce, a different one, a stale one, a fragment with none — is a
 * ticket this browser did not ask for and must not auto-consume.
 */
export function googleHandoffBindMatches(
  stored: string | null,
  bind: string | null,
  nowMs: number,
): boolean {
  if (!stored || !bind || !GOOGLE_HANDOFF_BIND_SHAPE.test(bind)) return false;
  let parsed: { bind?: unknown; at?: unknown };
  try {
    parsed = JSON.parse(stored) as { bind?: unknown; at?: unknown };
  } catch {
    return false;
  }
  if (parsed.bind !== bind || typeof parsed.at !== "number") return false;
  return nowMs - parsed.at >= 0 && nowMs - parsed.at <= GOOGLE_HANDOFF_BIND_TTL_MS;
}
