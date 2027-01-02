import { describe, expect, it } from "vitest";
import { matchCachedAdminJson, putCachedAdminJson, serveCachedAdminJson } from "../shared/edge-json";

/**
 * Admin aggregate JSON at the edge: the dashboard polls these panels, and a
 * hit used to transfer the whole aggregate even when the client already
 * held it. The stored entry now carries a payload ETag and a revalidating
 * poll answers 304.
 */

const log = { startedAt: Date.now(), requestId: "test" } as any;
let counter = 0;
const freshUrl = () => `https://worker.example/v1/admin/analytics/panel-${++counter}?range=7d`;

function makeCtx() {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as any,
    settle: async () => void (await Promise.all(pending)),
  };
}

describe("admin JSON edge cache conditional requests", () => {
  it("stamps an ETag on the miss and answers 304 on a revalidating hit", async () => {
    const url = freshUrl();
    const { ctx, settle } = makeCtx();
    let computes = 0;
    const producer = async () => {
      computes += 1;
      return { total: 42, rows: [1, 2, 3] };
    };

    const first = await serveCachedAdminJson(new Request(url), ctx, "https://app.example", log, 60, producer);
    await settle();
    expect(first.status).toBe(200);
    // The edge copy may be public; the admin's copy must not invite a
    // shared cache to keep an aggregate from behind the admin gate.
    expect(first.headers.get("cache-control")).toBe("private, max-age=60");
    // Only the admin's copy is recast: the stored edge entry itself stays
    // public, or cache.put would refuse it and no hit would ever land.
    const stored = await caches.default.match(new Request(url));
    expect(stored?.headers.get("cache-control")).toBe("public, max-age=60");
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(await first.json()).toEqual({ total: 42, rows: [1, 2, 3] });
    expect(computes).toBe(1);

    // Same poll, holding the tag: 304 from the edge entry, no recompute,
    // no body.
    const revalidated = await serveCachedAdminJson(
      new Request(url, { headers: { "if-none-match": etag! } }),
      ctx,
      "https://app.example",
      log,
      60,
      producer,
    );
    expect(revalidated.status).toBe(304);
    expect(await revalidated.text()).toBe("");
    expect(revalidated.headers.get("etag")).toBe(etag);
    expect(revalidated.headers.get("cache-control")).toBe("private, max-age=60");
    expect(revalidated.headers.get("x-osler-cache")).toBe("HIT");
    expect(computes).toBe(1);

    // Without the tag the hit still serves the body.
    const plain = await matchCachedAdminJson(new Request(url), "https://app.example", log);
    expect(plain?.status).toBe(200);
    expect(plain?.headers.get("cache-control")).toBe("private, max-age=60");
    expect(await plain!.json()).toEqual({ total: 42, rows: [1, 2, 3] });
    // Recasting the hit must not mutate the stored entry either.
    const storedAfterHit = await caches.default.match(new Request(url));
    expect(storedAfterHit?.headers.get("cache-control")).toBe("public, max-age=60");
  });

  it("a changed aggregate gets a new tag and never 304s against the old one", async () => {
    const url = freshUrl();
    const { ctx, settle } = makeCtx();
    const first = putCachedAdminJson(new Request(url), ctx, "https://app.example", log, 60, { total: 1 });
    await settle();
    const oldEtag = first.headers.get("etag");
    expect(oldEtag).toBeTruthy();
    await first.text();

    const second = putCachedAdminJson(
      new Request(url, { headers: { "if-none-match": oldEtag! } }),
      ctx,
      "https://app.example",
      log,
      60,
      { total: 2 },
    );
    await settle();
    expect(second.status).toBe(200);
    expect(second.headers.get("etag")).not.toBe(oldEtag);
    expect(await second.json()).toEqual({ total: 2 });

    // The unchanged-aggregate case on a miss (entry expired, payload same)
    // still answers 304.
    const third = putCachedAdminJson(
      new Request(url, { headers: { "if-none-match": second.headers.get("etag")! } }),
      ctx,
      "https://app.example",
      log,
      60,
      { total: 2 },
    );
    await settle();
    expect(third.status).toBe(304);
    expect(await third.text()).toBe("");
    // The miss-304 is recast private too, like the hit-304.
    expect(third.headers.get("cache-control")).toBe("private, max-age=60");
    expect(third.headers.get("x-osler-cache")).toBe("MISS");
  });
});
