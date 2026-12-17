//! Secrets at rest.
//!
//! Lives in the core because both windows must read and write the same sealed
//! file: a token written by one app and unreadable by the other is how two
//! stores for the same secret start. The file stays the index and the secret
//! stays in the Credential Manager, exactly as it was.
//!
//! Two files in this app hold standing credentials: `.osler-admin/github.json`
//! (a GitHub token with `repo user` scope — read and write on every repo the
//! user can reach) and `.osler-admin/deploy.json` (a Cloudflare API token that
//! deploys the worker, runs migrations and touches R2). Both were written as
//! plaintext JSON with a `0o600` tightening that only exists under
//! `#[cfg(unix)]`, so on Windows the only thing standing between the token and
//! any other process running as that user was the profile ACL.
//!
//! On Windows the secret material now goes to the Credential Manager, which
//! encrypts it with DPAPI under the logged-in user's key — a copy of the file
//! (or of the disk) is useless on another machine or another account. The file
//! stays as the index: it holds the non-secret metadata plus a `sealed` marker,
//! so existence checks, the `.gitignore` entry and the on-disk layout are
//! unchanged.
//!
//! On Unix nothing changes: the caller still writes the file and applies 0600.
//!
//! Reads are backward compatible. A file written before this change has no
//! marker, so it is returned as-is and gets sealed the next time the caller
//! writes it — no migration step, and an interrupted upgrade cannot lose a
//! token.

use std::path::Path;

/// Service name all entries live under in the Credential Manager.
#[cfg(windows)]
const SERVICE: &str = "osler-admin";

/// The Credential Manager caps a generic credential's blob at 2560 bytes.
/// Both files are a few hundred bytes; anything past this limit is refused
/// loudly rather than quietly written to disk in the clear.
const MAX_SEALED_BYTES: usize = 2000;

/// Marker written to the file in place of the secret.
#[cfg(windows)]
fn marker() -> String {
    // `v` so a future format change can be told apart from this one.
    "{\n  \"sealed\": true,\n  \"v\": 1\n}\n".to_string()
}

/// Stable per-file entry name: the absolute path, hashed, so two projects —
/// or the project-local copy and the global fallback — never share an entry.
#[cfg(windows)]
fn entry_name(path: &Path) -> String {
    use sha2::{Digest, Sha256};
    let key = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let mut hasher = Sha256::new();
    hasher.update(key.to_string_lossy().to_lowercase().as_bytes());
    let digest = hasher.finalize();
    let hex: String = digest.iter().map(|b| format!("{:02x}", b)).collect();
    hex[..32].to_string()
}

#[cfg(windows)]
fn entry(path: &Path) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, &entry_name(path)).map_err(|e| e.to_string())
}

/// Read a secret document. `None` when the file is absent, when it is sealed
/// and the credential store no longer has the secret, or when the read fails.
#[cfg(windows)]
pub fn read(path: &Path) -> Option<String> {
    let body = std::fs::read_to_string(path).ok()?;
    let is_marker = serde_json::from_str::<serde_json::Value>(&body)
        .ok()
        .and_then(|v| v.get("sealed").and_then(|s| s.as_bool()))
        .unwrap_or(false);
    if !is_marker {
        // Legacy plaintext file — still readable, sealed on its next write.
        return Some(body);
    }
    entry(path).ok()?.get_password().ok()
}

/// Write a secret document. On Windows the body goes to the Credential
/// Manager and the file keeps only the marker; on Unix the caller's own
/// 0600 handling is untouched.
///
/// Ordering matters and is the whole point of this function. The secret is set
/// FIRST and the marker second, because a marker without a secret reads as
/// "sealed, and the store has nothing" (a lost credential the user is asked to
/// re-enter) while a secret without a marker reads as the old plaintext file
/// still being live — a copy of a real credential left on disk next to a live
/// one. So if the marker cannot be written, the secret is rolled back to what
/// it was, any plaintext file is removed, and the call fails loudly: nothing is
/// left that is half-migrated.
#[cfg(windows)]
pub fn write(path: &Path, body: &str) -> Result<(), String> {
    if body.len() > MAX_SEALED_BYTES {
        return Err(format!(
            "This configuration is {} bytes, past the {}-byte limit for encrypted storage. Split it, or remove unused fields, rather than storing it unencrypted.",
            body.len(),
            MAX_SEALED_BYTES
        ));
    }
    let e = entry(path)?;
    // What the store held before this write, so a failed marker write can put
    // it back instead of leaving the new secret behind an index that does not
    // describe it.
    let previous = e.get_password().ok();
    e.set_password(body).map_err(|err| format!("Could not store the secret: {err}"))?;
    if let Err(err) = std::fs::write(path, marker()) {
        let rolled_back = match previous {
            Some(old) => e.set_password(&old).is_ok(),
            None => e.delete_credential().is_ok(),
        };
        // Never leave a plaintext copy behind: without the marker, read() would
        // hand it back as if it were current.
        let _ = std::fs::remove_file(path);
        return Err(format!(
            "Could not write the sealed marker at {}: {err}. The stored secret was {}. Sign in again to store it.",
            path.display(),
            if rolled_back { "rolled back" } else { "left in place, because the rollback also failed" }
        ));
    }
    Ok(())
}

/// Forget a secret: the credential store entry and the marker file.
#[cfg(windows)]
pub fn forget(path: &Path) {
    if let Ok(e) = entry(path) {
        let _ = e.delete_credential();
    }
    let _ = std::fs::remove_file(path);
}

#[cfg(not(windows))]
pub fn read(path: &Path) -> Option<String> {
    std::fs::read_to_string(path).ok()
}

#[cfg(not(windows))]
pub fn write(path: &Path, body: &str) -> Result<(), String> {
    std::fs::write(path, body).map_err(|e| e.to_string())
}

#[cfg(not(windows))]
pub fn forget(path: &Path) {
    let _ = std::fs::remove_file(path);
}
