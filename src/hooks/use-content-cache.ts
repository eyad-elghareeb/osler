"use client";

import * as React from "react";
import {
  EMPTY_CONTENT_CACHE_STATE,
  createPrecacheWatchdog,
  markPrecacheFailed,
  reduceContentCacheMessage,
  type ContentCacheState,
  type DownloadState,
  type PrecacheProgress,
} from "@/lib/osler/content-cache-state";

export type { DownloadState, PrecacheProgress };

/**
 * useContentCache — React hook for the per-pack content cache.
 *
 * Talks to the service worker (sw.js) via `postMessage` to:
 *   • check whether a pack is already cached
 *   • precache (download) a pack's content URLs
 *   • remove a pack from the cache
 *
 * Cache semantics:
 *   - Content is NEVER auto-cached on fetch. The SW serves from network
 *     first and only falls back to the cache when offline.
 *   - The cache is populated exclusively by user action via this hook.
 *   - Precaching re-fetches even if already cached (cache-bust).
 *
 * Each pack is identified by a stable `packId` (usually the node.uid) and
 * a list of URLs to cache (the manifest + data files for that pack).
 */

function swAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    !!navigator.serviceWorker.controller
  );
}

export function useContentCache() {
  const [cacheState, setCacheState] = React.useState<ContentCacheState>(EMPTY_CONTENT_CACHE_STATE);
  const { states, progress } = cacheState;
  // A worker killed mid-pack never answers. Silence marks the attempt failed
  // and re-enables the button; it never marks anything downloaded, and a late
  // result from the worker still wins.
  const watchdogRef = React.useRef<ReturnType<typeof createPrecacheWatchdog> | null>(null);
  if (watchdogRef.current === null) {
    watchdogRef.current = createPrecacheWatchdog({
      onSilent: (packId) => setCacheState((prev) => markPrecacheFailed(prev, packId)),
    });
  }
  React.useEffect(() => () => watchdogRef.current?.dispose(), []);
  // Reactive SW readiness: `navigator.serviceWorker.controller` is null until
  // the worker activates and claims this client (cold PWA starts, post-deploy
  // updates), and a render-time snapshot would stick on "unavailable" forever.
  const [swReady, setSwReady] = React.useState(() => swAvailable());

  // Listen for SW → page messages
  React.useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;

    const handler = (event: MessageEvent) => {
      const { data } = event;
      if (!data || !data.type) return;
      // The worker is alive: restart the silence clock, and stop watching once
      // it has answered.
      if (data.packId) {
        if (data.type === "PRECACHE_PROGRESS") watchdogRef.current?.noteProgress(data.packId);
        else if (data.type === "PRECACHE_RESULT") watchdogRef.current?.done(data.packId);
      }
      setCacheState((prev) => reduceContentCacheMessage(prev, data));
    };

    navigator.serviceWorker.addEventListener("message", handler);
    // The worker can finish activating after mount — flip readiness the
    // moment it takes control, with a bounded re-poll in case the event
    // was missed (slow precache install on cold starts).
    setSwReady(swAvailable());
    const onControl = () => setSwReady(true);
    navigator.serviceWorker.addEventListener("controllerchange", onControl);
    let checks = 0;
    const readyPoll = window.setInterval(() => {
      if (swAvailable()) {
        setSwReady(true);
        window.clearInterval(readyPoll);
      } else if (++checks >= 10) {
        window.clearInterval(readyPoll);
      }
    }, 1000);

    return () => {
      navigator.serviceWorker.removeEventListener("message", handler);
      navigator.serviceWorker.removeEventListener("controllerchange", onControl);
      window.clearInterval(readyPoll);
    };
  }, []);

  const checkStatus = React.useCallback((packId: string, urls: string[]) => {
    if (!swAvailable() || urls.length === 0) return;
    navigator.serviceWorker.controller!.postMessage({
      type: "CHECK_CONTENT_CACHED",
      packId,
      urls,
    });
  }, []);

  const precache = React.useCallback((packId: string, urls: string[]) => {
    if (!swAvailable() || urls.length === 0) {
      // No SW — mark as error so the UI can show a message
      setCacheState((prev) => ({ ...prev, states: { ...prev.states, [packId]: "error" } }));
      return;
    }
    setCacheState((prev) => ({
      states: { ...prev.states, [packId]: "downloading" },
      progress: { ...prev.progress, [packId]: { done: 0, total: urls.length } },
    }));
    watchdogRef.current?.arm(packId);
    navigator.serviceWorker.controller!.postMessage({
      type: "PRECACHE_CONTENT",
      packId,
      urls,
    });
  }, []);

  const remove = React.useCallback((packId: string, urls: string[]) => {
    if (!swAvailable() || urls.length === 0) return;
    watchdogRef.current?.done(packId);
    setCacheState((prev) => ({ ...prev, states: { ...prev.states, [packId]: "not-cached" } }));
    navigator.serviceWorker.controller!.postMessage({
      type: "REMOVE_CONTENT",
      packId,
      urls,
    });
  }, []);

  const getState = React.useCallback(
    (packId: string): DownloadState => states[packId] ?? "unknown",
    [states]
  );

  const getProgress = React.useCallback(
    (packId: string): PrecacheProgress | undefined => progress[packId],
    [progress]
  );

  return { getState, getProgress, checkStatus, precache, remove, swReady };
}
