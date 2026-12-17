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
    Unrecognized,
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

#[derive(Deserialize)]
struct QueryResult {
    success: bool,
    results: Vec<VersionRow>,
}

#[derive(Deserialize)]
struct VersionRow {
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
