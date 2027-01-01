
import { isDataSaverConnection } from "@/lib/osler/performance";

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
 *     fetches with bounded concurrency and skips URLs already cached.
 *   - Data Saver (`saveData`, or a slow-2g/2g link — `isDataSaverConnection`,
 *     the same gate the app-shell idle warm-up uses) skips chunks/manifests
 *     and warms route shells only.
 *   - Explicit pack downloads (useContentCache) remain the only path that
 *     pins pack bodies offline; this engine never bulk-downloads content.
 */

/** Small assets required for PWA identity and the offline fallback. The
 *  instance config is deliberately absent: it is baked into the bundle at
 *  build time and stripped from the export, so warming `/osler.config.json`
 *  only ever fetched a 404 on a deployed instance. */
export const CORE_STATIC_ASSETS = [
  "/manifest.webmanifest",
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
] as const;

/** Content category folders whose manifests count as site data. */
const MANIFEST_FOLDERS = ["qbank", "flashcard", "osce", "library", "pdf", "videos"] as const;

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
  // The PDF shelf is its own storage category now, so it warms its own
  // manifest rather than the library article index.
  pdfs: () => [import("./content").then((m) => m.loadCategoryTreeByFolder("pdf"))],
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
// The one sweep whose ack this page is still waiting for. A newer sweep
// replaces the waiter instead of stacking listeners: stacked listeners all
// consumed the FIRST ack that arrived, so a stale failed ack could eat the
// newer sweep's completion and a stale clean ack could complete a sweep
// that had not landed anything yet.
let pendingAckCleanup: (() => void) | null = null;
let sweepCounter = 0;
// Anti-stampede state. `isPrecaching` only covers URL discovery; the sweep
// itself runs in the worker after that flag drops, and every mount point
// (provider, login, onboarding) could then post another full sweep while
// the first was still fetching — and again immediately after a failed ack,
// turning one unreachable manifest into a refetch loop of ~280 URLs.
// Non-force calls therefore wait while an ack is outstanding (bounded, so
// a worker killed mid-sweep cannot block warming for the whole session)
// and cool down after a failed ack. A forced sweep (new worker took
// control) always runs.
let awaitingAckSince: number | null = null;
let lastFailedAckAt: number | null = null;
const ACK_WAIT_MS = 10 * 60 * 1000;
const FAILED_ACK_COOLDOWN_MS = 5 * 60 * 1000;

function sendPrecacheMessageToSW(urls: string[]) {
  if (
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    navigator.serviceWorker.controller
  ) {
    const sweepId = `sweep-${++sweepCounter}`;
    awaitingAckSince = Date.now();
    navigator.serviceWorker.controller.postMessage({
      type: "PRECACHE_APP_SHELL",
      urls: [...new Set(urls)],
      sweepId,
    });
    // Completion is the worker's to declare, not the post's: isCompleted
    // used to flip here, before a single URL had been fetched, so
    // "precached" could be true over an empty cache. The ack now carries
    // the worker's own ok/failed/skipped counts, and only a sweep with no
    // failures completes (skipped = deliberately never stored, e.g. the
    // no-store content-version stamp: it can never land, so it must not
    // veto readiness). An ack without counts is an older worker
    // mid-update; it completed under the old contract, so it still
    // completes here. An ack naming a different sweep is stale and is
    // ignored entirely — including its PAGES_WARMED.
    pendingAckCleanup?.();
    const onAck = (e: MessageEvent) => {
      const data = e.data as
        | { type?: string; failed?: number; sweepId?: string }
        | undefined;
      if (data?.type !== "APP_SHELL_PRECACHED") return;
      if (data.sweepId !== undefined && data.sweepId !== sweepId) return;
      pendingAckCleanup?.();
      awaitingAckSince = null;
      if ((data.failed ?? 0) > 0) lastFailedAckAt = Date.now();
      try {
        navigator.serviceWorker.controller?.postMessage({ type: "PAGES_WARMED" });
      } catch {}
      if ((data.failed ?? 0) === 0) {
        isCompleted = true;
        notify(true);
      }
    };
    pendingAckCleanup = () => {
      navigator.serviceWorker.removeEventListener("message", onAck);
      pendingAckCleanup = null;
    };
    navigator.serviceWorker.addEventListener("message", onAck);
    // No expiry timer: a slow sweep (hundreds of URLs, a 30s per-URL bound
    // in the worker) can legitimately outlive any short deadline, and an
    // expired listener silently discarded its clean ack. The waiter is
    // bounded to one and is replaced by the next sweep, so a worker that
    // never acks leaves at most this single listener behind.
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
  if (!options?.force) {
    const now = Date.now();
    if (awaitingAckSince !== null && now - awaitingAckSince < ACK_WAIT_MS) return;
    if (lastFailedAckAt !== null && now - lastFailedAckAt < FAILED_ACK_COOLDOWN_MS) return;
  }

  isPrecaching = true;

  return new Promise<void>((resolve) => {
    runOnIdle(() => {
      void (async () => {
        try {
          const saveData = isDataSaverConnection();
          // Route shells are kilobytes and the exact surface the iPad "empty
          // page" report was about — warm all of them on every tier.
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
          const chunkRoutes: readonly string[] = saveData
            ? [currentRoute.endsWith("/") || currentRoute.includes(".") ? currentRoute : `${currentRoute}/`]
            : APP_ROUTES;
          {
            let budget = MAX_WARM_URLS;
            for (const route of chunkRoutes) {
              if (budget <= 0) break;
              for (const chunk of await routeShellChunks(route, Math.min(budget, PER_ROUTE_CHUNK_CAP))) {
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
            // Data Saver skips manifests as the header promises: they are
            // kilobytes each, but the promise is the point of the setting.
            if (budget > 0 && !saveData) {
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
          // Completion flips in the ack handler, once the worker reports
          // what actually landed — not here, where nothing has yet.
          sendPrecacheMessageToSW([...urls]);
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
