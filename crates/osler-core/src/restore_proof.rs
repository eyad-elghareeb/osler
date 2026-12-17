//! Read the instance's saved scratch-restore rehearsal. No network or writes.

use std::path::{Path, PathBuf};

pub const PROOF_TTL_SECS: u64 = 24 * 60 * 60;

pub fn proof_file(root: &Path) -> PathBuf {
    crate::deploy::admin_dir(root).join("d1-restore-proof.json")
}

#[derive(Debug, serde::Deserialize, PartialEq, Eq)]
pub struct Proof {
    pub at: u64,
    pub ok: bool,
    #[serde(default)]
    pub scratch: String,
}

impl Proof {
    pub fn is_fresh(&self, now: u64) -> bool {
        self.ok
            && self.at != 0
            && now
                .checked_sub(self.at)
                .is_some_and(|age| age <= PROOF_TTL_SECS)
    }
}

/// Keep the gate fail-closed for missing, unreadable, old and future records.
pub fn proof_is_fresh(text: &str, now: u64) -> bool {
    serde_json::from_str::<Proof>(text).is_ok_and(|proof| proof.is_fresh(now))
}

/// A missing record is different from one we could not read or parse.
pub fn read(root: &Path) -> std::io::Result<Option<Proof>> {
    let text = match std::fs::read_to_string(proof_file(root)) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    serde_json::from_str(&text)
        .map(Some)
        .map_err(std::io::Error::other)
}

#[cfg(test)]
mod restore_proof_tests {
    use super::*;

    const DAY: u64 = 24 * 60 * 60;

    #[test]
    fn a_check_from_today_counts_and_yesterdays_does_not() {
        let now = 1_800_000_000u64;
        let fresh = format!(
            r#"{{"at": {}, "ok": true, "scratch": "osler-restore-check-1"}}"#,
            now - 60
        );
        assert!(proof_is_fresh(&fresh, now));
        let old = format!(r#"{{"at": {}, "ok": true}}"#, now - DAY - 1);
        assert!(!proof_is_fresh(&old, now));
        // Exactly on the boundary still counts; one second later does not.
        let edge = format!(r#"{{"at": {}, "ok": true}}"#, now - DAY);
        assert!(proof_is_fresh(&edge, now));
        assert!(!proof_is_fresh(&edge, now + 1));
    }

    #[test]
    fn a_failed_or_unreadable_check_is_never_proof() {
        let now = 1_800_000_000u64;
        assert!(!proof_is_fresh(r#"{"at": 1799999999, "ok": false}"#, now));
        assert!(!proof_is_fresh(r#"{"at": 1799999999}"#, now));
        assert!(!proof_is_fresh("", now));
        assert!(!proof_is_fresh("not json", now));
    }

    #[test]
    fn a_clock_that_jumped_backwards_does_not_make_a_proof_eternal() {
        let now = 1_800_000_000u64;
        let future = format!(r#"{{"at": {}, "ok": true}}"#, now + 3600);
        assert!(!proof_is_fresh(&future, now));
    }

    #[test]
    fn a_missing_file_is_not_an_unreadable_one_and_the_read_does_not_rewrite_it() {
        let root = std::env::temp_dir().join(format!("osler-proof-{}", std::process::id()));
        let path = proof_file(&root);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let now = 1_800_000_000;
        assert!(read(&root).unwrap().is_none());
        std::fs::write(&path, "malformed").unwrap();
        assert!(read(&root).is_err());
        let record = r#"{"ok":true,"at":1799999999,"scratch":"fixture"}"#;
        std::fs::write(&path, record).unwrap();
        let proof = read(&root).unwrap().unwrap();
        assert!(proof.is_fresh(now));
        assert_eq!(std::fs::read_to_string(path).unwrap(), record);
        std::fs::remove_dir_all(root).unwrap();
    }
}
