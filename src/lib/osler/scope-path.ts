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
 *
 * The URL is not the only place the scope lives, though: internal links
 * (`routeFor`) name views, not scopes, so navigating from the scoped home
 * to `/library/` dropped the prefix — and with it the semester, which was
 * URL-only, so the student silently fell back to their enrolled semester.
 * The chosen scope is therefore also remembered per tab (the selector
 * pattern: the client names a scope, the Worker re-verifies membership on
 * every request and refuses one the reader does not cover). The URL still
 * wins whenever it names a scope, and landing on a scoped URL re-teaches
 * the tab. `fetchMyCohorts` drops a remembered scope the account no
 * longer covers, and signing out clears it, so a selector can never
 * outlive the membership that made it valid.
 */
import { readSession, removeSession, writeSession } from "./local";

const SCOPE = /^\/c\/([^/]+)(?:\/s\/([^/]+))?/;

/** A batch, and the semester inside it when one is named. */
export interface PageScope {
  cohortId: string;
  semesterId: string | null;
}

/** The scope a pathname names, or null when it names none. The same parse
 *  serves the address bar and a content URL being built: both carry the scope
 *  in the same segments, and a credential check that parsed them differently
 *  would disagree with the Worker about which batch a URL is for. */
export function scopeFromPathname(pathname: string): PageScope | null {
  const match = SCOPE.exec(pathname);
  if (!match) return null;
  return { cohortId: match[1], semesterId: match[2] ?? null };
}

const ACTIVE_SCOPE_KEY = "osler-active-scope";
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Remember the scope this tab is studying in. Called by the switcher
 *  and whenever a scoped URL is landed on. */
export function rememberScope(scope: PageScope | null): void {
  if (!scope || !SLUG.test(scope.cohortId)) {
    removeSession(ACTIVE_SCOPE_KEY);
    return;
  }
  writeSession(
    ACTIVE_SCOPE_KEY,
    JSON.stringify({
      cohortId: scope.cohortId,
      semesterId: scope.semesterId && SLUG.test(scope.semesterId) ? scope.semesterId : null,
    }),
  );
}

/** Forget the remembered scope (sign-out, or a membership that ended). */
export function clearRememberedScope(): void {
  removeSession(ACTIVE_SCOPE_KEY);
}

/** The scope remembered for this tab, or null. Untrusted input like any
 *  stored value: only slug-shaped ids survive, and the Worker decides
 *  whether the reader may actually open them. */
export function rememberedScope(): PageScope | null {
  const raw = readSession(ACTIVE_SCOPE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { cohortId?: unknown; semesterId?: unknown };
    if (typeof parsed.cohortId !== "string" || !SLUG.test(parsed.cohortId)) return null;
    return {
      cohortId: parsed.cohortId,
      semesterId:
        typeof parsed.semesterId === "string" && SLUG.test(parsed.semesterId)
          ? parsed.semesterId
          : null,
    };
  } catch {
    return null;
  }
}

/** The scope the page is being served under: the URL's when it names
 *  one, else the tab's remembered selector, else null (the
 *  single-cohort shape, and server-side rendering). */
export function pageScope(): PageScope | null {
  const fromUrl = scopeFromPathname(typeof location === "undefined" ? "" : location.pathname);
  if (fromUrl) {
    // Landing on a scoped address re-teaches the tab, so following an
    // internal (unscoped) link keeps studying in the same scope.
    const remembered = rememberedScope();
    if (remembered?.cohortId !== fromUrl.cohortId || remembered?.semesterId !== fromUrl.semesterId) {
      rememberScope(fromUrl);
    }
    return fromUrl;
  }
  return rememberedScope();
}

/** The scope the URL itself names, ignoring the remembered selector —
 *  for surfaces that must tell "the address says" from "the tab chose". */
export function urlScope(): PageScope | null {
  return scopeFromPathname(typeof location === "undefined" ? "" : location.pathname);
}

export function scopePrefix(): string {
  const scope = pageScope();
  if (!scope) return "";
  return scope.semesterId ? `/c/${scope.cohortId}/s/${scope.semesterId}` : `/c/${scope.cohortId}`;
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
