/**
 * Guest credentials — a server-issued identity for a student who is using the
 * app without an account.
 *
 * The student site runs most sessions as local guests (no sign-up), but the
 * course content it reads is for students only: `/v1/content/*` and
 * `/v1/content-manifests/*` must not answer the open internet. A guest
 * therefore carries a credential the worker issued, and the worker accepts it
 * in place of a session on those routes.
 *
 * Design constraints, and how this meets them:
 *   * No D1 row per guest. The credential is a signed claim, not a record —
 *     minting costs one HMAC and no write, so guest traffic can never spend
 *     the account-wide daily row budget.
 *   * Survives a worker restart. Everything needed to verify it travels in
 *     the token; there is no in-memory or per-isolate state.
 *   * Not forgeable. HMAC-SHA-256 over the payload under a key DERIVED from
 *     JWT_SECRET (`guestKey`), so a session token's signature can never
 *     validate here and a guest token can never validate as a session.
 *   * Cheap to get. `POST /v1/guest/token` is rate-limited and Turnstile-
 *     gated when Turnstile is enabled; a guest never sees an account form.
 *
 * The credential grants exactly one thing: reading published course content.
 * It carries no user id, so it cannot reach any per-user data.
 *
 * ── Two kinds of token, one file ────────────────────────────────────────────
 *
 * A guest credential lives a week, and the client puts it in media URLs
 * (`?g=`) because an `<img>` or `<video>` cannot send a header. A URL is the
 * leakiest place a bearer can sit — Workers Logs records the request line,
 * `Referer` carries it to any outbound link, it lands in browser history and in
 * anything anyone shares — so what travels there is now a MEDIA token: the same
 * construction, 15 minutes, and its own key label and `typ`. The week-long
 * guest credential stays the device's identity and still works in a header (and
 * in a query, for clients that have not refreshed yet). Separate labels mean a
 * media token can never be presented as a guest credential or the reverse, and
 * neither can ever validate as a session JWT.
 */

import { currentGuestEpoch } from "./worker-plan";

const encoder = new TextEncoder();

/** How long an issued credential stays valid. A week keeps minting rare (one
 *  request per device per week) while a leaked URL is not a standing key to the
 *  content tree; the client renews before expiry and can renew a recently
 *  expired credential without a new bot check. */
export const GUEST_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** How long a media token stays valid. Short on purpose: it is the token that
 *  rides in a URL. Fifteen minutes is long enough that a lecture's images and
 *  a seeking video never re-mint mid-scroll (the client refreshes at 12), and
 *  short enough that a logged request line is worth almost nothing. */
export const MEDIA_TOKEN_TTL_MS = 15 * 60 * 1000;

/** Tokens are a payload + signature; anything longer than this is junk. */
const MAX_TOKEN_CHARS = 512;

const KEY_LABEL = "osler-guest-credential-v1";
const MEDIA_KEY_LABEL = "osler-media-token-v1";

/** How stale a credential may be and still renew itself without a bot check. */
export const GUEST_RENEW_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export interface GuestIdentity {
  /** Opaque per-credential id — the dedup key guest reports are counted under.
   *  Random per mint, so it links to no account and no device. */
  aid: string;
  /** Epoch ms at which the credential stops being accepted. */
  exp: number;
  /** Epoch ms of the FIRST credential in this renewal chain — carried forward
   *  by every renewal, so a chain has an age even though each credential is
   *  short-lived. 0 on a credential minted before this claim existed. */
  firstIssuedAt: number;
  /** The cohort the credential was minted for, or null on a credential that
   *  predates cohorts (which means the instance's default cohort). Content
   *  routes refuse a credential whose cohort is not the one the request is
   *  for — see cohortClaimMatches in tenant.ts. */
  cohort: string | null;
  /** The semester the credential was minted for, or null for the whole batch.
   *
   *  A semester is a content scope INSIDE a batch (year 4 holds semester 7 and
   *  semester 8, and their content differs), so a credential that carried only
   *  the batch would put a guest reading semester 8 onto the batch-wide scope:
   *  the right batch, the wrong content, and nothing in the response to notice.
   *  The guest picker and the invite link both carry the pair, which is why the
   *  credential does too. */
  semester: string | null;
}

/** A media token carries the same shape as a guest credential: the contributor
 *  id of the device it was minted for, and its deadline. */
export type MediaIdentity = GuestIdentity;

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let str = "";
  for (let i = 0; i < arr.length; i += 0x8000) str += String.fromCharCode.apply(null, [...arr.subarray(i, i + 0x8000)]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function unb64url(value: string): Uint8Array {
  const decoded = atob(value.replaceAll("-", "+").replaceAll("/", "_") + "===".slice((value.length + 3) % 4));
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i += 1) bytes[i] = decoded.charCodeAt(i);
  return bytes;
}

async function hmacBytes(key: string, value: string): Promise<string> {
  const imported = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", imported, encoder.encode(value)));
}

/** Constant-time string compare (signature check). */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The signing key, derived from the worker secret so guest tokens and
 *  sessions can never be substituted for one another. Cached per isolate:
 *  deriving it is one HMAC, and this runs on every content request. */
const keyCache = new Map<string, string>();
const mediaKeyCache = new Map<string, string>();

async function derivedKey(cache: Map<string, string>, secret: string, label: string): Promise<string> {
  const cached = cache.get(secret);
  if (cached) return cached;
  const derived = await hmacBytes(secret, label);
  if (cache.size > 4) cache.clear();
  cache.set(secret, derived);
  return derived;
}

async function guestKey(secret: string): Promise<string> {
  return derivedKey(keyCache, secret, KEY_LABEL);
}

async function mediaKey(secret: string): Promise<string> {
  return derivedKey(mediaKeyCache, secret, MEDIA_KEY_LABEL);
}

export interface GuestEnv {
  JWT_SECRET?: string;
}

interface SignedClaims {
  v?: unknown;
  typ?: unknown;
  aid?: unknown;
  ep?: unknown;
  exp?: unknown;
  /** When the chain this credential belongs to started. Absent on credentials
   *  minted before it existed. */
  iat?: unknown;
  /** The cohort the credential belongs to. Absent on credentials minted
   *  before cohorts existed, which are read as the default cohort. */
  coh?: unknown;
  /** The semester the credential belongs to. Absent means the whole batch,
   *  which is also what a credential minted before semesters existed means. */
  sem?: unknown;
}

/** Sign one claim set. `typ` is what keeps the token kinds apart on the way
 *  back in, alongside the key label they were signed under. `ep` is the guest
 *  epoch the token was minted under: bumping `worker.guestEpoch` makes every
 *  token signed before the bump fail verification, which is the revocation
 *  switch (see currentGuestEpoch). */
async function signClaims(key: string, typ: string, aid: string, exp: number, cohort?: string | null, firstIssuedAt?: number, semester?: string | null): Promise<string> {
  // `iat` is the chain's start, not this token's: a renewal passes the value it
  // read forward, so "how long has this device been renewing?" is answerable
  // without a D1 row per guest — the same trick `aid` uses to keep one guest
  // per device across renewals.
  const startedAt = typeof firstIssuedAt === "number" && Number.isFinite(firstIssuedAt) && firstIssuedAt > 0 ? Math.floor(firstIssuedAt) : Date.now();
  const payload = b64url(encoder.encode(JSON.stringify({ v: 1, typ, aid, iat: startedAt, exp, ep: currentGuestEpoch(), coh: cohort || null, sem: semester || null })));
  return `${payload}.${await hmacBytes(key, payload)}`;
}

/** Verify a signed claim set: signature, shape, kind and expiry. No I/O — a
 *  content request must not pay a D1 read to prove a student may read a pack.
 *
 *  `graceMs` accepts a token that expired recently, used only by the guest
 *  renewal path so a device that already held a credential can refresh it
 *  without a fresh bot check. */
async function verifyClaims(key: string, token: string | null | undefined, typ: string, graceMs: number): Promise<GuestIdentity | null> {
  if (!token || token.length > MAX_TOKEN_CHARS) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!safeEqual(signature, await hmacBytes(key, payload))) return null;
  let claims: SignedClaims;
  try {
    claims = JSON.parse(new TextDecoder().decode(unb64url(payload)));
  } catch {
    return null;
  }
  if (claims?.v !== 1 || claims?.typ !== typ) return null;
  // The epoch check is the kill switch: a token minted before an admin bump is
  // dead from the next config refresh on (a minute per isolate at most).
  const mintedEpoch = typeof claims.ep === "number" && Number.isFinite(claims.ep) ? Math.floor(claims.ep) : 0;
  if (mintedEpoch !== currentGuestEpoch()) return null;
  if (typeof claims.aid !== "string" || !claims.aid || typeof claims.exp !== "number") return null;
  if (claims.exp + Math.max(0, graceMs) <= Date.now()) return null;
  const cohort = typeof claims.coh === "string" && claims.coh ? claims.coh : null;
  const semester = typeof claims.sem === "string" && claims.sem ? claims.sem : null;
  const firstIssuedAt = typeof claims.iat === "number" && Number.isFinite(claims.iat) ? Math.floor(claims.iat) : 0;
  return { aid: claims.aid, exp: claims.exp, cohort, semester, firstIssuedAt };
}

/** Mint a credential. Returns null when the worker has no secret to sign
 *  with (an unconfigured instance, which never reaches here).
 *
 *  `aid` is the contributor id the credential carries (qbank-stats dedup,
 *  guest presence). A renewal presents the previous credential and passes its
 *  aid back in, so the id stays stable for the device across renewals —
 *  matching the persisted client UUID guests had before credentials existed,
 *  instead of re-counting the same guest every week. Carrying an aid over is
 *  safe: it is only ever taken from a token whose signature verified. */
export async function mintGuestToken(
  env: GuestEnv,
  ttlMs: number = GUEST_TOKEN_TTL_MS,
  aid: string = crypto.randomUUID(),
  cohort?: string | null,
  /** The chain's start, carried forward on a renewal. Omitted on a first mint. */
  firstIssuedAt?: number,
  /** The semester inside `cohort`, or null for the whole batch. */
  semester?: string | null,
): Promise<{ token: string; expiresAt: number } | null> {
  if (!env.JWT_SECRET) return null;
  const exp = Date.now() + ttlMs;
  return { token: await signClaims(await guestKey(env.JWT_SECRET), "guest", aid, exp, cohort, firstIssuedAt, semester), expiresAt: exp };
}

/** Verify a credential's signature, shape and expiry. */
export async function verifyGuestToken(env: GuestEnv, token: string | null | undefined, graceMs = 0): Promise<GuestIdentity | null> {
  if (!env.JWT_SECRET) return null;
  return verifyClaims(await guestKey(env.JWT_SECRET), token, "guest", graceMs);
}

/** Mint the short-lived token that may travel in a content URL. Same
 *  construction and the same "derive, never reuse the raw secret" rule as the
 *  guest credential, under its own label and `typ`; a fresh random aid unless
 *  the caller has one, so two media tokens for one device are unlinkable
 *  without the guest credential they were minted from. */
export async function mintMediaToken(env: GuestEnv, ttlMs: number = MEDIA_TOKEN_TTL_MS, aid: string = crypto.randomUUID(), cohort?: string | null, semester?: string | null): Promise<{ token: string; expiresAt: number } | null> {
  if (!env.JWT_SECRET) return null;
  const exp = Date.now() + ttlMs;
  return { token: await signClaims(await mediaKey(env.JWT_SECRET), "media", aid, exp, cohort, undefined, semester), expiresAt: exp };
}

/** Verify a media token. No I/O, like the guest check. */
export async function verifyMediaToken(env: GuestEnv, token: string | null | undefined): Promise<MediaIdentity | null> {
  if (!env.JWT_SECRET) return null;
  return verifyClaims(await mediaKey(env.JWT_SECRET), token, "media", 0);
}

/** Pull a credential off a request. Media elements (`<img>`, `<video>`,
 *  pdf.js) cannot set headers, so the query parameter is the primary carrier
 *  and the header serves fetch-based callers. */
export function guestTokenFromRequest(request: Request, url: URL): string | null {
  const header = request.headers.get("x-osler-guest");
  if (header) return header.trim() || null;
  const query = url.searchParams.get("g");
  return query ? query.trim() || null : null;
}

/** The media token in a content URL (`?m=`). Deliberately a different
 *  parameter from `?g=`: a URL carrying the week-long credential keeps working
 *  (older clients, and the fallback the client uses until it has a media
 *  token), and the two can never be confused for one another on the way in. */
export function mediaTokenFromRequest(url: URL): string | null {
  const query = url.searchParams.get("m");
  return query ? query.trim() || null : null;
}
