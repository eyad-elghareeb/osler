/**
 * Caching contract: canonical keys, config read-through and flags.
 *
 * The Cache API keys on the full request URL. Before canonical keys a publish
 * could not evict anything (the origin it was invoked on differed from the
 * students'), so freshness was TTL-only. These tests pin the stable key origin
 * and the flag defaults so an instance without the new config section keeps
 * exactly the old behaviour.
 */

import { describe, it, expect, vi } from "vitest";
import {
  CACHE_KEY_ORIGIN,
  CONFIG_CACHE_TTL_S,
  KV_CONFIG_CACHE_KEY,
  WORKER_CONFIG_KEY,
  canonicalCacheKey,
  coalesce,
  etagMatches,
  getCacheFlags,
  notModifiedIfMatches,
  weakEtagFor,
  purgePublishedCache,
  readConfigForRequest,
  readWorkerConfig,
  resetCacheFlags,
} from "../caching";
import { cohortCacheKeyPath } from "../tenant";

function r2Env(text: string | null): any {
  return {
    CONTENT: {
      get: vi.fn(async () => (text === null ? null : { text: async () => text })),
    },
  };
}

describe("canonicalCacheKey", () => {
  it("uses one fixed origin regardless of the request host", () => {
    expect(canonicalCacheKey("/v1/content-version").url).toBe(`${CACHE_KEY_ORIGIN}/v1/content-version`);
    expect(canonicalCacheKey("/v1/content/qbank/a.json?v=42").url).toBe(`${CACHE_KEY_ORIGIN}/v1/content/qbank/a.json?v=42`);
  });

  it("is a GET request so cache match/put agree", () => {
    expect(canonicalCacheKey("/v1/config").method).toBe("GET");
  });
});

describe("readWorkerConfig", () => {
  it("reads R2 when there is no KV binding", async () => {
    const env = r2Env(JSON.stringify({ email: { enabled: false } }));
    expect(await readWorkerConfig<any>(env)).toEqual({ email: { enabled: false } });
    expect(env.CONTENT.get).toHaveBeenCalledWith(WORKER_CONFIG_KEY);
  });

  it("serves the KV snapshot without touching R2, when bound", async () => {
    const cfg = { worker: { cache: { enabled: false } } };
    const env = r2Env(null);
    env.CONFIG_CACHE = {
      get: vi.fn(async () => cfg),
      put: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
    };
    expect(await readWorkerConfig<any>(env)).toEqual(cfg);
    expect(env.CONTENT.get).not.toHaveBeenCalled();
    expect(env.CONFIG_CACHE.get).toHaveBeenCalledWith(KV_CONFIG_CACHE_KEY, "json");
  });

  it("populates KV after an R2 read with the documented TTL", async () => {
    const cfg = { site: { name: "Osler" } };
    const env = r2Env(JSON.stringify(cfg));
    env.CONFIG_CACHE = {
      get: vi.fn(async () => null),
      put: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
    };
    expect(await readWorkerConfig<any>(env)).toEqual(cfg);
    expect(env.CONFIG_CACHE.put).toHaveBeenCalledWith(KV_CONFIG_CACHE_KEY, JSON.stringify(cfg), { expirationTtl: CONFIG_CACHE_TTL_S });
  });

  it("returns null (not a throw) for a corrupt or missing document", async () => {
    expect(await readWorkerConfig(r2Env(null))).toBeNull();
    expect(await readWorkerConfig(r2Env("{not json"))).toBeNull();
  });
});

describe("readConfigForRequest", () => {
  it("honours kvConfig:false by reading R2 even when KV is bound", async () => {
    const env = r2Env(JSON.stringify({ worker: { cache: { kvConfig: false } }, site: { name: "Osler" } }));
    env.CONFIG_CACHE = {
      get: vi.fn(async () => ({ stale: true })),
      put: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
    };
    resetCacheFlags();
    const cfg = await readConfigForRequest<any>(env);
    expect(cfg.site.name).toBe("Osler");
    expect(env.CONTENT.get).toHaveBeenCalled();
    expect(env.CONFIG_CACHE.get).not.toHaveBeenCalled();
  });

  it("uses the KV snapshot when the flag is left at its default", async () => {
    const env = r2Env(null);
    env.CONFIG_CACHE = {
      get: vi.fn(async () => ({ worker: { cache: { kvConfig: true } }, site: { name: "KV" } })),
      put: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
    };
    resetCacheFlags();
    expect((await readConfigForRequest<any>(env)).site.name).toBe("KV");
    expect(env.CONFIG_CACHE.get).toHaveBeenCalled();
    // The one R2 read is the flag lookup itself (getCacheFlags bypasses KV);
    // the config document came from the KV snapshot.
    expect(env.CONTENT.get).toHaveBeenCalledTimes(1);
  });
});

describe("getCacheFlags", () => {
  it("defaults every flag on so unconfigured instances are unchanged", async () => {
    resetCacheFlags();
    expect(await getCacheFlags(r2Env(null))).toEqual({
      enabled: true,
      kvConfig: true,
      purgeOnPublish: true,
      realtimePoke: true,
    });
  });

  it("honours explicit false values from the admin config", async () => {
    resetCacheFlags();
    const env = r2Env(JSON.stringify({ worker: { cache: { enabled: false, realtimePoke: false } } }));
    expect(await getCacheFlags(env)).toEqual({
      enabled: false,
      kvConfig: true,
      purgeOnPublish: true,
      realtimePoke: false,
    });
  });
});

/**
 * The semester half of the cache key, and the purge that depends on it.
 *
 * This is the failure that leaves no trace: two semesters of one batch share an
 * edge entry, one of them is served the other's bytes with a 200, and nothing
 * logs it. The client puts the scope in the URL, but the key is built here from
 * the resolved scope, so a client that forgot the prefix cannot cause it either.
 */
describe("the semester in the cache key", () => {
  it("keys two semesters of one batch to different entries", () => {
    const sem7 = canonicalCacheKey("/v1/content/qbank/a.json", "b1", "", "sem-7");
    const sem8 = canonicalCacheKey("/v1/content/qbank/a.json", "b1", "", "sem-8");
    expect(sem7.url).not.toBe(sem8.url);
    expect(sem7.url).toBe(`${CACHE_KEY_ORIGIN}/c/b1/s/sem-7/v1/content/qbank/a.json`);
    expect(sem8.url).toBe(`${CACHE_KEY_ORIGIN}/c/b1/s/sem-8/v1/content/qbank/a.json`);
  });

  it("keys a batch-wide entry apart from every semester's", () => {
    const batchWide = canonicalCacheKey("/v1/content/qbank/a.json", "b1", "", null);
    expect(batchWide.url).toBe(`${CACHE_KEY_ORIGIN}/c/b1/v1/content/qbank/a.json`);
    expect(batchWide.url).not.toBe(canonicalCacheKey("/v1/content/qbank/a.json", "b1", "", "sem-7").url);
  });

  it("keys two batches apart, with and without a semester", () => {
    expect(canonicalCacheKey("/x", "b1", "", "sem-7").url).not.toBe(canonicalCacheKey("/x", "b2", "", "sem-7").url);
    expect(canonicalCacheKey("/x", "b1", "", "sem-7").url).not.toBe(canonicalCacheKey("/x", "b1", "", "sem-8").url);
  });

  it("keeps the legacy bare path when there is no cohort and no semester", () => {
    // The default-cohort namespace is what every existing cached entry is keyed
    // under, and a semester never exists in that world, so the shape stays.
    expect(cohortCacheKeyPath("/v1/content/qbank/a.json", "default", "default")).toBe("/v1/content/qbank/a.json");
    expect(cohortCacheKeyPath("/v1/content/qbank/a.json", "default", "default", "sem-7")).toBe("/c/default/s/sem-7/v1/content/qbank/a.json");
  });
});

/**
 * The purge, by the keys it deletes rather than by cache contents, so the test
 * does not depend on the Cache API being enabled in the test runtime. A shared
 * key would show up here as one deletion covering both semesters.
 */
describe("purgePublishedCache", () => {
  async function keysDeleted(run: () => Promise<void>): Promise<string[]> {
    const deleted: string[] = [];
    const spy = vi.spyOn(caches.default, "delete").mockImplementation(async (key: RequestInfo | URL) => {
      deleted.push(typeof key === "string" ? key : key instanceof Request ? key.url : String(key));
      return true;
    });
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
    return deleted;
  }

  it("evicts the publishing semester and leaves the others alone", async () => {
    const deleted = await keysDeleted(() => purgePublishedCache(["qbank"], "b1", "", "sem-7"));
    expect(deleted).toContain(canonicalCacheKey("/v1/content-manifests/qbank/manifest.json", "b1", "", "sem-7").url);
    expect(deleted).toContain(canonicalCacheKey("/v1/content-version", "b1", "", "sem-7").url);
    expect(deleted).not.toContain(canonicalCacheKey("/v1/content-manifests/qbank/manifest.json", "b1", "", "sem-8").url);
    expect(deleted).not.toContain(canonicalCacheKey("/v1/content-manifests/qbank/manifest.json", "b1", "", null).url);
  });

  it("with no semester, evicts the batch-wide entries", async () => {
    const deleted = await keysDeleted(() => purgePublishedCache(["qbank"], "b1", "", null));
    expect(deleted).toContain(canonicalCacheKey("/v1/content-manifests/qbank/manifest.json", "b1", "", null).url);
    expect(deleted).not.toContain(canonicalCacheKey("/v1/content-manifests/qbank/manifest.json", "b1", "", "sem-7").url);
  });
});

/**
 * Coalescing + the parsed-config memo: a cold isolate answering a burst used
 * to run the same config/flags read once per concurrent request, and every
 * route re-read the document the flags lookup had just parsed.
 */
describe("coalesce", () => {
  it("runs one compute for concurrent callers and shares the result", async () => {
    let computes = 0;
    const compute = async () => {
      computes += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { n: computes };
    };
    const results = await Promise.all([
      coalesce("test:single", compute),
      coalesce("test:single", compute),
      coalesce("test:single", compute),
    ]);
    expect(computes).toBe(1);
    expect(results).toEqual([{ n: 1 }, { n: 1 }, { n: 1 }]);
    // Settled entries are dropped: the next caller computes again.
    expect(await coalesce("test:single", compute)).toEqual({ n: 2 });
  });

  it("never caches a rejection: waiters share it, the next caller retries", async () => {
    let computes = 0;
    const flaky = async () => {
      computes += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (computes === 1) throw new Error("R2 down");
      return "ok";
    };
    const settled = await Promise.allSettled([coalesce("test:flaky", flaky), coalesce("test:flaky", flaky)]);
    expect(computes).toBe(1);
    expect(settled.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(await coalesce("test:flaky", flaky)).toBe("ok");
    expect(computes).toBe(2);
  });
});

describe("parsed-config memo", () => {
  it("coalesces concurrent config reads into one R2 read, then memoises", async () => {
    const env = r2Env(JSON.stringify({ site: { name: "Osler" } }));
    const slow = env.CONTENT.get;
    env.CONTENT.get = vi.fn(async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return slow(...args);
    });
    const results = await Promise.all(Array.from({ length: 5 }, () => readWorkerConfig<any>(env)));
    expect(results.every((cfg) => cfg.site.name === "Osler")).toBe(true);
    expect(env.CONTENT.get).toHaveBeenCalledTimes(1);
    // Within the memo TTL a later read costs no R2 read at all.
    expect((await readWorkerConfig<any>(env)).site.name).toBe("Osler");
    expect(env.CONTENT.get).toHaveBeenCalledTimes(1);
    // Invalidation (the config-write path) drops the memo.
    resetCacheFlags();
    await readWorkerConfig<any>(env);
    expect(env.CONTENT.get).toHaveBeenCalledTimes(2);
  });

  it("a fresh read bypasses the memo and refreshes it", async () => {
    // The manifest writers persist what they read, and a config write only
    // invalidates the isolate that served it: a rebuild elsewhere must see
    // the cleared icon, not this isolate's memoised document.
    let text = JSON.stringify({ folderIcons: { "library/notes": "notebook" } });
    const env = { CONTENT: { get: vi.fn(async () => ({ text: async () => text })) } };
    expect((await readWorkerConfig<any>(env)).folderIcons["library/notes"]).toBe("notebook");
    text = JSON.stringify({ folderIcons: {} });
    // A normal reader still gets the memo within its TTL…
    expect((await readWorkerConfig<any>(env)).folderIcons["library/notes"]).toBe("notebook");
    // …a fresh reader re-reads R2, and the memo now holds the new document.
    expect((await readWorkerConfig<any>(env, { useKv: false, fresh: true })).folderIcons).toEqual({});
    expect((await readWorkerConfig<any>(env)).folderIcons).toEqual({});
    expect(env.CONTENT.get).toHaveBeenCalledTimes(2);
  });

  it("does not memoise a missing/unreadable config", async () => {
    const env = r2Env(null);
    expect(await readWorkerConfig(env)).toBeNull();
    expect(await readWorkerConfig(env)).toBeNull();
    expect(env.CONTENT.get).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent flag lookups into one R2 read", async () => {
    resetCacheFlags();
    const env = r2Env(JSON.stringify({ worker: { cache: { enabled: false } } }));
    const slow = env.CONTENT.get;
    env.CONTENT.get = vi.fn(async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return slow(...args);
    });
    const results = await Promise.all(Array.from({ length: 5 }, () => getCacheFlags(env)));
    expect(results.every((flags) => flags.enabled === false)).toBe(true);
    expect(env.CONTENT.get).toHaveBeenCalledTimes(1);
  });
});

/**
 * Conditional requests on a warm entry: the 304 logic used to run only on
 * the R2 miss path, so an edge HIT always transferred the body.
 */
describe("etagMatches / notModifiedIfMatches", () => {
  it("matches weak tags, lists and *; never matches without a tag", () => {
    expect(etagMatches('"abc"', '"abc"')).toBe(true);
    expect(etagMatches('W/"abc"', '"abc"')).toBe(true);
    expect(etagMatches('"abc"', 'W/"abc"')).toBe(true);
    expect(etagMatches('"x", "abc"', '"abc"')).toBe(true);
    expect(etagMatches("*", '"abc"')).toBe(true);
    expect(etagMatches('"other"', '"abc"')).toBe(false);
    expect(etagMatches("*", null)).toBe(false);
    expect(etagMatches(null, '"abc"')).toBe(false);
  });

  it("answers a bodyless 304 carrying the cached validators on a hit", async () => {
    const cached = new Response("PNG-BYTES", {
      headers: { etag: '"e-9"', "cache-control": "private, max-age=86400, immutable" },
    });
    const notModified = notModifiedIfMatches('"e-9"', cached);
    expect(notModified?.status).toBe(304);
    expect(await notModified!.text()).toBe("");
    expect(notModified!.headers.get("etag")).toBe('"e-9"');
    expect(notModified!.headers.get("cache-control")).toBe("private, max-age=86400, immutable");
    expect(notModifiedIfMatches('"stale"', cached)).toBeNull();
    expect(notModifiedIfMatches(null, cached)).toBeNull();
  });

  it("weakEtagFor is stable per body and scoped by salt", () => {
    expect(weakEtagFor("body")).toBe(weakEtagFor("body"));
    expect(weakEtagFor("body")).not.toBe(weakEtagFor("body!"));
    expect(weakEtagFor("body", "reader:sara")).not.toBe(weakEtagFor("body", "reader:omar"));
  });
});
