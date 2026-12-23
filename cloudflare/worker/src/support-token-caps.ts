/**
 * The caps both halves of a support-token read agree on.
 *
 * A guest support read is verified TWICE: once by the scope seam
 * (seam-identities.ts), which decides which batch the request acts in, and
 * once by the route (support.ts), which decides what it answers. The two
 * verifications must accept exactly the same credentials: a token the route
 * honours but the seam never checked would be answered with no scope bound,
 * and a body the seam reads unbounded is work done before any rate limit
 * runs. So the numbers live here, once, and both sides import them.
 *
 * The values are sized from what a real client sends, not from what the old
 * routes tolerated: a stored token is 43 chars (32 random bytes, b64url) or
 * a client-chosen 32–256, an id is at most 64, and the guest thread list
 * already pages at 20 — entries past the cap were never answered for, they
 * only cost the seam a D1 read each.
 */

/** How many `{ [id]: token }` body entries either side will look at. The
 *  seam's cost is one batched read for the whole set; the cap is what keeps
 *  a body from naming work the route will never do. */
export const SUPPORT_BODY_TOKEN_MAX_ENTRIES = 20;

/** A token outside this length is not a token either side hashes. The route
 *  used to hash any string it was handed, which is how a valid-length check
 *  in the seam alone could be walked around. */
export const SUPPORT_TOKEN_MIN_LENGTH = 16;
export const SUPPORT_TOKEN_MAX_LENGTH = 512;

/** Thread/ticket ids, both sides. */
export const SUPPORT_ID_MAX_LENGTH = 64;

/** Byte cap on a body-token read, seam and route alike. Twenty entries at
 *  the id/token maxima plus a 200-id status list fit well inside it; the
 *  point is that neither side buffers an unbounded body before the rate
 *  limit that guards the route has run. */
export const SUPPORT_BODY_MAX_BYTES = 48_000;

/** Byte cap on filing a ticket. A legit filing peaks around ~22KB (5KB
 *  message + 16KB QBank context + envelope); 48KB leaves 2x headroom. The
 *  seam reads the same clone to scope a follow-up, so it shares the cap:
 *  a filing the route would take must not lose its scope on the way in. */
export const SUPPORT_FILING_BODY_MAX_BYTES = 48_000;

export function plausibleSupportToken(token: unknown): token is string {
  return typeof token === "string" && token.length >= SUPPORT_TOKEN_MIN_LENGTH && token.length <= SUPPORT_TOKEN_MAX_LENGTH;
}

/**
 * The body entries either side may honour, in body order.
 *
 * The slice comes BEFORE the plausibility filter, deliberately: entry 21 is
 * not honoured even when entries 1–20 were junk, because the seam and the
 * route must agree on the set without either re-deriving it differently.
 */
export function supportBodyTokenEntries(accessTokens: unknown): [string, string][] {
  if (!accessTokens || typeof accessTokens !== "object") return [];
  return Object.entries(accessTokens as Record<string, unknown>)
    .slice(0, SUPPORT_BODY_TOKEN_MAX_ENTRIES)
    .filter((entry): entry is [string, string] =>
      entry[0].length > 0 && entry[0].length <= SUPPORT_ID_MAX_LENGTH && plausibleSupportToken(entry[1]));
}
