/**
 * Guest content credential (client side).
 *
 * Course content on a cloud instance is served to students only — signed in or
 * not. A guest has no session, so the worker issues a signed credential the
 * content routes accept (see cloudflare/worker/src/guest-credential.ts). This
 * module gets one, keeps it in localStorage, and hands it to every content
 * request.
 *
 * Why the credential rides in the URL (`?g=`) as well as a header: images,
 * video, audio and pdf.js all fetch through the browser, and none of them can
 * set an Authorization header. One credential in the URL covers those and the
 * plain fetch paths at once. It is a bearer capability to read public course
 * material, not an identity — it carries no user id, expires in a week, and
 * grants nothing else.
 *
 * Minting is cheap and idempotent: one POST, one HMAC on the worker, no row.
 * A renewal presents the previous credential so a Turnstile-gated instance does
 * not have to re-challenge a device that already holds one.
 */

import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";
import { getConfig } from "./config";
import { pageScope, scopeFromPathname, type PageScope } from "./scope-path";

const STORAGE_KEY = "osler-guest-credential";
/** Renew this long before expiry, so a student never hits a 401 mid-pack. */
const RENEW_MARGIN_MS = 12 * 60 * 60 * 1000;
/** How long a stale credential may still be presented for a renewal (a laptop
 *  that was closed for a week should not need the bot check again). */
const RENEW_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export interface GuestCredential {
  token: string;
  expiresAt: number;
}

let cached: GuestCredential | null = null;
let readFromStorage = false;
let inFlight: Promise<string | null> | null = null;

/** The Worker API base for this instance, or null when content is bundled. */
export function resolveContentApiUrl(): string | null {
  try {
    if (typeof process !== "undefined" && process.env.NEXT_PUBLIC_CLOUD_API_URL) {
      return process.env.NEXT_PUBLIC_CLOUD_API_URL.replace(/\/$/, "");
    }
    const cfg = getConfig();
    if (cfg.cloud?.enabled && cfg.cloud.apiUrl) return cfg.cloud.apiUrl.replace(/\/$/, "");
  } catch {
    /* no config yet */
  }
  return null;
}

/** Is this URL on the content API? Origin comparison, not startsWith:
 *  "https://api.example.evil.com" starts with "https://api.example" and
 *  must never receive a credential header or token. */
export function isContentApiUrl(url: string): boolean {
  const apiUrl = resolveContentApiUrl();
  if (!apiUrl) return false;
  try {
    const target = new URL(url, typeof window !== "undefined" ? window.location.origin : undefined);
    const api = new URL(apiUrl);
    if (target.origin !== api.origin) return false;
    const base = api.pathname.replace(/\/$/, "");
    return base === "" || target.pathname === base || target.pathname.startsWith(base + "/");
  } catch {
    return false;
  }
}

function readStorage(): GuestCredential | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = readLocal(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<GuestCredential>;
    if (typeof parsed?.token !== "string" || !parsed.token || typeof parsed.expiresAt !== "number") return null;
    return { token: parsed.token, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}

function writeStorage(value: GuestCredential | null): void {
  if (typeof window === "undefined") return;
  try {
    if (value) writeLocal(STORAGE_KEY, JSON.stringify(value));
    else removeLocal(STORAGE_KEY);
  } catch {
    /* private mode / quota — the in-memory copy still works for this session */
  }
}

function current(): GuestCredential | null {
  if (!readFromStorage) {
    cached = readStorage();
    readFromStorage = true;
  }
  return cached;
}

/** The credential to use right now, or null when there is none worth sending.
 *  Synchronous on purpose: URL builders run during render.
 *
 *  Validity is the only test here — a credential with an hour of life left is
 *  still sent, because render-time builders (images, video, pdf.js) have no
 *  retry when the worker answers 401, and withholding a still-valid credential
 *  from them broke media for the last RENEW_MARGIN_MS of every token's life.
 *  Renewing early is ensureGuestCredential's job, on the async paths that can
 *  wait for a mint. */
export function guestCredentialToken(): string | null {
  const value = current();
  if (!value || value.expiresAt <= Date.now()) return null;
  return value.token;
}

/** Header form, for fetch callers. Empty object when there is no credential. */
export function guestCredentialHeaders(): Record<string, string> {
  const token = guestCredentialToken();
  return token ? { "x-osler-guest": token } : {};
}

/** Reader for this tab's signed-in session bearer, registered by the cloud
 *  session store (./cloud/session-store.ts).
 *
 *  A hook rather than an import on purpose: this module sits underneath every
 *  content URL builder and is bundled on its own by several build tests, so it
 *  must not pull the storage graph in behind it. */
let sessionBearerReader: (() => string | null) | null = null;

/** Register the session bearer reader. Called once by the session store. */
export function setSessionBearerReader(reader: () => string | null): void {
  sessionBearerReader = reader;
}

/** This tab's signed-in session bearer, or null for a guest tab (or when the
 *  session store has not been loaded yet, which only costs the fallback). */
function sessionBearer(): string | null {
  if (!sessionBearerReader) return null;
  try {
    return sessionBearerReader();
  } catch {
    return null;
  }
}

/** The batch/semester claim a guest or media token carries, read WITHOUT
 *  verifying it. The signature is the Worker's to check; this only decides
 *  which credential to present, so a forged claim can at most make the client
 *  present a credential the Worker then refuses — it can never widen access.
 *  A token that does not decode, or predates cohorts, claims the default
 *  cohort and no semester, exactly as the Worker reads it. */
export function credentialScopeClaim(token: string): PageScope {
  try {
    const payload = token.slice(0, token.lastIndexOf("."));
    const decoded = atob(payload.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((payload.length + 3) % 4));
    const claims = JSON.parse(decoded) as { coh?: unknown; sem?: unknown };
    return {
      cohortId: typeof claims?.coh === "string" && claims.coh ? claims.coh : "default",
      semesterId: typeof claims?.sem === "string" && claims.sem ? claims.sem : null,
    };
  } catch {
    return { cohortId: "default", semesterId: null };
  }
}

/** Does this credential's claim cover the scope being read? The Worker's rule
 *  (resolveCohortContext): a guest/media claim must name the requested batch,
 *  and the requested semester when one is named. No scope named — an unscoped
 *  page or URL — is covered by any claim, because the credential itself then
 *  decides the scope. */
export function credentialCoversScope(token: string, scope: PageScope | null): boolean {
  if (!scope) return true;
  const claim = credentialScopeClaim(token);
  if (claim.cohortId !== scope.cohortId) return false;
  return !scope.semesterId || claim.semesterId === scope.semesterId;
}

/** Headers for a fetch-based content request: the guest credential when this
 *  device holds one that covers the page scope, otherwise the session bearer.
 *
 *  Never both: `authorization` is a custom header, and sending it turns a
 *  simple cross-origin GET into a preflighted one, which costs an extra
 *  request on every distinct content path — so the cheap guest credential
 *  stays the presenter whenever it can actually open this page's batch.
 *
 *  The exception is the downgrade this once caused: a signed-in member of a
 *  non-default batch whose device also held a default-cohort guest credential
 *  presented the guest credential on their own batch's pages, and the Worker
 *  refused it `cohort_forbidden` — the member was read as a guest of another
 *  batch. A credential that does not cover the page scope must never shadow
 *  the session, so there the bearer rides instead. */
export function contentRequestHeaders(): Record<string, string> {
  // A signed-in session always presents itself. The guest credential
  // used to win whenever its claim covered the page scope, so a student
  // who browsed as a guest and then signed in kept reading as a guest:
  // paid packs refused as "needs an account", attempts recorded against
  // nobody, and the cohort they switched into judged by a credential
  // minted before the switch. The preflight the bearer costs is cached
  // by the browser; reading as the wrong identity is not a saving.
  const bearer = sessionBearer();
  if (bearer) return { authorization: `Bearer ${bearer}` };
  const token = guestCredentialToken();
  return token ? { "x-osler-guest": token } : {};
}

/** Append the credential to a Worker content URL. Local `/osler-content/`
 *  URLs and other origins are returned untouched.
 *
 *  A credential whose claim does not cover the URL's scope (or the page's,
 *  when the URL names none) is never attached, and an existing `g` is
 *  stripped: it could only earn a `cohort_forbidden`, and left in place it
 *  would shadow the session header a fetch caller presents instead. */
export function withGuestCredential(url: string): string {
  if (!isContentApiUrl(url)) return url;
  // Signed in, the session is the identity (see contentRequestHeaders):
  // attaching a covering guest credential to an <img>/media URL made
  // the Worker read the member as a guest of that scope.
  const token = sessionBearer() ? null : guestCredentialToken();
  try {
    const parsed = new URL(url, typeof window !== "undefined" ? window.location.origin : undefined);
    const scope = scopeFromPathname(parsed.pathname) ?? pageScope();
    if (!token || !credentialCoversScope(token, scope)) {
      if (!parsed.searchParams.has("g")) return url;
      parsed.searchParams.delete("g");
      return parsed.toString();
    }
    // REPLACE an existing `g`, never keep it: the retry after a 401 is handed
    // a URL built with the credential that just failed, and appending a second
    // one would leave the stale token first in line.
    parsed.searchParams.set("g", token);
    return parsed.toString();
  } catch {
    return url;
  }
}

/** Adopt a credential the worker returned from another call (guest Turnstile
 *  verification hands one back), so the login path needs no second request. */
export function adoptGuestCredential(token: unknown, expiresAt: unknown): void {
  if (typeof token !== "string" || !token) return;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return;
  cached = { token, expiresAt };
  readFromStorage = true;
  writeStorage(cached);
}

/**
 * Ensure this device holds a usable credential. Returns the token, or null when
 * the instance has no cloud content (nothing to authorize) or the mint failed.
 * Concurrent callers share one request.
 */
export async function ensureGuestCredential(force = false): Promise<string | null> {
  const apiUrl = resolveContentApiUrl();
  if (!apiUrl) return null;
  if (!force) {
    // Renew inside the margin so async callers never receive a credential
    // that is about to expire — but a still-valid one is never withheld from
    // the synchronous builders (see guestCredentialToken).
    const existing = current();
    if (existing && existing.expiresAt - RENEW_MARGIN_MS > Date.now()) return existing.token;
  }
  if (inFlight) return inFlight;
  const previous = current();
  const renewable = previous && previous.expiresAt + RENEW_GRACE_MS > Date.now() ? previous.token : null;
  inFlight = (async () => {
    try {
      const bearer = sessionBearer();
      const res = await fetch(`${apiUrl}/v1/guest/token`, {
        method: "POST",
        // A signed-in student mints on the strength of the session: the worker
        // skips Turnstile for an authenticated caller, so a fresh browser with
        // no credential yet is not sent to a widget it has no way to reach.
        headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
        body: JSON.stringify(renewable ? { refresh: renewable } : {}),
        credentials: "omit",
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { token?: unknown; expiresAt?: unknown };
      adoptGuestCredential(body?.token, body?.expiresAt);
      return typeof body?.token === "string" ? body.token : null;
    } catch {
      return null;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}
