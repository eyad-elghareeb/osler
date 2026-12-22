//! Read-only version evidence for an upgrade plan. This module has no command
//! that creates tables, records a version, applies migrations or takes a backup.

use std::path::Path;

use serde::Deserialize;

const VERSION_SELECT: &str = "SELECT value FROM instance_meta WHERE key = 'app_version'";

#[derive(Debug, PartialEq, Eq)]
pub enum RecordedVersion {
    Recorded(String),
    NotRecorded,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ProbeError {
    Project(String),
    MissingMainBinding,
    AmbiguousMainBinding,
    InvalidDatabaseName,
    Command(String),
    Failed(i32),
    /// A pending-migrations read that failed, naming the database. An
    /// unreadable list is not an empty one.
    ListFailed(String),
    Unrecognized,
}

impl ProbeError {
    /// The sentence the plan shows as a refusal. A failed read says it failed;
    /// it never reads as "nothing recorded" or "nothing pending".
    pub fn english(&self) -> String {
        match self {
            ProbeError::Project(why) => why.clone(),
            ProbeError::MissingMainBinding => {
                "cloudflare/worker/wrangler.toml declares no database with binding = \"DB\", so the recorded version cannot be read.".to_string()
            }
            ProbeError::AmbiguousMainBinding => {
                "cloudflare/worker/wrangler.toml declares the \"DB\" binding more than once, so the recorded version cannot be read from a database this app can name.".to_string()
            }
            ProbeError::InvalidDatabaseName => {
                "A database name in cloudflare/worker/wrangler.toml cannot be sent to Wrangler, so this instance cannot be read.".to_string()
            }
            ProbeError::Command(why) => format!(
                "Wrangler could not be started ({why}), so this instance could not be read. An unreadable instance is not an up-to-date one."
            ),
            ProbeError::Failed(code) => format!(
                "Could not read the recorded version (wrangler exited {code}), so this app cannot say what the instance is moving from. Sign in to Cloudflare on this machine, then check the plan again."
            ),
            ProbeError::ListFailed(why) => format!(
                "Could not read the pending migrations for {why}, so this app cannot say what is pending. An unreadable list is not an empty one, and the upgrade does not start on a guess. Sign in to Cloudflare on this machine, then check the plan again."
            ),
            ProbeError::Unrecognized => {
                "Wrangler answered in a shape this app does not recognise, so the instance's state is unknown here, not empty.".to_string()
            }
        }
    }
}

/// Read the stored version of the database that actually backs `env.DB`, not
/// simply the first D1 declaration. Missing or failed evidence never means the
/// instance recorded no version. Only a successful query with no row does.
pub fn read_recorded_version(root: &Path) -> Result<RecordedVersion, ProbeError> {
    read_with(root, |args, path| crate::proc::npx(args, path, 90))
}

fn read_with(
    root: &Path,
    query: impl FnOnce(&[&str], &Path) -> Result<(i32, String), String>,
) -> Result<RecordedVersion, ProbeError> {
    let targets = crate::d1::targets(root).map_err(ProbeError::Project)?;
    let mut main = targets.iter().filter(|target| target.binding == "DB");
    let target = main.next().ok_or(ProbeError::MissingMainBinding)?;
    if main.next().is_some() {
        return Err(ProbeError::AmbiguousMainBinding);
    }
    let db = target.database.as_str();
    if !crate::migrations::valid_database_name(db) || db.starts_with('-') {
        return Err(ProbeError::InvalidDatabaseName);
    }
    let args = [
        "wrangler",
        "d1",
        "execute",
        db,
        "--remote",
        "--json",
        "--command",
        VERSION_SELECT,
    ];
    let (code, out) = query(&args, &crate::d1::worker_dir(root)).map_err(ProbeError::Command)?;
    if code != 0 {
        return Err(ProbeError::Failed(code));
    }
    decode_version(&out)
}

const TRACKER_SELECT: &str =
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'";
const APPLIED_SELECT: &str = "SELECT name FROM d1_migrations ORDER BY id";

/// Which migrations are pending, across every database the instance declares.
///
/// Read-only in the strict sense: fixed SELECTs against Wrangler's own
/// journal, never `migrations list`, which initializes that journal table on
/// a database that has none. Pending is what the local files say minus what
/// the journal says was applied; a database with no journal has applied
/// nothing, so every local file is pending there. A read that fails is a
/// failure, never an empty list.
pub fn read_pending_migrations(root: &Path) -> Result<Vec<String>, ProbeError> {
    read_pending_with(root, |args, path| crate::proc::npx(args, path, 90))
}

fn read_pending_with(
    root: &Path,
    query: impl Fn(&[&str], &Path) -> Result<(i32, String), String>,
) -> Result<Vec<String>, ProbeError> {
    let targets = crate::d1::targets(root).map_err(ProbeError::Project)?;
    let mut pending: Vec<String> = Vec::new();
    for target in &targets {
        let db = target.database.as_str();
        if !crate::migrations::valid_database_name(db) || db.starts_with('-') {
            return Err(ProbeError::InvalidDatabaseName);
        }
        let applied = applied_migrations(root, db, &query)?;
        for name in crate::d1::migration_files(root, target) {
            if !applied.contains(&name) && !pending.contains(&name) {
                pending.push(name);
            }
        }
    }
    Ok(pending)
}

fn applied_migrations(
    root: &Path,
    db: &str,
    query: &impl Fn(&[&str], &Path) -> Result<(i32, String), String>,
) -> Result<Vec<String>, ProbeError> {
    let dir = crate::d1::worker_dir(root);
    let run = |sql: &str| -> Result<Vec<String>, ProbeError> {
        let args = [
            "wrangler",
            "d1",
            "execute",
            db,
            "--remote",
            "--json",
            "--command",
            sql,
        ];
        let (code, out) = query(&args, &dir).map_err(ProbeError::Command)?;
        if code != 0 {
            return Err(ProbeError::ListFailed(format!(
                "{db} (wrangler exited {code})"
            )));
        }
        decode_names(&out)
            .ok_or_else(|| ProbeError::ListFailed(format!("{db} (unrecognised answer)")))
    };
    if run(TRACKER_SELECT)?.is_empty() {
        return Ok(Vec::new());
    }
    run(APPLIED_SELECT)
}

fn decode_names(out: &str) -> Option<Vec<String>> {
    let mut rows = serde_json::Deserializer::from_str(out.trim_start_matches('\u{feff}').trim())
        .into_iter::<Vec<QueryResult>>();
    let parsed = rows.next()?.ok()?;
    let [answer] = parsed.as_slice() else {
        return None;
    };
    if !answer.success {
        return None;
    }
    Some(answer.results.iter().map(|row| row.value.clone()).collect())
}

#[derive(Deserialize)]
struct QueryResult {
    success: bool,
    results: Vec<VersionRow>,
}

#[derive(Deserialize)]
struct VersionRow {
    #[serde(alias = "name")]
    value: String,
}

fn decode_version(out: &str) -> Result<RecordedVersion, ProbeError> {
    // The process wrapper appends stderr to stdout. Parse only a whole JSON
    // array from the first non-whitespace character, then allow diagnostic
    // lines after it. A diagnostic or an HTML response cannot be a version.
    let mut rows = serde_json::Deserializer::from_str(out.trim_start_matches('\u{feff}').trim())
        .into_iter::<Vec<QueryResult>>();
    let parsed = rows
        .next()
        .ok_or(ProbeError::Unrecognized)?
        .map_err(|_| ProbeError::Unrecognized)?;
    let [answer] = parsed.as_slice() else {
        return Err(ProbeError::Unrecognized);
    };
    if !answer.success {
        return Err(ProbeError::Unrecognized);
    }
    match answer.results.as_slice() {
        [] => Ok(RecordedVersion::NotRecorded),
        [row] if valid_version(&row.value) => Ok(RecordedVersion::Recorded(row.value.clone())),
        _ => Err(ProbeError::Unrecognized),
    }
}

// Same shape as Worker instance-version.ts: a release tag or commit, not prose.
fn valid_version(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'+' | b'-'))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(label: &str, config: &str) -> std::path::PathBuf {
        let root =
            std::env::temp_dir().join(format!("osler-version-{label}-{}", std::process::id()));
        let dir = crate::d1::worker_dir(&root);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("wrangler.toml"), config).unwrap();
        root
    }

    #[test]
    fn the_version_query_uses_the_db_binding_even_when_exams_comes_first() {
        let root = fixture(
            "main",
            r#"
[[d1_databases]]
binding = "EXAMS_DB"
database_name = "school-exams"
[[d1_databases]]
binding = "DB"
database_name = "school-db"
"#,
        );
        let version = read_with(&root, |args, cwd| {
            assert_eq!(cwd, crate::d1::worker_dir(&root));
            assert_eq!(
                args,
                [
                    "wrangler",
                    "d1",
                    "execute",
                    "school-db",
                    "--remote",
                    "--json",
                    "--command",
                    "SELECT value FROM instance_meta WHERE key = 'app_version'"
                ]
            );
            Ok((
                0,
                r#"[{"success":true,"results":[{"value":"v1.1.0"}]}]"#.into(),
            ))
        });
        assert_eq!(version, Ok(RecordedVersion::Recorded("v1.1.0".into())));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn no_row_is_not_the_same_as_an_unknown_version() {
        assert_eq!(
            decode_version(r#"[{"success":true,"results":[]}]"#),
            Ok(RecordedVersion::NotRecorded)
        );
        for bad in [
            r#"[{"success":false,"results":[]}]"#,
            r#"[{"results":[]}]"#,
            r#"[{"success":true,"results":[{"value":"not a version"}]}]"#,
            "Unable to authenticate",
            "<html>sign in</html>",
            "[]",
        ] {
            assert_eq!(decode_version(bad), Err(ProbeError::Unrecognized), "{bad}");
        }
    }

    #[test]
    fn pending_is_local_files_minus_the_journal() {
        let root = fixture(
            "pending",
            r#"
[[d1_databases]]
binding = "DB"
database_name = "school-db"
"#,
        );
        let migrations = crate::d1::worker_dir(&root).join("migrations");
        std::fs::create_dir_all(&migrations).unwrap();
        for name in ["0001_a.sql", "0002_b.sql"] {
            std::fs::write(migrations.join(name), "--").unwrap();
        }
        let pending = read_pending_with(&root, |args, _| {
            let sql = args[7];
            if sql == TRACKER_SELECT {
                Ok((
                    0,
                    r#"[{"success":true,"results":[{"name":"d1_migrations"}]}]"#.into(),
                ))
            } else {
                Ok((
                    0,
                    r#"[{"success":true,"results":[{"name":"0001_a.sql"}]}]"#.into(),
                ))
            }
        });
        assert_eq!(pending, Ok(vec!["0002_b.sql".to_string()]));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn no_journal_means_nothing_applied_and_a_failed_read_is_not_empty() {
        let root = fixture(
            "pending-none",
            r#"
[[d1_databases]]
binding = "DB"
database_name = "school-db"
"#,
        );
        let migrations = crate::d1::worker_dir(&root).join("migrations");
        std::fs::create_dir_all(&migrations).unwrap();
        std::fs::write(migrations.join("0001_a.sql"), "--").unwrap();
        let pending = read_pending_with(&root, |_, _| {
            Ok((0, r#"[{"success":true,"results":[]}]"#.into()))
        });
        assert_eq!(pending, Ok(vec!["0001_a.sql".to_string()]));
        let failed = read_pending_with(&root, |_, _| Ok((1, "Unable to authenticate".into())));
        assert_eq!(
            failed,
            Err(ProbeError::ListFailed(
                "school-db (wrangler exited 1)".into()
            ))
        );
        assert!(failed.unwrap_err().english().contains("not an empty one"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn conflicting_main_declarations_stop_before_wrangler() {
        let root = fixture(
            "ambiguous",
            r#"
[[d1_databases]]
binding = "DB"
database_name = "school-db"
[[d1_databases]]
binding = "DB"
database_name = "other-db"
"#,
        );
        assert_eq!(
            read_with(&root, |_, _| panic!("unexpected command")),
            Err(ProbeError::AmbiguousMainBinding)
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_nonzero_exit_cannot_be_read_as_an_empty_result() {
        let root = fixture(
            "refusal",
            r#"
[[d1_databases]]
binding = "DB"
database_name = "school-db"
"#,
        );
        assert_eq!(
            read_with(&root, |_, _| Ok((
                1,
                r#"[{"success":true,"results":[]}]"#.into()
            ))),
            Err(ProbeError::Failed(1))
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
