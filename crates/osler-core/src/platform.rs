// platform.rs — the four things this crate cannot do by itself.
//
// Everything else in here is plain Rust: files, processes, HTTP, JSON. These
// four are the only places where the code has to ask the application for
// something, and the list is exactly what the Tauri app calls today, found by
// grepping for `app.` and `window.` outside comments:
//
//   app.path().app_config_dir()      -> config_dir
//   app.path().resource_dir()        -> resource_dir
//   app.opener().open_url()          -> open_url
//   app.opener().open_path()         -> open_path
//   app.opener().reveal_item_in_dir() -> open_path(.., Reveal)
//
// What is deliberately not here:
//
//   • A home directory. One call site (the app updater), which already has a
//     fallback; the crate resolves it itself.
//   • Opening the admin console. In the Tauri app that is a second webview
//     window with its own privilege rules; in the native app it is a browser
//     tab. It stays in each app, and the crate only builds the URL.
//   • Threads, timers, dialogs. The crate is synchronous on purpose: the Tauri
//     adapter keeps its `spawn_blocking` calls, the native app runs the same
//     functions on its own workers. Folder pickers belong to the UI.

use std::path::{Path, PathBuf};

/// How `open_path` should hand a path to the operating system.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenMode {
    /// Hand the file or folder to whatever the OS opens it with.
    Open,
    /// Show it in the OS file manager, with the item selected.
    Reveal,
    /// Run a file this app produced and verified itself: the staged installer
    /// whose manifest signature and digest were both checked. Never a value
    /// that came from a config, a registry or a text field.
    RunVerified,
}

/// What the host application provides to this crate.
///
/// Both implementations are small. The Tauri one wraps `AppHandle`; the native
/// one wraps the folders fastframe resolved at startup.
pub trait Platform: Send + Sync {
    /// Where the application keeps its own files. Holds `instances.json` today.
    ///
    /// Note: this is *not* where the GitHub token lives. `github` resolves that
    /// itself from the environment, and both apps must keep reading the same
    /// place or every existing install is signed out.
    fn config_dir(&self) -> PathBuf;

    /// Where the application's bundled resources live, or `None` for a build
    /// that has none (a development run). The crate looks for `template/`
    /// inside it and falls back to a source tree on its own.
    fn resource_dir(&self) -> Option<PathBuf>;

    /// Open a URL in the user's browser.
    fn open_url(&self, url: &str) -> Result<(), String>;

    /// Open or reveal a file or folder.
    fn open_path(&self, path: &Path, mode: OpenMode) -> Result<(), String>;
}
