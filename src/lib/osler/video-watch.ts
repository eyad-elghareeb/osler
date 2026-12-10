/**
 * Video watch state - the per-video "watched" flag, a two-phase
 * last-writer-wins set in the `videoWatch` IndexedDB store.
 *
 * Extracted verbatim from storage.ts (behaviour unchanged, storage.ts
 * re-exports it) for the same reason as article bookmarks: the rules are
 * small but subtle, and they were buried in the middle of a 3.5k-line module.
 *
 * Both counters are grow-only: `a` (marked) and `d` (unmarked). An entry is
 * live when `a > (d ?? 0)`, so re-marking after an unmark revives the video,
 * and a remote merge is a per-field max, which converges no matter which
 * device syncs first. Reads are synchronous off the hydrated memory cache;
 * writes update the cache first, then persist (the achievements pattern).
 */

import type { BookmarkEntry } from "./article-bookmarks";
import {
  dispatchChange,
  getCached,
  idbPut,
  idbPutBatch,
  isSafeImportKey,
  memoryCache,
  setCached,
} from "./idb-cache";

/* ── Video watch state (per-video "watched", synced like bookmarks) ──── *
 *  Stored in the `videoWatch` IndexedDB store as `{ key: videoId,
 *  value: { a: markedAt, d?: unmarkedAt } }` — the same two-phase LWW set
 *  shape as article bookmarks: both counters are grow-only, so marks and
 *  unmarks converge across devices and a later unmark always out-ranks a
 *  legacy mark. Reads are synchronous off the hydrated memory cache;
 *  writes update the cache first, then persist (achievements pattern). */

/** Watch state for one video — reuses the BookmarkEntry two-phase shape. */
export type VideoWatchEntry = BookmarkEntry;

export const VIDEO_WATCH_EVENT = "osler-video-watch-changed";

const VIDEO_WATCH_STORE = "videoWatch";

function readVideoWatchState(): Record<string, VideoWatchEntry> {
  const out: Record<string, VideoWatchEntry> = {};
  for (const [k, v] of memoryCache) {
    if (!k.startsWith(`${VIDEO_WATCH_STORE}:`)) continue;
    const e = v as VideoWatchEntry | null;
    if (e && typeof e === "object" && typeof e.a === "number") {
      out[k.replace(`${VIDEO_WATCH_STORE}:`, "")] = { a: e.a, ...(typeof e.d === "number" && e.d > 0 ? { d: e.d } : {}) };
    }
  }
  return out;
}

function isWatchedEntry(e: VideoWatchEntry | null | undefined): boolean {
  return !!e && e.a > (e.d ?? 0);
}

/** Live (non-unmarked) watched video ids — the UI view of the set. */
function liveWatchedIds(state: Record<string, VideoWatchEntry>): string[] {
  return Object.entries(state)
    .filter(([, e]) => isWatchedEntry(e))
    .map(([id]) => id);
}

export const videoWatch = {
  /** Watched video ids (unmarked removals excluded). */
  live(): string[] {
    return liveWatchedIds(readVideoWatchState());
  },

  /** Full two-phase state — for sync snapshots and backups. */
  state(): Record<string, VideoWatchEntry> {
    return readVideoWatchState();
  },

  isWatched(id: string): boolean {
    return isWatchedEntry(getCached<VideoWatchEntry>(VIDEO_WATCH_STORE, id));
  },

  /** Mark a video watched; idempotent (no counter bump when already live). */
  async mark(id: string): Promise<boolean> {
    if (!isSafeImportKey(id) || videoWatch.isWatched(id)) return false;
    const cur = getCached<VideoWatchEntry>(VIDEO_WATCH_STORE, id);
    // Both counters are wall-clock stamps and an entry is live only when
    // `a > d`, so a plain `Date.now()` loses a mark that lands in the same
    // millisecond as the unmark it is meant to outrank (a double tap, or a
    // scripted toggle). Keep each counter strictly ahead of the other one.
    const entry: VideoWatchEntry = { a: Math.max(Date.now(), (cur?.d ?? 0) + 1), ...(cur?.d ? { d: cur.d } : {}) };
    setCached(VIDEO_WATCH_STORE, id, entry);
    await idbPut(VIDEO_WATCH_STORE, id, entry).catch(console.warn);
    dispatchChange(VIDEO_WATCH_EVENT);
    return true;
  },

  /** Remove the watched mark (tombstoned so it syncs across devices). */
  async unmark(id: string): Promise<boolean> {
    if (!isSafeImportKey(id) || !videoWatch.isWatched(id)) return false;
    const cur = getCached<VideoWatchEntry>(VIDEO_WATCH_STORE, id);
    const entry: VideoWatchEntry = { a: cur?.a ?? 0, d: Math.max(Date.now(), (cur?.a ?? 0) + 1) };
    setCached(VIDEO_WATCH_STORE, id, entry);
    await idbPut(VIDEO_WATCH_STORE, id, entry).catch(console.warn);
    dispatchChange(VIDEO_WATCH_EVENT);
    return true;
  },

  /** Toggle a video; reports whether it is now watched. */
  async toggle(id: string): Promise<boolean> {
    if (videoWatch.isWatched(id)) {
      await videoWatch.unmark(id);
      return false;
    }
    await videoWatch.mark(id);
    return true;
  },

  /** Max-merge a remote watch doc into the local state (used by pulls). */
  async merge(state: Record<string, VideoWatchEntry>): Promise<boolean> {
    const local = readVideoWatchState();
    const changed: Array<{ key: string; value: VideoWatchEntry }> = [];
    for (const [id, inc] of Object.entries(state)) {
      if (typeof id !== "string" || !isSafeImportKey(id) || !inc || typeof inc !== "object") continue;
      const cur = local[id] ?? { a: 0 };
      const mergedA = Math.max(cur.a ?? 0, Number(inc.a) || 0);
      const mergedD = Math.max(cur.d ?? 0, Number(inc.d) || 0);
      const merged: VideoWatchEntry = { a: mergedA, ...(mergedD > 0 ? { d: mergedD } : {}) };
      if (JSON.stringify(local[id]) !== JSON.stringify(merged)) {
        local[id] = merged;
        changed.push({ key: id, value: merged });
      }
    }
    if (changed.length) {
      for (const e of changed) setCached(VIDEO_WATCH_STORE, e.key, e.value);
      await idbPutBatch(VIDEO_WATCH_STORE, changed).catch(console.warn);
      dispatchChange(VIDEO_WATCH_EVENT);
    }
    return changed.length > 0;
  },
};
