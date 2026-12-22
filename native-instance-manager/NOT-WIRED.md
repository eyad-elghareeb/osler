# Drawn but not wired

> **Historical.** This describes the Tauri app that 0.6.0 removed. It is kept as the record of the audit that justified the removal, not as a guide to the code that exists now; for that, see [`docs/desktop-app.md`](../docs/desktop-app.md).

Every control in the native window that is on screen, can be pressed, and answers that the
command behind it lives in the Tauri backend. This is the list the shared-backend decision
unblocks: each row is a command that has to move into `osler-core` (or be exposed some other way)
before the control can do its work.

Two rules that keep this list honest:

- A control appears here only if it is drawn. A screen that is still a stub is listed in section
  "Not built at all" instead, because there is no control to press yet.
- When a control here becomes real, delete its row. This file is the one place that answers
  "what is still waiting on the backend?", so a stale row is worse than a missing one.

## Upgrade

Not in this list: «نفّذ الترقية» (`upgrade.run`) runs the shared plan through
`osler_core::upgrade_run` — back up every database, capture a Time Travel
bookmark per database, copy and verify the content bucket through the
instance's admin API, copy the new files with their snapshot, apply the
pending migrations, record the version, then read it back, stopping at the
first failure with the way back written out as commands. The plan gathers
the recorded version, the pending migrations (fixed SELECTs against
Wrangler's journal, never `migrations list`), the changed-file count from
the core updater's reviewed plan pinned to the target tag, whether
`CONTENT_BACKUP` is bound, and whether the instance credential is in the
OS vault. That credential is an
admin-scope API token minted in the instance's admin panel and kept only in
Windows Credential Manager or the macOS Keychain (`osler_core::vault`); the
Worker accepts it on the two instance endpoints and nowhere else in the
admin namespace. Publishing the copied code stays with Run & Publish.

## Instance Generator — step 3, Cloudflare

| Control | Needs |
| --- | --- |
| «حفظ أسرار Google» (`instance.google.save`) | writing the Google client id and secret to the Worker's settings |
| «حفظ مفتاح Turnstile» (`instance.turnstile.save`) | writing the Turnstile secret key to the Worker's settings |

## Instance Generator — step 4, Deploy

| Control | Needs |
| --- | --- |
| «شغّل الإنشاء» and the five stage rows: scaffold, database, bucket, Worker, Pages | the generator itself: scaffold a project, create the D1 database, create the R2 bucket, deploy the Worker, deploy to Pages. The runner starts, walks to stage one and stops with the honest reason (`instance.pipeline.blocked`), which is a real failure of this machine, not a painted one |

## Instance Generator — step 5, Ready

| Control | Needs |
| --- | --- |
| «افحص كل حاجة» (`instance.setup.checkHealth`) | `health_check` |
| «إنشاء حساب المدير» (`instance.admin.create`) | creating the first administrator account in the deployed instance |
| «إعادة نشر الموقع» (`instance.redeploy.pages`) | the Pages deploy |
| «إعادة نشر الـWorker» (`instance.redeploy.worker`) | the Worker deploy |

Live and untouched by this list: «افتح الموقع المنشور» and «افتح المجلد» open a URL and a folder
through the platform, and «بدّل لوحة التحكم إلى هذا المشروع» moves the window's root and opens the
Dashboard.

## Dashboard

| Control | Needs |
| --- | --- |
| «افحص كل حاجة» (`health.check`) | `health_check`: the site, the Worker, the database, the repository link and the GitHub sign-in, and which one to fix first |
| «افحص بيانات الدخول» (`cred.check`) | `credential_health`: whether the saved GitHub and Cloudflare credentials are still accepted |

The Dashboard's quick-actions card is not drawn yet. When it is, its four tiles land here too:
regenerate manifests, run build, commit and push, deploy.

## Configure — Settings tab

Not in this list: the settings tab's three cards read and write the app's own settings through
`osler-core`. Nothing there is drawn-but-blocked.

## Instance Updater

GitHub core update: native checks the selected instance path and the chosen repository and
branch, shows the exact reviewed commit, and discards a plan when the folder or source changes.
The updater downloads only from the pinned commit and checks both the incoming and current
file hashes. A plan cannot be moved to another folder, even if its framework files match.
The separate Instances view also binds its review to the registered folder and repo/ref. Paths redirected by links fail closed. Saved copies contain only files that
existed before they were replaced; this is not an automatic rollback.

Native lists Tauri legacy snapshots and GitHub safety copies separately from native
local-recovery ledgers. The legacy list reads metadata and cannot prove a restore.

The native local-source flow compares the chosen source and instance without writes.
It reviews framework additions and replacements and the root `package.json` dependency
merge. Apply is a separate confirmation. Before touching reviewed files it checks a
manifest-backed recovery snapshot with exact before-bytes and absent-file records.
Rollback loads the snapshot after relaunch, rejects unrelated changes, previews file
restores/removals, and verifies the result. Empty directories created by the patch
are removed only when safe. Incomplete operations retain their snapshot and say
what was verified. Existing legacy snapshots are listed, not applied by this flow.
Packaged Windows GUI and macOS runtime verification remain separate gates.

## Prerequisites

Not in this list: the probes are real and are the same `osler_core::prereq` the Tauri window runs.
The Tauri view also installs what is missing on its own, once per session; the native window does
not install anything, so there is no blocked control, only a step that does not exist yet.

## Cloud services

The screen is built, all nine cards, both languages. Real: «فحص الصحة», which asks the deployed
Worker `/v1/health` through `osler_core::health` and shows the instance's own answer under the
button, «اعرض آخر عشر ثوانٍ», which runs the bounded `wrangler tail` capture in
`osler_core::worker_logs` on its own thread and paints what arrived, each line as one
left-to-right run, «حفظ رابط الـ Worker», which writes that one value into
`public/osler.config.json` through `osler_core::config_edit` and leaves every other byte of the
file as it was, and «احفظ الأصل وأعد نشر الـ Worker», which writes `APP_ORIGIN` and
`ALLOWED_ORIGIN` into the Worker's `wrangler.toml` through `osler_core::worker_origin` (same
in-place rule, the site's own address following in the config) and then starts the project's
`npm run deploy:worker` so the new origin takes effect,
the Google and Turnstile cards' save and disable
buttons, which write and delete those Worker secrets through `osler_core::secrets` (the name is
checked, and only an optional integration's secret can be deleted), and «ترقية إلى مسؤول» /
«تخفيض», which run one `UPDATE` through `osler_core::roles` after the username has been held to
the instance's own rule.

The native Cloud Services D1 card first checks the configured database ID and reads its
migration history through fixed SELECTs. It uses Worker-installed Wrangler 4.157.0, and
pins the Cloudflare account for both review and dispatch (explicit `account_id`, the account
setting in the environment, or one unambiguous account from Wrangler). Applying requires a separate explicit confirmation,
rechecks the identity and plan, and refuses if a fresh Time Travel bookmark cannot be saved.
The apply uses only the reviewed SQL files and verifies the migration journal afterward.
A stored bookmark or scratch rehearsal is not proof this database can be restored. A failed
or unverified dispatch may have applied some files. The shipped Tauri shortcut is unchanged. Run `python3 native-instance-manager/tests/wrangler-d1-loopback.py`
from the repository after installing Worker dependencies to test the actual CLI against a fake local API.

The Email card checks the HTTPS origin and the two local Worker config files. It does not
use credentials or deploy. Actual Gmail relay deployment now lives in `osler_core::email_relay`,
called by Tauri. The native deployment form, email enable/disable, and Resend are not wired yet.

## Run & Publish

The screen is built, four tabs, both languages. What is real on it: the Build tab builds, starts
and stops the project through the runner in `osler-core` (the same runner the Tauri app calls)
and streams the log; the Git tab reads the project's `.git` (origin, branch,
`git status --porcelain`) and stages, commits, pushes and pulls through the same functions the
Tauri app calls; the GitHub tab loads the account's repository list and pull-request list and
opens a pull request; and the whole Deploy tab runs through the core - the connection test, the
Pages deploy, the Worker deploy, the full-stack deploy, the GitHub Actions dispatch, deploy status
and stop, plus saving the Cloudflare settings into the sealed store.

What is still blocked:

| Tab | Control | Needs |
| --- | --- | --- |
| GitHub | «سجّل الدخول» / «اخرج» | `gh_sign_in`, `gh_sign_out`. The tab reads the saved sign-in state and the repository list, so the account is already there; what is missing is starting and ending that sign-in from this window |

The project's own npm scripts are wired too: `npm run deploy:pages` and `npm run deploy:worker`
sit in their own card on that tab, with the reference's note that they run npm and wrangler on
this computer and skip the dry run and the preflight.

## Migrations

The screen is built, both languages. Real: the databases the Worker declares, read from
`cloudflare/worker/wrangler.toml`, and the migration files counted from the directories it names.
«تحقق من الحالة» verifies the declared database and reads its migration history through
fixed SELECTs. It does not use Wrangler’s migrations-list command, which can initialize the
migration tracker table.
Each database card shows the newest local SQL file and lists its saved files newest first,
with file names, times and sizes. Empty and unreadable states are separate. This reads
metadata only, not SQL contents or whether any file can restore the database. The
Restore button stays visibly disabled for every saved SQL file.
The recorded version check selects the main `DB` binding and reads `app_version` in D1.
A failed query is unknown, not an unrecorded version. This does not read the deployed
code version, check content backups, or run the v1.1 upgrade.
The restore card can read an existing local rehearsal record and the undo card reads up to
five saved points, but neither can create a bookmark, run a rehearsal, or restore. Backup, Apply, and the rehearsal button stay visibly disabled until wired. The other
Cloudflare controls below remain disabled. The R2 card reads the saved bucket and index counts
only; it does not confirm any object currently exists in the bucket:

| Control | Needs |
| --- | --- |
| «خُد نسخة احتياطية» | `d1_backup` |
| Local SQL backup restore | `d1_restore` |
| «طبّق التغييرات المعلّقة» | `d1_apply_migrations` |
| «ارجع إلى هذه النقطة» / «احفظ نقطة ترجع لها» | `d1_restore_bookmark` / `d1_bookmark` |
| «حفظ» / «انسخ الـ bucket» / «امسح النسخ الأقدم» (cloud copies) | `r2_backup_set_bucket` / `r2_backup_upload` / `r2_backup_prune` |
| «اختبر أن الاسترجاع يعمل» | `d1_rehearse_restore` |

## Not built at all

Nothing is left as a stub: every one of the ten sidebar screens is built. What remains blocked is
the commands above.

## How a Tauri-side change gets checked (read this before touching tauri-admin)

`tauri-admin` cannot be compiled on the development box. `glib-sys` needs the GTK
development headers, so `cargo check --manifest-path tauri-admin/Cargo.toml` fails before it
reaches any of our code. Any change this app makes against `osler-core` - a moved function, a
changed signature, a dependency missing from its `Cargo.toml` - compiles nowhere until CI sees
it.

That is not hypothetical. Three batches of call-throughs (git reads, the D1 list, the runner)
shipped with `osler-core` never declared in `tauri-admin/Cargo.toml`; eleven uses of it were
unresolved, and the only reason it was caught is that CI ran and the admin jobs failed.

So the local proof is `crates/tauri-call-sites`: a crate that mirrors every `osler_core::`
call the Tauri app makes, with the same arguments and field names, and whose tests read
`tauri-admin/src` and fail if the app uses a call that is not mirrored, or if the manifest
stops depending on the core. Run it before pushing any Tauri-side change:

    cargo test --manifest-path crates/tauri-call-sites/Cargo.toml

It runs in CI too, in the admin job, before the app itself is built.
