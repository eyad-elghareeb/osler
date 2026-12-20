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

use std::ffi::OsStr;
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
        let approved = web_address(url)?;
        open_target(OsStr::new(approved.as_str()))
    }

    fn open_path(&self, path: &Path, mode: OpenMode) -> Result<(), String> {
        if !path.is_absolute() {
            return Err("Choose an absolute local path.".to_owned());
        }
        match mode {
            // Current callers open folders. Never map an 'Open folder' action
            // to launching a file merely because the OS associates a program.
            OpenMode::Open if path.is_dir() => open_target(path.as_os_str()),
            OpenMode::Open => Err("That path is not a folder.".to_owned()),
            OpenMode::RunVerified if path.is_absolute() && path.is_file() => open_target(path.as_os_str()),
            OpenMode::RunVerified => Err("The verified file is not there any more.".to_owned()),
            OpenMode::Reveal => reveal(path),
        }
    }
}

fn web_address(value: &str) -> Result<url::Url, String> {
    let refuse = || "Enter a valid HTTP or HTTPS web address without credentials.".to_owned();
    if value.chars().any(|c| c.is_control() || c == '\\') {
        return Err(refuse());
    }
    let parsed = url::Url::parse(value).map_err(|_| refuse())?;
    if !matches!(parsed.scheme(), "https" | "http")
        || parsed.host().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(refuse());
    }
    Ok(parsed)
}

#[cfg(target_os = "windows")]
fn open_target(target: &OsStr) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null;
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

    let wide: Vec<u16> = target.encode_wide().collect();
    if wide.contains(&0) {
        return Err("The address or path contains a NUL character.".to_owned());
    }
    let wide: Vec<u16> = wide.into_iter().chain(std::iter::once(0)).collect();
    let verb = [b'o' as u16, b'p' as u16, b'e' as u16, b'n' as u16, 0];
    // Pass one explicit target and no parameter string to the OS handler.
    // There is no cmd.exe, `start` parser or command line interpolation.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            wide.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    } as isize;
    if result > 32 {
        Ok(())
    } else {
        Err(format!("Windows could not open the target ({result})."))
    }
}

#[cfg(target_os = "macos")]
fn open_target(target: &OsStr) -> Result<(), String> {
    std::process::Command::new("open")
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_target(target: &OsStr) -> Result<(), String> {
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
    open_target(parent.as_os_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_browser_accepts_web_addresses_including_local_previews() {
        assert_eq!(
            web_address("http://localhost:3000/preview")
                .unwrap()
                .host_str(),
            Some("localhost")
        );
        let link = web_address("https://example.org/path?first=1&second=2").unwrap();
        assert_eq!(link.query(), Some("first=1&second=2"));
    }

    #[test]
    fn the_browser_refuses_non_web_targets_and_embedded_credentials() {
        for value in [
            "",
            "file:///example",
            "data:text/plain,hello",
            "https://user@example.org",
            "https://example.org/\n",
        ] {
            assert!(web_address(value).is_err());
        }
    }
}
