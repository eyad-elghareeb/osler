// instances.rs — the list of Osler instances this computer has.
//
// The app used to work on one project at a time, chosen from a folder picker
// and forgotten on the next launch. An admin with several instances needs the
// list to survive a restart, so it lives in the app's own config folder as
// `instances.json`, separate from any instance's own config.
//
// The registry only ever holds folders that really look like an Osler
// instance, so a mistyped path cannot become a row that fails later.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

/// One instance this computer knows about.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct InstanceEntry {
    pub path: String,
    pub name: String,
    #[serde(default)]
    pub added_at: u64,
    /// The GitHub repository that holds this instance, as `owner/name`, and the
    /// branch deploys, migrations and updates run on. Empty means the instance
    /// lives only on this computer.
    #[serde(default)]
    pub repo: String,
    #[serde(default = "default_branch")]
    pub branch: String,
}

fn default_branch() -> String {
    "main".to_string()
}

impl Default for InstanceEntry {
    fn default() -> Self {
        InstanceEntry {
            path: String::new(),
            name: String::new(),
            added_at: 0,
            repo: String::new(),
            branch: default_branch(),
        }
    }
}

/// `owner/name`, the only shape GitHub accepts for a repository.
pub fn valid_repo(value: &str) -> bool {
    let parts: Vec<&str> = value.split('/').collect();
    if parts.len() != 2 {
        return false;
    }
    parts.iter().all(|part| {
        !part.is_empty()
            && part.len() <= 100
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    })
}

/// Point one instance at the repository that holds it. An empty repository
/// clears the link. Returns whether the instance was found and the value
/// accepted; a refused value leaves the registry untouched.
pub fn set_instance_repo(list: &mut [InstanceEntry], path: &str, repo: &str, branch: &str) -> bool {
    let wanted = repo.trim();
    if !(wanted.is_empty() || valid_repo(wanted)) {
        return false;
    }
    let wanted_branch = if branch.trim().is_empty() {
        default_branch()
    } else {
        branch.trim().to_string()
    };
    for entry in list.iter_mut() {
        if same_path(&entry.path, path) {
            entry.repo = wanted.to_string();
            entry.branch = wanted_branch;
            return true;
        }
    }
    false
}

/// The whole registry file.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Registry {
    #[serde(default)]
    pub instances: Vec<InstanceEntry>,
}

/// A registry file that is missing, empty or unreadable is an empty list, not
/// an error: a corrupt file must not stop the app from opening.
pub fn parse_registry(text: &str) -> Registry {
    serde_json::from_str::<Registry>(text).unwrap_or_default()
}

/// Two paths name the same instance when they differ only in case or in which
/// slash was used. Windows paths come back both ways depending on who wrote
/// them, and a duplicate row is worse than a missed one.
pub fn same_path(a: &str, b: &str) -> bool {
    fn norm(p: &str) -> String {
        p.replace('\\', "/")
            .trim_end_matches('/')
            .to_ascii_lowercase()
    }
    norm(a) == norm(b)
}

/// The entry for one path, if the list has it.
pub fn find_instance(list: &[InstanceEntry], path: &str) -> Option<InstanceEntry> {
    list.iter().find(|e| same_path(&e.path, path)).cloned()
}

/// Add an instance unless that path is already in the list.
pub fn add_instance(list: &mut Vec<InstanceEntry>, entry: InstanceEntry) -> bool {
    if list.iter().any(|e| same_path(&e.path, &entry.path)) {
        return false;
    }
    list.push(entry);
    true
}

/// Drop an instance by path. Returns whether anything was removed.
pub fn remove_instance(list: &mut Vec<InstanceEntry>, path: &str) -> bool {
    let before = list.len();
    list.retain(|e| !same_path(&e.path, path));
    list.len() != before
}

/// A folder is an Osler instance when it has the two files every generated
/// instance gets: `package.json` at the root and `public/osler.config.json`.
/// Checking both means an arbitrary folder of source code is refused instead of
/// being added and failing on the first update.
pub fn is_instance_dir(dir: &Path) -> bool {
    dir.join("package.json").is_file() && dir.join("public").join("osler.config.json").is_file()
}

/// The name to show for a folder before anything else is known about it.
pub fn folder_name(dir: &Path) -> String {
    dir.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| dir.to_string_lossy().to_string())
}

/// Where a new instance goes when he does not pick somewhere else: a folder
/// named for what it holds, in his home directory. The dialog shows this, so
/// changing it is one glance away.
pub fn default_root(home: &Path) -> PathBuf {
    home.join("Osler Instances")
}

/// The registry file inside an app config folder. The app asks Tauri for that
/// folder and the command line works it out from the same identifier, so both
/// go through here and cannot end up reading two different lists.
pub fn registry_file_in(config_dir: &Path) -> PathBuf {
    config_dir.join("instances.json")
}

fn registry_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Could not find the app's config folder: {}", e))?;
    Ok(registry_file_in(&dir))
}

/// The repository linked to one folder, or empty when the folder is not in
/// the list or has none. Used by the health check, which needs to say whether
/// deploys can run in the repository or only on this computer.
pub fn repo_for(app: &AppHandle, path: &str) -> String {
    find_instance(&read_registry_pub(app).instances, path)
        .map(|e| e.repo.trim().to_string())
        .unwrap_or_default()
}

pub(crate) fn read_registry_pub(app: &AppHandle) -> Registry {
    match registry_path(app) {
        Ok(path) => std::fs::read_to_string(path)
            .map(|text| parse_registry(&text))
            .unwrap_or_default(),
        Err(_) => Registry::default(),
    }
}

fn write_registry(app: &AppHandle, registry: &Registry) -> Result<(), String> {
    let path = registry_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Could not create the app's config folder: {}", e))?;
    }
    let text = serde_json::to_string_pretty(registry)
        .map_err(|e| format!("Could not write the instance list: {}", e))?;
    std::fs::write(&path, text).map_err(|e| format!("Could not write the instance list: {}", e))
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// The instances in the list, with what is true about them right now.
#[tauri::command]
pub async fn instances_list(app: AppHandle) -> Result<Value, String> {
    let registry = read_registry_pub(&app);
    let rows: Vec<Value> = registry
        .instances
        .iter()
        .map(|e| {
            let dir = PathBuf::from(&e.path);
            let exists = dir.is_dir();
            let commit = crate::core_sync::instance_core_version(Some(e.path.clone()));
            json!({
                "path": e.path,
                "name": e.name,
                "addedAt": e.added_at,
                "exists": exists,
                "isInstance": exists && is_instance_dir(&dir),
                "coreVersion": commit.get("commit").cloned().unwrap_or(Value::Null),
                "repo": e.repo,
                "branch": e.branch,
            })
        })
        .collect();
    Ok(json!({ "instances": rows }))
}

/// Add a folder he picked. The folder must already be an instance.
#[tauri::command]
pub async fn instances_add(app: AppHandle, path: String) -> Result<Value, String> {
    let dir = PathBuf::from(&path);
    if !dir.is_dir() {
        return Err(format!("{} is not a folder on this computer.", path));
    }
    if !is_instance_dir(&dir) {
        return Err(format!(
            "{} does not look like an Osler instance: it needs package.json and public/osler.config.json. Add the folder that holds those.",
            path
        ));
    }
    let mut registry = read_registry_pub(&app);
    let entry = InstanceEntry {
        path: dir.to_string_lossy().to_string(),
        name: folder_name(&dir),
        added_at: now_secs(),
        ..InstanceEntry::default()
    };
    if !add_instance(&mut registry.instances, entry) {
        return Err(format!("{} is already in the list.", path));
    }
    write_registry(&app, &registry)?;
    Ok(json!({ "added": true, "path": path }))
}

/// Link an instance to the GitHub repository that holds it, or clear the link.
#[tauri::command]
pub async fn instances_set_repo(
    app: AppHandle,
    path: String,
    repo: String,
    branch: String,
) -> Result<Value, String> {
    let mut registry = read_registry_pub(&app);
    if !set_instance_repo(&mut registry.instances, &path, &repo, &branch) {
        return Err(format!(
            "{} is either not in the list or {} is not a repository in owner/name form.",
            path, repo
        ));
    }
    write_registry(&app, &registry)?;
    let saved = registry
        .instances
        .iter()
        .find(|e| same_path(&e.path, &path))
        .cloned()
        .unwrap_or_default();
    Ok(json!({
        "saved": true,
        "path": saved.path,
        "repo": saved.repo,
        "branch": saved.branch,
    }))
}

/// Where the instance at this path lives on GitHub, or empty when it is not
/// linked. The Deploy view asks for this so its repository field starts from
/// the instance instead of from whatever was typed last.
#[tauri::command]
pub async fn instances_repo(app: AppHandle, path: String) -> Result<Value, String> {
    let registry = read_registry_pub(&app);
    match find_instance(&registry.instances, &path) {
        Some(entry) => Ok(json!({ "repo": entry.repo, "branch": entry.branch })),
        None => Ok(json!({ "repo": "", "branch": "" })),
    }
}

/// Forget an instance. The folder and its files are never touched.
#[tauri::command]
pub async fn instances_remove(app: AppHandle, path: String) -> Result<Value, String> {
    let mut registry = read_registry_pub(&app);
    if !remove_instance(&mut registry.instances, &path) {
        return Err(format!("{} was not in the list.", path));
    }
    write_registry(&app, &registry)?;
    Ok(json!({ "removed": true, "path": path }))
}

/// Which linked instances are behind upstream main, asked on GitHub.
///
/// This is what the Instances list shows before anything is pressed. It reads
/// no folder beyond the commit this app last applied, writes nothing, and
/// reports nothing it could not establish: an instance with no repository
/// link, no sign-in, no network or no shared history with upstream simply has
/// no row here.
#[tauri::command]
pub async fn instances_upstream_status(app: AppHandle) -> Value {
    let registry = read_registry_pub(&app);
    let linked: Vec<InstanceEntry> = registry
        .instances
        .into_iter()
        .filter(|entry| !entry.repo.trim().is_empty())
        .collect();
    if linked.is_empty() {
        return json!({ "instances": [] });
    }
    tauri::async_runtime::spawn_blocking(move || {
        let token = crate::core_sync::saved_github_token();
        // Upstream's tip is fetched at most once for the whole list, and only
        // if some instance needs the fallback.
        let mut tip: Option<Option<String>> = None;
        let mut rows: Vec<Value> = Vec::new();
        for entry in &linked {
            let root = PathBuf::from(&entry.path);
            if !is_instance_dir(&root) {
                continue;
            }
            let branch = if entry.branch.trim().is_empty() { default_branch() } else { entry.branch.clone() };
            let behind = if entry.repo == crate::core_sync::DEFAULT_REPO {
                // The instance lives in the upstream repository itself.
                Some(0)
            } else {
                let url = crate::upstream::compare_url(
                    &entry.repo,
                    &branch,
                    crate::core_sync::DEFAULT_REPO,
                    crate::core_sync::DEFAULT_BRANCH,
                );
                match crate::core_sync::gh_get(&url, token.as_deref()) {
                    Ok((status, body)) => crate::upstream::behind_from_compare(status, &body),
                    Err(_) => None,
                }
            };
            let marker = crate::core_sync::read_core_marker(&root);
            let tip_now = if behind.is_none() {
                if tip.is_none() {
                    let fetched = crate::core_sync::fetch_latest_commit(
                        crate::core_sync::DEFAULT_REPO,
                        crate::core_sync::DEFAULT_BRANCH,
                        token.as_deref(),
                    )
                    .ok()
                    .map(|(sha, _date, _message)| sha);
                    tip = Some(fetched);
                }
                tip.clone().flatten()
            } else {
                None
            };
            if let Some((state, count)) = crate::upstream::verdict(behind, marker.as_deref(), tip_now.as_deref()) {
                rows.push(json!({
                    "path": entry.path,
                    "name": entry.name,
                    "repo": entry.repo,
                    "branch": branch,
                    "state": state,
                    "behind": count,
                }));
            }
        }
        json!({ "instances": rows })
    })
    .await
    .unwrap_or_else(|_| json!({ "instances": [] }))
}

/// What an update run would do to one instance, in one word. A blocked
/// instance is never written to, and that check comes before anything else so
/// a missing credential cannot look like "nothing to do".
///
/// A file the instance does not have yet counts as work exactly like a changed
/// one. Counting only modified files made an instance that is missing files
/// read as "current", and the run skips anything that is not "behind" - so the
/// files it was missing would never arrive.
pub fn plan_state(plan: &crate::core_sync::CoreUpdatePlan) -> &'static str {
    if plan.blocker.is_some() {
        "blocked"
    } else if plan.up_to_date || (plan.changed_count == 0 && plan.added_count == 0) {
        "current"
    } else {
        "behind"
    }
}

/// What main has for every instance in the list. Nothing is written here.
#[tauri::command]
pub async fn instances_plan_updates(
    app: AppHandle,
    repo: Option<String>,
    branch: Option<String>,
) -> Result<Value, String> {
    let registry = read_registry_pub(&app);
    let repo = repo
        .filter(|r| !r.trim().is_empty())
        .unwrap_or_else(|| crate::core_sync::DEFAULT_REPO.to_string());
    let branch = branch
        .filter(|b| !b.trim().is_empty())
        .unwrap_or_else(|| crate::core_sync::DEFAULT_BRANCH.to_string());
    let plan_repo = repo.clone();
    let plan_branch = branch.clone();
    let rows = tauri::async_runtime::spawn_blocking(move || {
        registry
            .instances
            .iter()
            .map(|entry| {
                let root = PathBuf::from(&entry.path);
                if !is_instance_dir(&root) {
                    return json!({
                        "path": entry.path,
                        "name": entry.name,
                        "state": "missing",
                        "changed": 0,
                        "added": 0,
                    });
                }
                let plan = crate::core_sync::build_plan(&root, &plan_repo, &plan_branch);
                json!({
                    "path": entry.path,
                    "name": entry.name,
                    "state": plan_state(&plan),
                    "blocker": plan.blocker,
                    "changed": plan.changed_count,
                    "added": plan.added_count,
                    "latestCommit": plan.latest_commit,
                    "instanceCommit": plan.instance_commit,
                })
            })
            .collect::<Vec<Value>>()
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(json!({ "repo": repo, "branch": branch, "instances": rows }))
}

/// Update every instance that is behind. One after another, because each one
/// downloads files and writes them; a failure on one is recorded and the rest
/// still run, so a single broken folder cannot block the others.
#[tauri::command]
pub async fn instances_update_all(
    app: AppHandle,
    repo: Option<String>,
    branch: Option<String>,
) -> Result<Value, String> {
    let registry = read_registry_pub(&app);
    let repo = repo
        .filter(|r| !r.trim().is_empty())
        .unwrap_or_else(|| crate::core_sync::DEFAULT_REPO.to_string());
    let branch = branch
        .filter(|b| !b.trim().is_empty())
        .unwrap_or_else(|| crate::core_sync::DEFAULT_BRANCH.to_string());
    let plan_repo = repo.clone();
    let plan_branch = branch.clone();
    let results = tauri::async_runtime::spawn_blocking(move || {
        let mut out: Vec<Value> = Vec::new();
        for entry in &registry.instances {
            let root = PathBuf::from(&entry.path);
            if !is_instance_dir(&root) {
                out.push(json!({
                    "path": entry.path, "name": entry.name, "state": "missing",
                    "updated": 0, "added": 0,
                }));
                continue;
            }
            let plan = crate::core_sync::build_plan(&root, &plan_repo, &plan_branch);
            let state = plan_state(&plan);
            if state != "behind" {
                out.push(json!({
                    "path": entry.path, "name": entry.name, "state": state,
                    "blocker": plan.blocker, "updated": 0, "added": 0,
                }));
                continue;
            }
            let mut noop = |_: usize, _: usize, _: &str| {};
            match crate::core_sync::apply_plan(&root, &plan, &mut noop) {
                Ok(res) => {
                    // A run that wrote some files and failed the rest is not
                    // "updated": the instance is part-way. Saying so here is
                    // what makes the toast count it as a failure instead of
                    // reporting a clean update over a half-applied one.
                    let complete = res.get("success").and_then(|v| v.as_bool()).unwrap_or(false);
                    let failed = res.get("failed").and_then(|v| v.as_u64()).unwrap_or(0);
                    let (state, error) = if complete {
                        ("updated", Value::Null)
                    } else {
                        ("failed", json!(partial_failure_sentence(failed, &res)))
                    };
                    out.push(json!({
                        "path": entry.path,
                        "name": entry.name,
                        "state": state,
                        "error": error,
                        "updated": res.get("updated").cloned().unwrap_or(json!(0)),
                        "added": res.get("added").cloned().unwrap_or(json!(0)),
                        "failed": failed,
                        "commit": plan.latest_commit,
                    }));
                }
                Err(e) => out.push(json!({
                    "path": entry.path,
                    "name": entry.name,
                    "state": "failed",
                    "error": e,
                    "updated": 0,
                    "added": 0,
                })),
            }
        }
        out
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(json!({ "repo": repo, "branch": branch, "results": results }))
}

/// The sentence a part-applied run shows in its row.
///
/// "failed" on its own gives the owner nothing to act on, so the row names how
/// many files did not land and the first reason. The marker was not moved, so
/// running the update again finishes the job rather than starting over.
pub fn partial_failure_sentence(failed: u64, result: &Value) -> String {
    let first = result
        .get("failures")
        .and_then(|f| f.as_array())
        .and_then(|a| a.first())
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let head = format!(
        "{} files could not be downloaded, so the update stopped part-way and nothing was recorded as applied. Run it again to finish.",
        failed
    );
    if first.is_empty() {
        head
    } else {
        format!("{} First: {}", head, first)
    }
}

/// The folder a new instance would be created in, for the dialog to show.
#[tauri::command]
pub async fn instances_default_root(app: AppHandle) -> Result<Value, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|e| format!("Could not find your home folder: {}", e))?;
    Ok(json!({ "path": default_root(&home).to_string_lossy() }))
}

#[cfg(test)]
mod instance_tests {
    use super::*;

    #[test]
    fn a_broken_registry_file_reads_as_an_empty_list() {
        assert!(parse_registry("").instances.is_empty());
        assert!(parse_registry("{ not json").instances.is_empty());
        assert!(parse_registry("[]").instances.is_empty());
        let good = r#"{"instances":[{"path":"C:\\Osler\\one","name":"one"}]}"#;
        assert_eq!(parse_registry(good).instances.len(), 1);
        // added_at is optional: a file written before the field existed still loads
        assert_eq!(parse_registry(good).instances[0].added_at, 0);
    }

    #[test]
    fn the_same_folder_is_never_listed_twice() {
        let mut list = Vec::new();
        let first = InstanceEntry {
            path: "C:\\Osler\\One".into(),
            name: "One".into(),
            added_at: 1,
            ..InstanceEntry::default()
        };
        assert!(add_instance(&mut list, first));
        let same = InstanceEntry {
            path: "c:/osler/one/".into(),
            name: "One".into(),
            added_at: 2,
            ..InstanceEntry::default()
        };
        assert!(!add_instance(&mut list, same));
        assert_eq!(list.len(), 1);
        let other = InstanceEntry {
            path: "C:\\Osler\\Two".into(),
            name: "Two".into(),
            added_at: 3,
            ..InstanceEntry::default()
        };
        assert!(add_instance(&mut list, other));
        assert_eq!(list.len(), 2);
    }

    #[test]
    fn removing_takes_the_matching_path_and_nothing_else() {
        let mut list = vec![
            InstanceEntry { path: "/srv/osler-a".into(), name: "a".into(), added_at: 1, ..InstanceEntry::default() },
            InstanceEntry { path: "/srv/osler-b".into(), name: "b".into(), added_at: 2, ..InstanceEntry::default() },
        ];
        assert!(remove_instance(&mut list, "/srv/osler-a/"));
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "b");
        assert!(!remove_instance(&mut list, "/srv/osler-a"));
    }

    #[test]
    fn a_folder_needs_both_instance_files_to_be_accepted() {
        let dir = std::env::temp_dir().join(format!("osler-inst-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("public")).unwrap();
        assert!(!is_instance_dir(&dir));
        std::fs::write(dir.join("package.json"), b"{}").unwrap();
        assert!(!is_instance_dir(&dir));
        std::fs::write(dir.join("public").join("osler.config.json"), b"{}").unwrap();
        assert!(is_instance_dir(&dir));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(!is_instance_dir(&dir));
    }

    fn empty_plan(blocker: Option<&str>, up_to_date: bool, changed: usize) -> crate::core_sync::CoreUpdatePlan {
        crate::core_sync::CoreUpdatePlan {
            repo: "eyad-elghareeb/osler".into(),
            branch: "main".into(),
            latest_commit: "abc".into(),
            latest_date: String::new(),
            latest_message: String::new(),
            instance_commit: None,
            up_to_date,
            can_update: blocker.is_none(),
            blocker: blocker.map(|b| b.to_string()),
            changed: Vec::new(),
            changed_count: changed,
            added_count: 0,
            protected_paths: Vec::new(),
        }
    }

    #[test]
    fn a_blocked_instance_is_never_classified_as_something_to_update() {
        // A missing credential must not look like "nothing to do", and must
        // never be classified as work the run may perform.
        assert_eq!(plan_state(&empty_plan(Some("no token"), false, 7)), "blocked");
        assert_eq!(plan_state(&empty_plan(Some("no token"), true, 0)), "blocked");
        assert_eq!(plan_state(&empty_plan(None, true, 0)), "current");
        assert_eq!(plan_state(&empty_plan(None, false, 0)), "current");
        assert_eq!(plan_state(&empty_plan(None, false, 3)), "behind");
    }

    #[test]
    fn an_instance_that_is_only_missing_files_is_behind() {
        // The bug this covers: a plan whose only work is files the instance
        // does not have yet used to read as "current", and the run skips
        // anything that is not "behind", so those files never arrived.
        let mut missing_only = empty_plan(None, false, 0);
        missing_only.added_count = 4;
        assert_eq!(plan_state(&missing_only), "behind");

        let mut nothing_to_do = empty_plan(None, false, 0);
        nothing_to_do.added_count = 0;
        assert_eq!(plan_state(&nothing_to_do), "current");

        let mut both = empty_plan(None, false, 2);
        both.added_count = 4;
        assert_eq!(plan_state(&both), "behind");
    }

    #[test]
    fn a_part_applied_run_says_how_many_files_did_not_land() {
        let result = json!({
            "success": false,
            "failed": 2,
            "failures": ["src/a.ts (GitHub's hourly limit: refused)", "src/b.ts (not attempted)"],
        });
        let sentence = partial_failure_sentence(2, &result);
        assert!(sentence.contains("2 files could not be downloaded"), "{}", sentence);
        assert!(sentence.contains("src/a.ts"), "{}", sentence);
        // With no failure list it still says something useful.
        let bare = partial_failure_sentence(3, &json!({ "success": false, "failed": 3 }));
        assert!(bare.contains("3 files could not be downloaded"), "{}", bare);
        assert!(!bare.contains("First:"), "{}", bare);
    }

    #[test]
    fn the_default_folder_is_named_for_what_it_holds() {
        let root = default_root(Path::new("C:\\Users\\eyad"));
        assert!(root.ends_with("Osler Instances"));
        assert_eq!(folder_name(&root), "Osler Instances");
    }

    #[test]
    fn an_instance_can_name_the_repository_that_holds_it() {
        let mut list = vec![
            InstanceEntry { path: "/srv/one".into(), name: "one".into(), added_at: 1, ..InstanceEntry::default() },
            InstanceEntry { path: "/srv/two".into(), name: "two".into(), added_at: 2, ..InstanceEntry::default() },
        ];
        assert!(set_instance_repo(&mut list, "/srv/two", "eyad/osler-site", "main"));
        assert_eq!(list[0].repo, "");
        assert_eq!(list[1].repo, "eyad/osler-site");
        assert_eq!(list[1].branch, "main");
        // An empty branch falls back to main rather than leaving a blank ref.
        assert!(set_instance_repo(&mut list, "/srv/two", "eyad/osler-site", ""));
        assert_eq!(list[1].branch, "main");
        // Clearing the link is allowed.
        assert!(set_instance_repo(&mut list, "/srv/two", "", ""));
        assert_eq!(list[1].repo, "");
        // A path that is not in the list changes nothing.
        assert!(!set_instance_repo(&mut list, "/srv/three", "eyad/osler-site", "main"));
    }

    #[test]
    fn a_repository_that_is_not_owner_name_is_refused() {
        let mut list = vec![InstanceEntry { path: "/srv/one".into(), name: "one".into(), added_at: 1, ..InstanceEntry::default() }];
        assert!(!set_instance_repo(&mut list, "/srv/one", "osler-site", "main"));
        assert!(!set_instance_repo(&mut list, "/srv/one", "eyad/osler-site/extra", "main"));
        assert!(!set_instance_repo(&mut list, "/srv/one", "eyad /osler-site", "main"));
        assert!(!set_instance_repo(&mut list, "/srv/one", "https://github.com/eyad/osler-site", "main"));
        assert_eq!(list[0].repo, "");
        assert!(valid_repo("eyad/osler-site"));
    }

    #[test]
    fn the_lookup_finds_an_instance_by_any_spelling_of_its_path() {
        let list = vec![InstanceEntry {
            path: "C:\\Osler\\One".into(),
            name: "one".into(),
            added_at: 1,
            repo: "eyad/osler-site".into(),
            branch: "main".into(),
        }];
        assert_eq!(
            find_instance(&list, "c:/osler/one/").map(|e| e.repo),
            Some("eyad/osler-site".to_string())
        );
        assert!(find_instance(&list, "/srv/other").is_none());
    }

    #[test]
    fn a_registry_written_before_repositories_existed_still_loads() {
        let old = r#"{"instances":[{"path":"/srv/one","name":"one","added_at":5}]}"#;
        let parsed = parse_registry(old);
        assert_eq!(parsed.instances.len(), 1);
        assert_eq!(parsed.instances[0].repo, "");
        assert_eq!(parsed.instances[0].branch, "main");
    }
}
