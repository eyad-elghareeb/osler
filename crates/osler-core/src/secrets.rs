//! The Worker's secrets: the optional integrations' switches.
//!
//! `wrangler secret put <NAME>` writes one, `wrangler secret delete <NAME> -y`
//! removes one, and removing one is how an optional integration is turned off
//! server-side. Two rules matter here and are enforced before a process starts:
//! a secret name is a name (upper case, digits, underscores), and only the
//! optional integrations' secrets may be deleted, because deleting the wrong one
//! takes the instance down. A value is never logged, and never written to disk.

use std::path::{Path, PathBuf};

/// The secrets that belong to optional integrations. Deleting one of these
/// turns a feature off; deleting anything else is a mistake.
pub const OPTIONAL_SECRETS: &[&str] = &[
    "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET",
    "TURNSTILE_SECRET_KEY",
    "EMAIL_WORKER_URL",
    "EMAIL_TOKEN",
    "EMAIL_WORKER_TOKEN",
    "RESEND_API_KEY",
    "EMAIL_FROM",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecretsError {
    /// A secret name that is not a name.
    BadName(String),
    /// A secret that is not one of the optional integrations'.
    NotOptional(String),
    /// A value that is empty: wrangler would prompt, and nothing would be set.
    EmptyValue(String),
    NoWorkerDir(PathBuf),
    Failed {
        name: String,
        why: String,
    },
    NotStarted(String),
}

impl SecretsError {
    pub fn english(&self) -> String {
        match self {
            SecretsError::BadName(name) => format!(
                "Invalid secret name: {name:?}. Upper-case letters, digits and underscores only."
            ),
            SecretsError::NotOptional(name) => {
                format!("Refusing to delete non-optional secret: {name}")
            }
            SecretsError::EmptyValue(name) => format!("{name} has no value to save."),
            SecretsError::NoWorkerDir(dir) => {
                format!("Worker directory not found: {}", dir.display())
            }
            SecretsError::Failed { name, why } => {
                format!("Failed to set secret {name}: {why}")
            }
            SecretsError::NotStarted(why) => format!("wrangler could not be started: {why}"),
        }
    }
}

/// A secret name as wrangler writes it: upper case, digits and underscores. The
/// name reaches a command line, and on Windows that line goes through cmd.exe.
pub fn valid_secret_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

pub fn is_optional(name: &str) -> bool {
    OPTIONAL_SECRETS.contains(&name)
}

pub fn put_args(name: &str) -> Vec<String> {
    ["wrangler", "secret", "put", name]
        .iter()
        .map(|s| s.to_string())
        .collect()
}

pub fn delete_args(name: &str) -> Vec<String> {
    ["wrangler", "secret", "delete", name, "-y"]
        .iter()
        .map(|s| s.to_string())
        .collect()
}

/// Wrangler's way of saying the secret was not there. Deleting a secret that is
/// already gone is the state the caller wanted, so it is not a failure.
pub fn already_gone(output: &str) -> bool {
    let lower = output.to_lowercase();
    lower.contains("not found") || lower.contains("does not exist") || lower.contains("no such")
}

fn worker_dir(root: &Path) -> PathBuf {
    root.join("cloudflare").join("worker")
}

fn checked_dir(root: &Path) -> Result<PathBuf, SecretsError> {
    let dir = worker_dir(root);
    if dir.is_dir() {
        Ok(dir)
    } else {
        Err(SecretsError::NoWorkerDir(dir))
    }
}

fn last_line(out: &str) -> String {
    crate::migrations::last_line(out)
}

fn validate_put(name: &str, value: &str) -> Result<(), SecretsError> {
    if !valid_secret_name(name) {
        return Err(SecretsError::BadName(name.to_string()));
    }
    if value.trim().is_empty() {
        return Err(SecretsError::EmptyValue(name.to_string()));
    }
    Ok(())
}

/// Write one secret. The value goes to wrangler on stdin and nowhere else.
pub fn put(root: &Path, name: &str, value: &str) -> Result<(), SecretsError> {
    validate_put(name, value)?;
    let dir = checked_dir(root)?;
    let args = put_args(name);
    let borrowed: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let mut cmd = crate::proc::platform_command("npx", &borrowed, &dir);
    let (code, _) =
        crate::proc::run_captured(&mut cmd, Some(value), 120).map_err(SecretsError::NotStarted)?;
    if code != 0 {
        return Err(SecretsError::Failed {
            name: name.to_string(),
            why: format!("Wrangler exited with status {code}"),
        });
    }
    Ok(())
}

fn validate_delete(name: &str) -> Result<(), SecretsError> {
    if !valid_secret_name(name) {
        return Err(SecretsError::BadName(name.to_string()));
    }
    if !is_optional(name) {
        return Err(SecretsError::NotOptional(name.to_string()));
    }
    Ok(())
}

/// Delete one secret. Only an optional integration's secret may be deleted.
pub fn delete(root: &Path, name: &str) -> Result<(), SecretsError> {
    validate_delete(name)?;
    let dir = checked_dir(root)?;
    let args = delete_args(name);
    let borrowed: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let (code, out) = crate::proc::npx(&borrowed, &dir, 120).map_err(SecretsError::NotStarted)?;
    if code != 0 && !already_gone(&out) {
        return Err(SecretsError::Failed {
            name: name.to_string(),
            why: last_line(&out),
        });
    }
    Ok(())
}

/// A stopped batch distinguishes untouched local refusals from a remote
/// operation that might have succeeded before its response was lost.
#[derive(Debug, PartialEq, Eq)]
pub enum BatchError {
    Refused(SecretsError),
    Unconfirmed {
        completed: Vec<String>,
        name: String,
    },
}

impl BatchError {
    pub fn english(&self) -> String {
        match self {
            Self::Refused(error) => format!("Nothing was sent: {}", error.english()),
            Self::Unconfirmed { completed, name } if completed.is_empty() => format!(
                "Could not confirm the change to {name}. Check the Worker before retrying."
            ),
            Self::Unconfirmed { completed, name } => format!(
                "Completed: {}. Could not confirm the change to {name}. Check the Worker before retrying.",
                completed.join(", ")
            ),
        }
    }
}

fn run_batch<T>(
    root: &Path,
    items: &[T],
    name_of: impl Fn(&T) -> &str,
    validate: impl Fn(&T) -> Result<(), SecretsError>,
    mut apply: impl FnMut(&T) -> Result<(), SecretsError>,
) -> Result<Vec<String>, BatchError> {
    for item in items {
        validate(item).map_err(BatchError::Refused)?;
    }
    checked_dir(root).map_err(BatchError::Refused)?;
    let mut completed = Vec::new();
    for item in items {
        let name = name_of(item).to_owned();
        if apply(item).is_err() {
            // Do not echo process output: it might contain credential values.
            return Err(BatchError::Unconfirmed { completed, name });
        }
        completed.push(name);
    }
    Ok(completed)
}

pub fn put_batch(root: &Path, secrets: &[(String, String)]) -> Result<Vec<String>, BatchError> {
    run_batch(
        root,
        secrets,
        |item| &item.0,
        |(name, value)| validate_put(name, value),
        |(name, value)| put(root, name, value),
    )
}

pub fn delete_batch(root: &Path, names: &[String]) -> Result<Vec<String>, BatchError> {
    run_batch(
        root,
        names,
        |name| name,
        |name| validate_delete(name),
        |name| delete(root, name),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_secret_name_is_a_name() {
        for good in ["GOOGLE_CLIENT_ID", "TURNSTILE_SECRET_KEY", "A1"] {
            assert!(valid_secret_name(good), "{good:?} should be accepted");
        }
        for bad in [
            "",
            "google_client_id",
            "GOOGLE-CLIENT-ID",
            "GOOGLE CLIENT",
            "X&calc",
            "X;DROP",
            "X\nY",
            &"A".repeat(65),
        ] {
            assert!(!valid_secret_name(bad), "{bad:?} must be refused");
        }
    }

    #[test]
    fn the_command_lines_are_fixed() {
        assert_eq!(
            put_args("GOOGLE_CLIENT_ID"),
            ["wrangler", "secret", "put", "GOOGLE_CLIENT_ID"]
        );
        assert_eq!(
            delete_args("GOOGLE_CLIENT_ID"),
            ["wrangler", "secret", "delete", "GOOGLE_CLIENT_ID", "-y"]
        );
    }

    /// Deleting is the dangerous half: only an optional integration's secret.
    #[test]
    fn only_optional_secrets_may_be_deleted() {
        assert!(is_optional("TURNSTILE_SECRET_KEY"));
        for name in ["JWT_SECRET", "ADMIN_TOKEN", "SESSION_KEY"] {
            assert!(!is_optional(name), "{name} must not be deletable");
        }
    }

    /// Every refusal that can be made before a process starts, is.
    #[test]
    fn refusals_happen_before_wrangler_is_started() {
        let root = std::env::temp_dir().join("osler-secrets-refusals");
        assert_eq!(
            put(&root, "X&calc", "v"),
            Err(SecretsError::BadName("X&calc".to_string()))
        );
        assert_eq!(
            put(&root, "GOOGLE_CLIENT_ID", "   "),
            Err(SecretsError::EmptyValue("GOOGLE_CLIENT_ID".to_string()))
        );
        assert_eq!(
            delete(&root, "JWT_SECRET"),
            Err(SecretsError::NotOptional("JWT_SECRET".to_string()))
        );
        // And with a good name but no Worker directory, it stops there.
        assert!(matches!(
            put(&root, "GOOGLE_CLIENT_ID", "value"),
            Err(SecretsError::NoWorkerDir(_))
        ));
        assert!(SecretsError::EmptyValue("X".into())
            .english()
            .contains("no value to save"));
    }

    /// A secret that is already gone is the state the caller asked for.
    #[test]
    fn a_missing_secret_is_already_off() {
        assert!(already_gone("✘ Secret GOOGLE_CLIENT_ID not found"));
        assert!(already_gone("The secret does not exist"));
        assert!(!already_gone("Successfully deleted"));
    }

    #[test]
    fn google_batch_reports_local_refusal_partial_write_and_uncertain_first_write() {
        let root = std::env::temp_dir().join(format!("osler-secret-batch-{}", std::process::id()));
        std::fs::create_dir_all(worker_dir(&root)).unwrap();
        let mut items = [
            ("GOOGLE_CLIENT_ID".into(), "fixture-id".into()),
            ("GOOGLE_CLIENT_SECRET".into(), String::new()),
        ];
        let invoke = |items: &[(String, String)], fail_on: usize| {
            let mut calls = 0;
            let result = run_batch(
                &root,
                items,
                |item| &item.0,
                |(name, value)| validate_put(name, value),
                |(name, _)| {
                    calls += 1;
                    if calls == fail_on {
                        Err(SecretsError::Failed {
                            name: name.clone(),
                            why: "fixture credential must not appear".into(),
                        })
                    } else {
                        Ok(())
                    }
                },
            );
            (calls, result)
        };
        let (calls, refusal) = invoke(&items, 2);
        assert_eq!(calls, 0);
        assert!(matches!(
            refusal,
            Err(BatchError::Refused(SecretsError::EmptyValue(_)))
        ));
        items[1].1 = "fixture-secret".into();
        let (calls, partial) = invoke(&items, 2);
        assert_eq!(calls, 2);
        let partial = partial.unwrap_err();
        assert_eq!(
            partial,
            BatchError::Unconfirmed {
                completed: vec!["GOOGLE_CLIENT_ID".into()],
                name: "GOOGLE_CLIENT_SECRET".into()
            }
        );
        assert!(!partial.english().contains("fixture credential"));
        let (calls, uncertain) = invoke(&items, 1);
        assert_eq!(calls, 1);
        assert!(
            matches!(uncertain, Err(BatchError::Unconfirmed { completed, .. }) if completed.is_empty())
        );
        assert_eq!(invoke(&items, 3).1.unwrap().len(), 2);
        std::fs::remove_dir_all(root).unwrap();
    }
}
