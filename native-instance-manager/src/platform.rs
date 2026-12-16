// platform.rs — what this app hands to osler-core.
//
// The crate asks for four things: the folder it keeps its own files in, the
// folder its bundled resources live in, a way to open a URL, and a way to open
// or reveal a path. On Windows the Tauri app gets the first two from Tauri and
// the last two from the opener plugin; here they come from the OS directly.
//
// The config folder must be the same one the Tauri app uses, or the two windows
// show different instance lists. Tauri's `app_config_dir()` is
// `%APPDATA%\<identifier>` on Windows, `~/Library/Application Support/<identifier>`
// on macOS and `~/.config/<identifier>` on Linux, with the identifier from
// `tauri.conf.json` (com.osler.admin). `directories` gives the same three
// places; the identifier is appended here, spelled once.

use std::path::{Path, PathBuf};

use osler_core::platform::{OpenMode, Platform};

/// From `tauri-admin/tauri.conf.json`. Both apps must agree on it.
pub const APP_IDENTIFIER: &str = "com.osler.admin";

pub struct NativePlatform {
    config: PathBuf,
}

impl NativePlatform {
    pub fn new() -> Self {
        let config = directories::BaseDirs::new()
            .map(|dirs| dirs.config_dir().join(APP_IDENTIFIER))
            .unwrap_or_else(|| PathBuf::from(".").join(APP_IDENTIFIER));
        Self { config }
    }

    /// The folder the bundled instance template lives in, if this build ships
    /// one. The Tauri app looks for `template/` inside its resources and falls
    /// back to a source tree; the fallback arrives with the generator.
    fn bundled_resources(&self) -> Option<PathBuf> {
        let exe = std::env::current_exe().ok()?;
        let dir = exe.parent()?;
        let candidate = dir.join("resources");
        candidate.is_dir().then_some(candidate)
    }
}

impl Default for NativePlatform {
    fn default() -> Self {
        Self::new()
    }
}

impl Platform for NativePlatform {
    fn config_dir(&self) -> PathBuf {
        self.config.clone()
    }

    fn resource_dir(&self) -> Option<PathBuf> {
        self.bundled_resources()
    }

    fn open_url(&self, url: &str) -> Result<(), String> {
        open_target(url)
    }

    fn open_path(&self, path: &Path, mode: OpenMode) -> Result<(), String> {
        match mode {
            // The OS handler for a folder or file.
            OpenMode::Open => open_target(&path.to_string_lossy()),
            // Show it in the file manager with the item selected.
            OpenMode::Reveal => reveal(path),
        }
    }
}

#[cfg(target_os = "windows")]
fn open_target(target: &str) -> Result<(), String> {
    std::process::Command::new("cmd")
        .args(["/C", "start", "", target])
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn open_target(target: &str) -> Result<(), String> {
    std::process::Command::new("open")
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_target(target: &str) -> Result<(), String> {
    std::process::Command::new("xdg-open")
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "windows")]
fn reveal(path: &Path) -> Result<(), String> {
    std::process::Command::new("explorer")
        .arg(format!("/select,{}", path.display()))
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn reveal(path: &Path) -> Result<(), String> {
    std::process::Command::new("open")
        .args(["-R", &path.to_string_lossy()])
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn reveal(path: &Path) -> Result<(), String> {
    // Most Linux file managers have no "select this" switch, so reveal opens
    // the folder that holds it.
    let parent = path.parent().unwrap_or(path);
    open_target(&parent.to_string_lossy())
}
