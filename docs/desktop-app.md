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
| Tauri updater that downloads and opens a release asset | Settings > About checks for a newer release and opens its page; it does not download, verify or install the setup |

The shared logic the Tauri app used to carry a copy of lives in
[`crates/osler-core/`](../crates/osler-core/): prerequisites, GitHub, instances,
D1 and R2, the content pipeline, and the CLI's parser.

## Testing locally

Run every command from inside `native-instance-manager/`, not the
repository root: cargo reads `.cargo/config.toml` from the working
directory upwards, and that file sets `FASTFRAME_EGUI_BIDI=1`, without
which Arabic labels render in logical order and the bidi tests fail.
The local sequence mirrors the CI `native` job:

```sh
cd native-instance-manager
cargo test --manifest-path ../crates/osler-core/Cargo.toml --release
cargo test --release
cargo build --release --locked
./target/release/osler --help   # the console binary; must list Commands:
./target/release/osler deploy   # refuses without --instance, exit 2
```

On Linux this proves the core logic, the app's unit tests (including
the Arabic bidi layout tests), the release build, and the CLI
answering a shell. The GUI binary can also be smoke-launched under a
virtual display (`xvfb-run ./target/release/osler-instance-manager`)
to prove it starts and stays up; that is a launch check, not a visual
review. The X11 path needs `libxkbcommon-x11` installed — without it
the window panics at startup in `xkbcommon-dl` before drawing
anything, which is a missing system library, not an app failure. What Linux cannot prove: the Windows installer, Credential
Manager behaviour, registry/shortcut handling, and rendering on a
real Windows graphics stack — those remain Windows/CI evidence, and a
green Linux run must not be reported as covering them.

## Moving from Tauri on Windows

The native setup is a first-install installer. It refuses when Windows still
registers the old Tauri app; it does not offer an in-place updater. Close the old
app, keep an independent copy of `%APPDATA%\com.osler.admin\instances.json`,
then uninstall it through Windows Settings > Apps and run the native setup.
If the uninstaller asks whether to delete app data, keep it. Do not move or
rename instance folders for the app upgrade. The instance list uses the same
file and the folders are not replaced. The separate Tauri window preferences
are not imported. The native uninstaller also leaves app data and project
folders in place.

### Saved credentials

On Windows, when this build first uses a valid legacy GitHub credential
(`%APPDATA%\osler-admin\github.json` or the selected project's
`.osler-admin\github.json`) or Cloudflare deploy settings
(`.osler-admin\deploy.json`), it stores and verifies the document in Windows
Credential Manager. It then replaces that file with a marker, not another
plaintext copy. If the save or marker replacement fails, the legacy file is
kept and the affected operation is refused. A pre-existing marker is read
without rewriting it. A project credential does not fall back to a different
saved account if its own file is damaged or its Windows entry is unavailable.

The Upgrade screen's instance credential — an admin-scope API token minted
in the instance's admin panel — lives only in that same vault (Windows
Credential Manager or the macOS Keychain), one entry per instance folder,
with no file fallback on any platform. The Worker accepts it on
`/v1/admin/instance/version` and `/v1/admin/instance/content-backup` and
nowhere else in the admin namespace, so the runner can copy and verify the
content bucket and record the new version without holding an admin
password or a browser session. Revoke it from the admin panel like any
other API token.

This is per file, not a system-wide cleanup. Old files in other projects and an
unused global credential are not migrated until that path is used. A legacy
`%APPDATA%\osler-admin\oauth-config.json` can still contain an OAuth client
secret and is not used or changed by native. After retiring Tauri, review and
rotate old credentials if they may have been backed up, synced, shared or
committed. Replacing the live file does not erase old copies or revoke a token.
Never attach or copy a plaintext credential file into a migration report.

### Release trust

Settings > About checks the newest release and offers to download it only when
the release carries a manifest signed by the key compiled into this build. The
signature and the file's size and digest are both checked before anything is
run; a release without a signature is refused, in the card, with the reason.
The setup, the key setup and the manual first update for copies installed before
the key are in [release-signing.md](release-signing.md).
