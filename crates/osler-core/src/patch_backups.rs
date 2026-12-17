//! Read-only enumeration of updater copies. A listing is not verification
//! that a snapshot is complete, intact or safe to restore.

use crate::core_sync::{guarded_path, linked};
use serde::{Deserialize, Serialize};
use std::{fs, io, path::Path};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackupEntry {
    pub id: String,
    pub timestamp: u64,
    pub formatted_date: String,
    pub path: String,
    pub file_count: usize,
}

/// Return the Tauri local-source snapshots and, when requested, the separate
/// GitHub updater copies. The backup directory and entries are checked for links.
/// Reads metadata only, and never creates a backup directory.
pub fn list(root: &Path, include_core: bool) -> Result<Vec<BackupEntry>, String> {
    let root = root.canonicalize().map_err(|error| error.to_string())?;
    if guarded_path(&root, ".osler-backup", true)?.is_none() {
        return Ok(Vec::new());
    }
    let mut entries = Vec::new();
    let result = (|| -> io::Result<()> {
        for entry in fs::read_dir(root.join(".osler-backup"))? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(id) = name.to_str() else { continue };
            let suffix = id.strip_prefix("backup-").or_else(|| {
                if include_core {
                    id.strip_prefix("core-")
                } else {
                    None
                }
            });
            let Some(timestamp) = suffix
                .filter(|suffix| !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|suffix| suffix.parse::<u64>().ok())
            else {
                continue;
            };
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)?;
            if !meta.is_dir() || linked(&meta) {
                continue;
            }
            entries.push(BackupEntry {
                id: id.into(),
                timestamp,
                formatted_date: crate::d1_bookmarks::format_epoch(timestamp),
                path: path.to_string_lossy().into_owned(),
                file_count: count_regular_files(&path)?,
            });
        }
        Ok(())
    })();
    result.map_err(|error| format!("Could not read saved update copies: {error}"))?;
    entries.sort_by(|a, b| b.timestamp.cmp(&a.timestamp).then_with(|| a.id.cmp(&b.id)));
    Ok(entries)
}

fn count_regular_files(root: &Path) -> io::Result<usize> {
    let mut count = 0;
    let mut dirs = vec![root.to_path_buf()];
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            let meta = fs::symlink_metadata(&path)?;
            if linked(&meta) {
                continue;
            }
            if meta.is_dir() {
                dirs.push(path);
            } else if meta.is_file() {
                count += 1;
            }
        }
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(std::path::PathBuf);
    impl Fixture {
        fn new() -> Self {
            use std::sync::atomic::{AtomicUsize, Ordering};
            static SEQ: AtomicUsize = AtomicUsize::new(0);
            let seq = SEQ.fetch_add(1, Ordering::Relaxed);
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "osler-patch-backups-{}-{now}-{seq}",
                std::process::id()
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn no_backups_is_read_only_and_a_bad_backup_root_is_an_error() {
        let root = Fixture::new();
        assert_eq!(list(root.path(), true).unwrap(), []);
        assert!(!root.path().join(".osler-backup").exists());
        fs::write(root.path().join(".osler-backup"), "not a directory").unwrap();
        assert!(list(root.path(), true).is_err());
    }

    #[test]
    fn filters_copy_kinds_and_sorts_by_epoch() {
        let root = Fixture::new();
        for id in [
            "backup-100",
            "backup-25",
            "core-250",
            "backup-typo",
            "other-300",
        ] {
            let path = root
                .path()
                .join(".osler-backup")
                .join(id)
                .join("src/nested");
            fs::create_dir_all(&path).unwrap();
            fs::write(path.join("app.ts"), "fixture").unwrap();
            fs::write(path.join("util.ts"), "fixture").unwrap();
        }
        let legacy = list(root.path(), false).unwrap();
        assert_eq!(
            legacy.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            ["backup-100", "backup-25"]
        );
        assert_eq!(legacy[0].file_count, 2);
        assert_eq!(legacy[0].timestamp, 100);
        let combined = list(root.path(), true).unwrap();
        assert_eq!(
            combined
                .iter()
                .map(|row| row.id.as_str())
                .collect::<Vec<_>>(),
            ["core-250", "backup-100", "backup-25"]
        );
        let serialized = serde_json::to_value(&combined[0]).unwrap();
        assert_eq!(serialized["fileCount"], 2);
        assert_eq!(serialized["formattedDate"], "1970-01-01 00:04 UTC");
    }

    #[cfg(unix)]
    #[test]
    fn does_not_count_or_open_links() {
        use std::os::unix::fs::symlink;
        let root = Fixture::new();
        let other = Fixture::new();
        let base = root.path().join(".osler-backup");
        let outside_file = other.path().join("outside");
        fs::write(&outside_file, "fixture").unwrap();
        symlink(other.path(), &base).unwrap();
        assert!(list(root.path(), true).is_err());
        fs::remove_file(&base).unwrap();
        let actual = base.join("backup-1");
        fs::create_dir_all(&actual).unwrap();
        symlink(other.path(), base.join("backup-2")).unwrap();
        symlink(other.path(), actual.join("nested-dir")).unwrap();
        symlink(&outside_file, actual.join("linked-file")).unwrap();
        let rows = list(root.path(), true).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "backup-1");
        assert_eq!(rows[0].file_count, 0);
    }
}
