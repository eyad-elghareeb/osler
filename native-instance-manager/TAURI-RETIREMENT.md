# Tauri retirement gate

> **Historical.** This describes the Tauri app that 0.6.0 removed. It is kept as the record of the audit that justified the removal, not as a guide to the code that exists now; for that, see [`docs/desktop-app.md`](../docs/desktop-app.md).

**Open. Do not remove `tauri-admin` yet.** The latest verified native preview at
assessment time is `322af8c295544e02cf0141b2b74401c5793f4734` (17 December 2026).
A native preview build, matching tokens, or a single working screen cannot close
this gate. No deletion or publishing is part of this checklist.

## Baselines and evidence

- [`PARITY.md`](PARITY.md) is the reference inventory, not a pass report. Its
  counts are from `acfdc61` and predate the latest changes. Compare routes,
  hidden views and commands against the current `tauri-admin/frontend/main.js`
  and `tauri-admin/src/main.rs` before using those counts.
- [`NOT-WIRED.md`](NOT-WIRED.md) tracks visible controls and some undrawn paths.
  It is not exhaustive: a screen being drawn does not prove its actions or
  its loading, empty, failure and retry states work in native.
- [`VISUAL-PARITY.md`](VISUAL-PARITY.md) identifies the stylesheet and harness,
  not a completed visual audit. Use identical fixtures in both windows, at
  default and minimum sizes, in Arabic and English, light and dark. Record
  differences by state and platform, including wrapped text, scrolling,
  focus, click targets and resizes. Confirm the actual installed app as well
  as the development harness.
- The exact latest CI run was [50116407742](https://github.com/eyad-elghareeb/osler/actions/runs/50116407742).
  Frontend, Worker, and Linux and Windows Tauri Admin passed. The supplementary
  macOS gates were queued/cancelled. The separate [native Windows job](https://github.com/eyad-elghareeb/osler/actions/runs/50116412522)
  built and verified an unsigned x64 standalone `.exe`. Publish was skipped.
  Neither run demonstrates an installed native app launching on Windows, a
  Linux or macOS release, or any end-to-end production operation.

## Functional differences that still block retirement

| Area | Source to check | Not yet replaced or verified |
| --- | --- | --- |
| Generator | `tauri-admin/frontend/views/instance.js`, `tauri-admin/src/setup.rs` | Full scaffold and dependency install, D1/R2 creation and deployed bootstrap, credential controls, first-admin creation, health and redeploy in the Ready step. |
| Updater | `tauri-admin/frontend/views/instance-updater.js`, `tauri-admin/src/instance_updater.rs` | Native compares an explicitly chosen checkout and instance, then offers separate Apply confirmation including dependency merges. Native recovery verifies before-images and restores or removes reviewed files after a separate rollback confirmation. Legacy Tauri snapshots and GitHub copies are only listed. Linux EN/AR fixture validated a round trip after relaunch; packaged platform GUI evidence and legacy-snapshot migration remain open. |
| Instance upgrade | `tauri-admin/frontend/views/upgrade.js`, `tauri-admin/src/upgrade.rs` | Native runs the upgrade (`osler_core::upgrade_run`): D1 backups and bookmarks, content copy and verify through the instance admin API with the vault-held admin token, reviewed file copy with snapshot, migrations, version record and read-back. Not yet proven end to end on a packaged Windows/macOS build against a real instance; publishing the copied code stays with Run & Publish. |
| Accounts, health and readiness | `tauri-admin/src/{github,credential_health,health,prereq}.rs`, reference views | GitHub sign-in/out, full Dashboard and credential health, Dashboard quick actions, prerequisite install and retry. |
| Cloud/email | `tauri-admin/frontend/views/cloud-services.js`, `tauri-admin/src/setup.rs` | Gmail relay deployment and enable/disable, Resend, and action-level sign-in and failure behavior. Native Gmail does only local preflight. |
| D1/R2 operations | `tauri-admin/src/{d1,r2_backup}.rs`, `tauri-admin/frontend/views/migrations.js` | D1 export, new manual undo point, restore and rehearsal; R2 bucket setting/upload/prune; GitHub migration controls. The native guarded Cloud Apply and SELECT-only status are intentional safety changes, not proof these other controls work. |
| Shared UI and remaining screens | `tauri-admin/frontend/main.js`, individual `views/`, `native-instance-manager/src/app.rs` | Complete the route and state matrix, including navigation outside the sidebar, state preservation, release/update notices, confirmations, empty and partial-failure handling. Do not infer parity from the route names. |

Approve intentional safety differences explicitly rather than copying false
assurances or requiring the two implementations to share a bug. For example,
Wrangler's `d1 migrations list` can initialize the tracker; the native status
uses SELECTs and the new Apply reviews the actual account/UUID and requires a
separate confirmation. Treat a Time Travel bookmark as evidence, not a verified
restore.

## Packaging, release and migration dependencies

- `.github/workflows/release.yml` and `RELEASING.md` publish installers and
  portable Windows/Linux/macOS packages from `admin-v*`, and ship **two**
  executables. `tauri-admin/src/bin/osler.rs` is the supported terminal program;
  the native Windows GUI binary is not an equivalent CLI. Preserve its command
  contract and the release CLI smoke tests before removing the Tauri carrier.
- `tauri-admin/src/app_update.rs` selects platform assets and verifies their
  metadata, digest and signatures before installation. Preserve update and
  upgrade behavior for current installations, including version metadata,
  signed artifacts, opt-outs and failure/rollback behavior. Delivering an
  unsigned preview archive does not replace this.
- `tauri-admin/tauri.conf.json`, both reference HTML entry pages and the
  package release workflow carry version, identity, icons and installer
  metadata. Native needs matching supported delivery paths for upgrade and
  uninstall, not just opening from a ZIP. Check the local instances registry,
  app settings and credential store compatibility from a real old install.
- `.github/workflows/ci.yml`, root `package.json`'s `i18n:check`, the
  `scripts/audit-admin-*.mjs` checks, and `crates/tauri-call-sites` still depend on
  the Tauri sources. The native string generator, visual harness and design
  verification also read the Tauri stylesheet and frontend. Move or replace
  those contracts and baselines before a deletion.
- `.github/workflows/native-preview.yml` is a separate Windows-only preview.
  It is not the stable release workflow, a signed update feed, a Linux/macOS
  installer, or a substitute for the terminal binary.

## Evidence required before deleting

1. Map every current reference route, label, command, trigger and error state
   to its native implementation or an approved deliberate difference. Exercise
   both outcomes of each confirmation; test refusal/error and partial writes
   with fixtures. Explicitly mark live-dependent scenarios not yet verified.
2. Pass the visual matrix above with screenshots and measured differences,
   including the actual packaged app on supported systems. One OS's render or
   another person's previous success with an earlier executable is not proof.
3. Pass nonpublishing production-equivalent installer, CLI, and verified
   app-update checks for all supported platforms. Prove install, first run and
   migration from Tauri without losing the registry, settings, or credentials.
4. Update CI, scripts, docs, release and update paths to work without Tauri.
   Run them successfully against the proposed cleanup before it lands. Keep
   independently useful rights/license notices and backend code that still has
   callers. Keep a known working ref for recovery.
5. Review the evidence and any gaps before a cleanup on `dev`. Leave `main`,
   the preview branch and release assets alone unless separately authorized.
