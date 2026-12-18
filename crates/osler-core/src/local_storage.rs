//! Read the legacy window's preferences straight out of its Local Storage
//! database, offline.
//!
//! The old admin app is a Tauri window: its settings live in the browser's
//! Local Storage, which is a LevelDB under the app's data directory. Reading it
//! directly needs no window, no cold browser start and no headless behaviour,
//! and it reads the copy the transition already makes rather than the live
//! directory.
//!
//! Chromium stores each entry under `_<origin>\0<key>` and, since the format was
//! revised, also under `_<origin>\0\x01<key>`. A value carries a one-byte
//! encoding marker: `\x00` for UTF-16 and `\x01` for single-byte text.
//!
//! Two rules matter more than the decoding. Only the legacy origin's own entries
//! may supply a setting, because a page from any other origin can write the same
//! key name. And anything ambiguous or unreadable is refused rather than
//! defaulted: reporting a migration on top of defaults would be worse than
//! refusing to migrate.

use std::collections::BTreeMap;
use std::path::Path;

use rusty_leveldb::{CompressorList, Options, DB};

/// The origin the legacy window ran on. Entries from anywhere else are ignored.
pub const LEGACY_ORIGIN: &str = "http://tauri.localhost";

/// The only keys the handoff is allowed to carry, exactly as the in-app export
/// lists them.
pub const PREFERENCE_KEYS: &[&str] = &[
    "osler-admin-lang",
    "osler-admin-theme",
    "osler-admin-project-root",
    "osler-admin-console-base",
    "osler-actions-repo",
    "osler-actions-ref",
    "osler-actions-instance",
    "osler-admin-migrate-repo",
    "osler-admin-migrate-ref",
];

#[derive(Debug, PartialEq, Eq)]
pub enum ReadError {
    /// There is no Local Storage database to read. The caller falls back.
    Missing,
    /// The database is there but could not be read.
    Unreadable(String),
    /// The same setting is present twice, in both encodings, with different
    /// values. One of them is stale and there is no honest way to choose.
    Ambiguous(String),
    /// An entry that should hold a preference holds something that does not
    /// decode.
    Corrupt(String),
}

impl std::fmt::Display for ReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ReadError::Missing => write!(f, "The old app's saved preferences are not present."),
            ReadError::Unreadable(why) => {
                write!(f, "The old app's saved preferences could not be read: {why}")
            }
            ReadError::Ambiguous(key) => write!(
                f,
                "The old app's saved preference {key} is present twice with different values."
            ),
            ReadError::Corrupt(key) => write!(
                f,
                "The old app's saved preference {key} does not hold readable text."
            ),
        }
    }
}

/// One decoded entry, before the newest-wins rule is applied.
struct Entry {
    value: String,
    /// True for the `\0\x01` key form, which supersedes the older one.
    current: bool,
}

/// Read every allowlisted preference written by the legacy origin.
pub fn read_preferences(dir: &Path) -> Result<BTreeMap<String, String>, ReadError> {
    if !dir.is_dir() {
        return Err(ReadError::Missing);
    }
    let mut options = Options::default();
    // Never create a database here: this reads a copy of somebody's profile.
    options.create_if_missing = false;
    // Chromium compresses blocks with snappy.
    let mut compressors = CompressorList::new();
    compressors.set(rusty_leveldb::compressor::SnappyCompressor);
    options.compressor_list = std::rc::Rc::new(compressors);
    let mut db = DB::open(dir, options).map_err(|e| ReadError::Unreadable(e.err))?;
    let mut iter = db
        .new_iter()
        .map_err(|e| ReadError::Unreadable(e.err))?;

    let mut found: BTreeMap<String, Entry> = BTreeMap::new();
    while let Some((raw_key, raw_value)) = rusty_leveldb::LdbIterator::next(&mut iter) {
        let Some((origin, key, current)) = split_key(&raw_key) else {
            continue;
        };
        // Exact origin, not a suffix or a name that merely contains it.
        if origin != LEGACY_ORIGIN.as_bytes() {
            continue;
        }
        let Ok(key) = std::str::from_utf8(key) else {
            continue;
        };
        if !PREFERENCE_KEYS.contains(&key) {
            continue;
        }
        let value = decode_value(&raw_value).ok_or_else(|| ReadError::Corrupt(key.to_string()))?;
        if value.trim().is_empty() || value.chars().any(char::is_control) {
            return Err(ReadError::Corrupt(key.to_string()));
        }
        match found.get(key) {
            None => {
                found.insert(
                    key.to_string(),
                    Entry { value, current },
                );
            }
            Some(existing) => {
                if existing.value != value {
                    return Err(ReadError::Ambiguous(key.to_string()));
                }
                // Same value in both encodings: keep the newer form's entry.
                if current && !existing.current {
                    found.insert(
                        key.to_string(),
                        Entry { value, current },
                    );
                }
            }
        }
    }
    Ok(found.into_iter().map(|(k, e)| (k, e.value)).collect())
}

/// `_<origin>\0<key>` and `_<origin>\0\x01<key>`. Returns the origin, the key
/// name and whether this is the newer form.
fn split_key(raw: &[u8]) -> Option<(&[u8], &[u8], bool)> {
    let rest = raw.strip_prefix(b"_")?;
    let split = rest.iter().position(|byte| *byte == 0)?;
    let origin = &rest[..split];
    let after = &rest[split + 1..];
    match after.split_first() {
        Some((1, key)) => Some((origin, key, true)),
        _ => Some((origin, after, false)),
    }
}

/// A value's first byte says how the rest is encoded: `\x00` UTF-16,
/// `\x01` single-byte text.
fn decode_value(raw: &[u8]) -> Option<String> {
    match raw.split_first() {
        Some((0, body)) => {
            if body.len() % 2 != 0 {
                return None;
            }
            let units: Vec<u16> = body
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect();
            String::from_utf16(&units).ok()
        }
        Some((1, body)) => Some(body.iter().map(|byte| *byte as char).collect()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    fn scratch() -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "osler-local-storage-{}-{n}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn key(origin: &str, name: &str, current: bool) -> Vec<u8> {
        let mut out = vec![b'_'];
        out.extend_from_slice(origin.as_bytes());
        out.push(0);
        if current {
            out.push(1);
        }
        out.extend_from_slice(name.as_bytes());
        out
    }

    fn utf16(value: &str) -> Vec<u8> {
        let mut out = vec![0u8];
        for unit in value.encode_utf16() {
            out.extend_from_slice(&unit.to_le_bytes());
        }
        out
    }

    fn single(value: &str) -> Vec<u8> {
        let mut out = vec![1u8];
        out.extend(value.bytes());
        out
    }

    fn write(dir: &Path, entries: &[(Vec<u8>, Vec<u8>)]) {
        let mut options = Options::default();
        options.create_if_missing = true;
        let mut db = DB::open(dir, options).unwrap();
        for (k, v) in entries {
            db.put(k, v).unwrap();
        }
        db.flush().unwrap();
    }

    #[test]
    fn reads_both_preferences_the_window_wrote() {
        let dir = scratch();
        write(
            &dir,
            &[
                (
                    key(LEGACY_ORIGIN, "osler-admin-theme", true),
                    utf16("light"),
                ),
                (
                    key(LEGACY_ORIGIN, "osler-admin-lang", true),
                    single("ar"),
                ),
            ],
        );
        let read = read_preferences(&dir).unwrap();
        assert_eq!(read.get("osler-admin-theme").unwrap(), "light");
        assert_eq!(read.get("osler-admin-lang").unwrap(), "ar");
    }

    #[test]
    fn reads_the_older_key_form_too() {
        let dir = scratch();
        write(
            &dir,
            &[(
                key(LEGACY_ORIGIN, "osler-admin-theme", false),
                utf16("dark"),
            )],
        );
        let read = read_preferences(&dir).unwrap();
        assert_eq!(read.get("osler-admin-theme").unwrap(), "dark");
    }

    #[test]
    fn an_agreeing_entry_in_both_forms_is_read_once() {
        let dir = scratch();
        write(
            &dir,
            &[
                (
                    key(LEGACY_ORIGIN, "osler-admin-theme", false),
                    utf16("light"),
                ),
                (
                    key(LEGACY_ORIGIN, "osler-admin-theme", true),
                    utf16("light"),
                ),
            ],
        );
        let read = read_preferences(&dir).unwrap();
        assert_eq!(read.get("osler-admin-theme").unwrap(), "light");
    }

    #[test]
    fn another_origin_cannot_supply_a_setting() {
        let dir = scratch();
        write(
            &dir,
            &[
                (
                    key(LEGACY_ORIGIN, "osler-admin-theme", true),
                    utf16("light"),
                ),
                // Same key name, different origin, value the fixture wants to
                // see migrate: it must never be used.
                (
                    key("http://elsewhere.example", "osler-admin-theme", true),
                    utf16("dark"),
                ),
                (
                    key("http://tauri.localhost.evil.example", "osler-admin-lang", true),
                    utf16("en"),
                ),
            ],
        );
        let read = read_preferences(&dir).unwrap();
        assert_eq!(read.get("osler-admin-theme").unwrap(), "light");
        assert!(read.get("osler-admin-lang").is_none());
    }

    #[test]
    fn keys_outside_the_allowlist_are_ignored() {
        let dir = scratch();
        write(
            &dir,
            &[
                (
                    key(LEGACY_ORIGIN, "osler-admin-theme", true),
                    utf16("light"),
                ),
                (
                    key(LEGACY_ORIGIN, "cloudflare-api-token", true),
                    utf16("secret"),
                ),
            ],
        );
        let read = read_preferences(&dir).unwrap();
        assert_eq!(read.len(), 1);
        assert!(!read.contains_key("cloudflare-api-token"));
    }

    #[test]
    fn two_forms_that_disagree_are_refused() {
        let dir = scratch();
        write(
            &dir,
            &[
                (
                    key(LEGACY_ORIGIN, "osler-admin-theme", false),
                    utf16("dark"),
                ),
                (
                    key(LEGACY_ORIGIN, "osler-admin-theme", true),
                    utf16("light"),
                ),
            ],
        );
        assert_eq!(
            read_preferences(&dir),
            Err(ReadError::Ambiguous("osler-admin-theme".into()))
        );
    }

    #[test]
    fn a_value_that_does_not_decode_is_refused() {
        let dir = scratch();
        write(
            &dir,
            &[(
                key(LEGACY_ORIGIN, "osler-admin-theme", true),
                vec![0u8, 0x6c, 0x00, 0x69],
            )],
        );
        assert_eq!(
            read_preferences(&dir),
            Err(ReadError::Corrupt("osler-admin-theme".into()))
        );
    }

    #[test]
    fn an_unknown_encoding_marker_is_refused() {
        let dir = scratch();
        write(
            &dir,
            &[(
                key(LEGACY_ORIGIN, "osler-admin-theme", true),
                vec![7u8, b'l', b'i', b'g', b'h', b't'],
            )],
        );
        assert_eq!(
            read_preferences(&dir),
            Err(ReadError::Corrupt("osler-admin-theme".into()))
        );
    }

    #[test]
    fn an_empty_value_is_refused_rather_than_treated_as_unset() {
        let dir = scratch();
        write(
            &dir,
            &[(
                key(LEGACY_ORIGIN, "osler-admin-theme", true),
                utf16("   "),
            )],
        );
        assert_eq!(
            read_preferences(&dir),
            Err(ReadError::Corrupt("osler-admin-theme".into()))
        );
    }

    #[test]
    fn no_database_is_missing_not_empty() {
        let dir = scratch().join("absent");
        assert_eq!(read_preferences(&dir), Err(ReadError::Missing));
    }
}
