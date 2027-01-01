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

/** Cache-Control for the public boot metadata (/v1/health, /v1/cohorts,
 *  /v1/config, /v1/curriculum). max-age alone made every boot after the
 *  first minute block on a revalidation round trip — for /v1/config
 *  that is the ~277 KB document's 304, on the critical path of first
 *  paint. stale-while-revalidate lets the browser answer instantly
 *  from its copy and refresh in the background (the next boot is
 *  fresh; an admin toggle is at most one boot stale inside the
 *  window, on top of the max-age staleness already accepted), and
 *  stale-if-error keeps the last known boot metadata serving through
 *  a Worker outage instead of falling back to the baked config. The
 *  edge entry itself is unaffected: servePublicMetadata stores the
 *  same response, and the Cache API honours max-age for its copy. */
export const PUBLIC_METADATA_CACHE_CONTROL =
  "public, max-age=60, stale-while-revalidate=300, stale-if-error=3600";
/** KV entry holding the parsed admin config. Non-authoritative: sessions,
 *  tokens and auth decisions must never read from here (KV is eventually
 *  consistent, including cached misses). */
export const KV_CONFIG_CACHE_KEY = "worker-config-v1";
/** Safety TTL so a missed invalidation can never pin config forever. Admin
 *  config writes delete the key explicitly. */
export const CONFIG_CACHE_TTL_S = 60;
/** In-isolate parsed-config memo. Shorter than the KV TTL: it exists to stop
 *  every route in one request (flags, plan, the route itself) re-reading and
 *  re-parsing the same document, not to extend how stale config may be. */
export const CONFIG_MEMO_TTL_MS = 30_000;

export interface CacheEnv {
  CONTENT?: R2Bucket;
  CONFIG_CACHE?: KVNamespace;
  /** Bound by the request scope (request-scope.ts). When present the memo is
   *  keyed by cohort/semester, because the scoped bucket is a fresh Proxy per
   *  request and its identity cannot key anything. */
  COHORT?: string;
  COHORT_DEFAULT?: string;
  SEMESTER?: string | null;
}

/* ── Request coalescing ───────────────────────────────────────────────────
 * A cold isolate answering a burst (exam start, dashboard poll) used to run
 * the same config/flags/plan/curriculum read once per concurrent request:
 * the TTL memos only help AFTER the first read lands. `coalesce` shares one
 * in-flight promise per key, so N concurrent callers pay one compute.
 *
 * A rejection is never cached: the entry is dropped as soon as the promise
 * settles, every waiter sees the same rejection, and the next caller retries
 * the compute instead of inheriting a pinned failure. */
const inFlight = new Map<string, Promise<unknown>>();

export function coalesce<T>(key: string, compute: () => Promise<T>): Promise<T> {
  const existing = inFlight.get(key);
  if (existing) return existing as Promise<T>;
  const promise = (async () => compute())();
  inFlight.set(key, promise);
  const drop = () => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  };
  // Registered before any caller's await, so a caller that retries from its
  // own catch/then already sees the entry gone.
  promise.then(drop, drop);
  return promise;
}

const objectScopeIds = new WeakMap<object, number>();
let nextObjectScopeId = 1;

/** The identity a per-isolate memo is keyed under for this env.
 *
 *  Scoped requests carry COHORT/SEMESTER and a per-request bucket Proxy, so
 *  the scope names the entry. Unscoped callers (cron, tests, admin tools)
 *  hold the raw binding, whose identity is stable — and distinct fake
 *  buckets in tests stay isolated from each other. */
export function memoScopeId(env: CacheEnv, includeSemester = true): string {
  if (typeof env.COHORT === "string") {
    return `c:${env.COHORT}${includeSemester ? `|s:${env.SEMESTER ?? ""}` : ""}`;
  }
  const identity = (env.CONTENT ?? env.CONFIG_CACHE ?? env) as object;
  let id = objectScopeIds.get(identity);
  if (id === undefined) {
    id = nextObjectScopeId++;
    objectScopeIds.set(identity, id);
  }
  return `o:${id}`;
}

/** `coalesce` under this env's memo scope, so two cohorts (or two buckets)
 *  never share an in-flight read of different underlying objects. */
export function coalesceScoped<T>(
  env: CacheEnv,
  key: string,
  compute: () => Promise<T>,
  includeSemester = true,
): Promise<T> {
  return coalesce(`${memoScopeId(env, includeSemester)}|${key}`, compute);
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

/* The parsed config, memoised per isolate for CONFIG_MEMO_TTL_MS.
 *
 * Two slots, because the two sources have different freshness contracts: the
 * flag lookup reads R2 directly so a stale KV snapshot can never revert a
 * flag that was just toggled, and it must not be answered from the KV slot.
 * A read that falls back to R2 (no KV bound, or KV miss/outage) lands in the
 * R2 slot, so flags + plan + route share that one read.
 *
 * Only a parsed document is memoised. Null means missing OR unreadable, and
 * pinning that for 30s would turn a transient R2 failure into a config
 * outage (the plan refresh's 5s failure retry depends on re-reading).
 * Callers share the memoised object: treat it as read-only. */
const configMemo = new Map<string, { value: unknown; at: number }>();
/** Bumped on every invalidation. A read that started before a config write
 *  neither repopulates the memo nor accepts post-write joiners. */
let configGeneration = 0;

/** Drop the parsed-config memo after a config write. */
export function clearWorkerConfigMemo(): void {
  configGeneration += 1;
  configMemo.clear();
}

/** Read the admin config through KV when available, falling back to R2.
 *  Returns null when the object is missing or unreadable — callers keep their
 *  existing defaults on that path. Concurrent reads coalesce into one, and a
 *  parsed document is memoised in-isolate (see above).
 *
 *  `fresh` bypasses the memo (the fetched document still refreshes it). It is
 *  for callers whose result is PERSISTED — the manifest writers stamp folder
 *  icons/order from the config into a stored manifest. A config write only
 *  invalidates the isolate that served it, so a rebuild landing on another
 *  isolate could otherwise bake a just-cleared icon back into the manifest
 *  for as long as that manifest lives, long past the memo TTL. Pair it with
 *  `useKv: false`: a stale KV snapshot must not revert the write either. */
/**
 * A config read that keeps "there is no config" apart from "the config
 * could not be read". The distinction is a security boundary for the
 * billing section: a missing document is a fresh instance that sells
 * nothing, while an unreadable/corrupt one may name paid packs this
 * isolate cannot see — treating the second as the first opened every
 * paid pack on a cold isolate for the plan-cache TTL. `unknown` also
 * covers a stored document that is not a JSON object and a missing
 * CONTENT binding (nothing can prove what the instance sells).
 */
export type WorkerConfigRead<T> =
  | { status: "ok"; config: T }
  | { status: "missing" }
  | { status: "unknown" };

export async function readWorkerConfig<T = Record<string, unknown>>(
  env: CacheEnv,
  opts: { useKv?: boolean; fresh?: boolean } = {},
): Promise<T | null> {
  const read = await readWorkerConfigDetailed<T>(env, opts);
  return read.status === "ok" ? read.config : null;
}

export async function readWorkerConfigDetailed<T = Record<string, unknown>>(
  env: CacheEnv,
  opts: { useKv?: boolean; fresh?: boolean } = {},
): Promise<WorkerConfigRead<T>> {
  // `useKv` is read directly from the fetched document by getCacheFlags (which
  // calls this with useKv:false) to avoid a self-referential flag lookup.
  const kv = opts.useKv === false ? undefined : env.CONFIG_CACHE;
  const generation = configGeneration;
  // Config is instance-wide (`_osler.config.json` is prefix-exempt), so the
  // semester is not part of the key; the cohort still is, which only
  // fragments the memo, never mixes documents.
  const scope = memoScopeId(env, false);
  const memoKey = (slot: "kv" | "r2") => `${scope}|config:${slot}`;
  const memoised = (slot: "kv" | "r2"): T | undefined => {
    const entry = configMemo.get(memoKey(slot));
    return entry && Date.now() - entry.at < CONFIG_MEMO_TTL_MS ? (entry.value as T) : undefined;
  };
  const fromMemo = opts.fresh ? undefined : memoised(kv ? "kv" : "r2");
  if (fromMemo !== undefined) return { status: "ok", config: fromMemo };
  // Fresh reads coalesce only with each other: joining a normal in-flight
  // read could hand back a document fetched before the write being checked.
  return coalesce(`${memoKey(kv ? "kv" : "r2")}|g${generation}${opts.fresh ? "|fresh" : ""}`, async (): Promise<WorkerConfigRead<T>> => {
    // A coalesced twin may have filled the memo while this call queued.
    const filled = opts.fresh ? undefined : memoised(kv ? "kv" : "r2");
    if (filled !== undefined) return { status: "ok", config: filled };
    const remember = (slot: "kv" | "r2", cfg: unknown) => {
      if (generation === configGeneration && cfg && typeof cfg === "object") {
        if (configMemo.size > 64) configMemo.clear();
        configMemo.set(memoKey(slot), { value: cfg, at: Date.now() });
      }
    };
    if (kv) {
      try {
        const hit = await kv.get(KV_CONFIG_CACHE_KEY, "json");
        if (hit && typeof hit === "object" && !Array.isArray(hit)) {
          remember("kv", hit);
          return { status: "ok", config: hit as T };
        }
      } catch {
        // KV outage must never take config reads down — fall through to R2.
      }
    }
    if (!env.CONTENT) return { status: "unknown" };
    try {
      const obj = await env.CONTENT.get(WORKER_CONFIG_KEY);
      if (!obj) return { status: "missing" };
      const parsed = JSON.parse(await obj.text()) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { status: "unknown" };
      const cfg = parsed as T;
      remember("r2", cfg);
      if (kv) {
        // The KV snapshot written below is this same document, so the KV
        // slot can serve it without a KV get on the next request.
        remember("kv", cfg);
        // Best-effort: a failure here only means the next read goes to R2 again.
        await kv.put(KV_CONFIG_CACHE_KEY, JSON.stringify(cfg), { expirationTtl: CONFIG_CACHE_TTL_S }).catch(() => {});
      }
      return { status: "ok", config: cfg };
    } catch {
      return { status: "unknown" };
    }
  });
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

export type WorkerConfigMutation<T> =
  | { ok: true; value: T }
  | { ok: false; reason: "corrupt" | "changed" };

/**
 * Edit one section of the config document without overwriting a write
 * that landed in between. The partial writers (guest revoke, billing
 * plans) used to read the whole document, change their section, and
 * put the whole document back unconditionally: a billing save racing
 * the guest kill switch put guestEpoch back to the value the revoke
 * had just invalidated, and a revoke racing a billing save restored
 * the old plans — both answering ok.
 *
 * The put is conditional on the etag that was read (the content-backup
 * manifest precedent); a document that moved is re-read and the
 * mutation re-applied on the fresh copy, so `mutate` must be a pure
 * function of the document it is handed. Bounded: a document that
 * keeps moving answers "changed" and nothing is written. A missing
 * document starts from {} and the put only lands if it is still
 * missing; a stored document that is not a JSON object is "corrupt"
 * and is never overwritten.
 */
export async function mutateWorkerConfig<T>(
  env: CacheEnv,
  mutate: (cfg: Record<string, unknown>) => T,
): Promise<WorkerConfigMutation<T>> {
  const bucket = env.CONTENT;
  if (!bucket) return { ok: false, reason: "changed" };
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const existing = await bucket.get(WORKER_CONFIG_KEY);
    let cfg: Record<string, unknown> = {};
    if (existing) {
      try {
        const parsed = JSON.parse(await existing.text()) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { ok: false, reason: "corrupt" };
        }
        cfg = parsed as Record<string, unknown>;
      } catch {
        return { ok: false, reason: "corrupt" };
      }
    }
    const value = mutate(cfg);
    const written = await bucket.put(WORKER_CONFIG_KEY, JSON.stringify(cfg, null, 2), {
      httpMetadata: { contentType: "application/json" },
      onlyIf: existing ? { etagMatches: existing.etag } : { etagDoesNotMatch: "*" },
    });
    if (written !== null) return { ok: true, value };
  }
  return { ok: false, reason: "changed" };
}

/** Drop the KV config snapshot after an admin write. R2 stays authoritative.
 *  The in-isolate memo goes too, or the write would be invisible here for
 *  up to CONFIG_MEMO_TTL_MS despite the explicit invalidation.
 *
 *  The edge copies of the public projection go too: `/v1/config` (and
 *  `/v1/curriculum`, which a config PUT can forward into) are edge-cached
 *  under canonical keys, and without this eviction a toggle the admin just
 *  flipped kept serving its old value until the 60s max-age ran out. The
 *  keys evicted are the bare/default namespace and this request's
 *  cohort/semester namespace; another cohort host's entry is bounded by
 *  that same 60s TTL, as is any colo this isolate is not in — the Cache
 *  API is per-colo, so eviction is best-effort and the TTL is the bound. */
export async function invalidateWorkerConfigCache(env: CacheEnv): Promise<void> {
  clearWorkerConfigMemo();
  const kv = env.CONFIG_CACHE;
  if (kv) {
    try {
      await kv.delete(KV_CONFIG_CACHE_KEY);
    } catch {
      // The 60s TTL bounds any staleness if the delete fails.
    }
  }
  try {
    const keys = ["/v1/config", "/v1/curriculum"].flatMap((path) => [
      canonicalCacheKey(path),
      canonicalCacheKey(path, env.COHORT, env.COHORT_DEFAULT, env.SEMESTER),
    ]);
    await Promise.all(keys.map((key) => caches.default.delete(key).catch(() => {})));
  } catch {
    // No Cache API (tests, non-Worker runtimes): the TTL still bounds it.
  }
}

let flagsMemory: { flags: CacheFlags; at: number } | null = null;
let flagsGeneration = 0;

/** Cache behaviour flags from `worker.cache` in the admin config. Defaults are
 *  all-on so an instance that never configures this section is unchanged.
 *  Concurrent cold reads coalesce: a burst on a fresh isolate pays one R2
 *  read for the flags, not one per request. */
export async function getCacheFlags(env: CacheEnv): Promise<CacheFlags> {
  if (flagsMemory && Date.now() - flagsMemory.at < CONFIG_CACHE_TTL_S * 1000) return flagsMemory.flags;
  const generation = flagsGeneration;
  return coalesce(`cache-flags|g${generation}`, async () => {
    if (flagsMemory && Date.now() - flagsMemory.at < CONFIG_CACHE_TTL_S * 1000) return flagsMemory.flags;
    const cfg = await readWorkerConfigForFlags(env);
    const raw = (cfg?.worker as { cache?: Partial<CacheFlags> } | undefined)?.cache ?? {};
    const flags: CacheFlags = {
      enabled: raw.enabled !== false,
      kvConfig: raw.kvConfig !== false,
      purgeOnPublish: raw.purgeOnPublish !== false,
      realtimePoke: raw.realtimePoke !== false,
    };
    // A reset during the read (config write) must not be overwritten by the
    // pre-write flags with a fresh timestamp.
    if (generation === flagsGeneration) flagsMemory = { flags, at: Date.now() };
    return flags;
  });
}

/** After a config write, recompute flags on the next read. */
export function resetCacheFlags(): void {
  flagsGeneration += 1;
  flagsMemory = null;
  clearWorkerConfigMemo();
}

/** Read the admin config for a normal request, honouring the `kvConfig` flag.
 *  getCacheFlags reads R2 directly, so there is no circular dependency. */
export async function readConfigForRequest<T = Record<string, unknown>>(env: CacheEnv): Promise<T | null> {
  const flags = await getCacheFlags(env);
  return readWorkerConfig<T>(env, { useKv: flags.kvConfig });
}

/** readConfigForRequest keeping missing apart from unreadable (see
 *  WorkerConfigRead) — the plan/billing refresh, which must fail closed
 *  on the second and only the second. */
export async function readConfigForRequestDetailed<T = Record<string, unknown>>(env: CacheEnv): Promise<WorkerConfigRead<T>> {
  const flags = await getCacheFlags(env);
  return readWorkerConfigDetailed<T>(env, { useKv: flags.kvConfig });
}

/** Delete the canonical edge entries a publish must invalidate: the version
 *  stamp and every category manifest. Versioned content/manifest URLs are
 *  immutable (keyed by the new ?v=) and need no eviction; range slices are for
 *  large media that publishing never rewrites. TTL remains the safety net.
 *
 *  Scoped to the publishing cohort: the default cohort's keys are the bare
 *  paths they have always been, a named cohort's are under `/c/<cohort>/`. */
export async function purgePublishedCache(categories: readonly string[], cohort?: string, defaultCohort?: string, semester?: string | null): Promise<void> {
  // The in-isolate R2 JSON memo below holds the same manifests this purge
  // evicts from the edge; dropping it here means the publishing isolate
  // never answers a post-publish read from its pre-publish copy. Other
  // isolates are bounded by the memo TTL, exactly like the per-colo edge
  // entries this purge cannot reach.
  clearR2JsonMemo();
  const paths = ["/v1/content-version", ...categories.map((c) => `/v1/content-manifests/${c}/manifest.json`)];
  await Promise.all(paths.map((p) => caches.default.delete(canonicalCacheKey(p, cohort, defaultCohort, semester)).catch(() => {})));
}

/* ── Memoised R2 JSON documents ──────────────────────────────────────────
 * Some R2 documents are read on paths that cannot use the shared edge
 * cache: a manifest on an instance that sells packs is filtered per
 * reader, so the route bypassed every cache and paid one R2 get + one
 * JSON.parse per student per hub load; the qid index and the manifest
 * behind a typed reference were re-read (sequentially, per category) on
 * every lookup; the edit-event feed re-read a manifest per poll to map
 * pack uids to paths. What those paths may share is the RAW document —
 * never a reader's filtered answer — so the raw text and its parse are
 * memoised per isolate, keyed by cohort/semester scope, and every
 * reader-specific filter still runs per request on top of it.
 *
 * Freshness: the TTL matches the unversioned-manifest edge TTL (30s), a
 * publish clears the memo in the publishing isolate (purgePublishedCache
 * above), and a versioned caller passes its `?v=` as the slot, so a
 * pre-publish copy can never answer a post-publish stamp — the first
 * request carrying the new stamp misses and re-reads R2. A missing
 * object is memoised too (an unconfigured category must not bill an R2
 * read per poll); a FAILED read is not, and stays distinguishable from
 * missing, because "could not read" must never read as "not published".
 * Callers share the parsed object: treat it as read-only. */
export const R2_JSON_MEMO_TTL_MS = 30_000;
/** Documents larger than this are served but never held in isolate memory. */
export const R2_JSON_MEMO_MAX_BYTES = 8 * 1024 * 1024;
/** Whole-memo bounds. The slot is caller-chosen (`?v=`), so entry count
 *  alone did not bound memory: 65 slots of an 8MB manifest is half a
 *  gigabyte of isolate heap, and the old clear-all at 65 entries let a
 *  slot-cycling caller evict every legitimate entry on every pass.
 *  Eviction is now oldest-first under both bounds. */
export const R2_JSON_MEMO_MAX_ENTRIES = 64;
export const R2_JSON_MEMO_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

export type R2JsonRead =
  | { status: "ok"; text: string; parsed: unknown; etag: string | null; memoHit: boolean }
  | { status: "missing"; memoHit: boolean }
  | { status: "error" }
  | { status: "throttled" };

const r2JsonMemo = new Map<string, { read: R2JsonRead; expires: number; bytes: number }>();
let r2JsonMemoBytes = 0;
let r2JsonGeneration = 0;

/** Drop every memoised R2 JSON document (publish, tests). */
export function clearR2JsonMemo(): void {
  r2JsonGeneration += 1;
  r2JsonMemo.clear();
  r2JsonMemoBytes = 0;
}

function memoDrop(key: string): void {
  const entry = r2JsonMemo.get(key);
  if (!entry) return;
  r2JsonMemoBytes -= entry.bytes;
  r2JsonMemo.delete(key);
}

export async function readR2JsonMemo(
  env: CacheEnv,
  key: string,
  opts: { slot?: string; ttlMs?: number; allowMiss?: () => boolean } = {},
): Promise<R2JsonRead> {
  const scope = memoScopeId(env);
  const memoKey = `${scope}|r2json:${key}|${opts.slot ?? ""}`;
  const hit = r2JsonMemo.get(memoKey);
  if (hit && Date.now() < hit.expires) {
    // LRU touch: a hot manifest must not be the eviction victim of a
    // burst of one-off slots.
    r2JsonMemo.delete(memoKey);
    r2JsonMemo.set(memoKey, hit);
    return { ...hit.read, memoHit: true } as R2JsonRead;
  }
  if (hit) memoDrop(memoKey);
  // A memo hit costs no R2 read, so it is not metered — the same rule as
  // an edge hit. Only the caller that would pay for the miss is charged,
  // through allowMiss; a throttled miss reads nothing.
  const generation = r2JsonGeneration;
  const flightKey = `${memoKey}|g${generation}`;
  if (!inFlight.has(flightKey) && opts.allowMiss && !opts.allowMiss()) return { status: "throttled" };
  return coalesce(flightKey, async (): Promise<R2JsonRead> => {
    const filled = r2JsonMemo.get(memoKey);
    if (filled && Date.now() < filled.expires) {
      return { ...filled.read, memoHit: true } as R2JsonRead;
    }
    if (!env.CONTENT) return { status: "error" };
    let read: R2JsonRead;
    try {
      const obj = await env.CONTENT.get(key);
      if (!obj) {
        read = { status: "missing", memoHit: false };
      } else {
        const text = await obj.text();
        let parsed: unknown = null;
        try { parsed = JSON.parse(text); } catch { /* served raw by callers that can */ }
        read = {
          status: "ok",
          text,
          parsed,
          etag: quotedEtag((obj as unknown as { etag?: unknown }).etag),
          memoHit: false,
        };
        if (text.length > R2_JSON_MEMO_MAX_BYTES) return read;
      }
    } catch {
      return { status: "error" };
    }
    // A publish during the read must not let the pre-publish copy land
    // with a fresh TTL (same generation rule as the config memo).
    if (generation === r2JsonGeneration) {
      const bytes = read.status === "ok" ? read.text.length : 0;
      memoDrop(memoKey);
      while (
        r2JsonMemo.size >= R2_JSON_MEMO_MAX_ENTRIES ||
        (r2JsonMemo.size > 0 && r2JsonMemoBytes + bytes > R2_JSON_MEMO_MAX_TOTAL_BYTES)
      ) {
        const oldest = r2JsonMemo.keys().next().value;
        if (oldest === undefined) break;
        memoDrop(oldest);
      }
      r2JsonMemo.set(memoKey, { read, expires: Date.now() + (opts.ttlMs ?? R2_JSON_MEMO_TTL_MS), bytes });
      r2JsonMemoBytes += bytes;
    }
    return read;
  });
}

/* ── Conditional requests ─────────────────────────────────────────────────
 * An edge-cache HIT used to transfer the whole body even when the client
 * sent If-None-Match with the very ETag the cached entry carries: the 304
 * logic only ran on the R2 miss path, so the cheapest answer (no body) was
 * unreachable exactly when the entry was warm. These helpers let every hit
 * path answer 304 from the cached headers alone. */

/** Quote an R2 etag for the wire, or null when R2 exposed none. */
export function quotedEtag(raw: unknown): string | null {
  return typeof raw === "string" && raw ? (raw.startsWith('"') ? raw : `"${raw}"`) : null;
}

/** A weak ETag over a body we generated (admin aggregates, per-reader
 *  announcements), where no R2 etag exists. Two cyrb53 seeds keep accidental
 *  collisions negligible for a cache validator; `salt` scopes the tag to a
 *  reader so two readers never share one. Weak because the same aggregate
 *  may be re-serialised byte-differently across deploys. */
export function weakEtagFor(text: string, salt = ""): string {
  const input = salt ? `${salt}\0${text}` : text;
  const hash = (seed: number): string => {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < input.length; i++) {
      const ch = input.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
  };
  return `W/"${input.length.toString(36)}-${hash(0)}-${hash(0x9e3779b9)}"`;
}

/** If-None-Match evaluation with weak comparison (RFC 9110 §13.1.2): a list
 *  of tags, `W/` prefixes ignored on both sides, `*` matches any current
 *  representation. No ETag on the representation means no match — a 304
 *  against a tag we never issued would tell the client to reuse bytes we
 *  cannot vouch for. */
export function etagMatches(ifNoneMatch: string | null | undefined, etag: string | null | undefined): boolean {
  if (!ifNoneMatch || !etag) return false;
  const bare = (tag: string) => tag.trim().replace(/^W\//, "");
  const current = bare(etag);
  return ifNoneMatch.split(",").some((candidate) => {
    const tag = candidate.trim();
    return tag === "*" || bare(tag) === current;
  });
}

/** The 304 for a cached response whose ETag the client already holds, or
 *  null when the client needs the body. Carries the validators and cache
 *  directives of the stored response (the headers a 304 must repeat) and
 *  no body; the caller re-stamps CORS/Server-Timing for this request. */
export function notModifiedIfMatches(ifNoneMatch: string | null | undefined, cached: Response): Response | null {
  const etag = cached.headers.get("etag");
  if (!etagMatches(ifNoneMatch, etag)) return null;
  const headers = new Headers();
  for (const name of ["etag", "cache-control", "vary", "cross-origin-resource-policy", "content-security-policy", "x-content-type-options"]) {
    const value = cached.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(null, { status: 304, headers });
}

/** Cache only the final, public representation. The caller builds the key
 * from a fixed route and cohort, and stamps CORS for each client on return. */
export async function servePublicMetadata(input: {
  key: Request;
  cache?: Pick<Cache, "match" | "put">;
  allowMiss: () => boolean;
  load: () => Promise<Response>;
  waitUntil: (promise: Promise<unknown>) => void;
  /** The caller's validator, when it sent one. /v1/config is ~277 KB on a
   *  real instance and every boot revalidates it after max-age; without a
   *  304 path that revalidation re-downloads the whole document. */
  ifNoneMatch?: string | null;
}): Promise<{ response: Response; hit: boolean } | null> {
  const { key, cache, allowMiss, load, waitUntil, ifNoneMatch } = input;
  try {
    const cached = await cache?.match(key);
    if (cached) return { response: notModifiedIfMatches(ifNoneMatch, cached) ?? cached, hit: true };
  } catch { /* edge cache is optional */ }
  if (!allowMiss()) return null;
  // Coalesce the miss: a cold PoP answering a boot herd used to run the
  // load (config read + curriculum merge, the cohorts registry queries)
  // once per concurrent request, because the edge entry only exists
  // after the first load lands. Waiters share that one load and each
  // clones its response; the shared original is never consumed. A
  // rejection is shared by the burst and never cached (see coalesce).
  const loaded = await coalesce(`public-meta|${key.url}`, load);
  const response = loaded.clone();
  if (cache && response.ok) {
    waitUntil(cache.put(key, response.clone()).catch(() => {}));
  }
  // Cache the full body above even when this caller only needs the 304:
  // the next reader may hold no validator at all.
  return { response: (response.ok && notModifiedIfMatches(ifNoneMatch, response)) || response, hit: false };
}

/* ── Range slices in the Cache API ───────────────────────────────────────
 * The Cache API refuses a 206 response outright ("Cannot cache response
 * to a range request"), so a slice stored as the 206 it was served as
 * silently never lands — the content route's slice cache was exactly
 * that shape, and every repeat seek paid the ranged R2 get it existed
 * to avoid. A slice is therefore stored as a 200 carrying the same
 * headers (Content-Range included) under its range key, and a hit is
 * re-stated as the 206 the player asked for. The key names the exact
 * range, so the stored 200 can only ever answer that range. */
export function storableRangeSlice(response: Response): Response {
  return new Response(response.body, { status: 200, headers: response.headers });
}

export function rangeSliceHit(cached: Response): Response {
  return new Response(cached.body, { status: 206, headers: cached.headers });
}
