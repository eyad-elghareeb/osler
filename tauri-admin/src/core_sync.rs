// core_sync.rs — bring a generated instance's CORE up to date from GitHub.
//
// Why this exists: `instance_updater.rs` can only update from an Osler source
// tree sitting next to the running binary, which is true in a developer
// checkout and false for every self-hoster — the installer ships a TEMPLATE,
// not the app, so a released build has no source to copy from. This module
// closes that gap by pulling the core directly from GitHub.
//
// Design notes that matter:
//   • Only CORE files move. `is_core_path` / `is_protected_path` are the single
//     policy; the local-source updater imports them so the two paths can never
//     drift into disagreeing about what a config file is.
//   • Transfers are minimal. We diff the remote tree (ONE GitHub request) against
//     local blob SHAs computed by `git hash-object --stdin-paths` (ONE process),
//     then download only the files that actually differ. The Osler repository
//     carries ~500 MB of question packs; a full-tarball update would drag all of
//     it over the wire to change a dozen source files.
//   • Every applied change is backed up first and the applied commit is
//     recorded, so "what am I on?" is answerable and a bad update is reversible.
//   • Partial completion is always REPORTED, never silently truncated.

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::prereq::apply_fresh_path;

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

/// The refusal a plan bigger than the free budget gets, or `None` when the plan
/// fits or a token is saved. Refusing before the first write is the honest
/// answer: the alternative is a half-applied instance that looks done.
pub fn unauthenticated_budget_blocker(files: usize, has_token: bool) -> Option<String> {
    if has_token || files <= UNAUTHENTICATED_FILE_BUDGET {
        return None;
    }
    Some(format!(
        "This update needs {} files and GitHub allows 60 file downloads an hour without a token, so it would stop part-way. Sign in to GitHub (Run & Publish, then GitHub) and run the update again.",
        files
    ))
}

/// Core framework files an update may touch. Everything else in the instance
/// (content, config, secrets, instance's own history) is off limits.
pub fn is_core_path(rel: &str) -> bool {
    let r = rel.replace('\\', "/");
    let r = r.trim_start_matches('/');
    if is_protected_path(&r) {
        return false;
    }
    if r.starts_with("src/")
        || r.starts_with("scripts/")
        || r.starts_with("functions/")
        || r.starts_with("cloudflare/worker/src/")
        || r.starts_with("cloudflare/worker/migrations/")
        || r.starts_with("cloudflare/worker/migrations-exams/")
        || r.starts_with("cloudflare/email-worker/src/")
        || r.starts_with("cloudflare/ai-worker/src/")
    {
        return true;
    }
    matches!(
        r,
        "next.config.ts"
            | "next.config.mjs"
            | "tailwind.config.ts"
            | "postcss.config.mjs"
            | "tsconfig.json"
            | "components.json"
            | "eslint.config.mjs"
            | "cloudflare/worker/package.json"
            | "cloudflare/worker/tsconfig.json"
            | "cloudflare/email-worker/package.json"
            | "cloudflare/email-worker/tsconfig.json"
            | "cloudflare/ai-worker/package.json"
            | "cloudflare/ai-worker/tsconfig.json"
    )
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
        || r == "cloudflare/ai-worker/wrangler.toml"
        || r == ".env"
        || r == ".env.local"
        || r.starts_with(".env.")
        || r == "cloudflare/worker/.dev.vars"
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CoreFileChange {
    pub path: String,
    pub status: String, // "modified" | "added"
    pub local_sha: Option<String>,
    pub remote_sha: String,
    pub bytes: usize,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CoreUpdatePlan {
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
    /// Why an update is impossible (no credential, network, …).
    pub blocker: Option<String>,
    pub changed: Vec<CoreFileChange>,
    pub changed_count: usize,
    pub added_count: usize,
    pub protected_paths: Vec<String>,
}

/// Bookkeeping written into the instance after a successful update.
fn core_marker_path(root: &Path) -> PathBuf {
    root.join(".osler-core.json")
}

pub fn read_core_marker(root: &Path) -> Option<String> {
    fs::read_to_string(core_marker_path(root))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("commit")?.as_str().map(|s| s.to_string()))
}

fn write_core_marker(root: &Path, commit: &str, date: &str, files: usize) -> Result<(), String> {
    let body = json!({
        "commit": commit,
        "date": date,
        "filesUpdated": files,
        "appliedAt": now_secs(),
        "repo": DEFAULT_REPO,
    });
    fs::write(core_marker_path(root), serde_json::to_string_pretty(&body).unwrap())
        .map_err(|e| format!("Could not record the applied version: {}", e))
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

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
    let parts: Vec<&str> = cleaned.split('/').filter(|p| !p.is_empty()).collect();
    match parts.as_slice() {
        [owner, repo] if !owner.is_empty() && !repo.is_empty() => Ok(format!("{}/{}", owner, repo)),
        _ => Err(format!(
            "\"{}\" is not a repository like owner/name.",
            input.trim()
        )),
    }
}

/// Read a saved GitHub token: project-local first, then the global one.
pub fn saved_github_token() -> Option<String> {
    crate::github::read_token_for_sync()
}

/// GET a GitHub API path with an optional bearer token.
pub(crate) fn gh_get(url: &str, token: Option<&str>) -> Result<(u16, String), String> {
    let mut req = ureq::get(url);
    req = req.set("User-Agent", "osler-instance-manager");
    if let Some(t) = token.filter(|t| !t.is_empty()) {
        req = req.set("Authorization", &format!("Bearer {}", t));
    }
    match req.call() {
        Ok(resp) => Ok((resp.status(), resp.into_string().unwrap_or_default())),
        Err(ureq::Error::Status(code, resp)) => Ok((code, resp.into_string().unwrap_or_default())),
        Err(e) => Err(format!("Could not reach GitHub: {}", e)),
    }
}

/// Latest commit on `branch` for `repo`: (sha, iso date, subject).
pub fn fetch_latest_commit(
    repo: &str,
    branch: &str,
    token: Option<&str>,
) -> Result<(String, String, String), String> {
    let url = format!(
        "https://api.github.com/repos/{}/commits/{}",
        repo, branch
    );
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
    let v: Value = serde_json::from_str(&body).map_err(|_| "GitHub sent an unreadable reply.".to_string())?;
    let sha = v
        .get("sha")
        .and_then(|s| s.as_str())
        .ok_or("GitHub did not include a commit id.")?
        .to_string();
    let date = v
        .pointer("/commit/committer/date")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    let message = v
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
    let url = format!(
        "https://api.github.com/repos/{}/git/trees/{}?recursive=1",
        repo, git_ref
    );
    let (status, body) = gh_get(&url, token)?;
    if !(200..300).contains(&status) {
        return Err(format!("Could not read the repository file list ({}).", status));
    }
    parse_tree(&body)
}

/// Pure parser for a git tree payload — split out so the shape is testable.
pub fn parse_tree(body: &str) -> Result<BTreeMap<String, String>, String> {
    let v: Value = serde_json::from_str(body)
        .map_err(|_| "GitHub sent an unreadable file list.".to_string())?;
    if v.get("truncated").and_then(|t| t.as_bool()) == Some(true) {
        return Err(
            "This repository is too large for GitHub's file list, so a precise update cannot be planned."
                .into(),
        );
    }
    let mut map = BTreeMap::new();
    for entry in v.get("tree").and_then(|t| t.as_array()).ok_or("no file list")? {
        let kind = entry.get("type").and_then(|k| k.as_str()).unwrap_or("");
        if kind != "blob" {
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

/// Local git blob shas for the given core paths, computed by ONE
/// `git hash-object --stdin-paths` run inside the instance.
pub fn local_blob_shas(root: &Path, paths: &[String]) -> Result<BTreeMap<String, String>, String> {
    let existing: Vec<&String> = paths
        .iter()
        .filter(|p| root.join(p).is_file())
        .collect();
    if existing.is_empty() {
        return Ok(BTreeMap::new());
    }
    let mut cmd = Command::new("git");
    cmd.args(["hash-object", "--stdin-paths"])
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    apply_fresh_path(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("Could not run git to compare files: {}", e))?;
    {
        let stdin = child.stdin.as_mut().ok_or("Could not talk to git.")?;
        for p in &existing {
            writeln!(stdin, "{}", p).map_err(|e| e.to_string())?;
        }
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!(
            "Could not compare local files: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut map = BTreeMap::new();
    // git prints one sha per input line, in order.
    for (path, sha) in existing.iter().zip(stdout.lines()) {
        map.insert((*path).clone(), sha.trim().to_string());
    }
    Ok(map)
}

/// Compare the remote tree against the instance and decide what must change.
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

/// Build the full update plan for an instance. Never throws for the ordinary
/// "no credential" or "network down" cases — those come back as a plan with a
/// `blocker` so the UI can explain itself instead of showing a raw error.
pub fn build_plan(root: &Path, repo: &str, branch: &str) -> CoreUpdatePlan {
    let preserved = vec![
        "Your content (question packs, flashcards, articles, images)".into(),
        "Your site settings and branding".into(),
        "Your database and storage names, and their credentials".into(),
        "Your secret keys (sign-in, Google, email, bot protection)".into(),
        "Your git history".into(),
    ];
    let instance_commit = read_core_marker(root);
    let token = saved_github_token();
    let mut plan = CoreUpdatePlan {
        repo: repo.to_string(),
        branch: branch.to_string(),
        latest_commit: String::new(),
        latest_date: String::new(),
        latest_message: String::new(),
        instance_commit: instance_commit.clone(),
        up_to_date: false,
        can_update: false,
        blocker: None,
        changed: Vec::new(),
        changed_count: 0,
        added_count: 0,
        protected_paths: preserved,
    };

    let (sha, date, message) = match fetch_latest_commit(repo, branch, token.as_deref()) {
        Ok(v) => v,
        Err(e) => {
            plan.blocker = Some(e);
            return plan;
        }
    };
    plan.latest_commit = sha.clone();
    plan.latest_date = date;
    plan.latest_message = message;

    // Recorded commit matching the branch tip means nothing to do, and costs
    // no file listing at all.
    if instance_commit.as_deref() == Some(sha.as_str()) {
        plan.up_to_date = true;
        plan.can_update = false;
        return plan;
    }

    let remote = match fetch_remote_tree(repo, branch, token.as_deref()) {
        Ok(t) => t,
        Err(e) => {
            plan.blocker = Some(e);
            return plan;
        }
    };
    let paths: Vec<String> = remote.keys().cloned().collect();
    let local = match local_blob_shas(root, &paths) {
        Ok(m) => m,
        Err(e) => {
            plan.blocker = Some(e);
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

/// Whether this apply may record the commit it was aiming at.
///
/// The marker is what stops the next plan from listing any work, so it may only
/// be written when every file in the plan landed. A part-applied run leaves it
/// where it was: the next plan diffs the files again and retries exactly the
/// ones that are still different, instead of stamping the branch tip onto a
/// half-updated instance and calling it current for good.
pub fn should_record_marker(written: usize, complete: bool) -> bool {
    written > 0 && complete
}

/// Apply a planned update: back up every file that will change, download only
/// those files, write them, and record the commit the instance now runs.
///
/// The backup is taken BEFORE the first write and is the only thing standing
/// between a self-hoster and a broken instance, so a failure part-way through
/// is reported with what did and did not land rather than being swallowed.
pub fn apply_plan(
    root: &Path,
    plan: &CoreUpdatePlan,
    on_progress: &mut dyn FnMut(usize, usize, &str),
) -> Result<Value, String> {
    if !root.is_dir() {
        return Err("That instance folder no longer exists.".into());
    }
    if plan.changed.is_empty() {
        return Ok(json!({ "success": true, "updated": 0, "added": 0, "failed": 0,
            "backupDir": Value::Null, "commit": plan.latest_commit }));
    }
    let token = saved_github_token();
    let backup_dir = root
        .join(".osler-backup")
        .join(format!("core-{}", now_secs()));
    fs::create_dir_all(&backup_dir).map_err(|e| format!("Could not create the safety copy: {}", e))?;

    let mut written = Vec::new();
    let mut added = 0;
    let mut failures: Vec<String> = Vec::new();
    let total = plan.changed.len();

    for (index, change) in plan.changed.iter().enumerate() {
        on_progress(index, total, &change.path);
        // Re-check the policy at the point of writing, not only when planning:
        // this is the last gate before an owner file is overwritten.
        if is_protected_path(&change.path) || !is_core_path(&change.path) {
            failures.push(format!("{} (skipped: not a framework file)", change.path));
            continue;
        }
        let bytes = match fetch_file(&plan.repo, &change.path, &plan.branch, token.as_deref()) {
            Ok(b) => b,
            Err(e) => {
                let stop = is_rate_limited(&e);
                failures.push(e);
                if stop {
                    // Asking the rest cannot succeed and would spend whatever
                    // is left of the hour's allowance, so the remainder of the
                    // plan is reported as not attempted.
                    for rest in &plan.changed[index + 1..] {
                        failures.push(format!(
                            "{} (not attempted: GitHub's hourly limit was reached)",
                            rest.path
                        ));
                    }
                    break;
                }
                continue;
            }
        };
        let target = root.join(&change.path);
        if target.is_file() {
            let backup_file = backup_dir.join(&change.path);
            if let Some(parent) = backup_file.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if let Err(e) = fs::copy(&target, &backup_file) {
                failures.push(format!("{} (could not back up: {})", change.path, e));
                continue;
            }
        } else {
            added += 1;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        match fs::write(&target, &bytes) {
            Ok(()) => written.push(change.path.clone()),
            Err(e) => failures.push(format!("{} ({})", change.path, e)),
        }
    }

    if should_record_marker(written.len(), failures.is_empty()) {
        write_core_marker(root, &plan.latest_commit, &plan.latest_date, written.len())?;
    }

    Ok(json!({
        "success": failures.is_empty(),
        "updated": written.len().saturating_sub(added),
        "added": added,
        "failed": failures.len(),
        "failures": failures,
        "backupDir": backup_dir.to_string_lossy(),
        "commit": plan.latest_commit,
        "updatedFiles": written,
    }))
}

/// The opening of a download error that means GitHub's hourly limit, not the
/// file, is the problem. `apply_plan` stops at the first one.
pub const RATE_LIMIT_PREFIX: &str = "GitHub's hourly limit: ";

pub fn is_rate_limited(error: &str) -> bool {
    error.starts_with(RATE_LIMIT_PREFIX)
}

/// Fetch one file's bytes from the repository at `ref`.
pub fn fetch_file(repo: &str, path: &str, git_ref: &str, token: Option<&str>) -> Result<Vec<u8>, String> {
    let encoded: Vec<String> = path
        .split('/')
        .map(|seg| {
            seg.bytes()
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
        git_ref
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
    let v: Value = serde_json::from_str(&body).map_err(|_| "Unreadable file reply.".to_string())?;
    if v.get("encoding").and_then(|e| e.as_str()) != Some("base64") {
        return Err(format!("{} was not returned as a file.", path));
    }
    let b64 = v.get("content").and_then(|c| c.as_str()).unwrap_or("");
    base64_decode(b64).ok_or_else(|| format!("{} came back corrupted.", path))
}

/// Base64 decode that tolerates the newlines GitHub inserts into `content`.
fn base64_decode(input: &str) -> Option<Vec<u8>> {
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
        let v = lookup[b as usize];
        if v == 255 {
            return None;
        }
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

// ── Tauri commands ───────────────────────────────────────────────────────────

/// Plan an update from GitHub for an instance. `repo`/`branch` fall back to
/// the Osler defaults; `repo` is normally read from the instance's own config
/// so a fork updates from its own fork.
#[tauri::command]
pub async fn plan_core_update(
    target_path: Option<String>,
    repo: Option<String>,
    branch: Option<String>,
    state: tauri::State<'_, crate::commands::ProjectRoot>,
) -> Result<CoreUpdatePlan, String> {
    let root = resolve_instance_root(target_path, &state)?;
    let repo = repo
        .map(|r| parse_repo(&r))
        .transpose()?
        .unwrap_or_else(|| DEFAULT_REPO.to_string());
    let branch = branch.filter(|b| !b.trim().is_empty()).unwrap_or_else(|| DEFAULT_BRANCH.to_string());
    tauri::async_runtime::spawn_blocking(move || Ok(build_plan(&root, &repo, &branch)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn apply_core_update(
    target_path: Option<String>,
    repo: Option<String>,
    branch: Option<String>,
    state: tauri::State<'_, crate::commands::ProjectRoot>,
) -> Result<Value, String> {
    let root = resolve_instance_root(target_path, &state)?;
    let repo = repo
        .map(|r| parse_repo(&r))
        .transpose()?
        .unwrap_or_else(|| DEFAULT_REPO.to_string());
    let branch = branch.filter(|b| !b.trim().is_empty()).unwrap_or_else(|| DEFAULT_BRANCH.to_string());
    tauri::async_runtime::spawn_blocking(move || {
        let plan = build_plan(&root, &repo, &branch);
        if let Some(blocker) = plan.blocker.clone() {
            return Err(blocker);
        }
        if plan.up_to_date || plan.changed.is_empty() {
            return Ok(json!({ "success": true, "updated": 0, "added": 0, "failed": 0,
                "alreadyCurrent": true, "commit": plan.latest_commit }));
        }
        let mut noop = |_: usize, _: usize, _: &str| {};
        apply_plan(&root, &plan, &mut noop)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The commit an instance last received, if the app ever updated it.
#[tauri::command]
pub fn instance_core_version(target_path: Option<String>) -> Value {
    let root = match target_path {
        Some(p) => PathBuf::from(p),
        None => return json!({ "commit": Value::Null, "known": false }),
    };
    json!({ "commit": read_core_marker(&root), "known": read_core_marker(&root).is_some() })
}

fn resolve_instance_root(
    target_path: Option<String>,
    state: &tauri::State<'_, crate::commands::ProjectRoot>,
) -> Result<PathBuf, String> {
    match target_path {
        Some(p) => Ok(PathBuf::from(p)),
        None => crate::commands::root_or_err_pub(state),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plan_too_big_for_the_free_hourly_budget_is_refused_before_it_starts() {
        assert!(unauthenticated_budget_blocker(0, false).is_none());
        assert!(unauthenticated_budget_blocker(UNAUTHENTICATED_FILE_BUDGET, false).is_none());
        let refusal = unauthenticated_budget_blocker(UNAUTHENTICATED_FILE_BUDGET + 1, false)
            .expect("refused");
        assert!(refusal.contains("60 file downloads an hour"));
        // A token removes the ceiling.
        assert!(unauthenticated_budget_blocker(5000, true).is_none());
    }

    #[test]
    fn a_download_error_says_when_the_limit_is_the_reason() {
        let limited = format!(
            "{}could not download src/x.ts (GitHub answered 403).",
            RATE_LIMIT_PREFIX
        );
        assert!(is_rate_limited(&limited));
        assert!(!is_rate_limited("Could not download src/x.ts (404)."));
    }

    #[test]
    fn the_applied_commit_is_only_recorded_when_every_file_landed() {
        assert!(!should_record_marker(0, true), "nothing written, nothing to record");
        assert!(
            !should_record_marker(52, false),
            "a part-applied run must leave the marker where it was"
        );
        assert!(should_record_marker(52, true));
    }

    #[test]
    fn repo_parsing_accepts_the_shapes_users_actually_paste() {
        assert_eq!(parse_repo("eyad-elghareeb/osler").unwrap(), "eyad-elghareeb/osler");
        assert_eq!(
            parse_repo("https://github.com/eyad-elghareeb/osler").unwrap(),
            "eyad-elghareeb/osler"
        );
        assert_eq!(
            parse_repo("https://github.com/eyad-elghareeb/osler.git").unwrap(),
            "eyad-elghareeb/osler"
        );
        assert_eq!(
            parse_repo("git@github.com:eyad-elghareeb/osler.git").unwrap(),
            "eyad-elghareeb/osler"
        );
        assert!(parse_repo("").is_err());
        assert!(parse_repo("osler").is_err());
        assert!(parse_repo("a/b/c").is_err());
    }

    #[test]
    fn config_and_content_are_never_core() {
        for p in [
            "public/osler-content/qbank/cardio/pack.json",
            "public/osler.config.json",
            "cloudflare/worker/wrangler.toml",
            ".env",
            ".env.local",
            "cloudflare/worker/.dev.vars",
            ".git/config",
            "node_modules/react/index.js",
            ".osler-core.json",
        ] {
            assert!(is_protected_path(p), "{} must be protected", p);
            assert!(!is_core_path(p), "{} must never be an update target", p);
        }
    }

    #[test]
    fn framework_files_are_core() {
        for p in [
            "src/app/page.tsx",
            "scripts/generate-content-manifests.js",
            "cloudflare/worker/src/index.ts",
            "cloudflare/worker/migrations/0001_schema.sql",
            "cloudflare/worker/migrations-exams/0001_exams_schema.sql",
            "cloudflare/email-worker/src/index.ts",
            "next.config.ts",
            "cloudflare/worker/package.json",
        ] {
            assert!(is_core_path(p), "{} should be an update target", p);
        }
    }

    #[test]
    fn tree_parsing_keeps_only_core_blobs() {
        let body = r#"{"truncated":false,"tree":[
            {"type":"blob","path":"src/app/page.tsx","sha":"aaa"},
            {"type":"blob","path":"public/osler.config.json","sha":"bbb"},
            {"type":"tree","path":"src","sha":"ccc"}
        ]}"#;
        let tree = parse_tree(body).unwrap();
        assert_eq!(tree.len(), 1);
        assert_eq!(tree.get("src/app/page.tsx").map(String::as_str), Some("aaa"));
    }

    #[test]
    fn a_truncated_tree_is_refused_rather_than_silently_short() {
        let body = r#"{"truncated":true,"tree":[{"type":"blob","path":"src/a.ts","sha":"a"}]}"#;
        assert!(parse_tree(body).is_err());
    }

    #[test]
    fn plan_lists_added_and_modified_and_ignores_matching() {
        let mut remote = BTreeMap::new();
        remote.insert("src/same.ts".to_string(), "1".into());
        remote.insert("src/changed.ts".to_string(), "2".into());
        remote.insert("src/new.ts".to_string(), "3".into());
        let mut local = BTreeMap::new();
        local.insert("src/same.ts".to_string(), "1".into());
        local.insert("src/changed.ts".to_string(), "old".into());

        let (changed, modified, added) = plan_update(&remote, &local);
        assert_eq!(modified, 1);
        assert_eq!(added, 1);
        assert_eq!(changed.len(), 2);
        assert!(changed.iter().any(|c| c.path == "src/changed.ts" && c.status == "modified"));
        assert!(changed.iter().any(|c| c.path == "src/new.ts" && c.status == "added"));
    }

    #[test]
    fn plan_never_targets_a_protected_path_even_if_the_tree_lists_one() {
        let mut remote = BTreeMap::new();
        remote.insert("public/osler.config.json".to_string(), "x".into());
        remote.insert(".env.local".to_string(), "y".into());
        let (changed, modified, added) = plan_update(&remote, &BTreeMap::new());
        assert!(changed.is_empty() && modified == 0 && added == 0);
    }

    #[test]
    fn base64_decoding_survives_githubs_embedded_newlines() {
        let plain = base64_decode("aGVsbG8gd29ybGQ=").unwrap();
        assert_eq!(plain, b"hello world");
        let wrapped = base64_decode("aGVsbG8g\nd29ybGQ=\n").unwrap();
        assert_eq!(wrapped, b"hello world");
        assert!(base64_decode("not base64 !!").is_none());
    }

    /// Live check against the real repository. Ignored by default because it
    /// needs the network and a credential; run with
    /// `OSLER_GITHUB_TOKEN=<pat> cargo test -- --ignored live_core_sync`.
    #[test]
    #[ignore]
    fn live_core_sync_sees_the_real_repository() {
        let token = std::env::var("OSLER_GITHUB_TOKEN").expect("set OSLER_GITHUB_TOKEN");
        let (sha, date, message) =
            fetch_latest_commit(DEFAULT_REPO, DEFAULT_BRANCH, Some(&token)).expect("commit");
        assert_eq!(sha.len(), 40, "a full sha, got {}", sha);
        assert!(!date.is_empty());
        assert!(!message.is_empty(), "commit subject should be present");

        let tree = fetch_remote_tree(DEFAULT_REPO, DEFAULT_BRANCH, Some(&token)).expect("tree");
        assert!(tree.len() > 100, "expected the core tree, got {} entries", tree.len());
        assert!(
            tree.contains_key("src/app/login/page.tsx"),
            "the login route must be in the core set"
        );

        // No local files exist, so every core file reads as an addition — and
        // still nothing protected may appear.
        let (changed, modified, added) = plan_update(&tree, &BTreeMap::new());
        assert_eq!(modified, 0);
        assert_eq!(added, tree.len());
        assert_eq!(changed.len(), tree.len());
        assert!(changed.iter().all(|c| !is_protected_path(&c.path)));

        // A file download must round-trip to real bytes.
        let bytes = fetch_file(DEFAULT_REPO, "package.json", DEFAULT_BRANCH, Some(&token))
            .expect("download package.json");
        assert!(!bytes.is_empty());
        assert!(String::from_utf8_lossy(&bytes).contains("\"name\""));
    }
}
