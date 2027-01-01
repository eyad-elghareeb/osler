//! Table-by-table D1 export into a local SQL backup.
//!
//! Cloudflare's whole-database export refuses any database that holds a virtual
//! table, and this schema holds one: `content_fts`. So the backup is taken one
//! ordinary table at a time, data only, and the pieces are joined into one file
//! so that everything downstream — one path, one digest, the cloud copy, the
//! restore list — keeps working with a single file.
//!
//! The sentences here are the ones the shipped admin app shows, word for word,
//! because both windows take the same backup and a reader who has seen one
//! should not have to work out whether the other means something different.

use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::d1::{worker_dir, Target};
use crate::d1_backups::{backup_dir, backup_file_name, backup_is_usable};
use crate::proc;

/// Every table the export can copy: real tables only.
///
/// The filter lives in the SQL rather than in Rust, so there is one list of what
/// to skip and the database is the thing that answers. `sqlite_` is SQLite's
/// own bookkeeping, `_fts` anywhere is the FTS5 virtual table and its shadow
/// tables, and `_cf_` is Cloudflare's. The virtual table is not lost by
/// skipping it: the restore rebuilds it from the content table.
///
/// Spelled with substr/instr, never LIKE patterns: this SQL rides a
/// `cmd /C` command line on Windows, where a `%…%` pair is an
/// environment-variable expansion that silently rewrites the query
/// (and the spawn guard now refuses it outright).
pub const EXPORTABLE_TABLES_SQL: &str = "SELECT name FROM sqlite_master WHERE type='table' \
     AND lower(substr(name, 1, 7)) <> 'sqlite_' \
     AND instr(lower(name), '_fts') = 0 \
     AND lower(substr(name, 1, 4)) <> '_cf_'";

/// The first table name that may not be exported, if any. A table name
/// comes back from the remote database and then becomes three things
/// at once: a `--table` argument (on Windows, a `cmd /C` command
/// line), a staging filename, and a line in the backup. A name like
/// `../../x`, `--output=…` or `x&calc` — creatable by anyone with D1
/// write access or a stray migration — would write the export outside
/// the staging folder, aim wrangler at another flag, or run a second
/// command. This schema's tables are plain identifiers, so anything
/// else refuses the whole backup by name rather than being skipped
/// into a silently incomplete one.
pub fn invalid_table_name(tables: &[String]) -> Option<&str> {
    tables
        .iter()
        .map(String::as_str)
        .find(|name| {
            name.is_empty()
                || name.len() > 128
                || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
}

/// A backup that was written, with what it costs to check later.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Exported {
    pub path: PathBuf,
    pub bytes: u64,
    pub sha256: String,
    pub at: u64,
    pub tables: Vec<String>,
}

/// The sentence to show when wrangler refuses a database because of a virtual
/// table. Wrangler's own error reads like a backup that mostly worked.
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

/// Table names out of `wrangler d1 execute --json` output. A shape this does not
/// recognise yields no tables, which the caller turns into a refusal rather than
/// an empty backup.
pub fn exportable_tables_from_json(output: &str) -> Vec<String> {
    let Some(start) = output.find('[') else {
        return Vec::new();
    };
    let end = output.rfind(']').map(|i| i + 1).unwrap_or(output.len());
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&output[start..end]) else {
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

/// The scratch folder for one export. It goes away when the export ends,
/// whichever way it ends: a refusal used to leave `.staging-<stamp>` behind in
/// the backup folder, where it reads as a backup that is not one.
struct Staging {
    dir: PathBuf,
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn sha256_of(path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("Could not read the backup: {}", e))?;
    Ok(Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect())
}

/// Export one database to a new SQL file in the local backup folder.
///
/// Runs wrangler through `npx` in the Worker folder, the way the shipped app
/// does, so both windows take the same backup of the same database. Nothing is
/// written to the project until the whole file is assembled and non-empty.
pub fn export(root: &Path, target: &Target) -> Result<Exported, String> {
    if !crate::migrations::valid_database_name(&target.database)
        || target.database.starts_with('-')
    {
        return Err(
            "That database name cannot be sent to Wrangler, so no backup was taken and nothing was changed."
                .to_string(),
        );
    }
    let dir = backup_dir(root);
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Could not create the backup folder: {}", e))?;
    let at = now_secs();
    let path = dir.join(backup_file_name(&target.database, at));
    let staging = Staging {
        dir: dir.join(format!(".staging-{}", at)),
    };
    std::fs::create_dir_all(&staging.dir)
        .map_err(|e| format!("Could not create the staging folder: {}", e))?;
    let worker = worker_dir(root);

    // 1. Which tables can be copied.
    let (list_code, list_output) = proc::npx(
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
        120,
    )?;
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
    if let Some(bad) = invalid_table_name(&tables) {
        return Err(format!(
            "The database holds a table named `{bad}`, which cannot be exported safely, so no backup was taken and nothing was changed. Rename or drop that table, then take the backup again."
        ));
    }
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
        target.database, at
    ));
    for table in &tables {
        let part = staging.dir.join(format!("{}.sql", table));
        let part_str = part.display().to_string();
        let run = proc::npx(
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
            600,
        );
        let (code, output) = run?;
        if code != 0 {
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
    drop(staging);

    std::fs::write(&path, combined)
        .map_err(|e| format!("Could not write the backup file: {}", e))?;
    if !backup_is_usable(&path) {
        return Err(format!(
            "The backup file {} is empty, so it was not kept and nothing was changed.",
            path.display()
        ));
    }
    let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let sha256 = sha256_of(&path)?;
    Ok(Exported {
        path,
        bytes,
        sha256,
        at,
        tables,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_skip_list_lives_in_the_sql() {
        assert!(EXPORTABLE_TABLES_SQL.contains("lower(substr(name, 1, 7)) <> 'sqlite_'"));
        assert!(EXPORTABLE_TABLES_SQL.contains("instr(lower(name), '_fts') = 0"));
        assert!(EXPORTABLE_TABLES_SQL.contains("lower(substr(name, 1, 4)) <> '_cf_'"));
        // No LIKE patterns: a % pair is cmd.exe variable expansion on
        // the Windows command line this SQL rides.
        assert!(!EXPORTABLE_TABLES_SQL.contains('%'));
    }

    #[test]
    fn a_table_name_that_is_not_an_identifier_refuses_the_backup() {
        let good: Vec<String> = ["users", "content_fts_data", "t2"].iter().map(|s| s.to_string()).collect();
        assert_eq!(invalid_table_name(&good), None);
        for bad in ["../../evil", "--output=/tmp/x", "x&calc", "x y", "x.sql", "", "a/b", "a\\b"] {
            let tables = vec!["users".to_string(), bad.to_string()];
            assert_eq!(invalid_table_name(&tables), Some(bad), "{bad:?}");
        }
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

    /// Nothing is written when the table list cannot be read: the export never
    /// leaves an empty file that looks like a backup.
    #[test]
    fn a_refusal_before_any_table_leaves_no_backup_behind() {
        let root = std::env::temp_dir().join(format!("osler-export-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("cloudflare").join("worker")).unwrap();
        let target = Target {
            binding: "DB".into(),
            database: "osler-cloud".into(),
            migrations_dir: "migrations".into(),
        };
        // No wrangler in this folder and no network: the first command fails.
        let result = export(&root, &target);
        assert!(result.is_err(), "an export with no wrangler is not a backup");
        let dir = backup_dir(&root);
        let files: Vec<_> = std::fs::read_dir(&dir)
            .map(|entries| entries.flatten().map(|e| e.file_name()).collect())
            .unwrap_or_default();
        assert!(files.is_empty(), "a failed export left {files:?} behind");
        let _ = std::fs::remove_dir_all(&root);
    }
}
