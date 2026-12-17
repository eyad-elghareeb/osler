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
    /// Why an update is impossible (no credential, network, ...).
    pub blocker: Option<String>,
    pub changed: Vec<CoreFileChange>,
    pub changed_count: usize,
    pub added_count: usize,
    pub protected_paths: Vec<String>,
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

/// Core framework files an update may touch. Everything else in the instance
/// (content, config, secrets, the instance's own history) is off limits.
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
    let parts: Vec<&str> = cleaned.split('/').filter(|p| !p.is_empty()).collect();
    match parts.as_slice() {
        [owner, repo] if !owner.is_empty() && !repo.is_empty() => Ok(format!("{}/{}", owner, repo)),
        _ => Err(format!(
            "\"{}\" is not a repository like owner/name.",
            input.trim()
        )),
    }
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
    let url = format!("https://api.github.com/repos/{}/commits/{}", repo, branch);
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
    let url = format!(
        "https://api.github.com/repos/{}/git/trees/{}?recursive=1",
        repo, git_ref
    );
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
        if entry.get("type").and_then(|k| k.as_str()) != Some("blob") {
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
pub fn local_blob_shas(
    root: &Path,
    paths: &[String],
) -> Result<BTreeMap<String, String>, String> {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let existing: Vec<&String> = paths.iter().filter(|p| root.join(p).is_file()).collect();
    if existing.is_empty() {
        return Ok(BTreeMap::new());
    }
    let mut child = Command::new("git")
        .args(["hash-object", "--stdin-paths"])
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not run git to compare files: {}", e))?;
    {
        let stdin = child.stdin.as_mut().ok_or("Could not talk to git.")?;
        for path in &existing {
            writeln!(stdin, "{}", path).map_err(|e| e.to_string())?;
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
    let instance_commit = read_core_marker(root);
    let token = crate::github::read_token_for_sync();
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
) -> Result<ApplyReport, String> {
    if !root.is_dir() {
        return Err("That instance folder no longer exists.".into());
    }
    let mut report = ApplyReport {
        success: true,
        commit: plan.latest_commit.clone(),
        ..Default::default()
    };
    if plan.changed.is_empty() {
        return Ok(report);
    }
    if !is_pinned_commit(&plan.latest_commit) {
        return Err("This plan has no verified commit ID. Check for updates again.".into());
    }
    let token = crate::github::read_token_for_sync();
    let backup_dir = root
        .join(".osler-backup")
        .join(format!("core-{}", now_secs()));
    std::fs::create_dir_all(&backup_dir)
        .map_err(|e| format!("Could not create the safety copy: {}", e))?;
    report.backup_dir = backup_dir.to_string_lossy().to_string();

    let mut written = 0usize;
    let total = plan.changed.len();

    for (index, change) in plan.changed.iter().enumerate() {
        on_progress(index, total, &change.path);
        // Re-check the policy at the point of writing, not only when planning:
        // this is the last gate before an owner file is overwritten.
        if is_protected_path(&change.path) || !is_core_path(&change.path) {
            report
                .failures
                .push(format!("{} (skipped: not a framework file)", change.path));
            continue;
        }
        let bytes = match fetch_file(&plan.repo, &change.path, &plan.latest_commit, token.as_deref()) {
            Ok(bytes) => bytes,
            Err(error) => {
                let stop = is_rate_limited(&error);
                report.failures.push(error);
                if stop {
                    // Asking the rest cannot succeed and would spend whatever is
                    // left of the hour's allowance, so the remainder is reported
                    // as not attempted rather than silently missing.
                    for rest in &plan.changed[index + 1..] {
                        report.failures.push(format!(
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
                let _ = std::fs::create_dir_all(parent);
            }
            if let Err(e) = std::fs::copy(&target, &backup_file) {
                report
                    .failures
                    .push(format!("{} (could not back up: {})", change.path, e));
                continue;
            }
        } else {
            report.added += 1;
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        match std::fs::write(&target, &bytes) {
            Ok(()) => written += 1,
            Err(e) => report.failures.push(format!("{} ({})", change.path, e)),
        }
    }

    report.updated = written.saturating_sub(report.added);
    report.failed = report.failures.len();
    report.success = report.failures.is_empty();
    // Rule 2: the marker only when something landed and every file in the plan
    // landed. A part-applied run leaves it where it was.
    if should_record_marker(written, report.success) {
        write_core_marker(root, &plan.latest_commit, &plan.latest_date, written)?;
        report.marker_written = true;
    }
    Ok(report)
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
    std::fs::write(
        core_marker_path(root),
        serde_json::to_string_pretty(&body).map_err(|e| e.to_string())?,
    )
    .map_err(|e| format!("Could not record the applied version: {}", e))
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
