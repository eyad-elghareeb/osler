//! The Dashboard's two read-only questions, answered in one place.
//!
//! "Check everything" asks the site, the Worker behind it, the database,
//! the repository link and the GitHub sign-in, in that order, and the first
//! problem is the one to fix first. "Check credentials" asks GitHub and
//! Cloudflare whether the credentials saved on this computer are still
//! accepted. Both only read: nothing is signed in, replaced or deployed.
//!
//! These used to be Tauri-side commands with no equivalent here, so the
//! native Dashboard's buttons could only say so. The pieces they need have
//! since moved into this crate one by one (the Worker health request, the
//! recorded-version probe, the stored-token read, the deploy config), so
//! the checks are assembled from those same pieces rather than re-asked
//! a second way.

use std::path::Path;

use serde_json::Value;

/// How one check came out. `Unknown` is its own answer: "could not be
/// asked" must never read as "refused", and neither may read as "works".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckState {
    Ok,
    Problem,
    Unknown,
}

/// One line of a check's answer. `id` names the row ("site", "worker",
/// "database", "repository", "signin", "github", "cloudflare") so a window
/// can label it in its own language; `detail` is the evidence, already a
/// sentence or a value worth showing as-is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Check {
    pub id: &'static str,
    pub state: CheckState,
    pub detail: String,
}

impl Check {
    fn ok(id: &'static str, detail: impl Into<String>) -> Self {
        Self {
            id,
            state: CheckState::Ok,
            detail: detail.into(),
        }
    }
    fn problem(id: &'static str, detail: impl Into<String>) -> Self {
        Self {
            id,
            state: CheckState::Problem,
            detail: detail.into(),
        }
    }
    fn unknown(id: &'static str, detail: impl Into<String>) -> Self {
        Self {
            id,
            state: CheckState::Unknown,
            detail: detail.into(),
        }
    }
}

/// The instance's own config, or `Null` when there is none to read. A
/// missing config is a fact the checks report, not an error that stops
/// the other questions from being asked.
fn instance_config(root: &Path) -> Value {
    std::fs::read_to_string(root.join("public").join("osler.config.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or(Value::Null)
}

fn config_value(config: &Value, section: &str, key: &str) -> Option<String> {
    config
        .get(section)
        .and_then(|s| s.get(key))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Ask an address for its front page. Any answer under 400 is the site
/// answering; a redirect is followed by the agent, so what comes back is
/// where a student would land.
fn check_site(url: Option<String>) -> Check {
    let Some(url) = url else {
        return Check::problem("site", "No site address is set in the instance config.");
    };
    let agent = ureq::AgentBuilder::new()
        .timeout_read(std::time::Duration::from_secs(8))
        .timeout(std::time::Duration::from_secs(10))
        .build();
    match agent.get(&url).call() {
        Ok(res) if res.status() < 400 => {
            Check::ok("site", format!("{url} answered {}.", res.status()))
        }
        Ok(res) => Check::problem("site", format!("{url} answered {}.", res.status())),
        Err(ureq::Error::Status(code, _)) => {
            Check::problem("site", format!("{url} answered {code}."))
        }
        Err(other) => Check::unknown("site", format!("{url} could not be reached: {other}")),
    }
}

fn check_worker(root: &Path) -> Check {
    let Some(url) = crate::upgrade_run::worker_url(root) else {
        return Check::problem("worker", "No Worker address is set in the instance config.");
    };
    match crate::health::check_worker_health(&url) {
        Ok(report) if report.ok => Check::ok("worker", format!("{url} says it is healthy.")),
        Ok(report) => Check::problem(
            "worker",
            format!(
                "{url} answered {} without saying it is healthy.",
                report.status
            ),
        ),
        Err(err) => Check::unknown("worker", err.english()),
    }
}

fn check_repository(root: &Path) -> Check {
    match crate::git::remote(root) {
        Ok(remote) if remote.is_empty() => {
            Check::problem("repository", "This project has no origin remote.")
        }
        Ok(remote) => match crate::github::parse_owner_repo(&remote) {
            Some((owner, repo)) => Check::ok("repository", format!("Linked to {owner}/{repo}.")),
            None => Check::problem(
                "repository",
                format!("The origin remote is not a GitHub repository: {remote}"),
            ),
        },
        Err(why) => Check::unknown("repository", why),
    }
}

/// The GitHub half of both checks: a saved token GitHub still accepts,
/// named by the account it belongs to.
fn check_github(id: &'static str, token: Option<String>) -> Check {
    let Some(token) = token.filter(|t| !t.trim().is_empty()) else {
        return Check::problem(id, "missing");
    };
    match crate::github::current_user(&token) {
        Ok(login) => Check::ok(id, login),
        Err(crate::github::ReposError::Unauthorized | crate::github::ReposError::Forbidden) => {
            Check::problem(id, "rejected")
        }
        Err(_) => Check::unknown(id, "unknown"),
    }
}

/// "Check everything", with the two facts a test must be able to stand in
/// for: the saved GitHub token and the database probe (which otherwise
/// runs Wrangler against the live database). The order is the order the
/// owner fixes things in: site, Worker, database, repository, sign-in.
pub fn dashboard_health_with(
    root: &Path,
    github_token: Option<String>,
    database: impl FnOnce(&Path) -> Check,
) -> Vec<Check> {
    let config = instance_config(root);
    vec![
        check_site(config_value(&config, "site", "url")),
        check_worker(root),
        database(root),
        check_repository(root),
        check_github("signin", github_token),
    ]
}

/// The database line: the recorded-version probe is a fixed SELECT against
/// the main database, so its answer proves the database is reachable and
/// readable without writing anything. No recorded version is still an
/// answer; a failed probe is the problem.
fn check_database(root: &Path) -> Check {
    match crate::upgrade_probe::read_recorded_version(root) {
        Ok(crate::upgrade_probe::RecordedVersion::Recorded(version)) => {
            Check::ok("database", format!("Answered; recorded version {version}."))
        }
        Ok(crate::upgrade_probe::RecordedVersion::NotRecorded) => {
            Check::ok("database", "Answered; no version recorded yet.")
        }
        Err(err) => Check::problem("database", err.english()),
    }
}

/// "Check everything" as the Dashboard runs it.
pub fn dashboard_health(root: &Path) -> Vec<Check> {
    let token = crate::github::read_stored_token(Some(root)).map(|stored| stored.token);
    dashboard_health_with(root, token, check_database)
}

/// "Check credentials", with both saved tokens handed in so a test can
/// stand in for the stores. The detail words ("missing", "rejected",
/// "unknown", a login, an expiry date) are the contract the window's
/// sentences are chosen by.
pub fn credential_health_with(
    github_token: Option<String>,
    cloudflare_token: Option<String>,
) -> Vec<Check> {
    let github = check_github("github", github_token);
    let cloudflare = match cloudflare_token.filter(|t| !t.trim().is_empty()) {
        None => Check::problem("cloudflare", "missing"),
        Some(token) => match crate::deploy::verify_token(&token) {
            Ok(Some(expires)) => Check::ok("cloudflare", expires),
            Ok(None) => Check::ok("cloudflare", ""),
            Err(crate::deploy::DeployError::Unauthorized)
            | Err(crate::deploy::DeployError::Forbidden) => {
                Check::problem("cloudflare", "rejected")
            }
            Err(_) => Check::unknown("cloudflare", "unknown"),
        },
    };
    vec![github, cloudflare]
}

/// "Check credentials" as the Dashboard runs it: the GitHub token from
/// the same store the GitHub tab reads, the Cloudflare token from the
/// sealed deploy settings.
pub fn credential_health(root: &Path) -> Vec<Check> {
    let github = crate::github::read_stored_token(Some(root)).map(|stored| stored.token);
    let cfg = crate::deploy::read_config(root);
    let cloudflare = crate::deploy::config_field(&cfg, "cloudflare_pages", "api_token");
    credential_health_with(github, cloudflare)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    /// A one-shot HTTP server answering every path the same way, so the
    /// site and Worker lines can be proved against a real socket.
    fn serve(body: &'static str, requests: usize) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for _ in 0..requests {
                let Ok((mut stream, _)) = listener.accept() else {
                    return;
                };
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                    .as_bytes(),
                );
            }
        });
        format!("http://127.0.0.1:{port}")
    }

    fn fixture(site_and_worker: &str) -> std::path::PathBuf {
        let dir = tempfile::tempdir().unwrap().keep();
        std::fs::create_dir_all(dir.join("public")).unwrap();
        std::fs::write(
            dir.join("public/osler.config.json"),
            format!(
                r#"{{"site":{{"url":"{site_and_worker}"}},"cloud":{{"apiUrl":"{site_and_worker}"}}}}"#
            ),
        )
        .unwrap();
        dir
    }

    #[test]
    fn everything_answers_and_the_order_is_the_fix_order() {
        // Site and Worker are the same local address here: the site line
        // reads the status, the Worker line reads the health body.
        let base = serve(r#"{"ok":true}"#, 2);
        let root = fixture(&base);
        let checks = dashboard_health_with(&root, None, |_| Check::ok("database", "Answered."));
        let ids: Vec<&str> = checks.iter().map(|c| c.id).collect();
        assert_eq!(ids, ["site", "worker", "database", "repository", "signin"]);
        assert_eq!(checks[0].state, CheckState::Ok, "{checks:?}");
        assert_eq!(checks[1].state, CheckState::Ok, "{checks:?}");
        // No git remote and no saved token are problems, said as such,
        // not silently skipped.
        assert_eq!(checks[3].state, CheckState::Problem, "{checks:?}");
        assert_eq!(checks[4].detail, "missing");
    }

    #[test]
    fn a_missing_config_is_a_problem_not_a_crash() {
        let dir = tempfile::tempdir().unwrap();
        let checks = dashboard_health_with(dir.path(), None, |_| {
            Check::problem("database", "No database declared.")
        });
        assert_eq!(checks[0].state, CheckState::Problem);
        assert!(checks[0].detail.contains("No site address"));
        assert_eq!(checks[1].state, CheckState::Problem);
        assert!(checks[1].detail.contains("No Worker address"));
    }

    #[test]
    fn missing_credentials_are_named_missing_not_rejected() {
        let checks = credential_health_with(None, Some("   ".to_string()));
        assert_eq!(checks.len(), 2);
        assert_eq!(checks[0].id, "github");
        assert_eq!(checks[0].detail, "missing");
        assert_eq!(checks[1].id, "cloudflare");
        assert_eq!(checks[1].detail, "missing");
    }
    #[test]
    fn the_credential_answers_are_read_strictly() {
        use serde_json::json;
        assert_eq!(
            crate::github::parse_current_user(&json!({"login": "eyad"})).unwrap(),
            "eyad"
        );
        assert!(crate::github::parse_current_user(&json!({})).is_err());
        assert_eq!(
            crate::deploy::parse_token_verify(
                &json!({"result": {"status": "active", "expires_on": "2027-01-02T00:00:00Z"}})
            )
            .unwrap(),
            Some("2027-01-02".to_string())
        );
        assert_eq!(
            crate::deploy::parse_token_verify(&json!({"result": {"status": "active"}})).unwrap(),
            None
        );
        // A token Cloudflare calls anything but active is refused, not
        // reported as working because the request itself succeeded.
        assert!(matches!(
            crate::deploy::parse_token_verify(&json!({"result": {"status": "disabled"}})),
            Err(crate::deploy::DeployError::Unauthorized)
        ));
        assert!(crate::deploy::parse_token_verify(&json!({})).is_err());
    }
}
