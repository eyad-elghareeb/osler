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
 */

const encoder = new TextEncoder();

/** How long an issued credential stays valid. A week keeps minting rare (one
 *  request per device per week) while a leaked URL is not a standing key to the
 *  content tree; the client renews before expiry and can renew a recently
 *  expired credential without a new bot check. */
export const GUEST_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Tokens are a payload + signature; anything longer than this is junk. */
const MAX_TOKEN_CHARS = 512;

const KEY_LABEL = "osler-guest-credential-v1";

/** How stale a credential may be and still renew itself without a bot check. */
export const GUEST_RENEW_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export interface GuestIdentity {
  /** Opaque per-credential id — the dedup key guest reports are counted under.
   *  Random per mint, so it links to no account and no device. */
  aid: string;
  /** Epoch ms at which the credential stops being accepted. */
  exp: number;
}

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let str = "";
  for (let i = 0; i < arr.length; i += 0x8000) str += String.fromCharCode.apply(null, [...arr.subarray(i, i + 0x8000)]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function unb64url(value: string): Uint8Array {
  const decoded = atob(value.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((value.length + 3) % 4));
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
async function guestKey(secret: string): Promise<string> {
  const cached = keyCache.get(secret);
  if (cached) return cached;
  const derived = await hmacBytes(secret, KEY_LABEL);
  if (keyCache.size > 4) keyCache.clear();
  keyCache.set(secret, derived);
  return derived;
}

export interface GuestEnv {
  JWT_SECRET?: string;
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
export async function mintGuestToken(env: GuestEnv, ttlMs: number = GUEST_TOKEN_TTL_MS, aid: string = crypto.randomUUID()): Promise<{ token: string; expiresAt: number } | null> {
  if (!env.JWT_SECRET) return null;
  const exp = Date.now() + ttlMs;
  const payload = b64url(encoder.encode(JSON.stringify({ v: 1, typ: "guest", aid, iat: Date.now(), exp })));
  return { token: `${payload}.${await hmacBytes(await guestKey(env.JWT_SECRET), payload)}`, expiresAt: exp };
}

/** Verify a credential's signature, shape and expiry. No I/O: a content
 *  request must not pay a D1 read to prove a guest may read a pack.
 *
 *  `graceMs` accepts a credential that expired recently — used only by the
 *  renewal path, so a device that already held a credential can refresh it
 *  without a fresh bot check. */
export async function verifyGuestToken(env: GuestEnv, token: string | null | undefined, graceMs = 0): Promise<GuestIdentity | null> {
  if (!token || !env.JWT_SECRET || token.length > MAX_TOKEN_CHARS) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!safeEqual(signature, await hmacBytes(await guestKey(env.JWT_SECRET), payload))) return null;
  let claims: { v?: unknown; typ?: unknown; aid?: unknown; exp?: unknown };
  try {
    claims = JSON.parse(new TextDecoder().decode(unb64url(payload)));
  } catch {
    return null;
  }
  if (claims?.v !== 1 || claims?.typ !== "guest") return null;
  if (typeof claims.aid !== "string" || !claims.aid || typeof claims.exp !== "number") return null;
  if (claims.exp + Math.max(0, graceMs) <= Date.now()) return null;
  return { aid: claims.aid, exp: claims.exp };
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
