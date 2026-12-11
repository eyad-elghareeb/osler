// r2_backup.rs — keep a copy of the app's own D1 backups off this computer.
//
// Time Travel is the first line of defence: it covers 7 days on the free plan
// and 30 on paid, and it is the only undo that needs no file. Past that window,
// a backup that exists only on the disk of the computer that made it is one
// dead disk away from gone. This module copies the backups the app itself wrote
// into an R2 bucket the owner names, and prunes the copies it made so the
// bucket does not grow without end.
//
// The bucket is never created here. R2 has to be switched on for the account
// first, which is a decision and a payment that belong to the owner, so the app
// only writes into a bucket he names and reports plainly when none is set.
//
// The app keeps its own index of what it uploaded. Pruning reads that index
// rather than listing the bucket, so a stray object put there by someone else
// is never deleted by mistake, and a bucket listing format cannot break the
// prune.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::State;

use crate::commands::ProjectRoot;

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

/// Where one backup lives inside the bucket.
pub fn object_key(database: &str, name: &str) -> String {
    format!("d1-backups/{}/{}", database, name)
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

/// Which copies to remove so that the newest `keep` of one database stay.
///
/// Oldest first, so a prune that is interrupted removes the least useful copy
/// first and leaves the newest ones alone.
pub fn retention_plan(index: &R2Index, database: &str, keep: usize) -> Vec<String> {
    let mut mine: Vec<&R2Object> = index
        .objects
        .iter()
        .filter(|o| o.database == database)
        .collect();
    mine.sort_by(|a, b| b.at.cmp(&a.at).then(b.name.cmp(&a.name)));
    mine.into_iter()
        .skip(keep)
        .map(|o| o.key.clone())
        .collect::<Vec<String>>()
        .into_iter()
        .rev()
        .collect()
}

fn index_file(root: &Path) -> PathBuf {
    root.join(".osler-admin").join("r2-backups.json")
}

fn read_index(root: &Path) -> R2Index {
    std::fs::read_to_string(index_file(root))
        .ok()
        .and_then(|text| serde_json::from_str::<R2Index>(&text).ok())
        .unwrap_or_default()
}

fn write_index(root: &Path, index: &R2Index) -> Result<(), String> {
    let path = index_file(root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Could not create the app's folder: {}", e))?;
    }
    let text = serde_json::to_string_pretty(index)
        .map_err(|e| format!("Could not write the cloud backup list: {}", e))?;
    std::fs::write(&path, text)
        .map_err(|e| format!("Could not write the cloud backup list: {}", e))?;
    // The index names the owner's bucket and backups; it is his data, not the
    // repository's.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&path) {
            let mut perms = meta.permissions();
            perms.set_mode(0o600);
            let _ = std::fs::set_permissions(&path, perms);
        }
    }
    Ok(())
}

fn wrangler(root: &Path, args: &[&str], seconds: u64) -> Result<(i32, String), String> {
    let cmd = crate::setup::npx_command_pub(args, &crate::d1::worker_dir_pub(root));
    crate::setup::run_captured_pub(cmd, None, seconds)
}

/// What the window shows: which bucket is set, and what is in it.
#[tauri::command]
pub async fn r2_backup_status(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let index = read_index(&root);
    Ok(json!({
        "configured": !index.bucket.is_empty(),
        "bucket": index.bucket,
        "objects": index.objects,
    }))
}

/// Name the bucket to copy backups into.
#[tauri::command]
pub async fn r2_backup_set_bucket(
    bucket: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let name = bucket.trim().to_string();
    if name.is_empty() {
        let mut index = read_index(&root);
        index.bucket = String::new();
        write_index(&root, &index)?;
        return Ok(json!({ "configured": false, "bucket": "" }));
    }
    if !valid_bucket(&name) {
        return Err(format!(
            "{} is not a usable bucket name. R2 names are 3 to 63 characters of lowercase letters, digits and dashes.",
            name
        ));
    }
    let mut index = read_index(&root);
    index.bucket = name.clone();
    write_index(&root, &index)?;
    Ok(json!({ "configured": true, "bucket": name }))
}

/// Copy one backup this app made into the bucket.
#[tauri::command]
pub async fn r2_backup_upload(
    database: String,
    name: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let mut index = read_index(&root);
    if index.bucket.is_empty() {
        return Err("No bucket is set, so nothing was uploaded. Name one first.".into());
    }
    let path = crate::d1::find_backup(&crate::d1::backup_dir_pub(&root), &database, &name)
        .ok_or_else(|| {
            format!(
                "{} is not a backup of {} that this app made, so nothing was uploaded.",
                name, database
            )
        })?;
    let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let key = object_key(&database, &name);
    let target = format!("{}/{}", index.bucket, key);
    let path_str = path.display().to_string();
    let (code, output) = wrangler(
        &root,
        &["wrangler", "r2", "object", "put", &target, "--file", &path_str],
        300,
    )?;
    if code != 0 {
        return Err(format!(
            "The upload did not finish (wrangler exited {}). The backup is still on this computer, untouched.\n{}",
            code,
            output.trim()
        ));
    }
    let at = crate::d1::backup_stamp(&name).unwrap_or(0);
    index.objects.retain(|o| o.key != key);
    index.objects.push(R2Object {
        database,
        name,
        key,
        at,
        bytes,
    });
    write_index(&root, &index)?;
    Ok(json!({
        "uploaded": true,
        "bucket": index.bucket,
        "key": target,
        "bytes": bytes,
    }))
}

/// Remove the older copies of one database, keeping the newest `keep`.
#[tauri::command]
pub async fn r2_backup_prune(
    database: String,
    keep: usize,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let mut index = read_index(&root);
    if index.bucket.is_empty() {
        return Err("No bucket is set, so nothing was removed.".into());
    }
    let plan = retention_plan(&index, &database, keep);
    let mut deleted: Vec<String> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    for key in &plan {
        let target = format!("{}/{}", index.bucket, key);
        let (code, output) = wrangler(
            &root,
            &["wrangler", "r2", "object", "delete", &target],
            120,
        )?;
        if code == 0 {
            deleted.push(key.clone());
        } else {
            failed.push(json!({ "key": key, "error": output.trim() }));
        }
    }
    index.objects.retain(|o| !deleted.contains(&o.key));
    write_index(&root, &index)?;
    Ok(json!({
        "deleted": deleted,
        "failed": failed,
        "kept": index.objects.iter().filter(|o| o.database == database).count(),
    }))
}

#[cfg(test)]
mod r2_backup_tests {
    use super::*;

    fn object(database: &str, name: &str, at: u64) -> R2Object {
        R2Object {
            database: database.into(),
            name: name.into(),
            key: object_key(database, name),
            at,
            bytes: 10,
        }
    }

    #[test]
    fn a_key_keeps_the_database_and_the_file_name_apart() {
        assert_eq!(
            object_key("osler-cloud", "osler-cloud-1700000000.sql"),
            "d1-backups/osler-cloud/osler-cloud-1700000000.sql"
        );
    }

    #[test]
    fn pruning_keeps_the_newest_and_only_touches_its_own_database() {
        let index = R2Index {
            bucket: "osler-backups".into(),
            objects: vec![
                object("osler-cloud", "osler-cloud-100.sql", 100),
                object("osler-cloud", "osler-cloud-300.sql", 300),
                object("osler-cloud", "osler-cloud-200.sql", 200),
                object("osler-exams", "osler-exams-050.sql", 50),
            ],
        };
        // Two newest of osler-cloud go, the oldest stays, and the other
        // database is untouched whatever it holds.
        assert_eq!(
            retention_plan(&index, "osler-cloud", 2),
            vec!["d1-backups/osler-cloud/osler-cloud-100.sql".to_string()]
        );
        assert!(retention_plan(&index, "osler-exams", 1).is_empty());
        // Keeping more than exists deletes nothing.
        assert!(retention_plan(&index, "osler-cloud", 9).is_empty());
    }

    #[test]
    fn pruning_removes_oldest_first() {
        let index = R2Index {
            bucket: "b".into(),
            objects: vec![
                object("db", "db-1.sql", 10),
                object("db", "db-2.sql", 20),
                object("db", "db-3.sql", 30),
                object("db", "db-4.sql", 40),
            ],
        };
        assert_eq!(
            retention_plan(&index, "db", 1),
            vec![
                "d1-backups/db/db-1.sql".to_string(),
                "d1-backups/db/db-2.sql".to_string(),
                "d1-backups/db/db-3.sql".to_string(),
            ]
        );
    }

    #[test]
    fn a_bucket_name_is_checked_before_it_is_stored() {
        assert!(valid_bucket("osler-backups"));
        assert!(valid_bucket("osler1"));
        assert!(!valid_bucket("Osler-Backups"));
        assert!(!valid_bucket("osler_backups"));
        assert!(!valid_bucket("-osler"));
        assert!(!valid_bucket("osler-"));
        assert!(!valid_bucket("ab"));
        assert!(!valid_bucket(&"a".repeat(64)));
    }
}
