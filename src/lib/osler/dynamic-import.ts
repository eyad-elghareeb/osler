"use client";

/**
 * Resilient dynamic imports for every code-split surface (settings panes,
 * lazy overlays, structured editors, article views, sync modal) and heavy
 * vendor chunks (mermaid, plyr).
 *
 * Chunk loads fail transiently on stale-deploy races (old shell referencing
 * pruned chunks) and first-visit offline gaps. A single retry — after nudging
 * the service worker to update so the second attempt resolves against fresh
 * chunks — converts most full-page errors into a slightly slower open.
 * Re-throws the first error when the retry also fails so callers keep their
 * real error states.
 */
export async function resilientImport<T>(loader: () => Promise<T>): Promise<T> {
  try {
    return await loader();
  } catch (firstError) {
    // navigator.onLine lies on iPadOS after sleep/network switches — never
    // trust it to skip the retry. When it reports offline the retry wait
    // shortens (the SW update round trip can't succeed), but the chunk is
    // still re-requested once against the now-warm worker cache.
    const reportedOffline =
      typeof navigator !== "undefined" && navigator.onLine === false;
    try {
      if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        await reg?.update().catch(() => undefined);
        await new Promise((r) => setTimeout(r, reportedOffline ? 300 : 1500));
      } else if (!reportedOffline) {
        await new Promise((r) => setTimeout(r, 300));
      }
    } catch {
      // fall through to the retry below
    }
    try {
      return await loader();
    } catch {
      throw firstError;
    }
  }
}
