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
import { CacheFirst, ExpirationPlugin, NetworkFirst, StaleWhileRevalidate, Serwist } from "serwist";

declare const self: ServiceWorkerGlobalScope;

/** Injected by scripts/build-sw.js — changes on every build so the browser
 *  always detects a new worker after a deploy. NOT part of cache names:
 *  the content cache must survive deploys to keep downloaded packs. */
declare const __OSLER_SW_BUILD_ID__: string;

// Explicitly downloaded packs are retained until the user removes them. All
// automatically populated caches are bounded to avoid exhausting storage on
// lower-end Android devices, where quota eviction can terminate the PWA.
//
// Generation suffixes (v3/v2): bumped 2026-09 after the bundled-content
// removal — earlier generations may hold manifests/bodies for packs that no
// longer exist anywhere, which surfaced as phantom hub entries whose bodies
// 404 ("could not be loaded"). CONTENT_CACHE keeps v1 so explicit downloads
// survive the rotation.
const CONTENT_CACHE = "osler-content-v1";
const CONTENT_RUNTIME_CACHE = "osler-content-runtime-v2";
const STATIC_CACHE = "osler-static-v3";
const IMAGE_CACHE = "osler-images-v3";
// Route shells + RSC payloads keyed by UNVERSIONED urls (no content hash —
// /learn/ and /learn/index.txt keep the same key while their bytes change on
// every deploy). They must never survive a deploy: a stale shell references
// deleted /_next/static/* chunk hashes and feeds new payloads to an old
// runtime, so post-release route switches boot a version-soup app that stays
// broken until a hard refresh bypasses the worker (plain reloads re-serve
// the same stale shell via the SWR instant-hit). Wiped on every activate
// below; the page-side rewarm (controllerchange → triggerSilentRecache)
// repopulates within seconds, and hashed chunks in STATIC_CACHE plus
// explicit content downloads are untouched.
const PAGE_CACHE = "osler-pages-v3";
// Registry of explicitly-downloaded packs. Kept in its own tiny cache so
// generation rotations never orphan it and so the UI can report "N packs
// available offline" without status-checking every pack from the hubs.
const REGISTRY_CACHE = "osler-registry-v1";
const PACK_REGISTRY_KEY = "/__osler/pack-registry";

// Cache names from retired generations. Deleted one-shot on activate (below)
// so stale generations can't serve phantom content after an update.
const LEGACY_CACHES = [
  "osler-content-runtime-v1",
  "osler-static-v1",
  "osler-static-v2",
  "osler-images-v1",
  "osler-images-v2",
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
  "/qbank/",
  "/qbank/history/",
  "/flashcards/",
  "/osce/",
  "/videos/",
  "/profile/",
  "/settings/",
];

const DAY_SECONDS = 24 * 60 * 60;
const cacheableResponse = {
  cacheWillUpdate: async ({ response }: { response?: Response }) =>
    response?.status === 200 ? response : null,
};
// Thumbnails load via <img> (no-cors), so cross-origin posters arrive as
// opaque responses with status 0 — the strict rule above would never cache
// them and every visit would refetch every tile. Accept opaque here so
// repeat visits paint from cache; a cached opaque 404 still fires the img
// onError path, so VideoThumb's fallback chain keeps working.
const cacheableImageResponse = {
  cacheWillUpdate: async ({ response }: { response?: Response }) =>
    response?.status === 200 || response?.status === 0 ? response : null,
};

// Shared by both content fallbacks below: one registry, one 180-entry /
// 14-day bound for the runtime content cache.
const contentRuntimeExpiration = new ExpirationPlugin({ maxEntries: 180, maxAgeSeconds: 14 * DAY_SECONDS });
const contentVersionedFallback = new CacheFirst({
  cacheName: CONTENT_RUNTIME_CACHE,
  plugins: [cacheableResponse, contentRuntimeExpiration],
});
// A manifest is the minimum data needed to render a hub. It is CacheFirst:
// content-version stamps give a publish a new immutable cache key, so return
// visits can paint immediately without a manifest round trip.
const manifestCacheFirst = new CacheFirst({
  cacheName: CONTENT_RUNTIME_CACHE,
  plugins: [cacheableResponse, contentRuntimeExpiration],
});
const contentUnversionedFallback = new NetworkFirst({
  cacheName: CONTENT_RUNTIME_CACHE,
  plugins: [cacheableResponse, contentRuntimeExpiration],
});

const runtimeCaching: RuntimeCaching[] = [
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
      if (request.mode === "navigate") return true;
      if (url.origin !== self.location.origin) return false;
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
    handler: async ({ request, url }: { request: Request; url: URL }) => {
      const pageCache = await caches.open(PAGE_CACHE);

      // Helper to match cached route shells, trailing/non-trailing variants, and RSC data payloads
      const matchCached = async (): Promise<Response | undefined> => {
        const exact = await pageCache.match(request);
        if (exact) return exact;

        const sansSearch = await pageCache.match(request, { ignoreSearch: true, ignoreVary: true });
        if (sansSearch) return sansSearch;

        const p = url.pathname;
        const altPath = p.endsWith("/") ? p.slice(0, -1) : `${p}/`;
        const altReq = new Request(new URL(altPath + url.search, url.origin).href);
        const altHit = await pageCache.match(altReq, { ignoreSearch: true, ignoreVary: true });
        if (altHit) return altHit;

        if (p.endsWith(".txt")) {
          if (!p.endsWith("/index.txt")) {
            const dir = p.slice(0, -4);
            const indexTxt = dir.endsWith("/") ? `${dir}index.txt` : `${dir}/index.txt`;
            const hit = await pageCache.match(new URL(indexTxt, url.origin).href, { ignoreSearch: true, ignoreVary: true });
            if (hit) return hit;
          }
          if (p.includes("__next.")) {
            const dir = p.replace(/__next\.[^/]+$/, "");
            const indexTxt = `${dir}index.txt`;
            const hit = await pageCache.match(new URL(indexTxt, url.origin).href, { ignoreSearch: true, ignoreVary: true });
            if (hit) return hit;
          }
        }

        // Only fall back to root HTML shell for full-page browser navigations (never for RSC .txt)
        if (request.mode === "navigate") {
          const rootShell = await pageCache.match("/");
          if (rootShell) return rootShell;
        }

        return undefined;
      };

      // Fast path when completely offline: serve from cache immediately without network wait
      if (!self.navigator.onLine) {
        const hit = await matchCached();
        if (hit) return hit;
      }

      // Online or network attempt: Stale-While-Revalidate with instant cached response
      try {
        const cachedRes = await matchCached();
        const fetchPromise = fetch(request).then(async (networkRes) => {
          if (networkRes.ok) {
            await pageCache.put(request, networkRes.clone());
            const p = url.pathname;
            if (!p.includes(".")) {
              const altPath = p.endsWith("/") ? p.slice(0, -1) : `${p}/`;
              const altUrl = new URL(altPath + url.search, url.origin).href;
              await pageCache.put(altUrl, networkRes.clone());
            }
          }
          return networkRes;
        }).catch(async (fetchErr) => {
          if (cachedRes) return cachedRes;
          throw fetchErr;
        });

        return cachedRes || (await fetchPromise);
      } catch (err) {
        const fallback = await matchCached();
        if (fallback) return fallback;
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
        p === "/manifest.webmanifest" ||
        p === "/osler.config.json"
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

      let explicit = await contentCache.match(request);
      // Exact match only. An older ?v= entry for the same pathname must NOT
      // satisfy a newer stamp: after a publish the request carries the new
      // stamp, and serving the superseded bytes as current would have a
      // student study replaced medical content believing it fresh. On a miss
      // the versioned/unversioned runtime handler below fetches (online) or
      // the offline/catch fallbacks serve the best cached copy instead.
      if (explicit) return explicit;

      // Fast path when offline: immediately return best cached copy without network delay
      if (!self.navigator.onLine) {
        for (const cache of [contentCache, runtimeCache]) {
          const hit = await cache.match(request, { ignoreSearch: true, ignoreVary: true });
          if (hit) return hit;
        }
      }

      const fallback = url.searchParams.has("v") ? contentVersionedFallback : contentUnversionedFallback;
      try {
        return await fallback.handle({ request, event });
      } catch (err) {
        // Offline with a moved ?v= stamp or network error: serve cached copy
        for (const cache of [contentCache, runtimeCache]) {
          const hit = await cache.match(request, { ignoreSearch: true, ignoreVary: true });
          if (hit) return hit;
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

// One-shot purge of retired cache generations: without this, manifests and
// bodies cached under old names outlive the deploy that made them stale and
// keep serving phantom packs whose files 404 everywhere else. Runs before
// Serwist's own activate work finishes; failures are non-fatal.
self.addEventListener("activate", (event: ExtendableEvent) => {
  event.waitUntil(
    (async () => {
      try {
        await Promise.all(LEGACY_CACHES.map((name) => caches.delete(name)));
      } catch {
        // ignore — leftovers simply age out via their own expiration
      }
      try {
        // Per-deploy shells (see PAGE_CACHE note above): a new worker means
        // new HTML bytes, so drop every shell and let the rewarm + on-demand
        // network fetches repopulate. Without this, post-release navigations
        // keep serving the previous deploy's shells indefinitely.
        await caches.delete(PAGE_CACHE);
      } catch {
        // ignore — a surviving shell self-corrects on next revalidation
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
    case "PRECACHE_APP_SHELL":
      event.waitUntil(precacheAppShell(source, data.urls));
      break;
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
      event.waitUntil(
        Promise.all([
          caches.delete(CONTENT_CACHE),
          caches.delete(CONTENT_RUNTIME_CACHE),
        ]).then(() => caches.open(CONTENT_CACHE))
      );
      break;
    case "GET_CONTENT_CACHE_STATS":
      event.waitUntil(reportCacheStats(source));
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

async function precacheAppShell(client: Client | null, urls: string[]) {
  if (!Array.isArray(urls) || urls.length === 0) return;

  const staticCache = await caches.open(STATIC_CACHE);
  const pageCache = await caches.open(PAGE_CACHE);
  const contentCache = await caches.open(CONTENT_RUNTIME_CACHE);

  for (const rawUrl of urls) {
    try {
      const u = new URL(rawUrl, self.location.origin);
      if (u.origin !== self.location.origin && !isPrecacheAllowed(rawUrl)) {
        continue;
      }

      // Manifests belong with the content they describe: the serving path
      // only ever reads CONTENT_CACHE (explicit downloads) and
      // CONTENT_RUNTIME_CACHE, so a manifest parked in STATIC_CACHE would
      // be stored yet never served.
      let targetCache = staticCache;
      const p = u.pathname;
      if (
        p.startsWith("/osler-content/") ||
        p.startsWith("/v1/content/") ||
        p.startsWith("/v1/content-manifests/")
      ) {
        targetCache = contentCache;
      } else if (!p.includes(".") || p.endsWith(".html") || p.endsWith(".txt") || p === "/") {
        targetCache = pageCache;
      }

      // Route shells and manifests share URLs across deploys while their
      // bytes change, so always revalidate them: a skipped refresh would
      // pin a stale shell referencing long-deleted chunks. Hashed chunks
      // are immutable — the exists-guard below still applies to them.
      const immutable = targetCache === staticCache;
      if (immutable) {
        const existing = await targetCache.match(u.href);
        if (existing) continue;
      }
      const res = await fetch(u.href, { cache: "default" });
      if (res.ok) {
        await targetCache.put(u.href, res.clone());
        // For page routes, store both trailing-slash and non-trailing-slash keys
        if (targetCache === pageCache && !p.includes(".")) {
          const altPath = p.endsWith("/") ? p.slice(0, -1) : `${p}/`;
          const altUrl = new URL(altPath + u.search, u.origin);
          await targetCache.put(altUrl.href, res.clone());
        }
      }
    } catch {
      // Ignore individual resource errors
    }
  }

  client?.postMessage({ type: "APP_SHELL_PRECACHED", count: urls.length });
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

async function setPackRegistered(packId: string, registered: boolean): Promise<void> {
  const ids = await readPackRegistry();
  const has = ids.includes(packId);
  if (registered === has) return;
  const next = registered ? [...ids, packId] : ids.filter((id) => id !== packId);
  const cache = await caches.open(REGISTRY_CACHE);
  await cache.put(
    PACK_REGISTRY_KEY,
    new Response(JSON.stringify(next), { headers: { "Content-Type": "application/json" } })
  );
}

async function precacheContent(
  client: Client | null,
  packId: string,
  urls: string[]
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
      if (u.searchParams.has("v") && (await cache.match(u.href))) {
        cachedByPath.set(u.pathname, [new Request(url)]);
        results.push({ url, ok: true });
        done++;
        if (client) {
          client.postMessage({ type: "PRECACHE_PROGRESS", packId, done, total });
        }
        continue;
      }
      const superseded = cachedByPath.get(u.pathname) ?? [];
      await Promise.all(
        superseded.map((key) => cache.delete(key))
      );
      cachedByPath.delete(u.pathname);
      const res = await fetch(url);
      if (!res.ok) {
        results.push({ url, ok: false, status: res.status });
      } else {
        await cache.put(url, res.clone());
        cachedByPath.set(u.pathname, [new Request(url)]);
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
  // Only a fully-downloaded pack counts as "available offline".
  await setPackRegistered(packId, allOk);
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
  const results = await Promise.all(
    urls.map(async (url) => {
      const match = await cache.match(url);
      return { url, cached: !!match };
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
  await Promise.all(
    urls
      .filter((url) => isPrecacheAllowed(url))
      .map((url) => cache.delete(url))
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
  let size = 0;
  for (const req of keys) {
    try {
      const res = await cache.match(req);
      const blob = await res!.blob();
      size += blob.size;
    } catch {
      // ignore
    }
  }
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
