//! The project's saved cloud-backup index, not a live bucket listing.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// One copy this app uploaded.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct R2Object {
    pub database: String,
    pub name: String,
    pub key: String,
    /// When the backup was taken, in seconds since the epoch.
    pub at: u64,
    pub bytes: u64,
}

/// The bucket name plus everything this app put in it.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct R2Index {
    #[serde(default)]
    pub bucket: String,
    #[serde(default)]
    pub objects: Vec<R2Object>,
}

pub fn index_file(root: &Path) -> PathBuf {
    crate::deploy::admin_dir(root).join("r2-backups.json")
}

/// Missing is the default for a new project. A damaged index is an error: it
/// must not be presented as an empty bucket or overwritten by a later write.
pub fn read_index(root: &Path) -> std::io::Result<R2Index> {
    let text = match std::fs::read_to_string(index_file(root)) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(R2Index::default()),
        Err(err) => return Err(err),
    };
    serde_json::from_str(&text).map_err(std::io::Error::other)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn separates_missing_and_unreadable_and_leaves_the_index_unchanged() {
        let root = std::env::temp_dir().join(format!("osler-r2-index-{}", std::process::id()));
        let path = index_file(&root);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let empty = read_index(&root).unwrap();
        assert!(empty.bucket.is_empty() && empty.objects.is_empty());
        assert!(!path.exists());
        std::fs::write(&path, "broken").unwrap();
        assert!(read_index(&root).is_err());
        let fixture = r#"{"bucket":"school-backups","objects":[{"database":"school-db","name":"backup.sql","key":"d1-backups/school-db/backup.sql","at":1797500000,"bytes":42}]}"#;
        std::fs::write(&path, fixture).unwrap();
        let result = read_index(&root).unwrap();
        assert_eq!(result.bucket, "school-backups");
        assert_eq!(result.objects[0].name, "backup.sql");
        assert_eq!(std::fs::read_to_string(path).unwrap(), fixture);
        std::fs::remove_dir_all(root).unwrap();
    }
}
