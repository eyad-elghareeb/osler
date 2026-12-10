// d1.rs — D1 migrations, with a backup in front of them.
//
// The app reads the databases out of `cloudflare/worker/wrangler.toml`, asks
// wrangler what is still pending, takes a full SQL export before touching
// anything, and refuses to apply while no usable backup is on disk. A migration
// that goes wrong is the one mistake on this platform that cannot be undone by
// pressing a button twice, so the backup is a precondition rather than a
// suggestion.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tauri::State;

use crate::commands::ProjectRoot;

/// One `[[d1_databases]]` block from the Worker config.
#[derive(Debug, Clone, PartialEq)]
pub struct D1Target {
    pub binding: String,
    pub database: String,
    pub migrations_dir: String,
}

/// Value of `key = "value"` on a line, ignoring a trailing comment.
fn toml_value(line: &str, key: &str) -> Option<String> {
    let rest = line.strip_prefix(key)?.trim_start();
    let rest = rest.strip_prefix('=')?.trim();
    let value = match rest.find(" #") {
        Some(cut) => rest[..cut].trim(),
        None => rest,
    };
    let value = value.trim_matches('"').trim_matches('\'').trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

/// Every D1 target the Worker declares. Commented blocks are skipped: the
/// repository ships its optional shards commented out, and offering a database
/// that is not switched on would be a trap.
pub fn parse_d1_targets(toml: &str) -> Vec<D1Target> {
    let mut out: Vec<D1Target> = Vec::new();
    let mut current: Option<D1Target> = None;

    fn flush(into: &mut Vec<D1Target>, target: Option<D1Target>) {
        if let Some(t) = target {
            if !t.database.is_empty() {
                into.push(t);
            }
        }
    }

    for raw in toml.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with("[[d1_databases]]") {
            flush(&mut out, current.take());
            current = Some(D1Target {
                binding: String::new(),
                database: String::new(),
                migrations_dir: "migrations".to_string(),
            });
            continue;
        }
        if line.starts_with('[') {
            flush(&mut out, current.take());
            continue;
        }
        let Some(target) = current.as_mut() else {
            continue;
        };
        if let Some(v) = toml_value(line, "binding") {
            target.binding = v;
        } else if let Some(v) = toml_value(line, "database_name") {
            target.database = v;
        } else if let Some(v) = toml_value(line, "migrations_dir") {
            target.migrations_dir = v;
        }
    }
    flush(&mut out, current);
    out
}

/// The `.sql` name on a line of wrangler's migration table, if there is one.
fn migration_name(line: &str) -> Option<String> {
    for token in line.split(|c: char| c.is_whitespace() || c == '│' || c == '|' || c == '┃') {
        let token = token.trim();
        if token.ends_with(".sql") && token.chars().any(|c| c.is_ascii_digit()) {
            return Some(token.to_string());
        }
    }
    None
}

/// Split `wrangler d1 migrations list` output into (pending, applied).
///
/// Wrangler prints a heading per section and a table underneath, and the exact
/// wording has changed across versions, so the heading decides the section and
/// a line with no heading falls back to whether it says "applied".
pub fn parse_migration_list(output: &str) -> (Vec<String>, Vec<String>) {
    let mut pending: Vec<String> = Vec::new();
    let mut applied: Vec<String> = Vec::new();
    let mut section = 0u8; // 1 = pending, 2 = applied, 0 = not stated yet

    for raw in output.lines() {
        let line = raw.trim();
        let lower = line.to_ascii_lowercase();
        if lower.contains("no migrations to be applied") {
            continue;
        }
        if lower.contains("already been applied") {
            section = 2;
            continue;
        }
        if lower.contains("to be applied") {
            section = 1;
            continue;
        }
        let Some(name) = migration_name(line) else {
            continue;
        };
        match section {
            2 => applied.push(name),
            1 => pending.push(name),
            _ => {
                if lower.contains("applied") {
                    applied.push(name);
                } else {
                    pending.push(name);
                }
            }
        }
    }
    (pending, applied)
}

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

// ─── commands ───────────────────────────────────────────────────────────────

fn worker_dir(root: &Path) -> PathBuf {
    root.join("cloudflare").join("worker")
}

fn backup_dir(root: &Path) -> PathBuf {
    root.join(".osler-admin").join("d1-backups")
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn sha256_of(path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("Could not read the backup: {}", e))?;
    let digest = Sha256::digest(&bytes);
    Ok(digest.iter().map(|b| format!("{:02x}", b)).collect())
}

/// The newest usable backup for a database, if there is one.
fn newest_backup(root: &Path, database: &str) -> Option<PathBuf> {
    let dir = backup_dir(root);
    let mut best: Option<(u64, PathBuf)> = None;
    for entry in std::fs::read_dir(&dir).ok()? {
        let entry = entry.ok()?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(".sql") || !backup_is_usable(&path) {
            continue;
        }
        let stamp = name
            .trim_end_matches(".sql")
            .rsplit('-')
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        let prefix = format!("{}-", backup_file_name(database, 0).trim_end_matches("-0.sql"));
        if name.starts_with(&prefix) {
            if best.as_ref().map(|(b, _)| stamp > *b).unwrap_or(true) {
                best = Some((stamp, path));
            }
        }
    }
    best.map(|(_, p)| p)
}

fn targets_from_project(root: &Path) -> Result<Vec<D1Target>, String> {
    let path = worker_dir(root).join("wrangler.toml");
    let text = std::fs::read_to_string(&path).map_err(|_| {
        "No cloudflare/worker/wrangler.toml in this project, so there are no databases to migrate."
            .to_string()
    })?;
    let targets = parse_d1_targets(&text);
    if targets.is_empty() {
        return Err(
            "wrangler.toml declares no D1 database, so there is nothing to migrate.".to_string(),
        );
    }
    Ok(targets)
}

fn find_target(root: &Path, database: &str) -> Result<D1Target, String> {
    targets_from_project(root)?
        .into_iter()
        .find(|t| t.database == database)
        .ok_or_else(|| format!("{} is not a database this project declares.", database))
}

/// The databases this project can migrate, with their last backup.
#[tauri::command]
pub async fn d1_targets(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let targets = targets_from_project(&root)?;
    let list: Vec<Value> = targets
        .iter()
        .map(|t| {
            let backup = newest_backup(&root, &t.database);
            json!({
                "binding": t.binding,
                "database": t.database,
                "migrationsDir": t.migrations_dir,
                "backup": backup.map(|p| json!({
                    "path": p.display().to_string(),
                    "bytes": std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0),
                })),
            })
        })
        .collect();
    Ok(json!({ "targets": list }))
}

/// What wrangler says is still pending for one database.
#[tauri::command]
pub async fn d1_migration_status(
    database: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let target = find_target(&root, &database)?;
    let dir = worker_dir(&root);
    let cmd = crate::setup::npx_command_pub(
        &["wrangler", "d1", "migrations", "list", &target.database, "--remote"],
        &dir,
    );
    let (code, output) = crate::setup::run_captured_pub(cmd, None, 120)?;
    let (pending, applied) = parse_migration_list(&output);
    if code != 0 && pending.is_empty() && applied.is_empty() {
        return Err(format!(
            "wrangler could not list migrations for {} (exit {}). Sign in to Cloudflare on this machine, then try again.\n{}",
            target.database,
            code,
            output.trim()
        ));
    }
    Ok(json!({
        "database": target.database,
        "binding": target.binding,
        "pending": pending,
        "applied": applied,
        "raw": output,
    }))
}

/// Export the whole database to a SQL file before anything is applied.
#[tauri::command]
pub async fn d1_backup(database: String, state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let target = find_target(&root, &database)?;
    let dir = backup_dir(&root);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create the backup folder: {}", e))?;
    let at = now_secs();
    let path = dir.join(backup_file_name(&target.database, at));
    let path_str = path.display().to_string();

    let cmd = crate::setup::npx_command_pub(
        &[
            "wrangler",
            "d1",
            "export",
            &target.database,
            "--remote",
            "--output",
            &path_str,
        ],
        &worker_dir(&root),
    );
    let (code, output) = crate::setup::run_captured_pub(cmd, None, 600)?;
    if code != 0 || !backup_is_usable(&path) {
        return Err(format!(
            "The backup did not finish, so nothing will be applied. wrangler exited {}.\n{}",
            code,
            output.trim()
        ));
    }
    let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let sha256 = sha256_of(&path)?;
    Ok(json!({
        "database": target.database,
        "path": path_str,
        "bytes": bytes,
        "sha256": sha256,
        "at": at,
    }))
}

/// Apply the pending migrations, but only with a usable backup already on disk.
#[tauri::command]
pub async fn d1_apply_migrations(
    database: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let target = find_target(&root, &database)?;
    let backup = newest_backup(&root, &target.database).ok_or_else(|| {
        format!(
            "There is no backup of {} on this computer yet. Take one first: a migration that goes wrong cannot be undone by deploying again.",
            target.database
        )
    })?;
    let bytes = std::fs::metadata(&backup).map(|m| m.len()).unwrap_or(0);

    let cmd = crate::setup::npx_command_pub(
        &["wrangler", "d1", "migrations", "apply", &target.database, "--remote"],
        &worker_dir(&root),
    );
    let (code, output) = crate::setup::run_captured_pub(cmd, None, 600)?;
    if code != 0 {
        return Err(format!(
            "The migrations did not finish cleanly (wrangler exited {}). The backup from before this run is at {}.\n{}",
            code,
            backup.display(),
            output.trim()
        ));
    }
    Ok(json!({
        "applied": true,
        "database": target.database,
        "backup": backup.display().to_string(),
        "backupBytes": bytes,
        "output": output,
    }))
}

#[cfg(test)]
mod d1_tests {
    use super::*;

    const CONFIG: &str = r#"
name = "osler-cloud"
main = "src/index.ts"

[[d1_databases]]
binding = "DB"
database_name = "osler-cloud"

# ── Dedicated exams database ──
[[d1_databases]]
binding = "EXAMS_DB"
database_name = "osler-exams"
migrations_dir = "migrations-exams"

# ── BEGIN optional D1 shards ──
# [[d1_databases]]
# binding = "DB_SYNC_1"
# database_name = "osler-sync-1"
# ── END optional D1 shards ──
"#;

    #[test]
    fn targets_come_out_in_order_and_commented_shards_stay_out() {
        let targets = parse_d1_targets(CONFIG);
        assert_eq!(targets.len(), 2);
        assert_eq!(targets[0].binding, "DB");
        assert_eq!(targets[0].database, "osler-cloud");
        assert_eq!(targets[0].migrations_dir, "migrations");
        assert_eq!(targets[1].binding, "EXAMS_DB");
        assert_eq!(targets[1].database, "osler-exams");
        assert_eq!(targets[1].migrations_dir, "migrations-exams");
        assert!(!targets.iter().any(|t| t.database == "osler-sync-1"));
    }

    #[test]
    fn a_table_of_migrations_splits_into_pending_and_applied() {
        let output = "\
Migrations to be applied:
┌────────────────────────────┬─────────┐
│ name                       │ status  │
├────────────────────────────┼─────────┤
│ 0005_guest_presence.sql    │ pending │
│ 0006_tickets.sql           │ pending │
└────────────────────────────┴─────────┘

Migrations that have already been applied:
│ 0004_email_log.sql │ applied │
";
        let (pending, applied) = parse_migration_list(output);
        assert_eq!(pending, vec!["0005_guest_presence.sql", "0006_tickets.sql"]);
        assert_eq!(applied, vec!["0004_email_log.sql"]);
    }

    #[test]
    fn an_up_to_date_database_yields_nothing_pending() {
        let (pending, applied) = parse_migration_list("No migrations to be applied!\n");
        assert!(pending.is_empty());
        assert!(applied.is_empty());
    }

    #[test]
    fn a_bare_list_is_treated_as_pending() {
        let (pending, applied) = parse_migration_list("0005_guest_presence.sql\n0006_tickets.sql\n");
        assert_eq!(pending.len(), 2);
        assert!(applied.is_empty());
    }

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
}
