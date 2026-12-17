// core_sync.rs — the policy half of the core updater.
//
// Ported from `tauri-admin/src/core_sync.rs`, which is the shipped
// implementation, with the network taken out: this module decides WHAT an
// update may touch and WHEN it counts as done, and the fetching lives beside it
// once the HTTP client is in this crate. Everything here is a pure function of
// its arguments, so the four rules the updater was audited against are tests in
// this file rather than claims in a comment.
//
// The rules, in the order they bite:
//
//   1. A plan whose only work is files the instance does not have yet is
//      "behind", not "current". Counting only modified files made an instance
//      that is missing files read as current, and the run skips anything that
//      is not behind, so the missing files never arrived.
//   2. The applied-commit marker is written only when every file in the plan
//      landed. A part-way failure leaves the marker where it was, so the next
//      plan diffs again and retries exactly what is still different.
//   3. A plan bigger than the free hourly budget, with no saved token, is
//      refused before it starts. Refusing up front is the honest answer; the
//      alternative is a half-updated instance that looks finished.
//   4. A 403 or 429 from the hourly limit stops the run and reports how many
//      files did not land.
//
// The preserve-list is the fourth thing an update must not get wrong, so the
// path predicates below are the shipped ones, character for character.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub const DEFAULT_REPO: &str = "eyad-elghareeb/osler";
pub const DEFAULT_BRANCH: &str = "main";

/// How many files one update may plan for when no GitHub token is saved.
///
/// Every changed file is its own contents request, and GitHub allows 60 of
/// those an hour without a token (5,000 with one). A plan bigger than this
/// cannot finish inside the hour, so it would stop part-way and leave the
/// instance half-updated. The commit and tree requests the plan itself made
/// come out of the same budget, which is why this is below 60.
pub const UNAUTHENTICATED_FILE_BUDGET: usize = 50;

/// The sentence a rate-limited run reports, with how much did not land.
pub const RATE_LIMIT_PREFIX: &str = "GitHub's hourly limit: ";

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CoreFileChange {
    pub path: String,
    /// "modified" or "added".
    pub status: String,
    pub local_sha: Option<String>,
    pub remote_sha: String,
    pub bytes: usize,
}

/// Local identity captured before resolving the branch or reading file hashes.
/// The digest is never sent to the updater endpoint or serialized in a plan.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReviewTarget {
    path: PathBuf,
    config_digest: [u8; 32],
}

impl ReviewTarget {
    pub fn read(path: &Path) -> Result<Self, String> {
        use sha2::{Digest, Sha256};
        if path.as_os_str().is_empty() { return Err("Choose an Osler instance folder first.".into()); }
        let path = path.canonicalize().map_err(|_| "That instance folder no longer exists.")?;
        if guarded_path(&path, "package.json", false)?.is_none()
            || guarded_path(&path, "public/osler.config.json", false)?.is_none()
        {
            return Err("This folder is not an Osler instance.".into());
        }
        let bytes = std::fs::read(path.join("public/osler.config.json"))
            .map_err(|_| "Could not read the instance settings.")?;
        Ok(Self { path, config_digest: Sha256::digest(bytes).into() })
    }

    pub fn path(&self) -> &Path { &self.path }

    pub(crate) fn config_digest(&self) -> [u8; 32] { self.config_digest }
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CoreUpdatePlan {
    #[serde(skip)]
    target: Option<ReviewTarget>,
    pub repo: String,
    pub branch: String,
    /// Latest commit on the branch.
    pub latest_commit: String,
    pub latest_date: String,
    pub latest_message: String,
    /// Commit this instance last received, if it was ever synced by this app.
    pub instance_commit: Option<String>,
    pub up_to_date: bool,
    pub can_update: bool,
    /// Why an update is impossible (no credential, network, ...).
    pub blocker: Option<String>,
    pub changed: Vec<CoreFileChange>,
    pub changed_count: usize,
    pub added_count: usize,
    pub protected_paths: Vec<String>,
}

impl CoreUpdatePlan {
    pub fn is_bound_to(&self, target: &ReviewTarget) -> bool {
        self.target.as_ref() == Some(target)
    }
}

/// The refusal a plan bigger than the free budget gets, or `None` when the plan
/// fits or a token is saved.
pub fn unauthenticated_budget_blocker(files: usize, has_token: bool) -> Option<String> {
    if has_token || files <= UNAUTHENTICATED_FILE_BUDGET {
        return None;
    }
    Some(format!(
        "This update needs {} files and GitHub allows 60 file downloads an hour without a token, so it would stop part-way. Sign in to GitHub (Run & Publish, then GitHub) and run the update again.",
        files
    ))
}

pub(crate) const CORE_DIRS: &[&str] = &[
    "src", "scripts", "functions", "cloudflare/worker/src",
    "cloudflare/worker/migrations", "cloudflare/worker/migrations-exams",
    "cloudflare/email-worker/src",
];

pub(crate) const CORE_FILES: &[&str] = &[
    "next.config.ts", "next.config.mjs", "tailwind.config.ts", "postcss.config.mjs",
    "tsconfig.json", "components.json", "eslint.config.mjs", "cloudflare/worker/package.json",
    "cloudflare/worker/tsconfig.json", "cloudflare/email-worker/package.json",
    "cloudflare/email-worker/tsconfig.json",
];

/// Core framework files an update may touch. Everything else in the instance
/// (content, config, secrets, the instance's own history) is off limits.
pub fn is_core_path(rel: &str) -> bool {
    let r = rel.replace('\\', "/");
    let r = r.trim_start_matches('/');
    !is_protected_path(r) && (CORE_FILES.contains(&r) || CORE_DIRS.iter().any(|dir| {
        r.strip_prefix(dir).is_some_and(|rest| rest.starts_with('/'))
    }))
}

/// Paths an update must NEVER write: the owner's identity, their content, their
/// secrets, their database ids, and the instance's git history.
pub fn is_protected_path(rel: &str) -> bool {
    let r = rel.replace('\\', "/");
    let r = r.trim_start_matches('/');
    r.starts_with("public/osler-content")
        || r.starts_with(".git")
        || r.starts_with(".osler-backup")
        || r.starts_with(".osler-admin")
        || r.starts_with("tauri-admin")
        || r.starts_with("node_modules")
        || r.starts_with(".next")
        || r.starts_with("out")
        || r.starts_with("target")
        || r.starts_with("dist")
        || r == ".osler-core.json"
        || r == "public/osler.config.json"
        || r == "cloudflare/worker/wrangler.toml"
        || r == "cloudflare/email-worker/wrangler.toml"
        || r == ".env"
        || r == ".env.local"
        || r.starts_with(".env.")
        || r == "cloudflare/worker/.dev.vars"
}

/// Compare the remote tree against the instance and decide what must change.
/// Returns the changes, how many are modified and how many are new.
pub fn plan_update(
    remote: &BTreeMap<String, String>,
    local: &BTreeMap<String, String>,
) -> (Vec<CoreFileChange>, usize, usize) {
    let mut changed = Vec::new();
    let (mut modified, mut added) = (0, 0);
    for (path, remote_sha) in remote {
        if is_protected_path(path) {
            continue;
        }
        match local.get(path) {
            Some(local_sha) if local_sha == remote_sha => {}
            Some(local_sha) => {
                modified += 1;
                changed.push(CoreFileChange {
                    path: path.clone(),
                    status: "modified".into(),
                    local_sha: Some(local_sha.clone()),
                    remote_sha: remote_sha.clone(),
                    bytes: 0,
                });
            }
            None => {
                added += 1;
                changed.push(CoreFileChange {
                    path: path.clone(),
                    status: "added".into(),
                    local_sha: None,
                    remote_sha: remote_sha.clone(),
                    bytes: 0,
                });
            }
        }
    }
    (changed, modified, added)
}

/// What an update run would do to one instance, in one word. A blocked instance
/// is never written to, and that check comes first so a missing credential
/// cannot look like "nothing to do".
///
/// A file the instance does not have yet counts as work exactly like a changed
/// one. Rule 1 lives here.
pub fn plan_state(plan: &CoreUpdatePlan) -> &'static str {
    if plan.blocker.is_some() {
        "blocked"
    } else if plan.up_to_date || (plan.changed_count == 0 && plan.added_count == 0) {
        "current"
    } else {
        "behind"
    }
}

/// Whether the applied-commit marker may be written after a run. Rule 2: only
/// when something landed AND every file in the plan landed.
pub fn should_record_marker(written: usize, complete: bool) -> bool {
    written > 0 && complete
}

/// Whether a run error is GitHub refusing for rate, rather than anything the
/// instance did. Rule 4 hangs off this.
pub fn is_rate_limited(error: &str) -> bool {
    error.contains("403") || error.contains("429") || error.contains(RATE_LIMIT_PREFIX)
}

/// The sentence a run reports when the hourly limit stopped it part-way. It
/// names how many files did not land, because that is what the person needs to
/// know before running it again.
pub fn rate_limit_report(not_landed: usize, total: usize) -> String {
    format!(
        "{}stopped after {} of {} files. Nothing else was written; run the update again in an hour, or sign in to GitHub to lift the limit.",
        RATE_LIMIT_PREFIX, total.saturating_sub(not_landed), total
    )
}

// ── the network half ────────────────────────────────────────────────────────
//
// One blocking client with a timeout, through `github::agent`. Every call here
// is a plain function of its arguments; the app runs them off its UI thread.

/// Parse `owner/repo` (or a full github URL) into `owner/repo`.
pub fn parse_repo(input: &str) -> Result<String, String> {
    let raw = input.trim().trim_end_matches('/');
    if raw.is_empty() {
        return Err("No repository was configured for updates.".into());
    }
    let cleaned = raw
        .strip_prefix("https://github.com/")
        .or_else(|| raw.strip_prefix("http://github.com/"))
        .or_else(|| raw.strip_prefix("git@github.com:"))
        .unwrap_or(raw);
    let cleaned = cleaned.strip_suffix(".git").unwrap_or(cleaned);
    let parts: Vec<&str> = cleaned.split('/').collect();
    let name = |part: &str| !part.is_empty() && part.len() <= 100 && part != "." && part != ".."
        && part.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'));
    match parts.as_slice() {
        [owner, repo] if name(owner) && name(repo) => Ok(format!("{}/{}", owner, repo)),
        _ => Err(format!(
            "\"{}\" is not a repository like owner/name.",
            input.trim()
        )),
    }
}

fn url_segment(value: &str) -> String {
    value.bytes().map(|ch| {
        if ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_' | b'.' | b'~') {
            (ch as char).to_string()
        } else {
            format!("%{ch:02X}")
        }
    }).collect()
}

/// GET a GitHub API path with an optional bearer token.
pub fn gh_get(url: &str, token: Option<&str>) -> Result<(u16, String), String> {
    let mut request = crate::github::agent().get(url);
    request = request.set("Accept", "application/vnd.github+json");
    request = request.set("X-GitHub-Api-Version", "2022-11-28");
    if let Some(token) = token.filter(|t| !t.is_empty()) {
        request = request.set("Authorization", &format!("Bearer {}", token));
    }
    match request.call() {
        Ok(response) => Ok((response.status(), response.into_string().unwrap_or_default())),
        Err(ureq::Error::Status(code, response)) => {
            Ok((code, response.into_string().unwrap_or_default()))
        }
        Err(error) => Err(format!("Could not reach GitHub: {}", error)),
    }
}

/// Latest commit on `branch` for `repo`: (sha, iso date, subject).
pub fn fetch_latest_commit(
    repo: &str,
    branch: &str,
    token: Option<&str>,
) -> Result<(String, String, String), String> {
    let repo = parse_repo(repo)?;
    if branch.is_empty() || branch == "." || branch == ".." || branch.chars().any(char::is_control) {
        return Err("Choose a GitHub branch or commit before checking.".into());
    }
    let url = format!("https://api.github.com/repos/{repo}/commits/{}", url_segment(branch));
    let (status, body) = gh_get(&url, token)?;
    if status == 404 {
        return Err(
            "That repository or branch was not found. Check the name, or save a GitHub token if the repository is private."
                .into(),
        );
    }
    if status == 401 || status == 403 {
        return Err(
            "GitHub refused the request. For a private repository, save a token with read access to it."
                .into(),
        );
    }
    if !(200..300).contains(&status) {
        return Err(format!("GitHub returned an unexpected status ({}).", status));
    }
    let value: serde_json::Value =
        serde_json::from_str(&body).map_err(|_| "GitHub sent an unreadable reply.".to_string())?;
    let sha = value
        .get("sha")
        .and_then(|s| s.as_str())
        .ok_or("GitHub did not include a commit id.")?
        .to_string();
    let date = value
        .pointer("/commit/committer/date")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    let message = value
        .pointer("/commit/message")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .lines()
        .next()
        .unwrap_or("")
        .to_string();
    Ok((sha, date, message))
}

/// Remote tree at `ref` as path -> git blob sha. One request.
pub fn fetch_remote_tree(
    repo: &str,
    git_ref: &str,
    token: Option<&str>,
) -> Result<BTreeMap<String, String>, String> {
    let repo = parse_repo(repo)?;
    if !is_pinned_commit(git_ref) { return Err("GitHub did not give a verified commit to read.".into()); }
    let url = format!("https://api.github.com/repos/{repo}/git/trees/{git_ref}?recursive=1");
    let (status, body) = gh_get(&url, token)?;
    if !(200..300).contains(&status) {
        return Err(format!(
            "Could not read the repository file list ({}).",
            status
        ));
    }
    parse_tree(&body)
}

/// Pure parser for a git tree payload: the core paths and their shas.
pub fn parse_tree(body: &str) -> Result<BTreeMap<String, String>, String> {
    let value: serde_json::Value = serde_json::from_str(body)
        .map_err(|_| "GitHub sent an unreadable file list.".to_string())?;
    if value.get("truncated").and_then(|t| t.as_bool()) == Some(true) {
        return Err(
            "This repository is too large for GitHub's file list, so a precise update cannot be planned."
                .into(),
        );
    }
    let mut map = BTreeMap::new();
    for entry in value
        .get("tree")
        .and_then(|t| t.as_array())
        .ok_or("no file list")?
    {
        if entry.get("type").and_then(|k| k.as_str()) != Some("blob")
            || !matches!(entry.get("mode").and_then(|m| m.as_str()), Some("100644" | "100755")) {
            continue;
        }
        let (Some(path), Some(sha)) = (
            entry.get("path").and_then(|p| p.as_str()),
            entry.get("sha").and_then(|s| s.as_str()),
        ) else {
            continue;
        };
        if is_core_path(path) {
            map.insert(path.to_string(), sha.to_string());
        }
    }
    Ok(map)
}

/// Check each path component without following links or Windows reparse points.
pub(crate) fn linked(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() { return true; }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        return meta.file_attributes() & 0x400 != 0;
    }
    #[cfg(not(windows))]
    false
}

pub(crate) fn guarded_path(root: &Path, relative: &str, leaf_directory: bool) -> Result<Option<std::fs::Metadata>, String> {
    let unsafe_path = || format!("{relative}: not a regular path inside the selected instance.");
    let parts: Vec<_> = relative.split('/').collect();
    if parts.iter().any(|part| part.is_empty() || *part == "." || *part == ".." || part.ends_with(['.', ' '])
        || part.chars().any(|c| c.is_control() || matches!(c, '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))) {
        return Err(unsafe_path());
    }
    let mut path = root.to_path_buf();
    for (index, part) in parts.iter().enumerate() {
        path.push(part);
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(unsafe_path()),
        };
        let is_leaf = index + 1 == parts.len();
        let designated_type = if !is_leaf || leaf_directory { meta.is_dir() } else { meta.is_file() };
        if linked(&meta) || !designated_type { return Err(unsafe_path()); }
        if is_leaf { return Ok(Some(meta)); }
    }
    Err(unsafe_path())
}

/// Async stdin writes let Git emit hashes even if either pipe fills.
fn git_hash(root: &Path, args: &[&str], bytes: Vec<u8>) -> Result<Vec<String>, String> {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let mut command = Command::new("git");
    command.args(args).current_dir(root).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    crate::prereq::apply_fresh_path(&mut command);
    let mut child = command.spawn().map_err(|e| format!("Could not run git to compare files: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("Could not talk to git.")?;
    let writer = std::thread::spawn(move || stdin.write_all(&bytes));
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    writer.join().map_err(|_| "Could not feed files to git.")?.map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!("Could not compare files: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    let output = String::from_utf8(out.stdout).map_err(|_| "Unreadable hashes from git.")?;
    Ok(output.lines().map(|line| line.trim().to_owned()).collect())
}

/// Local raw Git blob IDs for the given core paths, computed by one Git call.
pub fn local_blob_shas(root: &Path, paths: &[String]) -> Result<BTreeMap<String, String>, String> {
    let mut existing = Vec::new();
    for path in paths {
        if guarded_path(root, path, false)?.is_some() { existing.push(path.clone()); }
    }
    if existing.is_empty() { return Ok(BTreeMap::new()); }
    let mut input = existing.join("\n");
    input.push('\n');
    let hashes = git_hash(root, &["hash-object", "--no-filters", "--stdin-paths"], input.into_bytes())?;
    if hashes.len() != existing.len() || hashes.iter().any(|id| !is_pinned_commit(id)) {
        return Err("Git did not return one complete hash for each local file.".into());
    }
    Ok(existing.into_iter().zip(hashes).collect())
}

fn raw_blob_sha(root: &Path, bytes: &[u8]) -> Result<String, String> {
    let mut sha = git_hash(root, &["hash-object", "--stdin"], bytes.to_vec())?;
    if sha.len() != 1 || !is_pinned_commit(&sha[0]) { return Err("Could not verify the file's Git hash.".into()); }
    Ok(sha.remove(0))
}

/// Build the full update plan for an instance. Never throws for the ordinary
/// "no credential" or "network down" cases: those come back as a plan with a
/// blocker, so the screen can explain itself instead of showing a raw error.
pub fn build_plan(root: &Path, repo: &str, branch: &str) -> CoreUpdatePlan {
    let preserved = vec![
        "Your content (question packs, flashcards, articles, images)".into(),
        "Your site settings and branding".into(),
        "Your database and storage names, and their credentials".into(),
        "Your secret keys (sign-in, Google, email, bot protection)".into(),
        "Your git history".into(),
    ];
    let mut plan = CoreUpdatePlan {
        target: None,
        repo: repo.to_string(),
        branch: branch.to_string(),
        latest_commit: String::new(),
        latest_date: String::new(),
        latest_message: String::new(),
        instance_commit: None,
        up_to_date: false,
        can_update: false,
        blocker: None,
        changed: Vec::new(),
        changed_count: 0,
        added_count: 0,
        protected_paths: preserved,
    };

    let target = match ReviewTarget::read(root) {
        Ok(target) => target,
        Err(error) => { plan.blocker = Some(error); return plan; }
    };
    let root = target.path();
    let instance_commit = read_core_marker(root);
    plan.instance_commit = instance_commit.clone();
    plan.target = Some(target.clone());
    let token = crate::github::read_token_for_sync();

    let (sha, date, message) = match fetch_latest_commit(repo, branch, token.as_deref()) {
        Ok(value) => value,
        Err(error) => {
            plan.blocker = Some(error);
            return plan;
        }
    };
    if !is_pinned_commit(&sha) {
        plan.blocker = Some("GitHub did not return a full commit ID. Nothing can be applied from this plan.".into());
        return plan;
    }
    plan.latest_commit = sha.clone();
    plan.latest_date = date;
    plan.latest_message = message;

    // A recorded commit matching the branch tip means nothing to do, and costs
    // no file listing at all.
    if instance_commit.as_deref() == Some(sha.as_str()) {
        plan.up_to_date = true;
        plan.can_update = false;
        return plan;
    }

    let remote = match fetch_remote_tree(repo, &sha, token.as_deref()) {
        Ok(tree) => tree,
        Err(error) => {
            plan.blocker = Some(error);
            return plan;
        }
    };
    let paths: Vec<String> = remote.keys().cloned().collect();
    let local = match local_blob_shas(root, &paths) {
        Ok(map) => map,
        Err(error) => {
            plan.blocker = Some(error);
            return plan;
        }
    };
    let (changed, modified, added) = plan_update(&remote, &local);
    plan.changed = changed;
    plan.changed_count = modified;
    plan.added_count = added;
    plan.can_update = modified + added > 0;
    if let Some(why) = unauthenticated_budget_blocker(plan.changed.len(), token.is_some()) {
        plan.blocker = Some(why);
        plan.can_update = false;
    }
    plan
}

fn is_pinned_commit(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|c| c.is_ascii_hexdigit())
}

/// What a finished run reports back to the screen.
#[derive(serde::Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ApplyReport {
    pub success: bool,
    /// Modified files that landed.
    pub updated: usize,
    /// Files the instance did not have, which landed.
    pub added: usize,
    pub failed: usize,
    pub failures: Vec<String>,
    pub backup_dir: String,
    pub commit: String,
    /// Whether the applied-commit marker was written. Rule 2 decides it.
    pub marker_written: bool,
}

/// Download only the files pinned by a reviewed plan from its exact commit.
pub fn apply_plan(
    root: &Path,
    plan: &CoreUpdatePlan,
    on_progress: &mut dyn FnMut(usize, usize, &str),
) -> Result<ApplyReport, String> {
    let token = crate::github::read_token_for_sync();
    apply_with(root, plan, on_progress, |path, commit| fetch_file(&plan.repo, path, commit, token.as_deref()))
}

fn verify_review_target(root: &Path, plan: &CoreUpdatePlan) -> Result<ReviewTarget, String> {
    let current = ReviewTarget::read(root)?;
    if !plan.is_bound_to(&current) {
        return Err("The instance folder or its settings changed since review. Check for updates again.".into());
    }
    Ok(current)
}

fn recheck_local(root: &Path, change: &CoreFileChange) -> Result<Option<Vec<u8>>, String> {
    let path = root.join(&change.path);
    let old = if guarded_path(root, &change.path, false)?.is_some() {
        Some(std::fs::read(path).map_err(|e| format!("Could not read {} again: {e}", change.path))?)
    } else {
        None
    };
    let actual = old.as_ref().map(|bytes| raw_blob_sha(root, bytes)).transpose()?;
    if actual != change.local_sha {
        return Err(format!("{} changed since review. Check for updates again.", change.path));
    }
    Ok(old)
}

pub(crate) static INSTANCE_UPDATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn apply_with(
    root: &Path,
    plan: &CoreUpdatePlan,
    on_progress: &mut dyn FnMut(usize, usize, &str),
    mut fetch: impl FnMut(&str, &str) -> Result<Vec<u8>, String>,
) -> Result<ApplyReport, String> {
    let _operation = INSTANCE_UPDATE_LOCK.lock().map_err(|_| "Another instance update did not finish normally.")?;
    let target = verify_review_target(root, plan)?;
    let root = target.path().to_path_buf();
    let mut report = ApplyReport { success: true, commit: plan.latest_commit.clone(), ..Default::default() };
    if plan.changed.is_empty() { return Ok(report); }
    if !is_pinned_commit(&plan.latest_commit) || !plan.can_update || plan.blocker.is_some() {
        return Err("This plan is not ready to apply. Check for updates again.".into());
    }
    let mut seen = std::collections::HashSet::new();
    let paths = plan.changed.iter().map(|change| {
        let path = &change.path;
        if !is_core_path(path) || is_protected_path(path) || !seen.insert(path.to_ascii_lowercase())
            || !is_pinned_commit(&change.remote_sha) {
            return Err(format!("{path}: this plan does not name a unique, verified framework file."));
        }
        Ok(path.clone())
    }).collect::<Result<Vec<_>, String>>()?;
    // Refuse a stale plan before fetching or writing even a backup.
    let local = local_blob_shas(&root, &paths)?;
    for change in &plan.changed {
        if local.get(&change.path) != change.local_sha.as_ref() {
            return Err(format!("{} changed since review. Check for updates again.", change.path));
        }
    }
    verify_review_target(&root, plan)?;
    guarded_path(&root, ".osler-backup", true)?;
    guarded_path(&root, ".osler-core.json", false)?;
    let backup_base = root.join(".osler-backup");
    std::fs::create_dir_all(&backup_base).map_err(|e| format!("Could not create the safety copy: {e}"))?;
    guarded_path(&root, ".osler-backup", true)?;
    let backup_id = format!("core-{}", now_secs());
    let backup_dir = backup_base.join(&backup_id);
    // Never reuse a previous backup folder, even if an update starts in the same second.
    std::fs::create_dir(&backup_dir).map_err(|e| format!("Could not start a new safety copy: {e}"))?;
    report.backup_dir = backup_dir.to_string_lossy().into_owned();

    let total = plan.changed.len();
    for (index, change) in plan.changed.iter().enumerate() {
        on_progress(index, total, &change.path);
        let result = (|| -> Result<bool, String> {
            let bytes = fetch(&change.path, &plan.latest_commit)?;
            if raw_blob_sha(&root, &bytes)? != change.remote_sha {
                return Err(format!("{} was not the reviewed file returned by GitHub.", change.path));
            }
            verify_review_target(&root, plan)?;
            let old = recheck_local(&root, change)?;
            if let Some(original) = old.as_ref() {
                let backup_path = format!(".osler-backup/{backup_id}/{}", change.path);
                guarded_path(&root, &backup_path, false)?;
                let destination = backup_dir.join(&change.path);
                if let Some(parent) = destination.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| format!("Could not prepare the safety copy: {e}"))?;
                }
                guarded_path(&root, &backup_path, false)?;
                write_new(&destination, original).map_err(|e| format!("{} could not be backed up: {e}", change.path))?;
            }
            let target = root.join(&change.path);
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            // Reject paths redirected while downloads were in progress. Replace
            // the file, rather than writing into an existing linked inode.
            if recheck_local(&root, change)? != old {
                return Err(format!("{} changed before it could be replaced.", change.path));
            }
            replace_regular(&root, &change.path, &bytes)?;
            Ok(old.is_none())
        })();
        match result {
            Ok(true) => report.added += 1,
            Ok(false) => report.updated += 1,
            Err(error) => {
                report.failures.push(error);
                for rest in &plan.changed[index + 1..] {
                    report.failures.push(format!("{} (not attempted after the update stopped)", rest.path));
                }
                break;
            }
        }
    }
    report.failed = report.failures.len();
    report.success = report.failures.is_empty();
    let written = report.updated + report.added;
    if should_record_marker(written, report.success) {
        match verify_review_target(&root, plan).and_then(|_| write_core_marker(&root, &plan.latest_commit, &plan.latest_date, written)) {
            Ok(()) => report.marker_written = true,
            Err(error) => {
                report.success = false;
                report.failures.push(error);
                report.failed = report.failures.len();
            }
        }
    }
    Ok(report)
}

fn write_new(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut out = std::fs::OpenOptions::new().write(true).create_new(true).open(path)?;
    out.write_all(bytes)?;
    out.sync_all()
}

fn replace_regular(root: &Path, relative: &str, bytes: &[u8]) -> Result<(), String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let previous = guarded_path(root, relative, false)?;
    let path = root.join(relative);
    let parent = path.parent().ok_or("Could not find the target's directory.")?;
    let temp = parent.join(format!(".osler-update-{}-{}.tmp", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    write_new(&temp, bytes).map_err(|e| format!("Could not stage {relative}: {e}"))?;
    let result = (|| -> Result<(), String> {
        if let Some(meta) = previous {
            std::fs::set_permissions(&temp, meta.permissions()).map_err(|e| e.to_string())?;
        }
        guarded_path(root, relative, false)?;
        std::fs::rename(&temp, path).map_err(|e| format!("Could not replace {relative}: {e}"))
    })();
    if result.is_err() { let _ = std::fs::remove_file(temp); }
    result
}

/// Fetch one file's bytes from the repository at `ref`.
pub fn fetch_file(
    repo: &str,
    path: &str,
    git_ref: &str,
    token: Option<&str>,
) -> Result<Vec<u8>, String> {
    let encoded: Vec<String> = path
        .split('/')
        .map(|segment| {
            segment
                .bytes()
                .map(|b| match b {
                    b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                        (b as char).to_string()
                    }
                    other => format!("%{:02X}", other),
                })
                .collect::<String>()
        })
        .collect();
    let url = format!(
        "https://api.github.com/repos/{}/contents/{}?ref={}",
        repo,
        encoded.join("/"),
        url_segment(git_ref)
    );
    let (status, body) = gh_get(&url, token)?;
    if status == 403 || status == 429 {
        return Err(format!(
            "{}could not download {} (GitHub answered {}). Sign in to GitHub (Run & Publish, then GitHub) to raise the hourly limit.",
            RATE_LIMIT_PREFIX, path, status
        ));
    }
    if !(200..300).contains(&status) {
        return Err(format!("Could not download {} ({}).", path, status));
    }
    let value: serde_json::Value =
        serde_json::from_str(&body).map_err(|_| "Unreadable file reply.".to_string())?;
    if value.get("encoding").and_then(|e| e.as_str()) != Some("base64") {
        return Err(format!("{} was not returned as a file.", path));
    }
    let content = value.get("content").and_then(|c| c.as_str()).unwrap_or("");
    base64_decode(content).ok_or_else(|| format!("{} came back corrupted.", path))
}

/// Base64 decode that tolerates the newlines GitHub inserts into `content`.
pub fn base64_decode(input: &str) -> Option<Vec<u8>> {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut lookup = [255u8; 256];
    for (i, c) in TABLE.iter().enumerate() {
        lookup[*c as usize] = i as u8;
    }
    let mut out = Vec::new();
    let mut acc = 0u32;
    let mut bits = 0u32;
    for b in input.bytes() {
        if b == b'=' || b.is_ascii_whitespace() {
            continue;
        }
        let value = lookup[b as usize];
        if value == 255 {
            return None;
        }
        acc = (acc << 6) | value as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

/// The commit an instance last received, from `.osler-core.json` at its root.
pub fn read_core_marker(root: &Path) -> Option<String> {
    guarded_path(root, ".osler-core.json", false).ok()??;
    let text = std::fs::read_to_string(core_marker_path(root)).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    value
        .get("commit")
        .and_then(|commit| commit.as_str())
        .map(|commit| commit.to_string())
}

/// Bookkeeping written into the instance after a successful update.
pub fn write_core_marker(
    root: &Path,
    commit: &str,
    date: &str,
    files: usize,
) -> Result<(), String> {
    let body = serde_json::json!({
        "commit": commit,
        "date": date,
        "filesUpdated": files,
        "appliedAt": now_secs(),
        "repo": DEFAULT_REPO,
    });
    let bytes = serde_json::to_vec_pretty(&body).map_err(|e| e.to_string())?;
    replace_regular(root, ".osler-core.json", &bytes).map_err(|e| format!("Could not record the applied version: {e}"))
}

fn core_marker_path(root: &Path) -> PathBuf {
    root.join(".osler-core.json")
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_plan(blocker: Option<&str>, up_to_date: bool, changed: usize) -> CoreUpdatePlan {
        CoreUpdatePlan {
            target: None,
            repo: DEFAULT_REPO.into(),
            branch: DEFAULT_BRANCH.into(),
            latest_commit: "abc".into(),
            latest_date: String::new(),
            latest_message: String::new(),
            instance_commit: None,
            up_to_date,
            can_update: true,
            blocker: blocker.map(|s| s.to_string()),
            changed: Vec::new(),
            changed_count: changed,
            added_count: 0,
            protected_paths: Vec::new(),
        }
    }

    const COMMIT: &str = "0123456789abcdef0123456789abcdef01234567";

    struct Fixture(PathBuf);

    impl Fixture {
        fn new(name: &str) -> Self {
            let root = std::env::temp_dir().join(format!("osler-update-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(root.join("public")).unwrap();
            std::fs::create_dir_all(root.join("src")).unwrap();
            std::fs::write(root.join("package.json"), b"{}").unwrap();
            std::fs::write(root.join("public/osler.config.json"), b"{}").unwrap();
            Self(root)
        }
        fn change(&self, path: &str, content: &[u8]) -> CoreFileChange {
            let local_sha = local_blob_shas(&self.0, &[path.to_owned()]).unwrap().remove(path);
            CoreFileChange {
                path: path.into(), status: if local_sha.is_some() { "modified" } else { "added" }.into(),
                local_sha, remote_sha: raw_blob_sha(&self.0, content).unwrap(), bytes: content.len(),
            }
        }
        fn plan(&self, changes: Vec<CoreFileChange>) -> CoreUpdatePlan {
            let mut plan = empty_plan(None, false, changes.len());
            plan.target = Some(ReviewTarget::read(&self.0).unwrap());
            plan.latest_commit = COMMIT.into();
            plan.changed = changes;
            plan
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
    }

    #[test]
    fn edited_file_refuses_before_fetch_or_backup() {
        let fixture = Fixture::new("stale");
        let path = fixture.0.join("src/fixture.ts");
        std::fs::write(&path, b"old").unwrap();
        let change = fixture.change("src/fixture.ts", b"new");
        std::fs::write(&path, b"owner edited").unwrap();
        let result = apply_with(&fixture.0, &fixture.plan(vec![change]), &mut |_,_,_| {}, |_,_| panic!("stale plan tried a download"));
        assert!(result.unwrap_err().contains("changed since review"));
        assert_eq!(std::fs::read(path).unwrap(), b"owner edited");
        assert!(!fixture.0.join(".osler-backup").exists());
    }

    #[test]
    fn plan_never_writes_a_second_folder_or_changed_settings_even_with_matching_files() {
        let first = Fixture::new("review-original");
        let second = Fixture::new("review-other");
        for root in [&first.0, &second.0] { std::fs::write(root.join("src/fixture.ts"), b"same").unwrap(); }
        let plan = first.plan(vec![first.change("src/fixture.ts", b"updated")]);
        let mut progress = |_: usize, _: usize, _: &str| {};
        let mut no_download = |_: &str, _: &str| panic!("stale plan tried a download");
        assert!(apply_with(&second.0, &plan, &mut progress, &mut no_download).unwrap_err().contains("changed since review"));
        std::fs::write(first.0.join("public/osler.config.json"), b"{\"new\":true}").unwrap();
        assert!(apply_with(&first.0, &plan, &mut progress, &mut no_download).unwrap_err().contains("changed since review"));
        for root in [&first.0, &second.0] {
            assert_eq!(std::fs::read(root.join("src/fixture.ts")).unwrap(), b"same");
            assert!(!root.join(".osler-backup").exists());
        }
    }

    #[test]
    fn matching_content_is_downloaded_only_from_the_reviewed_commit() {
        let fixture = Fixture::new("pin");
        let target = fixture.0.join("src/example.ts");
        let other = fixture.0.join("old-inode.txt");
        std::fs::write(&target, b"old").unwrap();
        std::fs::hard_link(&target, &other).unwrap();
        let plan = fixture.plan(vec![fixture.change("src/example.ts", b"reviewed")]);
        let report = apply_with(&fixture.0, &plan, &mut |_,_,_| {}, |path, commit| {
            assert_eq!(path, "src/example.ts");
            assert_eq!(commit, COMMIT);
            Ok(b"reviewed".to_vec())
        }).unwrap();
        assert!(report.success && report.marker_written);
        assert_eq!(report.updated, 1);
        assert_eq!(std::fs::read(&target).unwrap(), b"reviewed");
        assert_eq!(std::fs::read(&other).unwrap(), b"old");
        assert_eq!(std::fs::read(Path::new(&report.backup_dir).join("src/example.ts")).unwrap(), b"old");
        assert_eq!(read_core_marker(&fixture.0).as_deref(), Some(COMMIT));
    }

    #[test]
    fn mismatched_bytes_and_edits_after_download_are_not_overwritten() {
        for (scenario, downloaded) in [("wrong-blob", b"not reviewed".as_slice()), ("edit-after-fetch", b"reviewed".as_slice())] {
            let fixture = Fixture::new(scenario);
            let path = fixture.0.join("src/example.ts");
            std::fs::write(&path, b"old").unwrap();
            let plan = fixture.plan(vec![fixture.change("src/example.ts", b"reviewed")]);
            let report = apply_with(&fixture.0, &plan, &mut |_,_,_| {}, |_, _| {
                if scenario == "edit-after-fetch" { std::fs::write(&path, b"owner edited").unwrap(); }
                Ok(downloaded.to_vec())
            }).unwrap();
            assert!(!report.success && !report.marker_written);
            assert_eq!(report.updated + report.added, 0);
            let expected = if scenario == "edit-after-fetch" { b"owner edited".as_slice() } else { b"old".as_slice() };
            assert_eq!(std::fs::read(path).unwrap(), expected);
        }
    }

    #[cfg(unix)]
    #[test]
    fn linked_framework_paths_and_backup_folders_refuse_before_download() {
        use std::os::unix::fs::symlink;
        let fixture = Fixture::new("links");
        let elsewhere = Fixture::new("link-outsider");
        let dir = fixture.0.join("src");
        let change = fixture.change("src/new.ts", b"reviewed");
        let plan = fixture.plan(vec![change]);
        std::fs::remove_dir(&dir).unwrap();
        symlink(elsewhere.0.join("src"), &dir).unwrap();
        let result = apply_with(&fixture.0, &plan, &mut |_,_,_| {}, |_,_| panic!("linked target tried a download"));
        assert!(result.is_err());
        assert!(!elsewhere.0.join("src/new.ts").exists());
        std::fs::remove_file(&dir).unwrap();
        std::fs::create_dir(&dir).unwrap();
        symlink(&elsewhere.0, fixture.0.join(".osler-backup")).unwrap();
        let result = apply_with(&fixture.0, &plan, &mut |_,_,_| {}, |_,_| panic!("linked backup tried a download"));
        assert!(result.is_err());
        assert!(!std::fs::read_dir(&elsewhere.0).unwrap().filter_map(Result::ok).any(|file| file.file_name().to_string_lossy().starts_with("core-")));
    }

    #[test]
    fn repository_and_ref_enter_the_api_only_as_validated_segments() {
        assert_eq!(parse_repo("https://github.com/owner/example.repo.git").unwrap(), "owner/example.repo");
        for bad in ["other/..", "owner//repo", "owner/repo?ref=wrong", "owner/repo#fragment"] {
            assert!(parse_repo(bad).is_err(), "{bad}");
        }
        assert_eq!(url_segment("v1.1/upgrade-path"), "v1.1%2Fupgrade-path");
    }

    // Rule 1.
    #[test]
    fn an_instance_that_is_only_missing_files_is_behind() {
        let mut missing_only = empty_plan(None, false, 0);
        missing_only.added_count = 4;
        assert_eq!(plan_state(&missing_only), "behind");

        let nothing_to_do = empty_plan(None, false, 0);
        assert_eq!(plan_state(&nothing_to_do), "current");
    }

    #[test]
    fn a_blocked_instance_is_never_classified_as_something_to_update() {
        assert_eq!(plan_state(&empty_plan(Some("no token"), false, 7)), "blocked");
        assert_eq!(plan_state(&empty_plan(Some("no token"), true, 0)), "blocked");
    }

    // Rule 2.
    #[test]
    fn the_marker_is_written_only_when_every_file_landed() {
        assert!(should_record_marker(3, true));
        assert!(!should_record_marker(3, false));
        assert!(!should_record_marker(0, true));
    }

    // Rule 3.
    #[test]
    fn a_plan_too_big_for_the_free_hourly_budget_is_refused_before_it_starts() {
        assert!(unauthenticated_budget_blocker(0, false).is_none());
        assert!(unauthenticated_budget_blocker(UNAUTHENTICATED_FILE_BUDGET, false).is_none());
        assert!(unauthenticated_budget_blocker(UNAUTHENTICATED_FILE_BUDGET + 1, false).is_some());
        assert!(unauthenticated_budget_blocker(5000, true).is_none());
    }

    // Rule 4.
    #[test]
    fn a_rate_limit_stops_the_run_and_says_how_much_did_not_land() {
        assert!(is_rate_limited("HTTP 403"));
        assert!(is_rate_limited("429 Too Many Requests"));
        assert!(!is_rate_limited("Could not reach GitHub"));
        let report = rate_limit_report(7, 20);
        assert!(report.starts_with(RATE_LIMIT_PREFIX));
        assert!(report.contains("13 of 20"));
    }

    #[test]
    fn the_preserve_list_is_refused_even_when_the_plan_names_it() {
        for path in [
            "public/osler-content/site.json",
            ".git/config",
            ".env",
            ".env.production",
            "public/osler.config.json",
            ".osler-core.json",
            "cloudflare/worker/wrangler.toml",
            "cloudflare/email-worker/wrangler.toml",
        ] {
            assert!(is_protected_path(path), "{path} must be protected");
            assert!(!is_core_path(path), "{path} must never be a core path");
        }
    }

    #[test]
    fn the_worker_sources_and_the_root_configs_are_core_paths() {
        for path in [
            "src/app/page.tsx",
            "scripts/deploy.sh",
            "functions/api/hello.ts",
            "cloudflare/worker/src/index.ts",
            "cloudflare/worker/migrations/0001.sql",
            "cloudflare/worker/migrations-exams/0001.sql",
            "cloudflare/email-worker/src/index.ts",
            "next.config.ts",
            "tsconfig.json",
            "cloudflare/worker/package.json",
        ] {
            assert!(is_core_path(path), "{path} must be a core path");
        }
        assert!(!is_core_path("README.md"));
        assert!(!is_core_path("public/images/logo.png"));
    }

    #[test]
    fn githubs_wrapped_base64_decodes_to_the_file() {
        // GitHub wraps `content` at 60 characters with newlines.
        let wrapped = "aGVsbG8sIHdvcmxkCg==\n";
        assert_eq!(base64_decode(wrapped).unwrap(), b"hello, world\n");
        assert!(base64_decode("!!!!").is_none());
    }

    #[test]
    fn a_new_file_is_work_and_a_protected_one_is_not() {
        let mut remote = BTreeMap::new();
        remote.insert("src/a.ts".to_string(), "1".to_string());
        remote.insert("src/b.ts".to_string(), "2".to_string());
        remote.insert("public/osler-content/x.json".to_string(), "3".to_string());
        let mut local = BTreeMap::new();
        local.insert("src/b.ts".to_string(), "1".to_string());
        let (changed, modified, added) = plan_update(&remote, &local);
        assert_eq!((modified, added), (1, 1));
        assert_eq!(changed.len(), 2);
        assert!(!changed.iter().any(|c| c.path.contains("osler-content")));
    }
}
