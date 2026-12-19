# The desktop app

Until 0.6.0 the desktop app was a Tauri window in `tauri-admin/`. It is gone:
the app is now the native program in [`native-instance-manager/`](../native-instance-manager/),
built in Rust with no webview, and that directory is the only desktop app in
this repository.

What replaced what:

| Then (`tauri-admin/`) | Now (`native-instance-manager/`) |
| --- | --- |
| Tauri window + `frontend/` HTML | egui window, one binary |
| `src/bin/osler.rs`, the console program | `src/bin/osler.rs`, the same command, shipped in the same crate and inside the same Windows setup |
| `cargo tauri build` installers (deb, AppImage, rpm, msi, setup.exe, macOS portable) | `packaging/windows/build-installer.ps1`, a per-user Windows setup named `osler-native-<version>-windows-x64-setup.exe` |
| Tauri updater with a signed installer | the app's own update check (`crates/osler-core/src/desktop_update.rs`), which verifies the asset's SHA-256 from the GitHub API |

The shared logic the Tauri app used to carry a copy of lives in
[`crates/osler-core/`](../crates/osler-core/): prerequisites, GitHub, instances,
D1 and R2, the content pipeline, and the CLI's parser.

Two consequences worth knowing:

- The installer refuses a machine that still has the 0.5.0 app registered.
  Uninstall it from Settings > Apps first; the instance list in
  `%APPDATA%\com.osler.admin\instances.json` is read by the native app
  unchanged, so nothing is lost.
- There is no settings migration path. The 0.5.0 app's own preferences are not
  imported; the instance list and the instance folders are what carry over.
