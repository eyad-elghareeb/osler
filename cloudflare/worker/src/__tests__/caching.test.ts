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
  readWorkerConfig,
  resetCacheFlags,
} from "../caching";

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
