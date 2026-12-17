# Worker-only hosting

One Worker serves the app and its API. No Pages project, no CORS between the
two, no second place to set the domain.

This is opt-in and decided at deploy time, so an instance that hosts the app on
Cloudflare Pages keeps working exactly as before.

## Deploy

```bash
npm run build          # writes the static export to out/
npm run deploy:worker  # uploads the Worker and, because out/ exists, the export with it
```

`npm run deploy:worker` prints which mode it took:

```
Assets: 1234 files, 18.4 MB from out/ — this deploy serves the app and the API (worker-only hosting).
```

or, with no export on disk:

```
Assets: none — no export at out/ — the app is expected on Pages (or build it first). The Worker serves the API only.
```

The `[assets]` block is generated into `.wrangler.deploy.toml` for that one
deploy rather than committed to `wrangler.toml`. A committed block pointing at a
missing directory fails `wrangler dev` and `wrangler deploy` outright, and every
instance hosting the app on Pages — plus CI's worker deploy, which never
downloads the build — has no `out/`.

If `out/` exists but has no `index.html`, the deploy refuses: that is a build
that stopped part-way, and publishing it would put a site with no front door on
the domain. Build again, or delete `out/` to deploy the API only.

## Routing

An asset that matches a request is served without invoking the Worker, so page
reads do not spend the request budget. Only a miss reaches the fetch handler:

- `/v1/*` — the API, unchanged.
- The RSC payload path Next's client prefetches. The export writes
  `/<seg>/__next.<hash>/<seg>.txt`; the client asks for
  `/<seg>/__next.<hash>.<seg>.txt`. `src/static-assets.ts` rewrites the second
  onto the first and answers 404 rather than an empty payload when neither
  exists. (`functions/[[path]].js` does the same job for Pages-hosted
  instances; both exist on purpose.)
- A navigation to a path that does not exist gets the export's own 404 page
  with a 404 status, answered before the auth gate — a visitor who mistyped a
  URL is not signed in, and 401 is the wrong thing to tell them. API and XHR
  misses keep the JSON body the client parses.

## Config

`cloud.apiUrl` takes the token `"same-origin"`:

```json
{ "cloud": { "enabled": true, "apiUrl": "same-origin" } }
```

`getConfig()` resolves it to the page's own origin once, so every module that
reads `cloud.apiUrl` still sees an absolute URL. An absolute URL keeps working
as before, and an empty string still means "cloud configured but no address",
which the app treats as cloud off.

## What is verified, and what is not

Verified: routing and both handlers against a local `wrangler dev` with a
stand-in export (asset hit, RSC dot path 200, missing navigation 404 with the
export's page, `/v1/*` still JSON), and the worker suite.

Not verified: a real `wrangler deploy` with a real export — the asset upload
budget warnings use Cloudflare's published limits, and wrangler remains the
authority on what it accepts. The first real deploy of this mode is the test
that matters.
