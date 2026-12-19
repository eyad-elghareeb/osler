"use client";

import type { ContentTreeNode } from "@/lib/osler/types";

/**
 * Single-flight YouTube IFrame API loader. The player used to inject this
 * script on first open — after the prefs gate — so every first play paid
 * script download + API init before the iframe even started. Preloading it
 * on hub mount (and on openVideo) overlaps that cost with browsing, so the
 * boot effect usually finds `window.YT.Player` already present.
 */
let ytApiPromise: Promise<void> | null = null;
export function ensureYouTubeApiLoaded(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if ((window as any).YT?.Player) return Promise.resolve();
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    const prev = (window as any).onYouTubeIframeAPIReady;
    (window as any).onYouTubeIframeAPIReady = () => {
      try {
        if (prev) prev();
      } catch {
        /* keep a previous handler's errors local */
      }
      (window as any).onYouTubeIframeAPIReady = null;
      done();
    };
    if (!document.querySelector('script[src="https://www.youtube.com/iframe_api"]')) {
      const s = document.createElement("script");
      s.src = "https://www.youtube.com/iframe_api";
      s.async = true;
      document.head.appendChild(s);
    }
    // Safety net: never leave callers hanging when the script is blocked
    // (adblocker) — boot() re-checks YT.Player anyway. Reset the
    // single-flight so a later open retries the load.
    window.setTimeout(() => {
      ytApiPromise = null;
      done();
    }, 8000);
  });
  return ytApiPromise;
}
/* ── Tree helpers ──────────────────────────────────────────────────── */

export function collectLeaves(node: ContentTreeNode): ContentTreeNode[] {
  if (node.items.length === 0) return [node];
  return node.items.flatMap(collectLeaves);
}


