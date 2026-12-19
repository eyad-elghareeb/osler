# Crate split: tauri-admin into osler-core plus an adapter

> **Historical.** This describes the Tauri app that 0.6.0 removed. It is kept as the record of the audit that justified the removal, not as a guide to the code that exists now; for that, see [`docs/desktop-app.md`](../docs/desktop-app.md).

Goal: the native app and the Tauri app share one implementation of everything that is not UI, so
they cannot drift on the instance registry, the update preserve-list, the D1 safety rules, the
GitHub workflow payloads, or the 210 error sentences.

Every number here is measured from `tauri-admin` at `acfdc61`.

## 1. Which modules move unchanged

These four files and one placeholder contain no Tauri reference at all (checked by grepping for
`tauri`, `AppHandle`, `State`, `Window`, `Manager`):

| File | Lines | Commands | Tests | Note |
| --- | --- | --- | --- | --- |
| `cli.rs` | 352 | 0 | 10 | argument parsing, usage text |
| `cli_run.rs` | 558 | 0 | 10 | the whole console program; it also needs `instances`, `github` and `core_sync`, so it travels with them (commit 3), not with this group |
| `content.rs` | 241 | 0 | 4 | the content report walker |
| `upstream.rs` | 190 | 0 | 7 | is upstream main ahead of this instance |
| `runner.rs` | 3 | 0 | 0 | placeholder, keep it or drop it |

Total: 1,344 lines, 31 tests, zero edits beyond their `use` paths. Two exceptions. The first:
`cli_run.rs` has a test that asserts `APP_IDENTIFIER` equals `tauri.conf.json`'s identifier by
`include_str!("../tauri.conf.json")`. That path breaks when the file moves. Move that one test
into the Tauri adapter (it is a fact about the app, not about the library) and leave the constant
in the library.

The second exception: `cli_run.rs` is not self-contained, which I only found by tracing its
call sites. It uses `instances::{valid_repo, is_instance_dir, parse_registry, find_instance,
InstanceEntry}`, `github::{require_token, workflow_run_status, dispatch_workflow,
migration_inputs, update_inputs, DEPLOY_WORKFLOW_FILE, MIGRATE_WORKFLOW_FILE,
UPDATE_WORKFLOW_FILE}` and `core_sync::DEFAULT_BRANCH`. So the first commit moves `cli`,
`content` and `upstream` only, and `cli_run` follows in commit 3 once those three modules are in
the library.

That split still works because of how Cargo re-exports resolve: `pub use osler_core::cli;` in
`tauri-admin/src/lib.rs` makes `crate::cli` resolve inside the app's own `cli_run.rs`, so the app
keeps compiling at every step. Verified with a two-crate probe here, not assumed.

Rehearsed: a standalone `crates/osler-core` holding `cli.rs`, `content.rs`, `upstream.rs` plus the
new `platform`, `ctx`, `error` and `events` modules builds and passes 21 tests with only
`serde_json`, `serde`, `which` and `ureq` as dependencies. Nothing else was needed.

## 2. Which modules move with a mechanical edit

Everything else that holds logic. The edit is the same shape in all of them: `State<ProjectRoot>`
becomes `&Ctx`, `app: AppHandle` becomes `&Ctx` (the platform lives inside it), and
`tauri::async_runtime::spawn_blocking` disappears (the caller decides where to run it).

| File | Lines | Commands | What it needs beyond the root |
| --- | --- | --- | --- |
| `commands.rs` | 1,338 | 36 | runner statics become a lib type; `open_external` and `open_admin_window` stay in the adapter |
| `github.rs` | 2,376 | 23 | nothing: it already resolves its own token dir from env |
| `setup.rs` | 1,811 | 16 | nothing |
| `d1.rs` | 1,482 | 13 | nothing |
| `deploy.rs` | 1,208 | 12 | deploy statics become a lib type |
| `config.rs` | 1,015 | 4 | `resource_dir()` for `generate_instance` |
| `core_sync.rs` | 801 | 3 | nothing |
| `instances.rs` | 689 | 9 | `config_dir()` for the registry |
| `app_update.rs` | 677 | 1 | `open_path` (open the installer) and a home dir |
| `prereq.rs` | 539 | 3 | nothing |
| `instance_updater.rs` | 467 | 4 | nothing |
| `r2_backup.rs` | 337 | 4 | nothing |
| `worker_logs.rs` | 324 | 1 | nothing |
| `diagnostics.rs` | 311 | 1 | nothing (it takes the save path from the caller) |
| `cf_limits.rs` | 303 | 2 | nothing |
| `health.rs` | 291 | 1 | nothing |
| `credential_health.rs` | 152 | 1 | nothing |

Sum: 14,121 lines (15,693 total, minus this group, minus `main.rs` and `lib.rs`), of which about
10,400 are code: the 3,081 lines inside command bodies plus 7,340 in the functions they call.
185 tests move with them, none of which need a Tauri handle.

Two of these are not a parameter swap and deserve their own commit: `commands.rs` and
`deploy.rs` own process-global runner state (`OnceLock<Arc<Mutex<…>>>`) that the frontend polls.
That state moves into the library as a real type, with an event sink (section 5).

## 3. Which stays in the Tauri app

- `main.rs`: builder, plugins, managed state, the 134-entry `generate_handler!` list.
- The command wrappers themselves: 134 functions, about 450 to 550 lines in total, in one
  `src/adapters.rs`. Each is three lines: clone the context, run the library call off the async
  runtime, map the error to its sentence.
- `open_external` (needs `Window::opener`) and `open_admin_window` (needs
  `WebviewWindowBuilder`, and the privilege boundary that keeps the instance's own code out of
  this app's capabilities).

Nothing else.

## 4. The Platform trait

Four methods. The list is exactly the platform surface the code actually calls today, measured by
grepping for `app.` and `window.` outside comments: `app.path().app_config_dir()`,
`app.path().resource_dir()`, `app.path().home_dir()`, `app.opener().open_url()`,
`app.opener().open_path()`, `app.opener().reveal_item_in_dir()`, `app.get_webview_window()`.

```rust
use std::path::{Path, PathBuf};

pub enum OpenMode {
    /// Hand the file or folder to the OS handler.
    Open,
    /// Show it in the OS file manager, selected.
    Reveal,
}

pub trait Platform: Send + Sync {
    /// Where this app keeps its own files: `instances.json` today.
    fn config_dir(&self) -> PathBuf;

    /// Where this app's bundled resources live. The library looks for `template/`
    /// inside it and falls back to a source tree, exactly as it does today.
    fn resource_dir(&self) -> Option<PathBuf>;

    /// Open a URL in the user's browser.
    fn open_url(&self, url: &str) -> Result<(), String>;

    /// Open or reveal a file or folder.
    fn open_path(&self, path: &Path, mode: OpenMode) -> Result<(), String>;
}
```

What is deliberately not in it:

- **A home directory.** `app.path().home_dir()` has one call site, in `app_update.rs`, and it
  already falls back. The library resolves it with the `directories` crate (already in the
  fastframe tree) and keeps today's behaviour.
- **Opening the admin console.** That is a window with its own privilege rules in the Tauri app
  and a browser tab in the native one. It stays in each app; the library exposes the URL.
- **Threads, timers, dialogs.** The library is synchronous. The Tauri adapter keeps its 44
  `spawn_blocking` calls; the native app runs the same functions on its own worker threads.
  Folder pickers belong to the UI in both apps.

Two implementations, both small:

```rust
// tauri-admin/src/platform.rs
struct TauriPlatform { app: tauri::AppHandle }

impl Platform for TauriPlatform {
    fn config_dir(&self) -> PathBuf {
        self.app.path().app_config_dir().expect("the app config folder")
    }
    fn resource_dir(&self) -> Option<PathBuf> {
        self.app.path().resource_dir().ok()
    }
    fn open_url(&self, url: &str) -> Result<(), String> {
        self.app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
    }
    fn open_path(&self, path: &Path, mode: OpenMode) -> Result<(), String> {
        match mode {
            OpenMode::Open => self.app.opener().open_path(path.to_string_lossy(), None::<&str>),
            OpenMode::Reveal => self.app.opener().reveal_item_in_dir(path),
        }
        .map_err(|e| e.to_string())
    }
}
```

```rust
// native-instance-manager/src/platform.rs
struct NativePlatform { config: PathBuf, resources: Option<PathBuf> }

impl Platform for NativePlatform {
    fn config_dir(&self) -> PathBuf { self.config.clone() }
    fn resource_dir(&self) -> Option<PathBuf> { self.resources.clone() }
    fn open_url(&self, url: &str) -> Result<(), String> { open::that(url).map_err(|e| e.to_string()) }
    fn open_path(&self, path: &Path, mode: OpenMode) -> Result<(), String> {
        // Open is `open::that`. Reveal selects the item in the file manager, which is the one
        // platform-specific branch in the whole trait (explorer /select on Windows, open -R on
        // macOS, the containing folder elsewhere).
        match mode {
            OpenMode::Open => open::that(path),
            OpenMode::Reveal => reveal_in_file_manager(path),
        }
        .map_err(|e| e.to_string())
    }
}
```

## 5. The context, the error type, and the event sink

```rust
pub struct Ctx {
    root: Mutex<Option<PathBuf>>,
    platform: Arc<dyn Platform>,
    events: EventSink,
}

impl Ctx {
    /// Today's sentence, unchanged: the frontend shows it verbatim.
    pub fn root_or_err(&self) -> Result<PathBuf, OslerError> {
        self.root.lock().unwrap_or_else(|p| p.into_inner()).clone()
            .ok_or_else(|| OslerError::new("no-project", "No project root selected. Pick a folder first."))
    }
    pub fn set_root(&self, root: PathBuf) { *self.root.lock().unwrap_or_else(|p| p.into_inner()) = Some(root); }
    pub fn platform(&self) -> &dyn Platform { self.platform.as_ref() }
    pub fn events(&self) -> &EventSink { &self.events }
}

pub struct OslerError { pub code: &'static str, pub message: String }

impl From<String> for OslerError {
    fn from(message: String) -> Self { Self { code: "unknown", message } }
}
impl From<&str> for OslerError {
    fn from(message: &str) -> Self { Self { code: "unknown", message: message.to_owned() } }
}
```

That `From` pair is the whole migration trick: the 210 existing sentences compile untouched as
`return Err("...".into())`, and `code` starts as `"unknown"`. Codes get filled in module by
module, only where the native app needs an Arabic form. The Tauri adapter renders `err.message`,
so the shipped app's error text stays byte-identical.

```rust
pub enum Event {
    Log { job: JobId, stream: Stream, line: String, ts: u64 },
    Status { job: JobId, status: JobStatus, exit: Option<i32> },
    Progress { job: JobId, done: u64, total: Option<u64> },
}
pub type EventSink = Arc<dyn Fn(Event) + Send + Sync>;
```

The Tauri sink appends to the same buffer the frontend polls today, so the views do not change.
The native sink forwards to its channel, and the UI drains it per frame. One implementation, two
delivery mechanisms.

## 6. Repo layout and Cargo wiring

```
osler/
  crates/osler-core/          # new: the shared library, no Tauri dependency
  tauri-admin/                # unchanged crate, adds a path dependency
  native-instance-manager/    # new: the native app
```

No root `Cargo.toml` workspace. `crates/osler-core/Cargo.toml` carries an empty `[workspace]`
table so it is its own root, and both apps depend on it by path
(`osler-core = { path = "../crates/osler-core" }` and `path = "../crates/osler-core"`).

Reason: `tauri-admin` has its own `Cargo.lock` and its releases are cut by tag from that folder.
Introducing a root workspace would move the lockfile and change what the release pipeline builds.
That is a separate decision for a separate day, and it is not needed to share code.

## 7. The commit ladder

The re-export shim is what makes this safe: after every commit the app still compiles, because
whatever moved is re-exported from the crate root and every existing `crate::module::item` path
keeps resolving. Each commit is independently green and independently revertable.

The gate for every commit is the existing `ci.yml` job `Admin app: tests, build, i18n parity`,
which installs WebKitGTK, runs `cargo test --manifest-path tauri-admin/Cargo.toml --all-targets`,
then `cargo build --locked`, then runs the built `osler` binary and checks its `--help` lists
commands. That is the app-side verification; it cannot be done on a box without WebKitGTK (mine
has none), so CI is the only honest gate for the app half. The library half is verified locally.

One mechanical step rides in commit 1: `tauri-admin/Cargo.lock` is committed and CI builds with
`--locked`, so adding the path dependency requires regenerating the lock and committing it in the
same commit, or CI fails immediately with a lock mismatch.

**Commit 1, the scaffolding and the three independent files.**
- new: `crates/osler-core/{Cargo.toml,src/lib.rs,src/platform.rs,src/ctx.rs,src/error.rs,src/events.rs}`
- moved with `git mv`: `src/cli.rs`, `src/content.rs`, `src/upstream.rs` (and `src/runner.rs`,
  the placeholder, or delete it)
- `tauri-admin/Cargo.toml`: add the path dependency; regenerate and commit `Cargo.lock`
- `tauri-admin/src/lib.rs`: `pub use osler_core::{cli, content, runner, upstream};` in place of
  those `pub mod` lines
- the one test that reads `../tauri.conf.json` stays in the app
- acceptance: 21 tests in `osler-core`, `tauri-admin` compiles, CI's CLI step still sees
  `Commands:` in `osler --help`, and the CLI's output is byte-identical to before

**Commit 2, the registry:** `instances.rs` with `Platform::config_dir`, and `Ctx` replacing
`ProjectRoot` as the managed state (`set_project_root` becomes `ctx.set_root`). 9 command
adapters. First user-visible sharing: one `instances.json` for both apps. `cli_run` still lives in
the app and now resolves `crate::instances` through the re-export.

**Commit 3, the network layer and the CLI:** `github.rs` and `core_sync.rs`, then `cli_run.rs`
moves too, because its closure is now complete. 26 more command adapters. This is the commit that
makes the console binary a library consumer, so the CI CLI step is the real proof here.

**Commit 4, config and diagnostics:** `config.rs` (with `resource_dir`), `prereq.rs`,
`health.rs`, `credential_health.rs`, `diagnostics.rs`, `worker_logs.rs`.

**Commit 5, processes:** the process half of `commands.rs` (file CRUD, git, build/start) with the
runner type and the event sink, plus `deploy.rs`. Largest behavioural risk, so it lands alone and
its acceptance includes running a build and a `git status` from the app.

**Commit 6, the rest of the network and setup:** `d1.rs`, `setup.rs`, `cf_limits.rs`,
`r2_backup.rs`, `app_update.rs`, `instance_updater.rs`.

**Commit 7, cleanup:** `tauri-admin/src` is `main.rs`, `lib.rs`, `adapters.rs`, `platform.rs`; the
re-export shim is gone; the handler list is checked against 134.

## 8. Traps, measured, that will bite if nobody writes them down

1. **Two different config directories, on purpose.** `instances.json` lives in the Tauri app
   config dir (`app.path().app_config_dir()`), but the GitHub token lives in
   `$HOME/.config/osler-admin/` on Linux or `%APPDATA%/osler-admin/` on Windows, resolved by
   `github.rs` itself from env, plus a per-project copy in `<root>/.osler-admin/github.json`
   with mode 0600 that is also added to `.gitignore`. Do not unify these. Change either path and
   every existing install is signed out.
2. **`APP_IDENTIFIER`** is asserted against `tauri.conf.json` in a test; see commit 1.
3. **Process-global statics.** One build/start runner and one deploy per process, by design.
   Keep that in the library: both apps want exactly one.
4. **`spawn_blocking`.** 44 call sites. They must stay in the adapter, or the Tauri runtime
   blocks. The library must stay synchronous so the native app can run it on its own threads.
5. **`Cargo.lock` and `--locked`.** CI builds the app with `--locked`. A path dependency that
   is not reflected in `tauri-admin/Cargo.lock` fails the build before any test runs.
6. **The app cannot be compiled without WebKitGTK**, even for `cargo test`, because the binary
   target compiles `main.rs` and `generate_context!`. Plan every app-side verification around
   CI, not around a local `cargo check`.
7. **`cli_run` is not standalone.** It needs `instances`, `github` and `core_sync`; see section 1.
8. **Error text.** The frontend maps four sentences by prefix (`Could not reach GitHub`, `Not
   signed in to GitHub`, `GitHub refused to start the workflow`, `The signed-in GitHub account is
   not allowed to change`). If those sentences change, Arabic falls back to English silently.

## 9. What this buys, in numbers

- about 10,400 lines of logic written once instead of twice;
- 216 existing tests as the safety net for the extraction, 0 of which need a Tauri handle;
- the adapter shrinks `tauri-admin` to roughly 800 lines of its own code (main, adapters,
  platform, lib), from 15,693;
- the native app starts with the whole backend already working, so its first screen is a UI
  problem, not a plumbing problem.

The cost, stated plainly: seven commits touching the shipped app, each gated by CI (tests, a
`--locked` build, and the CLI proof) and, for the two commits that change runtime behaviour, by
running the app.
