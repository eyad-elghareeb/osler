# Workers-only + vinext migration — feasibility evaluation

Date: 2026-11-23 · Branch: `research/workers-vinext-migration` · Status: **study only, no production changes**

This evaluates moving the current Cloudflare **Pages** static export to a **Workers-only** application
using **vinext**, with server-side rendering for selected paths and a **client-rendered offline
fallback**, while keeping the current `osler-mu61` instance serving students until next semester.

---

## 1. Verdict in one page

| Question | Answer |
|---|---|
| Is Workers now the recommended platform? | **Yes** — Cloudflare calls Workers its "primary platform"; Pages "continues to work" but new features target Workers. **No shutdown date has been announced** — treat this as a modernization decision, not a forced deadline. |
| Can a Worker keep `https://osler-mu61.pages.dev`? | **No.** `pages.dev` is Cloudflare-owned and cannot be routed to a Worker. You can keep the Pages project alive as a **301 redirect** to a new domain. |
| Can you migrate without breaking students mid-semester? | **Yes** — by running the two deployments in parallel and cutting over between semesters. The current URL keeps serving the current app; the new Worker is deployed and validated on a different hostname first. Cutover is a route/domain swap with instant rollback. |
| Is vinext compatible with this repo? | `npx vinext check`: **92% compatible (22 supported / 2 partial / 1 issue)**. The single flagged issue is in **build scripts** (`scripts/*.js`, eslint config), not the app. Every `next/*` import used here is supported. |
| Is SSR worth it here? | **Not broadly.** 357 of 518 source files are already `"use client"`; there are no server actions, no route handlers, and only one true server component (the root layout). SSR gains are limited to a few read-only routes. The real cost is rewriting the interaction model, not a config toggle. |
| Does offline CSR survive? | **Yes, if you keep a prerendered shell.** The Serwist SW already caches HTML shells + hashed chunks; it keeps working if chunk URLs stay under `_next/static/` (vinext emits hash-only names there). Fully dynamic SSR pages have no cached shell and fall back to the offline document. |
| How feasible overall? | **Static-export → Workers Static Assets: low risk.** vinext in `output:"export"` mode: **medium risk** (fonts, ESM scripts, SW paths). Full SSR + client islands: **medium/high risk**, feasible on Paid, needs a proof-of-concept. |
| Paid plan required? | Comfortable SSR needs Paid (Free CPU is 10 ms/request). Static assets remain free. Custom-domain previews and Email Sending also favor Paid. |

---

## 2. What "Workers-only" actually means now

It is not a renamed product. The target architecture is:

- **Workers Static Assets** (`assets.directory`) serve the built client files.
- A **Worker script** (`main`) handles SSR and/or API routes.
- **Workers Builds** replaces Pages CI.
- **Cloudflare Vite plugin v2 + `cf` CLI** replace `next dev`/`wrangler pages deploy`.
- **vinext** is the default Next.js adapter (OpenNext remains the more mature alternative).

Cloudflare docs (fetched 2026-11-23):

- *"Workers supports most Pages use cases and offers a broader feature set. It is Cloudflare's primary platform for building applications. Start new projects with Workers."*
- *"Pages continues to work, but new features and optimizations are focused on Workers."*
- *"You can deploy full-stack applications, including front-end static assets and back-end APIs, as well as server-side rendered pages (SSR), with Cloudflare Workers."*

**Important for us:** the app already has a separate API Worker (`osler-cloud`) with D1 ×2, R2, a
Durable Object, cron, queues, Email Sending and the MCP server. "Move to Workers" therefore means
**which Worker serves the frontend**, not whether we need a Worker at all. Two architectures are
possible:

| Architecture | Description | Assessment |
|---|---|---|
| A. Keep two Workers | Frontend Worker (static assets + optional SSR) and existing `osler-cloud` API Worker, connected by a service binding or HTTP | **Lowest risk**, preserves the tested backend and CORS model |
| B. One Worker | Fold frontend + API into one Worker using vinext route handlers and `env` bindings | Biggest theoretical win, highest risk; would require moving auth/sync/storage to server-safe boundaries — **not justified** for this app |

---

## 3. Measured compatibility (actual `vinext check` on this repo)

```
vinext compatibility report
  Imports:              4/4 fully supported   (next/navigation 44, next/dynamic 21,
                                                next/font/local 1, next/link 7)
  Config:               5/7 supported         (images/reactStrictMode partial)
  Libraries:            6/6 compatible        (next-themes, tailwind, lucide,
                                                framer-motion, radix-dialog, react-hook-form)
  Structure:            App Router, 31 pages, 8 layouts, 2 loading, 2 error,
                        1 not-found — all supported
  Overall:              92% compatible (22 supported, 2 partial, 1 issue)
  Issue:                __dirname/__filename in scripts/*.js, eslint.config.mjs,
                        cloudflare/worker/seed-admin.ts, tauri-admin script
```

The issue is outside the browser bundle: those are CommonJS **build/ops scripts**, not app code.
They must be renamed `.cjs` and their `package.json` script paths updated when `"type":"module"` is
added — real work, but mechanical.

### Repo-specific risk inventory

| Area | Current state | Migration implication |
|---|---|---|
| `"use client"` | 357 files | Good — RSC boundaries already explicit |
| `"use server"` / route handlers / middleware | **0 / 0 / 0** | No server code to port; SSR would be new work |
| Root layout | Only true server component: metadata, viewport, `next/font/local`, build-time config, inline pre-hydration scripts | Must be preserved; vinext supports metadata + local fonts but with runtime `@font-face` injection |
| Fonts | 11 tracked woff2, careful `preload:false` split, `display:swap` | **High risk**: vinext injects local-font CSS at runtime instead of extracting at build. Re-measure FOUT/CLS and verify hashed URLs are still SW-cacheable |
| `next.config.ts` | `output:"export"`, `trailingSlash:true`, `images.unoptimized`, `env` via `node:fs`, `optimizePackageImports` | `env` needs Vite `define`; barrel import optimization needs manual chunks. Verify vinext reads `.ts` config (docs only promise `.js`) |
| `_headers` | Full CSP + cache policy in Pages format | **Must be ported** to Worker responses; otherwise camera/mic, YouTube frames, EPUB `blob:`, Gemini/P2P `connect-src` and immutable caching all break |
| `_redirects` | None | No SPA fallback needed today (query-param routing) |
| Service worker | Mature Serwist SW: shell generations, `/_next/static/*` CacheFirst, RSC keyspaces, WebKit header sanitising | Paths must be re-validated for Vite output. If vinext keeps `_next/static/`, most matchers survive |
| `scripts/build-sw.js` | CommonJS, runs before `next build` | Must still run before `vite build`; rename `.cjs` under ESM |
| `process.env.NEXT_PUBLIC_*` | 4+ reads | Need `import.meta.env.*` or a shim |
| `@resvg/resvg-js`, `sharp` | Build-time scripts only | Safe — not in Worker code; do not alias into RSC |
| Heavy libs | jsPDF, mermaid, Milkdown, plyr, epubjs, recharts, peerjs — all browser-only, already dynamically imported | Keep client-only; "SSR for heavy libs" means server supplies content, client island renders — not running those libs in a Worker |

### Worker limits — corrected

The often-quoted "1 MB / 10 MB / 25 MB with a flag" bundle limits are **outdated**. Current
`developers.cloudflare.com/workers/platform/limits` (2026-11-19):

| Resource | Free | Paid |
|---|---|---|
| CPU per HTTP request | 10 ms | 5 min (default 30 s) |
| Memory per isolate | 128 MB | 128 MB |
| Worker size (uncompressed) | 64 MiB | 64 MiB |
| Static asset per file | 25 MiB | 25 MiB |
| Subrequests / invocation | 50 | 10,000 |
| Daily requests | 100,000 | unlimited |

Cloudflare notes SSR/auth/parsing workloads typically use 10–20 ms — so **Free's 10 ms is marginal
for SSR**. Paid is the realistic target if we server-render anything non-trivial.

---

## 4. How it would be done (phased plan)

### Phase 0 — research gate (this document)
`vinext check` has been run and the risk inventory is above. Next: in a **worktree**, trial
`vinext init --platform=cloudflare --cdn-cache=none --data-cache=none --image-optimization=none
--no-prerender` with `--ignore-wrangler-config` (our root has no wrangler config; the API Worker's
config lives in `cloudflare/worker/`). Verify `next.config.ts` is parsed, fonts emit hashed URLs,
and the SW still matches chunks.

### Phase 1 — Workers Static Assets without SSR (lowest risk)
Build the **current** `out/` and deploy it as a Worker with `[assets] directory = "out/"`,
`not_found_handling = "404-page"` (we have a real 404 page), and `_headers` ported into Worker
responses. Keep `osler-cloud` as-is. Attach a route on a zone you own and verify every route,
font, content pack, auth flow, and offline shell. Rollback = delete the route.

### Phase 2 — vinext in static-export mode alongside Next (non-destructive)
`vite build` produces the same client output; keep `npm run dev`/`build` as the fallback. Fix the
ESM script renames, `NEXT_PUBLIC_*` → `import.meta.env`, the SW build ordering, `next/font/local`
verification, and a byte-level parity check of `_headers` policy. Add `dev:vinext`/`build:vinext`
scripts and a CI job that runs both builds.

### Phase 3 — selective SSR, only if there is a concrete need
Candidates: public library article pages (SEO metadata, first paint) and the login screen's static
shell. Keep all authenticated study views, QBank/Flashcard/OSCE studios and admin tools fully
client-rendered with dynamic imports. For SSR paths keep a **prerendered generic shell** that the
SW can serve offline; never cache user-specific HTML in the SW (`Cache-Control: private, no-store`).

Explicitly **do not** do: move IndexedDB storage, bearer-token sessions, or the realtime WebSocket
into RSC. Those are browser-bound and already work.

### Phase 4 — domain purchase + cutover (between semesters)
See §5 and §6.

---

## 5. Keeping mu61 alive until next semester

The current instance is:

- Pages project `osler-mu61`, URL `https://osler-mu61.pages.dev/`
- API Worker `https://osler-cloud.eyad-elghareeb.workers.dev`
- `ALLOWED_ORIGIN`/`APP_ORIGIN` in the mu61 Worker = `https://osler-mu61.pages.dev`
- Shared code/base with `osler`, but **separate Cloudflare account and real data** (D1 UUIDs, all
  seven shards enabled, `CF_ACCOUNT_ID = 40caa822…`)
- A Pages Function `functions/[[path]].js` that rewrites Next 16 RSC dot-path requests — this
  becomes unnecessary under vinext

**Maintenance strategy:**

1. **Do nothing to the live Pages project.** Continue deploying mu61 from its existing
   `npm run deploy:pages` path. Students keep the same URL, same PWA scope, same cached packs.
2. Develop and validate the Worker build on a **different hostname** (a `workers.dev` URL or a
   new custom domain such as `app.<yourdomain>`). At this stage the two deployments share the same
   backend data only if you deliberately point them at it — recommended: use the same
   `osler-cloud` Worker via a *service binding or CORS update*, but test with a staging database
   first.
3. **Keep the two codebases in parity** using the existing
   `osler-mu61/scripts/check-instance-parity.mjs` and the mirror script. Extend the shared list with
   any new `vite.config.ts` / `cloudflare.config.ts` files only after both repos have them.
4. When the new build passes a full browser QA (all 32 routes, auth, offline, fonts, CSP), schedule
   the cutover **between semesters**. Until then the old URL is untouched.
5. After cutover, leave `osler-mu61.pages.dev` as a **301 redirect** to the new domain for at least
   one release cycle:

   ```
   /*  https://app.<yourdomain>/:splat  301!
   ```

   Old bookmarks and external links keep working. Installed PWAs will need reinstall because the
   `start_url`/scope are origin-relative and IndexedDB caches are origin-scoped — plan a user notice.

**What cannot be preserved:** the literal `pages.dev` hostname on a Worker. Everything else —
student data, content packs, worker backend, auth accounts — stays where it is.

---

## 6. Purchasing a domain

Buying at **Cloudflare Registrar** is the cleanest path because registrar domains must use
Cloudflare nameservers, which is exactly what Workers Custom Domains require:

- *"All domains acquired via Cloudflare Registrar use Cloudflare nameservers … You will not be able
  to change to another DNS provider's nameservers while using Cloudflare Registrar."*
- Workers: *"Unlike Pages, Workers does not support any domain whose nameservers are not managed by
  Cloudflare."*

Steps:

1. Register `<yourdomain>` at Cloudflare Registrar (ICANN email verification required; ASCII
   contact data; registration ~30 s).
2. The zone is created automatically. Optionally enable DNSSEC.
3. Attach a **Worker Custom Domain** `app.<yourdomain>`. Cloudflare auto-creates the DNS record
   and an Advanced Certificate (no separate certificate subscription, wildcard/multi-level OK).
   Apex + `www` need two custom domains or a redirect rule with an originless proxied AAAA `100::`.
4. Update the API Worker's `ALLOWED_ORIGIN` and `APP_ORIGIN` to the new origin **in the same
   release** — the check is byte-exact (`requestOrigin()` in `cloudflare/worker/src/index.ts`), and
   it also drives OAuth `returnTo`, reset/verify links and MCP consent.
5. Onboard the same domain for **Email Sending** (`wrangler email sending enable <domain>`) to add
   MX/SPF/DKIM/DMARC, then set `EMAIL_FROM = no-reply@<domain>` for the native email provider.
6. Turnstile: add the new domain to the widget configuration; keep the site key in
   `public/osler.config.json`.
7. Keep `pages.dev` as the 301 redirect described above. A custom domain does **not** automatically
   replace the old hostname for installed PWAs or bookmarks.

**Zero-downtime cutover sequence** (zone on Cloudflare):

1. Deploy the app Worker to `app.<account>.workers.dev`; validate.
2. Add a Worker **Route** `app.<yourdomain>/*` while the Pages CNAME still exists — routes run in
   front of the origin, so the Worker serves the site immediately. Deleting the route is instant
   rollback.
3. Delete the Pages custom domain + its CNAME, then add the Worker **Custom Domain** (back-to-back
   API calls minimise the gap; the route keeps the Worker authoritative).
4. Convert the Pages project to the 301 redirect; delete it after traffic disappears.

Preview deployments differ: Workers previews are `<branch>.preview.<yourdomain>` with a wildcard
DNS/cert, not Pages' arbitrary `<branch>.pages.dev`. CI/docs that reference branch previews must be
updated.

---

## 7. What we actually gain

| Gain | Concrete effect for Osler |
|---|---|
| One platform | Replace `deploy:pages` + `deploy:worker` with one deploy; Vite HMR is faster than the current dev server |
| Same-origin option | Pages → Worker is currently cross-origin, forcing `sessionStorage` + bearer tokens and strict `ALLOWED_ORIGIN`. A single origin permits `HttpOnly` cookies and removes CORS preflight |
| Direct bindings | `env.DB`, `env.CONTENT`, `env.USER_SYNC_HUB` available in server components instead of `fetch(apiUrl + "/v1/…")` |
| Edge SSR where useful | Library article metadata / first paint, public landing content; **not** the studios |
| Observability/rollout | Workers Logs, gradual deployments, rollbacks, preview URLs — absent on Pages |
| Remove Pages-only workaround | mu61's `functions/[[path]].js` RSC dot-path shim disappears |
| Cost | Static asset requests remain free; overall cost stays close to today's two-layer setup (see `docs/hosting-costs.md`) |

**What we do not gain automatically:** smaller total JS (already achieved with dynamic imports),
faster studios (they are client-bound), or "free SSR" (Free CPU is 10 ms).

---

## 8. Feasibility and recommendation

| Scenario | Rating | Notes |
|---|---|---|
| Keep Pages as-is until next semester | ✅ Recommended now | Zero risk, students unaffected |
| **vinext `output:"export"` (CSR only) deployed to the SAME Pages project + same Worker, until next semester** | ✅ **Recommended staging** | Separates the *build-tool* risk from the *hosting* risk. URL, backend, CORS, SW and `_headers` stay untouched; only the toolchain changes. Then next semester's migration is purely a route/domain swap. |
| Deploy current `out/` as Workers Static Assets, keep `osler-cloud` separate | ✅ Low risk | Best first migration step, instant rollback |
| vinext with `output:"export"` (CSR only) **on Workers** | ⚠️ Medium | Fonts, ESM scripts, SW paths, `_headers` port — all testable |
| vinext + selective SSR + offline shells | ⚠️ Medium–high | Paid plan, PoC required, keep study views CSR |
| Fold API + frontend into one Worker and rewrite storage/auth | ❌ Not justified | High effort, no proportionate gain |

**Recommendation:** do **not** change hosting this semester. The best staging is:

1. **This semester:** swap only the *build tool* — adopt vinext with `next.config.ts` kept at
   `output: "export"`, deploy the resulting static files to the **same Pages project**, and keep the
   same `osler-cloud` Worker. The URL, CORS, `_headers`, SW, and installed PWAs stay exactly as they
   are. Do **not** run `vinext init --platform=cloudflare` for this step — that would create a Worker
   deploy config. Use plain `vinext()` in `vite.config.ts` and point the existing `deploy:pages`
   script at vinext's export directory (verify the exact path in the PoC — vinext defaults to
   `dist/`, whereas Pages currently deploys `out/`).
2. **Between semesters:** do the *hosting* change only — Workers Static Assets (or a Worker with
   static assets), custom domain, route/domain cutover, `pages.dev` → 301. By then the app already
   builds with vinext, so the second change is much smaller.

Choose **OpenNext** over vinext if the PoC hits the font/SW/RSC gaps and broad Next.js parity
matters more than build speed — Cloudflare still documents OpenNext as a supported path. Paying the
font/ESM/SW compatibility cost once on the current URL, with instant rollback (redeploy the previous
Pages build), is preferable to discovering those gaps during a domain cutover.

### Agreed operational timing

- **After midterms (mid-semester):** deploy the vinext static-export build to the existing Pages
  project. This is a routine frontend release — same URL, same Worker, same PWA scope. Rollback is a
  redeploy of the previous build. Schedule it outside midterm/exam peak to avoid hiccups.
- **Remaining semester:** continue normal feature work; mirror each logical commit to `osler-mu61`
  with `scripts/mirror-commit-to-instance-staged.mjs` and verify with `check-instance-parity.mjs`.
  In parallel, prepare the hosting migration (domain registration, zone, Worker config, `_headers`
  port, route/domain cutover rehearsal, offline E2E on the new hostname).
- **Between semesters:** launch the clean new-semester instance on Workers with the custom domain,
  leave `pages.dev` as a 301, and fold any new-semester changes into that deployment.

What is *not* literally seamless: the service-worker build id changes, so cached shells/chunks rotate
on next load (normal behaviour, already handled by the SW's generation logic), and installed PWAs
keep the old scope until the hosting cutover, when a reinstall notice is needed.

### Unknowns the PoC must settle

1. Does vinext actually parse `next.config.ts` (docs only explicitly promise `.js`)?
2. Are `next/font/local` woff2 files still emitted as hashed static assets, and is `preload:false` honoured?
3. Does the existing SW's RSC request detection still match vinext's flight requests?
4. Does `vinext check` behave the same once the ESM script renames are done?
5. Can a prerendered shell route and SSR routes coexist with `assets.html_handling: "none"` and the generated `run_worker_first` patterns?
6. Do Cloudflare Access and Turnstile rules for `osler-mu61.pages.dev` need manual reconfiguration on the new domain? (Almost certainly yes.)

---

## Sources

- https://developers.cloudflare.com/workers/static-assets/migration-guides/migrate-from-pages/
- https://developers.cloudflare.com/workers/framework-guides/web-apps/nextjs/index.md
- https://developers.cloudflare.com/pages/
- https://developers.cloudflare.com/workers/best-practices/workers-best-practices/
- https://developers.cloudflare.com/workers/configuration/routing/custom-domains/
- https://developers.cloudflare.com/workers/configuration/routing/routes/
- https://developers.cloudflare.com/workers/configuration/routing/workers-dev/
- https://developers.cloudflare.com/workers/platform/limits/
- https://developers.cloudflare.com/workers/versions-and-deployments/version-skew/
- https://developers.cloudflare.com/registrar/get-started/register-domain/
- https://developers.cloudflare.com/email-service/get-started/send-emails/
- https://raw.githubusercontent.com/cloudflare/vinext/main/README.md
- Installed skills: `nextjs-on-cloudflare`, `migrate-to-vinext` (SKILL.md + references/compatibility.md, config-examples.md, troubleshooting.md)
- Local: `next.config.ts`, `package.json`, `src/sw.ts`, `public/_headers`, `docs/cloudflare-static-worker.md`,
  `docs/hosting-costs.md`, `cloudflare/worker/wrangler.toml`, `D:\Study\Projects\osler-mu61` (read-only)
