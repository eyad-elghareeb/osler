# Crate split: tauri-admin into osler-core plus an adapter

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
| `cli_run.rs` | 558 | 0 | 10 | the whole console program: status, deploy, update, migrate |
| `content.rs` | 241 | 0 | 4 | the content report walker |
| `upstream.rs` | 190 | 0 | 7 | is upstream main ahead of this instance |
| `runner.rs` | 3 | 0 | 0 | placeholder, keep it or drop it |

Total: 1,344 lines, 31 tests, zero edits beyond their `use` paths. One exception to "zero":
`cli_run.rs` has a test that asserts `APP_IDENTIFIER` equals `tauri.conf.json`'s identifier by
`include_str!("../tauri.conf.json")`. That path breaks when the file moves. Move that one test
into the Tauri adapter (it is a fact about the app, not about the library) and leave the constant
in the library.

This group is the first commit, because it proves the wiring at almost no risk.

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

Each commit is independently green, and each one leaves the shipped app behaving exactly as it
did. "Green" means: `cargo test -p osler-core` passes, `cargo check` in `tauri-admin` passes,
`cargo clippy -- -D warnings` on both, and the CLI binary still answers `osler status`.

**Commit 1, the extraction (the first one to write):**
- new: `crates/osler-core/{Cargo.toml,src/lib.rs,src/platform.rs,src/ctx.rs,src/error.rs,src/events.rs}`
- moved with `git mv`: `src/cli.rs`, `src/cli_run.rs`, `src/content.rs`, `src/upstream.rs`,
  `src/runner.rs` into `crates/osler-core/src/`
- `tauri-admin/Cargo.toml`: add the path dependency
- `tauri-admin/src/lib.rs`: replace the five `pub mod` lines with
  `pub use osler_core::{cli, cli_run, content, runner, upstream};`
- the one test that reads `../tauri.conf.json` moves into `tauri-admin/src/lib.rs`
- delete `tauri-admin/src/{cli.rs,cli_run.rs,content.rs,upstream.rs,runner.rs}`
- acceptance: 31 tests run in `osler-core`; `tauri-admin` compiles; `osler status` output is
  byte-identical to before (capture it before the change and diff after)

**Commit 2, the registry:** `instances.rs` plus `Platform::config_dir`, and `Ctx` replacing
`ProjectRoot` as the managed state (`set_project_root` becomes `ctx.set_root`). 9 commands get
adapters. This is where the two apps start sharing something a user notices: the same
`instances.json`.

**Commit 3, config and prerequisites:** `config.rs` (with `resource_dir`), `prereq.rs`,
`credential_health.rs`, `health.rs`, `diagnostics.rs`, `worker_logs.rs`.

**Commit 4, processes:** the runner half of `commands.rs` (file CRUD, git, build/start) with the
runner type and the event sink, plus `deploy.rs`. This is the largest behavioural risk, so it
lands alone, and its acceptance includes running a build and a git status from the app.

**Commit 5, the network:** `github.rs`, `d1.rs`, `setup.rs`, `cf_limits.rs`, `r2_backup.rs`,
`app_update.rs`, `core_sync.rs`, `instance_updater.rs`.

**Commit 6, the cleanup:** `tauri-admin/src` is `main.rs`, `lib.rs`, `adapters.rs`, `platform.rs`.
The command count is checked against `main.rs`'s handler list: 134, still.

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
5. **Error text.** The frontend maps four sentences by prefix (`Could not reach GitHub`, `Not
   signed in to GitHub`, `GitHub refused to start the workflow`, `The signed-in GitHub account is
   not allowed to change`). If those sentences change, Arabic falls back to English silently.

## 9. What this buys, in numbers

- about 10,400 lines of logic written once instead of twice;
- 216 existing tests as the safety net for the extraction, 0 of which need a Tauri handle;
- the adapter shrinks `tauri-admin` to roughly 800 lines of its own code (main, adapters,
  platform, lib), from 15,693;
- the native app starts with the whole backend already working, so its first screen is a UI
  problem, not a plumbing problem.

The cost, stated plainly: six commits touching the shipped app, each of which must be verified by
running the app, not only by tests, because the tests never covered the Tauri layer.
