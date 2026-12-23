// github.rs — the GitHub calls the desktop apps make.
//
// Ported from the Tauri app's `github.rs`, which was removed in 0.6.0: the
// saved credential, the workflow dispatch that starts a deploy, migration or
// update run, the run status the command line reads, and the sentences a
// refused dispatch produces. This is the only copy.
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

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct StoredToken {
    pub token: String,
    #[serde(default)]
    pub login: String,
    #[serde(default)]
    pub name: String,
    #[serde(default, alias = "avatarUrl")]
    pub avatar_url: String,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default, alias = "savedAt")]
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

fn parse_stored_token(text: &str) -> Result<StoredToken, String> {
    let token: StoredToken = serde_json::from_str(text)
        .map_err(|_| "The saved GitHub credential is not a recognized document.".to_string())?;
    if token.token.trim().is_empty() {
        return Err("The saved GitHub credential has no token.".to_string());
    }
    Ok(token)
}

/// A project credential takes precedence. Read (and on Windows migrate) both
/// the Tauri JSON and its Credential Manager marker. A damaged or unavailable
/// project credential must never quietly switch accounts via the global file.
pub fn try_read_stored_token(project_root: Option<&Path>) -> Result<Option<StoredToken>, String> {
    if let Some(root) = project_root {
        if let Some(stored) = crate::secret_store::read_migrating(&project_token_path(root), parse_stored_token)? {
            return Ok(Some(stored));
        }
    }
    match global_token_path() {
        Some(path) => crate::secret_store::read_migrating(&path, parse_stored_token),
        None => Ok(None),
    }
}

pub fn read_stored_token(project_root: Option<&Path>) -> Option<StoredToken> {
    try_read_stored_token(project_root).ok().flatten()
}

/// The token the updater uses, or `None` when nobody signed in.
pub fn read_token_for_sync() -> Option<String> {
    read_stored_token(None).map(|stored| stored.token)
}

/// The token, or the sentence that says why there is none.
pub fn require_token(project_root: Option<&Path>) -> Result<String, String> {
    try_read_stored_token(project_root)?
        .map(|stored| stored.token)
        .ok_or_else(|| "Not signed in to GitHub. No saved GitHub token was found.".to_string())
}

/// `owner/repo` as the workflow payloads want it, refusing anything that is not
/// two plain segments.
/// The migration workflow the command line dispatches.
pub const MIGRATE_WORKFLOW_FILE: &str = "migrate.yml";

/// The sentence every GitHub transport failure turns into.
pub const NETWORK_ERROR: &str = "Could not reach GitHub. Check this computer's connection and try again.";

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

/// One repository, as the repository list needs it. The fields are the ones the
/// Tauri app already sends to its frontend, so both windows show the same thing.
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct Repo {
    /// GitHub's numeric id, kept as JSON so a missing id stays `null` rather
    /// than becoming 0 and colliding with a real one.
    pub id: Value,
    pub full_name: String,
    pub owner: String,
    pub description: String,
    pub private: bool,
    pub fork: bool,
    pub default_branch: String,
    pub html_url: String,
    pub clone_url: String,
    pub updated_at: String,
    /// GitHub's own permission flags for the signed-in account, passed through
    /// untouched: the Tauri frontend reads them to decide what it may offer.
    pub permissions: Value,
}

/// Where the API lives. `OSLER_GH_API_BASE` exists so a test or a local stub can
/// answer instead of github.com; the app itself never sets it.
pub fn api_base() -> String {
    std::env::var("OSLER_GH_API_BASE").unwrap_or_else(|_| GH_API_BASE.to_string())
}

/// Turn GitHub's repository array into the list the windows show. Kept separate
/// from the request so it can be tested against a fixture, which is the only way
/// to test it without a token and a network.
pub fn parse_repos(value: &Value) -> Result<Vec<Repo>, ReposError> {
    let arr = value.as_array().ok_or(ReposError::NotAList)?;
    let text = |r: &Value, key: &str| -> String {
        r.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string()
    };
    let flag = |r: &Value, key: &str| -> bool {
        r.get(key).and_then(|v| v.as_bool()).unwrap_or(false)
    };
    Ok(arr
        .iter()
        .map(|r| Repo {
            id: r.get("id").cloned().unwrap_or(Value::Null),
            full_name: text(r, "full_name"),
            owner: r
                .get("owner")
                .and_then(|o| o.get("login"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            description: text(r, "description"),
            private: flag(r, "private"),
            fork: flag(r, "fork"),
            default_branch: {
                let b = text(r, "default_branch");
                if b.is_empty() { "main".to_string() } else { b }
            },
            html_url: text(r, "html_url"),
            clone_url: text(r, "clone_url"),
            updated_at: text(r, "updated_at"),
            permissions: r.get("permissions").cloned().unwrap_or_else(|| json!({})),
        })
        .collect())
}

/// Why the repository list could not be read. The sentence around it is ours,
/// so each window writes it in its own language; the status is kept because it
/// belongs in the sentence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReposError {
    Unauthorized,
    Forbidden,
    NotFound,
    Status(u16),
    /// Nothing answered: no network, DNS, a proxy refusing.
    Unreachable,
    /// GitHub answered with something that is not JSON.
    NotJson,
    /// GitHub answered with JSON that is not a repository array.
    NotAList,
    /// GitHub answered with JSON that is not a pull-request array.
    NotAPullList,
    /// No title was given.
    MissingTitle,
    /// One end of the merge was not given.
    MissingBranches,
    /// GitHub's own refusal of the request it was sent, quoted as it came.
    Invalid(String),
}

impl ReposError {
    pub fn status(&self) -> Option<u16> {
        match self {
            ReposError::Unauthorized => Some(401),
            ReposError::Forbidden => Some(403),
            ReposError::NotFound => Some(404),
            ReposError::Status(code) => Some(*code),
            _ => None,
        }
    }

    /// The sentence the Tauri app shows. Each case says what to do next, because
    /// a bare status code is not something a person can act on.
    pub fn english(&self) -> String {
        match self {
            ReposError::Unauthorized => {
                "GitHub refused the saved token (401). Sign in again, then reload the list."
                    .to_string()
            }
            ReposError::Forbidden => {
                "GitHub accepted the token but refused the request (403). The token may be \
                 missing the scopes it needs, or the account is rate limited for now."
                    .to_string()
            }
            ReposError::NotFound => {
                "GitHub has no repositories at that address (404).".to_string()
            }
            ReposError::Status(code) => format!("GitHub refused the request ({code})."),
            ReposError::Unreachable => {
                "Could not reach GitHub. Check the connection, then reload the list.".to_string()
            }
            ReposError::NotJson => "GitHub answered with something that is not JSON.".to_string(),
            ReposError::NotAList => {
                "GitHub API did not return a repository array".to_string()
            }
            ReposError::NotAPullList => {
                "GitHub API did not return a pulls array".to_string()
            }
            ReposError::MissingTitle => "A pull request needs a title.".to_string(),
            ReposError::MissingBranches => {
                "Choose the branch to merge from and the branch to merge into.".to_string()
            }
            ReposError::Invalid(why) => why.clone(),
        }
    }
}

/// The sentence a refused request produces, from its status alone.
pub fn repos_failure_message(status: Option<u16>) -> String {
    match status {
        Some(401) => ReposError::Unauthorized.english(),
        Some(403) => ReposError::Forbidden.english(),
        Some(404) => ReposError::NotFound.english(),
        Some(code) => ReposError::Status(code).english(),
        None => ReposError::Unreachable.english(),
    }
}

/// One pull request, as the list needs it.
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct Pull {
    pub number: Value,
    pub title: String,
    pub state: String,
    pub draft: bool,
    pub html_url: String,
    pub user: String,
    pub head: String,
    pub head_repo: String,
    pub base: String,
    pub base_repo: String,
    pub mergeable: Value,
    pub body: String,
    pub updated_at: String,
}

/// Turn GitHub's pull array into the list both windows show. Separate from the
/// request so a fixture is enough to test it.
pub fn parse_pulls(value: &Value) -> Result<Vec<Pull>, ReposError> {
    let arr = value.as_array().ok_or(ReposError::NotAPullList)?;
    let text = |v: &Value, key: &str| -> String {
        v.get(key).and_then(|x| x.as_str()).unwrap_or("").to_string()
    };
    let nested = |v: &Value, outer: &str, inner: &str| -> String {
        v.get(outer)
            .and_then(|o| o.get(inner))
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string()
    };
    Ok(arr
        .iter()
        .map(|pr| Pull {
            number: pr.get("number").cloned().unwrap_or(Value::Null),
            title: text(pr, "title"),
            state: text(pr, "state"),
            draft: pr.get("draft").and_then(|d| d.as_bool()).unwrap_or(false),
            html_url: text(pr, "html_url"),
            user: nested(pr, "user", "login"),
            head: nested(pr, "head", "ref"),
            head_repo: pr
                .get("head")
                .and_then(|h| h.get("repo"))
                .and_then(|r| r.get("full_name"))
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string(),
            base: nested(pr, "base", "ref"),
            base_repo: pr
                .get("base")
                .and_then(|b| b.get("repo"))
                .and_then(|r| r.get("full_name"))
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string(),
            mergeable: pr.get("mergeable").cloned().unwrap_or(Value::Null),
            body: text(pr, "body"),
            updated_at: text(pr, "updated_at"),
        })
        .collect())
}

/// `owner/repo` from a git remote URL: SSH, HTTPS, or a bare `owner/repo`. The
/// native window has only the remote, so the parsing lives here rather than in
/// one app.
pub fn parse_owner_repo(remote_url: &str) -> Option<(String, String)> {
    let url = remote_url.trim();
    if url.is_empty() {
        return None;
    }
    let path = if let Some(rest) = url.strip_prefix("git@") {
        // git@github.com:owner/repo.git
        rest.split_once(':').map(|(_, p)| p.to_string())?
    } else if let Some(idx) = url.find("://") {
        // https://github.com/owner/repo.git — drop scheme and host.
        let after = &url[idx + 3..];
        after.split_once('/').map(|(_, p)| p.to_string())?
    } else {
        url.to_string()
    };
    let path = path.trim_end_matches('/').trim_end_matches(".git");
    let mut parts = path.split('/');
    let owner = parts.next()?.trim();
    let repo = parts.next()?.trim();
    if owner.is_empty() || repo.is_empty() || parts.next().is_some() {
        return None;
    }
    Some((owner.to_string(), repo.to_string()))
}

/// A pull request that was created.
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct CreatedPull {
    pub number: Value,
    pub html_url: String,
    pub state: String,
    pub title: String,
}

/// What a create sends, and the refusals that need no network.
///
/// A pull request with no title, or with one end missing, is not something
/// GitHub will accept, so it is refused here with a sentence that says which
/// field is empty rather than with GitHub's 422 afterwards.
pub fn create_pull_payload(
    title: &str,
    head: &str,
    base: &str,
    body: Option<&str>,
) -> Result<Value, ReposError> {
    let title = title.trim();
    let head = head.trim();
    let base = base.trim();
    if title.is_empty() {
        return Err(ReposError::MissingTitle);
    }
    if head.is_empty() || base.is_empty() {
        return Err(ReposError::MissingBranches);
    }
    let mut payload = json!({ "title": title, "head": head, "base": base });
    if let Some(body) = body.map(str::trim).filter(|b| !b.is_empty()) {
        payload["body"] = json!(body);
    }
    Ok(payload)
}

/// GitHub's answer to a create, shaped the way both windows show it.
pub fn parse_created_pull(value: &Value, fallback_title: &str) -> CreatedPull {
    CreatedPull {
        number: value.get("number").cloned().unwrap_or(Value::Null),
        html_url: value
            .get("html_url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        state: value
            .get("state")
            .and_then(|v| v.as_str())
            .unwrap_or("open")
            .to_string(),
        title: value
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or(fallback_title)
            .to_string(),
    }
}

/// Open a pull request.
pub fn create_pull(
    token: &str,
    owner: &str,
    repo: &str,
    title: &str,
    head: &str,
    base: &str,
    body: Option<&str>,
) -> Result<CreatedPull, ReposError> {
    let payload = create_pull_payload(title, head, base, body)?;
    let url = format!("{}/repos/{}/{}/pulls", api_base(), owner, repo);
    let resp = agent()
        .post(&url)
        .set("Authorization", &format!("token {}", token))
        .set("Accept", "application/vnd.github+json")
        .set("X-GitHub-Api-Version", "2022-11-28")
        .set("User-Agent", "osler-instance-manager")
        .set("Content-Type", "application/json")
        .send_string(&payload.to_string());
    let resp = match resp {
        Ok(r) => r,
        // 422 is GitHub saying which field it disliked; its own sentence is
        // more useful than ours, so it is passed through.
        Err(ureq::Error::Status(422, response)) => {
            let message = response
                .into_json::<Value>()
                .ok()
                .and_then(|v| {
                    v.get("message")
                        .and_then(|m| m.as_str())
                        .map(|m| m.to_string())
                })
                .unwrap_or_else(|| "GitHub refused the pull request (422).".to_string());
            return Err(ReposError::Invalid(message));
        }
        Err(ureq::Error::Status(401, _)) => return Err(ReposError::Unauthorized),
        Err(ureq::Error::Status(403, _)) => return Err(ReposError::Forbidden),
        Err(ureq::Error::Status(404, _)) => return Err(ReposError::NotFound),
        Err(ureq::Error::Status(code, _)) => return Err(ReposError::Status(code)),
        Err(_) => return Err(ReposError::Unreachable),
    };
    let value: Value = resp.into_json().map_err(|_| ReposError::NotJson)?;
    Ok(parse_created_pull(&value, title))
}

/// The address a pull list is read from.
pub fn pulls_url(owner: &str, repo: &str, state: &str) -> String {
    let state = match state {
        "closed" | "all" => state,
        _ => "open",
    };
    format!(
        "{}/repos/{}/{}/pulls?state={}&per_page=50",
        api_base(),
        owner,
        repo,
        state
    )
}

/// The pull requests on a repository in one state.
pub fn list_pulls(
    token: &str,
    owner: &str,
    repo: &str,
    state: &str,
) -> Result<Vec<Pull>, ReposError> {
    let url = pulls_url(owner, repo, state);
    let resp = agent()
        .get(&url)
        .set("Authorization", &format!("token {}", token))
        .set("Accept", "application/vnd.github+json")
        .set("X-GitHub-Api-Version", "2022-11-28")
        .set("User-Agent", "osler-instance-manager")
        .call()
        .map_err(|error| match error {
            ureq::Error::Status(401, _) => ReposError::Unauthorized,
            ureq::Error::Status(403, _) => ReposError::Forbidden,
            ureq::Error::Status(404, _) => ReposError::NotFound,
            ureq::Error::Status(code, _) => ReposError::Status(code),
            _ => ReposError::Unreachable,
        })?;
    let value: Value = resp.into_json().map_err(|_| ReposError::NotJson)?;
    parse_pulls(&value)
}

/// The address the list is read from. GitHub caps `per_page` at 100 and rejects
/// 0, so the number is clamped here rather than sent as asked.
pub fn repos_url(per_page: u64) -> String {
    let per_page = per_page.clamp(1, 100);
    format!(
        "{}/user/repos?sort=updated&per_page={}",
        api_base(),
        per_page
    )
}

/// The repositories the saved token can see, most recently updated first.
pub fn list_user_repos(token: &str, per_page: u64) -> Result<Vec<Repo>, ReposError> {
    let url = repos_url(per_page);
    let resp = agent()
        .get(&url)
        .set("Authorization", &format!("token {}", token))
        .set("Accept", "application/vnd.github+json")
        .set("X-GitHub-Api-Version", "2022-11-28")
        .set("User-Agent", "osler-instance-manager")
        .call()
        .map_err(|error| match error {
            ureq::Error::Status(401, _) => ReposError::Unauthorized,
            ureq::Error::Status(403, _) => ReposError::Forbidden,
            ureq::Error::Status(404, _) => ReposError::NotFound,
            ureq::Error::Status(code, _) => ReposError::Status(code),
            _ => ReposError::Unreachable,
        })?;
    let value: Value = resp.into_json().map_err(|_| ReposError::NotJson)?;
    parse_repos(&value)
}

/// Who a saved token belongs to, asked of GitHub itself. The credential
/// check's question: a token the store holds is not a token GitHub still
/// accepts, and only `GET /user` separates the two without reading
/// anything the account owns.
pub fn current_user(token: &str) -> Result<String, ReposError> {
    let url = format!("{}/user", api_base());
    let resp = agent()
        .get(&url)
        .set("Authorization", &format!("token {}", token.trim()))
        .set("Accept", "application/vnd.github+json")
        .set("X-GitHub-Api-Version", "2022-11-28")
        .set("User-Agent", "osler-instance-manager")
        .call()
        .map_err(|error| match error {
            ureq::Error::Status(401, _) => ReposError::Unauthorized,
            ureq::Error::Status(403, _) => ReposError::Forbidden,
            ureq::Error::Status(404, _) => ReposError::NotFound,
            ureq::Error::Status(code, _) => ReposError::Status(code),
            _ => ReposError::Unreachable,
        })?;
    let value: Value = resp.into_json().map_err(|_| ReposError::NotJson)?;
    parse_current_user(&value)
}

/// The login out of a `GET /user` answer. An answer without one is not a
/// sign-in this app can name, so it is refused rather than shown blank.
pub fn parse_current_user(value: &Value) -> Result<String, ReposError> {
    value
        .get("login")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|login| !login.is_empty())
        .map(str::to_string)
        .ok_or(ReposError::NotJson)
}

/// The deploy workflow both windows start.
pub const DEPLOY_WORKFLOW_FILE: &str = "deploy.yml";

/// The inputs a deploy dispatch sends. Kept apart from the request so the shape
/// is testable without GitHub.
pub fn deploy_dispatch_inputs(dry_run: bool) -> Value {
    json!({
        "target": "both",
        "dry_run": if dry_run { "true" } else { "false" },
        "note": "Started from the Osler admin app",
    })
}

/// Why a workflow dispatch failed. The sentence around it is ours, so each
/// window writes it in its own language; GitHub's status is kept because it
/// belongs in the sentence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchError {
    pub status: Option<u16>,
    pub repo: String,
    /// Set when the caller's own input was the problem rather than GitHub's.
    pub invalid: Option<String>,
}

impl DispatchError {
    pub fn english(&self) -> String {
        if let Some(why) = &self.invalid {
            return why.clone();
        }
        match self.status {
            Some(401) | Some(403) | Some(404) => format!(
                "GitHub refused the request for {}. The saved sign-in may have expired, or may \
                 not have permission to start workflows there. Sign in to GitHub again and retry.",
                self.repo
            ),
            Some(code) => format!("GitHub refused the request for {} ({code}).", self.repo),
            None => "Could not reach GitHub to start the workflow. Check the connection, then retry."
                .to_string(),
        }
    }
}

/// Start the deploy workflow on a branch.
///
/// The three refusals before the request are ours and name what is missing,
/// because a dispatch with an empty repository is a 404 that reads like a
/// broken token.
pub fn dispatch_deploy(
    token: &str,
    owner: &str,
    repo: &str,
    git_ref: &str,
    dry_run: bool,
) -> Result<Value, DispatchError> {
    let owner = owner.trim();
    let repo = repo.trim();
    let git_ref = git_ref.trim();
    let invalid = |why: &str| DispatchError {
        status: None,
        repo: format!("{owner}/{repo}"),
        invalid: Some(why.to_string()),
    };
    if owner.is_empty() || repo.is_empty() {
        return Err(invalid(
            "Choose the repository to deploy before starting a deploy.",
        ));
    }
    if git_ref.is_empty() {
        return Err(invalid(
            "Choose the branch to deploy before starting a deploy.",
        ));
    }
    dispatch_workflow(
        token,
        owner,
        repo,
        git_ref,
        DEPLOY_WORKFLOW_FILE,
        deploy_dispatch_inputs(dry_run),
    )
    .map_err(|message| DispatchError {
        status: http_status_from_message(&message),
        repo: format!("{owner}/{repo}"),
        invalid: None,
    })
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
        api_base(),
        owner,
        repo,
        workflow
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

// The command line dispatches the migration workflow and reads its run status;
// these came across with it from the Tauri app, which kept its own copy until
// that app was removed.


/// The inputs one migration run is dispatched with.
///
/// Built here rather than at the call site so the same checks run for every
/// caller: an unknown action, a database name that is not a plain name, or a
/// restore without a bookmark is refused before anything is sent to GitHub.
pub fn migration_inputs(action: &str, database: &str, bookmark: &str) -> Result<Value, String> {
    let action = action.trim();
    if !["plan", "apply", "bookmark", "restore"].contains(&action) {
        return Err(format!(
            "{} is not a migration action. Use plan, apply, bookmark or restore.",
            action
        ));
    }
    let database = database.trim();
    let named = !database.is_empty()
        && database.len() <= 63
        && database
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !named {
        return Err(format!(
            "{} is not a database name. Use the name as it appears in wrangler.toml.",
            database
        ));
    }
    let bookmark = bookmark.trim();
    if action == "restore" && !crate::d1_bookmarks::looks_like_bookmark(bookmark) {
        return Err(
            "A restore needs the Time Travel bookmark to restore to, so nothing was started."
                .to_string(),
        );
    }
    Ok(json!({
        "action": action,
        "database": database,
        "bookmark": bookmark,
    }))
}

/// The bookmark a migration run published on its commit, if it published one.
///
/// The workflow writes it as a commit status with a fixed context, because a
/// job log is a zip the app cannot read. The newest matching status wins, and
/// anything that is not shaped like a bookmark is ignored.
/// The sentence a guard published when it refused to run anything. The app
/// cannot read a job log, so this is the only way the reason reaches the window:
/// the same commit-status list that carries the D1 bookmark.
pub fn parse_run_reason(statuses: &Value) -> Option<String> {
    let list = statuses.as_array()?;
    // Newest first is the API's own order; the first one wins.
    for status in list {
        let context = status.get("context").and_then(|c| c.as_str()).unwrap_or("");
        if context != "osler/run-reason" {
            continue;
        }
        let description = status
            .get("description")
            .and_then(|d| d.as_str())
            .unwrap_or("")
            .trim();
        if !description.is_empty() {
            return Some(description.to_string());
        }
    }
    None
}

pub fn parse_bookmark_status(statuses: &Value) -> Option<String> {
    let list = statuses.as_array()?;
    for status in list {
        let context = status.get("context").and_then(|c| c.as_str()).unwrap_or("");
        if context != "osler/d1-bookmark" {
            continue;
        }
        let description = status
            .get("description")
            .and_then(|d| d.as_str())
            .unwrap_or("")
            .trim();
        if crate::d1_bookmarks::looks_like_bookmark(description) {
            return Some(description.to_string());
        }
    }
    None
}

/// The newest run of one workflow on a branch, its jobs, and the bookmark a
/// run published on its commit (if it published one).
pub fn workflow_run_status(
    token: &str,
    owner: &str,
    repo: &str,
    workflow: &str,
    git_ref: Option<&str>,
) -> Result<Value, String> {
    let mut url = format!(
        "{}/repos/{}/{}/actions/workflows/{}/runs?event=workflow_dispatch&per_page=20",
        api_base(), owner, repo, workflow
    );
    if let Some(reference) = git_ref.map(str::trim).filter(|r| !r.is_empty()) {
        url.push_str(&format!("&branch={}", reference));
    }
    let runs: Value = response_to_json(authed_get(&url, token)?)?;
    let run = match pick_latest_run(&runs, git_ref) {
        Some(run) => run,
        None => return Ok(json!({ "found": false })),
    };
    let run_id = run.get("id").and_then(|i| i.as_u64()).unwrap_or(0);
    let jobs_url = format!(
        "{}/repos/{}/{}/actions/runs/{}/jobs",
        api_base(), owner, repo, run_id
    );
    let jobs = match authed_get(&jobs_url, token) {
        Ok(resp) => response_to_json(resp).map(|j| compact_jobs(&j)).unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    // A run that GitHub refused before it started has a job with no steps at
    // all: the environment's branch policy rejects it before the runner is
    // assigned, so there is no log to read and nothing for the window to show.
    // Saying so is the difference between "failed, no idea why" and a sentence
    // a person can act on.
    let no_steps = jobs.is_empty()
        || jobs.iter().all(|job| {
            job.get("steps")
                .and_then(Value::as_array)
                .map(|steps| steps.is_empty())
                .unwrap_or(true)
        });
    let head_sha = run
        .get("head_sha")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    let mut bookmark = None;
    let mut reason = None;
    if !head_sha.is_empty() {
        let url = format!(
            "{}/repos/{}/{}/commits/{}/statuses?per_page=100",
            api_base(), owner, repo, head_sha
        );
        if let Some(statuses) = authed_get(&url, token)
            .ok()
            .and_then(|resp| response_to_json(resp).ok())
        {
            bookmark = parse_bookmark_status(&statuses);
            reason = parse_run_reason(&statuses);
        }
    }
    Ok(json!({
        "found": true,
        "run": compact_run(&run),
        "jobs": jobs,
        "noSteps": no_steps,
        "headSha": head_sha,
        "bookmark": bookmark,
        // Why the run refused to do anything, when the guard said so.
        "reason": reason,
    }))
}

/// A failed request is either "GitHub answered with a status", which callers
/// already turn into a plain sentence, or "GitHub was never reached".
fn request_failure(verb: &str, error: ureq::Error) -> String {
    match error {
        ureq::Error::Status(_, _) => format!("GitHub {} failed: {}", verb, error),
        ureq::Error::Transport(_) => NETWORK_ERROR.to_string(),
    }
}
fn authed_get(url: &str, token: &str) -> Result<ureq::Response, String> {
    agent()
        .get(url)
        .set("Authorization", &format!("token {}", token))
        .set("Accept", "application/vnd.github+json")
        .set("X-GitHub-Api-Version", "2022-11-28")
        .set("User-Agent", "osler-admin-tauri")
        .call()
        .map_err(|e| request_failure("GET", e))
}
fn response_to_json(resp: ureq::Response) -> Result<Value, String> {
    resp.into_json::<Value>().map_err(|e| format!("Failed to parse GitHub response: {}", e))
}
/// GitHub returns runs newest-first. When a branch is given, only that
/// branch's runs count, so a dispatch on `dev` never shows `main`'s run.
fn pick_latest_run(runs: &Value, git_ref: Option<&str>) -> Option<Value> {
    let arr = runs.get("workflow_runs")?.as_array()?;
    let wanted = git_ref.filter(|r| !r.is_empty());
    arr.iter()
        .find(|run| match wanted {
            None => true,
            Some(reference) => run.get("head_branch").and_then(|b| b.as_str()) == Some(reference),
        })
        .cloned()
}

/// Reduce the run's jobs to name, state and per-step state, which is what a
/// person needs to see where a deploy stopped without opening the web UI.
fn compact_jobs(jobs: &Value) -> Vec<Value> {
    let arr = match jobs.get("jobs").and_then(|j| j.as_array()) {
        Some(a) => a,
        None => return Vec::new(),
    };
    arr.iter()
        .map(|job| {
            let steps: Vec<Value> = job
                .get("steps")
                .and_then(|s| s.as_array())
                .map(|s| {
                    s.iter()
                        .map(|step| {
                            json!({
                                "name": step.get("name").cloned().unwrap_or(json!("")),
                                "status": step.get("status").cloned().unwrap_or(json!("")),
                                "conclusion": step.get("conclusion").cloned().unwrap_or(json!(null)),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            json!({
                "name": job.get("name").cloned().unwrap_or(json!("")),
                "status": job.get("status").cloned().unwrap_or(json!("")),
                "conclusion": job.get("conclusion").cloned().unwrap_or(json!(null)),
                "htmlUrl": job.get("html_url").cloned().unwrap_or(json!("")),
                "steps": steps,
            })
        })
        .collect()
}
/// Reduce one workflow run to the fields the Deploy view shows.
fn compact_run(run: &Value) -> Value {
    json!({
        "id": run.get("id").cloned().unwrap_or(json!(null)),
        "status": run.get("status").cloned().unwrap_or(json!("")),
        "conclusion": run.get("conclusion").cloned().unwrap_or(json!(null)),
        "htmlUrl": run.get("html_url").cloned().unwrap_or(json!("")),
        "branch": run.get("head_branch").cloned().unwrap_or(json!("")),
        "event": run.get("event").cloned().unwrap_or(json!("")),
        "createdAt": run.get("created_at").cloned().unwrap_or(json!("")),
        "updatedAt": run.get("updated_at").cloned().unwrap_or(json!("")),
        "title": run.get("display_title").cloned().unwrap_or(json!("")),
        "number": run.get("run_number").cloned().unwrap_or(json!(null)),
    })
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
    fn legacy_github_metadata_is_parsed_without_losing_the_account() {
        let parsed = parse_stored_token(r#"{"token":"fixture","login":"student","avatarUrl":"https://example.test/icon","savedAt":123}"#).unwrap();
        assert_eq!(parsed.login, "student");
        assert_eq!(parsed.saved_at, 123);
        assert_eq!(parsed.avatar_url, "https://example.test/icon");
        assert!(parse_stored_token(r#"{"token":"   "}"#).is_err());
    }

    #[test]
    fn a_missing_credential_is_a_sentence_not_a_panic() {
        let err = require_token(None).unwrap_err();
        assert!(err.contains("Not signed in to GitHub"));
    }
}

#[cfg(test)]
mod repo_tests {
    use super::*;

    fn sample() -> Value {
        json!([
            {
                "id": 42,
                "full_name": "eyad-elghareeb/osler",
                "owner": { "login": "eyad-elghareeb" },
                "description": "Admin suite",
                "private": true,
                "fork": false,
                "default_branch": "dev",
                "html_url": "https://github.com/eyad-elghareeb/osler",
                "clone_url": "https://github.com/eyad-elghareeb/osler.git",
                "updated_at": "2026-12-17T10:00:00Z",
                "permissions": { "admin": true, "push": true, "pull": true }
            },
            {
                "id": 7,
                "full_name": "someone/forked",
                "owner": { "login": "someone" },
                "description": null,
                "private": false,
                "fork": true,
                "updated_at": "2026-12-01T09:00:00Z"
            }
        ])
    }

    #[test]
    fn a_repository_array_becomes_the_list_both_windows_show() {
        let repos = parse_repos(&sample()).unwrap();
        assert_eq!(repos.len(), 2);
        assert_eq!(repos[0].full_name, "eyad-elghareeb/osler");
        assert_eq!(repos[0].owner, "eyad-elghareeb");
        assert!(repos[0].private);
        assert_eq!(repos[0].default_branch, "dev");
        assert_eq!(repos[0].id, json!(42));
        assert_eq!(
            repos[0].permissions,
            json!({ "admin": true, "push": true, "pull": true }),
            "GitHub's permission flags pass through untouched"
        );
        assert_eq!(
            repos[1].permissions,
            json!({}),
            "a repository with no permissions block still has an object"
        );
    }

    #[test]
    fn a_repository_that_omits_fields_still_produces_a_row() {
        // The second entry has no default_branch, no html_url, a null
        // description and no id: none of that may drop the row or panic.
        let repos = parse_repos(&sample()).unwrap();
        let fork = &repos[1];
        assert_eq!(fork.default_branch, "main", "a missing branch defaults to main");
        assert_eq!(fork.description, "");
        assert_eq!(fork.html_url, "");
        assert!(fork.fork);
        assert_eq!(fork.id, json!(7));
        let bare = parse_repos(&json!([{}])).unwrap();
        assert_eq!(bare[0].id, Value::Null, "a missing id stays null, never 0");
    }

    #[test]
    fn an_answer_that_is_not_a_list_is_refused_in_words() {
        let err = parse_repos(&json!({ "message": "Bad credentials" })).unwrap_err();
        assert_eq!(err, ReposError::NotAList);
        assert!(err.english().contains("did not return a repository array"));
    }

    #[test]
    fn each_refusal_says_what_to_do_next_and_keeps_its_status() {
        assert_eq!(ReposError::Unauthorized.status(), Some(401));
        assert!(repos_failure_message(Some(401)).contains("Sign in again"));
        assert!(repos_failure_message(Some(403)).contains("scopes"));
        assert!(repos_failure_message(Some(500)).contains("500"));
        assert!(repos_failure_message(None).contains("Could not reach GitHub"));
        assert_eq!(ReposError::Status(502).status(), Some(502));
        assert_eq!(ReposError::Unreachable.status(), None);
    }

    #[test]
    fn the_list_is_capped_at_what_github_allows() {
        // GitHub rejects per_page above 100 and below 1, so the address carries
        // the clamped number rather than the one asked for.
        assert!(repos_url(500).ends_with("per_page=100"), "{}", repos_url(500));
        assert!(repos_url(0).ends_with("per_page=1"), "{}", repos_url(0));
        assert!(repos_url(25).ends_with("per_page=25"), "{}", repos_url(25));
        assert!(repos_url(25).contains("/user/repos?sort=updated"));
    }
}

#[cfg(test)]
mod pull_tests {
    use super::*;

    #[test]
    fn a_pull_array_becomes_the_list_both_windows_show() {
        let value = json!([{
            "number": 12,
            "title": "Update from main",
            "state": "open",
            "draft": false,
            "html_url": "https://github.com/o/r/pull/12",
            "user": { "login": "eyad-elghareeb" },
            "head": { "ref": "update/main", "repo": { "full_name": "o/r" } },
            "base": { "ref": "main", "repo": { "full_name": "o/r" } },
            "mergeable": true,
            "body": "Merges upstream.",
            "updated_at": "2026-12-17T09:00:00Z"
        }]);
        let pulls = parse_pulls(&value).unwrap();
        assert_eq!(pulls.len(), 1);
        assert_eq!(pulls[0].number, json!(12));
        assert_eq!(pulls[0].head, "update/main");
        assert_eq!(pulls[0].base, "main");
        assert_eq!(pulls[0].user, "eyad-elghareeb");
        assert_eq!(pulls[0].mergeable, json!(true));
    }

    #[test]
    fn a_pull_that_omits_fields_still_produces_a_row() {
        let pulls = parse_pulls(&json!([{ "number": 3 }])).unwrap();
        assert_eq!(pulls[0].number, json!(3));
        assert_eq!(pulls[0].title, "");
        assert!(!pulls[0].draft);
        assert_eq!(pulls[0].mergeable, Value::Null);
        assert_eq!(pulls[0].head_repo, "");
    }

    #[test]
    fn an_answer_that_is_not_a_pull_list_is_refused_in_words() {
        let err = parse_pulls(&json!({ "message": "Not Found" })).unwrap_err();
        assert_eq!(err, ReposError::NotAPullList);
        assert!(err.english().contains("did not return a pulls array"));
    }

    #[test]
    fn the_pull_address_carries_the_state_and_falls_back_to_open() {
        assert!(pulls_url("o", "r", "closed").ends_with("pulls?state=closed&per_page=50"));
        assert!(pulls_url("o", "r", "all").contains("state=all"));
        assert!(pulls_url("o", "r", "nonsense").contains("state=open"));
    }

    #[test]
    fn an_owner_and_repository_come_out_of_every_remote_shape() {
        for url in [
            "git@github.com:eyad-elghareeb/osler.git",
            "https://github.com/eyad-elghareeb/osler.git",
            "https://github.com/eyad-elghareeb/osler",
            "eyad-elghareeb/osler",
        ] {
            assert_eq!(
                parse_owner_repo(url),
                Some(("eyad-elghareeb".to_string(), "osler".to_string())),
                "{url}"
            );
        }
    }

    #[test]
    fn a_remote_that_is_not_an_owner_and_a_repository_is_refused() {
        for url in ["", "   ", "https://github.com/onlyowner", "a/b/c"] {
            assert_eq!(parse_owner_repo(url), None, "{url}");
        }
    }
}

#[cfg(test)]
mod create_pull_tests {
    use super::*;

    #[test]
    fn the_payload_carries_the_three_refs_and_an_optional_body() {
        let p = create_pull_payload("Update from main", "update/main", "main", None).unwrap();
        assert_eq!(p, json!({ "title": "Update from main", "head": "update/main", "base": "main" }));

        let with_body =
            create_pull_payload("T", "h", "b", Some("  why it changed  ")).unwrap();
        assert_eq!(with_body["body"], json!("why it changed"));

        let blank_body = create_pull_payload("T", "h", "b", Some("   ")).unwrap();
        assert!(blank_body.get("body").is_none(), "a blank body is not sent");
    }

    #[test]
    fn an_empty_title_or_a_missing_branch_is_refused_before_the_request() {
        let err = create_pull_payload("  ", "h", "b", None).unwrap_err();
        assert_eq!(err, ReposError::MissingTitle);
        let err = create_pull_payload("T", "", "b", None).unwrap_err();
        assert!(err.english().contains("merge from"), "{}", err.english());
        let err = create_pull_payload("T", "h", "  ", None).unwrap_err();
        assert!(err.english().contains("merge into"), "{}", err.english());
    }

    #[test]
    fn a_created_pull_is_shaped_the_way_both_windows_show_it() {
        let created = parse_created_pull(
            &json!({
                "number": 21,
                "html_url": "https://github.com/o/r/pull/21",
                "state": "open",
                "title": "Update from main"
            }),
            "fallback",
        );
        assert_eq!(created.number, json!(21));
        assert_eq!(created.html_url, "https://github.com/o/r/pull/21");
        assert_eq!(created.title, "Update from main");
        // An answer with nothing in it still yields a usable row.
        let bare = parse_created_pull(&json!({}), "fallback");
        assert_eq!(bare.state, "open");
        assert_eq!(bare.title, "fallback");
        assert_eq!(bare.number, Value::Null);
    }
}

#[cfg(test)]
mod url_guard_tests {
    /// Every request must go through `api_base()`, so `OSLER_GH_API_BASE` is
    /// honoured. One call site once built its URL from the constant instead and
    /// silently talked to github.com, which no test could see because the
    /// constant was correct; this reads the source and refuses a second
    /// mention.
    #[test]
    fn no_request_builds_its_url_from_the_constant() {
        let source = include_str!("github.rs");
        // Only the code before the tests counts: the tests talk about the
        // constant on purpose.
        let code = match source.find("#[cfg(test)]") {
            Some(idx) => &source[..idx],
            None => source,
        };
        // `OSLER_GH_API_BASE` is the environment variable's name, not a use of
        // the constant, so those are discounted.
        let mentions = code.matches("GH_API_BASE").count()
            - code.matches("OSLER_GH_API_BASE").count();
        assert_eq!(
            mentions, 2,
            "GH_API_BASE should appear only in its own definition and in api_base(); \
             found {mentions} mentions"
        );
    }
}

#[cfg(test)]
mod dispatch_tests {
    use super::*;

    #[test]
    fn the_deploy_inputs_carry_the_target_and_the_dry_run_flag() {
        let real = deploy_dispatch_inputs(false);
        assert_eq!(real["target"], json!("both"));
        assert_eq!(real["dry_run"], json!("false"));
        let dry = deploy_dispatch_inputs(true);
        assert_eq!(dry["dry_run"], json!("true"));
        assert!(dry["note"].as_str().unwrap().contains("Osler"));
    }

    #[test]
    fn a_dispatch_with_nothing_to_deploy_is_refused_before_the_request() {
        let err = dispatch_deploy("t", "  ", "r", "main", true).unwrap_err();
        assert!(err.english().contains("repository to deploy"), "{}", err.english());
        assert_eq!(err.status, None, "a caller mistake carries no status");
        let err = dispatch_deploy("t", "o", "", "main", true).unwrap_err();
        assert!(err.english().contains("repository to deploy"));
        let err = dispatch_deploy("t", "o", "r", "   ", true).unwrap_err();
        assert!(err.english().contains("branch to deploy"));
    }

    #[test]
    fn a_refused_dispatch_keeps_the_status_and_names_the_repository() {
        for status in [401u16, 403, 404] {
            let err = DispatchError {
                status: Some(status),
                repo: "o/r".to_string(),
                invalid: None,
            };
            assert!(err.english().contains("o/r"), "{}", err.english());
            assert!(err.english().contains("Sign in to GitHub again"));
        }
        let err = DispatchError {
            status: Some(500),
            repo: "o/r".to_string(),
            invalid: None,
        };
        assert!(err.english().contains("500"), "{}", err.english());
        let err = DispatchError {
            status: None,
            repo: "o/r".to_string(),
            invalid: None,
        };
        assert!(err.english().contains("Could not reach GitHub"));
    }
}
