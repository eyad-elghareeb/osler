// ---------------------------------------------------------------------------
// Caching primitives shared by the public content routes and the publish path.
//
// Two problems this module solves:
//
// 1. The Cache API keys on the FULL request URL. Reads used `url.origin`, so a
//    publish invoked on a different host (worker.dev vs a custom domain) could
//    never reconstruct the key to evict it. Every content/manifest/version
//    cache key now uses one fixed canonical origin, so eviction is possible.
//
// 2. `_osler.config.json` was re-read from R2 on nearly every request (and once
//    per isolate). With an optional KV binding it becomes a shared, TTL-bound
//    read-through cache; without one the behaviour is exactly as before.
//
// Everything here is free-plan compatible: KV and the realtime poke are
// optional bindings, and the canonical keys/TTLs work with just Workers Cache.
// ---------------------------------------------------------------------------

/** Stable host for Cache API keys. This is a KEY, never a network destination
 *  — nothing is ever fetched from it. Keep it constant across deploys so a
 *  publish can delete the exact entry a student request created. */
import { DEFAULT_COHORT, cohortCacheKeyPath } from "./tenant";
export const CACHE_KEY_ORIGIN = "https://osler-cache.internal";

export const WORKER_CONFIG_KEY = "_osler.config.json";
/** KV entry holding the parsed admin config. Non-authoritative: sessions,
 *  tokens and auth decisions must never read from here (KV is eventually
 *  consistent, including cached misses). */
export const KV_CONFIG_CACHE_KEY = "worker-config-v1";
/** Safety TTL so a missed invalidation can never pin config forever. Admin
 *  config writes delete the key explicitly. */
export const CONFIG_CACHE_TTL_S = 60;

export interface CacheEnv {
  CONTENT?: R2Bucket;
  CONFIG_CACHE?: KVNamespace;
}

export interface CacheFlags {
  /** Master switch for the public content/version/manifest edge cache. */
  enabled: boolean;
  /** Use the KV read-through cache when the binding is present. */
  kvConfig: boolean;
  /** Evict canonical keys after a publish/version bump. */
  purgeOnPublish: boolean;
  /** Poke connected devices through UserSyncHub after a version bump. */
  realtimePoke: boolean;
}

const DEFAULT_FLAGS: CacheFlags = {
  enabled: true,
  kvConfig: true,
  purgeOnPublish: true,
  realtimePoke: true,
};

/** Build a GET Request usable as a canonical Cache API key. `pathAndQuery`
 *  must start with `/` and may include a `?v=` marker.
 *
 *  The key is built on a fixed internal origin, so the request's own host is
 *  not in it. On an instance running several cohorts that would let one
 *  cohort's cached manifest answer another's request, so a non-default cohort
 *  gets its own namespace under `/c/<cohort>/`. The default cohort keeps the
 *  bare path, which is what every existing cached entry is keyed under. */
export function canonicalCacheKey(pathAndQuery: string, cohort?: string, defaultCohort?: string, semester?: string | null): Request {
  return new Request(`${CACHE_KEY_ORIGIN}${cohortCacheKeyPath(pathAndQuery, cohort ?? DEFAULT_COHORT, defaultCohort ?? DEFAULT_COHORT, semester)}`, { method: "GET" });
}

/** Read the admin config through KV when available, falling back to R2.
 *  Returns null when the object is missing or unreadable — callers keep their
 *  existing defaults on that path. */
export async function readWorkerConfig<T = Record<string, unknown>>(
  env: CacheEnv,
  opts: { useKv?: boolean } = {},
): Promise<T | null> {
  // `useKv` is read directly from the fetched document by getCacheFlags (which
  // calls this with useKv:false) to avoid a self-referential flag lookup.
  const kv = opts.useKv === false ? undefined : env.CONFIG_CACHE;
  if (kv) {
    try {
      const hit = await kv.get(KV_CONFIG_CACHE_KEY, "json");
      if (hit && typeof hit === "object" && !Array.isArray(hit)) return hit as T;
    } catch {
      // KV outage must never take config reads down — fall through to R2.
    }
  }
  if (!env.CONTENT) return null;
  try {
    const obj = await env.CONTENT.get(WORKER_CONFIG_KEY);
    if (!obj) return null;
    const cfg = JSON.parse(await obj.text()) as T;
    if (kv) {
      // Best-effort: a failure here only means the next read goes to R2 again.
      await kv.put(KV_CONFIG_CACHE_KEY, JSON.stringify(cfg), { expirationTtl: CONFIG_CACHE_TTL_S }).catch(() => {});
    }
    return cfg;
  } catch {
    return null;
  }
}

/**
 * Read config for the flag lookup itself. Bypasses KV on every call so a stale
 * snapshot can never revert a flag that was just toggled; the in-isolate memory
 * cache still bounds R2 reads to one per TTL window per isolate.
 */
export async function readWorkerConfigForFlags(env: CacheEnv): Promise<Record<string, unknown> | null> {
  const cfg = await readWorkerConfig<{ worker?: { cache?: Partial<CacheFlags> } }>(env, { useKv: false });
  return cfg ?? null;
}

/** Drop the KV config snapshot after an admin write. R2 stays authoritative. */
export async function invalidateWorkerConfigCache(env: CacheEnv): Promise<void> {
  const kv = env.CONFIG_CACHE;
  if (!kv) return;
  try {
    await kv.delete(KV_CONFIG_CACHE_KEY);
  } catch {
    // The 60s TTL bounds any staleness if the delete fails.
  }
}

let flagsMemory: { flags: CacheFlags; at: number } | null = null;

/** Cache behaviour flags from `worker.cache` in the admin config. Defaults are
 *  all-on so an instance that never configures this section is unchanged. */
export async function getCacheFlags(env: CacheEnv): Promise<CacheFlags> {
  const now = Date.now();
  if (flagsMemory && now - flagsMemory.at < CONFIG_CACHE_TTL_S * 1000) return flagsMemory.flags;
  const cfg = await readWorkerConfigForFlags(env);
  const raw = (cfg?.worker as { cache?: Partial<CacheFlags> } | undefined)?.cache ?? {};
  const flags: CacheFlags = {
    enabled: raw.enabled !== false,
    kvConfig: raw.kvConfig !== false,
    purgeOnPublish: raw.purgeOnPublish !== false,
    realtimePoke: raw.realtimePoke !== false,
  };
  flagsMemory = { flags, at: now };
  return flags;
}

/** After a config write, recompute flags on the next read. */
export function resetCacheFlags(): void {
  flagsMemory = null;
}

/** Read the admin config for a normal request, honouring the `kvConfig` flag.
 *  getCacheFlags reads R2 directly, so there is no circular dependency. */
export async function readConfigForRequest<T = Record<string, unknown>>(env: CacheEnv): Promise<T | null> {
  const flags = await getCacheFlags(env);
  return readWorkerConfig<T>(env, { useKv: flags.kvConfig });
}

/** Delete the canonical edge entries a publish must invalidate: the version
 *  stamp and every category manifest. Versioned content/manifest URLs are
 *  immutable (keyed by the new ?v=) and need no eviction; range slices are for
 *  large media that publishing never rewrites. TTL remains the safety net.
 *
 *  Scoped to the publishing cohort: the default cohort's keys are the bare
 *  paths they have always been, a named cohort's are under `/c/<cohort>/`. */
export async function purgePublishedCache(categories: readonly string[], cohort?: string, defaultCohort?: string, semester?: string | null): Promise<void> {
  const paths = ["/v1/content-version", ...categories.map((c) => `/v1/content-manifests/${c}/manifest.json`)];
  await Promise.all(paths.map((p) => caches.default.delete(canonicalCacheKey(p, cohort, defaultCohort, semester)).catch(() => {})));
}

/** Cache only the final, public representation. The caller builds the key
 * from a fixed route and cohort, and stamps CORS for each client on return. */
export async function servePublicMetadata(input: {
  key: Request;
  cache?: Pick<Cache, "match" | "put">;
  allowMiss: () => boolean;
  load: () => Promise<Response>;
  waitUntil: (promise: Promise<unknown>) => void;
}): Promise<{ response: Response; hit: boolean } | null> {
  const { key, cache, allowMiss, load, waitUntil } = input;
  try {
    const cached = await cache?.match(key);
    if (cached) return { response: cached, hit: true };
  } catch { /* edge cache is optional */ }
  if (!allowMiss()) return null;
  const response = await load();
  if (cache && response.ok) {
    waitUntil(cache.put(key, response.clone()).catch(() => {}));
  }
  return { response, hit: false };
}
