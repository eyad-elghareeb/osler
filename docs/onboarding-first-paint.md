# First paint on the onboarding path: plan

Date: 2026-12-20 · Branch: `hosting/worker-or-pages` · Status: **plan only, no code**

The measured LCP problem is not TTFB, hosting or bundle weight. It is that the first useful screen
cannot paint until React has booted, restored the session and mounted the onboarding wizard. This
note says exactly what would have to change for that screen to be in the HTML at first paint, what
the existing pre-hydration machinery already does, and where the splash is load-bearing.

Source of the numbers: Lighthouse 12, mobile emulation, local static server, cold cache
(the framework-alternatives research note that held the trace was removed in the wave-6
cleanup; the table below is the record).

---

## 1. The measurement

| Phase | Value |
| --- | --- |
| LCP | 5.6 s |
| TTFB | 461 ms (8 %) |
| Load delay / load time | 0 / 0 |
| **Render delay** | **5,168 ms (92 %)** |
| CLS | 0 |

LCP element: `<p class="text-sm text-muted-foreground mt-2">Choose your language, theme and daily
goal. About a minute.</p>` (`src/components/osler/onboarding/welcome-step.tsx`, the welcome step's
subtitle). The prerendered `index.html` contains the boot gate and no `<main>`; that text is not in
the export at all.

The page is not blank at first paint: `RouteGuard` renders `BootScreen` during the build (`loading`
starts `true`), so a branded splash paints as soon as the HTML arrives. The LCP element is a later,
larger block, which is why the render delay is measured against the subtitle. The job below is to
replace the splash with the first useful screen, not to fix a blank page.

## 2. Why that element, on a different document than the one measured

1. `/` prerenders the layout's inline scripts and the `BootScreen` splash (`RouteGuard`'s `loading`
   starts `true`, so the build renders it), plus the boot gate script.
2. React hydrates. `RouteGuard` shows `BootScreen` while the session restores.
3. With no session, the guard redirects to `/login?next=/`; the app then hydrates `/login`.
4. `/login` decides `showOnboarding` from a `useState` initializer:
   `typeof window === "undefined" ? false : !isOnboardingComplete()`. During the build there is no
   `window`, so the export contains neither the wizard nor the login form.
5. After hydration the wizard mounts and its subtitle paints. That is the 5.6 s.

So the critical path is two documents, two hydrations, and a client-side redirect, and the last step
is what paints.

## 3. What already runs before hydration

`src/app/layout.tsx` ships five inline scripts in `<head>`, all synchronous, all before any bundle:

- `LANG_INIT_SCRIPT` sets `<html lang>`/`dir` from the stored UI language.
- `THEME_INIT_SCRIPT` applies the stored theme.
- `LOW_POWER_INIT_SCRIPT`, `WCO_INIT_SCRIPT` (window controls).
- `BOOT_GATE_SCRIPT` plus `BOOT_GATE_CSS`: the stuck-boot takeover. It creates its node with raw DOM
  APIs, appends it to `<body>` with `hidden`, and reveals it only if `window.__OSLER_ROUTE_READY__`
  is not true after 10 s (`BOOT_GATE_MS`). `<RouteReady />`, rendered by every student route and by
  `/login`, sets that flag and removes the node. Its copy ships in both languages and is selected by
  `<html lang>` because pre-hydration markup cannot reach the i18n provider.

Two constraints from that code are binding for anything added here:

- **Never render the gate node as JSX.** The layout comment records that a previous version did, and
  removing it natively corrupted the fiber tree so every later navigation commit broke.
- **Inline CSS, semantic tokens, no dependency on the stylesheet.** The gate is styled by an inline
  `<style>` precisely because the stylesheet can be one of the files that failed to load.

## 4. The plan

### Recommended: a pre-hydration first-run card

Ship a static, correctly sized copy of the welcome step's title and subtitle as a raw DOM node
created by an inline script, in the documents that can be a first paint (`/` and `/login`), following
the boot gate's pattern exactly:

- **Show it when**: `localStorage["osler-onboarding-complete"]` is absent (the same key and the same
  synchronous read `isOnboardingComplete()` uses, chosen in that file's comment for exactly this
  reason), there is no session marker (`localStorage["osler-local-session"]` for local mode,
  `sessionStorage["osler-cloud-session-v1"]` or `localStorage["osler-cloud-refresh-v1"]` for a cloud
  account), and the URL carries no bearer credential (`reset`, `verify`, `cloudAuthError`,
  `#cloudAuth`) and is not under `/admin`.
- **Hide it otherwise**, and never create the node when hidden.
- **Remove it** when `RouteReady` runs, or when the wizard mounts, so the real component replaces it
  with no overlap. It must never intercept a click: `pointer-events: none` and `aria-hidden` false
  only while it is the visible first paint.

Why this shape and not something else:

- The export cannot know the device's onboarding flag, so any React-rendered version would have to
  render one thing at build and another after hydration. That is a hydration mismatch, and the
  layout's #332 note is what happens when the tree gets discarded and recreated.
- The splash stays as it is. The card lives outside `RouteGuard` (a layout-level node, like the gate),
  so the guard's rule "never app content before a session" is untouched: the card is first-run copy,
  not app content, and it renders no user data.
- It costs no new JavaScript: the text is already in the bundle's i18n tables, and the script that
  writes it is a few hundred bytes, like the gate's.

### Rejected: prerender the wizard's markup and let hydration adopt it

The wizard is gated on a `localStorage` flag that does not exist at build time. Prerendering it means
a returning user sees onboarding until hydration, and adopting the prerendered tree forces either a
mismatch or a `suppressHydrationWarning` tree that React cannot patch. Same failure class as above.

### Worth deciding: put first-run on `/` instead of `/login`

Today `/` redirects to `/login` for a first-run visitor, which adds a document and an RSC fetch to the
critical path before the card can even paint. If first-run onboarding rendered on `/` itself, one hop
disappears and the card would be the first paint of the measured URL. That is a routing and product
change (the login screen stops being the first-run surface), so it is a decision, not an
implementation detail. The card is worth building either way; this decides how much it buys.

## 5. Correct size, zero CLS

CLS is 0 today and must stay 0. The subtitle's position is decided by the wizard's frame, not by the
step, so the card has to reproduce the frame's geometry. From `onboarding-wizard.tsx` and
`welcome-step.tsx`, top to bottom:

- `<main>` at full viewport height (`h-dvh`, `relative`, `overflow-hidden`, `bg-background`) with the
  ambient radial glow (a `radial-gradient` at 50% 35%, `--primary` at 14%); the glow is cheap in
  inline CSS and without it the replacement changes the page's background.
- the scroll frame: `h-full overflow-y-auto`, then `min-h-full flex items-center justify-center px-4
  py-6 sm:p-4`, with the top padding lifted to `max(1.5rem, var(--osler-top-inset, 0px))` above the
  `sm` breakpoint. The inset variable is set pre-hydration by the window-controls script, so the card
  can use the same `var()` and land in the same place.
- the column: `w-full max-w-lg relative`.
- the header row: `flex items-center justify-between mb-6`, the line mark at `size-6` plus the app
  name at `text-sm font-semibold`, and the skip button (or its height reserved).
- the progress row: `flex items-center gap-3 mb-4`, the `text-2xs` count and the step dots at
  `h-1.5` with the active one 24px wide.
- the welcome step: the mark at `w-14 h-14 rounded-xl shadow-e2 mx-auto mb-4`, the title at
  `text-2xl font-bold tracking-tight`, the subtitle at `text-sm text-muted-foreground mt-2`, then the
  "includes" label and the chips.

The header and progress rows matter as much as the typography: they sit above the subtitle, so
omitting them moves the subtitle up and its replacement shifts it down, which is a CLS event on the
LCP element. Reserve them at their real heights.

Because the card is a string in a script and the step is JSX, the two can drift. A test should assert
that the size and typography tokens in the script match the ones in `welcome-step.tsx` and
`onboarding-wizard.tsx` (the approach `test:csp-headers` uses for the header file), and the Lighthouse
run is the acceptance test: the LCP element becomes the card's subtitle, CLS stays 0, and LCP drops by
roughly the render delay.

## 6. Is the splash load-bearing in a way that makes this unsafe?

No, but two conditions keep it that way.

The splash exists for three reasons, all still served: a guest must never see app content before the
redirect to `/login`; a signed-in user must not see content → login; and when hydration aborts (a
route chunk that failed to load), the splash is the only thing on screen, so it escalates after 10 s
with a reload. The card does not replace any of that. It is copy with no data, no navigation and no
interactive control.

The conditions:

1. **Never over a bearer link.** A `?reset=`, `?verify=`, `?cloudAuthError=` or `#cloudAuth` visit must
   reach the form immediately; showing onboarding copy first would hide the one thing the link is
   for. The script's gate already excludes these.
2. **Never for a signed-in device.** A session marker present means the next surface is the app, not
   onboarding. Without this condition the card would flash to a signed-in user opening the app on a
   new device (no onboarding flag), which is not what the app does today.

One more: on a shared device a guest could see the card and then the login form, if the flag was
cleared but a session exists elsewhere. That is the wizard's current behaviour too, so it is not a
new leak.

## 7. Verification

- Lighthouse 12, mobile, cold cache, local static server: LCP element is the card's subtitle, LCP
  down by roughly the render delay, CLS still 0. Same profile the baseline used.
- A/B: card on and off, three runs each, so the number is attributable.
- e2e (the suite already boots a dev server): first run shows card → wizard; a returning device shows
  the form and never the card; a reset link shows the form and never the card; a signed-in device
  shows the dashboard and never the card.
- Existing gates must stay green: `test:route-ready` (every page renders `<RouteReady />`),
  `test:csp-headers`, `audit:source-text`, and the boot-gate behaviour (10 s takeover still fires when
  the route chunk is missing).

## 8. What this does not fix

Interaction still arrives after hydration. The card moves first paint and LCP; the remaining time to
an interactive wizard is boot work, and one part of it is worth naming: session restore awaits
`loadBootConfig()`, which fetches `/osler.config.json` with a 4 s timeout before the guard can decide
anything (`src/lib/osler/session-context.tsx`). A build that bakes the public config into the bundle
and drops that fetch should shorten the guard's critical path on its own. That is expected from
reading the code, not measured, so it belongs in the same Lighthouse run as the card rather than in a
claim here.

The rest, the first-load chunk count and the `/v1/config` overlay that `loadConfig()` awaits, is a
separate piece of work and should be measured on its own, not bundled into this change.
