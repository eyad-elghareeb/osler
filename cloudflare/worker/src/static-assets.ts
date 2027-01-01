/**
 * Worker-only hosting: the static export in `out/` is uploaded as assets on
 * this same Worker, so an instance is one deployment and one origin instead
 * of a Pages project plus a Worker.
 *
 * Three things the asset layer cannot do on its own live here.
 *
 * 1. The RSC dot-path rewrite. Next's static export writes route payloads to
 *    `/<seg>/__next.<hash>/<seg>.txt` (slash) but the client prefetches
 *    `/<seg>/__next.<hash>.<seg>.txt` (dot). On Pages a Function did this
 *    rewrite (`functions/[[path]].js`, kept for instances still on Pages);
 *    here the Worker is invoked precisely because no asset matched, which is
 *    exactly the dot-path case.
 *
 * 2. The cohort shell. Batch and semester ids are instance data, so only
 *    `/c/shared` (and `/c/shared/s/shared`) is prerendered; a navigation to
 *    any other `/c/<batch>` — which is where the cohort switcher lands the
 *    student — matches no asset. The old `/c/*` rule in `public/_redirects`
 *    was meant to serve the shell there, but Cloudflare rejects it as an
 *    infinite loop (the destination matches the source), so the rule never
 *    shipped and switching cohorts landed on Page Not Found. The placeholder
 *    rules in `_redirects` now cover Pages; this handler covers the Worker,
 *    whose asset layer runs `_redirects` only for requests the Worker does
 *    not handle — and a scoped navigation is one it must answer itself,
 *    before the scope seam can refuse it as an unknown route.
 *
 * 3. A real 404. The export ships `404.html`; a navigation to a path that
 *    does not exist gets that page with a 404 status, while API and XHR
 *    misses keep the JSON body the client already understands.
 *
 * The first two are no-ops when `ASSETS` is not bound. The 404 is not: a
 * navigation that reached the Worker matched no page wherever the frontend
 * is hosted, so without an asset store it still answers the inline page
 * below rather than falling into the auth gate's JSON 401 — a mistyped URL
 * is not a sign-in problem.
 */

/**
 * Where the export's own not-found page lives.
 *
 * `/404.html` is not directly readable through the asset layer: it answers 307
 * to the extensionless `/404` (the same html_handling that turns
 * `/settings/index.html` into `/settings/`), and a 307 is not an ok response.
 * Both are tried, in the order that costs one subrequest in the normal case.
 */
const NOT_FOUND_PAGE_CANDIDATES = ["/404", "/404.html"];

export interface StaticAssetEnv {
  /** Bound in wrangler.toml `[assets]`. Absent on Pages-hosted instances. */
  ASSETS?: Fetcher;
}

/**
 * Map the dot-form RSC payload path the client asks for onto the slash-form
 * path the export actually wrote, or null when the path is not one of those.
 *
 *   /settings/__next.!KGFwcCk.settings.txt        → /settings/__next.!KGFwcCk/settings.txt
 *   /settings/__next.!KGFwcCk.settings.__PAGE__.txt → /settings/__next.!KGFwcCk/settings/__PAGE__.txt
 *
 * The leading segment is matched lazily so nested routes rewrite too; the two
 * shapes are tried in the same order the Pages Function used, since the plain
 * pattern cannot match a `__PAGE__` path (that segment contains no dot, so the
 * literal `.txt` anchor fails).
 */
export function rscDotToSlashPath(pathname: string): string | null {
  if (!pathname.includes("/__next.") || !pathname.endsWith(".txt")) return null;
  const plain = pathname.replace(/^(.*)\/__next\.([^.]+)\.([^.]+)\.txt$/, "$1/__next.$2/$3.txt");
  if (plain !== pathname) return plain;
  const page = pathname.replace(/^(.*)\/__next\.([^.]+)\.([^.]+)\.__PAGE__\.txt$/, "$1/__next.$2/$3/__PAGE__.txt");
  return page !== pathname ? page : null;
}

/**
 * Serve an RSC payload the client asked for by its dot path.
 *
 * Returns null when the request is not an RSC dot path, when there is no
 * asset store, or when the slash-form file is not there either — the caller
 * then continues to its normal handling, so a miss still ends in the API's
 * own 404 rather than a fabricated empty payload.
 */
export async function handleRscAssetRequest(request: Request, env: StaticAssetEnv): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (!env.ASSETS) return null;
  const url = new URL(request.url);
  const target = rscDotToSlashPath(url.pathname);
  if (!target) return null;
  const assetUrl = new URL(target + url.search, url.origin);
  const asset = await env.ASSETS.fetch(new Request(assetUrl.toString(), request));
  if (!asset.ok) return null;
  const headers = new Headers(asset.headers);
  // Same policy as the Pages Function: the payload is revalidated, never
  // cached blind, because its content changes with the build.
  headers.set("cache-control", "public, max-age=0, must-revalidate");
  // Visible in `curl -I` and in the instance's logs, so a rewrite can be told
  // apart from a plain asset hit without reading code.
  headers.set("x-osler-rsc-rewrite", "1");
  return new Response(asset.body, { status: asset.status, headers });
}

/**
 * Map a scoped home (or its own RSC payload) onto the prerendered `shared`
 * shell, or null when the path is not one of those.
 *
 *   /c/<batch>[/]                       → /c/shared/
 *   /c/<batch>/s/<semester>[/]          → /c/shared/s/shared/
 *   /c/<batch>/index.txt                → /c/shared/index.txt
 *   /c/<batch>/__next.<…>.txt           → /c/shared/__next.<…>.txt
 *
 * Only the shell itself maps. Everything else under a scope — `/v1/…` above
 * all — is the API's, and the seam decides it; the shell grants nothing, the
 * URL asks and `scopePrefix()` on the client reads the real batch/semester
 * back out of the address bar. The prerendered `shared` paths return null:
 * the asset layer serves those itself, so reaching the Worker with one is a
 * miss that should stay a miss.
 */
export function cohortShellPath(pathname: string): string | null {
  const match = /^\/c\/([^/]+)(?:\/s\/([^/]+))?(\/.*)?$/.exec(pathname);
  if (!match) return null;
  const [, batch, semester, rest] = match;
  if (batch === "shared" && (semester === undefined || semester === "shared")) return null;
  const shell = semester === undefined ? "/c/shared" : "/c/shared/s/shared";
  if (rest === undefined || rest === "/") return `${shell}/`;
  if (rest === "/index.txt") return `${shell}/index.txt`;
  // The export writes the shell's payloads as flat files beside its
  // index.html (`__next.!KGFwcCk.c.$d$batch.__PAGE__.txt`), so the payload
  // name carries across unchanged — only the scope segments swap.
  if (rest.startsWith("/__next.") && rest.endsWith(".txt") && !rest.slice(1).includes("/")) {
    return `${shell}${rest}`;
  }
  return null;
}

/**
 * Serve the cohort shell at the scoped address the student navigated to.
 *
 * Returns null when the path is not a scoped home, when there is no asset
 * store, or when the shell is not there either — the caller then continues
 * to its normal handling, so a deploy without a build still ends in the
 * honest 404 rather than a fabricated page.
 */
export async function handleCohortShellRequest(request: Request, env: StaticAssetEnv): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (!env.ASSETS) return null;
  const url = new URL(request.url);
  const target = cohortShellPath(url.pathname);
  if (!target) return null;
  const assetUrl = new URL(target + url.search, url.origin);
  const asset = await env.ASSETS.fetch(new Request(assetUrl.toString(), request));
  if (!asset.ok) return null;
  const headers = new Headers(asset.headers);
  // The shell is the app: revalidate like every other page payload, never
  // cache blind, because its content changes with the build.
  headers.set("cache-control", "public, max-age=0, must-revalidate");
  // Visible in `curl -I` and in the instance's logs, so a shell serve can be
  // told apart from a plain asset hit without reading code.
  headers.set("x-osler-cohort-shell", "1");
  return new Response(asset.body, { status: asset.status, headers });
}

/** Last-resort page: no build output, no branding, but a real 404 document. */
const INLINE_NOT_FOUND_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Page not found</title></head>
<body style="font:16px/1.5 system-ui,-apple-system,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh">
<main style="text-align:center;padding:2rem"><h1 style="margin:0 0 .5rem;font-size:1.5rem">Page not found</h1>
<p style="margin:0 0 1.5rem;opacity:.7">This address does not match anything on this instance.</p>
<p style="margin:0"><a href="/">Go to the app</a></p></main></body></html>`;

/**
 * The export's own 404 page, for a navigation to a path that does not exist.
 *
 * Navigations get it: a browser sends `Accept: text/html`. A page-like path
 * asked for with no preference (wildcard Accept, or no header — curl, a health
 * check, a link preview) is still a page miss, not a sign-in problem, so it
 * gets the page too. An explicit non-HTML preference (`Accept:
 * application/json`), a file-like path (`/missing.json`), and `/v1/*` keep
 * the JSON 404 the client parses.
 */
export async function serveNotFoundPage(request: Request, env: StaticAssetEnv): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const url = new URL(request.url);
  // Cohort-scoped API paths (/c/<batch>/v1/… and the semester form) are API too.
  const barePath = url.pathname.replace(/^\/c\/[^/]+(?:\/s\/[^/]+)?(?=\/v1(?:\/|$))/, "");
  if (barePath === "/v1" || barePath.startsWith("/v1/")) return null;
  const accept = request.headers.get("accept") ?? "";
  const lastSegment = url.pathname.split("/").pop() ?? "";
  const pageLike = !lastSegment.includes(".") || lastSegment.endsWith(".html");
  const wantsPage = accept.includes("text/html") || (pageLike && (accept === "" || accept.includes("*/*")));
  if (!wantsPage) return null;
  const assets = env.ASSETS;
  for (const candidate of assets ? NOT_FOUND_PAGE_CANDIDATES : []) {
    if (!assets) break;
    const asset = await assets.fetch(new Request(new URL(candidate, url.origin).toString(), request));
    if (!asset.ok) continue;
    const headers = new Headers(asset.headers);
    // A 404 must never be cached: the same path can start existing on the next
    // deploy.
    headers.set("cache-control", "no-store");
    return new Response(request.method === "HEAD" ? null : asset.body, { status: 404, headers });
  }
  // The export has no readable 404 page (a deploy without a build, or an asset
  // layer that renames it). A navigation still gets HTML with a 404 status
  // rather than a JSON body a browser would render as text.
  return new Response(request.method === "HEAD" ? null : INLINE_NOT_FOUND_HTML, {
    status: 404,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // Worker-generated, so public/_headers never applies to this
      // response: it carries the same security set the /* block and
      // SECURITY_HEADERS send everywhere else, tightened to what this
      // one inline-styled document needs (no script, no network).
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "strict-origin-when-cross-origin",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-resource-policy": "same-origin",
      "permissions-policy": "camera=(), microphone=(), geolocation=(), interest-cohort=()",
      "strict-transport-security": "max-age=31536000; includeSubDomains; preload",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    },
  });
}
