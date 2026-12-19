// instances.rs — the list of Osler instances this computer has.
//
// Copied from the Tauri app's `instances.rs`, which was removed in 0.6.0, with
// two changes: the Tauri commands became plain functions that take a `Ctx`, and
// the registry lives wherever `Platform::config_dir` says. Keep the legacy
// JSON shape, but require an unambiguous, readable file before acting on it.
//
// `core_version` is the commit recorded in the instance's `.osler-core.json`,
// which is the marker the updater writes when it lands a set of files. Absent
// marker, absent version: an instance that never received an update has none,
// and `None` is the honest answer rather than an empty string.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use crate::ctx::Ctx;
use crate::error::OslerError;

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
    pub instances: Vec<InstanceEntry>,
}

/// Strict parsing for operations that depend on the instance identity.
/// A malformed file remains on disk for the user to recover, untouched.
pub fn parse_registry(text: &str) -> Result<Registry, OslerError> {
    let registry: Registry = serde_json::from_str(text).map_err(|e| {
        OslerError::new("registry-invalid", format!("instances.json is not valid. It was not changed: {e}"))
    })?;
    if registry.instances.len() > 2_000 {
        return Err(OslerError::new("registry-invalid", "instances.json contains too many records. It was not changed."));
    }
    let mut paths = HashSet::new();
    for entry in &registry.instances {
        if !Path::new(&entry.path).is_absolute() {
            return Err(OslerError::new("registry-invalid", "instances.json contains a path that is not absolute. It was not changed."));
        }
        if !paths.insert(path_identity(&entry.path)) {
            return Err(OslerError::new("registry-duplicate", "Two instance entries point at the same folder. Reconcile instances.json before continuing; it was not changed."));
        }
    }
    Ok(registry)
}

fn path_identity(path: &str) -> String {
    let canonical = Path::new(path).canonicalize().ok();
    let path = canonical.as_deref().and_then(Path::to_str).unwrap_or(path);
    let windows_path = cfg!(windows) || path.as_bytes().get(1) == Some(&b':');
    if windows_path {
        let spelling = path.replace('\\', "/");
        let spelling = spelling.strip_prefix("//?/UNC/")
            .map(|s| format!("//{s}"))
            .unwrap_or_else(|| spelling.strip_prefix("//?/").unwrap_or(&spelling).to_owned());
        spelling.trim_end_matches('/').to_lowercase()
    } else {
        path.trim_end_matches('/').to_owned()
    }
}

/// Use physical identity for existing folders (including aliases), with a
/// platform-aware spelling fallback so a deleted entry can still be removed.
pub fn same_path(a: &str, b: &str) -> bool {
    path_identity(a) == path_identity(b)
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

/// Where a new instance goes when the owner does not pick somewhere else.
pub fn default_root(home: &Path) -> PathBuf {
    home.join("Osler Instances")
}

/// The registry file inside a config folder.
pub fn registry_file_in(config_dir: &Path) -> PathBuf {
    config_dir.join("instances.json")
}

/// One row as the Instances screen shows it.
#[derive(Debug, Clone, PartialEq)]
pub struct InstanceRow {
    pub path: String,
    pub name: String,
    pub added_at: u64,
    pub exists: bool,
    pub is_instance: bool,
    /// Arrives with the updater; `None` until then.
    pub core_version: Option<String>,
    pub repo: String,
    pub branch: String,
}

const MAX_REGISTRY_BYTES: u64 = 1_048_576;

fn registry_error(err: io::Error) -> OslerError {
    OslerError::new("registry-file", format!("Could not access instances.json. It was not changed: {err}"))
}

pub fn registry_at(path: &Path) -> Result<Registry, OslerError> {
    if !crate::local_file::regular_or_missing(path).map_err(registry_error)? {
        return Ok(Registry::default());
    }
    let mut text = String::new();
    fs::File::open(path).map_err(registry_error)?.take(MAX_REGISTRY_BYTES + 1)
        .read_to_string(&mut text).map_err(registry_error)?;
    if text.len() as u64 > MAX_REGISTRY_BYTES {
        return Err(OslerError::new("registry-invalid", "instances.json is too large. It was not changed."));
    }
    parse_registry(&text)
}

pub fn registry(ctx: &Ctx) -> Result<Registry, OslerError> {
    registry_at(&registry_file_in(&ctx.platform().config_dir()))
}

fn lock_registry(ctx: &Ctx) -> Result<fs::File, OslerError> {
    let dir = ctx.platform().config_dir();
    fs::create_dir_all(&dir).map_err(registry_error)?;
    crate::local_file::lock(&registry_file_in(&dir)).map_err(registry_error)
}

fn write_registry(ctx: &Ctx, registry: &Registry) -> Result<(), OslerError> {
    let text = serde_json::to_string_pretty(registry).map_err(|e| {
        OslerError::new("registry-write", format!("Could not write the instance list: {e}"))
    })?;
    if text.len() as u64 > MAX_REGISTRY_BYTES || registry.instances.len() > 2_000 {
        return Err(OslerError::new("registry-write", "The instance list has reached its size limit."));
    }
    crate::local_file::replace(&registry_file_in(&ctx.platform().config_dir()), &text).map_err(registry_error)
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Every instance in the list, with what is true about it right now. Read-only:
/// it stats each folder and writes nothing.
/// The commit an instance last received, from `.osler-core.json` at its root.
pub fn read_core_marker(root: &Path) -> Option<String> {
    let text = std::fs::read_to_string(root.join(".osler-core.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    value
        .get("commit")
        .and_then(|commit| commit.as_str())
        .map(|commit| commit.to_string())
}

pub fn list_checked(ctx: &Ctx) -> Result<Vec<InstanceRow>, OslerError> {
    Ok(registry(ctx)?
        .instances
        .into_iter()
        .map(|e| {
            let dir = PathBuf::from(&e.path);
            let exists = dir.is_dir();
            InstanceRow {
                path: e.path,
                name: e.name,
                added_at: e.added_at,
                exists,
                is_instance: exists && is_instance_dir(&dir),
                core_version: read_core_marker(&dir),
                repo: e.repo,
                branch: e.branch,
            }
        })
        .collect())
}

pub fn list(ctx: &Ctx) -> Vec<InstanceRow> {
    list_checked(ctx).unwrap_or_default()
}

/// Add a folder the owner picked. The folder must already be an instance.
pub fn add(ctx: &Ctx, path: &str) -> Result<InstanceEntry, OslerError> {
    let dir = PathBuf::from(path);
    if !dir.is_absolute() || !dir.is_dir() {
        return Err(OslerError::new(
            "instance-not-folder",
            format!("{path} is not a folder on this computer."),
        ));
    }
    if !is_instance_dir(&dir) {
        return Err(OslerError::new(
            "instance-not-an-instance",
            format!(
                "{path} does not look like an Osler instance: it needs package.json and public/osler.config.json. Add the folder that holds those."
            ),
        ));
    }
    let _held = lock_registry(ctx)?;
    let mut registry = registry(ctx)?;
    let entry = InstanceEntry {
        path: dir.to_string_lossy().to_string(),
        name: folder_name(&dir),
        added_at: now_secs(),
        ..InstanceEntry::default()
    };
    if !add_instance(&mut registry.instances, entry.clone()) {
        return Err(OslerError::new(
            "instance-duplicate",
            format!("{path} is already in the list."),
        ));
    }
    write_registry(ctx, &registry)?;
    Ok(entry)
}

/// Forget an instance. The folder and its files are never touched.
pub fn remove(ctx: &Ctx, path: &str) -> Result<(), OslerError> {
    let _held = lock_registry(ctx)?;
    let mut registry = registry(ctx)?;
    if !remove_instance(&mut registry.instances, path) {
        return Err(OslerError::new(
            "instance-missing",
            format!("{path} was not in the list."),
        ));
    }
    write_registry(ctx, &registry)
}

/// Link an instance to the repository that holds it, or clear the link.
pub fn set_repo(ctx: &Ctx, path: &str, repo: &str, branch: &str) -> Result<InstanceEntry, OslerError> {
    let _held = lock_registry(ctx)?;
    let mut registry = registry(ctx)?;
    if !set_instance_repo(&mut registry.instances, path, repo, branch) {
        return Err(OslerError::new(
            "instance-repo-refused",
            format!("{path} is either not in the list or {repo} is not a repository in owner/name form."),
        ));
    }
    write_registry(ctx, &registry)?;
    Ok(find_instance(&registry.instances, path).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::noop_sink;
    use crate::platform::{OpenMode, Platform};
    use std::sync::Arc;

    struct TempPlatform {
        dir: PathBuf,
    }

    impl Platform for TempPlatform {
        fn config_dir(&self) -> PathBuf {
            self.dir.clone()
        }
        fn resource_dir(&self) -> Option<PathBuf> {
            None
        }
        fn open_url(&self, _url: &str) -> Result<(), String> {
            Ok(())
        }
        fn open_path(&self, _path: &Path, _mode: OpenMode) -> Result<(), String> {
            Ok(())
        }
    }

    fn scratch(name: &str) -> (PathBuf, Ctx) {
        let dir = std::env::temp_dir().join(format!("osler-core-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = Ctx::new(Arc::new(TempPlatform { dir: dir.clone() }), noop_sink());
        (dir, ctx)
    }

    fn make_instance(root: &Path, name: &str) -> PathBuf {
        let dir = root.join(name);
        std::fs::create_dir_all(dir.join("public")).unwrap();
        std::fs::write(dir.join("package.json"), "{}").unwrap();
        std::fs::write(dir.join("public").join("osler.config.json"), "{}").unwrap();
        dir
    }

    #[test]
    fn a_registry_file_is_read_and_written_in_the_shape_the_app_uses() {
        let (root, _) = scratch("json-shape");
        let text = serde_json::json!({"instances":[{"path":root,"name":"a","added_at":7,"repo":"me/a","branch":"dev"}]}).to_string();
        let registry = parse_registry(&text).unwrap();
        assert_eq!(registry.instances.len(), 1);
        assert_eq!(registry.instances[0].repo, "me/a");
        assert_eq!(registry.instances[0].branch, "dev");
        let again = serde_json::to_string(&registry).unwrap();
        assert!(again.contains("\"added_at\":7"));
    }

    #[test]
    fn a_broken_registry_refuses_instead_of_becoming_an_empty_list() {
        assert!(parse_registry("{ not json").is_err());
        assert!(parse_registry("").is_err());
    }

    #[test]
    fn a_mutation_never_overwrites_a_corrupt_registry() {
        let (root, ctx) = scratch("corrupt");
        let file = registry_file_in(&root);
        fs::write(&file, "{ truncated").unwrap();
        let dir = make_instance(&root, "school");
        assert!(add(&ctx, &dir.to_string_lossy()).is_err());
        assert!(list_checked(&ctx).is_err());
        assert_eq!(fs::read_to_string(file).unwrap(), "{ truncated");
    }

    #[cfg(unix)]
    #[test]
    fn aliases_of_an_existing_folder_cannot_register_as_different_instances() {
        let (root, ctx) = scratch("physical-duplicate");
        let original = make_instance(&root, "school");
        let alias = root.join("also-school");
        std::os::unix::fs::symlink(&original, &alias).unwrap();
        add(&ctx, &original.to_string_lossy()).unwrap();
        assert_eq!(add(&ctx, &alias.to_string_lossy()).unwrap_err().code, "instance-duplicate");
        let mut written = registry(&ctx).unwrap();
        written.instances.push(InstanceEntry { path: alias.to_string_lossy().into_owned(), ..InstanceEntry::default() });
        fs::write(registry_file_in(&root), serde_json::to_string(&written).unwrap()).unwrap();
        assert_eq!(list_checked(&ctx).unwrap_err().code, "registry-duplicate");
    }

    #[test]
    fn a_locked_registry_does_not_lose_another_processs_change() {
        let (root, ctx) = scratch("held-lock");
        let dir = make_instance(&root, "school");
        let held = lock_registry(&ctx).unwrap();
        assert!(add(&ctx, &dir.to_string_lossy()).is_err());
        assert!(!registry_file_in(&root).exists());
        drop(held);
        assert!(add(&ctx, &dir.to_string_lossy()).is_ok());
    }

    #[test]
    fn paths_match_across_case_and_slashes() {
        assert!(same_path("C:\\Osler\\School", "c:/osler/school/"));
        assert!(!same_path("/srv/a", "/srv/b"));
    }

    #[test]
    fn a_repository_is_owner_slash_name_only() {
        assert!(valid_repo("eyad-elghareeb/osler"));
        assert!(!valid_repo("osler"));
        assert!(!valid_repo("a/b/c"));
        assert!(!valid_repo("/osler"));
    }

    #[test]
    fn only_a_real_instance_folder_counts() {
        let (root, _ctx) = scratch("isinstance");
        let good = make_instance(&root, "school");
        assert!(is_instance_dir(&good));
        let bad = root.join("just-source");
        std::fs::create_dir_all(&bad).unwrap();
        std::fs::write(bad.join("package.json"), "{}").unwrap();
        assert!(!is_instance_dir(&bad));
        assert_eq!(folder_name(&good), "school");
    }

    #[test]
    fn an_instance_is_added_listed_and_forgotten() {
        let (root, ctx) = scratch("addlist");
        let dir = make_instance(&root, "school");
        let path = dir.to_string_lossy().to_string();

        let entry = add(&ctx, &path).unwrap();
        assert_eq!(entry.name, "school");

        let rows = list(&ctx);
        assert_eq!(rows.len(), 1);
        assert!(rows[0].exists && rows[0].is_instance);
        assert_eq!(rows[0].branch, "main");
        assert!(rows[0].core_version.is_none());

        remove(&ctx, &path).unwrap();
        assert!(list(&ctx).is_empty());
    }

    #[test]
    fn adding_something_that_is_not_an_instance_is_refused_with_the_apps_sentence() {
        let (root, ctx) = scratch("refuse");
        let plain = root.join("plain");
        std::fs::create_dir_all(&plain).unwrap();
        let err = add(&ctx, &plain.to_string_lossy()).unwrap_err();
        assert_eq!(err.code, "instance-not-an-instance");
        assert!(err.message.contains("does not look like an Osler instance"));

        let err = add(&ctx, "/definitely/not/here").unwrap_err();
        assert_eq!(err.code, "instance-not-folder");
    }

    #[test]
    fn the_same_folder_cannot_be_added_twice() {
        let (root, ctx) = scratch("dupe");
        let dir = make_instance(&root, "school");
        let path = dir.to_string_lossy().to_string();
        add(&ctx, &path).unwrap();
        let err = add(&ctx, &path).unwrap_err();
        assert_eq!(err.code, "instance-duplicate");
    }

    #[test]
    fn a_repository_can_be_linked_and_cleared() {
        let (root, ctx) = scratch("repo");
        let dir = make_instance(&root, "school");
        let path = dir.to_string_lossy().to_string();
        add(&ctx, &path).unwrap();

        let saved = set_repo(&ctx, &path, "me/school", "").unwrap();
        assert_eq!(saved.repo, "me/school");
        assert_eq!(saved.branch, "main");

        let cleared = set_repo(&ctx, &path, "", "main").unwrap();
        assert_eq!(cleared.repo, "");

        let refused = set_repo(&ctx, &path, "not-a-repo", "main").unwrap_err();
        assert_eq!(refused.code, "instance-repo-refused");
    }
}
