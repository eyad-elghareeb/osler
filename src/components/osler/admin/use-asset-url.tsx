"use client";

import * as React from "react";
import { readCloudSession } from "@/lib/osler/cloud";

/**
 * The admin API authenticates with a Bearer TOKEN, never a cookie — the worker
 * reads the `authorization` header and nothing else (`requireUser`).
 *
 * That makes every admin image preview a trap: `resolveImageForPreview` returns
 * a bare URL for an `<img src>`, and an `<img src>` cannot carry an Authorization
 * header. So `GET /v1/admin/content/:id/asset` came back 401/403 for every
 * author, and the fix belongs here rather than in the resolver — no amount of
 * correcting the URL or the R2 fallback chain could ever have made an
 * unauthenticated image load succeed.
 *
 * So: fetch the bytes with the token, hand the element an object URL. Public
 * URLs (the `/v1/content/` tree a student reads from, a `data:` URI, an absolute
 * CDN URL) are passed straight through and cost nothing.
 */

/** Does this URL point at a route that needs a bearer token?
 *
 *  `/v1/content/` and `/v1/content-manifests/` joined the list when course
 *  content became students-only: an `<img src>` cannot send a header, and an
 *  admin preview must not depend on a guest credential having been minted in
 *  this tab. Fetching the bytes with the session and handing the element an
 *  object URL works for both. */
function needsAdminAuth(url: string): boolean {
  return url.includes("/v1/admin/") || url.includes("/v1/content/") || url.includes("/v1/content-manifests/");
}

/**
 * Object URLs are cached per URL so a card list that re-renders — or two
 * surfaces showing the same image — fetches once. The cap bounds the leak:
 * object URLs pin their blob in memory until revoked, so an author paging
 * through packs would otherwise grow this without limit.
 */
const MAX_CACHED_ASSETS = 300;
const cache = new Map<string, string>();
const inflight = new Map<string, Promise<string>>();

/** Revoke the oldest cached blob to stay inside the cap. */
function evictIfNeeded(): void {
  while (cache.size > MAX_CACHED_ASSETS) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) return;
    URL.revokeObjectURL(cache.get(oldest)!);
    cache.delete(oldest);
  }
}

/** Fetch an authenticated admin asset and return a cached object URL for it. */
async function assetObjectUrl(url: string): Promise<string> {
  const cached = cache.get(url);
  if (cached) return cached;

  const pending = inflight.get(url);
  if (pending) return pending;

  const run = (async () => {
    const session = readCloudSession();
    const res = await fetch(url, {
      headers: session?.token ? { authorization: `Bearer ${session.token}` } : {},
    });
    if (!res.ok) throw new Error(`Asset request failed (${res.status})`);
    const objectUrl = URL.createObjectURL(await res.blob());
    cache.set(url, objectUrl);
    evictIfNeeded();
    return objectUrl;
  })();

  inflight.set(url, run);
  try {
    return await run;
  } finally {
    inflight.delete(url);
  }
}

/**
 * An `<img src>` that can actually load. Public URLs come back synchronously;
 * an admin URL resolves a tick later to a blob URL, and to "" if it fails, so
 * the consumer's own error handling still runs.
 */
export function useAssetUrl(url: string): string {
  const immediate = url && !needsAdminAuth(url) ? url : "";
  const [resolved, setResolved] = React.useState(immediate);

  React.useEffect(() => {
    if (immediate) {
      setResolved(immediate);
      return;
    }
    if (!url) {
      setResolved("");
      return;
    }
    let live = true;
    assetObjectUrl(url)
      .then((objectUrl) => { if (live) setResolved(objectUrl); })
      .catch(() => { if (live) setResolved(""); });
    // A revoked blob URL would break a still-mounted <img>, so nothing is
    // revoked here — eviction only happens as new assets are fetched.
    return () => { live = false; };
  }, [url, immediate]);

  return resolved;
}

/** For callers outside React (e.g. building an href): resolves or "". */
export { assetObjectUrl as resolveAssetObjectUrl, needsAdminAuth };

type ImgProps = Omit<React.ImgHTMLAttributes<HTMLImageElement>, "src" | "alt"> & { alt: string };

/**
 * `<img>` for a resolved preview URL, loading it when it needs the admin token.
 *
 * This exists as a component rather than a hook so it can be dropped INSIDE a
 * `.map()` — `useAssetUrl` called in a list callback would break the rules of
 * hooks and every image after the first would render the wrong one's URL.
 */
export function AdminAssetImage({ url, alt, ...rest }: { url: string } & ImgProps) {
  const resolved = useAssetUrl(url);
  // `src=""` would re-request the page itself, so render nothing until an
  // authenticated asset has actually arrived.
  if (!resolved) return null;
  return <img src={resolved} alt={alt} decoding="async" loading="lazy" {...rest} />;
}
