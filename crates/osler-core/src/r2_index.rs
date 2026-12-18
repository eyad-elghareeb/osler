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

/// R2 bucket names: 3 to 63 characters, lowercase letters, digits and dashes.
///
/// Checked before it is stored, because a bucket name is typed by hand and a
/// typo would otherwise surface as a failed upload much later.
pub fn valid_bucket(name: &str) -> bool {
    let value = name.trim();
    let len = value.len();
    if len < 3 || len > 63 {
        return false;
    }
    let bytes = value.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return false;
    }
    if !bytes[len - 1].is_ascii_lowercase() && !bytes[len - 1].is_ascii_digit() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Write the index back. It is the owner's record of his own bucket and the
/// copies this app put there, so it is written whole rather than merged.
pub fn write_index(root: &Path, index: &R2Index) -> std::io::Result<()> {
    let path = index_file(root);
    let dir = path
        .parent()
        .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    std::fs::create_dir_all(dir)?;
    let text = serde_json::to_string_pretty(index).map_err(std::io::Error::other)?;
    std::fs::write(&path, text)
}

/// Name the bucket, or clear it with an empty name. A name that R2 would refuse
/// is refused here, before it is stored. No network: this only records where
/// copies should go, and nothing is uploaded by naming a bucket.
pub fn set_bucket(root: &Path, name: &str) -> Result<R2Index, String> {
    let mut index = read_index(root)
        .map_err(|err| format!("Could not read the saved cloud-backup index: {err}"))?;
    let trimmed = name.trim();
    if trimmed.is_empty() {
        index.bucket = String::new();
    } else if !valid_bucket(trimmed) {
        return Err(format!(
            "{} is not a usable bucket name. R2 names are 3 to 63 characters of lowercase letters, digits and dashes.",
            trimmed
        ));
    } else {
        index.bucket = trimmed.to_string();
    }
    write_index(root, &index)
        .map_err(|err| format!("Could not save the bucket name: {err}"))?;
    Ok(index)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Naming a bucket records where copies go and nothing else; a name R2
    /// would refuse is refused before it is stored.
    #[test]
    fn a_bucket_is_named_or_refused_and_the_copies_are_left_alone() {
        let root = std::env::temp_dir().join(format!("osler-r2-set-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let mut index = R2Index::default();
        index.objects.push(R2Object {
            database: "osler-cloud".into(),
            name: "a.sql".into(),
            key: "d1-backups/osler-cloud/a.sql".into(),
            at: 1,
            bytes: 2,
        });
        write_index(&root, &index).unwrap();
        assert!(set_bucket(&root, "Bad_Name").is_err());
        assert!(read_index(&root).unwrap().bucket.is_empty());
        let after = set_bucket(&root, "  school-backups ").unwrap();
        assert_eq!(after.bucket, "school-backups");
        assert_eq!(after.objects.len(), 1, "naming a bucket keeps the copies");
        assert!(set_bucket(&root, "").unwrap().bucket.is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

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
