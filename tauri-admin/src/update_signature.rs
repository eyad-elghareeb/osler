//! Detached-signature verification for downloaded update assets (R3).
//!
//! Today an update asset is trusted because the GitHub API said so: the size and
//! the SHA-256 both come from the same response that names the download, so
//! anyone who can publish to the repository can publish a file and a matching
//! digest. The digest proves the bytes arrived intact; it says nothing about who
//! made them. A signature is what closes that gap.
//!
//! WIRED, AND OFF BY DEFAULT. The fetch-and-check is in
//! `app_update::download_verified`; what is his to do, in order:
//!
//! 1. Generate a keypair once, and keep the private half off this machine:
//!    `minisign -G -p osler-update.pub -s osler-update.key`, or with dryoc/ed25519
//!    a raw 32-byte public key and a 64-byte detached signature per release.
//!    The private half belongs wherever the release is cut (CI secret, or his
//!    machine); losing it means every installed copy can only be updated by
//!    shipping a build with a new key compiled in.
//! 2. Put the public half where the build can see it: `OSLER_UPDATE_PUBKEY`
//!    (base64, 32 bytes) as a build-time environment variable, and build with
//!    `--features update-signing` (Cargo.toml). Without both, this module
//!    reports NotConfigured and the app behaves exactly as it does today.
//! 3. Publish the signature as a release asset named `<asset name>.sig` next to
//!    the installer, then wire the call: `app_update::download_verified` has the
//!    exact place marked, and `check_file` below is the whole check.
//!
//! Fetching the `.sig` asset is wired in `app_update`: `pick_asset` carries
//! the matching `<asset>.sig` entry on the picked asset (and never picks it as
//! the installer), and `download_verified` downloads it and calls `check_file`
//! on the installer after the digest check, before the rename into place.

#![allow(dead_code)]

/// Suffix of the signature asset that sits next to an installer.
pub const SIGNATURE_SUFFIX: &str = ".sig";

/// What the signature check concluded for one download.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignatureState {
    /// Built without `update-signing`, or built without a public key: the digest
    /// is the only check, exactly as before this module existed.
    NotConfigured,
    /// A key is configured and the signature matched.
    Verified,
}

/// The public half compiled into this build, base64, or `None`.
///
/// A build-time env var on purpose: a public key that can be changed at runtime
/// is not a trust anchor, it is a setting an attacker with file access can also
/// change.
pub fn configured_pubkey() -> Option<&'static str> {
    let raw = option_env!("OSLER_UPDATE_PUBKEY")?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Whether this build verifies signatures at all: the feature is compiled in
/// AND a public key is present. The window can show this without pretending to
/// have verified anything.
pub fn signing_enabled() -> bool {
    cfg!(feature = "update-signing") && configured_pubkey().is_some()
}

/// Verify one downloaded file against a detached base64 Ed25519 signature.
///
/// Returns Ok(()) when the bytes match the signature under the compiled-in key.
/// Every failure is a refusal code the window can translate, in the same shape
/// as the digest refusals in `app_update`.
#[cfg(feature = "update-signing")]
pub fn check_file(path: &std::path::Path, signature_b64: &str) -> Result<(), String> {
    use base64::Engine;
    use dryoc::sign::{PublicKey, Signature, VecSignedMessage};

    let pubkey_b64 = configured_pubkey().ok_or_else(|| "update_signature_not_configured".to_string())?;
    let engine = base64::engine::general_purpose::STANDARD;

    let pk_raw = engine
        .decode(pubkey_b64.trim())
        .map_err(|_| "update_signature_bad_pubkey".to_string())?;
    let sig_raw = engine
        .decode(signature_b64.trim())
        .map_err(|_| "update_signature_bad_signature".to_string())?;

    let pk_bytes: [u8; 32] = pk_raw
        .as_slice()
        .try_into()
        .map_err(|_| "update_signature_bad_pubkey".to_string())?;
    let sig_bytes: [u8; 64] = sig_raw
        .as_slice()
        .try_into()
        .map_err(|_| "update_signature_bad_signature".to_string())?;

    let message = std::fs::read(path).map_err(|e| format!("update_signature_read_failed:{e}"))?;
    // dryoc 0.7: keys are StackByteArray wrappers built from the array, and
    // detached verification is SignedMessage::verify over (signature, message).
    let public_key = PublicKey::from(&pk_bytes);
    let signature = Signature::from(&sig_bytes);
    VecSignedMessage::from_parts(signature, message)
        .verify(&public_key)
        .map_err(|_| "update_signature_mismatch".to_string())
}

/// Built without the feature: a key cannot be verified, so a build that has one
/// compiled in refuses rather than silently skipping the check.
#[cfg(not(feature = "update-signing"))]
pub fn check_file(_path: &std::path::Path, _signature_b64: &str) -> Result<(), String> {
    if configured_pubkey().is_some() {
        return Err("update_signature_feature_disabled".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_build_without_a_key_is_not_configured() {
        // The tree ships no key, so this is the state every release build is in
        // until he generates one and compiles it in.
        assert_eq!(configured_pubkey(), None);
        assert!(!signing_enabled());
        // Default build: nothing to verify with, digest-only, check passes.
        // Feature build: fail closed — a refused check, never a silent skip.
        #[cfg(not(feature = "update-signing"))]
        assert_eq!(check_file(std::path::Path::new("/nonexistent"), "AAAA"), Ok(()));
        #[cfg(feature = "update-signing")]
        assert_eq!(
            check_file(std::path::Path::new("/nonexistent"), "AAAA"),
            Err("update_signature_not_configured".to_string())
        );
    }

    #[test]
    fn a_compiled_in_key_without_the_feature_refuses() {
        // Only meaningful in a build that compiled a key in (OSLER_UPDATE_PUBKEY
        // set at build time): without the feature such a build must refuse
        // rather than silently skip back to digest-only.
        if configured_pubkey().is_none() {
            return;
        }
        #[cfg(not(feature = "update-signing"))]
        assert_eq!(
            check_file(std::path::Path::new("/nonexistent"), "AAAA"),
            Err("update_signature_feature_disabled".to_string())
        );
    }
}
