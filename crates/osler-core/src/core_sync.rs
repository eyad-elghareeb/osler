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
