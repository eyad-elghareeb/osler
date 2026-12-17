// github.rs — the GitHub calls the desktop apps make.
//
// Ported from `tauri-admin/src/github.rs`, narrowed to what the instance list
// and the updater need: the saved credential, the workflow dispatch that starts
// an "update from main" run, and the sentences a refused dispatch produces. The
// Tauri app still holds the rest (OAuth, device flow, deploy, migration) and
// keeps working; this module is the part both apps must not drift on.
//
// The client is `ureq`, blocking, with a timeout. The crate is plain
// synchronous by design, so a full async runtime would be paid for by whichever
// app links it; the callers run these off their UI thread.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

pub const GH_API_BASE: &str = "https://api.github.com";
pub const UPDATE_WORKFLOW_FILE: &str = "update.yml";

const ADMIN_DIR: &str = ".osler-admin";
const GH_TOKEN_FILE: &str = "github.json";

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct StoredToken {
    pub token: String,
    #[serde(default)]
    pub login: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub avatar_url: String,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default)]
    pub saved_at: u64,
}

/// The agent every call goes through: a timeout on connect and on the whole
/// response, so a stalled request cannot hold a worker thread for ever.
pub fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(30))
        .user_agent("osler-instance-manager")
        .build()
}

/// The global config dir the Tauri app uses, so both apps read one credential.
pub fn global_config_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return Some(PathBuf::from(appdata).join("osler-admin"));
        }
        if let Ok(home) = std::env::var("USERPROFILE") {
            return Some(
                PathBuf::from(home)
                    .join("AppData")
                    .join("Roaming")
                    .join("osler-admin"),
            );
        }
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return Some(
                PathBuf::from(home)
                    .join("Library")
                    .join("Application Support")
                    .join("osler-admin"),
            );
        }
        return None;
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            if !xdg.is_empty() {
                return Some(PathBuf::from(xdg).join("osler-admin"));
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            return Some(PathBuf::from(home).join(".config").join("osler-admin"));
        }
        None
    }
}

fn global_token_path() -> Option<PathBuf> {
    global_config_dir().map(|dir| dir.join(GH_TOKEN_FILE))
}

fn project_token_path(root: &Path) -> PathBuf {
    root.join(ADMIN_DIR).join(GH_TOKEN_FILE)
}

/// The saved credential: the instance's own first, then the global one. `None`
/// means nobody has signed in, which the updater treats as "no token" rather
/// than as an error.
pub fn read_stored_token(project_root: Option<&Path>) -> Option<StoredToken> {
    if let Some(root) = project_root {
        if let Ok(text) = std::fs::read_to_string(project_token_path(root)) {
            if let Ok(token) = serde_json::from_str::<StoredToken>(&text) {
                return Some(token);
            }
        }
    }
    let path = global_token_path()?;
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<StoredToken>(&text).ok()
}

/// The token the updater uses, or `None` when nobody signed in.
pub fn read_token_for_sync() -> Option<String> {
    read_stored_token(None).map(|stored| stored.token)
}

/// The token, or the sentence that says why there is none.
pub fn require_token(project_root: Option<&Path>) -> Result<String, String> {
    read_stored_token(project_root)
        .map(|stored| stored.token)
        .ok_or_else(|| "Not signed in to GitHub. Open the GitHub view and click Sign in.".to_string())
}

/// `owner/repo` as the workflow payloads want it, refusing anything that is not
/// two plain segments.
pub fn update_inputs(upstream: &str, branch: &str) -> Result<Value, String> {
    let upstream = if upstream.trim().is_empty() {
        crate::core_sync::DEFAULT_REPO
    } else {
        upstream.trim()
    };
    if !crate::instances::valid_repo(upstream) {
        return Err(format!(
            "{} is not a repository in owner/name form, so nothing was started.",
            upstream
        ));
    }
    let branch = if branch.trim().is_empty() {
        crate::core_sync::DEFAULT_BRANCH
    } else {
        branch.trim()
    };
    let branch_ok = branch.len() <= 100
        && !branch.contains("..")
        && !branch.starts_with('/')
        && !branch.ends_with('/')
        && branch
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' || c == '/');
    if !branch_ok {
        return Err(format!(
            "{} is not a branch name, so nothing was started.",
            branch
        ));
    }
    Ok(json!({ "upstream": upstream, "branch": branch }))
}

/// ureq folds the HTTP status into its error text ("…: status code 404").
/// Pulling it back out lets the app say something a person can act on instead
/// of showing a bare number.
pub fn http_status_from_message(message: &str) -> Option<u16> {
    let marker = "status code ";
    let start = message.find(marker)? + marker.len();
    let digits: String = message[start..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse::<u16>().ok()
}

/// Plain-language reason a dispatch failed, keyed on the status GitHub sent.
pub fn dispatch_failure_message(status: Option<u16>, owner: &str, repo: &str) -> String {
    match status {
        Some(404) => format!(
            "GitHub has no update workflow on the default branch of {}/{}. The workflow has to reach the default branch before the app can start it. Publish that branch first, then update again.",
            owner, repo
        ),
        Some(401) | Some(403) => format!(
            "GitHub refused the request for {}/{}. The saved sign-in may have expired, or may not have permission to start workflows there. Sign in to GitHub again and retry.",
            owner, repo
        ),
        Some(429) => format!(
            "GitHub is rate limiting this computer right now, so the run for {}/{} was not started. Try again in a few minutes.",
            owner, repo
        ),
        _ => format!(
            "GitHub did not accept the update run for {}/{}. Check the sign-in and the workflow file, then retry.",
            owner, repo
        ),
    }
}

/// Start a workflow on a branch. Returns the run's identity, not its result:
/// the run happens on GitHub, and the view reports it.
pub fn dispatch_workflow(
    token: &str,
    owner: &str,
    repo: &str,
    git_ref: &str,
    workflow: &str,
    inputs: Value,
) -> Result<Value, String> {
    let url = format!(
        "{}/repos/{}/{}/actions/workflows/{}/dispatches",
        GH_API_BASE, owner, repo, workflow
    );
    let payload = json!({ "ref": git_ref, "inputs": inputs });
    match agent()
        .post(&url)
        .set("Authorization", &format!("token {}", token))
        .set("Accept", "application/vnd.github+json")
        .set("X-GitHub-Api-Version", "2022-11-28")
        .set("User-Agent", "osler-instance-manager")
        .set("Content-Type", "application/json")
        .send_string(&payload.to_string())
    {
        Ok(_) => Ok(json!({
            "dispatched": true,
            "workflow": workflow,
            "repo": format!("{}/{}", owner, repo),
            "ref": git_ref,
        })),
        Err(error) => {
            let text = match error {
                ureq::Error::Status(code, _) => format!("status code {}", code),
                other => other.to_string(),
            };
            Err(dispatch_failure_message(
                http_status_from_message(&text),
                owner,
                repo,
            ))
        }
    }
}

/// Start an "update from main" run on GitHub: it merges the upstream into a
/// pull request in the instance's repository and stops there.
pub fn gh_dispatch_update(
    project_root: Option<&Path>,
    owner: &str,
    repo: &str,
    git_ref: &str,
    upstream: Option<&str>,
    branch: Option<&str>,
) -> Result<Value, String> {
    let token = require_token(project_root)?;
    let (owner, repo) = (owner.trim(), repo.trim());
    if owner.is_empty() || repo.is_empty() {
        return Err(
            "Choose the repository that holds this instance before starting a run.".to_string(),
        );
    }
    let git_ref = if git_ref.trim().is_empty() {
        "main".to_string()
    } else {
        git_ref.trim().to_string()
    };
    let inputs = update_inputs(upstream.unwrap_or(""), branch.unwrap_or(""))?;
    dispatch_workflow(&token, owner, repo, &git_ref, UPDATE_WORKFLOW_FILE, inputs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_status_comes_back_out_of_a_ureq_message() {
        assert_eq!(
            http_status_from_message("https://api.github.com/x: status code 404"),
            Some(404)
        );
        assert_eq!(http_status_from_message("connection refused"), None);
    }

    #[test]
    fn a_refused_dispatch_says_something_a_person_can_act_on() {
        assert!(dispatch_failure_message(Some(404), "o", "r").contains("no update workflow"));
        assert!(dispatch_failure_message(Some(403), "o", "r").contains("Sign in to GitHub again"));
    }

    #[test]
    fn update_inputs_refuses_a_branch_that_is_not_one() {
        assert!(update_inputs("", "").is_ok());
        assert!(update_inputs("owner/name", "feature/x").is_ok());
        assert!(update_inputs("owner/name", "../etc").is_err());
        assert!(update_inputs("not a repo", "main").is_err());
    }

    #[test]
    fn a_missing_credential_is_a_sentence_not_a_panic() {
        let err = require_token(None).unwrap_err();
        assert!(err.contains("Not signed in to GitHub"));
    }
}
