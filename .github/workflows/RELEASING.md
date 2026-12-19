# Cutting an admin app release

A release is one tag, `admin-v<major>.<minor>.<patch>`, pushed at the merge commit
that carries the version bump on `dev`. Pushing the tag is what publishes.

## 1. Bump the version in five places

All five, in one commit:

| File | What to change |
| --- | --- |
| `tauri-admin/tauri.conf.json` | `"version"` |
| `tauri-admin/Cargo.toml` | `[package]` `version` |
| `tauri-admin/Cargo.lock` | the `name = "osler-admin"` entry |
| `tauri-admin/frontend/index.html` | `<div class="version" id="app-version">vX.Y.Z</div>` |
| `tauri-admin/frontend/instance-manager.html` | the same line |

The two windows are the ones that get missed: the app builds and the tag goes out
while the sidebar still shows the old number. The lock file is the other one -
editing `Cargo.toml` alone leaves it stale.

## 2. Check the five before pushing

```
node --test tauri-admin/scripts/check-version-parity.test.mjs
```

It compares all five and also refuses a version a tag cannot name cleanly: plain
`X.Y.Z` only, no `-beta.1`, no build metadata.

## 3. Tag the merge commit, not the bump commit

Merge the bump PR into `dev` with a merge commit, then tag that merge commit:

```
git checkout dev && git pull
git tag -a admin-vX.Y.Z -m "Admin app vX.Y.Z" <merge-commit-sha>
git push origin admin-vX.Y.Z
```

The build runs on whatever the tag points at. A tag on the bump branch's own
commit names a commit that never landed on `dev`, so the release is built from
something nobody reviewed as part of `dev`.

## 4. Watch the run

`.github/workflows/release.yml` starts on the tag push:

- `installers` builds and publishes the release, and only runs for a tag.
- the portable jobs attach their archives to the release it created.
- the packaged Windows build proves `osler` from the command line.

A green run is the finish line. If a job fails after the release exists, the
assets that were already attached stay published: fix the workflow, then re-run
the failed job. Do not delete the release and re-tag it.

To check the packaging without publishing anything, run the workflow manually
(`workflow_dispatch`): it builds and proves the same way and creates no release.

## 4b. The native installer

Since 0.6.0 the release also carries the native Instance Manager's first-install
Windows setup. It is not optional: the app's own update check
(`crates/osler-core/src/desktop_update.rs`) accepts only a release tagged
`admin-v<version>`, marked neither draft nor prerelease, carrying an asset named
exactly `osler-native-<version>-windows-x64-setup.exe`. A release without that
asset updates nobody.

The `native-installer` job in `release.yml` builds it with
`native-instance-manager/packaging/windows/build-installer.ps1`, proves it with
`rehearse-install.ps1` on a clean user and on a machine that already has v0.5.0,
uploads it as an Actions artifact, and on a tag attaches it to the release.

The job never signs. The setup is unsigned until the key holder signs it:

```
signtool sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 /a osler-native-<version>-windows-x64-setup.exe
```

Run it before the tag if the release must be signed on arrival; a manual
`workflow_dispatch` run produces the same file and publishes nothing, which is
where to get it from. There is no `.sig` beside this asset: the native update
check verifies GitHub's own `sha256:` asset digest, not a Tauri signature. The
`.sig` on the release belongs to the Tauri app's updater and stays as it is.

A manual run of the workflow builds and proves the same way and creates no
release, so use it to check the packaging and the asset name before tagging.

Read a green `rehearse-install.ps1` for what it is. Since 0.6.0 the start step
accepts an app that exits on launch when it printed `Error:` plus any of
`Winit|EventLoop|context|display|OpenGL|adapter|GL`, because a CI runner has no
display to draw on. That is a deliberate concession and it is weaker than the
check it replaced: `context` and `GL` are broad enough to accept a real crash
that happens to mention either. The window itself is proven by the native
preview runs and the Linux renders, not by this rehearsal, so a green run here
says the installed binary started from its installed path - not that it starts
on a real desktop.

## 5. Check what the release page shows

Installers for each platform, the portable archives, and the release marked
neither draft nor prerelease. If a platform's archive is missing, the job that
should have attached it failed - look there, not at the build.
