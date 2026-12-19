# Testing, CI and tooling

Commits are named per item. This is the machinery that keeps the other twenty files
honest, and it is also where a lot of this range's time went.

## What the suites are

| Suite | How it runs | Size at `fe8b6ec5` |
| --- | --- | --- |
| Worker | `vitest` under `@cloudflare/vitest-pool-workers` (workerd plus miniflare D1), 99 test files | 1,280 tests, 1 skipped as recorded by `0fd53a22`; the count has moved since and `package.json` is the source |
| Root Node harnesses | `node scripts/test-*.mjs` and `node scripts/audit-*.mjs`, most wired into `prebuild` | 168 files, plus five `node --test` files (`deploy-guard`, `migrate-guard`, `run-reason`, `update-guard`, `worker-assets`, 38 tests) |
| `osler-core` | `cargo test` | ~260 test functions |
| Native app | `cargo test` in `native-instance-manager` | 44 test functions |

There is no test suite that runs over `src/`: the app's own checks are the Node
harnesses above (they import the real modules), `npx tsc --noEmit`, and
`npm run lint`.

`npm run build` runs the audits and the Node harnesses **before** Next, so a broken
invariant fails the build rather than a review.

## Audits added in this range

Each of these exists because something shipped broken once.

- `audit:local-storage`: no direct `localStorage` outside the guarded store and the
  three pre-paint scripts.
- `audit:admin-innerhtml`: any `innerHTML` or `html:` interpolation that does not go
  through `escapeHtml`. It was deleted with the Tauri frontend it scanned, along with
  `audit:admin-js-safety`, and `prebuild` had to stop calling both.
- `audit:admin-destructive`: every destructive admin flow (five at first, six with
  the API-token revoke) needs an in-flight state, an early return, a disabled
  control and an outcome key.
- `audit:backup-coverage`: every sync kind is carried by the transfer payload or
  exempt with a reason.
- `audit:date-locale`: dates go through the app's locale, not the browser's.
- `test:load-error-states`: a failed read never renders as an empty one, and a
  refused write never renders as saved.
- `test:script-path-escape`: no filesystem path built from `new URL().pathname`
  (it breaks on a path with spaces, and on Windows it carries a leading slash before
  the drive letter).
- `audit:colors`: the active-chip label/tint pair clears 4.5:1 in all 16 themes,
  asserted rather than reported (672 checks).

## Harnesses that drive the real modules

Rather than asserting on source text, most new tests bundle the real module with
esbuild and drive it in Node: `test:media-token`, `test:ai-instance`,
`test:search-index`, `test:cohort-tenancy`, `test:search-cohorts`,
`test:cohort-origins`, `test:email-required`, `test:cohort-mint`,
`test:batch-undo-manifest`, `test:email-provider`, `test:notes-conflict`,
`test:tracker-orphans`, `test:qbank-resume`, `test:epub-position`,
`test:content-cache-watchdog`, `test:app-update-prompt`, `test:cram`,
`test:question-bank-entry`, `test:question-bank-backfill-ui`,
`test:question-bank-editor`, `test:settings-sections`, `test:modal-focus`.

Several commits record that the guard was **proven to fail** against the previous
code before the fix was accepted. That is the pattern worth keeping.

## End to end

`df178642` added `scripts/e2e/run.mjs` (`npm run test:e2e`): real Chrome, a stubbed
Worker, and the first of three critical flows, sign in. It asserts the session in
storage, no local profile beside it, and no console errors.

`6a3ff6ab` added a route sweep as the cheap proxy for the build. `2bb65729` made it
refuse a stale server and added a strict mode. `bcde9c24` and `c549028a` made a dead
dev server report as unverified rather than thirty-five failures, and survive a
Chrome that dies between flows. The publishing flow landed (`39f7c0cc`); the exam
flow is written and **gated until it can be verified** (`eabffac1`).

`docs/e2e.md` says how to run the suite where the harness cannot boot its own server,
and names the OOM that kills the publishing flow on a small box (`30541d0a`).

## The render harness

Screenshots became part of the review loop: a Playwright harness renders the real
components against stubbed i18n, admin API and toast modules, with the project's own
Tailwind build, at 1400x820, in English and Arabic. It is not in the repo (it lives
in `/tmp` and adds nothing to dependencies), but several commits cite it, and more
than one layout defect was found only by looking: a card's title running past its
edge, a bank list stacking as a column because `Card` is `flex flex-col`, a
percentage bar with zero width as a bare flex child, Save below the fold.

The native comparison harness is in the repo
(`native-instance-manager/harness`): reference renders from the real frontend, native
renders, measurements and nav icons side by side.

## CI

- `80f30208` fixed the two pre-existing failures dev's first CI run exposed: a path
  built from `URL.pathname`, and AI pricing tests that asserted off-peak rates while
  the code priced the moment of the call (they passed all evening and returned
  exactly 2x when CI ran at 07:35 UTC).
- `6746b5ce`, `24a73e85`, `8611b593`: a Windows preview workflow that uploads an
  artifact to a moving `native-preview` prerelease, builds from inside the crate
  folder (where `.cargo/config.toml` sets `FASTFRAME_EGUI_BIDI`), and does not
  cancel ordinary branch CI.
- `10469455`, `7496925e`: Windows installers are signed locally, not built unsigned
  in CI; `release.yml` is one job that builds, proves the command line, proves the
  setup on a clean user and on a machine that already has 0.5.0, then publishes one
  asset on a tag.
- `09932c43`, `8a0984fc`, `c321b077`, `88e1cbb7`: the install rehearsal learned to
  distinguish "a hosted runner has no GPU or interactive desktop" from a real crash,
  to prove the installer's two refusals without a window, and to record which of
  those is proven.
- `c1517775`, `e8140294`, `a22480c0`: a software renderer was installed on the
  disposable runner and then deliberately dropped, because the decision was to leave
  the renderer alone and the migration proof needs a machine with a real OpenGL
  stack.
- `92404129`, `76076270`, `40ac71ed`: the native CI job runs from inside the crate
  folder, where `.cargo/config.toml` sets `FASTFRAME_EGUI_BIDI`, and a push to dev
  was used to prove the job actually starts there rather than only on a branch.

## The Windows fixture, which consumed a lot of commits

`b00eaab5` through `bfb47953`, about thirty commits. The old app had to be closed
the way its owner closes it (visible windows only, 60s, above the measured 32.9s
cold shutdown), stopped only when it has finished with the screen and has nothing
running (no visible window, no descendant that is not a shell or a browser helper),
and judged by the work it does rather than by existing (processor time sampled over
five seconds, because `npx wrangler whoami` on a clean fixture sits at zero CPU and
looks exactly like a deploy). Legacy preferences are read from the copied Local
Storage database, offline, and only entries whose origin is exactly
`http://tauri.localhost` may supply a setting.

None of that machinery survives the Tauri removal; the commits and the reasoning do,
in `native-instance-manager/STATE.md`.
