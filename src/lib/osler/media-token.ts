/**
 * Short-lived media token (client side).
 *
 * Media elements cannot set a header, so the credential that authorizes an
 * `<img>`, `<video>` or pdf.js fetch has to travel in the URL. A URL is the
 * leakiest carrier a bearer can have — Workers Logs records the request line,
 * `Referer` hands it to any outbound link, it lands in browser history and in
 * whatever anyone shares — so what travels there is now this: a 15-minute token
 * minted from the device's session or its week-long guest credential (see
 * cloudflare/worker/src/guest-credential.ts), not the credential itself.
 *
 * The token is minted from the credential the device already holds, so it
 * grants nothing the credential did not. It lives in memory only: a reload
 * costs one POST, and a token worth minutes is not worth persisting.
 *
 * Refresh is silent and tied to the tab being visible: a timer re-mints at 12
 * of the 15 minutes, a hidden tab stops the timer entirely (a background tab
 * must not spend a request every 12 minutes), and coming back to the tab
 * refreshes on the spot. A 401 anywhere — a fetch, or an `<img>` that fires an
 * error event — mints once and retries that request once, then gives up
 * quietly.
 */

import {
  contentRequestHeaders,
  credentialCoversScope,
  ensureGuestCredential,
  isContentApiUrl,
  resolveContentApiUrl,
  withGuestCredential,
} from "./guest-credential";
import { pageScope, scopeFromPathname, scopedPath, type PageScope } from "./scope-path";

/** Re-mint this far into the token's life. The worker's TTL is 15 minutes; 12
 *  leaves three minutes of slack for a slow mint and a tab that was throttled. */
const REFRESH_AFTER_MS = 12 * 60 * 1000;
/** A token this close to expiry is treated as gone when a URL is built. */
const USABLE_MARGIN_MS = 30 * 1000;
/** A forced mint is rate-limited: an error storm (a page full of images whose
 *  token expired at the same moment) must cost one mint, not one per element. */
const FORCE_MINT_COOLDOWN_MS = 5_000;

let lastMintAt = 0;
/** Bumped on every successful mint. An element may retry once per generation,
 *  so a long lecture keeps working across refreshes while a genuinely broken
 *  URL still cannot loop. */
let generation = 0;

let cached: { token: string; expiresAt: number } | null = null;
let inFlight: Promise<string | null> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let listening = false;
let errorRetryInstalled = false;

/** The token to put in a URL right now, or null when there is none worth
 *  sending. Synchronous on purpose: URL builders run during render.
 *
 *  A cached token minted for another batch is not worth sending on this page:
 *  the Worker refuses its claim on this scope, and offering it here would
 *  also stop `ensureMediaToken` re-minting one that covers the page. */
export function mediaTokenValue(): string | null {
  if (!cached || cached.expiresAt - USABLE_MARGIN_MS <= Date.now()) return null;
  if (!credentialCoversScope(cached.token, pageScope())) return null;
  return cached.token;
}

/** The token a URL may carry: still valid, even if it is inside the margin that
 *  makes it not worth MINTING against. The distinction matters — falling back to
 *  the week-long guest credential for the last 30 seconds of every token would
 *  put the long credential back in URLs for half a minute out of every fifteen,
 *  which is the whole thing this module exists to avoid. A token that is still
 *  valid works; if it expires mid-flight, the 401 path mints and retries. */
function mediaTokenForUrl(scope: PageScope | null = pageScope()): string | null {
  if (!cached || cached.expiresAt <= Date.now()) return null;
  if (!credentialCoversScope(cached.token, scope)) return null;
  return cached.token;
}

/** Ensure this tab holds a usable media token. Concurrent callers share one
 *  request. `force` mints even when the current token still has time left — the
 *  fetch 401 path needs that, because a token can be invalid for a reason other
 *  than its clock (a guest epoch bump kills every credential at once). The mint
 *  STORM guard lives in the error handler instead, where storms come from. */
export async function ensureMediaToken(force = false): Promise<string | null> {
  const apiUrl = resolveContentApiUrl();
  if (!apiUrl) return null;
  if (!force) {
    const live = mediaTokenValue();
    if (live) {
      scheduleRefresh();
      return live;
    }
  }
  if (inFlight) return inFlight;
  lastMintAt = Date.now();
  inFlight = (async () => {
    try {
      // Mint through the page scope, like every content URL: the Worker stamps
      // the token with the scope it resolved, so an unscoped mint from a
      // member browsing a batch that is not their active one produced a token
      // for the wrong batch — refused on the very URLs it was minted for.
      const mintUrl = `${apiUrl}${scopedPath("/v1/media/token")}`;
      let headers = contentRequestHeaders();
      let res = await fetch(mintUrl, { method: "POST", headers, credentials: "omit" });
      if (res.status === 401) {
        // No usable credential: the media token is minted FROM one, so get
        // the week-long guest credential first and ask again. This must run
        // even when an Authorization header was sent — a signed-in tab whose
        // session has expired carries a bearer the worker rejects, and
        // skipping the fallback there left every content image on a bare,
        // unauthenticated URL (401) while pack JSON recovered through its
        // own guest-credential retry.
        await ensureGuestCredential(true);
        headers = contentRequestHeaders();
        res = await fetch(mintUrl, { method: "POST", headers, credentials: "omit" });
      }
      if (!res.ok) return null;
      const body = (await res.json()) as { token?: unknown; expiresAt?: unknown };
      if (typeof body?.token !== "string" || !body.token || typeof body.expiresAt !== "number") return null;
      cached = { token: body.token, expiresAt: body.expiresAt };
      generation += 1;
      installMediaErrorRetry();
      scheduleRefresh();
      return cached.token;
    } catch {
      return null;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Put the media token on a Worker content URL, replacing any guest credential
 *  already there. Falls back to the guest credential when no media token has
 *  been minted yet, so a first render still loads.
 *
 *  A token whose claim does not cover the URL's scope is never attached, and
 *  an existing `m` is stripped: left in place it would shadow the session
 *  header a fetch caller presents, for a refusal the URL asked for itself. */
export function withMediaToken(url: string): string {
  if (!isContentApiUrl(url)) return url;
  try {
    const parsed = new URL(url, typeof window !== "undefined" ? window.location.origin : undefined);
    const scope = scopeFromPathname(parsed.pathname) ?? pageScope();
    const token = mediaTokenForUrl(scope);
    if (!token) {
      warmMediaToken();
      if (parsed.searchParams.has("m")) {
        parsed.searchParams.delete("m");
        return withGuestCredential(parsed.toString());
      }
      return withGuestCredential(url);
    }
    parsed.searchParams.delete("g");
    parsed.searchParams.set("m", token);
    return parsed.toString();
  } catch {
    return url;
  }
}

/** First use of a content URL with no token in hand.
 *
 *  Only pages that fetch a pack or a manifest ever called `ensureMediaToken`,
 *  so a student who landed straight on a video or an article never minted one:
 *  every URL on that page carried the week-long guest credential, and the
 *  error listener that recovers a lecture whose token dies mid-playback was
 *  never installed either. This starts one mint in the background (the URL
 *  still renders immediately with the credential it has) and installs the
 *  listener first, so the very first error is recoverable.
 *
 *  Browser-only on purpose: the Node test bundles this module with no window,
 *  and a mint there would be a request the test did not ask for. */
let warmStarted = false;
function warmMediaToken(): void {
  if (warmStarted || typeof window === "undefined") return;
  warmStarted = true;
  installMediaErrorRetry();
  // A failed warm mint must not latch: the next content URL built after the
  // failure (a later question's image, a reconnect) gets to try again
  // instead of rendering bare URLs for the rest of the tab's life.
  void ensureMediaToken().then((token) => {
    if (!token) warmStarted = false;
  });
}

function scheduleRefresh(): void {
  if (typeof window === "undefined") return;
  listenForVisibility();
  if (timer !== null) clearTimeout(timer);
  timer = null;
  // A hidden tab does not run timers reliably anyway, and must not wake up to
  // spend a request: the visibility listener refreshes on the way back.
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  timer = setTimeout(() => {
    timer = null;
    void ensureMediaToken(true);
  }, REFRESH_AFTER_MS);
}

function listenForVisibility(): void {
  if (listening || typeof document === "undefined") return;
  listening = true;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      return;
    }
    // Back in front of the student. ensureMediaToken() mints only when the
    // token is gone, which after a long hide it is.
    void ensureMediaToken();
  });
}

/** One listener for every media element on the page: a 401 on an `<img>` or a
 *  `<video>` arrives as an `error` event on the element (it does not bubble,
 *  hence capture), and there is no fetch to retry. Mint once, rebuild the src,
 *  retry once, and stop. */
function installMediaErrorRetry(): void {
  if (errorRetryInstalled || typeof window === "undefined") return;
  errorRetryInstalled = true;
  window.addEventListener(
    "error",
    (event) => {
      const el = event.target;
      if (!(el instanceof HTMLImageElement || el instanceof HTMLVideoElement || el instanceof HTMLAudioElement)) return;
      const src = el.src || el.currentSrc || "";
      const apiUrl = resolveContentApiUrl();
      if (!apiUrl || !src.startsWith(apiUrl)) return;
      // One retry per token generation, not one per element forever: a lecture
      // that outlives several tokens must be able to recover each time, and a
      // URL that is broken for another reason still gets exactly one retry.
      const seen = String(generation);
      if (el.dataset.mediaTokenRetry === seen) return;
      el.dataset.mediaTokenRetry = seen;
      void retryMediaElement(el);
    },
    true,
  );
}

async function retryMediaElement(el: HTMLImageElement | HTMLVideoElement | HTMLAudioElement): Promise<void> {
  // The mint storm guard belongs here, where the storm comes from: a page full
  // of images whose token died together fires one error per element, and each
  // one forcing a mint would be hundreds of requests. Inside the cooldown the
  // elements reuse the token just minted and only rebuild their src.
  const cooling = Date.now() - lastMintAt < FORCE_MINT_COOLDOWN_MS;
  const reuse = cooling ? mediaTokenForUrl() : null;
  const token = reuse ?? (await ensureMediaToken(true));
  if (!token) return;
  const next = withMediaToken(el.src);
  if (!next || next === el.src) return;
  const streaming = el instanceof HTMLVideoElement || el instanceof HTMLAudioElement;
  if (!streaming) {
    el.src = next;
    return;
  }
  // A stream that already started keeps its place: swapping the URL of a
  // lecture a student is 40 minutes into must not send them back to the start.
  // (A token that expires mid-lecture only matters on the next seek or range
  // request, so the recovery happens at the position they are watching.)
  const resumeAt = el.currentTime;
  const wasPlaying = !el.paused && !el.ended;
  const restore = () => {
    try {
      if (resumeAt > 0 && Number.isFinite(resumeAt)) el.currentTime = resumeAt;
      if (wasPlaying) void el.play().catch(() => {});
    } catch {
      /* nothing to recover */
    }
  };
  el.src = next;
  if (resumeAt > 0) el.addEventListener("loadedmetadata", restore, { once: true });
  try {
    el.load();
  } catch {
    /* nothing to recover */
  }
  if (resumeAt <= 0) restore();
}
