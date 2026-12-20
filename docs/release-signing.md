# Release signing

An installed Osler Instance Manager runs an update only when the release carries a
manifest signed by the key this build was compiled with. Everything below is the
setup for that, the per-release routine, and what happens to copies that predate it.

What it protects: a stolen repository token, a workflow edited by someone who is not
the owner, or a release asset replaced after publication. What it does not: a
compromised signing key, a compromised maintainer account that can also approve the
signing environment, or a machine that is already running someone else's code.

## One-time setup

Steps 1-3 happen on your own machine and in the GitHub UI; nothing here is automated,
because the private key must never be produced by CI.

1. **Make the keypair, off the repository.** On a machine you control, outside the
   checkout:

   ```
   openssl genpkey -algorithm ed25519 -out osler-update-key.pem
   chmod 600 osler-update-key.pem
   openssl pkey -in osler-update-key.pem -pubout -outform DER | tail -c 32 | base64 -w0
   ```

   The second command prints 44 characters. That is the public key. Keep the `.pem`
   somewhere offline: losing it means every installed copy can only be updated by a
   build carrying a new key, which is the same manual step as the bootstrap below.

2. **Put the private half in a GitHub environment secret.**
   - Repository > Settings > Environments > New environment, name it exactly
     `release-signing`.
   - Under Environment secrets, add `OSLER_UPDATE_SIGNING_KEY`. Its value is the
     base64 of the key file: `base64 -w0 osler-update-key.pem`. One line, no
     newlines, no quotes.
   - Under Environment protection rules, tick **Required reviewers** and add a
     reviewer. If you are the only maintainer, GitHub will let you approve your own
     run unless **Prevent self-review** is on; with one person that setting only
     stops accidental self-approval, so treat the reviewer gate as protection
     against a second compromised account, not against your own.

3. **Publish the public half as a repository variable.**
   - Settings > Secrets and variables > Actions > Variables > New repository
     variable: name `OSLER_UPDATE_PUBKEY`, value is the 44-character string from
     step 1. It is public, so it is a variable, not a secret.
   - The release workflow refuses to build without it: a keyless build would refuse
     every update, and shipping one would strand its installs.

4. **Only tags on main get signed.** Nothing to configure; the `sign-release` job
   fetches `main` and fails when the tagged commit is not an ancestor of it.

## Per release

```
git tag admin-v0.6.1 <commit on main>
git push origin admin-v0.6.1
```

`native-installer` builds, proves and publishes the setup. `sign-release` then runs in
the `release-signing` environment: after a reviewer approves, it writes
`osler-native-0.6.1-windows-x64-setup.exe.manifest`, signs it with the environment
secret, checks its own signature against the public half, and uploads both files to
the release.

The manifest is exactly these six lines, with a trailing newline:

```
osler-update-manifest v1
version=0.6.1
platform=windows-x64
asset=osler-native-0.6.1-windows-x64-setup.exe
size=5665708
sha256=<64 lowercase hex>
```

The app parses that text strictly, verifies the detached Ed25519 signature against the
compiled-in key, and requires the manifest to describe exactly the asset the release
offers: same name, size and digest. Only then does it download, check the bytes, and
run the installer.

## What the app does when it refuses

Settings > About checks the newest release. The refusal is shown in the card, in the
window's language, and nothing is downloaded:

- **A newer release with no manifest or signature**: "Version X is newer, but its
  release carries no signature, so this app will not offer it. Open the release page
  and install it yourself."
- **A signature that does not match this build's key**: "the release's signature does
  not match this build's key. Nothing was downloaded or run."
- **A manifest that describes a different file**: "the signed manifest describes a
  different file than the one published. Nothing was downloaded or run."
- **A build with no key compiled in**: "this build has no update key, so it cannot
  check an update. Open the release page and install it yourself."
- **A download that does not match**: "the downloaded file is not the one the manifest
  names. It was deleted, and nothing was run."

A missing signature is a refusal, never a warning, and never a silent no-op.

## Copies that predate the key

A copy installed before the first key-bearing release cannot verify anything, so its
first move is manual. Do this once per machine:

1. Open the release page for the new version and note the setup file name.
2. Download `osler-native-<version>-windows-x64-setup.exe.manifest` and its `.sig`,
   and the setup itself.
3. Check the setup's size and SHA-256 against the manifest (`Get-FileHash -Algorithm
   SHA256`), and confirm the manifest's `version` and `asset` are the ones you are
   installing.
4. Run the setup.
5. Every later update from that install verifies signatures in the app.

Record which version was the first key-bearing one; that is the anchor. A machine that
skips it and installs a later release manually is fine too, as long as the same check
in step 3 is done by hand.

## Rotating the key

Compile the new public key in the same release that signs with the new private key, and
keep the old public key in the verifier for one release so a machine mid-update is not
stranded. Publish both keys as `OSLER_UPDATE_PUBKEY` values (comma-separated), switch
the environment secret, and drop the old key from the verifier in the release after
that. Until the verifier accepts a second key, rotation and the first key-bearing
release are the same kind of manual step as the bootstrap.
