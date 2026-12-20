/**
 * Osler Scroll Memory — restores where you were, per route, per tab.
 *
 * The app scrolls inside `.osler-page` (the document itself is `overflow:
 * hidden`), so the browser's own scroll restoration never applies: a route
 * change unmounts the scroller and the next one starts at 0. On a phone that
 * is the difference between an app and a web page — switching to Q-Bank and
 * back should put you where you left off, exactly like a native tab.
 *
 * Scope and rules:
 *  - Keyed by pathname + query, so a drill-in (`?uid=…`) has its own slot and
 *    the hub it came from keeps its position.
 *  - sessionStorage, not localStorage: this is a per-tab, per-session
 *    affordance. A fresh launch starts at the top, which is what an app does.
 *  - A position of 0 is stored as a deletion, so a route the user scrolled
 *    back to the top of is not "restored" to a stale offset later.
 *  - Bounded: at most MAX_ENTRIES routes are kept; oldest is evicted first.
 *    A single page can otherwise accumulate a slot per pack it opened.
 *  - Everything is guarded: private mode, disabled storage and SSR all read
 *    as "no memory", never as an error.
 */

const PREFIX = "osler-scroll:";
const MAX_ENTRIES = 40;

export function scrollKey(pathname: string, search: string): string {
  return `${pathname}${search || ""}`;
}

function storage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** Remember a scroll offset for a route. 0 (or less) forgets it. */
export function rememberScroll(key: string, top: number): void {
  const store = storage();
  if (!store) return;
  try {
    if (!Number.isFinite(top) || top <= 1) {
      store.removeItem(PREFIX + key);
      return;
    }
    store.setItem(PREFIX + key, String(Math.round(top)));
    // Evict the oldest slots once the tab has visited a lot of routes.
    const ours: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (k && k.startsWith(PREFIX)) ours.push(k);
    }
    if (ours.length > MAX_ENTRIES) {
      for (const k of ours.slice(0, ours.length - MAX_ENTRIES)) store.removeItem(k);
    }
  } catch {
    // Quota or blocked storage: scroll memory is an affordance, not a feature.
  }
}

/** The remembered offset for a route, or null when there is none. */
export function recallScroll(key: string): number | null {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(PREFIX + key);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function forgetScroll(key: string): void {
  rememberScroll(key, 0);
}
