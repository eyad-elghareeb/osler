/**
 * Article bookmarks - a two-phase last-writer-wins set in localStorage.
 *
 * Extracted verbatim from storage.ts (behaviour unchanged, storage.ts
 * re-exports it) so the bookmark rules sit in one readable file instead of the
 * middle of a 3.9k-line module.
 *
 * Both counters are grow-only: `a` (added) and `d` (deleted). An entry is live
 * when `a > (d ?? 0)`, so a re-add after a removal wins, and a remote merge is
 * a per-field max, which converges no matter which device syncs first.
 */
import { readLocal, writeLocal } from "@/lib/osler/local";

export const ARTICLE_BOOKMARKS_KEY = "osler-article-bookmarks";

export interface BookmarkEntry {
  a: number;
  d?: number;
}

/** Reads + migrates the stored bookmark state. */
export function readBookmarkState(): Record<string, BookmarkEntry> {
  if (typeof window === "undefined") return {};
  try {
    const raw = readLocal(ARTICLE_BOOKMARKS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      // Legacy: bare array of live paths. They are live by construction, so the
      // counter has to be non-zero: a: 0 reads as never-added, which hid every
      // bookmark a device still holding the old format had. A low counter keeps
      // them live while any real removal (d = a timestamp) still outranks them.
      return Object.fromEntries(parsed.filter((p) => typeof p === "string").map((p) => [p, { a: 1 }]));
    }
    const out: Record<string, BookmarkEntry> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k !== "string" || !v) continue;
      // A truthy scalar from an even older shape also meant "bookmarked"; same
      // reasoning as the bare array above.
      if (typeof v === "number" || typeof v === "boolean") out[k] = { a: 1 };
      else if (typeof v === "object" && typeof (v as BookmarkEntry).a === "number") {
        out[k] = { a: (v as BookmarkEntry).a, ...((v as BookmarkEntry).d ? { d: (v as BookmarkEntry).d } : {}) };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeBookmarkState(state: Record<string, BookmarkEntry>): void {
  if (typeof window === "undefined") return;
  try {
    writeLocal(ARTICLE_BOOKMARKS_KEY, JSON.stringify(state));
  } catch {}
}

/** Live (non-deleted) bookmarked paths — the UI view of the set. */
function liveBookmarkPaths(state: Record<string, BookmarkEntry>): string[] {
  return Object.entries(state)
    .filter(([, e]) => e.a > (e.d ?? 0))
    .map(([p]) => p);
}

export const articleBookmarks = {
  /** Bookmarked paths (tombstoned removals excluded). */
  live(): string[] {
    return liveBookmarkPaths(readBookmarkState());
  },

  /** Toggle a path; persists the LWW counters and reports the new live set. */
  toggle(path: string): string[] {
    const state = readBookmarkState();
    const entry = state[path];
    // Both counters are wall-clock stamps and an entry is live only when
    // `a > d`, so a plain `Date.now()` loses to the counter it must outrank
    // whenever this device's clock is behind the one that stamped it — or
    // both land in the same millisecond. Dropping `d` on a re-add reads live
    // here, but the next max-merge with a replica still holding that removal
    // kills the bookmark again. Keep each counter strictly ahead of the
    // other one, the same rule video-watch and video-progress already apply.
    if (!entry || entry.a <= (entry.d ?? 0)) {
      state[path] = {
        a: Math.max(Date.now(), (entry?.d ?? 0) + 1),
        ...(entry?.d ? { d: entry.d } : {}),
      };
    } else {
      state[path] = { a: entry.a, d: Math.max(Date.now(), entry.a + 1) };
    }
    writeBookmarkState(state);
    return liveBookmarkPaths(state);
  },

  /** Max-merge a remote bookmark doc into the local state (used by pulls). */
  merge(state: Record<string, BookmarkEntry>): boolean {
    const local = readBookmarkState();
    let changed = false;
    for (const [path, inc] of Object.entries(state)) {
      if (typeof path !== "string" || !inc || typeof inc !== "object") continue;
      const cur = local[path] ?? { a: 0 };
      const mergedA = Math.max(cur.a ?? 0, Number(inc.a) || 0);
      const mergedD = Math.max(cur.d ?? 0, Number(inc.d) || 0);
      const merged: BookmarkEntry = { a: mergedA, ...(mergedD > 0 ? { d: mergedD } : {}) };
      if (JSON.stringify(local[path]) !== JSON.stringify(merged)) {
        local[path] = merged;
        changed = true;
      }
    }
    if (changed) writeBookmarkState(local);
    return changed;
  },

  /** Wipe every local bookmark — used by the danger-zone full reset. */
  clear(): void {
    writeBookmarkState({});
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("osler-bookmarks-changed"));
    }
  },
};
