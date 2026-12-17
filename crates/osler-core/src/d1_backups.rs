//! Local D1 SQL backup paths and metadata shared by both desktops.

use std::io;
use std::path::{Path, PathBuf};

/// A backup file name that cannot escape the backup folder: everything outside
/// `a-z0-9-` becomes a dash, so a database name from the config cannot become a
/// path.
pub fn backup_file_name(database: &str, epoch_secs: u64) -> String {
    let safe: String = database
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    format!("{}-{}.sql", safe.trim_matches('-'), epoch_secs)
}

/// A backup counts only when the file exists and holds something.
pub fn backup_is_usable(path: &Path) -> bool {
    match std::fs::metadata(path) {
        Ok(meta) => meta.is_file() && meta.len() > 0,
        Err(_) => false,
    }
}

/// The timestamp an app-written backup file name carries.
pub fn backup_stamp(name: &str) -> Option<u64> {
    let stem = name.strip_suffix(".sql")?;
    stem.rsplit('-').next()?.parse::<u64>().ok()
}

/// The local directory shared by both desktops for D1 SQL backups.
pub fn backup_dir(root: &Path) -> PathBuf {
    root.join(".osler-admin").join("d1-backups")
}

/// List nonempty SQL files whose names match this database, newest first.
/// Only file metadata is read. The SQL itself and its ability to restore are
/// not checked. A directory that does not yet exist is an empty list, while
/// a directory or matching file we cannot inspect is an error.
pub fn read_backups_for(dir: &Path, database: &str) -> io::Result<Vec<(u64, PathBuf, u64)>> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut out = Vec::new();
    for entry in entries {
        let entry = entry?;
        let Some(stamp) = entry.file_name().to_str().and_then(backup_stamp) else {
            continue;
        };
        if entry.file_name() != backup_file_name(database, stamp).as_str() {
            continue;
        }
        let path = entry.path();
        let meta = match std::fs::metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        if meta.is_file() && meta.len() > 0 {
            out.push((stamp, path, meta.len()));
        }
    }
    out.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(out)
}

/// For gate call sites, a scan error must never count as a usable backup.
pub fn list_backups_for(dir: &Path, database: &str) -> Vec<(u64, PathBuf, u64)> {
    read_backups_for(dir, database).unwrap_or_default()
}

/// The backup a restore may use, by the name the view sent. Anything not in
/// this database's own list — another database's file, a path with a separator,
/// a file that is missing or empty — comes back as None.
pub fn find_backup(dir: &Path, database: &str, name: &str) -> Option<PathBuf> {
    list_backups_for(dir, database)
        .into_iter()
        .find(|(_, path, _)| {
            path.file_name()
                .map(|f| f.to_string_lossy() == name)
                .unwrap_or(false)
        })
        .map(|(_, path, _)| path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_names_cannot_escape_their_folder() {
        assert_eq!(
            backup_file_name("osler-cloud", 1723870000),
            "osler-cloud-1723870000.sql"
        );
        let nasty = backup_file_name("../../etc/passwd", 5);
        assert_eq!(nasty, "etc-passwd-5.sql");
        assert!(!nasty.contains('/'));
    }

    #[test]
    fn a_zero_byte_backup_does_not_count() {
        let dir = std::env::temp_dir().join(format!("osler-d1-backup-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let empty = dir.join("empty.sql");
        std::fs::write(&empty, b"").unwrap();
        let filled = dir.join("filled.sql");
        std::fs::write(&filled, b"CREATE TABLE t(id);").unwrap();
        assert!(!backup_is_usable(&empty));
        assert!(backup_is_usable(&filled));
        assert!(!backup_is_usable(&dir.join("missing.sql")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_this_databases_backups_are_listed_newest_first() {
        let dir = std::env::temp_dir().join(format!("osler-d1-list-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("osler-cloud-100.sql"), b"CREATE TABLE a(id);").unwrap();
        std::fs::write(dir.join("osler-cloud-200.sql"), b"CREATE TABLE b(id);").unwrap();
        std::fs::write(dir.join("osler-exams-300.sql"), b"CREATE TABLE c(id);").unwrap();
        std::fs::write(dir.join("osler-cloud-50.sql"), b"").unwrap();
        std::fs::write(dir.join("notes.txt"), b"hello").unwrap();
        std::fs::write(dir.join("osler-cloud-2-150.sql"), b"CREATE TABLE d(id);").unwrap();

        let listed = list_backups_for(&dir, "osler-cloud");
        let names: Vec<String> = listed
            .iter()
            .map(|(_, p, _)| p.file_name().unwrap().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec!["osler-cloud-200.sql", "osler-cloud-100.sql"]);
        assert_eq!(listed[0].0, 200);
        assert!(listed[0].2 > 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_restore_only_accepts_a_backup_of_that_same_database() {
        let dir = std::env::temp_dir().join(format!("osler-d1-restore-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("osler-cloud-100.sql"), b"CREATE TABLE a(id);").unwrap();
        std::fs::write(dir.join("osler-exams-300.sql"), b"CREATE TABLE c(id);").unwrap();

        assert!(find_backup(&dir, "osler-cloud", "osler-cloud-100.sql").is_some());
        assert!(find_backup(&dir, "osler-cloud", "osler-exams-300.sql").is_none());
        assert!(find_backup(&dir, "osler-cloud", "../osler-cloud-100.sql").is_none());
        assert!(find_backup(&dir, "osler-cloud", "osler-cloud-999.sql").is_none());
        assert!(find_backup(&dir, "osler-cloud", "osler-cloud-2-150.sql").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_backup_stamp_comes_only_from_a_sql_file_name() {
        assert_eq!(backup_stamp("osler-cloud-1723870000.sql"), Some(1723870000));
        assert_eq!(backup_stamp("osler-cloud.sql"), None);
        assert_eq!(backup_stamp("osler-cloud-latest.sql"), None);
    }

    #[test]
    fn missing_directory_is_empty_but_a_file_at_that_path_is_an_error() {
        let root = std::env::temp_dir().join(format!("osler-d1-path-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        assert!(read_backups_for(&backup_dir(&root), "osler-cloud")
            .unwrap()
            .is_empty());
        std::fs::create_dir_all(root.join(".osler-admin")).unwrap();
        std::fs::write(backup_dir(&root), b"not a directory").unwrap();
        assert!(read_backups_for(&backup_dir(&root), "osler-cloud").is_err());
        assert!(list_backups_for(&backup_dir(&root), "osler-cloud").is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }
}
