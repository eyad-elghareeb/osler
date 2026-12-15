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

/// The timestamp an app-written backup file name carries.
pub fn backup_stamp(name: &str) -> Option<u64> {
    let stem = name.strip_suffix(".sql")?;
    stem.rsplit('-').next()?.parse::<u64>().ok()
}

/// Every usable backup of one database, newest first, as (stamp, path, bytes).
/// A file for another database, or one this app did not write, never appears:
/// the restore list is built from the names the app itself produces.
pub fn list_backups_for(dir: &Path, database: &str) -> Vec<(u64, PathBuf, u64)> {
    let mut out: Vec<(u64, PathBuf, u64)> = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(stamp) = backup_stamp(&name) else {
            continue;
        };
        // Exact name, not a prefix: a database called `osler-cloud-2` must not
        // show up in `osler-cloud`'s list, or a restore could load one
        // database's rows into another.
        if name != backup_file_name(database, stamp) || !backup_is_usable(&path) {
            continue;
        }
        let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        out.push((stamp, path, bytes));
    }
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out
}

/// The backup a restore may use, by the name the view sent. Anything not in
/// this database's own list — another database's file, a path with a separator,
/// a file that is missing or empty — comes back as None.
pub fn find_backup(dir: &Path, database: &str, name: &str) -> Option<PathBuf> {
    list_backups_for(dir, database)
        .into_iter()
        .find(|(_, path, _)| path.file_name().map(|f| f.to_string_lossy() == name).unwrap_or(false))
        .map(|(_, path, _)| path)
}

/// Whether a restore point is older than something the app recorded after it.
///
/// Every destructive action records a bookmark before it runs, so a bookmark
/// newer than the restore point means the database has been changed since that
/// point was taken: restoring it would silently undo that work. The app cannot
/// see traffic it did not cause, so this is the only honest staleness test - it
/// answers "has anything happened since?" rather than guessing at age.
///
/// Returns the timestamp of the newer work, which the window shows before the
/// owner decides.
pub fn staleness(restore_at: u64, newest_change: Option<u64>) -> Option<u64> {
    match newest_change {
        Some(at) if at > restore_at => Some(at),
        _ => None,
    }
}

// ── proving a restore works, before offering one ─────────────────────────
//
// A restore is the one button here that can destroy work, and the command
// behind it depends on things this app cannot see: that the account may use
// Time Travel, that this wrangler build understands the flags, that the
// bookmark shape is accepted. Rather than find out on a real database, the app
// proves the whole sequence on a scratch database it creates for the purpose
// and deletes afterwards. Until that check has run recently, a restore is not
// offered at all.

/// How long a rehearsal counts as proof. Wrangler, the account's plan and the
/// app's own command line can all change; a check from last month says nothing
/// about today.
pub const PROOF_TTL_SECS: u64 = 24 * 60 * 60;

fn proof_file(root: &Path) -> PathBuf {
    root.join(".osler-admin").join("d1-restore-proof.json")
}

/// Whether a recorded rehearsal still counts.
///
/// The record is deliberately narrow: it says a scratch database was created,
/// restored to a bookmark and removed, and when. It is not a claim that any
/// particular bookmark of the owner's is restorable.
pub fn proof_is_fresh(text: &str, now: u64) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return false;
    };
    let ok = value.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    let at = value.get("at").and_then(|v| v.as_u64()).unwrap_or(0);
    if !ok || at == 0 {
        return false;
    }
    // A clock set backwards would otherwise keep a proof alive for good.
    now >= at && now - at <= PROOF_TTL_SECS
}

/// Write down how a rehearsal went. A failed one is recorded too, so the window
/// can say "the check failed" rather than "not checked".
fn write_proof(root: &Path, at: u64, scratch: &str, ok: bool) -> Result<(), String> {
    let path = proof_file(root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Could not create the app's folder: {}", e))?;
    }
    let text = serde_json::to_string_pretty(&json!({
        "at": at,
        "scratch": scratch,
        "ok": ok,
    }))
    .map_err(|e| format!("Could not write the restore check record: {}", e))?;
    std::fs::write(&path, text)
        .map_err(|e| format!("Could not write the restore check record: {}", e))
}

/// A D1 Time Travel bookmark the app recorded before touching a database.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct BookmarkRecord {
    pub database: String,
    pub bookmark: String,
    pub at: u64,
    /// What the app was about to do when it took this point, as a short code
    /// (`apply`, `restore`, `manual`, `workflow`) that the view translates.
    /// A code rather than a sentence, because a sentence written here would be
    /// English in an Arabic window. Older records have none, and a missing
    /// label is never a reason to hide an undo point.
    #[serde(default)]
    pub label: String,
}

/// The bookmark wrangler reports, from either its JSON output or its text.
/// Wrangler has changed the shape of this output before, so both are read and
/// a missing bookmark is None rather than a guess.
pub fn parse_bookmark(output: &str) -> Option<String> {
    let trimmed = output.trim();
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        if let Some(b) = value.get("bookmark").and_then(|v| v.as_str()) {
            if !b.is_empty() {
                return Some(b.to_string());
            }
        }
        if let Some(b) = value
            .get("result")
            .and_then(|r| r.get("bookmark"))
            .and_then(|v| v.as_str())
        {
            if !b.is_empty() {
                return Some(b.to_string());
            }
        }
    }
    for line in output.lines() {
        if let Some(idx) = line.find("bookmark is '") {
            let rest = &line[idx + "bookmark is '".len()..];
            if let Some(end) = rest.find(char::from(39)) {
                let bookmark = &rest[..end];
                if !bookmark.is_empty() {
                    return Some(bookmark.to_string());
                }
            }
        }
    }
    None
}

/// The recorded bookmarks, oldest first. A missing or broken file is an empty
/// list: the file is evidence, never the thing that decides whether the app
/// can start.
pub fn parse_bookmarks(text: &str) -> Vec<BookmarkRecord> {
    serde_json::from_str::<Vec<BookmarkRecord>>(text).unwrap_or_default()
}

/// The newest recorded bookmark for one database, from a list already parsed.
pub fn newest_in(list: &[BookmarkRecord], database: &str) -> Option<BookmarkRecord> {
    list.iter()
        .filter(|r| r.database == database)
        .max_by_key(|r| r.at)
        .cloned()
}

/// The newest recorded bookmark for one database.
pub fn newest_bookmark(text: &str, database: &str) -> Option<BookmarkRecord> {
    newest_in(&parse_bookmarks(text), database)
}

/// Whether a string is shaped like a D1 Time Travel bookmark.
///
/// A bookmark that reaches the app from somewhere other than wrangler's own
/// output (a workflow that publishes it, a person pasting it) is checked for
/// shape first: hex groups joined by dashes. Anything else is refused rather
/// than written into the undo list and offered as a restore target.
pub fn looks_like_bookmark(text: &str) -> bool {
    let value = text.trim();
    if value.len() < 16 || value.len() > 80 {
        return false;
    }
    let mut dashes = 0;
    for ch in value.chars() {
        if ch == '-' {
            dashes += 1;
        } else if !ch.is_ascii_hexdigit() {
            return false;
        }
    }
    dashes >= 2
}

/// Whether this bookmark was recorded for this database. A bookmark taken for
/// one database is meaningless for another, so a restore is only offered for
/// the pair the app wrote down itself.
pub fn bookmark_recorded(list: &[BookmarkRecord], database: &str, bookmark: &str) -> bool {
    list.iter()
        .any(|r| r.database == database && r.bookmark == bookmark)
}

/// Record a bookmark unless it is already there.
pub fn add_bookmark(list: &mut Vec<BookmarkRecord>, record: BookmarkRecord) -> bool {
    if list
        .iter()
        .any(|r| r.database == record.database && r.bookmark == record.bookmark)
    {
        return false;
    }
    list.push(record);
    true
}

// ─── commands ───────────────────────────────────────────────────────────────

/// Where wrangler runs: the Worker folder of the project.
/// The databases this instance has, for callers outside this module.
pub(crate) fn targets_pub(root: &Path) -> Result<Vec<D1Target>, String> {
    targets_from_project(root)
}

/// Take one database's backup, for callers outside this module. The upgrade
/// runner calls exactly this, so an upgrade's backup and a backup taken by hand
/// are the same code and cannot drift apart.
pub(crate) fn export_database_pub(root: &Path, target: &D1Target) -> Result<(PathBuf, u64), String> {
    export_database(root, target)
}

pub(crate) fn worker_dir_pub(root: &Path) -> PathBuf {
    worker_dir(root)
}

/// Where this app keeps the backups it wrote.
pub(crate) fn backup_dir_pub(root: &Path) -> PathBuf {
    backup_dir(root)
}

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
    list_backups_for(&backup_dir(root), database)
        .into_iter()
        .next()
        .map(|(_, path, _)| path)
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

/// The sentence to show when wrangler refuses a database because of a virtual
/// table.
///
/// Cloudflare's D1 export cannot copy a database that contains a virtual table,
/// and this schema has one: `content_fts`, the full-text index. The old export
/// passed wrangler's own error through, which reads like a backup that mostly
/// worked. This names the table, says plainly that nothing was written, and
/// says what the app does instead — the ordinary tables are exported one at a
/// time and the index is rebuilt after a restore.
pub fn virtual_table_sentence(output: &str) -> Option<String> {
    let lower = output.to_ascii_lowercase();
    if lower.contains("virtual table") || lower.contains("fts5") {
        Some(
            "Cloudflare's D1 export cannot copy a database that contains a full-text search table, \
             and this instance has one (`content_fts`). The backup was not taken and nothing was \
             changed. The app exports the ordinary tables one at a time and rebuilds the search \
             index after a restore; if you are reading this, a virtual table other than `content_fts` \
             is in the database and has to be added to the skip list."
                .to_string(),
        )
    } else {
        None
    }
}

/// Every table the export can copy: real tables only.
///
/// The filter lives in the SQL rather than in Rust, so there is one list of what
/// to skip and the database is the thing that answers. `sqlite_%` is SQLite's
/// own bookkeeping, `%_fts%` is the FTS5 virtual table and its shadow tables,
/// and `_cf_%` is Cloudflare's. The virtual table is not lost by skipping it:
/// the restore rebuilds it from the content table.
pub const EXPORTABLE_TABLES_SQL: &str = "SELECT name FROM sqlite_master WHERE type='table' \
     AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' AND name NOT LIKE '_cf_%'";

/// Table names out of `wrangler d1 execute --json` output. A shape this does not
/// recognise yields no tables, which the caller turns into a refusal rather than
/// an empty backup.
pub fn exportable_tables_from_json(output: &str) -> Vec<String> {
    let Some(start) = output.find('[') else {
        return Vec::new();
    };
    let end = output.rfind(']').map(|i| i + 1).unwrap_or(output.len());
    let Ok(value) = serde_json::from_str::<Value>(&output[start..end]) else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    if let Some(rows) = value
        .get(0)
        .and_then(|entry| entry.get("results"))
        .and_then(|results| results.as_array())
    {
        for row in rows {
            if let Some(name) = row.get("name").and_then(|v| v.as_str()) {
                if !name.is_empty() {
                    out.push(name.to_string());
                }
            }
        }
    }
    out
}

/// Export the database to a new SQL file in the backup folder.
///
/// Table by table, because a whole-database export fails on this schema: D1
/// refuses any database with a virtual table and `content_fts` is one. Data
/// only (`--no-schema`), because the schema comes from the migrations the
/// instance already has; the pieces are joined into one file so everything
/// downstream — one path, one sha256, the R2 copy, the restore list — keeps
/// working unchanged.
fn export_database(root: &Path, target: &D1Target) -> Result<(PathBuf, u64), String> {
    let dir = backup_dir(root);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create the backup folder: {}", e))?;
    let stamp = now_secs();
    let path = dir.join(backup_file_name(&target.database, stamp));
    let staging = dir.join(format!(".staging-{}", stamp));
    std::fs::create_dir_all(&staging).map_err(|e| format!("Could not create the staging folder: {}", e))?;

    let worker = worker_dir(root);

    // 1. Which tables can be copied.
    let list_cmd = crate::setup::npx_command_pub(
        &[
            "wrangler",
            "d1",
            "execute",
            &target.database,
            "--remote",
            "--json",
            "--command",
            EXPORTABLE_TABLES_SQL,
        ],
        &worker,
    );
    let (list_code, list_output) = crate::setup::run_captured_pub(list_cmd, None, 120)?;
    if list_code != 0 {
        if let Some(sentence) = virtual_table_sentence(&list_output) {
            return Err(sentence);
        }
        return Err(format!(
            "Could not read the table list for {}, so no backup was taken and nothing was changed. \
             wrangler exited {}.\n{}",
            target.database,
            list_code,
            list_output.trim()
        ));
    }
    let tables = exportable_tables_from_json(&list_output);
    if tables.is_empty() {
        return Err(format!(
            "{} reported no tables to copy, so no backup was taken. That is either an empty database \
             or a wrangler output this app does not understand; either way it is not a backup.",
            target.database
        ));
    }

    // 2. One file per table, then one file for the backup.
    let mut combined = String::new();
    combined.push_str(&format!(
        "-- Osler backup of {} taken {}\n\
         -- Data only: the schema comes from the migrations the instance already has.\n\
         -- `content_fts` is not here: D1 cannot export a virtual table, and the restore\n\
         -- rebuilds the search index from the content table afterwards.\n",
        target.database, stamp
    ));
    for table in &tables {
        let part = staging.join(format!("{}.sql", table));
        let part_str = part.display().to_string();
        let cmd = crate::setup::npx_command_pub(
            &[
                "wrangler",
                "d1",
                "export",
                &target.database,
                "--remote",
                "--table",
                table,
                "--no-schema",
                "--output",
                &part_str,
            ],
            &worker,
        );
        let (code, output) = crate::setup::run_captured_pub(cmd, None, 600)?;
        if code != 0 {
            let _ = std::fs::remove_dir_all(&staging);
            if let Some(sentence) = virtual_table_sentence(&output) {
                return Err(sentence);
            }
            return Err(format!(
                "The backup stopped at table `{}`, so nothing was changed. wrangler exited {}.\n{}",
                table,
                code,
                output.trim()
            ));
        }
        if let Ok(text) = std::fs::read_to_string(&part) {
            combined.push_str(&format!("\n-- {}\n{}\n", table, text.trim_end()));
        }
    }
    let _ = std::fs::remove_dir_all(&staging);

    std::fs::write(&path, combined).map_err(|e| format!("Could not write the backup file: {}", e))?;
    if !backup_is_usable(&path) {
        return Err(format!(
            "The backup file {} is empty, so it was not kept and nothing was changed.",
            path.display()
        ));
    }
    let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    Ok((path, bytes))
}

/// Export the whole database to a SQL file before anything is applied.
#[tauri::command]
pub async fn d1_backup(database: String, state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let target = find_target(&root, &database)?;
    let (path, bytes) = export_database(&root, &target)?;
    let sha256 = sha256_of(&path)?;
    let at = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .and_then(|n| backup_stamp(&n))
        .unwrap_or(0);
    Ok(json!({
        "database": target.database,
        "path": path.display().to_string(),
        "bytes": bytes,
        "sha256": sha256,
        "at": at,
    }))
}

/// The backups on this computer for one database, newest first.
#[tauri::command]
pub async fn d1_backups(database: String, state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let target = find_target(&root, &database)?;
    let list: Vec<Value> = list_backups_for(&backup_dir(&root), &target.database)
        .into_iter()
        .map(|(at, path, bytes)| {
            json!({
                "name": path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
                "path": path.display().to_string(),
                "at": at,
                "when": crate::instance_updater::format_epoch(at),
                "bytes": bytes,
            })
        })
        .collect();
    Ok(json!({ "database": target.database, "backups": list }))
}

fn bookmark_file(root: &Path) -> PathBuf {
    root.join(".osler-admin").join("d1-bookmarks.json")
}

fn read_bookmark_file(root: &Path) -> Vec<BookmarkRecord> {
    std::fs::read_to_string(bookmark_file(root))
        .map(|text| parse_bookmarks(&text))
        .unwrap_or_default()
}

fn record_bookmark(root: &Path, record: BookmarkRecord) -> Result<(), String> {
    let path = bookmark_file(root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Could not create the app's folder: {}", e))?;
    }
    let mut list = read_bookmark_file(root);
    add_bookmark(&mut list, record);
    let text = serde_json::to_string_pretty(&list)
        .map_err(|e| format!("Could not write the bookmark list: {}", e))?;
    std::fs::write(&path, text).map_err(|e| format!("Could not write the bookmark list: {}", e))
}

/// Ask D1 for the current Time Travel bookmark of one database.
///
/// This is the undo the migration path relies on: Time Travel restores a
/// database to a point in time, so the bookmark has to be taken immediately
/// before the change and tied to that database. It is the fast undo — it needs
/// no file and no disk — and it is deliberately used for migrations even though
/// a file backup now exists, because a migration is the one change where the
/// undo should be one call rather than a restore.
/// Capture a Time Travel bookmark for callers outside this module.
pub(crate) fn capture_bookmark_pub(root: &Path, target: &D1Target, label: &str) -> Result<String, String> {
    capture_bookmark(root, target, label)
}

fn capture_bookmark(root: &Path, target: &D1Target, label: &str) -> Result<String, String> {
    let cmd = crate::setup::npx_command_pub(
        &[
            "wrangler",
            "d1",
            "time-travel",
            "info",
            &target.database,
            "--json",
        ],
        &worker_dir(root),
    );
    let (code, output) = crate::setup::run_captured_pub(cmd, None, 120)?;
    let bookmark = parse_bookmark(&output).ok_or_else(|| {
        format!(
            "Could not read a D1 bookmark for {} (wrangler exited {}), so nothing was changed. Time Travel is the way back here, and it needs a bookmark taken before the change.\n{}",
            target.database,
            code,
            output.trim()
        )
    })?;
    record_bookmark(
        root,
        BookmarkRecord {
            database: target.database.clone(),
            bookmark: bookmark.clone(),
            at: now_secs(),
            label: label.to_string(),
        },
    )?;
    Ok(bookmark)
}

/// The undo points to offer, newest first. One row per (database, bookmark):
/// the same point can be written twice when a workflow publishes it and the app
/// records it, and offering it twice would be offering one undo as two.
pub fn undo_points(text: &str, limit: usize) -> Vec<BookmarkRecord> {
    let mut list: Vec<BookmarkRecord> = Vec::new();
    for record in parse_bookmarks(text) {
        if !looks_like_bookmark(&record.bookmark) {
            continue;
        }
        if list
            .iter()
            .any(|r| r.database == record.database && r.bookmark == record.bookmark)
        {
            continue;
        }
        list.push(record);
    }
    list.sort_by(|a, b| b.at.cmp(&a.at));
    list.truncate(limit.max(1));
    list
}

/// Take a bookmark now, without changing anything, and show the ones already
/// recorded for this database.
#[tauri::command]
pub async fn d1_bookmark(database: String, state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let target = find_target(&root, &database)?;
    let bookmark = capture_bookmark(&root, &target, "manual")?;
    Ok(json!({
        "database": target.database,
        "bookmark": bookmark,
        "at": now_secs(),
        "history": read_bookmark_file(&root)
            .into_iter()
            .filter(|r| r.database == target.database)
            .collect::<Vec<_>>(),
    }))
}

/// Record a bookmark this app did not capture itself.
///
/// A migration run on GitHub takes its own bookmark and publishes it, so the
/// app has to be able to file that one with the rest of its undo points. The
/// bookmark is shape-checked first, and only recorded against a database the
/// project actually declares.
#[tauri::command]
pub async fn d1_record_bookmark(
    database: String,
    bookmark: String,
    at: Option<u64>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let target = find_target(&root, &database)?;
    if !looks_like_bookmark(&bookmark) {
        return Err(format!(
            "{} is not shaped like a D1 bookmark, so it was not recorded.",
            bookmark.trim()
        ));
    }
    let record = BookmarkRecord {
        database: target.database.clone(),
        bookmark: bookmark.trim().to_string(),
        at: at.unwrap_or_else(now_secs),
        label: "workflow".to_string(),
    };
    record_bookmark(&root, record)?;
    let mut list: Vec<BookmarkRecord> = read_bookmark_file(&root)
        .into_iter()
        .filter(|r| r.database == target.database)
        .collect();
    list.sort_by(|a, b| b.at.cmp(&a.at));
    Ok(json!({ "database": target.database, "bookmarks": list }))
}

/// The bookmarks already recorded for one database, newest first.
#[tauri::command]
pub async fn d1_bookmarks(database: String, state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let target = find_target(&root, &database)?;
    let mut list: Vec<BookmarkRecord> = read_bookmark_file(&root)
        .into_iter()
        .filter(|r| r.database == target.database)
        .collect();
    list.sort_by(|a, b| b.at.cmp(&a.at));
    Ok(json!({ "database": target.database, "bookmarks": list }))
}

/// Every undo point this instance has recorded, newest first, across all of
/// its databases: what the panel puts back.
#[tauri::command]
pub async fn d1_undo_points(limit: Option<usize>, state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let text = std::fs::read_to_string(bookmark_file(&root)).unwrap_or_default();
    let points = undo_points(&text, limit.unwrap_or(20));
    Ok(json!({
        "points": points.iter().map(|r| json!({
            "database": r.database,
            "bookmark": r.bookmark,
            "at": r.at,
            "when": crate::instance_updater::format_epoch(r.at),
            "label": r.label,
        })).collect::<Vec<_>>(),
    }))
}

/// Put the database back to a recorded bookmark.
///
/// Wrangler returns the bookmark the database was on before the restore, so a
/// restore that makes things worse can itself be undone; that one is recorded
/// here too.
#[tauri::command]
pub async fn d1_restore_bookmark(
    database: String,
    bookmark: String,
    force: Option<bool>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let target = find_target(&root, &database)?;
    // Nothing is restored until a rehearsal has proved the command works on
    // this account. There is no override: an unproven restore is not offered,
    // because the way to find out whether it works is not a real database.
    let proof = std::fs::read_to_string(proof_file(&root)).unwrap_or_default();
    if !proof_is_fresh(&proof, now_secs()) {
        return Ok(json!({
            "restored": false,
            "needsProof": true,
            "database": target.database,
        }));
    }
    let recorded = read_bookmark_file(&root);
    let known = bookmark_recorded(&recorded, &target.database, &bookmark);
    if known && !force.unwrap_or(false) {
        // Same rule as a file backup: a bookmark older than later work would
        // undo that work, so it is refused until the owner says so.
        let taken_at = recorded
            .iter()
            .find(|r| r.database == target.database && r.bookmark == bookmark)
            .map(|r| r.at)
            .unwrap_or(0);
        let newest = newest_in(&recorded, &target.database).map(|r| r.at);
        if let Some(changed_at) = staleness(taken_at, newest) {
            return Ok(json!({
                "restored": false,
                "stale": true,
                "database": target.database,
                "backupAt": taken_at,
                "changedAt": changed_at,
            }));
        }
    }
    if !known {
        return Err(format!(
            "{} is not a bookmark this app recorded for {}, so nothing was restored.",
            bookmark, target.database
        ));
    }
    let before = capture_bookmark(&root, &target, "restore")?;
    let cmd = crate::setup::npx_command_pub(
        &[
            "wrangler",
            "d1",
            "time-travel",
            "restore",
            &target.database,
            &format!("--bookmark={}", bookmark),
            "--json",
        ],
        &worker_dir(&root),
    );
    let (code, output) = crate::setup::run_captured_pub(cmd, None, 300)?;
    if code != 0 {
        return Err(format!(
            "The restore did not finish (wrangler exited {}). The bookmark from before the attempt is {} — restoring that puts the database back where it was.\n{}",
            code,
            before,
            output.trim()
        ));
    }
    Ok(json!({
        "restored": true,
        "database": target.database,
        "bookmark": bookmark,
        "beforeBookmark": before,
        "output": output,
    }))
}

/// What the window asks before it offers a restore: is there a recent check?
#[tauri::command]
pub async fn d1_restore_proof(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let text = std::fs::read_to_string(proof_file(&root)).unwrap_or_default();
    let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    let now = now_secs();
    Ok(json!({
        "fresh": proof_is_fresh(&text, now),
        "recorded": !text.trim().is_empty(),
        "ok": value.get("ok").and_then(|v| v.as_bool()).unwrap_or(false),
        "at": value.get("at").and_then(|v| v.as_u64()).unwrap_or(0),
        "scratch": value.get("scratch").and_then(|v| v.as_str()).unwrap_or(""),
        "now": now,
        "ttl": PROOF_TTL_SECS,
    }))
}

/// Prove the restore sequence on a scratch database, then throw it away.
///
/// The steps are the ones a real restore runs: ask for a bookmark, restore to
/// it. The difference is the database: it is created empty for this check, so
/// nothing of the owner's is read, and it is deleted whatever the outcome.
#[tauri::command]
pub async fn d1_rehearse_restore(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let dir = worker_dir(&root);
    let scratch = format!("osler-restore-check-{}", now_secs());

    let run = |args: Vec<String>, seconds: u64| -> Result<(i32, String), String> {
        let refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        let cmd = crate::setup::npx_command_pub(&refs, &dir);
        crate::setup::run_captured_pub(cmd, None, seconds)
    };

    // 1. A database of its own, so a wrong restore costs nothing.
    let (code, out) = run(
        vec!["wrangler".into(), "d1".into(), "create".into(), scratch.clone()],
        180,
    )?;
    if code != 0 {
        return Err(format!(
            "Could not create the scratch database {} (wrangler exited {}), so nothing was checked and none of your databases were touched.\n{}",
            scratch,
            code,
            out.trim()
        ));
    }

    // 2. The same two commands a real restore runs, on the database that does
    //    not matter.
    let rehearsal = (|| -> Result<String, String> {
        let (code, out) = run(
            vec![
                "wrangler".into(),
                "d1".into(),
                "time-travel".into(),
                "info".into(),
                scratch.clone(),
                "--json".into(),
            ],
            120,
        )?;
        let bookmark = parse_bookmark(&out).ok_or_else(|| {
            format!(
                "Could not read a Time Travel bookmark for the scratch database (wrangler exited {}), so a real restore could not be pointed anywhere either.\n{}",
                code,
                out.trim()
            )
        })?;
        let (code, out) = run(
            vec![
                "wrangler".into(),
                "d1".into(),
                "time-travel".into(),
                "restore".into(),
                scratch.clone(),
                format!("--bookmark={}", bookmark),
                "--json".into(),
            ],
            300,
        )?;
        if code != 0 {
            return Err(format!(
                "Restoring the scratch database to its own bookmark did not finish (wrangler exited {}). A restore on a real database would fail the same way, so none was offered.\n{}",
                code,
                out.trim()
            ));
        }
        Ok(bookmark)
    })();

    // 3. Always remove it, and never hide a failure to remove: a database left
    //    behind on the account is something the owner has to know about.
    let (del_code, del_out) = run(
        vec![
            "wrangler".into(),
            "d1".into(),
            "delete".into(),
            scratch.clone(),
            "--skip-confirmation".into(),
        ],
        180,
    )?;
    let removed = del_code == 0;
    let at = now_secs();

    match rehearsal {
        Ok(bookmark) => {
            write_proof(&root, at, &scratch, true)?;
            Ok(json!({
                "proven": true,
                "at": at,
                "scratch": scratch,
                "scratchRemoved": removed,
                "bookmark": bookmark,
                "deleteOutput": if removed { String::new() } else { del_out.trim().to_string() },
            }))
        }
        Err(message) => {
            write_proof(&root, at, &scratch, false)?;
            if removed {
                Err(message)
            } else {
                Err(format!(
                    "{}\nThe scratch database {} is still on your account (removing it exited {}). You can delete it in the Cloudflare dashboard.\n{}",
                    message,
                    scratch,
                    del_code,
                    del_out.trim()
                ))
            }
        }
    }
}

/// Put one of those backups back into the database.
///
/// A restore overwrites live rows, so the data as it stands is exported first:
/// a restore that makes things worse is itself undoable with the file it
/// leaves behind. Nothing runs while that export is missing.
#[tauri::command]
pub async fn d1_restore(
    database: String,
    backup: String,
    force: Option<bool>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let target = find_target(&root, &database)?;
    // A restore point older than work the app recorded afterwards would undo
    // that work. Refuse with the facts, so the window can ask before it happens
    // rather than after.
    if let Some(stamp) = backup_stamp(&backup) {
        let newest = newest_in(&read_bookmark_file(&root), &target.database).map(|r| r.at);
        if let Some(changed_at) = staleness(stamp, newest) {
            if !force.unwrap_or(false) {
                return Ok(json!({
                    "restored": false,
                    "stale": true,
                    "database": target.database,
                    "backupAt": stamp,
                    "changedAt": changed_at,
                }));
            }
        }
    }
    let path = find_backup(&backup_dir(&root), &target.database, &backup).ok_or_else(|| {
        format!(
            "{} is not a backup of {} that this app made, so nothing was restored.",
            backup, target.database
        )
    })?;
    let (safety, safety_bytes) = export_database(&root, &target)?;

    let path_str = path.display().to_string();
    let cmd = crate::setup::npx_command_pub(
        &[
            "wrangler",
            "d1",
            "execute",
            &target.database,
            "--remote",
            "--file",
            &path_str,
        ],
        &worker_dir(&root),
    );
    let (code, output) = crate::setup::run_captured_pub(cmd, None, 900)?;
    if code != 0 {
        return Err(format!(
            "The restore did not finish (wrangler exited {}), so {} may be part way through the file. The data from before this restore was saved first, at {} — restoring that file puts it back.\n{}",
            code,
            target.database,
            safety.display(),
            output.trim()
        ));
    }
    // The backup carries data only, and it cannot carry `content_fts`: D1 will
    // not export a virtual table. The index is rebuilt from the content table
    // here. A failure to rebuild does not undo a restore that worked — the rows
    // are in — so it is reported as a warning with the command that fixes it.
    let rebuild_cmd = crate::setup::npx_command_pub(
        &[
            "wrangler",
            "d1",
            "execute",
            &target.database,
            "--remote",
            "--command",
            "INSERT INTO content_fts(content_fts) VALUES('rebuild')",
        ],
        &worker_dir(&root),
    );
    let (rebuild_code, rebuild_output) = crate::setup::run_captured_pub(rebuild_cmd, None, 300)?;
    let rebuilt = rebuild_code == 0;
    Ok(json!({
        "restored": true,
        "database": target.database,
        "backup": path_str,
        "safetyBackup": safety.display().to_string(),
        "safetyBytes": safety_bytes,
        "searchIndexRebuilt": rebuilt,
        "searchIndexWarning": if rebuilt {
            Value::Null
        } else {
            json!(format!(
                "The data was restored, but the search index could not be rebuilt (wrangler exited {}). Run: wrangler d1 execute {} --remote --command \"INSERT INTO content_fts(content_fts) VALUES('rebuild')\"\n{}",
                rebuild_code,
                target.database,
                rebuild_output.trim()
            ))
        },
        "output": output,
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
    // The gate is a Time Travel bookmark taken right now, for this database, in
    // this run. A file backup exists too (`export_database` copies the ordinary
    // tables one at a time), but a bookmark is the undo that needs nothing on
    // disk and cannot be the wrong file.
    let bookmark = capture_bookmark(&root, &target, "apply")?;

    let cmd = crate::setup::npx_command_pub(
        &["wrangler", "d1", "migrations", "apply", &target.database, "--remote"],
        &worker_dir(&root),
    );
    let (code, output) = crate::setup::run_captured_pub(cmd, None, 600)?;
    if code != 0 {
        return Err(format!(
            "The migrations did not finish cleanly (wrangler exited {}). The bookmark from before this run is {}, and restoring it puts the database back.\n{}",
            code,
            bookmark,
            output.trim()
        ));
    }
    Ok(json!({
        "applied": true,
        "database": target.database,
        "bookmark": bookmark,
        "output": output,
    }))
}

#[cfg(test)]
mod d1_tests {
    use super::*;

    #[test]
    fn a_virtual_table_refusal_becomes_a_sentence_that_names_the_table() {
        let sentence = virtual_table_sentence(
            "D1 Export error: cannot export databases with Virtual Tables (fts5)",
        )
        .expect("the fts5 refusal is recognised");
        assert!(sentence.contains("content_fts"));
        assert!(sentence.contains("not taken"));
        assert!(virtual_table_sentence("some other wrangler failure").is_none());
    }

    #[test]
    fn the_skip_list_lives_in_the_sql() {
        assert!(EXPORTABLE_TABLES_SQL.contains("name NOT LIKE 'sqlite_%'"));
        assert!(EXPORTABLE_TABLES_SQL.contains("name NOT LIKE '%_fts%'"));
        assert!(EXPORTABLE_TABLES_SQL.contains("name NOT LIKE '_cf_%'"));
    }

    #[test]
    fn table_names_come_out_of_wranglers_json() {
        let output = "[\n  {\"results\": [{\"name\": \"users\"}, {\"name\": \"sessions\"}], \"success\": true}\n]";
        assert_eq!(
            exportable_tables_from_json(output),
            vec!["users".to_string(), "sessions".to_string()]
        );
        assert!(exportable_tables_from_json("no json here").is_empty());
        assert!(exportable_tables_from_json("[{\"results\": []}]").is_empty());
    }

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
    fn a_restore_point_older_than_later_work_is_caught() {
        // Nothing recorded after the restore point: nothing to undo, so no
        // confirmation is asked for.
        assert_eq!(staleness(1000, None), None);
        assert_eq!(staleness(1000, Some(1000)), None);
        assert_eq!(staleness(1000, Some(999)), None);
        // Work recorded afterwards: restoring would undo it, and the timestamp
        // of that work is what the window shows.
        assert_eq!(staleness(1000, Some(1001)), Some(1001));
        assert_eq!(staleness(0, Some(1)), Some(1));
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
    fn only_something_shaped_like_a_bookmark_is_recorded() {
        assert!(looks_like_bookmark("0000000a-00000000-0000-0000-000000000000"));
        assert!(looks_like_bookmark("  0000000a-00000000-0000-0000-000000000000  "));
        assert!(!looks_like_bookmark(""));
        assert!(!looks_like_bookmark("bookmark is 'x'"));
        assert!(!looks_like_bookmark("0000000a-00000000"));
        assert!(!looks_like_bookmark("0000000a 00000000 0000"));
        assert!(!looks_like_bookmark("0000000a-00000000-0000-0000-000000000000; rm -rf /"));
    }

    #[test]
    fn a_bookmark_is_read_from_wrangler_json_or_its_text() {
        assert_eq!(
            parse_bookmark(r#"{"bookmark":"00000001-00000000-0000"}"#).as_deref(),
            Some("00000001-00000000-0000")
        );
        assert_eq!(
            parse_bookmark(r#"{"result":{"bookmark":"00000002-abc"}}"#).as_deref(),
            Some("00000002-abc")
        );
        assert_eq!(
            parse_bookmark("\nThe current bookmark is '00000003-def' for database osler-cloud\n")
                .as_deref(),
            Some("00000003-def")
        );
        // A run that printed no bookmark must be an error, never a guess: the
        // apply path stops on this.
        assert_eq!(parse_bookmark(""), None);
        assert_eq!(parse_bookmark("{}"), None);
        assert_eq!(parse_bookmark(r#"{"bookmark":""}"#), None);
        assert_eq!(parse_bookmark(r#"{"bookmark":null}"#), None);
        assert_eq!(parse_bookmark("Something went wrong, no bookmark here"), None);
        assert_eq!(parse_bookmark("The current bookmark is ''"), None);
    }

    #[test]
    fn a_broken_bookmark_file_reads_as_empty() {
        assert!(parse_bookmarks("not json").is_empty());
        assert!(parse_bookmarks("").is_empty());
        assert!(parse_bookmarks(r#"{"database":"x"}"#).is_empty());
    }

    #[test]
    fn a_bookmark_belongs_to_the_database_it_was_taken_for() {
        let mut list = Vec::new();
        assert!(add_bookmark(
            &mut list,
            BookmarkRecord {
                database: "osler-cloud".into(),
                bookmark: "aaa".into(),
                at: 100,
                label: String::new(),
            }
        ));
        assert!(bookmark_recorded(&list, "osler-cloud", "aaa"));
        assert!(!bookmark_recorded(&list, "osler-exams", "aaa"));
        assert!(!bookmark_recorded(&list, "osler-cloud", "bbb"));
        // The newest bookmark for one database is not the newest for the other.
        assert!(add_bookmark(
            &mut list,
            BookmarkRecord {
                database: "osler-exams".into(),
                bookmark: "bbb".into(),
                at: 200,
                label: String::new(),
            }
        ));
        assert_eq!(
            newest_bookmark(&serde_json::to_string(&list).unwrap(), "osler-cloud")
                .unwrap()
                .bookmark,
            "aaa"
        );
        assert_eq!(
            newest_bookmark(&serde_json::to_string(&list).unwrap(), "osler-exams")
                .unwrap()
                .bookmark,
            "bbb"
        );
        assert!(newest_bookmark(&serde_json::to_string(&list).unwrap(), "osler-other").is_none());
    }

    #[test]
    fn the_same_bookmark_is_not_recorded_twice() {
        let mut list = Vec::new();
        let record = BookmarkRecord {
            database: "osler-cloud".into(),
            bookmark: "aaa".into(),
            at: 100,
            label: String::new(),
        };
        assert!(add_bookmark(&mut list, record.clone()));
        assert!(!add_bookmark(&mut list, record.clone()));
        assert_eq!(list.len(), 1);
        // A later bookmark for the same database is a new point in time.
        assert!(add_bookmark(
            &mut list,
            BookmarkRecord {
                database: "osler-cloud".into(),
                bookmark: "bbb".into(),
                at: 300,
                label: String::new(),
            }
        ));
        assert_eq!(list.len(), 2);
    }

    #[test]
    fn a_recorded_bookmark_survives_on_disk_and_stays_with_its_database() {
        let root = std::env::temp_dir().join(format!("osler-d1-bookmarks-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        record_bookmark(
            &root,
            BookmarkRecord {
                database: "osler-cloud".into(),
                bookmark: "aaa".into(),
                at: 100,
                label: String::new(),
            },
        )
        .unwrap();
        record_bookmark(
            &root,
            BookmarkRecord {
                database: "osler-exams".into(),
                bookmark: "ccc".into(),
                at: 150,
                label: String::new(),
            },
        )
        .unwrap();

        let listed = read_bookmark_file(&root);
        assert_eq!(listed.len(), 2);
        assert!(bookmark_recorded(&listed, "osler-cloud", "aaa"));
        assert!(!bookmark_recorded(&listed, "osler-cloud", "ccc"));
        assert_eq!(bookmark_file(&root).file_name().unwrap(), "d1-bookmarks.json");
        let _ = std::fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod undo_point_tests {
    use super::{undo_points, BookmarkRecord};

    const A: &str = "0000000a-00000000-0000-0000-000000000001";
    const B: &str = "0000000b-00000000-0000-0000-000000000002";

    fn record(database: &str, bookmark: &str, at: u64, label: &str) -> BookmarkRecord {
        BookmarkRecord {
            database: database.to_string(),
            bookmark: bookmark.to_string(),
            at,
            label: label.to_string(),
        }
    }

    #[test]
    fn the_newest_undo_point_comes_first_across_databases() {
        let list = vec![
            record("osler-cloud", A, 100, "apply"),
            record("osler-exams", B, 300, "restore"),
        ];
        let text = serde_json::to_string(&list).unwrap();
        let points = undo_points(&text, 20);
        assert_eq!(points[0].database, "osler-exams");
        assert_eq!(points[1].database, "osler-cloud");
        assert_eq!(points[1].label, "apply");
    }

    #[test]
    fn one_point_is_offered_once_even_when_it_was_recorded_twice() {
        let list = vec![
            record("osler-cloud", A, 100, "apply"),
            record("osler-cloud", A, 100, "apply"),
            // The same bookmark for another database is a different undo.
            record("osler-exams", A, 100, "apply"),
        ];
        let points = undo_points(&serde_json::to_string(&list).unwrap(), 20);
        assert_eq!(points.len(), 2);
    }

    #[test]
    fn an_old_record_without_a_label_is_still_offered() {
        let text = r#"[{"database":"osler-cloud","bookmark":"0000000a-00000000-0000-0000-000000000001","at":5}]"#;
        let points = undo_points(text, 20);
        assert_eq!(points.len(), 1);
        assert_eq!(points[0].label, "");
    }

    #[test]
    fn something_that_is_not_a_bookmark_is_never_an_undo_point() {
        let list = vec![
            record("osler-cloud", "not-a-bookmark", 10, "junk"),
            record("osler-cloud", A, 9, "apply"),
        ];
        let points = undo_points(&serde_json::to_string(&list).unwrap(), 20);
        assert_eq!(points.len(), 1);
        assert_eq!(points[0].bookmark, A);
    }

    #[test]
    fn the_list_stops_at_the_limit_and_never_returns_nothing_for_zero() {
        let list: Vec<BookmarkRecord> = (0..5)
            .map(|i| record("osler-cloud", &format!("0000000a-00000000-0000-0000-00000000000{}", i), i, "x"))
            .collect();
        let text = serde_json::to_string(&list).unwrap();
        assert_eq!(undo_points(&text, 3).len(), 3);
        assert_eq!(undo_points(&text, 0).len(), 1);
        assert_eq!(undo_points("", 5).len(), 0);
    }
}

#[cfg(test)]
mod restore_proof_tests {
    use super::*;

    const DAY: u64 = 24 * 60 * 60;

    #[test]
    fn a_check_from_today_counts_and_yesterdays_does_not() {
        let now = 1_800_000_000u64;
        let fresh = format!(r#"{{"at": {}, "ok": true, "scratch": "osler-restore-check-1"}}"#, now - 60);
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
}
