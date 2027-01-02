/// <reference lib="webworker" />

/**
 * Osler Service Worker
 *
 * Built by `scripts/build-sw.js` (esbuild) into `public/sw.js`.
 *
 * Architecture notes:
 *   - We use the `serwist` runtime library (NOT `@serwist/turbopack`,
 *     which is tightly coupled to Next.js's build pipeline and doesn't
 *     support `output: "export"`).
 *   - Precache manifest is empty — we rely on runtime caching only.
 *     This keeps the SW small and avoids the need for the turbopack
 *     precache injection.
 *   - The Osler app is a static export hosted on Cloudflare Pages.
 *     Cross-origin content (Worker /v1/content/* endpoints) is cached
 *     network-first so users can download content packs for offline use.
 */

import type { RuntimeCaching } from "serwist";
import { CacheFirst, ExpirationPlugin, NetworkFirst, NetworkOnly, StaleWhileRevalidate, Serwist } from "serwist";

declare const self: ServiceWorkerGlobalScope;

/** Injected by scripts/build-sw.js — changes on every build so the browser
 *  always detects a new worker after a deploy. NOT part of cache names:
 *  the content cache must survive deploys to keep downloaded packs. */
declare const __OSLER_SW_BUILD_ID__: string;

// Explicitly downloaded packs are retained until the user removes them. All
// automatically populated caches are bounded to avoid exhausting storage on
// lower-end Android devices, where quota eviction can terminate the PWA.
//
// Generation suffixes (v4/v3): bumped again 2026-10 for the WebKit
// cache-encoding fix — every entry written by earlier workers can carry a
// stale `content-encoding` header over a decoded body (WebKit stores those
// headers verbatim, and its loader then re-decodes the body into garbage
// when the entry is served: the Safari "Videos page never appears" blank
// route). Read-side sanitising already heals old entries, but the rotation
// also reclaims the space of a poisoned generation wholesale. The v3/v2
// bump (2026-09) was the bundled-content removal — earlier generations may
// hold manifests/bodies for packs that no longer exist anywhere, which
// surfaced as phantom hub entries whose bodies 404 ("could not be
// loaded"). CONTENT_CACHE keeps v1 so explicit downloads survive both
// rotations and are healed on read instead of being deleted.
const CONTENT_CACHE = "osler-content-v1";
const CONTENT_RUNTIME_CACHE = "osler-content-runtime-v3";
const STATIC_CACHE = "osler-static-v4";
const IMAGE_CACHE = "osler-images-v4";
// Route shells + RSC payloads keyed by NORMALIZED urls (trailing-slash
// canonical — /learn and /learn/ share one key). The cache name carries the
// SW build id so each deploy gets a fresh generation: stale shells from a
// previous deploy can never poison a new one, and the previous generation is
// kept until the rewarm proves the new shells (see PAGES_WARMED below) —
// there is never a window where a navigation finds no shell at all.
const PAGE_CACHE = `osler-pages-${__OSLER_SW_BUILD_ID__}`;
const PAGE_CACHE_PREFIX = "osler-pages-";
// Registry of explicitly-downloaded packs. Kept in its own tiny cache so
// generation rotations never orphan it and so the UI can report "N packs
// available offline" without status-checking every pack from the hubs.
const REGISTRY_CACHE = "osler-registry-v1";
const PACK_REGISTRY_KEY = "/__osler/pack-registry";

// Cache names from retired generations. Deleted one-shot on activate (below)
// so stale generations can't serve phantom content after an update. The
// v3 static/images and v2 content-runtime generations carry the WebKit
// `content-encoding` poison described above and are retired with this
// update; the v1 content cache (explicit downloads) is deliberately NOT
// listed — entries are healed by read-side sanitising without forcing users
// to re-download tens of megabytes of packs.
const LEGACY_CACHES = [
  "osler-content-runtime-v1",
  "osler-content-runtime-v2",
  "osler-static-v1",
  "osler-static-v2",
  "osler-static-v3",
  "osler-images-v1",
  "osler-images-v2",
  "osler-images-v3",
  "osler-pages-v1",
  "osler-pages-v2",
];

// Route shells the background warmer keeps available offline. Mirrors
// APP_ROUTES in src/lib/osler/precache.ts — used for the readiness report.
const APP_SHELL_ROUTES = [
  "/",
  "/login/",
  "/learn/",
  "/library/",
  "/pdfs/",
  "/qbank/",
  "/qbank/history/",
  "/flashcards/",
  "/osce/",
  "/videos/",
  "/notes/",
  "/study-tracker/",
  "/profile/",
  "/settings/",
];

const DAY_SECONDS = 24 * 60 * 60;

/* ── WebKit wire-encoding sanitiser ────────────────────────────────────
 *
 * The Cache API always stores response bodies DECODED. Chromium strips the
 * wire-encoding headers (`content-encoding` / `content-length`) when storing,
 * so a cached, brotli-compressed /_next/static chunk reads back clean. WebKit
 * (Safari / iPadOS / iOS) stores AND serves those headers verbatim: the
 * cached chunk comes back with `content-encoding: br` over an
 * already-decoded body, and WebKit's resource loader tries to decode the
 * body a SECOND time. The load then corrupts, fails, or hangs without firing
 * an error event — which surfaces as a route whose code never finishes
 * booting: a blank content area under a live app shell (the Safari "Videos
 * page never appears" report — the Videos hub is the only student route
 * whose studio and stylesheet arrive as on-demand chunks through this
 * worker, so its chunks are the ones a warm cache serves).
 *
 * Every response is therefore rebuilt WITHOUT those headers on WRITE (so
 * nothing new is poisoned) and on READ (so entries stored by earlier builds
 * heal without evicting downloaded packs). The body stream passes through
 * untouched — no buffering, works for multi-MB pack files. This is the same
 * reason `cleanResponse` below drops them when rebuilding a redirected
 * response; the helpers here generalise it to every cached byte.
 */

/** Rebuild a response without stale wire-encoding headers. Body streams
 *  through; a no-op for responses that never carried them. */
function sanitizeWireResponse(res: Response): Response {
  // No wire headers to strip (also covers opaque responses, whose headers
  // are filtered to empty), or a status whose constructor forbids a body —
  // nothing to sanitise, hand the response back untouched.
  if (!res.headers.has("content-encoding") && !res.headers.has("content-length")) return res;
  if (res.status === 0 || res.status === 204 || res.status === 205 || res.status === 304) return res;
  const headers = new Headers(res.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  const body: BodyInit | null = res.body ?? null;
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

/** Serwist plugin pair: strip wire-encoding headers on both the write path
 *  (`cacheWillUpdate` — what gets stored) and the read path
 *  (`cachedResponseWillBeUsed` — what gets served), after the caller's own
 *  cacheability rule has run. Strategies compose plugins, so this pairs with
 *  the status filters below rather than replacing them. */
function withWireSanitizer<T extends object>(plugin: T): T & {
  cacheWillUpdate: (args: { response?: Response }) => Promise<Response | null>;
  cachedResponseWillBeUsed: (args: { cachedResponse?: Response }) => Promise<Response | undefined>;
} {
  return {
    ...plugin,
    async cacheWillUpdate(args: { response?: Response }) {
      // Respect the wrapped plugin's verdict (it may reject or replace the
      // response), then strip the stale headers from whatever it kept.
      const inner = (plugin as { cacheWillUpdate?: (a: { response?: Response }) => Promise<Response | null> }).cacheWillUpdate;
      const kept = inner ? await inner(args) : (args.response ?? null);
      return kept ? sanitizeWireResponse(kept) : null;
    },
    async cachedResponseWillBeUsed(args: { cachedResponse?: Response }) {
      const inner = (plugin as { cachedResponseWillBeUsed?: (a: { cachedResponse?: Response }) => Promise<Response | undefined> }).cachedResponseWillBeUsed;
      const kept = inner ? await inner(args) : args.cachedResponse;
      return kept ? sanitizeWireResponse(kept) : undefined;
    },
  };
}

/** Content cache key: the URL without the credentials that ride in it (`g=`, the
 *  week-long guest credential, and `m=`, the short media token).
 *
 *  A credential is a bearer capability for reading course content, not part of
 *  a resource's identity: the guest credential rotates every week and the media
 *  token every fifteen minutes, so keying the cache on either would re-download
 *  every downloaded pack (and lose the offline copy) several times an hour.
 *  Stripping both keeps one entry per resource, exactly as before, and a cached
 *  copy still plays with no token at all. */
function contentCacheKey(request: Request): Request {
  try {
    const u = new URL(request.url);
    if (!u.searchParams.has("g") && !u.searchParams.has("m")) return request;
    u.searchParams.delete("g");
    u.searchParams.delete("m");
    return new Request(u.toString(), { method: request.method });
  } catch {
    return request;
  }
}

function contentKeyUrl(u: URL): string {
  if (!u.searchParams.has("g") && !u.searchParams.has("m")) return u.href;
  const copy = new URL(u.href);
  copy.searchParams.delete("g");
  copy.searchParams.delete("m");
  return copy.toString();
}

/** Workbox plugin: cache under the credential-free key, fetch the real URL. */
const guestKeyStrip = {
  async cacheKeyWillBeUsed({ request }: { request: Request }) {
    return contentCacheKey(request);
  },
};

/** A response the origin marked never-store: paid pack bytes and the
 *  reader-filtered manifest/announcements answers all carry
 *  `private, no-store` (paid bytes also `x-osler-paid: 1`) precisely so
 *  no cache may keep them past the entitlement check that produced
 *  them. The Cache API does not enforce that for a service worker —
 *  `cache.put` happily stores a no-store response — so every write path
 *  here must refuse it explicitly, and every read path must treat an
 *  entry an older worker already stored as a miss (and drop it), or a
 *  revoked grant / the next user on a shared device keeps reading the
 *  paid pack offline. */
function isNeverStore(res: Response): boolean {
  if (res.headers.get("x-osler-paid") === "1") return true;
  const cc = res.headers.get("cache-control") ?? "";
  return /(?:^|,)\s*no-store\b/i.test(cc);
}

const cacheableResponse = withWireSanitizer({
  cacheWillUpdate: async ({ response }: { response?: Response }) =>
    response?.status === 200 && !isNeverStore(response) ? response : null,
  cachedResponseWillBeUsed: async ({ cachedResponse }: { cachedResponse?: Response }) =>
    cachedResponse && isNeverStore(cachedResponse) ? undefined : cachedResponse,
});
// Thumbnails load via <img> (no-cors), so cross-origin posters arrive as
// opaque responses with status 0 — the strict rule above would never cache
// them and every visit would refetch every tile. Accept opaque here so
// repeat visits paint from cache; a cached opaque 404 still fires the img
// onError path, so VideoThumb's fallback chain keeps working.
const cacheableImageResponse = withWireSanitizer({
  cacheWillUpdate: async ({ response }: { response?: Response }) =>
    (response?.status === 200 || response?.status === 0) && response && !isNeverStore(response) ? response : null,
  cachedResponseWillBeUsed: async ({ cachedResponse }: { cachedResponse?: Response }) =>
    cachedResponse && isNeverStore(cachedResponse) ? undefined : cachedResponse,
});

// Shared by both content fallbacks below: one registry, one 180-entry /
// 14-day bound for the runtime content cache.
const contentRuntimeExpiration = new ExpirationPlugin({ maxEntries: 180, maxAgeSeconds: 14 * DAY_SECONDS });
const contentVersionedFallback = new CacheFirst({
  cacheName: CONTENT_RUNTIME_CACHE,
  plugins: [guestKeyStrip, cacheableResponse, contentRuntimeExpiration],
});
// A manifest is the minimum data needed to render a hub. It is CacheFirst:
// content-version stamps give a publish a new immutable cache key, so return
// visits can paint immediately without a manifest round trip.
const manifestCacheFirst = new CacheFirst({
  cacheName: CONTENT_RUNTIME_CACHE,
  plugins: [guestKeyStrip, cacheableResponse, contentRuntimeExpiration],
});
const contentUnversionedFallback = new NetworkFirst({
  cacheName: CONTENT_RUNTIME_CACHE,
  // WEBKit stall bound: Safari can wedge a fetch indefinitely (no error
  // event — the class of hang documented in the wire-encoding fix).
  // networkTimeoutSeconds makes this strategy fall back to the cache
  // instead of leaving a hub on its skeleton forever.
  networkTimeoutSeconds: 10,
  plugins: [guestKeyStrip, cacheableResponse, contentRuntimeExpiration],
});

// Bounded network wait for navigations: iPad radios can hang a fetch long
// after the user gave up. A miss must resolve from cache-or-offline in ~5s,
// never hang the route transition.
const NAV_TIMEOUT_MS = 5000;
const OFFLINE_URL = "/offline.html";
/// Pack downloads carry figures and can be tens of megabytes, so this bound is
// deliberately generous — its job is to stop a hung request from freezing the
// download button at "downloading" forever on a flaky radio, not to rush a
// legitimate large file.
const CONTENT_TIMEOUT_MS = 30000;

/**
 * WebKit (Safari / iPadOS / iOS) refuses to render a navigation answered by a
 * service worker with a response whose `redirected` flag is set:
 *   "Response served by service worker has redirections" (WebKitInternal:0)
 * The user lands on Safari's "Can't Open the Page" screen, or — when the bad
 * response came out of the page cache — on a blank route. Chromium and Firefox
 * tolerate it, which is why only Apple devices reported the bug.
 *
 * Every response that leaves this worker for a navigation (network, preload,
 * cache hit, previous generation) therefore goes through `cleanResponse`, and
 * nothing redirected is ever written to a cache. Reconstructing the Response
 * drops the `redirected` flag while keeping body, status and headers.
 */
async function cleanResponse(res: Response): Promise<Response> {
  if (!res.redirected) return sanitizeWireResponse(res);
  const headers = new Headers(res.headers);
  // The body is already decoded by fetch(); stale encoding/length headers
  // would make WebKit mis-decode the rebuilt response.
  headers.delete("content-encoding");
  headers.delete("content-length");
  const body = await res.blob();
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

/** True for responses that must never be stored or replayed to a navigation. */
function isUnusableForCache(res: Response): boolean {
  return res.type === "opaqueredirect" || res.type === "error" || (res.status >= 300 && res.status < 400);
}

/** Static export serves `/login/index.html`; Cloudflare Pages answers `/login`
 *  with a 308 to `/login/`. Asking for the canonical URL up front removes the
 *  redirect entirely (one fewer round trip, and nothing for WebKit to reject).
 *  Query and hash are preserved; file-like paths (`.html`, `.json`) are left
 *  alone. */
function canonicalNavigationUrl(href: string): string {
  try {
    const u = new URL(href);
    if (u.origin === self.location.origin && !u.pathname.endsWith("/") && !u.pathname.split("/").pop()!.includes(".")) {
      u.pathname = `${u.pathname}/`;
    }
    return u.href;
  } catch {
    return href;
  }
}

function fetchWithTimeout(req: RequestInfo, ms: number, cacheMode?: RequestCache): Promise<Response> {
  const ctrl = new AbortController();
  // The bound measures ACTIVE waiting time, not wall-clock time. A suspended
  // page freezes the worker too, so the timer fires the instant the device
  // comes back — long after it was due — and would abort a request that was
  // perfectly healthy. Re-arm instead of aborting when the deadline is
  // missed by more than the slack factor.
  let timer: ReturnType<typeof setTimeout> | null = null;
  let armedAt = Date.now();
  const arm = () => {
    if (timer !== null) clearTimeout(timer);
    armedAt = Date.now();
    timer = setTimeout(onDeadline, ms);
  };
  const onDeadline = () => {
    timer = null;
    if (Date.now() - armedAt > ms * 2) {
      arm();
      return;
    }
    ctrl.abort();
  };
  arm();
  // `new Request(navigateRequest, { signal })` rewrites a navigation into a
  // same-origin request in WebKit and follows redirects, producing a
  // `redirected` response. For navigations, fetch the URL explicitly with
  // redirect: "follow" and sanitise the result instead of relying on the
  // implicit redirect mode of the original request.
  const isNav = typeof req !== "string" && !(req instanceof URL) && (req as Request).mode === "navigate";
  const call: Promise<Response> = isNav
    ? fetch(canonicalNavigationUrl((req as Request).url), {
        signal: ctrl.signal,
        credentials: "same-origin",
        redirect: "follow",
        cache: (req as Request).cache === "reload" ? "reload" : (cacheMode ?? "default"),
      })
    : fetch(req, { signal: ctrl.signal, ...(cacheMode ? { cache: cacheMode } : {}) });
  return call
    .then(cleanResponse)
    .finally(() => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    });
}

/** Cache key for a route SHELL: canonical pathname, query dropped.
 *  Static export serves one HTML file per path, so `/qbank/?uid=x` and
 *  `/qbank/` are byte-identical — keying by pathname alone makes a deep
 *  link hit the shell instead of missing the cache and going to network. */
function shellKey(url: URL): string {
  return new URL(url.origin + canonicalPath(url.pathname)).href;
}

/** Cache key for an RSC flight payload: canonical pathname + a private
 *  `__rsc` marker query. In a static export the flight file for a route is
 *  query-independent — search params are consumed client-side — while the
 *  runtime fetch carries the navigation's own query AND the router's
 *  per-navigation `_rsc` cache-buster, so keying by full href made every
 *  deep link (`/qbank/?uid=…`) a guaranteed cache miss. An offline miss
 *  rethrows, the router answers with a hard navigation (full reload), and
 *  the reload drops all client state — the "offline pack click closes the
 *  subfolders" report. One entry per route, warmed by the shell warm, now
 *  serves every deep link. The marker keeps this keyspace separate from
 *  shells: an RSC request must never be answered with an HTML shell (or
 *  vice versa) — that produced blank routes. */
function rscKey(url: URL): string {
  const p = url.pathname.endsWith(".txt") ? url.pathname : canonicalPath(url.pathname);
  return new URL(`${url.origin}${p}?__rsc`).href;
}

function canonicalPath(pathname: string): string {
  return pathname.endsWith("/") ? pathname : `${pathname}/`;
}

/** Offline document: cached copy when present, else a tiny synthetic shell. */
async function offlineFallbackResponse(): Promise<Response> {
  try {
    for (const name of [PAGE_CACHE, STATIC_CACHE]) {
      const hit = await (await caches.open(name)).match(OFFLINE_URL);
      if (hit) return cleanResponse(hit);
    }
    const direct = await fetch(OFFLINE_URL).then(cleanResponse).catch(() => null);
    if (direct && direct.ok) {
      (await caches.open(STATIC_CACHE)).put(OFFLINE_URL, direct.clone()).catch(() => undefined);
      return direct;
    }
  } catch {
    // fall through to synthetic
  }
  const html = `<!doctype html><html lang="en" dir="ltr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline — Osler</title><style>body{font-family:system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;background:#0b1220;color:#f1f5f9}main{max-width:22rem;text-align:center;padding:2rem}h1{font-size:1.05rem}a{color:#7dd3fc}</style></head><body><main><h1>You are offline — غير متصل</h1><p>Reconnect, then <a href="/">return to the dashboard</a>.</p></main></body></html>`;
  return new Response(html, { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

/** Flight-payload ceiling. Shells are never evicted — they are few (one per
 *  route) and they are what keeps offline navigation alive. Cache.keys() is
 *  insertion-ordered, so the tail is the oldest payload.
 *
 * Must stay above the warmer's own payload set (~5 per route × 11 routes ≈
 * 55) or the trim would evict the very payloads the warm just stored. The
 * headroom absorbs runtime `_rsc` fetches before the oldest warm payload goes. */
const PAGE_PAYLOAD_MAX_ENTRIES = 90;

function isShellKey(key: string): boolean {
  try {
    const u = new URL(key);
    return !u.pathname.endsWith(".txt") && !u.searchParams.has("_rsc") && !u.searchParams.has("__rsc");
  } catch {
    return true;
  }
}

async function trimPageCache(cache: Cache): Promise<void> {
  const payloads = (await cache.keys()).filter((k) => !isShellKey(k.url));
  const excess = payloads.length - PAGE_PAYLOAD_MAX_ENTRIES;
  if (excess <= 0) return;
  await Promise.all(payloads.slice(0, excess).map((k) => cache.delete(k)));
}

/** Read a shell out of the previous deploy's page generation. Used only when
 *  the current generation has nothing and the network is unreachable — the
 *  offline-after-a-deploy case. Payloads are deliberately NOT read from an old
 *  generation: flight data can reference chunks the deploy deleted. */
async function matchPreviousGeneration(key: string): Promise<Response | undefined> {
  try {
    const names = (await caches.keys())
      .filter((n) => n.startsWith(PAGE_CACHE_PREFIX) && n !== PAGE_CACHE)
      // BUILD_ID begins with a sortable timestamp, so this walks predecessors
      // newest-first and stops at the first hit.
      .sort()
      .reverse();
    for (const name of names) {
      const hit = await (await caches.open(name)).match(key);
      if (hit) return cleanResponse(hit);
    }
  } catch {
    // non-fatal
  }
  return undefined;
}

/** True when the CURRENT generation already holds every route shell.
 *
 * This is what makes retiring an older generation safe. The page's `PAGES_WARMED`
 * message cannot be trusted for it: that message also fires on a timeout, and a
 * warm that never ran (idle-deferred, offline, or a tab that was backgrounded)
 * would then retire the only populated generation and leave a deploy with an
 * empty page cache — every route falling through to the offline document. The
 * worker checks its own cache instead of believing the page. */
async function currentGenerationReady(): Promise<boolean> {
  try {
    const have = new Set(
      (await (await caches.open(PAGE_CACHE)).keys()).map((r) => new URL(r.url).pathname)
    );
    return APP_SHELL_ROUTES.every((route) => have.has(canonicalPath(route)));
  } catch {
    return false;
  }
}

/** Retire superseded page generations — but only once the current generation
 *  can serve every route on its own. */
async function cleanupOldPageCaches(): Promise<void> {
  if (!(await currentGenerationReady())) return;
  try {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((n) => n.startsWith(PAGE_CACHE_PREFIX) && n !== PAGE_CACHE)
        .map((n) => caches.delete(n))
    );
  } catch {
    // non-fatal — leftovers are versioned and never served to this build
  }
}

const runtimeCaching: RuntimeCaching[] = [
  // Media Range requests go straight to the network. Safari/iPadOS (and iOS
  // in general) will not play <audio>/<video> unless every Range request is
  // answered with a real `206 Partial Content`; a cache hit or a cached 200
  // for a ranged request makes playback stall or fail with no error. Caches
  // cannot store 206 responses anyway, so nothing is lost by bypassing them.
  {
    matcher: ({ request }) => request.headers.has("range"),
    handler: new NetworkOnly(),
  },
  // App shell code — hashed /_next/static/* is immutable but CacheFirst
  // makes revisits offline-first (localfirst) and instant. Without this,
  // each chunk would need a network round trip even though it never changes.
  // Sized for every route's chunks warmed in one pass plus the lazy modal surfaces pinned by warmLazySurfaces().
  {
    matcher: ({ url }) => url.pathname.startsWith("/_next/static/"),
    handler: new CacheFirst({
      cacheName: STATIC_CACHE,
      plugins: [
        cacheableResponse,
        new ExpirationPlugin({ maxEntries: 300, maxAgeSeconds: 30 * DAY_SECONDS }),
      ],
    }),
  },
  // HTML page navigations and Next.js client-side route transitions (RSC data & page shells).
  // Matches both browser full-page navigations (request.mode === 'navigate') and Next.js App Router
  // client-side navigations (which fetch .txt payloads, use RSC headers, or hit route URLs).
  {
    matcher: ({ request, url }) => {
      // Same-origin only, navigations included: intercepting a cross-origin
      // navigation would both add a pointless round trip and let a failed
      // external link render OUR offline document.
      if (url.origin !== self.location.origin) return false;
      if (request.mode === "navigate") return true;
      const p = url.pathname;
      if (
        p.endsWith(".txt") ||
        url.searchParams.has("_rsc") ||
        request.headers.get("rsc") === "1" ||
        request.headers.get("next-router-state-tree") !== null ||
        request.headers.get("next-url") !== null ||
        request.headers.get("next-router-prefetch") !== null
      ) {
        return true;
      }
      return APP_SHELL_ROUTES.some((route) => p === route || p === route.replace(/\/$/, ""));
    },
    handler: async ({ request, url, event }: { request: Request; url: URL; event: ExtendableEvent }) => {
      const pageCache = await caches.open(PAGE_CACHE);
      const p = url.pathname;
      const isRsc =
        p.endsWith(".txt") ||
        url.searchParams.has("_rsc") ||
        request.headers.get("rsc") === "1" ||
        request.headers.get("next-router-state-tree") !== null ||
        request.headers.get("next-url") !== null ||
        request.headers.get("next-router-prefetch") !== null;
      const isNavigate = request.mode === "navigate";

      // Local-first: serve instantly from the cache, revalidate behind. Shells
      // and RSC payloads live in SEPARATE keyspaces — shells by canonical
      // pathname, payloads by canonical pathname + `__rsc` (query-independent,
      // see rscKey) — a flight payload must never be answered with an HTML
      // shell (or vice versa), which is what produced blank routes.
      const isPrefetch = request.headers.get("next-router-prefetch") !== null;
      // A user-initiated reload (⌘R / pull-to-refresh) asks the network
      // first, so a bad deploy is always escapable without clearing caches.
      const bypassCache =
        request.cache === "reload" ||
        request.cache === "no-cache" ||
        request.cache === "no-store";
      const key = isRsc ? rscKey(url) : shellKey(url);
      // Sanitise on read as well as on write: generations written by earlier
      // builds may already hold a `redirected` shell (the cache-poisoning half
      // of the Safari bug), and a stale entry must not keep failing.
      const matchCached = async (): Promise<Response | undefined> => {
        const hit = await pageCache.match(key);
        return hit ? cleanResponse(hit) : undefined;
      };

      const cachePut = async (res: Response): Promise<void> => {
        try {
          // Prefetches are speculative: each carries a distinct router state
          // tree, so caching them grows the page cache without bound. The
          // real navigation fetches its own payload afterwards.
          if (isPrefetch) return;
          // A route that lost its flight file answers a payload request with
          // HTML — never let that overwrite a cached payload.
          if (isRsc && (res.headers.get("content-type") ?? "").includes("text/html")) return;
          // Never persist redirects / error shells; store a clean copy of a
          // followed redirect so the cached entry can be replayed to Safari.
          if (isUnusableForCache(res) || isNeverStore(res)) return;
          await pageCache.put(key, await cleanResponse(res.clone()));
          await trimPageCache(pageCache);
        } catch {
          // Quota pressure on iPad — serving still wins; next visit retries.
        }
      };

      const revalidate = (req: Request): void => {
        try {
          const fetchEvent = event as unknown as FetchEvent;
          const preload = fetchEvent.preloadResponse;
          // `no-cache`: the background refresh must revalidate with the
          // origin, not be answered by the HTTP cache underneath the
          // worker. A shell stored before the _headers default shipped
          // (or served by a host without it) can sit under heuristic
          // freshness for days; a default-mode fetch would hand those
          // same stale bytes back and re-store them as the "refresh",
          // pinning the old deploy. Conditional revalidation is a cheap
          // 304 when nothing changed.
          const net: Promise<Response> = preload
            ? Promise.resolve(preload).then((pr) => (pr ? cleanResponse(pr) : fetchWithTimeout(req, NAV_TIMEOUT_MS, "no-cache")))
            : fetchWithTimeout(req, NAV_TIMEOUT_MS, "no-cache");
          event.waitUntil(
            net.then(async (networkRes) => {
              if (networkRes && networkRes.ok) await cachePut(networkRes);
            }).catch(() => undefined)
          );
        } catch {
          // never let background work reject the serving path
        }
      };

      const cached = bypassCache ? undefined : await matchCached();
      if (cached) {
        // Trust the hit but always refresh behind it. Gating this on
        // `navigator.onLine` looks like a free optimisation — skip a doomed
        // fetch — but that boolean reports false on iPadOS after sleep and
        // network switches, so a device that is actually online would pin the
        // cached shell and never pick up a new deploy until the tab restarted.
        // A failed background fetch costs nothing; the rethrow is swallowed.
        revalidate(request);
        return cached;
      }
      // `bypassCache` falls through here on purpose: the network gets first
      // refusal, and the catch below falls back to this same cache.

      // Miss: preload → network (bounded) → previous deploy's shell → the
      // offline document. Never serve a DIFFERENT route's shell: a wrong shell
      // hydrates the wrong tree and blanks the page (dashboard HTML at /learn/
      // was the iPad "empty page" report). RSC payloads never fall back to
      // HTML — they rethrow so the router surfaces a real error.
      try {
        const rawPreload = await (event as unknown as FetchEvent).preloadResponse;
        if (rawPreload) {
          const preloadRes = await cleanResponse(rawPreload);
          if (preloadRes.ok) {
            event.waitUntil(cachePut(preloadRes.clone()).catch(() => undefined));
          }
          return preloadRes;
        }
      } catch {
        // preload unsupported or failed — fall through to network
      }
      try {
        const networkRes = await fetchWithTimeout(request, NAV_TIMEOUT_MS);
        if (networkRes.ok) await cachePut(networkRes.clone());
        return networkRes;
      } catch (err) {
        // The reload bypass means "prefer the network", NOT "never use the
        // cache": once the network has actually failed, the cached shell is
        // the best answer available. Skipping it here showed the offline
        // document on a pull-to-refresh with the exact route sitting in the
        // cache.
        const retry = await matchCached();
        if (retry) return retry;
        if (!isRsc) {
          // Offline right after a deploy, before the rewarm repopulated this
          // generation: the previous generation still holds a working shell
          // for THIS route, and its hashed chunks are in STATIC_CACHE — far
          // better than the offline document, and never a wrong route.
          const previous = await matchPreviousGeneration(key);
          if (previous) return previous;
          if (isNavigate) return offlineFallbackResponse();
        }
        throw err;
      }
    },
  },
  // Core static assets and config — StaleWhileRevalidate so updates are picked
  // up silently in the background while loads are instant.
  {
    matcher: ({ url }) => {
      const p = url.pathname;
      return (
        p.startsWith("/assets/") ||
        p.startsWith("/fonts/") ||
        p === "/manifest.webmanifest"
      );
    },
    handler: new StaleWhileRevalidate({
      cacheName: STATIC_CACHE,
      plugins: [
        cacheableResponse,
        new ExpirationPlugin({ maxEntries: 200, maxAgeSeconds: 30 * DAY_SECONDS }),
      ],
    }),
  },
  // Content manifests are cache-first because they are sufficient to paint a
  // hub. A content-version query creates a new immutable URL after publish.
  {
    matcher: ({ url }) => {
      const p = url.pathname;
      return p.startsWith("/v1/content-manifests/") ||
        (p.startsWith("/osler-content/") && p.endsWith("/manifest.json"));
    },
    handler: manifestCacheFirst,
  },
  // Content packs — explicit downloads first, then the freshness-appropriate
  // runtime strategy. CONTENT_CACHE holds ONLY packs the user explicitly
  // downloaded (populated by PRECACHE_CONTENT, never evicted automatically).
  // Instant offline path: if offline, bypass NetworkFirst timeout and serve
  // from CONTENT_CACHE or CONTENT_RUNTIME_CACHE directly.
  {
    matcher: ({ url }) => {
      const p = url.pathname;
      return p.startsWith("/osler-content/") || p.startsWith("/v1/content/") || p.startsWith("/v1/content-manifests/");
    },
    handler: async ({ request, url, event }: { request: Request; url: URL; event: ExtendableEvent }) => {
      const contentCache = await caches.open(CONTENT_CACHE);
      const runtimeCache = await caches.open(CONTENT_RUNTIME_CACHE);

      let explicit = await contentCache.match(contentCacheKey(request));
      if (explicit && isNeverStore(explicit)) {
        // Stored by an older worker that ignored no-store: drop it and
        // fall through to the network, where the entitlement check runs.
        await contentCache.delete(contentCacheKey(request)).catch(() => undefined);
        explicit = undefined;
      }
      // Exact match only. An older ?v= entry for the same pathname must NOT
      // satisfy a newer stamp: after a publish the request carries the new
      // stamp, and serving the superseded bytes as current would have a
      // student study replaced medical content believing it fresh. On a miss
      // the versioned/unversioned runtime handler below fetches (online) or
      // the offline/catch fallbacks serve the best cached copy instead.
      // Sanitised on the way out: entries written by earlier workers may
      // carry stale `content-encoding` headers that WebKit re-applies to the
      // already-decoded body (see the wire-encoding sanitiser above).
      if (explicit) return sanitizeWireResponse(explicit);

      // Fast path for IMMUTABLE, version-stamped URLs: an exact hit is the
      // exact body the request asked for, so serving it without a network
      // wait is free of staleness risk. Deliberately NOT keyed on
      // `navigator.onLine` — that boolean lies on iPadOS after sleep and
      // network switches, and an onLine-driven path here served a superseded
      // `?v=` body as current while the device was online. Unversioned URLs
      // keep their NetworkFirst freshness.
      if (url.searchParams.has("v")) {
        for (const cache of [contentCache, runtimeCache]) {
          const hit = await cache.match(contentCacheKey(request));
          if (hit && isNeverStore(hit)) {
            await cache.delete(contentCacheKey(request)).catch(() => undefined);
            continue;
          }
          if (hit) return sanitizeWireResponse(hit);
        }
      }

      const fallback = url.searchParams.has("v") ? contentVersionedFallback : contentUnversionedFallback;
      try {
        return await fallback.handle({ request, event });
      } catch (err) {
        // Offline with a moved ?v= stamp or network error: serve cached copy
        for (const cache of [contentCache, runtimeCache]) {
          const hit = await cache.match(request, { ignoreSearch: true, ignoreVary: true });
          // Offline is not an entitlement: a never-store copy an older
          // worker kept must not become the offline answer.
          if (hit && !isNeverStore(hit)) return sanitizeWireResponse(hit);
        }
        throw err;
      }
    },
  },
  // Thumbnails + content images: stale-while-revalidate so a cached image
  // paints instantly and refreshes in the background. Same-origin only:
  // cross-origin posters (YouTube thumbnails) must bypass the worker —
  // routing them through respondWith turned their fetch failures into hard
  // no-response rejections for every tile (see console: "A ServiceWorker
  // passed a promise to FetchEvent.respondWith() that rejected"). The
  // browser fetches those directly with its normal HTTP cache instead.
  {
    matcher: ({ request, url }) =>
      url.origin === self.location.origin &&
      (request.destination === "image" || url.pathname.includes("/images/")),
    handler: new StaleWhileRevalidate({
      cacheName: IMAGE_CACHE,
      plugins: [
        cacheableImageResponse,
        new ExpirationPlugin({ maxEntries: 120, maxAgeSeconds: 30 * DAY_SECONDS }),
      ],
    }),
  },
];

const serwist = new Serwist({
  precacheEntries: [],
  precacheOptions: { cleanupOutdatedCaches: true },
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: true,
  disableDevLogs: process.env.NODE_ENV !== "production",
  runtimeCaching,
});

serwist.addEventListeners();

// ── Web Push ──
// A navigate target is a same-app path. Control characters are
// refused anywhere in it, not just checked at the front: the URL
// parser strips tabs and newlines, so "/\t/evil.example" would
// otherwise resolve to a foreign host (open redirect on tap).
function safePushNavigate(value: unknown): string {
  return typeof value === "string" && /^\/(?![/\\])[^\\\u0000-\u0020\u007f]*$/.test(value) ? value : "/";
}
// iOS 18.4+ renders the declarative payload itself; every other
// browser lands here. A push must always show something — Apple
// revokes a subscription whose push displays nothing — so even an
// unparseable payload shows the generic notification.
self.addEventListener("push", (event: PushEvent) => {
  let title = "Osler";
  let body = "";
  let navigate = "/";
  try {
    const data = event.data?.json() as { notification?: { title?: string; body?: string; navigate?: string } } | undefined;
    if (data?.notification) {
      title = data.notification.title || title;
      body = data.notification.body || body;
      navigate = safePushNavigate(data.notification.navigate);
    }
  } catch { /* generic notification below */ }
  event.waitUntil(self.registration.showNotification(title, { body, data: { navigate } }));
});

// The push service rotated this device's subscription (endpoint
// expiry, browser refresh). Re-subscribe with the old options and
// stash the new subscription where the app can find it: the worker
// holds no session token, so it cannot post to
// /v1/push/subscriptions itself — the app reconciles the stash on
// next open (reconcilePushSubscription in cloud.ts). Without this,
// the stored endpoint silently goes dead and the student stops
// receiving notifications until they re-enable them by hand.
interface PushSubscriptionChangeEvent extends ExtendableEvent {
  oldSubscription?: PushSubscription | null;
  newSubscription?: PushSubscription | null;
}
const PUSH_SUBSCRIPTION_STASH_CACHE = "osler-push-v1";
const PUSH_SUBSCRIPTION_STASH_KEY = "/__osler/push-subscription";
self.addEventListener("pushsubscriptionchange", (event: Event) => {
  const change = event as PushSubscriptionChangeEvent;
  change.waitUntil(
    (async () => {
      try {
        const subscription =
          change.newSubscription ??
          (await self.registration.pushManager.subscribe(
            change.oldSubscription?.options ?? { userVisibleOnly: true },
          ));
        const cache = await caches.open(PUSH_SUBSCRIPTION_STASH_CACHE);
        await cache.put(
          PUSH_SUBSCRIPTION_STASH_KEY,
          new Response(JSON.stringify(subscription.toJSON()), {
            headers: { "content-type": "application/json" },
          }),
        );
      } catch {
        // No subscription to stash; the next manual enable re-posts.
      }
    })(),
  );
});

self.addEventListener("notificationclick", (event: NotificationEvent) => {
  event.notification.close();
  const navigate = (event.notification.data as { navigate?: string } | undefined)?.navigate;
  const target = safePushNavigate(navigate);
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = clients[0];
    if (existing) {
      await existing.focus();
      await existing.navigate(target).catch(() => {});
    } else {
      await self.clients.openWindow(target);
    }
  })());
});



// Purge long-retired generations, cache the offline document, and bound page
// generations to two. The previous generation is kept — a client that has
// not yet been rewarmed still needs its shells — but anything older than one
// generation back is dead weight (a client that far behind is not running
// this worker). The previous generation is fully retired only once the rewarm
// reports success (PAGES_WARMED / post-precache cleanup).
self.addEventListener("activate", (event: ExtendableEvent) => {
  event.waitUntil(
    (async () => {
      try {
        const names = (await caches.keys()).filter(
          (n) => n.startsWith(PAGE_CACHE_PREFIX) && n !== PAGE_CACHE
        );
        // BUILD_ID starts with a sortable timestamp, so this keeps the newest
        // predecessor only when several accumulated (PAGES_WARMED never came).
        if (names.length > 1) {
          await Promise.all(names.sort().reverse().slice(1).map((n) => caches.delete(n)));
        }
      } catch {
        // ignore — leftovers are versioned and never served to this build
      }
      try {
        await Promise.all(LEGACY_CACHES.map((name) => caches.delete(name)));
      } catch {
        // ignore — leftovers simply age out via their own expiration
      }
      try {
        // Best-effort: cache the offline document in the new generation so
        // the very first offline navigation has a fallback even if the page
        // warmer never ran. Sanitised for the same wire-encoding reason as
        // every other cached byte (see the sanitiser block above).
        const res = await fetch(OFFLINE_URL).then(cleanResponse).catch(() => null);
        if (res && res.ok) {
          // Static cache only: the fetch handler's shellKey() would turn
          // /offline.html into /offline.html/ and never match it.
          await (await caches.open(STATIC_CACHE)).put(OFFLINE_URL, res.clone());
        }
      } catch {
        // synthetic fallback covers this — non-fatal
      }
    })()
  );
});

/* ── Custom message API (content cache & precaching) ─────────────────────
 *
 * Preserved from the original hand-rolled sw.js so the offline content
 * download feature continues to work via useContentCache hook, plus app shell
 * background precaching.
 *
 * Messages from the page: { type, ...payload }
 *   GET_SW_BUILD
 *   PRECACHE_APP_SHELL     { urls }
 *   PRECACHE_CONTENT       { packId, urls }
 *   CHECK_CONTENT_CACHED   { packId, urls }
 *   REMOVE_CONTENT         { packId, urls }
 *   CLEAR_CONTENT_CACHE
 *   GET_CONTENT_CACHE_STATS
 * ─────────────────────────────────────────────────────────────────────── */

self.addEventListener("message", (event: ExtendableMessageEvent) => {
  const { data } = event;
  if (!data || !data.type) return;

  const source = event.source as Client | null;

  switch (data.type) {
    case "GET_SW_BUILD":
      source?.postMessage({ type: "SW_BUILD", buildId: __OSLER_SW_BUILD_ID__ });
      break;
    case "PRECACHE_APP_SHELL": {
      // Serialize sweeps across tabs: every open tab posts one on load, and
      // unbounded they fetched the same shells concurrently (tabs x 6
      // workers, duplicate cache puts). Queued behind the running sweep,
      // the next one mostly finds immutable chunks already cached.
      const runSweep = () => precacheAppShell(source, data.urls, data.sweepId);
      appShellSweepChain = appShellSweepChain.then(runSweep, runSweep);
      event.waitUntil(appShellSweepChain);
      break;
    }
    case "PRECACHE_CONTENT":
      event.waitUntil(precacheContent(source, data.packId, data.urls));
      break;
    case "CHECK_CONTENT_CACHED":
      event.waitUntil(checkContentCached(source, data.packId, data.urls));
      break;
    case "REMOVE_CONTENT":
      event.waitUntil(removeContent(source, data.packId, data.urls));
      break;
    case "CLEAR_CONTENT_CACHE":
      event.waitUntil(clearContentCache());
      break;
    case "GET_CONTENT_CACHE_STATS":
      event.waitUntil(reportCacheStats(source));
      break;
    case "PAGES_WARMED":
      event.waitUntil(cleanupOldPageCaches());
      break;
  }
});

/** A compromised/buggy page script could ask the SW to fetch and persist
 *  arbitrary URLs. Restrict precaching to the two content keyspaces the
 *  app actually uses: bundled same-origin /osler-content/, and the Worker's
 *  /v1/content* endpoints — which are CROSS-ORIGIN on cloud instances
 *  (that's how all content is served there), so the /v1 keyspaces are
 *  allowed by path shape regardless of origin. Everything else is refused. */
function isPrecacheAllowed(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl, self.location.origin);
    if (u.pathname.startsWith("/osler-content/")) {
      return u.origin === self.location.origin;
    }
    return (
      u.pathname.startsWith("/v1/content/") ||
      u.pathname.startsWith("/v1/content-manifests/")
    );
  } catch {
    return false;
  }
}

let appShellSweepChain: Promise<void> = Promise.resolve();

async function precacheAppShell(client: Client | null, urls: string[], sweepId?: unknown) {
  if (!Array.isArray(urls) || urls.length === 0) {
    // Still ack: a silent return leaves the page waiting on a sweep that
    // will never report, and its anti-stampede gate closed behind it.
    client?.postMessage({
      type: "APP_SHELL_PRECACHED",
      count: 0,
      failed: 1,
      skipped: 0,
      total: 0,
      ...(typeof sweepId === "string" ? { sweepId } : {}),
    });
    return;
  }

  const staticCache = await caches.open(STATIC_CACHE);
  const pageCache = await caches.open(PAGE_CACHE);
  const contentCache = await caches.open(CONTENT_RUNTIME_CACHE);

  // Bounded concurrency with a per-URL timeout: the sweep used to fetch
  // sequentially with no bound, so one hung request stalled warming for
  // every route behind it, and the ack reported urls.length as the count
  // regardless of what landed. The ack now carries the worker's own
  // ok/failed counts and the page only declares completion on zero
  // failures.
  let ok = 0;
  let failed = 0;
  // Deliberately not stored is not a failure: the content-version stamp and
  // a paid instance's reader-filtered manifests answer `no-store` on
  // purpose, so counting them as failures made a clean ack impossible and
  // readiness could never flip. `skipped` keeps them visible in the ack
  // without letting a policy refusal veto an otherwise complete sweep.
  let skipped = 0;
  let cursor = 0;
  const warmOne = async (rawUrl: string): Promise<void> => {
    try {
      const u = new URL(rawUrl, self.location.origin);
      if (u.origin !== self.location.origin && !isPrecacheAllowed(rawUrl)) {
        failed++;
        return;
      }

      // Manifests belong with the content they describe: the serving path
      // only ever reads CONTENT_CACHE (explicit downloads) and
      // CONTENT_RUNTIME_CACHE, so a manifest parked in STATIC_CACHE would
      // be stored yet never served.
      let targetCache = staticCache;
      const p = u.pathname;
      // Route shells are extensionless paths (`/`, `/learn/`). A `.html` file
      // is a standalone document (offline.html), which the fetch handler looks
      // up by its EXACT href — keying it as a shell would file it under a path
      // nothing ever reads.
      const isShell = !p.includes(".");
      const isPayload = p.endsWith(".txt") || u.searchParams.has("_rsc");
      if (
        p.startsWith("/osler-content/") ||
        p.startsWith("/v1/content/") ||
        p.startsWith("/v1/content-manifests/")
      ) {
        targetCache = contentCache;
      } else if (isShell || isPayload) {
        targetCache = pageCache;
      }

      // Route shells share URLs across deploys while their bytes change, so
      // always revalidate them (page generations are build-versioned, so a
      // refresh here only ever updates the current generation). Only content-
      // hashed chunks are immutable — `manifest.webmanifest` also lives in
      // STATIC_CACHE and MUST be re-fetched, or an instance that repoints its
      // Worker or rebrands keeps serving the old values from the precache for
      // 30 days. (The instance config is no longer a fetchable document at
      // all: it is baked into the bundle at build time, so there is nothing
      // here to keep fresh, and a cache entry from an older install can never
      // be asked for again.)
      const immutable = p.startsWith("/_next/static/");
      if (immutable) {
        const existing = await targetCache.match(u.href);
        if (existing && existing.ok && !isNeverStore(existing)) {
          ok++;
          return;
        }
        // A poisoned entry from an older worker is not readiness: drop it
        // and fall through to the fetch.
        if (existing) await targetCache.delete(u.href).catch(() => undefined);
      }
      const res = await fetchWithTimeout(u.href, CONTENT_TIMEOUT_MS, immutable ? "default" : "no-store");
      if (res.ok && isNeverStore(res)) {
        skipped++;
      } else if (res.ok && !isUnusableForCache(res)) {
        // Same keyspace rule as the fetch handler: flight payloads are keyed
        // by canonical pathname + `__rsc` marker (query-independent, see
        // rscKey), route shells by canonical pathname, everything else
        // (config, manifest.webmanifest, offline.html) by exact href.
        const key = targetCache === pageCache ? (isPayload ? rscKey(u) : shellKey(u)) : contentKeyUrl(u);
        await targetCache.put(key, res.clone());
        ok++;
      } else {
        failed++;
      }
    } catch {
      failed++;
    }
  };
  const workers = Array.from({ length: Math.min(6, urls.length) }, async () => {
    while (cursor < urls.length) {
      const rawUrl = urls[cursor++];
      await warmOne(rawUrl);
    }
  });
  await Promise.all(workers);

  client?.postMessage({
    type: "APP_SHELL_PRECACHED",
    count: ok,
    failed,
    skipped,
    total: urls.length,
    // Echoed so the page can tell this sweep's ack from an earlier sweep's:
    // without it, a stale clean ack could complete a newer sweep (or a
    // stale failed ack consume the newer sweep's listener).
    ...(typeof sweepId === "string" ? { sweepId } : {}),
  });
  // Retire superseded generations; cleanupOldPageCaches re-verifies that
  // the current generation holds every shell before deleting anything.
  await cleanupOldPageCaches();
}

/* ── Downloaded-pack registry ─────────────────────────────────────── */

async function readPackRegistry(): Promise<string[]> {
  try {
    const cache = await caches.open(REGISTRY_CACHE);
    const res = await cache.match(PACK_REGISTRY_KEY);
    const json = res ? await res.json() : null;
    return Array.isArray(json) ? json.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

// The registry is a read-modify-write of one JSON document. Bulk downloads
// complete packs concurrently, and two completions interleaving their
// read/write lost one registration — the pack's bytes were cached but the
// registry (and the pack count Settings shows) said otherwise. Serialize
// every registry mutation through one chain.
let registryChain: Promise<void> = Promise.resolve();
function withRegistryLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = registryChain.then(fn, fn);
  registryChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function setPackRegistered(packId: string, registered: boolean): Promise<void> {
  return withRegistryLock(async () => {
    const ids = await readPackRegistry();
    const has = ids.includes(packId);
    if (registered === has) return;
    const next = registered ? [...ids, packId] : ids.filter((id) => id !== packId);
    const cache = await caches.open(REGISTRY_CACHE);
    await cache.put(
      PACK_REGISTRY_KEY,
      new Response(JSON.stringify(next), { headers: { "Content-Type": "application/json" } })
    );
  });
}

// Bumped by every clear. A pack download that started before the clear
// captures the old generation and must not repopulate the cache (or the
// registry) after the clear acked: the student explicitly deleted those
// bytes, and a queued bulk download quietly putting them back makes the
// clear a lie. Downloads started after the clear capture the new
// generation and proceed normally.
let contentCacheGeneration = 0;

/** Clear explicit + runtime content caches and the pack registry, then ack.
 *  The page used to assume completion after a fixed 800ms and the registry
 *  was never cleared, so the pack count stayed stale after a clear. The ack
 *  is sent even when a delete fails (`ok: false`): the page re-reads stats
 *  and statuses on ack, so it shows what actually remains instead of
 *  assuming success on a timeout. */
async function clearContentCache(): Promise<void> {
  contentCacheGeneration++;
  let ok = true;
  try {
    await Promise.all([
      caches.delete(CONTENT_CACHE),
      caches.delete(CONTENT_RUNTIME_CACHE),
    ]);
    await caches.open(CONTENT_CACHE);
    await withRegistryLock(async () => {
      const cache = await caches.open(REGISTRY_CACHE);
      await cache.delete(PACK_REGISTRY_KEY);
    });
  } catch {
    ok = false;
  }
  const allClients = await self.clients.matchAll();
  for (const c of allClients) {
    c.postMessage({ type: "CONTENT_CACHE_CLEARED", ok });
  }
}

/** Pathnames currently held in a cache. Publishes re-stamp `?v=`, which
 *  changes the cache key, so every "is this pack still downloaded?" question
 *  has to be answerable by PATHNAME — the serving path resolves a re-stamped
 *  request from an older copy when the network is unreachable. */
async function cachedPathnames(cache: Cache): Promise<Set<string>> {
  const paths = new Set<string>();
  for (const key of await cache.keys()) {
    try {
      paths.add(new URL(key.url).pathname);
    } catch {
      // ignore malformed keys
    }
  }
  return paths;
}

// Bulk download fires one message per leaf pack; unbounded, every pack
// snapshots the whole explicit cache and fetches at once, so a large
// library download is leaves x cache-size work competing with itself.
// Three packs in flight keeps the pipe busy without the stampede; the
// rest queue here in the worker, where the registry lock above also lives.
let packDownloadsActive = 0;
const packDownloadQueue: Array<() => void> = [];
async function withPackDownloadSlot<T>(
  fn: () => Promise<T>,
  onQueued?: () => void
): Promise<T> {
  if (packDownloadsActive >= 3 || packDownloadQueue.length > 0) {
    // Queued packs send no progress until a slot frees, and the page's
    // silence watchdog (60s) would mark a pack queued behind three large
    // downloads as failed while it is still waiting its turn — inviting a
    // retry that queues a duplicate of the same pack. `onQueued` beats
    // immediately and then periodically until the slot is handed over.
    onQueued?.();
    const heartbeat = onQueued ? setInterval(onQueued, 20000) : null;
    try {
      await new Promise<void>((resolve) => packDownloadQueue.push(resolve));
    } finally {
      if (heartbeat !== null) clearInterval(heartbeat);
    }
    // The slot was handed over directly (the finisher kept the active
    // count), so there is nothing to increment here. Decrement-then-wake
    // would let a new arrival jump the queue and briefly run four packs.
  } else {
    packDownloadsActive++;
  }
  try {
    return await fn();
  } finally {
    const next = packDownloadQueue.shift();
    if (next) next();
    else packDownloadsActive--;
  }
}

async function precacheContent(
  client: Client | null,
  packId: string,
  urls: string[]
) {
  const generation = contentCacheGeneration;
  return withPackDownloadSlot(
    () => precacheContentInner(client, packId, urls, generation),
    () => client?.postMessage({ type: "PRECACHE_PROGRESS", packId, done: 0, total: urls.length })
  );
}

async function precacheContentInner(
  client: Client | null,
  packId: string,
  urls: string[],
  generation: number
) {
  const cache = await caches.open(CONTENT_CACHE);
  // Snapshot once: calling cache.keys() inside the file loop made a pack with
  // N files rescan the growing cache N times. Keep the same pathname-based
  // superseded-version eviction semantics with an in-memory index instead.
  const cachedByPath = new Map<string, Request[]>();
  for (const key of await cache.keys()) {
    try {
      const pathname = new URL(key.url).pathname;
      const entries = cachedByPath.get(pathname) ?? [];
      entries.push(key);
      cachedByPath.set(pathname, entries);
    } catch {
      // Ignore malformed cache keys; Cache API normally returns valid URLs.
    }
  }
  let done = 0;
  const total = urls.length;
  const results: { url: string; ok: boolean; status?: number; error?: string }[] = [];

  for (const url of urls) {
    if (generation !== contentCacheGeneration) {
      // Cleared while this pack was queued or downloading: stop, store
      // nothing more, and report the remainder as not downloaded.
      results.push({ url, ok: false, error: "Content cache cleared during download" });
      done++;
      continue;
    }
    if (!isPrecacheAllowed(url)) {
      results.push({ url, ok: false, error: "URL not allowed for precache" });
      done++;
      continue;
    }
    try {
      // Evict superseded copies of the same file: a publish bumps ?v=, which
      // changes the cache key, so without this the explicit cache would keep
      // one entry per published version without bound. Pathnames are unique
      // per file (pack path + filename), so same-pathname eviction is safe.
      const u = new URL(url, self.location.origin);
      // Skip a URL already held under its exact, version-stamped key. A `?v=`
      // URL is immutable by construction — the stamp IS the content version —
      // so a cached copy can never be stale, and re-fetching it is pure waste.
      // This is the path a session start takes for every data file and every
      // figure in the pack, and precacheContent runs on each start, each
      // resume and again on hydration, so without this the same pack was
      // downloaded in full (tens of MB on a figure-heavy bank pack) every time.
      // Unversioned URLs are deliberately NOT skipped: they carry no stamp, so
      // a cached copy could predate a publish and must keep revalidating.
      const heldExact = u.searchParams.has("v") ? await cache.match(contentKeyUrl(u)) : undefined;
      if (heldExact && isNeverStore(heldExact)) await cache.delete(contentKeyUrl(u)).catch(() => undefined);
      if (heldExact && !isNeverStore(heldExact)) {
        cachedByPath.set(u.pathname, [new Request(contentKeyUrl(u))]);
        results.push({ url, ok: true });
        done++;
        if (client) {
          client.postMessage({ type: "PRECACHE_PROGRESS", packId, done, total });
        }
        continue;
      }
      const superseded = cachedByPath.get(u.pathname) ?? [];
      const res = await fetchWithTimeout(url, CONTENT_TIMEOUT_MS);
      if (!res.ok || isNeverStore(res)) {
        // Fetch BEFORE evicting: a publish re-stamps `?v=`, and dropping the
        // previous copy first meant a failed refresh destroyed the pack the
        // user already had offline. Two copies per pathname is the temporary
        // cost of never losing a working download. A never-store answer
        // (paid pack bytes) is refused the same way: it must not persist
        // past the entitlement check, so the pack does not register as
        // downloaded and every read goes back through the gate.
        results.push({ url, ok: false, status: res.status });
      } else if (generation !== contentCacheGeneration) {
        // The clear landed while this file was in flight: its bytes must
        // not be written back into the cache the student just emptied.
        results.push({ url, ok: false, error: "Content cache cleared during download" });
      } else {
        await Promise.all(superseded.map((key) => cache.delete(key)));
        cachedByPath.delete(u.pathname);
        await cache.put(contentKeyUrl(u), res.clone());
        cachedByPath.set(u.pathname, [new Request(contentKeyUrl(u))]);
        results.push({ url, ok: true });
      }
    } catch (e) {
      results.push({ url, ok: false, error: String(e) });
    }
    done++;
    if (client) {
      client.postMessage({ type: "PRECACHE_PROGRESS", packId, done, total });
    }
  }

  const allOk = results.length > 0 && results.every((r) => r.ok);
  // Only a fully-downloaded pack counts as "available offline". A pack the
  // clear interrupted touches no registry entry at all: the registry was
  // emptied by the clear, and a post-clear re-download of the same pack may
  // already have registered itself.
  if (generation === contentCacheGeneration) {
    await setPackRegistered(packId, allOk);
  }
  const allClients = await self.clients.matchAll();
  for (const c of allClients) {
    c.postMessage({
      type: "PRECACHE_RESULT",
      packId,
      results,
      allOk,
    });
  }
}

async function checkContentCached(
  client: Client | null,
  packId: string,
  urls: string[]
) {
  const cache = await caches.open(CONTENT_CACHE);
  // Answer by pathname, not by exact `?v=` key: after a publish the requested
  // stamp no longer matches the stored key, but the pack IS still available
  // offline (the serving path resolves it by pathname), so reporting
  // "not downloaded" here would be a lie the user acts on.
  const held = await cachedPathnames(cache);
  const results = await Promise.all(
    urls.map(async (url) => {
      try {
        const u = new URL(url, self.location.origin);
        if (held.has(u.pathname)) return { url, cached: true };
      } catch {
        // fall through to the exact match
      }
      return { url, cached: !!(await cache.match(url)) };
    })
  );
  const allCached = results.length > 0 && results.every((r) => r.cached);
  if (client) {
    client.postMessage({
      type: "CONTENT_CACHE_STATUS",
      packId,
      urls: results,
      allCached,
    });
  }
}

async function removeContent(
  client: Client | null,
  packId: string,
  urls: string[]
) {
  await setPackRegistered(packId, false);
  const cache = await caches.open(CONTENT_CACHE);
  // Delete by pathname as well as by exact URL: a pack downloaded before a
  // publish is stored under the OLD `?v=` stamp, so an exact-URL delete left
  // its bytes behind — storage the user could never reclaim from the UI.
  const keys = await cache.keys();
  const byExact = new Set(urls);
  const byPath = new Set(
    urls
      .filter((url) => isPrecacheAllowed(url))
      .map((url) => new URL(url, self.location.origin).pathname)
  );
  await Promise.all(
    keys
      .filter((key) => {
        if (byExact.has(key.url)) return true;
        try {
          return byPath.has(new URL(key.url).pathname);
        } catch {
          return false;
        }
      })
      .map((key) => cache.delete(key))
  );
  const allClients = await self.clients.matchAll();
  for (const c of allClients) {
    c.postMessage({ type: "CONTENT_REMOVED", packId });
  }
}

async function reportCacheStats(client: Client | null) {
  if (!client) return;
  const cache = await caches.open(CONTENT_CACHE);
  const keys = await cache.keys();
  // Bounded-parallel sizing: sequential match+blob over a large explicit
  // cache outlived the page's 3s stats listener, so Settings silently
  // never showed a size. Content-Length first; blob only when absent.
  let size = 0;
  let statsCursor = 0;
  const sizeWorkers = Array.from({ length: Math.min(8, keys.length) }, async () => {
    while (statsCursor < keys.length) {
      const req = keys[statsCursor++];
      try {
        const res = await cache.match(req);
        if (!res) continue;
        const declared = Number(res.headers.get("content-length"));
        // A stored content-length beside a content-encoding is the
        // compressed wire size, not the decoded body the cache holds
        // (older WebKit entries kept both headers): only trust the
        // declared length when nothing was encoded.
        size +=
          Number.isFinite(declared) && declared > 0 && !res.headers.has("content-encoding")
            ? declared
            : (await res.blob()).size;
      } catch {
        // ignore
      }
    }
  });
  await Promise.all(sizeWorkers);
  // App-shell readiness: which route shells are in the page cache, plus
  // entry counts for the other automatic caches. Lets Settings → Downloads
  // show whether the full app is actually available offline.
  let shellReady: string[] = [];
  let staticCount = 0;
  let pageCount = 0;
  try {
    const pageCache = await caches.open(PAGE_CACHE);
    const [pageKeys, staticKeys] = await Promise.all([
      pageCache.keys(),
      caches.open(STATIC_CACHE).then((c) => c.keys()),
    ]);
    pageCount = pageKeys.length;
    staticCount = staticKeys.length;
    const have = new Set(pageKeys.map((r) => new URL(r.url).pathname));
    shellReady = APP_SHELL_ROUTES.filter((r) => have.has(r));
  } catch {
    // ignore — readiness stays empty
  }
  client.postMessage({
    type: "CONTENT_CACHE_STATS",
    count: keys.length,
    size,
    shell: { ready: shellReady, total: APP_SHELL_ROUTES.length, staticCount, pageCount },
    packCount: (await readPackRegistry()).length,
  });
}
