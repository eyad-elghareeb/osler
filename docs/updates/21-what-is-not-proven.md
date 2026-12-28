# What is not proven

This branch has a habit of shipping things that are green in CI and have never met a
real deployment. This file collects every such claim in the range, so a reader in a
month does not take the other twenty files as a list of wins.

Where a commit said so itself, it is quoted or paraphrased with its hash. Where the
gap is structural (a test double standing in for a real service), it is stated
plainly.

## The platform itself

- **The Worker has never run against Cloudflare's D1.** The suite runs under
  `@cloudflare/vitest-pool-workers`, which is workerd plus miniflare's local D1, not
  the hosted service. That means the tests do not exercise real D1's limits,
  behaviour at a hard row cap, or the latency and error shapes of a real account.
  Everything in this range that depends on D1 behaviour at scale is reasoning.
- **No R2, KV, Queues or Workers Logs behaviour is exercised for real.** Bucket
  listings, multipart uploads, backup copies and the `CONTENT_BACKUP` binding are
  tested against stubs or not at all.
- **Nothing in this range was deployed from this work.** No instance was upgraded to
  `dev` at `b98532bf`, so no migration in
  [`01-migrations.md`](./01-migrations.md) has been applied to a real database, and
  the two that change existing structures (0033's unique index, 0034's table
  rebuild) have never run outside a test.
- **Email has never been sent through a real domain.** The provider choice, the
  precedence and the refusal paths are tested; the Cloudflare `send_email` binding
  has never carried a message, and Resend has not been exercised.
- **No real AI call has been made to DeepSeek.** There is no key. The request shape,
  headers, usage parsing, pricing arithmetic and both peak windows are tested; the
  provider's answer is not.
- **The question-bank analysis has never run against a real bank with a real key.**
  The rules, pacing, resume marker and routes are tested; the model's answers are not.
- **The Analytics Engine path has never run.** No dataset, no account. It is behind
  `worker.analytics.learning` and defaults to off.

## Features that have one path proven and the other not

- **Multi-cohort tenancy has never been deployed.** The resolvers, the gate, the mint
  rule and the search scope are driven by tests, and the single-cohort path is
  byte-for-byte the old one, but no instance has served two cohorts from two
  hostnames with two content trees.
- **Search has only been exercised on small fixtures.** Nothing has measured a full
  year of packs, and the reconciliation cost of a large publish (one delete per
  withdrawn document, inside the publish path) has not been timed against a real
  account.
- **The D1 restore rehearsal is local only.** It proves that a table-by-table export
  plus a `content_fts` rebuild reproduces rows, on a scratch database. The hosted
  path is described in `docs/instance-backup-and-restore.md` and has not been run.
  A whole-database export is impossible for this schema, so Time Travel remains the
  only whole-database undo.
- **Migration 0024's backfill is a heuristic.** It matches the token name the OAuth
  exchange writes (`MCP · <client>`), because the schema cannot tell an OAuth-minted
  token from a hand-minted one. A hand-minted token deliberately named that way gets
  a deadline too. The migration says so.
- **`requireEmail` collects an address; it does not verify it.** On an instance with
  no relay, an address is required and unproven.

## The desktop app

`native-instance-manager/STATE.md` keeps the evidence table, and its "Unproven"
section is still accurate for the app. Summarised:

- **The installer is not code-signed.** SmartScreen warns on first run. There is no
  signature and no reputation.
- **The native window has never run on a real graphics stack in CI.** It draws
  through OpenGL; the hosted runner has none ("egui_glow requires opengl 2.0+"), and
  the Linux fixture renders under a virtual display only. The owner decided the
  renderer stays as it is.
- **Nothing on macOS has any evidence.** The macOS jobs are cancelled or queued on
  every run.
- **The in-place transition was never proven, and then it was removed.** It stopped
  at the candidate's own launch probe, which cannot run on a hosted runner. With
  `7496925e` the bridge is gone, so the desktop upgrade path is now "uninstall the
  old app, install the new one". Uninstall entry, install location, shortcuts and
  legacy project-root transfer after a migration were never reached by a rehearsal.
- **Update signature verification has never been compiled with a key.** It is built,
  off by default, and a build with a key but without the `update-signing` feature
  refuses rather than skipping. No key ships.
- **The app's own update check has not discovered a real stable release**, because
  nothing has been published: drafts and prereleases are invisible to it.
- **Several native controls cannot act, and one of them has no backend left.**
  `upgrade.run` is drawn and unwired; its commands lived in `tauri-admin/src/upgrade.rs`,
  which was deleted with the app, so the control has no implementation at all rather
  than one waiting to be moved. `NOT-WIRED.md` still names that file, now under a
  Historical banner. The Instance Generator's acting half (Google and Turnstile
  secrets, the five deploy stages, the Ready step) is the same shape. The Migrations
  controls that would change a live database refuse in 0.6.0 by design.

## User-interface work verified by reading, not by eye

Many fixes in the admin panel and the student app could not be rendered on the
development box, because Chrome or the dev server dies on those routes (the commits
say which). The commit bodies record exactly what was checked instead: the branch
order in the render path, that the retry re-runs the loader, and that both dictionary
keys resolve. That is weaker than a screenshot, and the commits say so. The routes
named: `/admin/review`, `/admin/exams`, `/admin/analytics`, `/admin/settings`,
`/settings?section=apiTokens`, `/notes`, `/qbank`, `/learn`, `/marks`, `/downloads`,
`/dashboard`.

Two more specific ones:

- The admin assistant's navigation test (`scripts/test-admin-assistant-nav.mjs`) is
  written and **not green**: the admin page renders blank under the network stubs in
  the sandbox. It is a script to run on a machine with the app and a Worker, not part
  of the build.
- Cram's first landing and the question-bank panel were rendered later, in a
  follow-up commit; the earlier commits say plainly that no screenshot existed when
  they landed.

## Tests that are written and gated

- The **exam** e2e flow is written and gated until it can be verified
  (`eabffac1`).
- The **publishing** e2e flow OOMs on a small box; `docs/e2e.md` names that.
- Several Node harnesses drive real modules but stub the network, so they prove the
  logic and not the wire.

## The document's own edge

This record stops at `fe8b6ec5`. A commit merged after that point is not described
here, and nothing in this file should be read as a claim about it. `git log
fe8b6ec5..dev` is the delta.

## Documentation that is still behind the code

`native-instance-manager/STATE.md` presents the in-place transition as the gate that
must be closed before the Tauri app can go. The app is gone and the transition was
deleted with it, so the table is evidence about a path that no longer exists. It is
the one file in the repository that a reader can mistake for a current instruction.

The claim that *everything else* which described the old app now opens with a
Historical banner was not true at `fe8b6ec5`. These current-facing pages still
described the Tauri app as the thing that exists, with no banner:

| File | What it still said |
| --- | --- |
| `SELF-HOSTING.ar.md` §5 | The desktop app is `tauri-admin/`; `cd tauri-admin` then `cargo tauri dev` / `cargo tauri build` |
| `README.ar.md` | The app that automates setup and updates is "تطبيق Tauri" |
| `docs/cloudflare-backend.md` | "One-Click Full Stack via Tauri Admin", under the Deploy tab |
| `docs/security.md` §2 | The desktop app's GitHub sign-in is the Tauri app's PKCE flow and `build.rs` |
| `docs/deployment.md` | `release.yml` "publishes the Tauri admin desktop app" |
| `docs/hosting.md`, `docs/troubleshooting.md` | "the Tauri admin app deploys to Cloudflare only" |
| `docs/troubleshooting.md` | "the Tauri admin's `validate.rs` can lint packs" — no `validate.rs` exists in the tree |
| `docs/cloudflare-adoption.md`, `docs/rclone-direct-upload.md` | A rule that holds "in `tauri-admin`" |
| `docs/study-tracker-plan.md` *(removed in wave-6 cleanup)* | The Curriculum tab is in the "Tauri admin panel" |
| `docs/environment.md` §3 | An orphan table of `tauri.conf.json` keys left behind by the removal rewrite |

A documentation sweep on branch `docs/accuracy-sweep` corrects all of them against
the tree; until that branch lands, the table above is the accurate state.

The `upgrade.run` row is a different kind of gap, and it is in
`NOT-WIRED.md`'s historical record rather than in the tree: the control is drawn,
its backend was deleted, and it has no implementation at `fe8b6ec5`.
