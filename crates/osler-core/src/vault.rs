//! The instance admin credential the upgrade runner holds, in the operating
//! system's own credential vault — Windows Credential Manager or the macOS
//! Keychain — and nowhere else.
//!
//! The credential is an admin-scope API token minted in the instance's admin
//! panel (the same `osler_mcp_` tokens the MCP endpoint accepts; the Worker
//! accepts an admin-scope one on the two instance endpoints the upgrade uses,
//! and on nothing else). It is revocable from that panel, which a stored
//! admin password would not be, and it keeps working when the instance turns
//! Turnstile on, which a scripted password sign-in would not.
//!
//! Rules, in the order they bite:
//!
//! 1. The vault is the only home. There is no file fallback, no environment
//!    fallback and no "remember it in the project folder" — on a platform
//!    with no vault this module refuses in words rather than quietly writing
//!    the token somewhere a backup or a sync could carry it away.
//! 2. One entry per instance folder, named by a hash of its canonical path,
//!    so two instances on one machine never share a credential and the entry
//!    name itself says nothing about the instance.
//! 3. The token is never printed, logged or put on a command line. Callers
//!    get it as a value and hand it to an HTTP header; error sentences name
//!    the vault, never the secret.

use std::path::Path;

#[cfg(any(windows, target_os = "macos"))]
const SERVICE: &str = "osler-instance-manager";

/// What the operator is told when the vault cannot do what was asked. The
/// sentences are the ones the window shows; the token is in none of them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum VaultError {
    /// This platform has no OS credential vault this app will use.
    Unsupported,
    /// What was pasted is not an instance API token.
    NotAToken,
    /// The vault itself refused (locked, denied, unavailable).
    Refused(String),
}

impl VaultError {
    pub fn english(&self) -> String {
        match self {
            VaultError::Unsupported => "This computer has no operating-system credential vault this app can use (Windows Credential Manager or the macOS Keychain), so the instance credential cannot be saved here. Nothing was written to a file instead.".to_string(),
            VaultError::NotAToken => "That is not an instance API token. Mint one in the instance's admin panel (Admin → API tokens) with the admin scope, and paste the whole token, which starts with osler_mcp_.".to_string(),
            VaultError::Refused(why) => format!("The operating-system credential vault refused: {why}. Nothing was saved anywhere else."),
        }
    }
}

/// The shape of a token this app will store: the prefix the Worker mints,
/// then the opaque body. Checked before the vault is touched, so a pasted
/// password or a Cloudflare token is refused by name instead of being saved
/// and failing later as a mysterious 403.
pub fn looks_like_instance_token(value: &str) -> bool {
    let value = value.trim();
    value.len() >= 24
        && value.len() <= 512
        && value.starts_with("osler_mcp_")
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// The vault entry name for one instance folder: a hash of its canonical
/// path, the same naming discipline `secret_store` uses for the deploy
/// settings, so the entry cannot be read as a path and two spellings of one
/// folder land on one entry.
#[cfg(any(windows, target_os = "macos", test))]
fn entry_name(root: &Path) -> Result<String, VaultError> {
    use sha2::{Digest, Sha256};
    let canonical = root
        .canonicalize()
        .map_err(|_| VaultError::Refused("the instance folder no longer exists".to_string()))?;
    // Lowercased on Windows, where the filesystem itself folds case and two
    // spellings are one folder. Nowhere else: on a case-sensitive volume
    // `School` and `school` are two instances, and folding them onto one
    // entry would hand one instance's credential to the other's address.
    #[cfg(windows)]
    let spelling = canonical.to_string_lossy().to_lowercase();
    #[cfg(not(windows))]
    let spelling = canonical.to_string_lossy().into_owned();
    let hex = format!("{:x}", Sha256::digest(spelling.as_bytes()));
    Ok(format!("instance-upgrade-{}", &hex[..32]))
}

#[cfg(any(windows, target_os = "macos"))]
fn entry(root: &Path) -> Result<keyring::Entry, VaultError> {
    keyring::Entry::new(SERVICE, &entry_name(root)?)
        .map_err(|err| VaultError::Refused(err.to_string()))
}

/// The saved credential for this instance, or `None` when none was saved.
/// `None` is a fact the upgrade plan refuses on; a vault that cannot be read
/// is an error, because "could not look" is not "nothing there".
#[cfg(any(windows, target_os = "macos"))]
pub fn read_instance_token(root: &Path) -> Result<Option<String>, VaultError> {
    match entry(root)?.get_password() {
        Ok(value) if looks_like_instance_token(&value) => Ok(Some(value)),
        // Something else is sitting in the entry. Treat it as no credential
        // rather than sending a stranger's secret to the instance.
        Ok(_) => Ok(None),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(VaultError::Refused(err.to_string())),
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn read_instance_token(_root: &Path) -> Result<Option<String>, VaultError> {
    Err(VaultError::Unsupported)
}

/// Save (or replace) the credential, and read it back before calling it
/// saved: a vault that accepted a write it cannot return has not saved
/// anything the upgrade can use.
#[cfg(any(windows, target_os = "macos"))]
pub fn write_instance_token(root: &Path, token: &str) -> Result<(), VaultError> {
    let token = token.trim();
    if !looks_like_instance_token(token) {
        return Err(VaultError::NotAToken);
    }
    let entry = entry(root)?;
    entry
        .set_password(token)
        .map_err(|err| VaultError::Refused(err.to_string()))?;
    match entry.get_password() {
        Ok(saved) if saved == token => Ok(()),
        _ => Err(VaultError::Refused(
            "the vault did not return the credential it was just given".to_string(),
        )),
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn write_instance_token(_root: &Path, token: &str) -> Result<(), VaultError> {
    if !looks_like_instance_token(token) {
        return Err(VaultError::NotAToken);
    }
    Err(VaultError::Unsupported)
}

/// Forget the saved credential. Removing one that is not there is done, not
/// an error: the operator asked for it to be gone and it is gone.
#[cfg(any(windows, target_os = "macos"))]
pub fn delete_instance_token(root: &Path) -> Result<(), VaultError> {
    match entry(root)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(VaultError::Refused(err.to_string())),
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn delete_instance_token(_root: &Path) -> Result<(), VaultError> {
    Err(VaultError::Unsupported)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_workers_own_token_shape_is_stored() {
        assert!(looks_like_instance_token(
            "osler_mcp_0123456789abcdefABCDEF-_"
        ));
        for bad in [
            "",
            "hunter2",
            "osler_mcp_",
            "osler_mcp_short",
            "cfut_0123456789abcdef0123456789abcdef",
            "osler_mcp_has spaces in it........",
            "osler_mcp_0123456789abcdef; rm -rf /",
        ] {
            assert!(!looks_like_instance_token(bad), "{bad:?} must be refused");
        }
        // The refusal names where a real one comes from.
        assert!(VaultError::NotAToken.english().contains("osler_mcp_"));
    }

    #[test]
    fn one_folder_is_one_entry_and_it_is_not_the_path() {
        let dir = tempfile::tempdir().unwrap();
        let name = entry_name(dir.path()).unwrap();
        assert_eq!(name, entry_name(dir.path()).unwrap());
        assert!(name.starts_with("instance-upgrade-"));
        assert!(!name.contains(&dir.path().to_string_lossy().to_string()));
        let other = tempfile::tempdir().unwrap();
        assert_ne!(name, entry_name(other.path()).unwrap());
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    #[test]
    fn a_platform_without_a_vault_refuses_rather_than_writing_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let token = "osler_mcp_0123456789abcdefABCDEF-_";
        assert_eq!(
            read_instance_token(dir.path()),
            Err(VaultError::Unsupported)
        );
        assert_eq!(
            write_instance_token(dir.path(), token),
            Err(VaultError::Unsupported)
        );
        assert_eq!(
            delete_instance_token(dir.path()),
            Err(VaultError::Unsupported)
        );
        // And nothing appeared in the instance folder as a consolation.
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }
}
