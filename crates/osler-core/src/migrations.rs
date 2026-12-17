//! Applying an instance's D1 migrations, and looking at them without applying.
//!
//! `wrangler d1 migrations apply <database> --remote` is the only thing that
//! changes the owner's database, so the pieces are kept apart here: the name is
//! checked before a command line is built, the command line itself is a pure
//! function that can be read in a test, and the read - `migrations list` - has
//! its own function so a window can show what is pending without touching
//! anything.

use std::path::{Path, PathBuf};

/// What a finished apply reports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Applied {
    pub database: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MigrationsError {
    /// The database name is not one we will put on a command line.
    BadName(String),
    /// There is no Worker directory to run wrangler from.
    NoWorkerDir(PathBuf),
    /// Wrangler exited non-zero; the sentence carries its last line.
    Failed(String),
    /// The command could not be started at all.
    NotStarted(String),
}

impl MigrationsError {
    pub fn english(&self) -> String {
        match self {
            MigrationsError::BadName(name) => format!(
                "Invalid D1 database name: {name:?}. Letters, digits and dashes only."
            ),
            MigrationsError::NoWorkerDir(dir) => {
                format!("Worker directory not found: {}", dir.display())
            }
            MigrationsError::Failed(why) => format!("Failed to apply D1 migrations: {why}"),
            MigrationsError::NotStarted(why) => {
                format!("wrangler could not be started: {why}")
            }
        }
    }
}

/// A D1 database name as Cloudflare allows it: letters, digits and dashes, up to
/// 63 characters. The name ends up on a command line, so this is the check that
/// keeps it a name.
pub fn valid_database_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 63
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
}

/// The last line of wrangler's output that says anything, which is the line a
/// person reads.
pub fn last_line(out: &str) -> String {
    out.lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("unknown error")
        .to_string()
}

/// `wrangler d1 migrations apply <database> --remote`, as the arguments it takes.
pub fn apply_args(database: &str) -> Vec<String> {
    [
        "wrangler",
        "d1",
        "migrations",
        "apply",
        database,
        "--remote",
    ]
    .iter()
    .map(|part| part.to_string())
    .collect()
}

/// `wrangler d1 migrations list <database> --remote`: what would be applied,
/// without applying it.
pub fn list_args(database: &str) -> Vec<String> {
    ["wrangler", "d1", "migrations", "list", database, "--remote"]
        .iter()
        .map(|part| part.to_string())
        .collect()
}

fn worker_dir(root: &Path) -> PathBuf {
    root.join("cloudflare").join("worker")
}

/// Run one wrangler command in the Worker directory, with a cap.
fn run(root: &Path, database: &str, args: &[String], seconds: u64) -> Result<(i32, String), MigrationsError> {
    if !valid_database_name(database) {
        return Err(MigrationsError::BadName(database.to_string()));
    }
    let dir = worker_dir(root);
    if !dir.is_dir() {
        return Err(MigrationsError::NoWorkerDir(dir));
    }
    let borrowed: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    crate::proc::npx(&borrowed, &dir, seconds).map_err(MigrationsError::NotStarted)
}

/// Apply the database's pending migrations. This writes to the owner's
/// database: nothing calls it without the owner pressing a button.
pub fn apply(root: &Path, database: &str) -> Result<Applied, MigrationsError> {
    let (code, out) = run(root, database, &apply_args(database), 180)?;
    if code != 0 {
        return Err(MigrationsError::Failed(last_line(&out)));
    }
    Ok(Applied {
        database: database.to_string(),
    })
}

/// What is pending, without applying it. A read: safe to press.
pub fn list(root: &Path, database: &str) -> Result<String, MigrationsError> {
    let (code, out) = run(root, database, &list_args(database), 90)?;
    if code != 0 {
        return Err(MigrationsError::Failed(last_line(&out)));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_database_name_is_a_name_and_nothing_else() {
        for good in ["osler-cloud", "site-db", "db1", &"a".repeat(63)] {
            assert!(valid_database_name(good), "{good:?} should be accepted");
        }
        for bad in [
            "",
            "with space",
            "semi;colon",
            "dash-`whoami`",
            "quote\"",
            "new\nline",
            "slash/path",
            &"a".repeat(64),
        ] {
            assert!(!valid_database_name(bad), "{bad:?} must be refused");
        }
        assert!(MigrationsError::BadName("x y".into())
            .english()
            .contains("Invalid D1 database name"));
    }

    /// The two command lines are fixed: the database is one argument, and the
    /// read and the write differ by one word.
    #[test]
    fn the_commands_are_built_from_the_name_and_nothing_else() {
        assert_eq!(
            apply_args("site-db"),
            ["wrangler", "d1", "migrations", "apply", "site-db", "--remote"]
        );
        assert_eq!(
            list_args("site-db"),
            ["wrangler", "d1", "migrations", "list", "site-db", "--remote"]
        );
    }

    /// A refused name never reaches a process, and never reaches the disk either.
    #[test]
    fn a_bad_name_is_refused_before_wrangler_is_started() {
        let root = std::env::temp_dir().join("osler-migrations-bad-name");
        let why = apply(&root, "site db; rm -rf /").unwrap_err();
        assert!(matches!(why, MigrationsError::BadName(_)));
        let why = list(&root, "site db").unwrap_err();
        assert!(matches!(why, MigrationsError::BadName(_)));
    }

    #[test]
    fn a_project_without_a_worker_directory_is_refused_by_name() {
        let root = std::env::temp_dir().join("osler-migrations-no-worker");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let why = apply(&root, "site-db").unwrap_err();
        assert!(matches!(why, MigrationsError::NoWorkerDir(_)));
        assert!(why.english().contains("Worker directory not found"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_failure_sentence_carries_wranglers_last_line() {
        let out = "line one\n\n  Error: database not found  \n\n";
        assert_eq!(last_line(out), "Error: database not found");
        assert_eq!(last_line("   "), "unknown error");
        assert!(MigrationsError::Failed("Error: x".into())
            .english()
            .contains("Failed to apply D1 migrations: Error: x"));
    }
}
