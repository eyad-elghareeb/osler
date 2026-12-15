// instance_updater.rs — Instance update and patch engine for Osler instances.
//
// Allows generated Osler instances to receive core framework and engine updates
// (especially `src/`, `scripts/`, `cloudflare/worker/src/`, and `migrations/`)
// while strictly protecting and preserving:
//   • `public/osler-content/` (all question packs, flashcards, articles, images)
//   • `public/osler.config.json` custom site identity and branding
//   • `.env`, `.env.local`, `.dev.vars` (credentials and secrets)
//   • `.git/` (instance git history)
//
// Includes pre-update safety snapshots and 1-click rollback capability.

use crate::commands::ProjectRoot;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;
use walkdir::WalkDir;

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDiffItem {
    pub path: String,
    pub status: String, // "modified" | "added" | "identical"
    pub size_diff: i64,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckReport {
    pub can_update: bool,
    pub source_root: String,
    pub target_root: String,
    pub has_updates: bool,
    pub changed_count: usize,
    pub added_count: usize,
    pub files: Vec<UpdateDiffItem>,
    pub preserved_paths: Vec<PreservedPath>,
}

/// A path the updater never touches, with a reason code rather than a sentence.
/// The reason is English prose in the window's Arabic mode if it is built here:
/// the view translates `reason` (`content`, `config`, `bindings`, `secrets`,
/// `history`) and shows the path as it is.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PreservedPath {
    pub path: String,
    pub reason: String,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BackupEntry {
    pub id: String,
    pub timestamp: u64,
    pub formatted_date: String,
    pub path: String,
    pub file_count: usize,
}

/// Locate the main Osler source root (typically parent of `tauri-admin` or current workspace).
fn resolve_source_root() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        // Look up directories from the executable or current working directory
        let mut curr = exe.parent();
        while let Some(p) = curr {
            if p.join("src/app").is_dir() && p.join("package.json").is_file() {
                return Some(p.to_path_buf());
            }
            curr = p.parent();
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let mut curr = Some(cwd.as_path());
        while let Some(p) = curr {
            if p.join("src/app").is_dir() && p.join("package.json").is_file() {
                return Some(p.to_path_buf());
            }
            curr = p.parent();
        }
    }
    None
}

/// Check if a relative path is part of the core framework that gets updated.
/// Delegates to the GitHub updater's policy so the local-source path and the
/// pull-from-GitHub path can never disagree about what is updatable.
fn is_core_update_path(rel: &str) -> bool {
    crate::core_sync::is_core_path(rel)
}

/// Check if a path is strictly protected and never overwritten.
/// Same delegation — and it is what keeps an owner's site settings, content,
/// secrets and database ids safe during an update.
fn is_protected_path(rel: &str) -> bool {
    crate::core_sync::is_protected_path(rel)
}

/// Check an instance for available code updates by comparing against source Osler.
#[tauri::command]
pub async fn check_instance_update(
    target_path: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<UpdateCheckReport, String> {
    let target_root = if let Some(tp) = target_path {
        PathBuf::from(tp)
    } else {
        crate::commands::root_or_err_pub(&state)?
    };
    tauri::async_runtime::spawn_blocking(move || check_instance_update_sync(target_root))
        .await
        .map_err(|e| e.to_string())?
}

fn check_instance_update_sync(target_root: PathBuf) -> Result<UpdateCheckReport, String> {
    let target_root = target_root;
    if !target_root.is_dir() {
        return Err("Target path is not a valid directory".into());
    }

    let source_root = resolve_source_root().ok_or_else(|| {
        "Could not locate main Osler source directory to pull updates from".to_string()
    })?;

    let mut files = Vec::new();
    let mut changed_count = 0;
    let mut added_count = 0;

    // Scan source core files
    for entry in WalkDir::new(&source_root)
        .into_iter()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file())
    {
        let path = entry.path();
        if let Ok(rel) = path.strip_prefix(&source_root) {
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if is_core_update_path(&rel_str) && !is_protected_path(&rel_str) {
                let target_file = target_root.join(rel);
                if target_file.is_file() {
                    let src_bytes = fs::read(path).unwrap_or_default();
                    let tgt_bytes = fs::read(&target_file).unwrap_or_default();
                    if src_bytes != tgt_bytes {
                        let size_diff = src_bytes.len() as i64 - tgt_bytes.len() as i64;
                        changed_count += 1;
                        files.push(UpdateDiffItem {
                            path: rel_str,
                            status: "modified".into(),
                            size_diff,
                        });
                    }
                } else {
                    let src_len = fs::metadata(path).map(|m| m.len() as i64).unwrap_or(0);
                    added_count += 1;
                    files.push(UpdateDiffItem {
                        path: rel_str,
                        status: "added".into(),
                        size_diff: src_len,
                    });
                }
            }
        }
    }

    let preserved_paths = vec![
        PreservedPath { path: "public/osler-content/".into(), reason: "content".into() },
        PreservedPath { path: "public/osler.config.json".into(), reason: "config".into() },
        PreservedPath { path: "cloudflare/worker/wrangler.toml".into(), reason: "bindings".into() },
        PreservedPath { path: ".env / .env.local / .dev.vars".into(), reason: "secrets".into() },
        PreservedPath { path: ".git/".into(), reason: "history".into() },
    ];

    let has_updates = changed_count > 0 || added_count > 0;

    Ok(UpdateCheckReport {
        can_update: true,
        source_root: source_root.to_string_lossy().into(),
        target_root: target_root.to_string_lossy().into(),
        has_updates,
        changed_count,
        added_count,
        files,
        preserved_paths,
    })
}

/// Apply code updates to the target instance with automatic pre-update backup snapshot.
#[tauri::command]
pub async fn apply_instance_patch(
    target_path: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let target_root = if let Some(tp) = target_path {
        PathBuf::from(tp)
    } else {
        crate::commands::root_or_err_pub(&state)?
    };
    tauri::async_runtime::spawn_blocking(move || apply_instance_patch_sync(target_root))
        .await
        .map_err(|e| e.to_string())?
}

/// Apply the core file update, for the upgrade runner. The command above and
/// the runner call this same function, so an upgrade and a manual patch cannot
/// behave differently.
pub(crate) fn apply_instance_patch_pub(target_root: PathBuf) -> Result<Value, String> {
    apply_instance_patch_sync(target_root)
}

fn apply_instance_patch_sync(target_root: PathBuf) -> Result<Value, String> {
    let target_root = target_root;
    if !target_root.is_dir() {
        return Err("Target path is not a valid directory".into());
    }

    let source_root = resolve_source_root().ok_or_else(|| {
        "Could not locate main Osler source directory to pull updates from".to_string()
    })?;

    // 1. Create a safety backup in `<target_root>/.osler-backup/backup-<timestamp>`
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let backup_dir = target_root
        .join(".osler-backup")
        .join(format!("backup-{}", now));
    fs::create_dir_all(&backup_dir).map_err(|e| format!("Failed to create backup dir: {}", e))?;

    let mut backed_up_count = 0;
    let mut updated_files: Vec<String> = Vec::new();

    // 2. Backup existing core files and copy updated files from source
    for entry in WalkDir::new(&source_root)
        .into_iter()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file())
    {
        let src_file = entry.path();
        if let Ok(rel) = src_file.strip_prefix(&source_root) {
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if is_core_update_path(&rel_str) && !is_protected_path(&rel_str) {
                let tgt_file = target_root.join(rel);

                // If target file exists, back it up first. A backup that fails
                // ABORTS the update for that file: overwriting a file we could
                // not save is exactly the state rollback cannot recover from,
                // and the whole point of this directory is that it can.
                if tgt_file.is_file() {
                    let backup_file = backup_dir.join(rel);
                    if let Some(parent) = backup_file.parent() {
                        fs::create_dir_all(parent)
                            .map_err(|e| format!("Failed to create backup dir for {}: {}", rel_str, e))?;
                    }
                    fs::copy(&tgt_file, &backup_file)
                        .map_err(|e| format!("Could not back up {} before updating it: {}", rel_str, e))?;
                    backed_up_count += 1;
                }

                // Copy source file to target
                if let Some(parent) = tgt_file.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                fs::copy(src_file, &tgt_file)
                    .map_err(|e| format!("Failed to copy {}: {}", rel_str, e))?;
                updated_files.push(rel_str);
            }
        }
    }

    // 3. Intelligently merge `package.json` dependencies
    let src_pkg_path = source_root.join("package.json");
    let tgt_pkg_path = target_root.join("package.json");
    if src_pkg_path.is_file() && tgt_pkg_path.is_file() {
        if let (Ok(src_raw), Ok(tgt_raw)) = (
            fs::read_to_string(&src_pkg_path),
            fs::read_to_string(&tgt_pkg_path),
        ) {
            if let (Ok(src_val), Ok(mut tgt_val)) = (
                serde_json::from_str::<Value>(&src_raw),
                serde_json::from_str::<Value>(&tgt_raw),
            ) {
                // Merge dependencies and devDependencies
                for dep_key in ["dependencies", "devDependencies"] {
                    if let (Some(src_deps), Some(tgt_deps)) = (
                        src_val.get(dep_key).and_then(|v| v.as_object()),
                        tgt_val.get_mut(dep_key).and_then(|v| v.as_object_mut()),
                    ) {
                        for (k, v) in src_deps {
                            tgt_deps.insert(k.clone(), v.clone());
                        }
                    }
                }
                if let Ok(merged) = serde_json::to_string_pretty(&tgt_val) {
                    let _ = fs::write(&tgt_pkg_path, merged);
                }
            }
        }
    }

    Ok(json!({
        "success": true,
        "updatedCount": updated_files.len(),
        "backedUpCount": backed_up_count,
        "backupDir": backup_dir.to_string_lossy(),
        "updatedFiles": updated_files,
    }))
}

/// Rollback the target instance to a previous backup snapshot.
#[tauri::command]
pub async fn rollback_instance_patch(
    backup_id: String,
    target_path: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let target_root = if let Some(tp) = target_path {
        PathBuf::from(tp)
    } else {
        crate::commands::root_or_err_pub(&state)?
    };
    tauri::async_runtime::spawn_blocking(move || {
        rollback_instance_patch_sync(backup_id, target_root)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn rollback_instance_patch_sync(backup_id: String, target_root: PathBuf) -> Result<Value, String> {
    if !is_safe_backup_id(&backup_id) {
        return Err("That is not a backup this app created.".into());
    }
    let backup_dir = target_root.join(".osler-backup").join(&backup_id);
    if !backup_dir.is_dir() {
        return Err(format!("Backup not found: {}", backup_id));
    }

    let mut restored_count = 0;
    for entry in WalkDir::new(&backup_dir)
        .into_iter()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file())
    {
        let bkp_file = entry.path();
        if let Ok(rel) = bkp_file.strip_prefix(&backup_dir) {
            let tgt_file = target_root.join(rel);
            if let Some(parent) = tgt_file.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if fs::copy(bkp_file, &tgt_file).is_ok() {
                restored_count += 1;
            }
        }
    }

    Ok(json!({
        "success": true,
        "restoredCount": restored_count,
        "backupId": backup_id,
    }))
}

/// List available backup snapshots for an instance.
#[tauri::command]
pub async fn list_instance_backups(
    target_path: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Vec<BackupEntry>, String> {
    let target_root = if let Some(tp) = target_path {
        PathBuf::from(tp)
    } else {
        crate::commands::root_or_err_pub(&state)?
    };
    tauri::async_runtime::spawn_blocking(move || list_instance_backups_sync(target_root))
        .await
        .map_err(|e| e.to_string())?
}

fn list_instance_backups_sync(target_root: PathBuf) -> Result<Vec<BackupEntry>, String> {
    let backups_root = target_root.join(".osler-backup");
    if !backups_root.is_dir() {
        return Ok(Vec::new());
    }

    let mut results = Vec::new();
    if let Ok(entries) = fs::read_dir(backups_root) {
        for entry in entries.filter_map(|e| e.ok()) {
            let path = entry.path();
            if path.is_dir() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with("backup-") {
                    let ts_str = name.trim_start_matches("backup-");
                    let ts = ts_str.parse::<u64>().unwrap_or(0);
                    let file_count = WalkDir::new(&path)
                        .into_iter()
                        .filter_map(|e| e.ok())
                        .filter(|e| e.file_type().is_file())
                        .count();
                    results.push(BackupEntry {
                        id: name,
                        timestamp: ts,
                        formatted_date: format_epoch(ts),
                        path: path.to_string_lossy().into(),
                        file_count,
                    });
                }
            }
        }
    }

    results.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));
    Ok(results)
}

/// A backup id is a single directory name we created ourselves (`backup-<ts>` /
/// `core-<ts>`). Anything with a separator or a `..` could resolve outside the
/// instance and the restore loop would then copy whatever it found there into
/// the project.
pub fn is_safe_backup_id(id: &str) -> bool {
    !id.is_empty()
        && id != "."
        && id != ".."
        && !id.contains('/')
        && !id.contains('\\')
        && !id.contains(':')
}

/// Format an epoch second as a readable local-agnostic date. The old
/// `format!("Backup @ {}s", secs)` rendered as a raw number in the backups list.
pub fn format_epoch(secs: u64) -> String {
    if secs == 0 {
        return "Unknown".into();
    }
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let (hour, minute) = (rem / 3_600, (rem % 3_600) / 60);
    // Civil-from-days (Howard Hinnant's algorithm) — no date dependency needed.
    let z = days as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02} {:02}:{:02} UTC", y, m, d, hour, minute)
}

#[cfg(test)]
mod rollback_tests {
    use super::rollback_instance_patch_sync;

    #[test]
    fn restores_nested_backup_files_into_the_instance() {
        let root = std::env::temp_dir().join(format!("osler-rollback-{}", uuid_for_test()));
        let backup_file = root.join(".osler-backup/backup-123/public/osler.config.json");
        let target_file = root.join("public/osler.config.json");
        std::fs::create_dir_all(backup_file.parent().unwrap()).unwrap();
        std::fs::create_dir_all(target_file.parent().unwrap()).unwrap();
        std::fs::write(&backup_file, "{\"site\":\"backup\"}").unwrap();
        std::fs::write(&target_file, "{\"site\":\"current\"}").unwrap();

        let result = rollback_instance_patch_sync("backup-123".into(), root.clone()).unwrap();

        assert_eq!(result["success"], true);
        assert_eq!(result["restoredCount"], 1);
        assert_eq!(std::fs::read_to_string(target_file).unwrap(), "{\"site\":\"backup\"}");
        std::fs::remove_dir_all(root).unwrap();
    }

    fn uuid_for_test() -> String {
        format!("{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos())
    }
}
