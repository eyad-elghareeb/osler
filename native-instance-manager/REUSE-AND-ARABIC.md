# Is the backend Tauri-shaped, and what does the Arabic actually cover

Two questions from the same reading pass. Source: `osler` at `acfdc61`, `tauri-admin/src` and
`tauri-admin/frontend`. Numbers are measured, not estimated; the measurement scripts are
described so they can be re-run.

---

# Part 1: how much of the 15,700 lines is Tauri-shaped

## Measured

- 15,693 lines of Rust across 24 modules.
- 134 commands, 3,081 lines of code inside command bodies.
- 8,264 lines of code inside functions that are not commands. That is the real logic.
- 216 `#[test]` attributes.
- Tauri tokens anywhere in the sources: 472 occurrences in total. `emit(` appears zero times.
  There is no use of the Tauri event system at all: the frontend polls, the backend never
  pushes.
- Of those 472: `tauri::` 206 (imports and the `#[tauri::command]` attribute), `State<` 114
  (the project root parameter), `spawn_blocking` 44, `async_runtime` 44, `AppHandle` 23,
  `Window` 21, `Manager` 11, `app.path()` 2, `WebviewWindow` 1, `generate_handler!` 1.

## Command classification, by what the body actually touches

Comments stripped, then each body checked for the Tauri values it uses:

| Class | Commands | Code lines | What it touches |
| --- | --- | --- | --- |
| A: plain | 16 | 159 | no Tauri value at all |
| B: root only | 96 | 2,214 | `State<ProjectRoot>`, and almost always just `root_or_err(&state)` |
| C: platform | 22 | 708 | `AppHandle` or `Window` |

The 22 in class C, which is the entire "welded" set:

`app_update_install`, `update_check`, `open_external`, `open_admin_window`, `generate_instance`,
`d1_restore_bookmark`, `d1_restore`, `save_diagnostics`, `gh_sign_in`, `gh_dispatch_deploy`,
`health_check`, `instances_list`, `instances_add`, `instances_set_repo`, `instances_repo`,
`instances_remove`, `instances_upstream_status`, `instances_plan_updates`,
`instances_update_all`, `instances_default_root`, `r2_backup_upload`, `deploy_email_worker`,
`update_worker_origin`, `disable_email`, `worker_logs_capture`.

Several of those touch `app` only to find a directory, so even inside class C the platform
dependency is usually one call.

## Every `AppHandle` / `Window` use outside a command signature

20 sites, 8 modules, and they are all one of four capabilities:

1. The app config directory, for the instance registry: `instances.rs` `registry_path`,
   `repo_for`, `read_registry_pub`, `write_registry` (`app.path().app_config_dir()`).
2. A template or resource root: `config.rs` `resolve_template_root`, used by
   `generate_instance`.
3. Reading app-level state for a report: `diagnostics.rs` `collect`, `health.rs`,
   `app_update.rs` `app_update_install`.
4. Opening things: `commands.rs` `open_external` (the opener plugin), `open_admin_window`
   (`WebviewWindowBuilder`), `github.rs` `gh_sign_in` (browser plus loopback listener).

## What is not Tauri at all

The logic runs on `std::fs`, `std::process::Command` (git, npm, npx, wrangler, winget),
`ureq` for HTTP (22 call sites), `sha2` (3), `dryoc` sealed boxes (2, for sealing the GitHub
secret), and `serde`/`serde_json`. There is no tokio, no async runtime of its own, no database
driver, no framework. The async in the app is Tauri's runtime plus blocking threads.

## Tests

216 tests, and **zero** of them construct an `AppHandle` or use `tauri::test`. The logic is
already proven standalone. That is the strongest single piece of evidence that the backend is
not welded to Tauri.

## Verdict

The backend is not Tauri-shaped. It is plain Rust with three seams and one macro:

1. **The project root** (`State<ProjectRoot>`, 96 commands). Every one of them already funnels
   through `root_or_err`, so this is a one-line change per command: take a root path instead of
   a `State`.
2. **Four platform capabilities** behind `AppHandle`/`Window`: app config dir, template root,
   open external / open window, and thread dispatch (`spawn_blocking`).
3. **The command macro** and `generate_handler!`, which stay in the Tauri adapter.

So the split is roughly: about 11,000 lines of logic that can move into a shared crate nearly
unchanged, 3,100 lines of command bodies of which about 2,400 become one-line adapters, and 700
lines that need a small `Platform` trait. The estimate that matters: **the native app would
reuse most of the backend, not rewrite it.**

## What a shared crate would look like

`osler-core`, with the modules that are already separable: `content`, `instances`, `config`,
`deploy`, `d1`, `github`, `setup`, `prereq`, `core_sync`, `instance_updater`, `app_update`,
`diagnostics`, `health`, `credential_health`, `worker_logs`, `cf_limits`, `r2_backup`,
`upstream`, `cli`, `cli_run`. Plus:

- `trait Platform { fn config_dir(&self) -> PathBuf; fn template_root(&self) -> Option<PathBuf>;
  fn open_external(&self, url: &str) -> Result<()>; fn spawn_blocking(...); }`, implemented once
  by the Tauri adapter and once by the native app.
- Errors as `OslerError { code: &'static str, message: String }`, where `message` keeps exactly
  today's English sentence (so the Tauri app does not change behaviour) and `code` is what the
  native app localizes. See Part 2.
- Progress as a callback or channel handle passed in, since the crate must not know about
  `emit` (it never uses it today) or about egui.

Cost: the Tauri app has to be refactored to call the crate. It is mechanical, one line per
command, but it touches the shipped app, so it should be its own branch with the existing 216
tests as the net.

Alternative, if that refactor is not wanted now: the native app copies the logic. That is a
guaranteed drift: the instance registry format, the preserve-list for updates, the D1 safety
rules and the GitHub workflow payloads would exist twice and diverge.

One dependency the native app does not get from fastframe: a folder picker. fastframe has no
file dialog (nothing in its tree uses `rfd`), and the Tauri app gets its pickers from
`tauri-plugin-dialog` called from the frontend. So the native app needs its own dialog crate,
`rfd` being the obvious one.

---

# Part 2: what the Arabic actually covers

## The dictionary

- 1,281 keys, and the Arabic object has every one of them: 0 missing.
- 1,265 Arabic values contain Arabic script. 15 are deliberately identical to English: `nav.git`,
  `git.title`, `nav.github`, `gh.title`, `gh.cfg.clientId`, `gh.pr.mergeDefault`,
  `migrations.cloudBucketPlaceholder`, `migrations.githubRepoPlaceholder`,
  `settings.language.enName`, `settings.language.arName`, `runPublish.tab.git`,
  `runPublish.tab.github`, `wizard.step.oauth.clientId`, `wizard.step.oauth.clientIdPh`,
  `instances.repoPlaceholder`. Proper nouns and placeholder examples, which is correct.
- 175 keys carry placeholders, so interpolation is part of the contract.
- The dictionary is shared with the admin app. The Instance Manager's views reference 1,011
  distinct keys, 7 of them dynamic prefixes resolved at runtime (`health.check.` + id,
  `cred.` + state, `gh.user.tokenSource.` + source, and so on). 274 keys in the dictionary are
  never referenced here; they belong to the admin app's other screens.

So for chrome and for our own copy, Arabic is complete. That is the easy half.

## What is not in the dictionary, and never will be

Every one of these is rendered as data, straight into the Arabic layout:

| Class | Where it comes from | Rendered today |
| --- | --- | --- |
| Instance name, path, repo, branch, core sha | `instances.json` registry | raw |
| Content pack title, uid, tags, missing file names, paths | the instance's own manifests | raw |
| Every config value the owner typed: site name, tagline, course and lecture names, subjects, link titles, todos | `osler.config.json` | raw |
| GitHub login, repo description, PR title and body, branch names, commit messages, workflow job and step names | GitHub API | raw |
| Deploy provider messages, wrangler output, npm output | subprocesses and APIs | raw |
| Admin usernames, emails, worker URLs | D1 through the Worker | raw |
| Backend error sentences | Rust `Err(String)` | raw, with 4 exceptions |

## The backend sentences, counted

210 distinct English error sentences are produced by Rust and reach the window verbatim.
`errorText` in `main.js` gives an Arabic form to exactly 4 patterns (GitHub unreachable, not
signed in, workflow refused, settings refused). Everything else is English inside an Arabic
window today. This is a real gap in the shipped app, not just in the plan.

## Gaps in the shipped Arabic

- 12 `aria-label` / `title` strings in `instance-manager.html` are English in both languages:
  Minimize, Maximize, Close, Toggle language, Toggle theme, Pick project root, Osler on GitHub.
- 9 literals in the views bypass `t()` (mostly symbols and emoji, plus one URL).
- Content type names stay English on purpose: the code comment in `content.js` says Quiz, Bank,
  Flashcards, OSCE are the words he uses for them.

## What I measured, because the docs alone were not enough

Two probe crates, built here with Rust 1.100.1 and the Noto Sans Arabic font that ships on this
machine, laying out four strings and rasterising the result from epaint's own glyph atlas.
Image: `arabic-stock-vs-reordered.png` (top: stock epaint 0.38, bottom: the fork with run
reordering). My first two statements to you on this were wrong, in opposite directions, so here
is what the pixels actually say.

**Stock epaint 0.38, with a Latin font in the fallback chain:**
- Arabic is shaped properly. Joining, ligatures, correct glyph forms: `مرحبا` paints five
  correctly joined glyphs.
- Runs are split per font face, so digits and Latin inside Arabic are shaped in their own
  direction and are internally correct.
- Runs are placed left to right in logical order, so the sentence reads backwards. `صفحة 12 من
  340` renders with صفحة at the far left, where the last word should be. That is fatal for
  every Arabic label longer than one word.
- No rtl-aware caret, selection or hit-testing.

**The fork (`crmne/egui` `apps-0.38`, `b6bb69b`):**
- Same placement order as stock (the fork does not reorder rows), but it emits exactly one
  glyph per character and each glyph carries its byte offset (`Glyph::cluster`), a settable
  `Glyph::rtl` flag, and `rtl_runs` per row. Stock 0.38 emits extra zero-advance duplicate
  glyphs and has none of those fields.
- That data is what makes reordering possible at all. It is also what makes a caret able to
  follow rtl text.

**Fork plus run reordering (my own 60-line version of what fastframe-ui ships as
`bidi::reorder`, using `unicode-bidi` levels):**
- The sentence order becomes correct: `340 من 12 صفحة` reads as صفحة first at the right, then
  12, then من, then 340 at the left. Words and numbers stay internally correct.
- My quick version still loses the space between a reordered Arabic run and a Latin run, and
  misplaces a mirrored bracket. That is not an argument against the approach: it is why this
  belongs in the library rather than in the app. fastframe-ui's `bidi::reorder` is the careful
  version, and it is what every one of its components already calls.

So the stack for correct Arabic is: patch egui to the fork, set `FASTFRAME_EGUI_BIDI = "1"`,
build the UI out of fastframe-ui components (they route labels through `reorder`), and lay out
any text of your own with `bidi::layout_job` / `bidi::layout_field` rather than raw egui. Do not
lay out text by hand anywhere: a hand-made galley bypasses the reorder and reads backwards.

## What "Arabic works" therefore has to mean

Beyond shaping, four things, and only the first one is what the egui fork solves:

1. **Shaping and bidi for the dictionary.** The fork PR (#8577) does this: RTL runs shaped in
   their direction, rows placed in visual order, caret and selection following.
2. **Mixed direction inside one label.** A row reads "Update from eyad-elghareeb/osler" inside
   an Arabic sentence, and a path or URL sits inside an Arabic error line. The browser gets this
   for free; egui will not. Every label that can carry data needs bidi isolation for the LTR
   run, or the path will render with its pieces in the wrong order. This is the requirement most
   likely to be missed, and it is testable: one row with a repo name, one with a Windows path,
   one with a URL, in Arabic.
3. **The same date and number decision.** `formatWhen` uses `ar-EG-u-nu-latn`: Western digits in
   every language, month names localized, 12 hour clock with localized م/ص. The native app must
   make the same choice or the two windows disagree about what day a backup was taken.
4. **A decision on backend sentences.** If the shared crate returns `OslerError { code,
   message }`, the native app can localize by code and fall back to the sentence, and the same
   210 sentences can be brought into the dictionary once, for both apps. If it keeps returning
   `String`, the native app inherits the same 4-of-210 coverage.

## One consequence worth considering now

The dictionary is 1,281 keys in two languages, and the native app needs the same strings.
fastframe ships `fastframe-i18n`, which compiles gettext PO files at build time and picks the
language from the OS. The JS dictionary could be the source of truth, with a small script
generating the PO files, so there is one place strings live and one parity check. The repo
already runs an i18n parity audit for the web app, so the pattern exists.
