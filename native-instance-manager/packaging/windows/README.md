# Windows packaging

Two scripts and the NSIS script they drive. No script here signs, uploads, tags
or edits an installed copy.

## The first-install setup

```powershell
$candidate = ./native-instance-manager/packaging/windows/build-installer.ps1 -Version 0.6.0 -OutputDirectory ./candidate | Select-Object -Last 1
```

Produces `osler-native-<version>-windows-x64-setup.exe`: a per-user install (no
elevation) into `%LOCALAPPDATA%\Programs\Osler Instance Manager`, carrying the
window and the `osler` command line, with an uninstaller, a Start Menu shortcut
and the uninstall entry the app, the update check and Windows all read.

It refuses a machine that already has the old Tauri admin app registered
(`DisplayVersion 0.5.0`, `MainBinaryName osler-admin.exe`), because two apps
that own the same instances is worse than a refusal. Close the old app, save
`%APPDATA%\com.osler.admin\instances.json`, then uninstall through Windows
Settings > Apps, keeping app data if asked. Run the native setup afterward.
The installer does not migrate settings or credentials. The native app can
read the same instance registry and handles saved credentials on first use;
see [Moving from Tauri](../../../docs/desktop-app.md#moving-from-tauri-on-windows).

## Proving it

```powershell
./native-instance-manager/packaging/windows/rehearse-install.ps1 -CandidateSetup $candidate.Setup -NativeExeSha256 $candidate.NativeExeSha256 -Version 0.6.0 -DisposableWindowsVm
```

On a clean disposable Windows user it installs, reads the registration back,
starts the installed app, uninstalls and checks that nothing is left - then
seeds the v0.5.0 row and requires the refusal. `release.yml` runs the same
script before it publishes, and `workflow_dispatch` runs it without publishing.

The app draws through OpenGL, so on a runner with no context it stops on start
with `egui_glow requires opengl 2.0+`; the rehearsal accepts that as the
machine's limit and fails on any other exit.
