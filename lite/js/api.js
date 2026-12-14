/**
 * Osler Lite — Worker client.
 *
 * Reads the same R2-backed content the full app serves, over three
 * cacheable GET routes:
 *
 *   GET /v1/content-version                        → { version }
 *   GET /v1/content-manifests/qbank/manifest.json  → the pack tree
 *   GET /v1/content/qbank/<pack>/<file>.json       → a pack body
 *
 * Everything is cached in the browser's Cache API under the URL that
 * includes `?v=<stamp>`, so a repeated visit costs ZERO worker
 * invocations — the stamp only changes when an admin publishes.
 */

import { API_BASE, CATEGORY, VERSION_TTL_MS } from "./config.js";

const CACHE_NAME = "osler-lite-content-v1";
const VERSION_KEY = "osler-lite:version";

let version = null;
let versionFetchedAt = 0;
let versionPromise = null;
/** Guest content credential — course content is for students only, and Lite
 *  has no accounts at all, so every read carries one. */
let guestToken = null;
let guestExpiresAt = 0;
let guestPromise = null;
/** Renew this long before expiry (mirrors the main client's margin), so a
 *  long-lived Lite page never renders asset URLs with a dead credential. */
const GUEST_RENEW_MARGIN_MS = 12 * 60 * 60 * 1000;

const cacheSupported =
  typeof caches !== "undefined" &&
  (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1");

/**
 * Get (or renew) the guest credential. One POST, no account, no row: the
 * worker signs a short-lived token the content routes accept.
 */
async function getGuestToken(force = false) {
  if (!force && guestToken && guestExpiresAt - GUEST_RENEW_MARGIN_MS > Date.now()) return guestToken;
  if (guestPromise) return guestPromise;
  guestPromise = (async () => {
    try {
      const res = await fetch(`${API_BASE}/v1/guest/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(guestToken ? { refresh: guestToken } : {}),
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (typeof data?.token === "string") {
        guestToken = data.token;
        guestExpiresAt = typeof data.expiresAt === "number" ? data.expiresAt : Number.POSITIVE_INFINITY;
      }
      return guestToken;
    } catch {
      return null;
    } finally {
      guestPromise = null;
    }
  })();
  return guestPromise;
}

/** Append the credential. Media/img URLs need it in the query string; the
 *  fetch paths use it the same way so there is one mechanism. */
function withGuest(url) {
  if (!guestToken || /[?&]g=/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}g=${encodeURIComponent(guestToken)}`;
}

/** Cache key: the URL without the credential, so a token rotation does not
 *  orphan every cached pack. */
function cacheKey(url) {
  return url.replace(/([?&])g=[^&]*&?/, "$1").replace(/[?&]$/, "");
}

/** Encode a content path so every segment is URL-safe but `/` survives. */
function encodePath(path) {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

async function cacheMatch(url) {
  if (!cacheSupported) return undefined;
  try {
    return await caches.open(CACHE_NAME).then((c) => c.match(url));
  } catch {
    return undefined;
  }
}

async function cachePut(url, response) {
  if (!cacheSupported) return;
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(url, response.clone());
  } catch {
    /* quota or unsupported — the app still works, just without the cache */
  }
}

/**
 * Current content version stamp. Cached in memory and sessionStorage for
 * VERSION_TTL_MS; the worker edge-caches the route, so even a miss is cheap.
 */
export async function getContentVersion(force = false) {
  const now = Date.now();
  if (!force && version && now - versionFetchedAt < VERSION_TTL_MS) return version;

  try {
    const cached = sessionStorage.getItem(VERSION_KEY);
    if (!force && cached) {
      const parsed = JSON.parse(cached);
      if (parsed && parsed.version && now - parsed.at < VERSION_TTL_MS) {
        version = parsed.version;
        versionFetchedAt = parsed.at;
        return version;
      }
    }
  } catch {
    /* ignore */
  }

  if (!versionPromise) {
    versionPromise = (async () => {
      const res = await fetch(`${API_BASE}/v1/content-version`, {
        headers: { accept: "application/json" },
      });
      if (!res.ok) throw new Error(`content-version ${res.status}`);
      const data = await res.json();
      const stamp = data?.version ?? null;
      version = stamp;
      versionFetchedAt = Date.now();
      try {
        sessionStorage.setItem(VERSION_KEY, JSON.stringify({ version: stamp, at: versionFetchedAt }));
      } catch {
        /* ignore */
      }
      return stamp;
    })().finally(() => {
      versionPromise = null;
    });
  }
  return versionPromise;
}

/** Append the version stamp so the URL is immutable and edge-cacheable. */
function withVersion(url) {
  if (!version) return url;
  return `${url}${url.includes("?") ? "&" : "?"}v=${encodeURIComponent(version)}`;
}

/** Fetch JSON through the Cache API (network on miss). */
async function fetchJSON(url) {
  const full = withGuest(withVersion(url));
  const key = cacheKey(full);
  const hit = await cacheMatch(key);
  if (hit) return hit.json();

  let res = await fetch(full, { headers: { accept: "application/json" } });
  if (res.status === 401 && (await getGuestToken(true))) {
    res = await fetch(withGuest(withVersion(url)), { headers: { accept: "application/json" } });
  }
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} — ${full}`);
  await cachePut(key, res);
  return res.json();
}

/** The qbank category manifest (the pack tree). */
export async function fetchManifest() {
  await getGuestToken();
  await getContentVersion();
  return fetchJSON(`${API_BASE}/v1/content-manifests/${CATEGORY}/manifest.json`);
}

/** One pack data file (questions.json / passages.json / prompts.json / pack.json). */
export async function fetchPackFile(node, file) {
  await getGuestToken();
  await getContentVersion();
  const url = `${API_BASE}/v1/content/${CATEGORY}/${encodePath(node.path + file)}`;
  return fetchJSON(url);
}

/** Absolute URL of an asset that lives inside a pack's `images/` folder. */
export function assetUrl(node, src) {
  if (!src) return "";
  if (/^(https?:)?\/\//.test(src) || src.startsWith("data:") || src.startsWith("/")) return src;
  const base = src.includes("/") ? src : `images/${src}`;
  return withGuest(withVersion(`${API_BASE}/v1/content/${CATEGORY}/${encodePath(node.path + base)}`));
}

/** Drop every cached response (used by the "clear cache" control). */
export async function clearCache() {
  if (!cacheSupported) return;
  try {
    await caches.delete(CACHE_NAME);
  } catch {
    /* ignore */
  }
}
