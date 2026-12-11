// app_update.rs — is there a newer Osler Instance Manager than this one?
//
// This is deliberately check-and-notify, not an in-place updater. Tauri's own
// updater needs a signing keypair, the private half kept forever, and a public
// latest.json the app can reach; losing that key would strand every installed
// copy. Instead this asks GitHub for the newest published `admin-v*` release,
// compares it with the version this build reports, and hands the window the
// version, its date and the release page. It downloads nothing and installs
// nothing, so nothing here can break an installation or claim it updated.
//
// The repository is the project this app was built from (`DEFAULT_REPO`), not
// whatever instance happens to be open: releases of the admin app live there.

use crate::core_sync::DEFAULT_REPO;
use crate::github;
use serde_json::{json, Value};

pub const ADMIN_TAG_PREFIX: &str = "admin-v";

/// The version a release tag names: `admin-v0.4.4` -> `0.4.4`.
/// Anything that is not an admin release tag has no version here.
pub fn version_from_tag(tag: &str) -> Option<String> {
    let rest = tag.trim().strip_prefix(ADMIN_TAG_PREFIX)?;
    let cleaned = rest.trim();
    if cleaned.is_empty() || !cleaned.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) {
        return None;
    }
    Some(cleaned.to_string())
}

/// The numeric parts of a version, so `0.4.10` is newer than `0.4.4` and a
/// missing part counts as zero. Anything that is not a number stops the parse,
/// which keeps a stray suffix from being read as a bigger version.
fn version_parts(version: &str) -> Vec<u64> {
    let mut out = Vec::new();
    for piece in version.trim().trim_start_matches('v').split('.') {
        let digits: String = piece.chars().take_while(|c| c.is_ascii_digit()).collect();
        if digits.is_empty() {
            break;
        }
        match digits.parse::<u64>() {
            Ok(n) => out.push(n),
            Err(_) => break,
        }
    }
    out
}

/// Is `latest` a later release than `current`?
pub fn is_newer(latest: &str, current: &str) -> bool {
    let a = version_parts(latest);
    let b = version_parts(current);
    if a.is_empty() || b.is_empty() {
        return false;
    }
    let len = a.len().max(b.len());
    for i in 0..len {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        if x != y {
            return x > y;
        }
    }
    false
}

/// The newest published admin release out of a releases list: the highest
/// version, not merely the first entry, so a hotfix published out of order
/// still wins. Drafts and prereleases are skipped: he should never be pointed
/// at something that is not finished.
pub fn newest_release(releases: &Value) -> Option<Value> {
    let list = releases.as_array()?;
    let mut best: Option<(Vec<u64>, Value)> = None;
    for release in list {
        if release.get("draft").and_then(Value::as_bool).unwrap_or(false)
            || release.get("prerelease").and_then(Value::as_bool).unwrap_or(false)
        {
            continue;
        }
        let tag = release.get("tag_name").and_then(Value::as_str).unwrap_or("");
        let version = match version_from_tag(tag) {
            Some(v) => v,
            None => continue,
        };
        let parts = version_parts(&version);
        if parts.is_empty() {
            continue;
        }
        let better = match &best {
            None => true,
            Some((seen, _)) => parts > *seen,
        };
        if better {
            best = Some((
                parts,
                json!({
                    "version": version,
                    "tag": tag,
                    "published": release.get("published_at").and_then(Value::as_str).unwrap_or(""),
                    "url": release.get("html_url").and_then(Value::as_str).unwrap_or(""),
                }),
            ));
        }
    }
    best.map(|(_, value)| value)
}

/// What the window shows, worked out from a releases list and this build's
/// version. Pure, so the shape can be tested without the network.
pub fn describe(releases: &Value, current: &str) -> Value {
    match newest_release(releases) {
        Some(newest) => {
            let version = newest.get("version").and_then(Value::as_str).unwrap_or("");
            json!({
                "checked": true,
                "current": current,
                "repo": DEFAULT_REPO,
                "latest": version,
                "published": newest.get("published").cloned().unwrap_or(Value::String(String::new())),
                "url": newest.get("url").cloned().unwrap_or(Value::String(String::new())),
                "newer": is_newer(version, current),
            })
        }
        None => json!({
            "checked": true,
            "current": current,
            "repo": DEFAULT_REPO,
            "latest": "",
            "newer": false,
            "none": true,
        }),
    }
}

/// Ask GitHub. A signed-in window asks with its own token, which is the only
/// way a private repository answers; a signed-out window still gets an answer
/// for a public one.
pub fn fetch(current: &str, token: Option<&str>) -> Result<Value, String> {
    let url = format!(
        "{}/repos/{}/releases?per_page=30",
        github::API_BASE,
        DEFAULT_REPO
    );
    let releases = github::get_json_optional_token(&url, token).map_err(|e| {
        format!(
            "Could not ask GitHub for the newest release: {}. Sign in from the GitHub view and try again.",
            e
        )
    })?;
    Ok(describe(&releases, current))
}

#[cfg(test)]
mod tests {
    use super::{describe, is_newer, newest_release, version_from_tag};
    use serde_json::json;

    #[test]
    fn an_admin_tag_names_a_version() {
        assert_eq!(version_from_tag("admin-v0.4.4").as_deref(), Some("0.4.4"));
        assert_eq!(version_from_tag("v0.3.0"), None);
        assert_eq!(version_from_tag("admin-v"), None);
        assert_eq!(version_from_tag("admin-vnext"), None);
    }

    #[test]
    fn the_number_after_the_dot_is_a_number() {
        assert!(is_newer("0.4.10", "0.4.4"));
        assert!(!is_newer("0.4.4", "0.4.10"));
        assert!(is_newer("0.5.0", "0.4.9"));
        assert!(is_newer("1.0.0", "0.9.9"));
        assert!(!is_newer("0.4.4", "0.4.4"));
        assert!(!is_newer("0.4.3", "0.4.4"));
        assert!(is_newer("0.4.4.1", "0.4.4"));
        assert!(is_newer("0.4", "0.3.9"));
        assert!(!is_newer("", "0.4.4"));
        assert!(!is_newer("nightly", "0.4.4"));
    }

    #[test]
    fn the_highest_published_admin_release_wins() {
        let releases = json!([
            { "tag_name": "v0.3.0", "draft": false, "prerelease": false, "html_url": "u-old" },
            { "tag_name": "admin-v0.4.9", "draft": true, "prerelease": false, "html_url": "u-draft" },
            { "tag_name": "admin-v0.5.0", "draft": false, "prerelease": true, "html_url": "u-pre" },
            { "tag_name": "admin-v0.4.4", "draft": false, "prerelease": false, "published_at": "2026-12-11T05:00:00Z", "html_url": "u-44" },
            { "tag_name": "admin-v0.4.3", "draft": false, "prerelease": false, "published_at": "2026-12-10T05:00:00Z", "html_url": "u-43" }
        ]);
        let newest = newest_release(&releases).expect("a release");
        assert_eq!(newest["version"], json!("0.4.4"));
        assert_eq!(newest["url"], json!("u-44"));
    }

    #[test]
    fn a_newer_release_is_reported_with_its_date_and_page() {
        let releases = json!([
            { "tag_name": "admin-v0.4.5", "draft": false, "prerelease": false, "published_at": "2026-12-12T09:00:00Z", "html_url": "https://example/rel" }
        ]);
        let out = describe(&releases, "0.4.4");
        assert_eq!(out["newer"], json!(true));
        assert_eq!(out["latest"], json!("0.4.5"));
        assert_eq!(out["published"], json!("2026-12-12T09:00:00Z"));
        assert_eq!(out["url"], json!("https://example/rel"));
        assert_eq!(out["current"], json!("0.4.4"));
    }

    #[test]
    fn the_same_version_is_not_an_update() {
        let releases = json!([
            { "tag_name": "admin-v0.4.4", "draft": false, "prerelease": false, "html_url": "u" }
        ]);
        let out = describe(&releases, "0.4.4");
        assert_eq!(out["newer"], json!(false));
    }

    #[test]
    fn no_admin_release_at_all_says_so_instead_of_offering_a_download() {
        let out = describe(&json!([]), "0.4.4");
        assert_eq!(out["newer"], json!(false));
        assert_eq!(out["none"], json!(true));
        assert_eq!(out["latest"], json!(""));
    }
}
