# Drawn but not wired

Every control in the native window that is on screen, can be pressed, and answers that the
command behind it lives in the Tauri backend. This is the list the shared-backend decision
unblocks: each row is a command that has to move into `osler-core` (or be exposed some other way)
before the control can do its work.

Two rules that keep this list honest:

- A control appears here only if it is drawn. A screen that is still a stub is listed in section
  "Not built at all" instead, because there is no control to press yet.
- When a control here becomes real, delete its row. This file is the one place that answers
  "what is still waiting on the backend?", so a stale row is worse than a missing one.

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

Not in this list: the update check and the plan are real. The Tauri view's patch half (check,
apply, rollback of an upstream patch) is not drawn yet, so it is not a row here.

## Prerequisites

Not in this list: the probes are real and are the same `osler_core::prereq` the Tauri window runs.
The Tauri view also installs what is missing on its own, once per session; the native window does
not install anything, so there is no blocked control, only a step that does not exist yet.

## Cloud services

The screen is built, all nine cards, both languages. Its buttons are drawn and each answers with
the command it needs:

| Control | Needs |
| --- | --- |
| «فحص الصحة» | `setup_check_health` |
| «اعرض آخر عشر ثوانٍ» | `worker_logs_capture` |
| «حفظ رابط الـ Worker» | `write_config` (the Worker URL is the one field this page writes today, and it does not write it yet) |
| «حفظ الأصل وإعادة نشر الـ Worker» | `update_worker_origin`, then `deploy_worker_cli` |
| «تطبيق ترحيلات D1» | `setup_apply_d1_migrations` |
| «حفظ بيانات Google» / «إيقاف تسجيل الدخول عبر Google» | `setup_write_secrets` / `setup_delete_secrets` |
| «تشغيل الحماية» / «إيقاف الحماية» (Turnstile) | `setup_write_secrets` / `setup_delete_secrets` |
| «ترقية إلى مسؤول» / «تخفيض» | `setup_promote_admin` / `setup_demote_admin` |
| «نشر مرحّل Gmail» | `update_worker_origin`, then `deploy_worker_cli` |

## Run & Publish

The screen is built, four tabs, both languages. What is real on it: the Build tab builds, starts
and stops the project through the runner in `osler-core` (the same runner the Tauri app calls)
and streams the log, the Git tab reads the project's `.git` (origin, branch,
`git status --porcelain`) and stages, commits, pushes and pulls through the same
functions the Tauri app calls, the GitHub tab loads the account's repository list,
and the preview address opens in the browser. Everything else answers
with its command:

| Tab | Control | Needs |
| --- | --- | --- |
| Build | «ابنِ الموقع» / «شغّل الموقع» / «إيقاف» / «امسح السجل» | done: `osler_core::runner` (`run_build`, `run_start`, `stop_runner`, `runner_status` call through it) |
| Git | «حدّث الحالة» / «أضف كل التغييرات» / «احفظ نسخة» / «أرسل إلى GitHub» / «هات أحدث نسخة» | done: `osler_core::git` (`git_status`, `git_add`, `git_commit`, `git_push`, `git_pull` call through it) |
| GitHub | «سجّل الدخول» / «اخرج» / «المستودعات» / «طلبات الدمج» / «افتح طلب دمج» | `gh_sign_in`, `gh_sign_out`, `gh_list_user_repos`, `gh_list_prs`, `gh_create_pr` |
| Deploy | «حفظ» / «اختبر الاتصال» / «انشر Pages» / «انشر الـ Worker» / «انشر المنظومة كاملة» / «شغّل النشر على GitHub Actions» / «حالة النشر» / «أوقف النشر» | `set_deploy_config`, `test_deploy_connection`, `deploy_pages_cli`, `deploy_worker_cli`, `deploy_cloudflare_full_stack`, `gh_dispatch_deploy`, `deploy_status`, `stop_runner` |

## Migrations

The screen is built, both languages. Real: the databases the Worker declares, read from
`cloudflare/worker/wrangler.toml`, and the migration files counted from the directories it names.
Everything that reaches Cloudflare answers with its command:

| Control | Needs |
| --- | --- |
| «تحقق من الحالة» | `d1_migration_status` |
| «خُد نسخة احتياطية» | `d1_backup` |
| «طبّق التغييرات المعلّقة» | `d1_apply_migrations` |
| «ارجع إلى هذه النقطة» / «احفظ نقطة ترجع لها» | `d1_undo_points` / `d1_bookmark` |
| «حفظ» / «انسخ الـ bucket» / «امسح النسخ الأقدم» (cloud copies) | `r2_backup_set_bucket` / `r2_backup_upload` / `r2_backup_prune` |
| «اختبر إن الاسترجاع يعمل» / «اختبر إن الاسترجاع يعمل» (proof) | `d1_restore_proof` / `d1_rehearse_restore` |

## Not built at all

Nothing is left as a stub: every one of the ten sidebar screens is built. What remains blocked is
the commands above, and the shared-backend decision that moves them into `osler-core`.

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
