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

## 5. Check what the release page shows

Installers for each platform, the portable archives, and the release marked
neither draft nor prerelease. If a platform's archive is missing, the job that
should have attached it failed - look there, not at the build.
