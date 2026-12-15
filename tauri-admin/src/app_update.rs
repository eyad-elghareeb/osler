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
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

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
            let assets = release
                .get("assets")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(|asset| {
                            let name = asset.get("name").and_then(Value::as_str)?;
                            Some(json!({
                                "name": name,
                                "url": asset.get("browser_download_url").and_then(Value::as_str).unwrap_or(""),
                                "size": asset.get("size").and_then(Value::as_u64).unwrap_or(0),
                                "id": asset.get("id").and_then(Value::as_u64).unwrap_or(0),
                                "digest": asset.get("digest").and_then(Value::as_str).unwrap_or(""),
                            }))
                        })
                        .collect::<Vec<Value>>()
                })
                .unwrap_or_default();
            best = Some((
                parts,
                json!({
                    "version": version,
                    "tag": tag,
                    "published": release.get("published_at").and_then(Value::as_str).unwrap_or(""),
                    "url": release.get("html_url").and_then(Value::as_str).unwrap_or(""),
                    "assets": assets,
                }),
            ));
        }
    }
    best.map(|(_, value)| value)
}

/// Which platform this build runs on, in the words the release assets use.
pub fn current_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

/// What kind of thing an asset is, which decides what "one click" can mean:
/// an installer runs, an AppImage runs from where it lands, a package needs the
/// system's package manager, and an archive has to be unpacked by hand.
pub fn asset_kind(name: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".exe") || lower.ends_with(".msi") {
        "installer"
    } else if lower.ends_with(".appimage") {
        "appimage"
    } else if lower.ends_with(".deb") || lower.ends_with(".rpm") {
        "package"
    } else {
        "archive"
    }
}

/// The asset a one-click update should use on `platform`, chosen out of the
/// release's own asset list - never a filename built from a pattern, because a
/// release that renames an asset must not turn into a broken download.
///
/// Windows: the x64 setup .exe, then any .msi. Linux: the AppImage, then a
/// .deb, then a .rpm. macOS: a .dmg if one is ever published, otherwise the
/// portable archive - there is no signed .app today and this does not pretend
/// there is.
pub fn pick_asset(assets: &Value, platform: &str) -> Option<Value> {
    let list = assets.as_array()?;
    let named: Vec<(&str, &Value)> = list
        .iter()
        .filter_map(|a| a.get("name").and_then(Value::as_str).map(|n| (n, a)))
        .collect();
    // A `.sig` asset sits next to its installer and its name CONTAINS the
    // installer's ("...x64-setup.exe.sig" contains "x64-setup.exe"), so the
    // contains() matcher below would pick the signature file as the installer
    // the moment one is published. Signature files are never installers.
    let is_signature = |name: &str| {
        name.to_ascii_lowercase()
            .ends_with(crate::update_signature::SIGNATURE_SUFFIX)
    };
    let shape = |name: &str, asset: &Value| {
        json!({
            "name": name,
            "url": asset.get("browser_download_url").and_then(Value::as_str).unwrap_or(""),
            "size": asset.get("size").and_then(Value::as_u64).unwrap_or(0),
            "id": asset.get("id").and_then(Value::as_u64).unwrap_or(0),
            "digest": asset.get("digest").and_then(Value::as_str).unwrap_or(""),
        })
    };
    let wanted: &[&str] = match platform {
        "windows" => &["x64-setup.exe", ".msi", ".exe"],
        "linux" => &[".appimage", ".deb", ".rpm"],
        _ => &[".dmg", "macos-portable.tar.gz", "macos"],
    };
    for want in wanted {
        if let Some((name, asset)) = named
            .iter()
            .filter(|(name, _)| !is_signature(name))
            .find(|(name, _)| name.to_ascii_lowercase().contains(want))
        {
            // The detached signature published next to this asset, if any:
            // carried along so download_verified can fetch and check it,
            // never itself a candidate for the download.
            let sig_name = format!("{name}{}", crate::update_signature::SIGNATURE_SUFFIX);
            let signature = named
                .iter()
                .find(|(n, _)| n.eq_ignore_ascii_case(&sig_name))
                .map(|(n, a)| shape(n, a))
                .unwrap_or(Value::Null);
            let mut picked = shape(name, asset);
            picked["kind"] = json!(asset_kind(name));
            picked["signature"] = signature;
            return Some(picked);
        }
    }
    None
}

/// What the window shows, worked out from a releases list and this build's
/// version. Pure, so the shape can be tested without the network.
pub fn describe(releases: &Value, current: &str) -> Value {
    match newest_release(releases) {
        Some(newest) => {
            let version = newest.get("version").and_then(Value::as_str).unwrap_or("");
            let assets = newest.get("assets").cloned().unwrap_or(json!([]));
            let platform = current_platform();
            json!({
                "checked": true,
                "current": current,
                "repo": DEFAULT_REPO,
                "latest": version,
                "published": newest.get("published").cloned().unwrap_or(Value::String(String::new())),
                "url": newest.get("url").cloned().unwrap_or(Value::String(String::new())),
                "newer": is_newer(version, current),
                "platform": platform,
                // The one asset this platform would use, or nothing: the card
                // says "no build for this platform" rather than guessing.
                "picked": pick_asset(&assets, platform).unwrap_or(Value::Null),
                "assets": assets,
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

/// The digest GitHub publishes for an asset, as lowercase hex, or `None` when
/// it publishes none. An asset without one cannot be checked, and a file that
/// cannot be checked is never run.
pub fn asset_sha256(asset: &Value) -> Option<String> {
    let digest = asset.get("digest").and_then(Value::as_str)?.trim();
    let hex = digest.strip_prefix("sha256:")?;
    if hex.len() != 64 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(hex.to_ascii_lowercase())
}

/// Whether what arrived is the file GitHub described. Every refusal is a code
/// the window translates; nothing is moved and nothing is opened on any of
/// them. The caller deletes the temporary file.
pub fn verify_asset(asset: &Value, got_size: u64, got_sha256: &str) -> Result<(), String> {
    let expected = asset_sha256(asset).ok_or_else(|| "update_unverified_no_digest".to_string())?;
    let size = asset.get("size").and_then(Value::as_u64).unwrap_or(0);
    if size == 0 {
        return Err("update_unverified_no_size".to_string());
    }
    if got_size != size {
        return Err(format!("update_size_mismatch:{}:{}", got_size, size));
    }
    if !got_sha256.eq_ignore_ascii_case(&expected) {
        return Err("update_digest_mismatch".to_string());
    }
    Ok(())
}

/// The signature check for one verified download, called by
/// `download_verified` after the digest and before the rename into place.
///
/// Returns how the download stands signature-wise so the caller can say so:
/// `"verified"` (a `<asset>.sig` matched the compiled-in key), `"unsigned"`
/// (signing is enabled in this build but the release carries no usable `.sig`
/// for this asset — the update proceeds on the digest alone, never silently),
/// or `"digest-only"` (this build does not verify signatures). A build with a
/// key compiled in but without the feature refuses, via `check_file` itself.
fn verify_download_signature(asset: &Value, tmp: &Path, token: Option<&str>) -> Result<&'static str, String> {
    use crate::update_signature;
    if update_signature::signing_enabled() {
        let sig_id = asset
            .get("signature")
            .and_then(|s| s.get("id"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        if sig_id == 0 {
            return Ok("unsigned");
        }
        // The signature asset is a few dozen bytes of base64; read it bounded
        // in memory rather than landing another file in the download folder.
        let url = format!("{}/repos/{}/releases/assets/{}", github::API_BASE, DEFAULT_REPO, sig_id);
        let mut request = ureq::get(&url)
            .set("User-Agent", "osler-admin-tauri")
            .set("Accept", "application/octet-stream");
        if let Some(token) = token.map(str::trim).filter(|t| !t.is_empty()) {
            request = request.set("Authorization", &format!("token {}", token));
        }
        let resp = request
            .call()
            .map_err(|e| format!("update_signature_download_failed:{e}"))?;
        let mut text = String::new();
        resp.into_reader()
            .take(16 * 1024)
            .read_to_string(&mut text)
            .map_err(|e| format!("update_signature_download_failed:{e}"))?;
        update_signature::check_file(tmp, text.trim())?;
        Ok("verified")
    } else if update_signature::configured_pubkey().is_some() {
        // Fail closed: a key is compiled in but this build cannot verify.
        update_signature::check_file(tmp, "")?;
        Ok("digest-only")
    } else {
        Ok("digest-only")
    }
}

/// Download the resolved asset into a private temporary file, hashing as it
/// streams, and only move it into place once it is the file GitHub described.
///
/// The request is built from the asset's id inside this repository, never from
/// a URL the window supplied, so there is no string a caller can point
/// somewhere else.
pub fn download_verified(
    asset: &Value,
    dir: &Path,
    token: Option<&str>,
) -> Result<(PathBuf, u64, String, &'static str), String> {
    let id = asset.get("id").and_then(Value::as_u64).unwrap_or(0);
    if id == 0 {
        return Err("update_no_file_id".to_string());
    }
    let name = asset.get("name").and_then(Value::as_str).unwrap_or("");
    let safe = Path::new(name)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .ok_or_else(|| "update_no_file_name".to_string())?
        .to_string();
    // Refuse before touching the network when there is nothing to check against.
    if asset_sha256(asset).is_none() {
        return Err("update_unverified_no_digest".to_string());
    }
    if asset.get("size").and_then(Value::as_u64).unwrap_or(0) == 0 {
        return Err("update_unverified_no_size".to_string());
    }

    let url = format!("{}/repos/{}/releases/assets/{}", github::API_BASE, DEFAULT_REPO, id);
    let mut request = ureq::get(&url)
        .set("User-Agent", "osler-admin-tauri")
        .set("Accept", "application/octet-stream");
    if let Some(token) = token.map(str::trim).filter(|t| !t.is_empty()) {
        request = request.set("Authorization", &format!("token {}", token));
    }

    let tmp = dir.join(format!(".{}.part", safe));
    let resp = match request.call() {
        Ok(resp) => resp,
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("update_download_failed:{}", e));
        }
    };
    let mut reader = resp.into_reader();
    let mut file = std::fs::File::create(&tmp).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("update_download_failed:{}", e)
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let read = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) => {
                drop(file);
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("update_download_failed:{}", e));
            }
        };
        hasher.update(&buf[..read]);
        if let Err(e) = file.write_all(&buf[..read]) {
            drop(file);
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("update_download_failed:{}", e));
        }
        total += read as u64;
    }
    drop(file);

    let got = format!("{:x}", hasher.finalize());
    if let Err(refusal) = verify_asset(asset, total, &got) {
        let _ = std::fs::remove_file(&tmp);
        return Err(refusal);
    }

    // R3, update signing: after the digest proves the bytes arrived and
    // before anything is moved into place. A refused signature deletes the
    // temporary file and moves nothing, exactly like a digest refusal.
    let signature_state = match verify_download_signature(asset, &tmp, token) {
        Ok(state) => state,
        Err(refusal) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(refusal);
        }
    };

    let dest = dir.join(&safe);
    if std::fs::rename(&tmp, &dest).is_err() {
        // A rename across filesystems fails; copy then drop the temporary file.
        if let Err(e) = std::fs::copy(&tmp, &dest) {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("update_download_failed:{}", e));
        }
        let _ = std::fs::remove_file(&tmp);
    }
    // An AppImage only runs if it is executable; every other kind is opened by
    // the system, which does not care.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o755));
    }
    Ok((dest, total, got, signature_state))
}

/// Whether this build verifies update signatures (feature compiled in AND a
/// public key compiled in). The window shows it so a digest-only build never
/// reads as signature-checked.
#[tauri::command]
pub fn app_update_signing_enabled() -> bool {
    crate::update_signature::signing_enabled()
}

/// Download and verify this platform's asset for the newest release, then open
/// it: the installer runs, the AppImage runs, a package is handed to the
/// system, and an archive is shown in its folder because unpacking it is the
/// person's step.
///
/// Nothing here comes from the window: the release is resolved from
/// `DEFAULT_REPO`, the file is chosen from that release's own asset list, and
/// the request is built from the asset's id. A file that cannot be verified is
/// never opened.
#[tauri::command]
pub async fn app_update_install(app: AppHandle, token: Option<String>) -> Result<Value, String> {
    let info = fetch(crate::VERSION, token.as_deref())?;
    let asset = info.get("picked").cloned().unwrap_or(Value::Null);
    if asset.is_null() {
        return Err("update_no_asset".to_string());
    }
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().home_dir())
        .unwrap_or_else(|_| std::env::temp_dir());
    let (path, bytes, sha256, signature_state) = download_verified(&asset, &dir, token.as_deref())?;
    let kind = asset.get("kind").and_then(Value::as_str).unwrap_or("archive").to_string();
    let opened = match kind.as_str() {
        // A macOS archive is not an update: it is a file he has to unpack and
        // allow. Showing him where it landed is the honest end of that road.
        "archive" => {
            let _ = app.opener().reveal_item_in_dir(&path);
            "folder"
        }
        _ => match app.opener().open_path(path.to_string_lossy().to_string(), None::<&str>) {
            Ok(_) => "file",
            Err(_) => "none",
        },
    };
    Ok(json!({
        "path": path.to_string_lossy(),
        "bytes": bytes,
        "kind": kind,
        "opened": opened,
        "verified": true,
        "signature": signature_state,
        "sha256": sha256,
        "version": info.get("latest").cloned().unwrap_or(Value::Null),
    }))
}

#[cfg(test)]
mod tests {
    use super::{
        asset_sha256, describe, download_verified, is_newer, newest_release, pick_asset, verify_asset, version_from_tag,
    };
    use serde_json::{json, Value};

    const SHA: &str = "sha256:4f82a3a9cd76356222d10217c6e13a9c1627f31881d07409c5870b6e7a96c961";

    fn release_assets() -> serde_json::Value {
        json!([
            { "id": 101, "name": "Osler.Instance.Manager_0.4.4_x64-setup.exe", "browser_download_url": "u-exe", "size": 10, "digest": SHA },
            { "id": 102, "name": "Osler.Instance.Manager_0.4.4_x64_en-US.msi", "browser_download_url": "u-msi", "size": 11, "digest": SHA },
            { "id": 103, "name": "osler-admin_0.4.4_amd64.AppImage", "browser_download_url": "u-appimage", "size": 12, "digest": SHA },
            { "id": 104, "name": "osler-admin_0.4.4_amd64.deb", "browser_download_url": "u-deb", "size": 13, "digest": SHA },
            { "id": 105, "name": "osler-admin-admin-v0.4.4-macos-portable.tar.gz", "browser_download_url": "u-mac", "size": 14, "digest": SHA },
            { "id": 106, "name": "cli-evidence.txt", "browser_download_url": "u-txt", "size": 1, "digest": SHA }
        ])
    }

    fn hex_of(sha: &str) -> String {
        sha.trim_start_matches("sha256:").to_string()
    }

    #[test]
    fn windows_gets_the_setup_exe_not_the_msi() {
        let picked = pick_asset(&release_assets(), "windows").expect("an asset");
        assert_eq!(picked["name"], json!("Osler.Instance.Manager_0.4.4_x64-setup.exe"));
        assert_eq!(picked["kind"], json!("installer"));
    }

    #[test]
    fn linux_gets_the_appimage() {
        let picked = pick_asset(&release_assets(), "linux").expect("an asset");
        assert_eq!(picked["name"], json!("osler-admin_0.4.4_amd64.AppImage"));
        assert_eq!(picked["kind"], json!("appimage"));
    }

    #[test]
    fn a_signature_file_is_never_picked_as_the_installer() {
        // The .sig name contains the installer's, so an unfiltered contains()
        // match picks it first when it is listed first — the exact case that
        // breaks the moment a release publishes signatures.
        let assets = json!([
            { "id": 201, "name": "Osler.Instance.Manager_0.4.4_x64-setup.exe.sig", "browser_download_url": "u-sig", "size": 9, "digest": SHA },
            { "id": 101, "name": "Osler.Instance.Manager_0.4.4_x64-setup.exe", "browser_download_url": "u-exe", "size": 10, "digest": SHA }
        ]);
        let picked = pick_asset(&assets, "windows").expect("an asset");
        assert_eq!(picked["id"], json!(101));
        assert_eq!(picked["signature"]["id"], json!(201));
        assert_eq!(picked["signature"]["name"], json!("Osler.Instance.Manager_0.4.4_x64-setup.exe.sig"));
    }

    #[test]
    fn a_linux_signature_file_is_never_picked_either() {
        let assets = json!([
            { "id": 202, "name": "osler-admin_0.4.4_amd64.AppImage.sig", "browser_download_url": "u-sig", "size": 9, "digest": SHA },
            { "id": 103, "name": "osler-admin_0.4.4_amd64.AppImage", "browser_download_url": "u-appimage", "size": 12, "digest": SHA }
        ]);
        let picked = pick_asset(&assets, "linux").expect("an asset");
        assert_eq!(picked["id"], json!(103));
        assert_eq!(picked["signature"]["id"], json!(202));
    }

    #[test]
    fn an_asset_without_a_signature_says_so() {
        let picked = pick_asset(&release_assets(), "windows").expect("an asset");
        assert_eq!(picked["signature"], Value::Null);
    }

    #[test]
    fn macos_gets_the_archive_and_it_is_named_as_one() {
        let picked = pick_asset(&release_assets(), "macos").expect("an asset");
        assert_eq!(picked["name"], json!("osler-admin-admin-v0.4.4-macos-portable.tar.gz"));
        // Not an installer, not an app: an archive he has to unpack.
        assert_eq!(picked["kind"], json!("archive"));
    }

    #[test]
    fn a_release_with_nothing_for_this_platform_picks_nothing() {
        let only_linux = json!([{ "name": "x_amd64.AppImage", "browser_download_url": "u" }]);
        assert!(pick_asset(&only_linux, "windows").is_none());
        assert!(pick_asset(&json!([]), "linux").is_none());
    }

    #[test]
    fn a_fallback_is_used_when_the_preferred_asset_is_missing() {
        let msi_only = json!([{ "name": "Osler_0.4.4_x64_en-US.msi", "browser_download_url": "u-msi" }]);
        assert_eq!(pick_asset(&msi_only, "windows").expect("an asset")["kind"], json!("installer"));
        let deb_only = json!([{ "name": "osler_0.4.4_amd64.deb", "browser_download_url": "u-deb" }]);
        assert_eq!(pick_asset(&deb_only, "linux").expect("an asset")["kind"], json!("package"));
    }

    #[test]
    fn the_picked_asset_is_reported_with_the_release() {
        let releases = json!([{
            "tag_name": "admin-v0.4.5", "draft": false, "prerelease": false,
            "published_at": "2026-12-12T09:00:00Z", "html_url": "https://example/rel",
            "assets": release_assets()
        }]);
        let out = describe(&releases, "0.4.4");
        assert_eq!(out["newer"], json!(true));
        // Whichever platform the test machine is, the pick comes from the list.
        assert!(out["picked"].is_object() || out["picked"].is_null());
        assert_eq!(out["assets"].as_array().map(|a| a.len()), Some(6));
    }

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

    #[test]
    fn the_picked_asset_carries_the_id_and_digest_the_download_needs() {
        let picked = pick_asset(&release_assets(), "windows").expect("an asset");
        assert_eq!(picked["id"], json!(101));
        assert_eq!(picked["digest"], json!(SHA));
    }

    #[test]
    fn a_matching_file_is_accepted() {
        let asset = pick_asset(&release_assets(), "windows").expect("an asset");
        assert!(verify_asset(&asset, 10, &hex_of(SHA)).is_ok());
        // Uppercase hex from a different implementation is still the same digest.
        assert!(verify_asset(&asset, 10, &hex_of(SHA).to_uppercase()).is_ok());
    }

    #[test]
    fn a_digest_that_does_not_match_is_refused() {
        let asset = pick_asset(&release_assets(), "windows").expect("an asset");
        let wrong = "0".repeat(64);
        assert_eq!(verify_asset(&asset, 10, &wrong), Err("update_digest_mismatch".to_string()));
    }

    #[test]
    fn a_truncated_download_is_refused_before_the_digest_is_even_considered() {
        let asset = pick_asset(&release_assets(), "windows").expect("an asset");
        assert_eq!(
            verify_asset(&asset, 4, &hex_of(SHA)),
            Err("update_size_mismatch:4:10".to_string())
        );
    }

    #[test]
    fn an_asset_with_no_digest_is_unverified_and_refused() {
        let asset = json!({ "id": 7, "name": "thing.exe", "size": 10, "digest": "" });
        assert_eq!(asset_sha256(&asset), None);
        assert_eq!(verify_asset(&asset, 10, &hex_of(SHA)), Err("update_unverified_no_digest".to_string()));
    }

    #[test]
    fn a_digest_of_the_wrong_shape_is_not_a_digest() {
        for bad in ["sha256:abc", "sha512:0000", "4f82a3a9", "sha256:zz82a3a9cd76356222d10217c6e13a9c1627f31881d07409c5870b6e7a96c961"] {
            let asset = json!({ "id": 7, "name": "thing.exe", "size": 10, "digest": bad });
            assert_eq!(asset_sha256(&asset), None, "{} was accepted as a digest", bad);
        }
    }

    #[test]
    fn an_asset_with_no_size_is_unverified_and_refused() {
        let asset = json!({ "id": 7, "name": "thing.exe", "size": 0, "digest": SHA });
        assert_eq!(verify_asset(&asset, 0, &hex_of(SHA)), Err("update_unverified_no_size".to_string()));
    }

    /// The one test that touches the network, and only where the workflow asks
    /// for it: the windows-latest job sets OSLER_UPDATE_SMOKE, downloads a real
    /// asset from the newest published release, verifies it against the digest
    /// GitHub publishes, then tampers with that digest and requires a refusal
    /// that leaves nothing behind.
    #[test]
    fn update_smoke_downloads_and_verifies_a_real_asset() {
        if std::env::var("OSLER_UPDATE_SMOKE").is_err() {
            return;
        }
        let token = std::env::var("GITHUB_TOKEN").ok();
        let token = token.as_deref().map(str::trim).filter(|t| !t.is_empty());
        let info = super::fetch(crate::VERSION, token).expect("the newest release");
        let asset = info.get("picked").cloned().unwrap_or(Value::Null);
        assert!(!asset.is_null(), "the newest release has no asset for this platform");

        let dir = std::env::temp_dir().join(format!("osler-update-smoke-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("a temporary folder");

        let (path, bytes, sha, _signature_state) = super::download_verified(&asset, &dir, token).expect("a verified download");
        let expected_size = asset.get("size").and_then(Value::as_u64).unwrap_or(0);
        assert_eq!(bytes, expected_size, "the file is not the size the release reports");
        assert_eq!(
            sha,
            asset_sha256(&asset).expect("a published digest"),
            "the digest does not match the one published"
        );
        assert!(path.exists(), "the verified file is not on disk");
        assert!(
            !path.to_string_lossy().ends_with(".part"),
            "a temporary file was left behind"
        );

        // The same download with a digest that is not the published one must be
        // refused, and must leave nothing behind.
        let mut tampered = asset.clone();
        tampered["digest"] = json!(format!("sha256:{}", "0".repeat(64)));
        let count = |dir: &std::path::Path| std::fs::read_dir(dir).map(|d| d.count()).unwrap_or(0);
        let before = count(&dir);
        let refused = super::download_verified(&tampered, &dir, token);
        assert_eq!(refused, Err("update_digest_mismatch".to_string()), "a tampered digest was accepted");
        assert_eq!(count(&dir), before, "the refused download left a file behind");

        let _ = std::fs::remove_dir_all(&dir);
        println!("UPDATE SMOKE OK: {} bytes, sha256 {}", bytes, &sha[..12]);
    }

    #[test]
    fn a_download_is_refused_before_any_request_when_it_could_not_be_checked() {
        // No network is touched here: these refusals happen first, and the
        // error codes are what the window translates.
        let dir = std::env::temp_dir();
        let no_digest = json!({ "id": 7, "name": "thing.exe", "size": 10, "digest": "" });
        assert_eq!(download_verified(&no_digest, &dir, None), Err("update_unverified_no_digest".to_string()));
        let no_size = json!({ "id": 7, "name": "thing.exe", "size": 0, "digest": SHA });
        assert_eq!(download_verified(&no_size, &dir, None), Err("update_unverified_no_size".to_string()));
        let no_id = json!({ "id": 0, "name": "thing.exe", "size": 10, "digest": SHA });
        assert_eq!(download_verified(&no_id, &dir, None), Err("update_no_file_id".to_string()));
        let no_name = json!({ "id": 7, "name": "", "size": 10, "digest": SHA });
        assert_eq!(download_verified(&no_name, &dir, None), Err("update_no_file_name".to_string()));
    }
}
