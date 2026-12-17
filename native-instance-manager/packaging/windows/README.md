# Windows installed-app transition acceptance

This prototype targets the exact published v0.5.0 **per-user x64 NSIS** installer.
It is not an MSI, portable, first-install, or macOS path. The loader must refuse
an unrecognized install without creating a second copy. No scripts in this
folder sign, publish, upload, or modify GitHub Releases.

Build on an isolated Windows x64 machine with Rust MSVC and NSIS 3.11 installed:

```powershell
$candidate = ./native-instance-manager/packaging/windows/build-transition.ps1 -Version 0.5.1 -OutputDirectory ./candidate | Select-Object -Last 1
```

Run on a clean, disposable Windows user with an unlocked interactive desktop:

```powershell
./native-instance-manager/packaging/windows/rehearse-transition.ps1 -CandidateSetup $candidate.Setup -NativeExeSha256 $candidate.NativeExeSha256 -DisposableWindowsVm
```

The manual `windows-transition` input on the existing CI workflow runs this
same build and rehearsal on `dev` with read-only permissions. It does not upload
the candidate. It fails distinctly when the runner has no usable input desktop.

The rehearsal pins the published installer by SHA-256, exercises the real old
GUI and WebView2 storage, checks a deliberately rejected transition, then checks
the successful one: actual native window and repeat launch at the same path,
same uninstall entry, working existing `osler`, exactly two original registry
rows and byte-identical site files. The helper reads only a private copy of the
legacy WebView local storage and exports allowlisted preference fields. The
transaction keeps the old GUI and settings until candidate preflight passes,
retains enough state to restore on failure, and verifies the installed GUI
before removing its private files. It does not rewrite instance folders or the
registry JSON. Other executable/version sources are not trusted as v0.5.0.

This rehearsal launches the candidate directly. The installed v0.5.0 uses the
production stable release feed; drafts and prereleases cannot prove its
in-app discovery. Do not weaken TLS or modify the public release feed for the
rehearsal. Live acceptance after an explicitly authorized stable release is
one action from the existing About card: use its update button and verify the
installed app comes back on the new version. This remains separate from the
runner's offline proof and from the user's Windows desktop warning behavior.

The transition installer has no adjacent `.sig`. It does not use the retired
update-signature private key. Windows code signing and Apple signing are
separate and are not part of this candidate rehearsal. Native-to-native install
and platform-specific package upgrades are subsequent proofs.
