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

fn registry_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Could not find the app's config folder: {}", e))?;
    Ok(dir.join("instances.json"))
}

fn read_registry(app: &AppHandle) -> Registry {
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
    let registry = read_registry(&app);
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
    let mut registry = read_registry(&app);
    let entry = InstanceEntry {
        path: dir.to_string_lossy().to_string(),
        name: folder_name(&dir),
        added_at: now_secs(),
    };
    if !add_instance(&mut registry.instances, entry) {
        return Err(format!("{} is already in the list.", path));
    }
    write_registry(&app, &registry)?;
    Ok(json!({ "added": true, "path": path }))
}

/// Forget an instance. The folder and its files are never touched.
#[tauri::command]
pub async fn instances_remove(app: AppHandle, path: String) -> Result<Value, String> {
    let mut registry = read_registry(&app);
    if !remove_instance(&mut registry.instances, &path) {
        return Err(format!("{} was not in the list.", path));
    }
    write_registry(&app, &registry)?;
    Ok(json!({ "removed": true, "path": path }))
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
        };
        assert!(add_instance(&mut list, first));
        let same = InstanceEntry {
            path: "c:/osler/one/".into(),
            name: "One".into(),
            added_at: 2,
        };
        assert!(!add_instance(&mut list, same));
        assert_eq!(list.len(), 1);
        let other = InstanceEntry {
            path: "C:\\Osler\\Two".into(),
            name: "Two".into(),
            added_at: 3,
        };
        assert!(add_instance(&mut list, other));
        assert_eq!(list.len(), 2);
    }

    #[test]
    fn removing_takes_the_matching_path_and_nothing_else() {
        let mut list = vec![
            InstanceEntry { path: "/srv/osler-a".into(), name: "a".into(), added_at: 1 },
            InstanceEntry { path: "/srv/osler-b".into(), name: "b".into(), added_at: 2 },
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

    #[test]
    fn the_default_folder_is_named_for_what_it_holds() {
        let root = default_root(Path::new("C:\\Users\\eyad"));
        assert!(root.ends_with("Osler Instances"));
        assert_eq!(folder_name(&root), "Osler Instances");
    }
}
