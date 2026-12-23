# Native Instance Manager: parity checklist against the Tauri one

> **Historical.** This describes the Tauri app that 0.6.0 removed. It is kept as the record of the audit that justified the removal, not as a guide to the code that exists now; for that, see [`docs/desktop-app.md`](../docs/desktop-app.md).

Source of truth: `osler` at commit `acfdc61`, folder `tauri-admin/`, read on 16 Dec 2026.
Everything below is read from that code, not from memory. Line and item counts are from the
files named.

The point of this document: turn "1:1 with the Tauri Instance Manager" into a counted list, so
progress can be measured and nothing quietly gets dropped.

---

## 1. What the thing actually is

- One window, `tauri.conf.json`: title "Osler Instance Manager", 1440x900, min 960x640,
  `decorations: false` (custom title bar drawn in HTML), resizable.
- Entry page `frontend/instance-manager.html`, same JS bundle as the admin app. It sets
  `window.__oslerForcedMode = "instance-manager"`, and `main.js` therefore always boots to the
  `instance` route (the generator), not to the dashboard.
- 16 routes are registered in `main.js`; 10 are in the sidebar. The other six are reached by
  navigation from inside the window, so they are part of parity:
  `dashboard` (Instances → Open), `wizard` (Dashboard → Run wizard), `git` (first-run panel),
  `start`, `run-publish` and `configure` are tab hosts for the views listed below.
- Size: 134 IPC commands registered in `main.rs` (134 `#[tauri::command]` declarations across
  the modules, no duplicates); 116 of them invoked from the frontend, from 209 `invoke` call
  sites, plus three plugin commands (dialog open, dialog save, window is_maximized); 173 buttons, 48 inputs/selects/textareas, 22 `confirm()`
  gates, 251 `toast()` call sites; 1,281 i18n keys defined (English and Arabic, same key set)
  and 1,011 distinct keys referenced by the views.
- Code read for this: about 15,700 lines of Rust and 10,500 lines of frontend JS, plus a
  2,776 line dictionary. The views reference 1,011 distinct keys, 7 of them dynamic prefixes;
  274 keys belong to the admin app's other screens.

Counted inventory by screen:

| Screen (route) | File | Buttons | Inputs | Invoke sites | Distinct commands | Confirms | i18n keys |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Instances (`instances`) | views/instances.js | 12 | 2 | 10 | 9 | 3 | 51 |
| Instance Generator (`instance`) | views/instance.js | 37 | 17 | 35 | 18 | 0 | 165 |
| Instance Updater (`instance-updater`) | views/instance-updater.js | 5 | 2 | 7 | 6 | 1 | 37 |
| Configure → Config editor | views/config.js | 15 | 5 | 3 | 2 | 0 | 112 |
| Configure → Settings | views/settings.js | 6 | 0 | 4 | 3 | 0 | 49 |
| Cloud services | views/cloud-services.js | 16 | 3 | 26 | 18 | 3 | 139 |
| Run & Publish → Build | views/build.js | 8 | 1 | 5 | 5 | 1 | 20 |
| Run & Publish → Git | views/git.js | 7 | 1 | 7 | 6 | 2 | 37 |
| Run & Publish → GitHub | views/github.js | 22 | 4 | 31 | 21 | 1 | 106 |
| Run & Publish → Deploy | views/deploy.js | 15 | 6 | 28 | 17 | 2 | 78 |
| Content | views/content.js | 2 | 1 | 4 | 2 | 0 | 32 |
| Migrations | views/migrations.js | 15 | 4 | 24 | 21 | 9 | 97 |
| Prerequisites (`prereq`) | views/prereq.js | 0 | 0 | 3 | 2 | 0 | 17 |
| Admin Console (`admin`) | views/admin.js | 2 | 1 | 2 | 2 | 0 | 12 |
| Dashboard | views/dashboard.js | 3 | 0 | 6 | 5 | 0 | 32 |
| Setup Wizard (`wizard`) | views/wizard.js | 5 | 1 | 5 | 4 | 0 | 42 |
| Shell (title bar, nav, router) | main.js, upstream.js | 0 | 0 | 9 | 5 | 0 | 20 |

---

## 2. Window chrome (shared by every screen)

Must exist before any screen means anything:

1. Custom title bar, draggable, no OS decorations:
   - brand button, goes to the `instance` route;
   - project pill: shows the last path segment of the open root, or "Pick project root…".
     Click opens a folder dialog, calls `set_project_root`, saves the root to
     `localStorage["osler-admin-project-root"]`, refreshes project state, toasts
     "connected", then navigates to `instance`;
   - language toggle (EN / ع): persists `osler-admin-lang`, flips `<html lang dir>` and an
     `osler-ar` class, re-renders the sidebar;
   - theme toggle (dark/light): persists `osler-admin-theme`, swaps sun/moon icon;
   - window controls: minimize, toggle maximize (icon swaps to restore), close.
2. Sidebar, 10 items in this order: Admin Console, Instances, Instance Generator, Instance
   Updater, Configure, Cloud services, Run & Publish, Content, Migrations, Prerequisites.
   Active item highlighted. Footer: GitHub link, version text.
3. Version: static text is only a fallback; `version` command overwrites it.
4. Toast stack: info / success / error / warning, default 3.5 s, auto-dismiss.
5. Boot sequence: fetch version, fetch `project_state`, restore saved root (call
   `set_project_root`; on failure drop the saved value), start the upstream check in the
   background, navigate to `instance`.
6. Router: a navigation generation counter discards the output of a handler that finishes
   after the user already moved on; each navigation renders into its own container; a handler
   that throws renders a red "View Render Error" card instead of a blank page.
7. Project guards, used by every screen that needs an instance:
   - no root: toast "pick a project first";
   - root but no `public/osler.config.json`: 12 second error toast "this is not an instance".
8. One date format everywhere (`formatWhen`): `en-US`, or `ar-EG-u-nu-latn` in Arabic
   (Western digits, 12 hour clock with localized am/pm). Input is epoch seconds.
9. Error text mapping: backend sentences beginning "Could not reach GitHub", "Not signed in to
   GitHub", "GitHub refused to start the workflow", "The signed-in GitHub account is not
   allowed to change" are re-said in the window's language. Any other error is shown verbatim.
10. Deploy pre-flight: `missingDeploySettings()` names the missing settings before a dispatch:
    `CLOUDFLARE_API_TOKEN`, `CF_ACCOUNT_ID`, plus `CF_PAGES_PROJECT` and
    `ALLOW_PRODUCTION_DEPLOY` for a real deploy.
11. GitHub run state mapping: `run.status.*` / `run.conclusion.*` keys, unknown enums shown raw.
12. Prerequisite detail lines are rebuilt in the frontend (`prereqDetail`) so Arabic reads as
    Arabic even though Rust builds the English line.

---

## 3. Instances (`views/instances.js`)

The list of instances on this machine. Survives restart.

Toolbar:
- Add folder: folder dialog, `instances_add`, toast, reload. Errors from Rust: not a folder /
  does not look like an Osler instance (needs `package.json` and `public/osler.config.json`) /
  already in the list.
- New instance: navigates to `instance`.
- Refresh: `instances_list` again.
- Update on GitHub (primary): disabled with a visible reason when no row has a repo
  ("link a repository first"), never a toast after the click. Acts on the first row whose
  upstream badge says behind, else the first linked row. Confirm dialog naming repo and
  instance. Then `gh_dispatch_update {owner, repo, gitRef, upstream: null, branch}`.
- Advanced (collapsed `<details>`): "Update from main (this computer)" with a warning line.
  Flow: `instances_plan_updates` → plan panel (per instance: name + state text) → if any
  behind, "Update these N" → confirm → `instances_update_all` → re-render plan + reload.
  A plan is discarded when the panel closes, so a stale plan cannot be applied.

Row fields: name, state chip (Ready/Broken from `exists && isInstance`), upstream badge
(`behind N`, clickable, acts like Update on GitHub for that row, needs a repo), core version
(first 7 chars), full path, repo input (`owner/name`), branch input (default `main`),
Save link button (`instances_set_repo`), "linked to repo@branch" line, Open, Remove.

States rendered: `current`, `behind {changed, added}`, `blocked {why}`, `updated {changed,
added}`, `failed {why}`, `missing`.

Empty list: first-run panel with three numbered steps (Create new, Add existing, Connect Git),
each with a button, plus a "you can skip any of these" line. With no rows the update buttons
are hidden.

Footer line: default root for a new instance, from `instances_default_root`
(`$HOME/Osler Instances`).

Open: `set_project_root` → refresh project state → toast → navigate to `dashboard`.
Remove: confirm naming name and path → `instances_remove`. Never touches the folder.

Side effects: registry file `instances.json` in the app config dir; `instances_update_all`
writes framework files into each behind instance; the GitHub path only dispatches a workflow.

---

## 4. Instance Generator (`views/instance.js`)

Five steps with a step bar: Prerequisites, Identity, Cloud, Deploy, Ready.

Step 1, Prerequisites: `check_prerequisites`, one row per item (node, git, wrangler,
cloudflare_auth) with version, required version, satisfied flag, fixable flag; "Recheck",
"Install all", per-row Fix (`install_prerequisite {name}`), download links, Cloudflare
sign-up link, Cloudflare login. Warning banner if anything is missing.

Step 2, Identity. Fields: target directory + Browse; site name; short name; tagline;
organisation; support email; site URL; GitHub repo (optional, `owner/name`); engines
(multi-select); theme; language; include sample content (toggle). Validation toasts:
no directory, no name, no engines.

Step 3, Cloud. Full-stack toggle (or local-only). Fields: project name, worker name, D1 name,
R2 bucket name (all auto-slugged from the site name), allowed origin, Turnstile site key,
Google client id + secret, email relay (Gmail address, app password, from name, binding).
R2 verify button (`check_r2_access`), Workers and R2 dashboard links, "names are filled for
you" hint. Validation toasts: cloud name, origin.

Step 4, Deploy pipeline, in this order, each step logging into an on-screen log:
1. `generate_instance {opts}` (writes the whole instance tree)
2. `install_project_dependencies {targetDir}` (npm install; "dependencies present" shortcut)
3. `deploy_cloudflare_full_stack {targetDir, origin, project, workerUrl, workerName, d1, r2}`
4. `build_project {targetDir}` and `deploy_status` polling
5. `setup_write_secrets` (Google), `deploy_email_worker`, `setup_check_health`,
   `setup_set_turnstile`, `setup_create_admin`
6. `set_project_root`, `read_config`, open the site, open the folder, redeploy Pages / Worker
Controls: Retry deploy, Edit setup (back to step 3), View Actions (opens the run on GitHub),
Redeploy Pages (`deploy_pages_cli`), Redeploy Worker (`deploy_worker_cli`).
Failure states: generation failed, dependencies failed, build failed, stack failed, worker URL
missing, email relay failed, unknown failure. Each is its own log line and toast.

Step 5, Ready: health check, Google secrets save, Turnstile save, first admin creation
(username, display name, email, password with a rule line), quick actions (open site, open
folder, switch project, redeploy Pages, redeploy Worker).

Side effects: creates a directory tree; npm install; wrangler deploys; Worker secrets; D1 admin
rows created through the deployed Worker's own API; possibly an email relay Worker.

---

## 5. Instance Updater (`views/instance-updater.js`)

Two independent paths, on purpose.

A. Update from GitHub (works for a shipped install with no source tree):
- Fields: repo (`owner/name`, default `eyad-elghareeb/osler`), branch (default `main`).
- Check: `plan_core_update {targetPath, repo, branch}`. Outcomes: blocker (shown, Apply
  disabled), up to date (with short sha), found (count + short sha, Apply enabled).
- Apply: `apply_core_update`. Outcomes: already current (sha), done (count + backup dir),
  partial (`failed` count, warning toast, never shown as clean).
- A note states which paths are preserved: content, config, wrangler bindings, secrets, `.git`.

B. Update from a local source checkout (developer path; fails on a shipped install with
"Could not locate main Osler source directory"):
- Target directory input + Browse (runs the check on pick).
- Check: `check_instance_update {targetPath}` → report: `hasUpdates`, file list with
  `added`/`modified` status, `changedCount`, `addedCount`, `preservedPaths[]` with reason
  codes.
- Apply: `apply_instance_patch` (takes a pre-update backup first).
- Backups: `list_instance_backups` (id, timestamp, file count, formatted date), rollback with
  confirm (`rollback_instance_patch {backupId, targetPath}`).
- Empty state and error state are distinct cards; a failed check keeps the reason and a hint.

Side effects: writes framework files into the target instance, never into `public/osler-content`
or secrets; creates timestamped backups; rollback restores a backup.

---

## 6. Configure (`views/configure.js` = two tabs)

### 6a. Config editor (`views/config.js`), 8 inner tabs

Site: name, short name, tagline, GitHub repo, organisation, support email, site URL (each with
a help line). Engines: enable/disable per engine, per-engine override label, singular, colour,
icon. Themes: dark/light default, custom themes with name, variant, primary, background,
foreground, accent, border, destructive, add and delete. Defaults: default view, UI language,
content filter, quiz count, seconds per question, tutor mode, shuffle, AI model, AI enabled,
AI temperature, sync method, sync room. Cloud: enabled, API URL, Turnstile, sync qbank /
flashcards / content. Email: enabled, relay hint. Curriculum: course id, course name,
lectures (id, name, subject, date), links (kind, url, uid, title), todos; add course, add
lecture, add link, add todo. Raw: the whole JSON.

Behaviours: dirty tracking and a save bar (`write_config`), reset to last read, an unreadable
config blocks saving with its own message, `config.wizard.done/pendingPlain/schema` strip
showing which wizard steps are still pending.

### 6b. Settings (`views/settings.js`)

Language (English / Arabic, with an RTL note), theme (dark/light), project root (show and
change), diagnostics (save via a save dialog, `save_diagnostics`, with a privacy note), about
(running version, `update_check`, then download the platform asset with `app_update_install`).
The about card has distinct refusal states, each with its own string: no digest, no size, size
mismatch, digest mismatch, no asset for this platform, no release, file missing, downloaded but
not opened, downloaded archive/package/AppImage/installer.

---

## 7. Cloud services (`views/cloud-services.js`), five groups

Alive: Worker URL + Check (`setup_check_health`), ok/failed states, "missing" when no config.

Where: API URL (saved through `write_config`), Worker origin (saved, then redeployed:
`update_worker_origin` + `deploy_worker_cli`), worker/project/D1 names shown. Partial failure
states: origin saved but redeploy failed, origin not saved.

Who: Google sign-in (client id, client secret, callback address shown, save via
`setup_write_secrets`, disable with confirm via `setup_delete_secrets`); Turnstile (site key,
secret, save via `write_config` + `setup_set_turnstile`, disable); Administrators (list via
`setup_list_admins`, promote via `setup_promote_admin`, demote with confirm via
`setup_demote_admin`); Database (D1 name, apply migrations via `setup_apply_d1_migrations`);
Exams database (status via `setup_exams_status`, provision via `setup_provision_exams_db`,
migrate via `setup_apply_exams_migrations`, each with its own error strings: no binding, no id,
unreadable block).

Email: Gmail address, app password, from name, binding, Resend key, "deploy relay"
(`deploy_email_worker` with the full setup payload), disable with confirm (`disable_email`),
and a warning state when the relay is disabled.

Logs: capture 10 seconds of Worker logs (`worker_logs_capture {seconds: 10}`), show count and
lines, empty state.

---

## 8. Run & Publish (`views/run-publish.js` = four tabs)

### 8a. Build (`views/build.js`)
Run build (`run_build`), run start (`run_start`), stop (`stop_runner`), poll `runner_status`,
status pill (idle/running/stopped/done/failed), log tab with streamed lines, preview tab with
"open in browser" (`open_external`), clear logs with confirm.

### 8b. Git (`views/git.js`)
Remote and branch display (or "not set"), status list with per-file stage buttons (`git_add
{paths}`), stage all (`git_add {paths: ["public/osler-content"]}`), commit message with default
text (`git_commit`), push with confirm (`git_push`), pull (`git_pull`), clean/dirty/empty
states, "start content session" hand-off to the GitHub tab.

### 8c. GitHub (`views/github.js`)
Sign-in card: OAuth client id + secret config (`gh_get_oauth_config` / `gh_set_oauth_config`),
Sign in (`gh_sign_in`, opens the browser, then polls `gh_auth_status`), pending state, sign out
(`gh_sign_out`), user card with avatar and token source.
Tabs: Repos (filter, list, clone to a directory (`git_clone` + `set_project_root`), open in
browser); Clone (url, target, picker, result card); Fork (`gh_fork_repo`, pending, done);
Pull requests (`gh_list_prs`, merge with method merge/squash/rebase and optional message, close
with confirm); Content session (branch name, PR title/body, three steps: create branch
`git_create_branch`, commit `git_commit`, push `git_push_branch`, open PR `gh_create_pr`;
on a 403 it auto-forks, adds a `fork` remote `git_add_remote`, pushes there
`git_push_branch {remote: "fork"}` and reports "forked and pushed").

### 8d. Deploy (`views/deploy.js`)
Four provider cards (Vercel, GitHub Pages, Cloudflare Pages, Netlify): fields per provider,
Save (`set_deploy_config`), Test (`test_deploy_connection`), Clear with confirm
(`clear_deploy_provider`), Deploy now (`deploy`, optional skip build), connected/not connected
state, token help link.
Deploy console: polling `deploy_status`, streamed log lines, stop (`deploy_stop`), result URL,
success/failure toasts.
Actions card (the GitHub path): target repo parsed from the git remote or the instance link
(`instances_repo`), ref, dry run vs real deploy with confirm, dispatch (`gh_dispatch_deploy`),
run status with jobs and steps (`gh_deploy_run_status`), refusal explanations (branch refused
by the production environment policy `gh_environment_policy`, missing settings), "no steps"
case, open run on GitHub.
Setup settings card: which of the four settings are set (`gh_deploy_setup_state`), set a repo
variable (`gh_set_repo_variable`), an environment variable (`gh_set_env_variable`), the
Cloudflare token as an environment secret (`gh_set_env_secret`, sealed client side, never
returned), scopes explanation.
Local CLI buttons: Pages (`deploy_pages_cli`, `npm run deploy:pages`), Worker (`deploy_worker_cli`,
`npm run deploy:worker`), in their own card under the settings card, with the reference's note
about what they need on this computer.

---

## 9. Content (`views/content.js`)

Read-only report: pack and item totals per type (qbank, flashcard, osce, videos, library),
per-pack cards (title, path, count, tags, missing files, modified date), problems card
(bad manifest, missing pack, missing file, empty pack, duplicate uid) with a warning border,
search filter across title/uid/tags, refresh, glossary lines for "uid" and "manifest".
A pre-import check card: pick a JSON file (`load_file`), validate it in the frontend against
the current report, list what an import would create and every problem code
(`not-a-pack`, `empty-file`, `too-many-packs`, `pack-not-an-object`, `uid-missing`, `uid-shape`,
`uid-twice-in-file`, `uid-already-on-site`, `title-missing`, `type-missing`, `type-unknown`,
`items-missing`, `items-empty`, `items-too-many`), and state that nothing was written.

---

## 10. Migrations (`views/migrations.js`)

Per database card (`d1_targets`): migration status (`d1_migration_status`, applied/pending),
Check, Backup (`d1_backup`), Apply (`d1_apply_migrations`, refused without a usable backup).
Undo points across databases (`d1_undo_points {limit: 5}`): database, bookmark, when, label.
Bookmarks per database (`d1_bookmarks`), take one now (`d1_bookmark`), restore to a bookmark
with confirm (`d1_restore_bookmark`), plus a force path after a stale warning.
Restore proof gate: `d1_restore_proof` (fresh/expired/none), rehearse on a scratch database
(`d1_rehearse_restore`, reports a scratch database left behind), the restore button is blocked
with "proof needed" until the proof is fresh.
Local backups (`d1_backups`): name, when, restore with confirm (`d1_restore`), force after a
stale warning.
GitHub migration run: repo + branch, pre-flight refusal checks (missing repo, missing branch,
environment policy, missing settings), plan (dry run) vs apply with confirm
(`gh_dispatch_migration`), run status with jobs (`gh_migration_run_status`), the bookmark the
run published, and "record this bookmark" (`d1_record_bookmark`).
R2 cloud backups: status (`r2_backup_status`), bucket name (`r2_backup_set_bucket`), upload one
backup (`r2_backup_upload`), prune keeping N with confirm (`r2_backup_prune`), count line,
empty and not-configured states.

This is the screen with the most destructive actions: 9 confirms, and three different safety
mechanisms (backup-before-apply, restore proof, stale/force).

---

## 11. Prerequisites (`views/prereq.js`)

Report banner (all ready / some missing), one card per item with badge, label, detail line,
version, Fix button when fixable (`install_prerequisite`), Refresh.
Auto-install on first visit per session: installs missing `node`, `git`, `wrangler`
automatically, one line per item, success/failure per item, one re-check, never loops
(`autoRan` flag). The Cloudflare login is deliberately not auto-run because it needs a browser
approval.

---

## 12. Admin Console (`views/admin.js`)

Field: instance web address, remembered locally. Button: Open admin console
(`open_admin_window {base, path}`), which opens a separate top-level window with no access to
this app's privileges. Hint that the sign-in happens inside that window and the password is
never stored here. Missing URL and failure states.

---

## 13. Dashboard (`views/dashboard.js`) and Wizard (`views/wizard.js`)

Dashboard (reached from Instances → Open): stat tiles (files, packs, branch, remote), health
card (`health_check`, overall status, first problem highlighted), credentials card
(`credential_health`, GitHub and Cloudflare states), and a "run the wizard" call to action when
the config is missing.

Wizard (reached from the Dashboard card): the reference's 7 steps (Site, Repo, OAuth,
Engines, Theme, Language, Review) became a guided 4 — what's your school called (the
Repo and OAuth fields folded under "Advanced", defaults filled), how should it look
(theme, language and engines together), is this computer ready (the real prerequisite
probes; an unready computer never blocks saving), review and start. Every field is
validated as it is typed with a plain-language sentence, a step with a problem cannot
be left forwards, and the review lists each problem with a way back to its step.
Saving writes `public/osler.config.json` only; publishing from the wizard is not
connected and the review step says so, pointing at Run & Publish. The review still
lists what is turned off.

---

## 14. Backend command inventory (134 commands)

Grouped by module. `S` marks commands with a side effect outside memory.

Project and shell: `ping`, `version`, `set_project_root`, `project_state`, `content_report`
(read only), `update_check`, `app_update_install` (S: downloads, verifies a digest, opens the
installer), `open_external`, `open_admin_window` (S: opens a window).

Content files (all S, under `public/osler-content/`, all path-traversal guarded):
`list_files`, `load_file`, `save_file`, `create_file` (seeds `{"questions":[]}` style skeletons
per known filename), `create_folder`, `delete_path`, `move_path`, `rename_path`.

Build and run: `run_build`, `run_start`, `stop_runner`, `runner_status`,
`install_project_dependencies` (S: npm install).

Git (all S): `git_status`, `git_add`, `git_commit`, `git_push`, `git_pull`, `git_remote`,
`git_repo_identity`, `git_create_branch`, `git_checkout`, `git_push_branch`, `git_list_branches`,
`git_current_branch`, `git_add_remote`, `git_fetch_remote`, `git_clone`.

GitHub (network; the writes are S): `gh_get_oauth_config`, `gh_set_oauth_config`, `gh_sign_in`
(S: loopback callback server, browser), `gh_sign_out` (S: deletes token files), `gh_auth_status`,
`gh_list_user_repos`, `gh_get_repo_info`, `gh_fork_repo` (S), `gh_create_pr` (S), `gh_list_prs`,
`gh_merge_pr` (S), `gh_close_pr` (S), `gh_dispatch_deploy` (S), `gh_deploy_run_status`,
`gh_deploy_setup_state`, `gh_set_repo_variable` (S), `gh_set_env_variable` (S),
`gh_set_env_secret` (S), `gh_dispatch_update` (S), `gh_update_run_status`,
`gh_environment_policy`, `gh_dispatch_migration` (S), `gh_migration_run_status`.

Instances: `instances_list`, `instances_add` (S: registry), `instances_remove` (S: registry),
`instances_set_repo` (S: registry), `instances_repo`, `instances_default_root`,
`instances_plan_updates` (read), `instances_update_all` (S: writes framework files),
`instances_upstream_status` (network read).

Updaters: `check_instance_update`, `apply_instance_patch` (S: backup + writes),
`rollback_instance_patch` (S: restore), `list_instance_backups`, `plan_core_update` (read),
`apply_core_update` (S: backup + writes), `instance_core_version`.

Config: `read_config`, `write_config` (S), `config_exists`, `generate_instance` (S: creates a
whole instance tree).

Deploy: `get_deploy_config`, `set_deploy_config` (S), `clear_deploy_provider` (S),
`test_deploy_connection`, `deploy` (S), `deploy_status`, `deploy_stop`, `clear_deploy_logs`,
`build_project` (S: npm), `deploy_pages_cli` (S: npm), `deploy_worker_cli` (S: npm),
`deploy_cloudflare_full_stack` (S).

D1 and R2: `d1_targets`, `d1_migration_status`, `d1_backup` (S), `d1_backups`,
`d1_apply_migrations` (S, requires a backup), `d1_bookmark`, `d1_bookmarks`, `d1_undo_points`,
`d1_restore` (S, exports first), `d1_restore_bookmark` (S), `d1_restore_proof`,
`d1_rehearse_restore` (S: creates and deletes a scratch database), `d1_record_bookmark` (S),
`r2_backup_status`, `r2_backup_set_bucket` (S), `r2_backup_upload` (S), `r2_backup_prune` (S).

Prerequisites: `check_prerequisites`, `install_prerequisite` (S: installs software),
`check_r2_access`.

Post-deploy setup: `setup_generate_secret`, `setup_write_secrets` (S), `setup_delete_secrets`
(S), `setup_set_turnstile` (S), `setup_promote_admin` (S), `setup_demote_admin` (S),
`setup_create_admin` (S), `setup_list_admins`, `setup_apply_d1_migrations` (S),
`setup_exams_status`, `setup_provision_exams_db` (S), `setup_apply_exams_migrations` (S),
`setup_check_health`, `update_worker_origin` (S), `disable_email` (S), `deploy_email_worker`
(S).

Health and diagnostics: `health_check` (read only), `credential_health` (read only),
`save_diagnostics` (S: writes where the user picked), `worker_logs_capture`,
`cf_limits_prepare`, `cf_limits_connect` (S).

---

## 15. Error paths that must be reproduced, not approximated

- No project root: "No project root selected. Pick a folder first."
- Path escapes: "Path escapes project root" / "Path escapes content root" (the native side
  needs the same normalise-`..`-then-compare guard, not a string prefix test).
- Not a directory: "Not a valid directory".
- Already exists / not found / destination exists on every file operation.
- Not an instance: `instances_add` refuses a folder without `package.json` and
  `public/osler.config.json`, and every screen then refuses with the "not an instance" toast.
- Config missing: "Config file not found. Run the first-time wizard to create one."
- GitHub: unreachable, not signed in, workflow refused, settings refused, branch refused by the
  production environment policy, missing settings (named individually), a run that failed with
  no steps at all.
- Wrangler: not signed in, D1 migrations unreadable, R2 not enabled, token without the R2
  scope, secret refused, secret saved but redeploy failed.
- Updater: partial application must be reported as partial, never as success.
- D1: restore refused without a fresh proof; restore of a stale backup needs an explicit force;
  scratch database left behind is reported with the dashboard link.

---

## 16. Two early decisions

### Arabic in egui

Measured on this machine, not read from docs: a probe crate that lays out Arabic with epaint
0.38 and rasterises the result. Details and the image are in `REUSE-AND-ARABIC.md`, Part 2.

Short version: stock egui 0.38 shapes Arabic correctly (harfrust, joining and ligatures, one
run per font face) but lays the runs out left to right in logical order, so an Arabic sentence
reads backwards: the first word lands on the left. The fix needs two things together, which is
what fastframe documents: patch egui to `crmne/egui` branch `apps-0.38` (it gives one glyph per
char, each glyph's byte offset, per-run shaping direction, and rtl-aware hit-testing), and set
`FASTFRAME_EGUI_BIDI = "1"` so fastframe-ui's `bidi::reorder` actually moves the runs into
visual order. Every fastframe-ui label already goes through it, and `bidi::layout_field` is the
layouter for text fields.

### Long operations and progress

Nothing long may run on the UI thread. eframe gives the frame thread an `egui::Context`;
fastframe-shell wraps it in a `Waker` with `wake()` and `wake_after(delay)`
(`crates/fastframe-shell/src/lib.rs`), which is exactly the "worker finished, redraw now"
signal, and it also runs a stall detector that warns when the frame thread blocks.

Shape for every long action, mirroring the Tauri app's state model but pushing instead of
polling:
- one `Job` struct per action: id, kind, status (idle/running/ok/failed/cancelled), started,
  ended, exit code, log lines, result payload;
- the action runs on a `std::thread` (or a small bounded pool: at most one build, one deploy,
  one npm at a time, same as the Tauri app's single shared runner slot);
- progress goes over `std::sync::mpsc` (or `crossbeam_channel`) to the UI, which drains it at
  the top of every frame;
- the worker calls `Waker::wake()` after each batch of lines, so the UI repaints immediately
  without a busy loop;
- cancellation is an `Arc<AtomicBool>` plus killing the child process tree (npm and wrangler
  spawn children, so the process group matters on Windows too);
- the screens keep the same states the Tauri app shows: idle, running, stopped, done, failed,
  with the same log line shape (`stream`: stdout/stderr/exit, `text`, `ts`).

The Tauri app's own IPC is asynchronous but its views poll (`runner_status`, `deploy_status`,
`gh_*_run_status`). Pushing removes that polling, which is a deliberate improvement, not a
parity break: the same states are shown, just delivered instead of asked for.

---

## 17. Ordering, so parity is countable

Each rung is "screen exists and behaves" before the next starts:

1. Chrome: window, title bar, sidebar, toasts, project root, guards, theme, language, router.
2. Read-only screens: Instances list, Content, Prerequisites, Dashboard (health, credentials),
   config read, `version`, `project_state`.
3. Local mutations: add/remove/link instance, config write, updater check/apply/rollback
   (file writes plus backups).
4. Local processes: build/start/stop with streamed logs, npm install, git status/add/commit/
   push/pull/clone.
5. Network reads: GitHub auth status, repo list, PRs, upstream status, app update check, worker
   health, worker logs.
6. Network writes and workflows: dispatch deploy/update/migration, merge/close PR, fork,
   settings and secrets, D1 migrations, backups, restores, R2, wrangler deploys, email relay.
7. Hardest two, last: GitHub OAuth sign-in (browser plus a loopback callback listener, or a
   device flow) and app self-update (download, digest check, run the installer).

---

## 18. Open questions for him

1. Arabic: patch egui to the fork fastframe documents, or ship the native window English only
   until egui#8577 lands? This decides every layout.
2. Sign-in: keep the browser plus loopback flow, or move to a device code flow, which suits a
   native app better and needs no local port?
3. Scope: 1:1 across all 16 routes (which is what the window actually contains, including Run
   and Publish and the full config editor), or the four he named first (Instances, Instance
   Generator, Instance Updater, and whatever he called the fourth) with the rest as stubs that
   say so?
4. Platform: Windows first, or Windows and Linux from the start? The Tauri app ships both, and
   egui behaves differently enough on Wayland that it is worth deciding early.

---

## 19. Deliberate differences from the reference

Each of these is a place where the native window does not copy the reference, and why. Nothing
here is a mistake to be tidied away later without reading the reason first.

1. **The compass on «إكمال الإعداد».** The reference puts a compass before that heading. Neither
   bundled emoji face (Noto Emoji, egui's emoji icon face) has that codepoint, so it paints as an
   empty box on a machine with no system emoji font. It is left out and the heading is plain: a
   missing glyph is better than a box. Every other emoji in the wizard draws, because both faces
   are now in the font chain as companions.
2. **The Dashboard's stat tiles have no icons.** The reference draws a 20px SVG in the top corner
   of each tile. egui has no SVG, and the rasteriser the sidebar icons came from is not in the
   tree any more, so the tiles are label and value only until those four paths are rasterised.
3. **The Dashboard's two checks answer honestly.** `health_check` and `credential_health` are
   Tauri-side commands with no equivalent in `osler-core`. The buttons are drawn, and pressing one
   says the check is not wired here yet and that nothing was asked and nothing changed. The
   reference's result rows are not painted at all rather than faked.
4. **The pack count counts packs.** The reference's `countPacks` sums files, because it tests an
   `item.files` key `list_files` has never returned. Here a pack is a folder that holds files and
   no folders, which is what the label says.
5. **«تبديل المشروع» sits in the quick-actions row**, at the end of it, rather than inside the ready
   card. Same action: the window's root moves to the folder the wizard describes and the dashboard
   opens on it.
6. **The Dashboard's quick-actions card is not built yet.** Its four tiles (regenerate manifests,
   run build, commit and push, deploy) are all Tauri-side commands.
7. **Run & Publish's preview panel is an open-in-browser action.** The reference draws the running
   site in an iframe beside the log. A native window has no embedded browser, and embedding one
   would put a webview back in the app this window exists to remove. The address field and a button
   that opens it in the real browser do the same job, and the card says so in both languages.
8. **The Cloudflare API token is never drawn.** The reference renders it in a password field on the
   Deploy tab. Here the card says only whether a token is saved, because a field that renders a
   stored secret is one screenshot away from a leak; the app writes the token, this window does not
   need to show it.
9. **Run & Publish's Stop is disabled unless something is running.** The reference's `stop_runner`
   button is always enabled and silently does nothing when idle. A Stop that cannot stop teaches
   the user the button is broken, so this one says it is unavailable.
10. **Migrations reads the databases from the project, not from Cloudflare.** The reference asks
    `d1_targets`. Until that command moves into `osler-core`, the cards are built from
    `cloudflare/worker/wrangler.toml` and the migration files are counted on disk. The shape is the
    project's own, so the page is honest about what exists; only the pending/applied state is
    missing, and every button that would fetch it names the command it needs.
