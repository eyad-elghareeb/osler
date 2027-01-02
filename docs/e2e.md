# End-to-end flows

`npm run test:e2e` boots `next dev` on :3100 and drives the real app in real
Chrome against a stubbed Worker. The split is deliberate: the Worker's own
behaviour has about a thousand vitest tests in `cloudflare/worker`, and what
those cannot see is the browser half - a session that never persists, a form
that never leaves the screen, a page that throws while rendering.

```
npm run test:e2e                       # every flow, booting its own server
npm run test:e2e -- --only publishing  # one flow
E2E_TRACE=1 npm run test:e2e           # step-by-step trace on stdout
```

`--keep-open` screenshots a failing flow to `/tmp/e2e-<flow>.png`. A failure
also prints the screen's own text and the app's cached `cloud` config, because
the usual cause of a red flow is the app reading the repo's cloud-off config
instead of the stub.

## What each flow proves

| Flow | Proves |
| --- | --- |
| `signin` | a credential submit reaches the Worker, the session lands in `sessionStorage`, no local profile is created alongside it, the form is dismissed and the dashboard replaces it |
| `publishing` | the pipeline page reads a dry run, publishes the batch it lists, shows the published count, lists the batch, and takes it back: the undo marks the batch undone on the server response and in the row |

## What they do not prove

The Worker is stubbed, so no flow covers real D1/R2 behaviour, real auth, or the
real publish endpoints. Those are the worker suite's job. A flow passing here
means the browser half works against the contract the app expects.

## The route sweep

`npm run test:routes` walks every route under `src/app` and asserts each one
answers, renders text and logs no error. It is the cheap proxy for the part of
`next build` that tsc and eslint cannot see: the build renders every route, and
a `window` touched during render, `useSearchParams` outside Suspense, or a route
segment config static export refuses all fail there and nowhere else.

```
npm run test:routes                             # every route, boots its own server
npm run test:routes -- --only /login,/nbme      # named routes
npm run test:routes -- --limit 6                # first six
```

A route that cannot compile inside `--route-timeout` (default 60s) is reported
`UNVERIFIED`, not as a pass: on a 2GB box `/qbank`, `/settings` and `/library`
each take longer than that to compile in dev. That is a statement about the
machine, and the sweep says so rather than hiding it. The same goes for a dev
server that dies mid-run, which a 2GB box with Chrome open will do: the rest of
the routes are reported `UNVERIFIED (dev server stopped answering)` instead of
thirty-five failures that name the app. `--strict` makes an
`UNVERIFIED` route fail the run, which is the shape CI should use.

What the sweep cannot replace: the export itself, the asset graph, and bundle
boundaries. Only a real build in CI proves those.

## Finding Chrome

Every script that launches a browser — the e2e runners, the perf probes, the
card-studio smoke and the press-kit screenshots — resolves Chrome the same
way (`scripts/e2e/lib/chrome.mjs`):
an explicit `CHROME_PATH` alone, then system Chrome/Chromium, then Playwright's
downloaded browsers under `~/.cache/ms-playwright`. If none exists the run
**fails** — a suite that drove zero screens proves nothing and must never
report green, in CI or locally. `--list` is the only mode that needs no
browser. `npm run test:e2e-chrome-guard` (in `prebuild`) pins this.

## Traps worth knowing

- The stub must be applied per flow (`stub(context)` inside the loop). Without
  it the app reads the repo's `osler.config.json`, which has cloud off, and the
  flow quietly exercises a different app.
- A stray `next dev -p 3100` from an earlier run makes the harness talk to a
  stale build, which is how a suite goes green against code nobody changed.
  Both harnesses now refuse to start when something is already answering on
  the port, and tell you to stop it or pass `--no-server` to use it on purpose.
- On a machine where the harness's own `next dev` boot times out, start the
  server yourself and use it on purpose:
  `npm run dev -- -p 3100` in one shell, then `npm run test:e2e -- --no-server`.
  Both flows pass that way; the harness's boot needs more headroom than a small
  box gives it.
- The login fields exist in the server-rendered HTML before React attaches its
  handler, so a flow that fills immediately submits nothing. Wait for the
  instance check (~1500ms after `#username` appears).
- The publishing flow's stub keeps the batch list in memory. A stub that
  answers every call identically cannot tell a real undo from a no-op.
- A stub that returns `{}` for `/v1/admin/me` makes the admin shell throw on
  `user.role`, which reads like a page defect and is not. Both harnesses answer
  that path with the session user.
- A resource that fails with `net::ERR_CONNECTION_*` means the dev server went
  away, not that the app is broken: those are filtered out of the console-error
  check and the flow's own assertions decide. Chrome dying between flows is
  handled by one relaunch, with a note in the output.
- On a small machine the dev server and Chrome compete for memory: launch
  Chrome with `--disable-dev-shm-usage --disable-gpu --no-zygote`, or it fails
  to open a tab mid-sweep.
- On a 2GB box the OOM killer can take `next-server` while Chrome loads an
  admin page: the flow then reports `ERR_CONNECTION_REFUSED` for that route,
  which reads like a dead server and is really the machine. Confirm with
  `dmesg | grep oom-kill` (it names `next-server`, ~1.5GB RSS) before
  suspecting the app. Warming the routes first does not save it — the compile
  is only half the footprint; Chrome's is the other half.
- Warming a route means requesting it WITH the trailing slash: a bare
  `/admin/pipeline` answers `308` and compiles nothing, so a "warm" pass that
  curls the bare path leaves the flow to pay the compile inside its own 30s
  goto timeout.

## The exam flow: written, not verified

`exam` starts a quiz from the pack the repo ships under `public/osler-content`
(`?uid=quiz-cardiology-acute-coronary`), answers every question through the
`role="radio"` option rows, ends the test and asserts a percentage reaches the
screen. It is skipped by default and runs with `E2E_EXAM=1`.

It has never had a green run here: `/qbank` takes longer to compile in dev than
this machine allows a single command window (over 110s, and a Turbopack panic
once left `.next` stale enough that the route answered 500 until the cache was
cleared). The flow has therefore not been proven, and it is skipped rather than
committed as a green claim. On a machine or CI runner that can compile `/qbank`
in the background, `E2E_EXAM=1 npm run test:e2e -- --only exam` is the check.

## The UI suite: every screen and control

`npm run test:ui` is the broad layer above the three journeys. Where
`run.mjs` proves named paths, the suite walks every route under `src/app` and
drives the controls a student or an admin actually uses.

```
npm run test:ui                     # every spec, booting its own dev server
npm run test:ui -- --list           # the specs and their flows
npm run test:ui -- --only editor    # one surface
npm run test:ui -- --routes /,/qbank,/settings   # a route subset
npm run test:ui -- --dump /admin/content         # print a screen's controls
npm run test:ui:coverage            # fail if a route has no flow
```

| Spec | Drives |
| --- | --- |
| `routes` | every route renders, inside the shell where there is one, with no console error, no crash, and no horizontal overflow at 1280 |
| `auth` | sign-in, a refused password, guest entry, the signed-out redirect (including `?next=`), signing out from the profile menu |
| `shell` | the four tabs land on their screens; global search finds real content and opens it |
| `settings` | theme and language persist across a reload; Arabic comes back RTL; every settings section opens |
| `qbank` | the hub lists the shipped packs; a session starts, takes answers and reports a score; the tracker and exams tabs open |
| `editor` | the content studio lists drafts/pending/published; a draft's body loads; an edit autosaves without pressing save; leaving the editor flushes a pending edit; the publish control follows the capability (`content_admin` does not get it); the delete dialog dismisses without deleting |

### What is stubbed, and what is real

The Worker is answered in-process by `scripts/e2e/lib/world.mjs`. Content is
not invented: every `/v1/content-manifests/...` and `/v1/content/...` request
is served from `public/osler-content/`, so the packs, articles and decks the
flows read are the files the app ships. Admin data (users, content objects,
stats, tickets) is a small fixture with the shape `admin-api.ts` declares, and
the stub records what the app asked for - which is how the editor flows assert
that a save actually POSTed rather than trusting a "Draft saved" label.

Nothing here touches a deployed instance, and no production credential or
student record is involved.

### Coverage is enforced

`npm run test:ui:coverage` reads the routes under `src/app` and the `covers`
list on every flow, and fails when a route has no flow. It also prints the
routes that only the structural `routes` spec covers, so the difference between
"it renders" and "it works" stays visible instead of being assumed.

### On a small machine

Each flow gets its own browser context and its own stub state, and the dev
server compiles routes on demand. On a 2GB box the server and Chrome compete
for memory: a flow the machine could not run is reported `UNVERIFIED`, and
`--strict` (the shape CI uses) turns that into a failure. `E2E_RESTART_EVERY=N`
restarts the suite's own dev server every N flows to bound its heap; it has no
effect with `--no-server`.

### Wait on the thing the flow is about

A flow must wait for the most specific state it is asserting on, never for
something adjacent that happens to render first. The Content Studio loads its
published tree before the managed drafts, so a flow that waits for "a category
appeared" is satisfied by a screen it is not testing, and then either passes
for the wrong reason or reads as a bug in the role it is meant to check.

The same flaw hides in a count that is asserted without saying which count, a
card that is waited for without saying which card, and a route that is waited
for by path while the screen behind it is still the previous one. When a flow
looks flaky, check the wait before checking the app.

### Two server modes

`npm run test:ui` boots `next dev` by default, which compiles a route the first
time a flow asks for it. That is the right trade while writing a flow and the
wrong one on a cold CI runner, where every flow pays a compile and the first
pays for the whole graph. `E2E_SERVER=prod` builds once (`next build`, a static
export) and serves `out/` from a small static server, so every route is
compiled before the first flow starts. CI uses that mode, and the UI job
carries a `timeout-minutes` ceiling so a hung run is a named failure rather
than a mystery.

Both modes write to `.next-e2e`, never the repo's `.next`, and a prod run
restores `tsconfig.json` afterwards: a suite run must not leave the tree dirty.
On CI the report JSON is uploaded as an artifact on every run, because the
workflow log prints console arguments as `%o`.

### What a seeded session means

`openSession` seeds `osler-cloud-session-v1` and, with it, the client state a
returning user has. That second half is not decoration: the app branches on
stored state *before* it renders, so a flow that seeds only the session is
testing a different person from the one it asserts about.

`/login` is the case that bit: it renders `OnboardingWizard` instead of
`LoginScreen` while `osler-onboarding-complete` is absent from
`localStorage` (`app/login/page.tsx`, `onboarding-wizard.tsx:30`). Every auth
flow waited ninety seconds for `#username` on a page that had no intention of
drawing it, in dev mode and prod mode alike, and the app was fine the whole
time. The failure looked like a broken login screen; it was a first-time
visitor standing where a returning one was supposed to be.

A seeded session is therefore: signed in, onboarding complete. The keys that
change what renders, and what leaving them unset means:

| key | storage | seeded | unset means |
| --- | --- | --- | --- |
| `osler-cloud-session-v1` | session | yes | signed out |
| `osler-onboarding-complete` | local | yes | first-run wizard instead of `/login` |
| `osler-theme` | local | no | follow the OS (`prefers-color-scheme`) |
| `osler-ui-lang` | local | no | English |
| `osler-low-power-mode` | local | no | full animations and blur |
| `osler_cookie_consent` | local | no | no consent recorded |

Unset is a decision, not an oversight, for the four at the bottom - but it is
a decision that should be written down here before a flow depends on it. The
dangerous ones are the states whose absence still renders and still works, just
differently: a different default tab, a panel that stays folded, a feature
quietly off. Those flows pass while testing something other than what they
claim, which is worse than a failure. When a flow asserts a screen, check that
the world puts the app in the state where that screen is the one on show.

## Stub from the declared types, not from what the page asks for

Three routes failed one afternoon with a console TypeError each - `reading
'ok'` on /admin/health, `reading 'length'` on /admin/analytics, `reading
'tokens'` in the settings AI section. All three were the harness: the stub
answered a shape the page happened to need, and the page read a field its own
declared type carries.

The rule that follows: when you add a stub response, take the shape from the
type the client declares (`AdminInstanceHealth`, `AiUsage`, the analytics row
types in `admin-api.ts`), not from the fields the page touches today. A fixture
that matches only what the page reads is a fixture that breaks the next time
the page reads one more field, and it breaks as a crash inside the app, which
reads like an app bug for as long as it takes someone to open the type.

Two corollaries, both learned the hard way:

- A console error on a route that still draws is the most expensive kind of
  red, because the screen looks right in a screenshot. Assert `role="alert"`
  elements and stored records rather than searching page text for words the
  app might phrase differently.
- If a fixture cannot be built from a declared type because the app has none,
  say so in the flow and assert the stored record instead. A guessed payload
  proves the guess.

## A service worker is a hole in the stub

The app is a PWA. A fetch made by a service worker never reaches
`context.route("**/v1/**")` - Playwright does not intercept it - so it goes to
the static server, which answers a path with no file as a 404 and logs it
itself:

```
[e2e] 404 /v1/sync (no .next-e2e/v1/sync in the export)
```

The stub looked complete the whole time because it was never asked. Screens
rendered empty lists, and every one of them read as an app defect. The test
context now passes `serviceWorkers: "block"`, and the stub records any `/v1`
route it has no handler for in `apiMisses`, answers 404, and fails the run at
the end naming the paths. That second half is the part that matters: the stub
used to answer `{}` to anything unrecognised, which is exactly how a missing API
looks like an empty screen.

## A grep proves what text exists, not what behaviour exists

`git grep -c data-origin -- src/components/ui/alert-dialog.tsx` returns 0 on a
tree where that primitive sets the attribute, because it writes it through the
dataset API:

```ts
el.dataset.origin = anchorRef?.current ? "anchor" : "press"
```

The dialog primitive writes the literal (`el.setAttribute("data-origin", ...)`),
so the same grep finds one primitive and misses the other. A feature was
reported absent on that basis and an hour went into it.

Before concluding something is not in a tree, either grep for every way the
value could be written (`setAttribute`, `dataset`, a spread, a hook) or assert it
at runtime. Runtime is better: `[data-slot="alert-dialog-content"][data-origin]`
cannot be fooled by how the value was produced.

## A non-modal container is not the dialog

`role="dialog"` is not a synonym for "the surface the user is looking at". The
walkthrough overlay (`spotlight-walkthrough.tsx`) is `role="dialog"`
`aria-modal="false"`, mounted whenever a tour runs, click-through by design and
with no origin because it is not a surface that scales from anything. A
first-match query for `role="dialog"` during a first-run QBank session returned
it as the submit confirmation, and the failure read "the submit confirmation
carries no data-origin" - true of the element it read, false of the confirm.

`dialogLocator` therefore asks for `[data-slot="alert-dialog-content"]` or
`[data-slot="dialog-content"]` first, falls back to a role that is explicitly
`aria-modal="true"`, and never matches `aria-modal="false"`. When no modal is
open it says so in those words rather than "no dialog matched".

## Read the structure, not the text

Three flows have now failed for the same reason, and each one reported a
correct screen as broken:

- the login flow searched the page for the words a wrong password "should"
  produce, and the app phrased it differently;
- the global search flow looked for the query word in a page that shows the
  question the result opens;
- the NBME smoke flow counted standalone text nodes matching `/^[A-H]$/`, while
  `nbme-screen.tsx` renders each option as `<input type="radio" aria-label="A.
  …">` inside a radiogroup - so it found zero on a preview that draws five
  options.

The rule: assert the element the app actually renders - its role, its
attribute, its label - not the shape the words happen to take on screen. A
check that reads text is a check that fails whenever the app phrases something
differently, which is not a defect.

A corollary worth keeping: when a check finds nothing, the message must say what
it looked for AND what was there instead. "Rendered without its lettered answer
options (0 found)" sent a reader to the component; "0 radios in a radiogroup,
expected 4" would have sent them to the flow.
