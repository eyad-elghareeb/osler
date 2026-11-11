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

const cacheSupported =
  typeof caches !== "undefined" &&
  (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1");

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
  const full = withVersion(url);
  const hit = await cacheMatch(full);
  if (hit) return hit.json();

  const res = await fetch(full, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} — ${full}`);
  await cachePut(full, res);
  return res.json();
}

/** The qbank category manifest (the pack tree). */
export async function fetchManifest() {
  await getContentVersion();
  return fetchJSON(`${API_BASE}/v1/content-manifests/${CATEGORY}/manifest.json`);
}

/** One pack data file (questions.json / passages.json / prompts.json / pack.json). */
export async function fetchPackFile(node, file) {
  await getContentVersion();
  const url = `${API_BASE}/v1/content/${CATEGORY}/${encodePath(node.path + file)}`;
  return fetchJSON(url);
}

/** Absolute URL of an asset that lives inside a pack's `images/` folder. */
export function assetUrl(node, src) {
  if (!src) return "";
  if (/^(https?:)?\/\//.test(src) || src.startsWith("data:") || src.startsWith("/")) return src;
  const base = src.includes("/") ? src : `images/${src}`;
  return withVersion(`${API_BASE}/v1/content/${CATEGORY}/${encodePath(node.path + base)}`);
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
