/**
 * Public paths that never require an Osler session.
 *
 * Dependency-free, like `safe-local-path`: the route guard is the only
 * reader, and the rule is pure string classification, so it lives here
 * where a test can bundle it without React or the router.
 *
 * In static-export mode there is no server-side middleware. Route gating
 * is enforced purely client-side by the route guard. The trade-off vs.
 * the old middleware is that a user can navigate directly to a protected
 * URL and briefly see the page render before the redirect fires — but
 * the page's data is gated by the Worker (no bearer token = no API
 * access), so the brief flash is just the chrome, not actual content.
 */

const PUBLIC_PATH_PREFIXES = [
  "/_next/",
  "/assets/",
  "/admin/",
  "/serwist/",
] as const;

const PUBLIC_EXACT_PATHS = new Set([
  "/sw.js",
  "/manifest.webmanifest",
  "/icon.svg",
  "/favicon.png",
  "/favicon.ico",
  "/robots.txt",
  "/site.webmanifest",
]);

export function isPublicPath(pathname: string): boolean {
  // Strip trailing slash so "/login/" matches "/login".
  const p = pathname.endsWith("/") && pathname.length > 1 ? pathname.slice(0, -1) : pathname;
  if (PUBLIC_EXACT_PATHS.has(p)) return true;
  for (const prefix of PUBLIC_PATH_PREFIXES) {
    // The bare segment root ("/admin") is the same surface as its
    // trailing-slash spelling ("/admin/"): a host may serve the
    // prerendered document at either, and the classification must not
    // change with the spelling. The prefix keeps its trailing slash,
    // so a sibling like "/administrator" still does not match.
    if (p === prefix.slice(0, -1) || pathname.startsWith(prefix)) return true;
  }
  return false;
}
