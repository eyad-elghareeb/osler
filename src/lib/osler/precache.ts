
import { isConstrainedDevice } from "@/lib/osler/performance";

/**
 * Osler Background Precaching Engine
 *
 * Warms the app shell (every route + the chunks the active page already
 * loaded) and the content manifests on idle, so the PWA keeps working
 * offline beyond the pages the user has already visited.
 *
 * Cost control (why not "fetch everything"):
 *   - Route shells + manifests are kilobytes; chunks are discovered from the
 *     active page's own performance entries (already downloaded, no re-fetch
 *     to discover them) plus a bounded parse of each route shell.
 *   - Everything goes through ONE PRECACHE_APP_SHELL message; the worker
 *     fetches sequentially and skips URLs already cached.
 *   - Data Saver (`navigator.connection.saveData`) skips chunks/manifests
 *     and warms route shells only.
 *   - Explicit pack downloads (useContentCache) remain the only path that
 *     pins pack bodies offline; this engine never bulk-downloads content.
 */

/** Small assets required for PWA identity and first-run configuration. */
export const CORE_STATIC_ASSETS = [
  "/manifest.webmanifest",
  "/osler.config.json",
  "/offline.html",
  "/assets/favicon.png",
  "/assets/icons/icon-192.png",
] as const;

/** Every app route whose shell should be available offline. Trailing-slash
 *  form matches the static export (and the SW page cache) exactly. */
const APP_ROUTES = [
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
] as const;

/** Content category folders whose manifests count as site data. */
const MANIFEST_FOLDERS = ["qbank", "flashcard", "osce", "library", "videos"] as const;

/** Per-route chunk cap when discovering a route's scripts.
 *
 *  Measured against the export: every student route references 37-46 DISTINCT
 *  chunks, but the union across all 11 routes is only 72 files (~3.5 MB) because
 *  the layout and vendor bundles are shared. The old cap of 20 truncated each
 *  route's list before its own page chunk appeared, which is why `/settings/`
 *  and `/qbank/history/` had a cached shell but no entry chunk — they rendered
 *  as a blank page on a cold offline load. 60 covers any route in full while
 *  the deduping url set keeps the real transfer at 72 files. */
const PER_ROUTE_CHUNK_CAP = 60;

/** Upper bound on warmed chunk/manifest URLs per session (shells excluded).
 *  Comfortably above the 72-chunk union plus manifests, so the sweep is never
 *  cut short part-way through the route list. */
const MAX_WARM_URLS = 220;

let isPrecaching = false;
let isCompleted = false;
const listeners = new Set<(completed: boolean) => void>();

/** Route-exclusive chunk URLs already pre-evaluated this session (the script
 *  tag injection is idempotent, so repeat warm runs find their scripts and skip). */
const preEvaluatedChunks = new Set<string>();

/** Check if initial full precaching has finished in the current tab session. */
export function isSitePrecached(): boolean {
  return isCompleted;
}

/** Subscribe to precache completion events. */
export function onPrecacheComplete(fn: (completed: boolean) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify(completed: boolean) {
  for (const fn of [...listeners]) {
    try {
      fn(completed);
    } catch {}
  }
}

/**
 * Return only same-origin static resources the active page has already requested.
 * Reading performance entries avoids re-downloading and reparsing other route
 * documents merely to discover their chunks.
 */
function activeRouteAssets(): string[] {
  if (typeof performance === "undefined") return [];
  const urls = new Set<string>();
  for (const entry of performance.getEntriesByType("resource")) {
    try {
      const url = new URL(entry.name);
      if (url.origin === window.location.origin && url.pathname.startsWith("/_next/static/")) {
        urls.add(`${url.pathname}${url.search}`);
      }
    } catch {
      // Ignore malformed timing entries.
    }
  }
  return [...urls];
}

/**
 * Execute a callback on browser idle, with fallback to setTimeout.
 */
function runOnIdle(cb: () => void, timeout = 2500): void {
  if (typeof window === "undefined") return;
  if ("requestIdleCallback" in window) {
    (window as any).requestIdleCallback(cb, { timeout });
  } else {
    setTimeout(cb, 1200);
  }
}

/**
 * Warm a view's DATA (not just its route chunks) ahead of navigation.
 * Router prefetch makes the code arrive fast; without this the hub still
 * hangs on its first manifest round trip after commit. Everything warmed
 * here is memoized module-level (trees) or SW-cached (articles/videos), so
 * repeat calls are free and the target view paints from sync cache.
 */
const VIEW_DATA_WARMERS: Record<string, () => unknown[]> = {
  dashboard: () => [import("./content").then((m) => m.loadCategoryTrees())],
  learn: () => [import("./content").then((m) => m.loadCategoryTrees())],
  qbank: () => [
    import("./content").then((m) =>
      Promise.all([
        m.loadCategoryTree("quiz"),
        m.loadCategoryTree("bank"),
        m.loadCategoryTree("written"),
      ])
    ),
  ],
  flashcards: () => [import("./content").then((m) => m.loadCategoryTree("flashcard"))],
  osce: () => [import("./content").then((m) => m.loadCategoryTree("osce"))],
  videos: () => [
    import("./content").then((m) => m.loadCategoryTree("video")),
    // NOTE: no listAllVideos() here — that is one fetch per leaf pack
    // (60+ on large instances) on a mere nav hover. Leaves load on folder
    // open and on folder-card hover instead; the tree alone paints the hub.
  ],
  library: () => [import("./articles").then((m) => m.listAllArticles())],
  // Settings panes are code-split (settings.tsx mkSection): warm every
  // section chunk so opening one never pays a first-visit chunk round trip
  // (or hits an offline gap). backup-native-section serves two panes.
  settings: () => [
    Promise.all([
      import("@/components/osler/settings/theme-section"),
      import("@/components/osler/settings/language-section"),
      import("@/components/osler/settings/ai-section"),
      import("@/components/osler/settings/flashcards-section"),
      import("@/components/osler/settings/shortcuts-section"),
      import("@/components/osler/settings/downloads-section"),
      import("@/components/osler/settings/backup-native-section"),
      import("@/components/osler/settings/support-section"),
      import("@/components/osler/settings/about-section"),
      import("@/components/osler/settings/danger-section"),
      import("@/components/osler/settings/account-section"),
      import("@/components/osler/sync/sync-settings-section"),
      import("@/components/osler/settings/sessions-section"),
    ]),
  ],
};

/**
 * Intent signals arrive in bursts (pointer enter, touch start, focus, and the
 * shell's idle warmer can all target the same view). Keep one shared warm-up
 * per view while it is running so a route switch never competes with duplicate
 * manifest requests or dynamic imports for the same destination.
 */
const pendingViewWarms = new Map<string, Promise<void>>();

export function warmViewData(view: string): void {
  if (pendingViewWarms.has(view)) return;

  try {
    const warm = VIEW_DATA_WARMERS[view];
    if (!warm) return;

    const pending = Promise.allSettled(warm().map((task) => Promise.resolve(task)))
      .then(() => undefined)
      .finally(() => pendingViewWarms.delete(view));
    pendingViewWarms.set(view, pending);
  } catch {
    // Never let prefetch break navigation.
  }
}

/**
 * Send discovered precache URLs to the Service Worker so they reside in `STATIC_CACHE` & `PAGE_CACHE`.
 *
 * `PAGES_WARMED` is sent ONLY on the worker's ack, and the worker independently
 * verifies its own page cache before retiring an older generation — a timed
 * fallback here used to be able to retire the last populated generation after a
 * warm that never ran, which left every route offline-broken until a restart.
 */
function sendPrecacheMessageToSW(urls: string[]) {
  if (
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    navigator.serviceWorker.controller
  ) {
    navigator.serviceWorker.controller.postMessage({
      type: "PRECACHE_APP_SHELL",
      urls: [...new Set(urls)],
    });
    const onAck = (e: MessageEvent) => {
      if ((e.data as { type?: string })?.type !== "APP_SHELL_PRECACHED") return;
      navigator.serviceWorker.removeEventListener("message", onAck);
      try {
        navigator.serviceWorker.controller?.postMessage({ type: "PAGES_WARMED" });
      } catch {}
    };
    navigator.serviceWorker.addEventListener("message", onAck);
  }
}

/**
 * Discover the JS/CSS chunks a route shell references, by fetching its static
 * HTML and extracting /_next/static/* URLs. Bounded per route; failures
 * (offline boot, missing route) yield no URLs rather than throwing.
 */
async function routeShellChunks(route: string, budget: number): Promise<string[]> {
  if (budget <= 0) return [];
  try {
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 8000);
    // no-store: an HTTP-cached shell from the previous deploy references
    // deleted chunk hashes — warming those is pure waste.
    const res = await fetch(route, { cache: "no-store", signal: ctrl.signal });
    window.clearTimeout(timer);
    if (!res.ok) return [];
    const html = await res.text();
    const found = new Set<string>();
    const re = /\/_next\/static\/[^"'\s)]+?\.(?:js|css)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null && found.size < budget) {
      found.add(m[0]);
    }
    return [...found];
  } catch {
    return [];
  }
}

/**
 * Pre-EVALUATE a destination route's exclusive client chunks at idle.
 *
 * The SW warm (above) only removes the network round trip: the chunk scripts
 * still parse + evaluate on the main thread mid-navigation, behind a
 * crossfade that is already holding the frozen previous view (~50-80 ms at
 * the 4x-throttled target for the /qbank/ route-exclusive set — the 57 KB
 * studio chunk included). Script-tag injection at idle evaluates the SAME
 * webpack registration the route would run on navigation (entries are pure
 * `self.webpackChunk.push` factories, order-independent), so the later tap
 * goes straight to the RSC apply + React commit.
 *
 * Only chunks the current page has NOT already executed (diffed against
 * performance resource entries) and only JS are injected; one script per
 * idle tick behind the gesture cooldown, because a 57 KB chunk evaluates in
 * one synchronous burst (same principle as warmLazySurfaces' heavy chain).
 */
async function preEvaluateRouteChunks(routesToChunks: Map<string, string[]>): Promise<void> {
  if (typeof document === "undefined") return;
  // The precise executed set: everything this page already fetched from
  // /_next/static (script tags, preloads, dynamic imports).
  const executed = new Set<string>(activeRouteAssets());
  // Warm-guard listeners without warmLazySurfaces: app-shell skips that
  // chain on constrained tiers, so the pre-eval must own its cooldown
  // (installWarmGestureGuard is an idempotent singleton).
  const { installWarmGestureGuard, whenQuiet } = await import("./warm-guard");
  installWarmGestureGuard();
  const candidates: string[] = [];
  for (const chunks of routesToChunks.values()) {
    for (const chunk of chunks) {
      if (!chunk.endsWith(".js") || preEvaluatedChunks.has(chunk) || executed.has(chunk)) continue;
      candidates.push(chunk);
      executed.add(chunk); // don't re-pick another route's same chunk
    }
  }
  if (!candidates.length) return;
  whenQuiet(() => {
    const inject = (i: number) => {
      if (i >= candidates.length) return;
      const src = candidates[i];
      preEvaluatedChunks.add(src);
      if (!document.querySelector(`script[src="${src}"]`)) {
        const s = document.createElement("script");
        s.src = src;
        s.async = true;
        s.addEventListener("error", () => undefined, { once: true });
        document.head.appendChild(s);
      }
      const next = (n: number) => {
        const w = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void };
        if (typeof w.requestIdleCallback === "function") {
          w.requestIdleCallback(() => whenQuiet(() => inject(n)), { timeout: 4000 });
        } else window.setTimeout(() => whenQuiet(() => inject(n)), 200);
      };
      next(i + 1);
    };
    inject(0);
  });
}

/**
 * Warm the app shell after it is already interactive: every route shell, the
 * chunks the active page already loaded, a bounded set of chunks referenced
 * by the other route shells, and the content manifests. The worker must be
 * controlling this page before we issue requests; otherwise this would
 * duplicate network work without retaining anything for offline use.
 *
 * Idempotent: Subsequent calls in the same session return immediately unless `force: true`.
 */
export async function startBackgroundPrecaching(options?: { force?: boolean }): Promise<void> {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
  if (!navigator.serviceWorker.controller || isPrecaching || (isCompleted && !options?.force)) return;

  isPrecaching = true;

  return new Promise<void>((resolve) => {
    runOnIdle(() => {
      void (async () => {
        try {
          const saveData =
            typeof navigator !== "undefined" &&
            (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true;
          // Route shells are kilobytes and the exact surface the iPad "empty
          // page" report was about — warm all of them on every tier.
          // Constrained devices still skip chunks/manifests below.
          const constrained = isConstrainedDevice();
          const currentRoute = window.location.pathname || "/";
          const routes = APP_ROUTES;
          const urls = new Set<string>([...routes, currentRoute, ...CORE_STATIC_ASSETS, ...activeRouteAssets()]);

          // Add Next.js static RSC payloads and normalized route variants
          for (const route of routes) {
            const trimmed = route.replace(/\/$/, "");
            if (trimmed) {
              urls.add(trimmed);
              urls.add(`${trimmed}.txt`);
            }
            if (route === "/") {
              urls.add("/index.txt");
              urls.add("/__next._tree.txt");
              urls.add("/__next._full.txt");
            } else {
              urls.add(`${route}index.txt`);
              urls.add(`${route}__next._tree.txt`);
              urls.add(`${route}__next._full.txt`);
            }
          }
          urls.add("/osler-content/content-version.json");

          // Chunks. A cached shell whose chunks were never fetched renders a
          // blank page on a cold offline load — the shell HTML paints, React
          // never boots. The whole route set is warmed even on a constrained
          // device, because the measured union is only 72 files (~3.5 MB) and
          // they are shared: a 4-core tablet that warms just the current route
          // leaves every other route a blank shell offline, which is the
          // reported bug. An explicit Data Saver choice still skips the sweep.
          //
          // Constrained tiers used to warm ONLY the current route's chunks —
          // measured effect: the first dashboard→qbank tab tap on the target
          // 4-core tablet paid the full /qbank/ route-exclusive chunk set
          // (~111 KB gz, 57 KB studio chunk included) as a network round trip
          // mid-transition, behind a crossfade that is already holding the
          // frozen old view. The two study hubs the daily flow lands in are
          // small as route-exclusive sets (qbank +111 KB, flashcards +~35 KB)
          // and turn that first tap into a SW-cache hit, so they ride along.
          const chunkRoutes: readonly string[] = saveData
            ? [currentRoute.endsWith("/") || currentRoute.includes(".") ? currentRoute : `${currentRoute}/`]
            : constrained
              ? [currentRoute.endsWith("/") || currentRoute.includes(".") ? currentRoute : `${currentRoute}/`, "/qbank/", "/flashcards/"]
              : APP_ROUTES;
          const routeChunks = new Map<string, string[]>();
          {
            let budget = MAX_WARM_URLS;
            for (const route of chunkRoutes) {
              if (budget <= 0) break;
              const chunks = await routeShellChunks(route, Math.min(budget, PER_ROUTE_CHUNK_CAP));
              routeChunks.set(route, chunks);
              for (const chunk of chunks) {
                // Charge the budget only for chunks that are actually NEW.
                // Routes share the layout and vendor bundles, so charging
                // duplicates exhausted the budget around the sixth route and
                // left the tail (`/settings/`) with a shell and no entry
                // chunk — a blank page offline.
                if (urls.has(chunk)) continue;
                urls.add(chunk);
                budget--;
              }
            }
            if (budget > 0) {
              const { manifestUrl, localManifestUrl } = await import("./content-url");
              for (const folder of MANIFEST_FOLDERS) {
                if (budget <= 0) break;
                try {
                  urls.add(manifestUrl(folder));
                  urls.add(localManifestUrl(folder));
                  budget -= 2;
                } catch {
                  // Config not ready — manifests warm on next navigation.
                }
              }
            }
          }
          sendPrecacheMessageToSW([...urls]);
          isCompleted = true;
          notify(true);
          // Pre-evaluate the study hub's route-exclusive chunks once the
          // network warm has fetched them (the SW's CacheFirst handler then
          // serves the script-tag injection from cache). Reuses the chunk
          // lists the sweep above already discovered — no second shell fetch.
          // Same route selection as the constrained chunk warm: the two
          // routes the daily flow lands in; Data Saver stays on-demand.
          if (!saveData) {
            const warmTargets = new Map<string, string[]>();
            const warmRoute = (r: string) => {
              const chunks = routeChunks.get(r);
              if (chunks?.length) warmTargets.set(r, chunks);
            };
            warmRoute("/qbank/");
            warmRoute("/flashcards/");
            if (warmTargets.size) void preEvaluateRouteChunks(warmTargets);
          }
        } catch (err) {
          console.warn("[precache] active route warming encountered an issue:", err);
        } finally {
          isPrecaching = false;
          resolve();
        }
      })();
    });
  });
}

/**
 * Silently refresh the active app shell after a new Service Worker activates.
 */
export async function triggerSilentRecache(): Promise<void> {
  if (typeof window === "undefined") return;
  isCompleted = false;
  return startBackgroundPrecaching({ force: true });
}

/**
 * Initialize automatic active-route recaching after a Service Worker update.
 */
let listenersAttached = false;
export function initBackgroundSyncListeners(): void {
  if (listenersAttached || typeof window === "undefined") return;
  listenersAttached = true;

  // Recache when a new Service Worker takes control
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      void triggerSilentRecache();
    });
  }

}
