# Cutting a release

A release is one tag, `admin-v<major>.<minor>.<patch>`, pushed at a commit on
`dev`. Pushing the tag is what publishes. The tag name is not decorative: the
app's own update check (`crates/osler-core/src/desktop_update.rs`) reads only
`admin-v*` tags, ignores drafts and prereleases, and looks for one asset whose
name it computes - `osler-native-<version>-windows-x64-setup.exe`.

## 1. The version lives in one place

`native-instance-manager/Cargo.toml`:

```toml
[package]
name = "osler-instance-manager"
version = "0.6.0"
```

That number is what the window shows, what the setup registers as
`DisplayVersion`, what the asset name carries, and what `next.config.ts` bakes
into the site as `NEXT_PUBLIC_OSLER_VERSION` for the About panel. There is
nothing else to bump: the Tauri app and its five-place bump went with the app.

Change it in its own commit on `dev` before the tag.

## 2. Check the tree before tagging

```bash
cargo test --manifest-path crates/osler-core/Cargo.toml --release
cargo test --manifest-path native-instance-manager/Cargo.toml --release
cargo build --manifest-path native-instance-manager/Cargo.toml --release --locked
(cd cloudflare/worker && npm test)
```

The release job also asserts that the tag and the manifest agree, and stops if
they do not.

## 3. Write the notes

A release also carries `<setup>.manifest` and `<setup>.manifest.sig`, produced by
the `sign-release` job in the `release-signing` environment. The key setup and
what the app does with it are in [`docs/release-signing.md`](../../docs/release-signing.md).

`native-instance-manager/RELEASE-NOTES.md` is published verbatim as the release
body. Update its heading and its contents in the same commit as the version.
Keep two lines in it, every release:

- that the installer is unsigned, so Windows SmartScreen may warn once;
- what the Migrations controls refuse and why, until they no longer do.

## 4. Tag a commit on `dev`

```bash
git checkout dev && git pull
git tag -a admin-v0.6.0 -m "Osler Instance Manager 0.6.0"
git push origin admin-v0.6.0
```

## 5. Watch the run

`.github/workflows/release.yml` is one job. It builds the setup, proves the
command line inside it answers a shell and refuses a bad command line with exit
2, proves the setup on a clean Windows user and against a machine that already
has v0.5.0 registered, uploads the setup as an artifact, and on a tag creates the
release with that one asset.

A manual run (`workflow_dispatch`) does everything except create the release, so
use it to check the packaging and the asset name before tagging.

If the job fails after the release exists, the asset that was already attached
stays published: fix the job, then re-run it. Do not delete the release and
re-tag it.

## 6. Check the release page

One asset, `osler-native-<version>-windows-x64-setup.exe`, on a release marked
neither draft nor prerelease. That is what an installed app will offer its user
on the next check.

## Signing

The job does not sign. If the build should arrive signed, sign it before the tag
(or sign the artifact and re-upload it):

```
signtool sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 /a osler-native-<version>-windows-x64-setup.exe
```

There is no `.sig` beside this asset: the app verifies the SHA-256 digest GitHub
returns for the file, not a Tauri signature.

## A machine that still has 0.5.0

The setup refuses to install beside the old Tauri app rather than leaving two
windows that disagree about the same instances. Uninstall the old app from
Settings > Apps first. The instance list it kept in
`%APPDATA%\com.osler.admin\instances.json` is read by the native app unchanged,
so the instances and their folders stay where they are.
