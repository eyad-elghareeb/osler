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

## Not built at all

These screens are stubs that say so, in both languages. Each one is a set of commands from
`PARITY.md` section 14 that nothing in the native window calls yet.

| Screen | What it needs |
| --- | --- |
| Run & Publish | four tabs: build, git, GitHub, deploy |
| Migrations | D1 migration list, apply, rollback, backups, bookmarks, R2 copies |
