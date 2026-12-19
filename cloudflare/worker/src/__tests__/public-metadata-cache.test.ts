import { describe, expect, it } from "vitest";
import { canonicalCacheKey, servePublicMetadata } from "../caching";

describe("public metadata cache admission", () => {
  it("uses cached JSON without spending the budget and keeps cohorts distinct", async () => {
    const entries = new Map<string, Response>();
    const jobs: Promise<unknown>[] = [];
    let reads = 0, admissions = 0;
    const defaults = {
      cache: {
        match: async (key: Request) => entries.get(key.url)?.clone(),
        put: async (key: Request, res: Response) => { entries.set(key.url, res); },
      } as Pick<Cache, "match" | "put">,
      load: async () => Response.json({ reads: ++reads }),
      allowMiss: () => ++admissions === 1,
      waitUntil: (p: Promise<unknown>) => { jobs.push(p); },
    };
    const key = canonicalCacheKey("/v1/config", "first", "default");
    expect((await servePublicMetadata({ ...defaults, key }))?.hit).toBe(false);
    await Promise.all(jobs);
    const repeat = await servePublicMetadata({ ...defaults, key });
    expect(repeat?.hit).toBe(true);
    expect(await repeat?.response.json()).toEqual({ reads: 1 });
    expect(admissions).toBe(1);
    expect(await servePublicMetadata({ ...defaults, key: canonicalCacheKey("/v1/config", "second", "default") })).toBeNull();
    expect([reads, admissions]).toEqual([1, 2]);
  });

  it("still limits origin reads without an edge cache and never caches errors", async () => {
    const key = canonicalCacheKey("/v1/curriculum");
    const load = async () => new Response(null, { status: 503 });
    const waitUntil = () => { throw new Error("error response must not be cached"); };
    const result = await servePublicMetadata({ key, load, waitUntil, allowMiss: () => true });
    expect(result?.response.status).toBe(503);
    expect(await servePublicMetadata({ key, load, waitUntil, allowMiss: () => false })).toBeNull();
  });
});
