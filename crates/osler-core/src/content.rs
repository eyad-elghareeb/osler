// NOTE: until the extraction commits land (native-instance-manager/CRATE-SPLIT.md),
// tauri-admin/src/content.rs still holds the copy the app builds. Keep the two identical.
// This copy is the one that will survive; the app's goes away when it depends on this crate.

// content.rs — what content this instance holds, and what is wrong with it.
//
// The web admin can edit content; this app could not even say what was in an
// instance. This is the read-only half: it walks `public/osler-content`, reads
// each type's manifest, and reports the packs, their counts, their tags and the
// real problems - a manifest that is not JSON, a pack whose folder or listed
// files are missing, the same uid used twice, a pack with nothing in it.
//
// Nothing here writes. A content edit that goes wrong is the most expensive
// mistake this app could make, so browsing and checking come first and are
// useful on their own.

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub const CONTENT_DIR: &str = "public/osler-content";

/// The five content types an Osler site serves, in the order the sidebar of the
/// site shows them.
pub const TYPES: [&str; 5] = ["qbank", "flashcard", "library", "osce", "videos"];

/// One manifest as it is on disk, or the reason it could not be read.
pub enum Manifest {
    Parsed(Value),
    Broken(String),
    Missing,
}

pub fn read_manifest(root: &Path, kind: &str) -> Manifest {
    let path = root.join(CONTENT_DIR).join(kind).join("manifest.json");
    if !path.is_file() {
        return Manifest::Missing;
    }
    match std::fs::read_to_string(&path) {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(value) => Manifest::Parsed(value),
            Err(e) => Manifest::Broken(e.to_string()),
        },
        Err(e) => Manifest::Broken(e.to_string()),
    }
}

/// How many questions or items a manifest entry says it holds. The field name
/// differs by type, so all three are tried before falling back to counting the
/// entries the manifest lists inline.
pub fn count_of(item: &Value) -> u64 {
    for key in ["questionCount", "itemCount", "packCount"] {
        if let Some(n) = item.get(key).and_then(Value::as_u64) {
            if n > 0 {
                return n;
            }
        }
    }
    item.get("items").and_then(Value::as_array).map(|a| a.len() as u64).unwrap_or(0)
}

/// The uids that appear more than once across every manifest, with how many
/// times each was seen. Two packs with one uid collide in the site's index.
pub fn duplicate_uids(seen: &[(String, String)]) -> BTreeMap<String, usize> {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for (_kind, uid) in seen {
        if uid.trim().is_empty() {
            continue;
        }
        *counts.entry(uid.clone()).or_insert(0) += 1;
    }
    counts.into_iter().filter(|(_, n)| *n > 1).collect()
}

/// The files a pack lists that are not in its folder.
pub fn missing_listed(listed: &[String], exists: impl Fn(&str) -> bool) -> Vec<String> {
    listed.iter().filter(|f| !f.trim().is_empty() && !exists(f)).cloned().collect()
}

/// The whole report: every type, its packs, and the problems found on the way.
pub fn report(root: &Path) -> Value {
    let mut types = Vec::new();
    let mut problems = Vec::new();
    let mut seen_uids: Vec<(String, String)> = Vec::new();
    let mut total_packs = 0u64;
    let mut total_items = 0u64;

    for kind in TYPES {
        let manifest = read_manifest(root, kind);
        let mut packs = Vec::new();
        match manifest {
            Manifest::Missing => {
                types.push(json!({ "type": kind, "present": false, "packs": [], "items": 0 }));
                continue;
            }
            Manifest::Broken(why) => {
                problems.push(json!({
                    "kind": "bad-manifest",
                    "where": format!("{}/{}/manifest.json", CONTENT_DIR, kind),
                    "detail": why,
                }));
                types.push(json!({ "type": kind, "present": true, "packs": [], "items": 0 }));
                continue;
            }
            Manifest::Parsed(value) => {
                let entries = value.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
                let mut items_here = 0u64;
                for entry in entries {
                    let uid = entry.get("uid").and_then(Value::as_str).unwrap_or("").to_string();
                    let title = entry.get("title").and_then(Value::as_str).unwrap_or("").to_string();
                    let rel = entry.get("path").and_then(Value::as_str).unwrap_or("").to_string();
                    let count = count_of(&entry);
                    let tags: Vec<String> = entry
                        .get("tags")
                        .and_then(Value::as_array)
                        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                        .unwrap_or_default();
                    let listed: Vec<String> = entry
                        .get("files")
                        .and_then(Value::as_array)
                        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                        .unwrap_or_default();

                    let pack_dir: PathBuf = root.join(CONTENT_DIR).join(kind).join(rel.trim_end_matches('/'));
                    let folder_exists = pack_dir.is_dir();
                    let missing = if folder_exists {
                        missing_listed(&listed, |f| pack_dir.join(f).is_file())
                    } else {
                        listed.clone()
                    };
                    let modified = std::fs::metadata(&pack_dir)
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_secs())
                        .unwrap_or(0);

                    if !uid.is_empty() {
                        seen_uids.push((kind.to_string(), uid.clone()));
                    }
                    if !folder_exists {
                        problems.push(json!({
                            "kind": "missing-pack",
                            "where": format!("{}/{}/{}", CONTENT_DIR, kind, rel),
                            "detail": title,
                        }));
                    } else if !missing.is_empty() {
                        problems.push(json!({
                            "kind": "missing-file",
                            "where": format!("{}/{}/{}", CONTENT_DIR, kind, rel),
                            "detail": missing.join(", "),
                        }));
                    }
                    if count == 0 {
                        problems.push(json!({
                            "kind": "empty-pack",
                            "where": format!("{}/{}/{}", CONTENT_DIR, kind, rel),
                            "detail": title,
                        }));
                    }

                    items_here += count;
                    packs.push(json!({
                        "uid": uid,
                        "title": title,
                        "path": rel,
                        "count": count,
                        "tags": tags,
                        "modified": modified,
                        "missing": missing,
                    }));
                }
                total_packs += packs.len() as u64;
                total_items += items_here;
                types.push(json!({
                    "type": kind,
                    "present": true,
                    "packs": packs,
                    "items": items_here,
                }));
            }
        }
    }

    for (uid, times) in duplicate_uids(&seen_uids) {
        // The count travels as a number and the view says it in the user's own
        // language. Building the sentence here would put English inside the
        // Arabic UI, which is the one thing every other view avoids.
        problems.push(json!({
            "kind": "duplicate-uid",
            "where": uid,
            "count": times,
        }));
    }

    json!({
        "root": root.to_string_lossy(),
        "contentDir": CONTENT_DIR,
        "types": types,
        "problems": problems,
        "packs": total_packs,
        "items": total_items,
    })
}

#[cfg(test)]
mod tests {
    use super::{count_of, duplicate_uids, missing_listed};
    use serde_json::json;

    #[test]
    fn a_count_is_read_from_whichever_field_the_type_uses() {
        assert_eq!(count_of(&json!({ "questionCount": 8 })), 8);
        assert_eq!(count_of(&json!({ "itemCount": 3 })), 3);
        assert_eq!(count_of(&json!({ "questionCount": 0, "items": [1, 2] })), 2);
        assert_eq!(count_of(&json!({})), 0);
    }

    #[test]
    fn the_same_uid_twice_is_reported_once_with_its_count() {
        let seen = vec![
            ("qbank".to_string(), "quiz-a".to_string()),
            ("qbank".to_string(), "quiz-b".to_string()),
            ("library".to_string(), "quiz-a".to_string()),
            ("library".to_string(), "".to_string()),
        ];
        let dupes = duplicate_uids(&seen);
        assert_eq!(dupes.len(), 1);
        assert_eq!(dupes.get("quiz-a"), Some(&2));
        assert!(!dupes.contains_key("quiz-b"));
    }

    #[test]
    fn a_listed_file_that_is_not_there_is_named() {
        let listed = vec!["questions.json".to_string(), "cover.png".to_string()];
        let missing = missing_listed(&listed, |f| f == "questions.json");
        assert_eq!(missing, vec!["cover.png".to_string()]);
    }

    #[test]
    fn nothing_missing_means_nothing_reported() {
        let listed = vec!["questions.json".to_string()];
        assert!(missing_listed(&listed, |_| true).is_empty());
    }
}
