# Frontend performance alternatives — research note

Date: 2026-11-23 · Branch: `research/frontend-performance-alternatives` · Status: **research, no app changes**

## Decision that triggered this note

The Workers/vinext evaluation (`docs/workers-vinext-evaluation.md`) recommended swapping only the
build tool after midterms as a low-risk first step. A proof-of-concept was built and measured with
Lighthouse 12 (headless Chrome, mobile emulation, local static server, cold cache):

| Metric | Next.js static export (current) | vinext static export (PoC) |
|---|---:|---:|
| Performance | 78 | 69 |
| First Contentful Paint | 1.2 s | 2.9 s |
| Largest Contentful Paint | 5.6 s | 8.4 s |
| Speed Index | 2.1 s | 3.6 s |
| Total Blocking Time | 140 ms | 100 ms |
| Cumulative Layout Shift | 0 | 0 |
| JS requests on load | 42 | 148 |
| Transfer size | 664 KiB | 732 KiB |

The LCP element is the same in both builds (the static boot-gate text), so the regression comes from
network overhead: vinext inlines all CSS into the HTML and emits 119 `modulepreload` links and many
small chunks. Stripping the preload hints made it worse (perf 62, FCP 5.2 s). The PoC is therefore
**deferred** (local branch `deferred/vinext-static-export`, not pushed), and this note researches
alternatives that improve performance without that regression.

*Caveat:* measurements used `npx serve` locally (no HTTP/2, brotli, or CDN cache headers). Relative
differences are useful; absolute production numbers will differ.

## Confirmed LCP diagnosis (from the Lighthouse trace)

The Next build's LCP element is **not** an image or a network resource:

- Element: `<p class="text-sm text-muted-foreground mt-2">Choose your language, theme and daily goal. About a minute.</p>`
- Phase breakdown: TTFB 461 ms (8 %), load delay 0 ms, load time 0 ms, **render delay 5,168 ms (92 %)**.
- The prerendered `index.html` contains the boot gate (`osler-boot-gate`) but **no `<main>` and none of that onboarding text**.

This is decisive: first paint is already fast, and ~5 s is spent waiting for React hydration / client-side boot before the app's real content appears. TTFB and load time are negligible. Consequently **any change that only moves bytes or hosting (OpenNext, Workers Static Assets, CDN compression, modulepreload tuning) cannot materially improve LCP** — the only meaningful lever is making the first useful screen paint without waiting for hydration, or drastically reducing the hydration/boot path. This reframes the whole alternatives search.

## Findings: framework/runtime alternatives

### OpenNext on Cloudflare — reject

OpenNext adapts the output of a normal `next build` (it builds in standalone mode and wraps
`NextServer` in a Worker, with Workers Static Assets for `/_next/static` and `public/`). Its value is
emulating a Next **server** (SSR/ISR/PPR/Server Actions/route handlers). Osler has none of those by
design: no server actions, no route handlers, no middleware, and auth/data live in the browser.

- It **does not reduce client JS** — the client chunks come from the same `next build`.
- Cloudflare's own guide: *"Cloudflare recommends vinext instead of OpenNext for new Next.js
  applications on Cloudflare Workers… Use this guide to maintain an existing OpenNext application."*
  The Next.js page says static exports should stay on Pages: *"Your application is a static export
  and you specifically want to deploy it to Cloudflare Pages."*
- Migration would require removing `output: "export"`, adding `open-next.config.ts` +
  `wrangler.jsonc`, rewriting the `out/`-based scripts and audits, and documenting Windows caveats
  (OpenNext says Windows support is at your own risk).
- Document responses would become billable Worker invocations where Pages serves static HTML.

**Rating: feasibility medium-high, expected first-load gain ≈ 0, risk medium. Do not prototype.**

### Preact/compat alias — reject

`preact/compat` could save an estimated 30–45 KiB gzip on the framework (~5 % of transfer), but:

- Motion (framer-motion) states plainly: *"Motion for React isn't compatible with Preact."* The repo
  mandates framer-motion for all animation (AGENTS.md rule 8).
- Radix has multiple confirmed Preact breakages (Slider thumb, Select/Dialog freezes); React Hook
  Form has event-shape bugs; Next's App Router/RSC does not work with `preact/compat`.

**Rating: feasibility very low, gain low, risk very high. Reject.**

### React Compiler and Next 16 features — do the safe subset

React's docs say the compiler's automatic memoization is *"primarily focused on improving update
performance (re-rendering existing components)"*. It can improve INP on a 357-client-component app,
but it **adds** runtime code; first-load gain ≈ 0. Worth enabling for responsiveness, not LCP.
`experimental.optimizePackageImports` (already configured for lucide/recharts/framer/react-markdown)
plus verified `next/dynamic` boundaries are the credible bundle wins within Next.

### Astro islands — reject for the app

Astro strips client JS from everything that is not an island, but nearly every Osler view is an
interactive studio (dashboard, QBank, Flashcards, OSCE, Videos, Notes, Profile, Settings, Tracker,
17 admin views). Astro's own migration guide warns that highly interactive apps *"may require
advanced Astro techniques… such as dashboards."* It would require a second build/deploy pipeline
and duplicating auth/i18n/theme/offline contracts for no benefit on the LCP path. Only a future
static marketing/docs surface would justify it.

### Direct Vite + React Router (no vinext) — low-confidence, conditional spike only

Components could mostly stay unchanged behind a thin Next-shaped shim:
`useRouter`→`useNavigate`, `usePathname`→`useLocation`, `useSearchParams` from `react-router`,
`Link`→React Router's `Link` (7 sites), `next/dynamic`→`React.lazy` + `Suspense` (~20 sites).
Real work: a route table for 31 pages and the layouts, hand-written `<head>` metadata (SEO/OG
parity), 11 `next/font/local` faces as manual `@font-face`, `React.lazy` + **manualChunks** to
rebuild the splitting that `optimizePackageImports` currently gives, and swapping the Serwist build
plugin to `@serwist/vite`. A working spike is ~3–5 days; production parity 2–4 weeks.

Why it might help: no RSC client runtime, no Next router/metadata shims, no 119 modulepreload
emission — a CSR graph you control. Why it might not: vinext's own synthetic benchmark is *smaller*
than Next (153.9 vs 185.6 KB gzip) while Osler measured the opposite, which points to an
app-specific chunk/precache problem rather than a bundler problem. A plain Vite CSR also serves an
empty shell, so LCP stays gated on JS.

**Rating: feasibility medium, effort high, confidence of payoff low.** Only worth a spike with hard
stop conditions (e.g. abandon after 5 days unless first-load JS requests < 42 **and** LCP < 5.6 s
over three runs).

### Qwik / SolidStart — reject

Both promise much smaller client runtimes, but both are full rewrites of 357 React components and
incompatible with the framer-motion/Radix/shadcn stack. The theoretical gain is unreachable here.

### CDN / host-level tuning — do as hygiene, small effect

- Cloudflare Pages enables Early Hints automatically on `pages.dev` and custom domains and derives
  `Link` headers from preload/preconnect tags; explicit `Link` rules in `public/_headers` are possible.
- Verify HTTP/3 is enabled (helps many parallel JS requests on lossy networks).
- Brotli/zstd compression is already on by default — forcing it gains nothing.
- Set `Cache-Control: public,max-age=31536000,immutable` on `/_next/static/*` and hashed assets for
  repeat visits; the default browser TTL is 4 h.
- Smart Placement is for dynamic Workers and is irrelevant to a static export.
- An edge Worker that injects bootstrap HTML cannot reach the IndexedDB data that gates this app's
  first screen; it could only inline `osler.config.json`/critical CSS — low priority.

### Service worker — repeat visits only

The existing Serwist setup already precaches shells/chunks/images. Navigation preload is
explicitly unnecessary when serving a precached HTML shell. Remaining ideas: `NetworkFirst` with
precache fallback, explicitly precache the LCP-critical CSS/fonts/chunk, defer `register()` to after
`load`/idle on first visit, and bound cache growth. Lighthouse's first-load runs bypass/clear the
SW, so these do not move the measured 5.6 s LCP.

## Recommended direction (in-place, no framework swap)

1. **Fix the LCP path, not the bundle.** The current `RouteGuard` deliberately renders a branded
   `BootScreen` until the session resolves (`src/components/osler/route-guard.tsx:93-127`), and the
   static HTML contains only the inline boot gate (`src/app/layout.tsx:303-322`). The LCP element is
   the onboarding wizard's subtitle, so it cannot paint until hydration + session restore +
   onboarding render finish. A targeted prototype: ship a **static, correctly-sized onboarding
   shell in the prerendered HTML**, revealed by the existing pre-hydration inline script only when
   there is no stored session; sign-in users keep the splash (so no content→login flash). This is a
   patch-in-place, consistent with AGENTS rule 12, and is the only option that addresses the 5 s
   render delay. Verify with Lighthouse that LCP element and render-delay phase improve.
2. **Host hygiene (hours, near-zero risk):** confirm HTTP/3, add explicit Early Hints `Link` rules
   for the critical CSS/chunk, set immutable cache headers on `/_next/static/*`, defer SW
   registration to after `load`/idle on the first visit, and precache the LCP-critical CSS/fonts/
   chunk explicitly. These help FCP and repeat visits; they will not fix the 5 s render delay.
3. **Verify existing splitting:** confirm no heavy studio (QBank, OSCE, Milkdown, mermaid, jsPDF,
   recharts, epubjs, plyr) is in the shared first-load chunk; keep `optimizePackageImports` and
   `next/dynamic` boundaries; enable `reactCompiler: true` for INP (not LCP) if the audits stay green.
4. **Do not prototype** OpenNext, Preact/compat, Astro, Qwik, SolidStart, or vinext for this app
   now. The only framework spike with a defensible rationale is plain Vite + React Router, and only
   with hard stop conditions (5 days; < 42 first-load JS requests and LCP < 5.6 s over 3 runs).
5. **Revisit the hosting migration** only after the LCP path is fixed and measured on a real
   Cloudflare deployment — Pages and Workers Static Assets have essentially the same client-side
   behaviour for this app.

## Local bundle/i18n audit (measured)

A fresh `npm run build` produces 32 first-load scripts on `/` (~463 KiB gzip), not the 42/664 KiB
that the earlier local-server run recorded — that earlier artifact was a vinext build. Route
splitting already works (login 416 KiB → qbank 570 KiB gzip; heavy engines recharts/plyr/epubjs/
jsPDF/mermaid/KaTeX have **zero** first-load hits). The biggest first-load chunks are React core
(125 KiB gz), framer-motion (106 KiB gz across 6 chunks), the synchronous English dictionary
(48 KiB gz), the Next app-router client (42 KiB), and a 39 KiB polyfill bundle.

Two concrete wastes were found:

1. **PDF font warm-up on every boot:** `session-context.tsx` imported `pdf-fonts` on idle and fetched
   17 TTF files (2,937,732 B raw), base64-encoding them on the main thread. A throttled Lighthouse
   run that caught this showed LCP 13.5 s / 1,927 KiB transfer; an identical run without it was
   5.5 s / 664 KiB. The PDF module already awaits `loadPdfFonts()` immediately before export.
2. **Editor CSS on every route:** the three `@milkdown/crepe/theme/*` imports in `globals.css`
   carried ~95 KB raw of Milkdown rules plus bundled KaTeX styles into the global sheet.
3. **Cloud config on the boot gate:** `RouteGuard` waited for `cloudEnabled()` (which fetches
   `/v1/config` with a 4 s timeout) before rendering anything. A local audit measured LCP rising
   from 3,980 ms to 6,380 ms when that request was delayed by 2 s.

### Implemented quick wins (this branch)

- `RouteGuard` no longer fetches/awaits cloud config; only session `loading` gates render.
- PDF fonts are no longer warmed at boot; they load on the first export (already awaited).
- Milkdown editor CSS moved from `globals.css` into `milkdown-editor.css`, imported only by the
  dynamically loaded editor. KaTeX stays global because `markdown-render.ts` emits KaTeX HTML for
  QBank stems, explanations and exam results without loading the editor. The CSS loaded on `/`
  dropped from ~423 KB raw to ~332 KB raw (Milkdown 82 KB and Plyr 31 KB are now dynamic chunks).

Controlled Lighthouse runs (headless Chrome, local `serve`, cold cache) after the changes: perf
77/80/77, FCP 1.2 s, LCP 6.0/5.4/6.2 s, TBT 60–100 ms, 664 KiB transfer. Before: 78/74,
FCP 1.2 s, LCP 5.6/5.5 s (with one 13.5 s outlier when the font warm-up fired), 664 KiB (1,927 KiB
on that outlier). The median LCP is roughly unchanged; the clear wins are removing a 2.9 MB
background download/main-thread decode and removing Worker RTT from the boot path. The large
run-to-run variance means the numbers should be read as "no regression + less work", not a
dramatic Lighthouse score jump.

### Controlled A/B after review — did it actually help?

The first Lighthouse medians were too noisy to answer this, so I built both commits into identical
`out/` trees and served them through a tiny static server plus a fake Worker that delays
`/v1/config` by 2,500 ms (matching a cold/slow Worker):

| Build | FCP | LCP | LCP render delay |
|---|---:|---:|---:|
| Before (commit `a078fe7`) | 3.2 s | **30.5 s** | 30.0 s |
| After first pass (`9fd9434`) | 2.9 s | 14.3 s | 13.8 s |
| After also decoupling session boot (`this branch`) | 2.9 s | **14.0 s** | 13.5 s |
| Before, no config delay | 3.2 s | 14.1 s | — |
| After, no config delay | 2.9 s | 14.0 s | — |

So a slow Worker used to add **~16 s** to LCP; after the fix the delayed run matches the no-delay
run. The first pass only removed *one* of two gates — `session-context.tsx` still awaited
`cloudEnabled()` (i.e. the Worker overlay) before `loading` became false. The final fix adds
`loadBootConfig()`, which reads only the same-origin static `/osler.config.json` for the
cloud-enabled decision and warms the full overlay in the background.

With no config delay, neither build shows a Lighthouse score jump (both ~64–78 depending on the
server/compression profile). The honest answer is: **yes, real gains, but conditional** — the
~2.9 MB boot-time font download and the Worker-RTT-to-LCP coupling are gone; the ordinary
cold-load score is unchanged because the remaining 4–5 s is hydration/session work, not bytes.

Network evidence from the same runs: the old build fetched **17 `/fonts/*.ttf` files on every
boot**; the new build fetches **zero** until a PDF export. The first-load CSS shrank from 410 KB to
353 KB raw.

### framer-motion `LazyMotion` conversion (follow-up)

The audit measured ~106 KB gzip of framer-motion across six first-load chunks. All `motion.*`
usages (79 component files, 431 element usages) were rewritten to the lazy `m` component aliased as
`Motion`, and `AnimationsProvider` now wraps the app in `<LazyMotion features={() => import(...)}>`.
The feature bundle (`domMax`, for layout/shared-layout/drag/pan) is emitted as an on-demand chunk.

Measured on the same local static server, three runs each:

| Build | First-load JS (gzip) | Lighthouse perf | LCP | TBT |
|---|---:|---:|---:|---:|
| Before | 462 KB | 62 / 64 | 14.4 / 13.7 s | 220 / 150 ms |
| After | 433 KB | 66 / 66 | 13.5 / 13.5 s | 120 / 130 ms |

~29 KB gzip (~6 %) removed from first load, with a small but consistent score/TBT improvement and no
console errors. An early outlier showed TBT 810 ms; two follow-up runs ruled that out as noise.

### QBank hub code split (follow-up)

`QBankStudio` statically imported `QuizView` and `ResultsView`, so the plain browse hub shipped both
the active-session and results engines. They are conditional children only needed after a test
starts or a review deep link opens, so they now go through `lazy-tools.tsx` with a small spinner
fallback and resilient chunk loading. The hub component itself stays mounted across `?uid=`
changes, as before.

Measured first-load JS on `/qbank/`: **553 KB → 474 KB gzip** (39 → 35 script refs). Lighthouse on
that route: perf 66, TBT 200 ms, zero console errors. The dynamic chunks are not referenced by any
route's initial HTML.

### Deliberately not done yet

- Per-route critical English dictionary (~35–40 KiB, needs new build tooling, high i18n/RTL risk).
- Static onboarding shell in the prerendered HTML (the real LCP lever, but a behavioural change
  around guest/signed-in flashes — needs its own prototype and browser QA).
- Dropping the 39 KiB polyfill chunk (legacy tablet/offline risk).
