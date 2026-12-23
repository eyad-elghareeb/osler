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
  getCacheFlags,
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
