/**
 * The scope prefix every client request carries: `/c/<batch>` or
 * `/c/<batch>/s/<semester>`, and "" when the app is not served under a scope.
 *
 * Read from the address bar rather than threaded through as an argument,
 * because the URL IS the scope. The app is served at its own path, the service
 * worker caches by URL, and the browser cache keys on it too — so a scope passed
 * around as a parameter could disagree with the page it was rendered from, and
 * the disagreement would show up as one batch's lecture opening for another
 * with nothing in any log.
 *
 * Every content URL the app fetches carries this prefix. That is what makes the
 * edge cache, the browser cache and the service worker agree: a cached URL
 * belongs to exactly one batch and one semester, by construction.
 *
 * Server-side rendering has no address bar, so this returns "" there; the app
 * is client-rendered and every fetch that matters happens after hydration.
 */

const SCOPE = /^\/c\/([^/]+)(?:\/s\/([^/]+))?/;

export function scopePrefix(): string {
  const path = typeof location === "undefined" ? "" : location.pathname;
  const match = SCOPE.exec(path);
  if (!match) return "";
  return match[2] ? `/c/${match[1]}/s/${match[2]}` : `/c/${match[1]}`;
}

/** Prefix an absolute API path with the scope the page is being served under.
 *  Idempotent in the sense that matters: a path that already carries a scope is
 *  returned unchanged rather than prefixed twice. */
export function scopedPath(path: string): string {
  const withSlash = path.startsWith("/") ? path : `/${path}`;
  if (SCOPE.test(withSlash)) return withSlash;
  const prefix = scopePrefix();
  return prefix ? `${prefix}${withSlash}` : withSlash;
}
