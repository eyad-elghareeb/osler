//! Standing GitHub and Cloudflare credentials on Windows live in the user's
//! Credential Manager. The JSON path remains as a marker for the prior app's
//! layout. Unix stores retain the existing per-user plaintext contract.

use crate::local_file;
use std::{
    fs,
    io::{self, Read},
    path::Path,
};

#[cfg(windows)]
const SERVICE: &str = "osler-admin";
#[cfg(any(windows, test))]
const MARKER: &str = "{\n  \"sealed\": true,\n  \"v\": 1\n}\n";
#[cfg(windows)]
const MAX_SEALED_BYTES: usize = 2000;
const MAX_DOC_BYTES: u64 = 65_536;

fn read_body(path: &Path) -> Result<Option<String>, String> {
    if !local_file::regular_or_missing(path).map_err(state_error)? {
        return Ok(None);
    }
    // Reject the .osler-admin directory itself being a link or junction. A
    // selected checkout may be elsewhere, but not its private settings folder.
    let parent = path
        .parent()
        .ok_or_else(|| "Missing credential directory.".to_string())?;
    let meta = fs::symlink_metadata(parent).map_err(state_error)?;
    if !meta.is_dir() || local_file::is_link(&meta) {
        return Err("The credential directory is not a regular directory.".to_string());
    }
    let mut body = String::new();
    fs::File::open(path)
        .map_err(state_error)?
        .take(MAX_DOC_BYTES + 1)
        .read_to_string(&mut body)
        .map_err(state_error)?;
    if body.len() as u64 > MAX_DOC_BYTES {
        return Err("The credential file is too large.".to_string());
    }
    Ok(Some(body))
}

fn state_error(err: io::Error) -> String {
    format!("Could not access the credential file: {err}")
}

#[cfg(any(windows, test))]
fn is_marker(body: &str) -> Result<bool, String> {
    let Ok(doc) = serde_json::from_str::<serde_json::Value>(body) else {
        return Ok(false);
    };
    if doc.get("sealed").and_then(|v| v.as_bool()) != Some(true) {
        return Ok(false);
    }
    if doc.get("v").and_then(|v| v.as_u64()) != Some(1) {
        return Err("The credential marker has an unsupported version.".to_string());
    }
    Ok(true)
}

#[cfg(windows)]
fn entry_names(path: &Path) -> Result<Vec<String>, String> {
    use sha2::{Digest, Sha256};
    let parent = path.parent().ok_or("Missing credential directory.")?;
    let name = path.file_name().ok_or("Missing credential file name.")?;
    // Resolve the parent even when the marker does not exist yet. Old Tauri
    // hashed the full path on success and the original spelling on failure,
    // so its first write may be registered under the older non-verbatim path.
    let stable = parent.canonicalize().map_err(state_error)?.join(name);
    let canonical = stable.to_string_lossy();
    let original = path.to_string_lossy();
    let mut spellings = vec![canonical.to_string(), original.to_string()];
    if let Some(unc) = canonical.strip_prefix(r"\\?\UNC\") {
        spellings.push(format!(r"\\{unc}"));
    } else if let Some(path) = canonical.strip_prefix(r"\\?\") {
        spellings.push(path.to_owned());
    }
    let mut names = Vec::new();
    for spelling in spellings {
        let hex = format!("{:x}", Sha256::digest(spelling.to_lowercase().as_bytes()));
        let name = hex[..32].to_owned();
        if !names.contains(&name) {
            names.push(name);
        }
    }
    Ok(names)
}

#[cfg(windows)]
fn entry(name: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, name)
        .map_err(|err| format!("Could not open Credential Manager: {err}"))
}

#[cfg(windows)]
fn saved(e: &keyring::Entry) -> Result<Option<String>, String> {
    match e.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(format!("Could not read Credential Manager: {err}")),
    }
}

#[cfg(windows)]
fn read_sealed(path: &Path) -> Result<String, String> {
    for name in entry_names(path)? {
        if let Some(text) = saved(&entry(&name)?)? {
            return Ok(text);
        }
    }
    Err(
        "The Windows credential is missing. Restore it or sign in again; the marker was kept."
            .to_string(),
    )
}

/// Read a recognized credential. On Windows migrate legacy JSON the first
/// time it is used. Failed or unrecognized migration leaves the old file
/// untouched and refuses the operation rather than falling back to another
/// account or pretending its credential was stored.
pub(crate) fn read_migrating<T>(
    path: &Path,
    parse: impl Fn(&str) -> Result<T, String>,
) -> Result<Option<T>, String> {
    let Some(body) = read_body(path)? else {
        return Ok(None);
    };
    #[cfg(windows)]
    {
        if is_marker(&body)? {
            return parse(&read_sealed(path)?).map(Some);
        }
        let _held = local_file::lock(path).map_err(state_error)?;
        // The reader before us might have finished migration while we waited.
        let Some(latest) = read_body(path)? else {
            return Ok(None);
        };
        if is_marker(&latest)? {
            return parse(&read_sealed(path)?).map(Some);
        }
        let parsed = parse(&latest)?;
        write_held(path, &latest)?;
        return Ok(Some(parsed));
    }
    #[cfg(not(windows))]
    parse(&body).map(Some)
}

/// The marker must never replace the plaintext until the OS store confirms
/// the exact bytes. A failure leaves the old file intact. Rollback uses the
/// previous *protected* copy, never rewrites the original as plaintext.
#[cfg(any(windows, test))]
fn commit_sealed(
    body: &str,
    previous: Option<&str>,
    set: impl Fn(&str) -> Result<(), String>,
    get: impl Fn() -> Result<Option<String>, String>,
    clear: impl Fn() -> Result<(), String>,
    replace_marker: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    set(body)?;
    let finish = get().and_then(|actual| {
        if actual.as_deref() == Some(body) {
            replace_marker()
        } else {
            Err("Credential Manager did not return the saved credential.".to_string())
        }
    });
    match finish {
        Ok(()) => Ok(()),
        Err(err) => {
            let undo = match previous {
                Some(before) => set(before),
                None => clear(),
            };
            if undo.is_err() {
                Err(format!(
                    "{err} The previous file was kept; the credential-store rollback also failed."
                ))
            } else {
                Err(err)
            }
        }
    }
}

#[cfg(windows)]
fn write_held(path: &Path, body: &str) -> Result<(), String> {
    if body.len() > MAX_SEALED_BYTES {
        return Err(format!("The credential file exceeds the {MAX_SEALED_BYTES}-byte limit for encrypted storage; the old file was kept."));
    }
    let name = entry_names(path)?
        .into_iter()
        .next()
        .ok_or("Missing credential name.")?;
    let e = entry(&name)?;
    let previous = saved(&e)?;
    commit_sealed(
        body,
        previous.as_deref(),
        |v| {
            e.set_password(v)
                .map_err(|err| format!("Could not store the credential: {err}"))
        },
        || saved(&e),
        || match e.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(format!("Could not clean up the credential: {err}")),
        },
        || local_file::replace(path, MARKER).map_err(state_error),
    )
}

/// Save a credential document using the same path contract as older versions.
#[cfg(windows)]
pub fn write(path: &Path, body: &str) -> Result<(), String> {
    let _held = local_file::lock(path).map_err(state_error)?;
    write_held(path, body)
}

#[cfg(not(windows))]
pub fn write(path: &Path, body: &str) -> Result<(), String> {
    let _held = local_file::lock(path).map_err(state_error)?;
    local_file::replace(path, body).map_err(state_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn only_a_supported_marker_is_treated_as_sealed() {
        assert_eq!(is_marker(MARKER), Ok(true));
        assert_eq!(is_marker(r#"{"token":"fixture"}"#), Ok(false));
        assert!(is_marker(r#"{"sealed":true,"v":999}"#).is_err());
    }

    #[test]
    fn a_successful_verified_move_replaces_plaintext_with_only_a_marker() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("fixture.json");
        fs::write(&file, "legacy fixture").unwrap();
        let store = RefCell::new(None);
        commit_sealed(
            "legacy fixture",
            None,
            |data| {
                *store.borrow_mut() = Some(data.to_owned());
                Ok(())
            },
            || Ok(store.borrow().clone()),
            || {
                *store.borrow_mut() = None;
                Ok(())
            },
            || local_file::replace(&file, MARKER).map_err(state_error),
        )
        .unwrap();
        assert_eq!(fs::read_to_string(file).unwrap(), MARKER);
        assert_eq!(store.into_inner().as_deref(), Some("legacy fixture"));
    }

    #[test]
    fn a_failed_or_unverified_move_preserves_the_plaintext_and_rolls_back_store() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("fixture.json");
        fs::write(&file, "legacy fixture").unwrap();
        for verify_ok in [true, false] {
            let store = RefCell::new(Some("old protected fixture".to_owned()));
            let moved = commit_sealed(
                "legacy fixture",
                Some("old protected fixture"),
                |data| {
                    *store.borrow_mut() = Some(data.to_owned());
                    Ok(())
                },
                || {
                    Ok(if verify_ok {
                        store.borrow().clone()
                    } else {
                        None
                    })
                },
                || {
                    *store.borrow_mut() = None;
                    Ok(())
                },
                || Err("marker replacement failed".to_owned()),
            );
            assert!(moved.is_err());
            assert_eq!(fs::read_to_string(&file).unwrap(), "legacy fixture");
            assert_eq!(store.into_inner().as_deref(), Some("old protected fixture"));
        }
    }
}
