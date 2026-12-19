# The native app, `osler-core`, and the removal of Tauri

Commits: `491b1db4` (scaffold), `1017231f` (window), the `osler-core` extraction
series (`43fc369c` to `a434d05d`), `31780a25` (first-install packaging), `2bb1000e`
(one version number), `7496925e` (removal), `444f1f79` (docs), `a364d3a7` (installer
merge)

This is the largest structural change in the range: a second desktop app, built
from scratch, then the removal of the first one.

## Why a second app

The Tauri app was a Rust backend behind a webview with an HTML frontend. Arabic was
the problem: measuring it in stock egui and in the fork (rather than reading the
docs) decided the approach, and the window is built on `crmne/egui apps-0.38` with
`FASTFRAME_EGUI_BIDI=1`, which is what makes right-to-left text possible at all.
One binary, no webview, one process tree.

## `osler-core`

The backend could not be shared while it lived inside Tauri commands, so the parts
with no Tauri reference moved into a crate both apps could depend on, module by
module, each with its own tests and each still called by the Tauri app with an
unchanged JSON shape:

- `error::OslerError { code, message }`, where `message` is the sentence that
  existed byte for byte, so the Tauri app kept showing exactly what it showed;
- `platform::Platform` (config dir, resource dir, open a URL, open or reveal a
  path) and `ctx::Ctx` (project root, platform, event sink);
- the instance registry, the update preserve-list, the D1 safety rules, the GitHub
  workflow payloads;
- git reads and the four git writes, against real repositories rather than
  fixtures;
- the D1 database list, the build runner (spawn, both stream threads, the wait, the
  process-tree kill, the log buffer), the pull-request list and creation, the
  Cloudflare connection test, the deploy state and log, the Pages deployment, the
  health check, the Worker's logs, the prerequisite checks, the updater's policy and
  network half, the upgrade plan, the content import validator, the config text
  editor, the sealed secret store.

Two guard crates exist because the development box cannot compile the Tauri app
(`glib-sys` wants GTK headers): `crates/tauri-call-sites` mirrored every core call
the app made, and a third test read `main.rs`'s `generate_handler!` list and failed
when a registered command had no definition. Both were deleted with the app they
guarded.

A bug worth naming: `d7cbe11d` repaired two functions a bad edit took out
(`gh_get_repo_info` received the pull-request body; `gh_create_pr` and
`gh_fork_repo` were deleted while `main.rs` still registered both). CI caught it,
the mirror could not, because it watched calls into `osler-core` and not the bodies
around them.

## The window

Built screen by screen against the old app's own stylesheet, its measured type
scale, its palette pinned to the browser's own colour conversion, Geist and Cairo
bundled, and a comparison harness that renders the real frontend and the native
window side by side with measurements. Roughly 60 commits of that work are the
`Native instance manager:` series: the router, Instances, Content, Configure and its
seven tabs, Cloud services, Prerequisites, Run & Publish, Migrations, the Instance
Generator's five steps, the Instance Updater, the Upgrade screen, the Dashboard and
the admin console.

Arabic was a pass of its own, and the fixes it produced are the interesting part:
labels taking their own width instead of the row's, a Latin tag list keeping its
order inside an Arabic card, identifiers painted as one LTR run rather than fed to
the bidi pass, `الريموت` instead of a transliteration, three Arabic plural forms for
a changed-file count, and one file name instead of two joined by a separator
("0023 · 0022" drew as if the older one were newer).

## Packaging and the update check

`31780a25` produced the first installer for a machine with no Osler on it:
`install.nsi` is the per-user setup with `InstallLocation`, `DisplayVersion`,
`MainBinaryName` and an uninstaller, the rows the app, the transition and the update
check read back. It refuses a machine that already carries v0.5.0 with a readable
reason instead of putting a second copy beside it. `build-installer.ps1` packages
it; `rehearse-install.ps1` installs on a clean user, reads the registration back,
opens the installed window, uninstalls, then seeds the v0.5.0 row and requires the
refusal. A silent install refuses without waiting for a dialog (`ded74d80`).

The app's own update check accepts only an exact `admin-v` tag, neither draft nor
prerelease, with that exact asset and a SHA-256 from the GitHub API. The digest
proves the bytes arrived and says nothing about who made them, so
`4ffb92f2` added Ed25519 signature verification: built, off by default, no key
ships, and a build with a key but without the `update-signing` feature refuses
rather than silently skipping. It has never been compiled with the feature on a
machine with a key.

`2bb1000e` made one version number real: everything that reports a version reads
`DESKTOP_VERSION`, packaging overrides it with `OSLER_DESKTOP_VERSION`, and the
crate is `0.6.0`.

## The removal

`7496925e`, authorised by the owner. What went: `tauri-admin/` (app, frontend, CI
and release jobs), `crates/tauri-call-sites`, the Windows transition bridge and its
packaging, and `crates/osler-core/src/{local_storage,desktop_transition}.rs`.

The one thing that had to survive is the command line, because scripts call it and
docs describe it. `cli_run.rs` now lives in the native app, `osler` ships beside the
window in the same crate, and the installer carries both. The command keeps its
name, subcommands, output and exit codes; CI proves it answers a shell and refuses a
bad command line with exit 2.

`release.yml` is now one job: build, prove the command line, prove the setup on a
clean user and on a machine that already has 0.5.0, then publish that one asset on a
tag.

The consequence for an owner: there is no in-place transition any more. Uninstall
the old app, install the new one; the instance list is read from the same file.

## The cleanup that followed the removal

`5ffdc77f`, `e0bbd27a`

Removing the app left a handful of things still wired to `tauri-admin/`, and the
next commits point them at the tree that exists:

- `npm run i18n:check` ran a script that no longer exists; `audit:admin-innerhtml`
  and `audit:admin-js-safety` scanned a deleted frontend; `check-instance-parity`
  listed the deleted i18n script as a shared file; `tsconfig` included the folder;
  `version.ts` and a CI comment named it.
- `RELEASING.md` is rewritten for this tree: the version lives in
  `native-instance-manager/Cargo.toml`, the checks to run before a tag, the notes
  file that gets published, and the one job that builds and publishes.
- `next.config.ts` reads the version from that manifest and throws if it cannot,
  instead of falling back to `0.0.0`. A build that cannot find the version is
  broken, not 0.0.0.
- `profile_bridge.rs` is gone (declared in `lib.rs`, used by nothing since the
  bridge binary went), `core_sync` no longer filters on a `tauri-admin` path, and
  an unused `authed_post` and an unused import are removed.
- The audit records that describe the removed app (`TAURI-RETIREMENT.md`,
  `PARITY.md`, `VISUAL-PARITY.md`, `CRATE-SPLIT.md`, `NOT-WIRED.md`) now open with
  a Historical banner and a link to `docs/desktop-app.md`. Their content is
  untouched: they are the record that justified the removal, not a guide.
- The build chain named scripts that no longer existed: `prebuild` still called
  `audit:admin-innerhtml` and `audit:admin-js-safety` after they were deleted, so
  `next build` died on a missing script. Both steps are gone, every `npm run`
  reference in every script was checked against the `scripts` block, and
  `i18n:check` was repointed at `audit:i18n`, `test:i18n-structure` and
  `test:i18n-languages` rather than deleted.
- Seven `osler-core` files told the reader that `tauri-admin` still held the copy
  the app builds and to keep the two identical. Only one copy exists now, so each
  says so, and `instances.rs` says why the old shapes are kept: an install that
  came from 0.5.0 still reads the same `instances.json`.

## What the native app does not do

`native-instance-manager/NOT-WIRED.md` is the list, now marked Historical because
parts of it point at code that was deleted with Tauri (see
[`21-what-is-not-proven.md`](./21-what-is-not-proven.md)). What is drawn and cannot
act:

- **Run the upgrade.** The plan, the refusals and the step order are shared in
  `osler_core::upgrade`; the commands that carry them out were in
  `tauri-admin/src/upgrade.rs` and are gone. `upgrade.run` has no implementation.
- **The Instance Generator's acting half.** Saving Google secrets and the Turnstile
  key, and the five deploy stages (scaffold, database, bucket, Worker, Pages): the
  runner starts, walks to stage one and stops with `instance.pipeline.blocked`.
- **Ready step:** the health check and first-admin creation.
- **Migrations:** reading status and saving a restore point work; Apply, Put back,
  the cloud prune and the restore rehearsal refuse in 0.6.0 by design, because
  nothing has been proven against a real database.
- **No browser preview** inside the window, by the owner's decision, recorded in
  `STATE.md` with what adding it later would cost.
