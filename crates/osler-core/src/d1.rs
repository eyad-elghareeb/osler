// d1.rs — the D1 databases a project declares, and their migration files.
//
// Both windows need the same answer to "what can be migrated here", and both
// used to work it out themselves: the Tauri app in its d1 command module, the
// native window in its Migrations screen. The parsing lives here now so the two
// cannot disagree about which databases exist.
//
// Reads only: declared targets, files, and Wrangler migration status.

use std::path::{Path, PathBuf};

/// One database the Worker declares in `wrangler.toml`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub binding: String,
    pub database: String,
    pub migrations_dir: String,
}

pub fn worker_dir(root: &Path) -> PathBuf {
    root.join("cloudflare").join("worker")
}

/// `key = "value"` on a line, ignoring a trailing comment.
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

/// Every D1 target the Worker declares, in file order.
///
/// Commented blocks are skipped: the repository ships its optional shards
/// commented out, and offering a database that is not switched on would be a
/// trap. Any other section header closes the current block, so a binding that
/// follows `[[d1_databases]]` in a different table cannot be attributed to it.
pub fn parse_targets(toml: &str) -> Vec<Target> {
    let mut out: Vec<Target> = Vec::new();
    let mut current: Option<Target> = None;

    fn flush(into: &mut Vec<Target>, target: Option<Target>) {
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
            current = Some(Target {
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

/// The databases this project can migrate. The two failures are sentences the
/// user can act on, not io errors, which is why they are written here.
pub fn targets(root: &Path) -> Result<Vec<Target>, String> {
    let path = worker_dir(root).join("wrangler.toml");
    let text = std::fs::read_to_string(&path).map_err(|_| {
        "No cloudflare/worker/wrangler.toml in this project, so there are no databases to migrate."
            .to_string()
    })?;
    let found = parse_targets(&text);
    if found.is_empty() {
        return Err(
            "wrangler.toml declares no D1 database, so there is nothing to migrate.".to_string(),
        );
    }
    Ok(found)
}

/// The `.sql` files in a target's directory, sorted, so "the newest two" means
/// the same thing in both windows. A missing directory is an empty list: a
/// database can be declared before its first migration is written.
pub fn migration_files(root: &Path, target: &Target) -> Vec<String> {
    let dir = worker_dir(root).join(&target.migrations_dir);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            name.ends_with(".sql").then_some(name)
        })
        .collect();
    names.sort();
    names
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MigrationStatus {
    pub database: String,
    pub binding: String,
    pub pending: Vec<String>,
    pub applied: Vec<String>,
    pub raw: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StatusError {
    InvalidName,
    Project(String),
    NotDeclared,
    Command(String),
    Failed(i32),
    Unrecognized,
}

impl StatusError {
    pub fn english(&self) -> String {
        match self {
            Self::InvalidName => "That database name cannot be sent to Wrangler.".into(),
            Self::Project(reason) => reason.clone(),
            Self::NotDeclared => "This project no longer declares that database. Refresh the project and retry.".into(),
            Self::Command(reason) => format!("Could not run Wrangler: {reason}"),
            Self::Failed(code) => format!("Wrangler could not list migrations (exit {code}). Check the Cloudflare sign-in and try again."),
            Self::Unrecognized => "Wrangler did not return a recognizable migration list. Status is unknown.".into(),
        }
    }
}

pub fn migration_status(root: &Path, database: &str) -> Result<MigrationStatus, StatusError> {
    status_with(root, database, |args, dir| crate::proc::npx(args, dir, 120))
}

fn status_with(
    root: &Path,
    database: &str,
    query: impl FnOnce(&[&str], &Path) -> Result<(i32, String), String>,
) -> Result<MigrationStatus, StatusError> {
    if !crate::migrations::valid_database_name(database) || database.starts_with('-') {
        return Err(StatusError::InvalidName);
    }
    let target = targets(root)
        .map_err(StatusError::Project)?
        .into_iter()
        .find(|target| target.database == database)
        .ok_or(StatusError::NotDeclared)?;
    let args = crate::migrations::list_args(database);
    let borrowed: Vec<_> = args.iter().map(String::as_str).collect();
    let (code, raw) = query(&borrowed, &worker_dir(root)).map_err(StatusError::Command)?;
    if code != 0 {
        return Err(StatusError::Failed(code));
    }
    let (pending, applied) = parse_migration_list(&raw);
    if pending.is_empty()
        && applied.is_empty()
        && !raw
            .to_ascii_lowercase()
            .contains("no migrations to be applied")
    {
        return Err(StatusError::Unrecognized);
    }
    Ok(MigrationStatus {
        database: target.database,
        binding: target.binding,
        pending,
        applied,
        raw,
    })
}

#[cfg(test)]
mod migration_status_tests {
    use super::*;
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
        let (pending, applied) =
            parse_migration_list("0005_guest_presence.sql\n0006_tickets.sql\n");
        assert_eq!(pending.len(), 2);
        assert!(applied.is_empty());
    }

    #[test]
    fn checks_the_declared_database_with_a_read_only_command() {
        let root = std::env::temp_dir().join(format!("osler-status-{}", std::process::id()));
        let dir = worker_dir(&root);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("wrangler.toml"),
            "[[d1_databases]]\nbinding = \"DB\"\ndatabase_name = \"school-db\"\n",
        )
        .unwrap();
        let response = status_with(&root, "school-db", |args, cwd| {
            assert_eq!(
                args,
                [
                    "wrangler",
                    "d1",
                    "migrations",
                    "list",
                    "school-db",
                    "--remote"
                ]
            );
            assert_eq!(cwd, dir);
            Ok((0, "Migrations to be applied:\n001_pending.sql\n".into()))
        })
        .unwrap();
        assert_eq!(response.pending, ["001_pending.sql"]);
        assert_eq!(response.binding, "DB");
        assert_eq!(
            status_with(&root, "other-db", |_, _| panic!("must not run")),
            Err(StatusError::NotDeclared)
        );
        assert_eq!(
            status_with(&root, "--remote", |_, _| panic!("must not run")),
            Err(StatusError::InvalidName)
        );
        assert_eq!(
            status_with(&root, "school-db", |_, _| Ok((1, "001_pending.sql".into()))),
            Err(StatusError::Failed(1))
        );
        assert_eq!(
            status_with(&root, "school-db", |_, _| Ok((
                0,
                "Unexpected output".into()
            ))),
            Err(StatusError::Unrecognized)
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(tag: &str, toml: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("osler-d1-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let worker = dir.join("cloudflare").join("worker");
        std::fs::create_dir_all(worker.join("migrations")).unwrap();
        std::fs::create_dir_all(worker.join("migrations-exams")).unwrap();
        std::fs::write(worker.join("wrangler.toml"), toml).unwrap();
        dir
    }

    const TWO: &str = r#"
name = "osler-cloud"

[[d1_databases]]
binding = "DB"
database_name = "osler-cloud"

[[d1_databases]]
binding = "EXAMS_DB"
database_name = "osler-exams"
migrations_dir = "migrations-exams"
"#;

    #[test]
    fn reads_every_declared_database_in_file_order() {
        let found = parse_targets(TWO);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].binding, "DB");
        assert_eq!(found[0].database, "osler-cloud");
        assert_eq!(found[0].migrations_dir, "migrations");
        assert_eq!(found[1].binding, "EXAMS_DB");
        assert_eq!(found[1].migrations_dir, "migrations-exams");
    }

    #[test]
    fn a_commented_block_is_not_a_database() {
        let toml = format!(
            "{TWO}\n# [[d1_databases]]\n# binding = \"DB_SYNC_1\"\n# database_name = \"osler-sync-1\"\n"
        );
        let found = parse_targets(&toml);
        assert_eq!(found.len(), 2);
        assert!(found.iter().all(|t| t.database != "osler-sync-1"));
    }

    #[test]
    fn a_trailing_comment_does_not_end_up_in_the_name() {
        let toml = "[[d1_databases]]\nbinding = \"DB\"\ndatabase_name = \"osler-cloud\" # core\n";
        let found = parse_targets(toml);
        assert_eq!(found[0].database, "osler-cloud");
    }

    #[test]
    fn another_section_closes_the_block() {
        let toml = "[[d1_databases]]\nbinding = \"DB\"\ndatabase_name = \"osler-cloud\"\n\n[observability]\nenabled = true\nbinding = \"NOT_A_DATABASE\"\n";
        let found = parse_targets(toml);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].binding, "DB");
    }

    #[test]
    fn the_files_come_from_the_directory_the_target_names() {
        let dir = project("files", TWO);
        let worker = dir.join("cloudflare").join("worker");
        std::fs::write(worker.join("migrations").join("0002_b.sql"), "--").unwrap();
        std::fs::write(worker.join("migrations").join("0001_a.sql"), "--").unwrap();
        std::fs::write(worker.join("migrations").join("notes.txt"), "--").unwrap();
        let found = targets(&dir).unwrap();
        assert_eq!(
            migration_files(&dir, &found[0]),
            vec!["0001_a.sql".to_string(), "0002_b.sql".to_string()]
        );
        assert!(migration_files(&dir, &found[1]).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_project_without_a_wrangler_file_says_so_in_words() {
        let dir = std::env::temp_dir().join(format!("osler-d1-none-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let err = targets(&dir).unwrap_err();
        assert!(err.contains("No cloudflare/worker/wrangler.toml"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_wrangler_file_with_no_databases_says_so_in_words() {
        let dir = project("empty", "name = \"osler-cloud\"\n");
        let err = targets(&dir).unwrap_err();
        assert!(err.contains("declares no D1 database"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
