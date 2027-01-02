/**
 * The edge cache for admin aggregate JSON.
 *
 * Moved out of `index.ts` so the Cloudflare usage panel can serve its own
 * aggregate through the same L2 cache without reaching back into the handler.
 * The safety note in the block below is the load-bearing part: every caller
 * runs behind the admin gate *before* a cache match, and the key is the full
 * request URL.
 */
import type { Logger } from "../env";
import { json, recastCacheScope, stampServerTiming } from "../http";
import { etagMatches, notModifiedIfMatches, weakEtagFor } from "../caching";

/* ── Shared edge cache for admin aggregate JSON ─────────────────────────
 * The admin analytics endpoints (content snapshot, quota panel, vitals,
 * api-performance) all return INSTANCE aggregates — identical for every
 * admin — but several of them scan whole tables to compute the answer
 * (contentAnalytics gunzips every user's progress docs; the quota panel
 * runs 15 parallel COUNTs plus an R2 bucket walk). The in-isolate Maps only
 * deduplicate within one isolate, so every isolate still pays full price on
 * each dashboard poll. This L2 shares one computed response per POP across
 * isolates for a short TTL.
 *
 * Safety: every caller runs behind the `isAdmin` gate in handleAdmin, which
 * executes BEFORE any cache match below — an unauthenticated request can
 * never be served a cached aggregate, and the key is the full request URL
 * (range/limit params included) so different panels never collide. TTLs stay
 * short because "today" counters and error lists move: 300s for the all-time
 * content snapshot (the dashboard polls it every 60s, so one compute serves
 * five polls per POP), 60s for everything range-bound — except the three
 * range-bound series panels (timeseries, top-pages, web-vitals), whose
 * bucketed aggregates barely move inside five minutes and whose raw scans
 * are the expensive ones; they share the 300s tier. The timeseries
 * visitorsNow rides that TTL too (the ?live=1 ticker stays uncached).
 */
export const CONTENT_ANALYTICS_EDGE_TTL_S = 300;
export const ADMIN_ANALYTICS_EDGE_TTL_S = 60;
export const ANALYTICS_SERIES_EDGE_TTL_S = 300;

export async function matchCachedAdminJson(request: Request, origin: string, log: Logger): Promise<Response | null> {
  try {
    const hit = await caches.default.match(new Request(request.url, { method: "GET" }));
    if (hit) {
      // A dashboard poll that already holds this aggregate revalidates with
      // If-None-Match: answer 304 from the cached headers instead of
      // transferring the whole body again on every poll. The stored copy
      // says public so the edge may keep it; the copy handed to the admin
      // says private, because an aggregate behind the admin gate must not
      // be kept by any shared cache between the edge and the tab.
      const notModified = notModifiedIfMatches(request.headers.get("if-none-match"), hit);
      return stampServerTiming(recastCacheScope(notModified ?? hit, "private"), log.startedAt, "HIT", origin);
    }
  } catch {}
  return null;
}

/** Store an aggregate payload in the edge cache and return it MISS-stamped. */
export function putCachedAdminJson(
  request: Request,
  ctx: ExecutionContext,
  origin: string,
  log: Logger,
  ttlSeconds: number,
  data: unknown,
): Response {
  const fresh = json(data, 200, origin, log);
  try {
    // The validator the next poll revalidates against. Hashed from the
    // payload, so an unchanged aggregate keeps its tag across edge entries
    // and isolates, and a changed one never matches a stale tag.
    const etag = weakEtagFor(JSON.stringify(data) ?? "null");
    const storable = new Response(fresh.body, {
      status: 200,
      headers: { ...Object.fromEntries(fresh.headers.entries()), "cache-control": `public, max-age=${ttlSeconds}`, etag } as any,
    });
    // Clone synchronously: the cached entry must never carry this request's
    // Server-Timing duration (same discipline as the content path). Only
    // the stored copy is public; the admin's copy is recast private for
    // the same reason as on a hit.
    ctx.waitUntil(caches.default.put(new Request(request.url, { method: "GET" }), storable.clone()).catch(() => {}));
    // The edge entry had expired but the aggregate did not change: the
    // client's tag still matches, so this MISS also answers 304.
    if (etagMatches(request.headers.get("if-none-match"), etag)) {
      const notModified = notModifiedIfMatches(request.headers.get("if-none-match"), storable);
      if (notModified) return stampServerTiming(recastCacheScope(notModified, "private"), log.startedAt, "MISS", origin);
    }
    return stampServerTiming(recastCacheScope(storable, "private"), log.startedAt, "MISS", origin);
  } catch {
    return fresh;
  }
}

export async function serveCachedAdminJson(
  request: Request,
  ctx: ExecutionContext,
  origin: string,
  log: Logger,
  ttlSeconds: number,
  producer: () => Promise<unknown>,
): Promise<Response> {
  return (await matchCachedAdminJson(request, origin, log))
    ?? putCachedAdminJson(request, ctx, origin, log, ttlSeconds, await producer());
}
