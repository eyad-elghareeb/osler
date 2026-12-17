//! Native desktop update discovery and verified staging. Installation is
//! separate: only a packaged platform transaction should run a staged file.

use crate::{core_sync::DEFAULT_REPO, github};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

const API: &str = "https://api.github.com";
const MAX_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    WindowsX64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Offer {
    pub version: String,
    pub release_url: String,
    pub date: String,
    asset: Asset,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Asset {
    id: u64,
    name: String,
    size: u64,
    digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Check {
    Available(Offer),
    Current,
    NoEligibleBuild,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Metadata,
    InvalidDigest,
    InvalidSize,
    Transfer,
    SizeMismatch,
    DigestMismatch,
    Staging,
}

fn triplet(value: &str) -> Option<[u64; 3]> {
    let mut it = value.split('.');
    let mut result = [0; 3];
    for part in &mut result {
        let v = it.next()?;
        if v.is_empty()
            || (v.len() > 1 && v.starts_with('0'))
            || !v.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        *part = v.parse().ok()?;
    }
    it.next().is_none().then_some(result)
}

fn name(platform: Platform, version: &str) -> String {
    match platform {
        Platform::WindowsX64 => format!("osler-native-{version}-windows-x64-setup.exe"),
    }
}

/// A newer Tauri release, a preview archive or an installer for another
/// architecture is not a native update, even when it is newer than this build.
fn select(releases: &Value, running: &str, platform: Platform) -> Result<Check, Error> {
    let current = triplet(running).ok_or(Error::Metadata)?;
    let releases = releases.as_array().ok_or(Error::Metadata)?;
    let mut best: Option<([u64; 3], &Value, String, &Value)> = None;
    let mut ties = false;
    for release in releases {
        if release.get("draft").and_then(Value::as_bool) != Some(false)
            || release.get("prerelease").and_then(Value::as_bool) != Some(false)
        {
            continue;
        }
        let Some(version) = release
            .get("tag_name")
            .and_then(Value::as_str)
            .and_then(|v| v.strip_prefix("admin-v"))
        else {
            continue;
        };
        let Some(numbers) = triplet(version) else {
            continue;
        };
        let expected_name = name(platform, version);
        let Some(assets) = release.get("assets").and_then(Value::as_array) else {
            continue;
        };
        let mut matches = assets.iter().filter(|asset| {
            asset.get("name").and_then(Value::as_str) == Some(expected_name.as_str())
        });
        let Some(asset) = matches.next() else {
            continue;
        };
        match best.as_ref().map(|(v, ..)| numbers.cmp(v)) {
            Some(std::cmp::Ordering::Less) => continue,
            Some(std::cmp::Ordering::Equal) => {
                ties = true;
                continue;
            }
            _ => {
                ties = matches.next().is_some();
            }
        }
        best = Some((numbers, release, expected_name, asset));
    }
    let Some((numbers, release, name, asset)) = best else {
        return Ok(Check::NoEligibleBuild);
    };
    if numbers <= current {
        return Ok(Check::Current);
    }
    if ties {
        return Err(Error::Metadata);
    }
    let version = format!("{}.{}.{}", numbers[0], numbers[1], numbers[2]);
    let release_url = release
        .get("html_url")
        .and_then(Value::as_str)
        .filter(|url| {
            *url == format!("https://github.com/{DEFAULT_REPO}/releases/tag/admin-v{version}")
        })
        .ok_or(Error::Metadata)?
        .to_owned();
    let date = release
        .get("published_at")
        .and_then(Value::as_str)
        .unwrap_or("")
        .chars()
        .take(10)
        .collect();
    let id = asset
        .get("id")
        .and_then(Value::as_u64)
        .filter(|id| *id > 0)
        .ok_or(Error::Metadata)?;
    let size = asset
        .get("size")
        .and_then(Value::as_u64)
        .filter(|n| *n > 0 && *n <= MAX_BYTES)
        .ok_or(Error::InvalidSize)?;
    let digest = asset
        .get("digest")
        .and_then(Value::as_str)
        .and_then(|d| d.strip_prefix("sha256:"))
        .filter(|d| d.len() == 64 && d.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or(Error::InvalidDigest)?
        .to_ascii_lowercase();
    Ok(Check::Available(Offer {
        version,
        release_url,
        date,
        asset: Asset {
            id,
            name,
            size,
            digest,
        },
    }))
}

pub fn check(running: &str, platform: Platform) -> Result<Check, Error> {
    let url = format!("{API}/repos/{DEFAULT_REPO}/releases?per_page=30");
    let response = github::agent()
        .get(&url)
        .call()
        .map_err(|_| Error::Transfer)?;
    let body: Value = response.into_json().map_err(|_| Error::Metadata)?;
    select(&body, running, platform)
}

fn digest_stream(mut input: impl Read, mut output: impl Write, offer: &Asset) -> Result<(), Error> {
    let mut digest = Sha256::new();
    let mut size = 0;
    let mut chunk = [0; 64 * 1024];
    loop {
        let got = input.read(&mut chunk).map_err(|_| Error::Transfer)?;
        if got == 0 {
            break;
        }
        size += got as u64;
        if size > offer.size {
            return Err(Error::SizeMismatch);
        }
        output
            .write_all(&chunk[..got])
            .map_err(|_| Error::Staging)?;
        digest.update(&chunk[..got]);
    }
    if size != offer.size {
        return Err(Error::SizeMismatch);
    }
    if format!("{:x}", digest.finalize()) != offer.digest {
        return Err(Error::DigestMismatch);
    }
    output.flush().map_err(|_| Error::Staging)
}

/// A stage is private and unique. A failed download removes it automatically;
/// dropping a verified stage also removes it until an installer takes ownership.
pub struct Stage {
    dir: PathBuf,
    path: PathBuf,
}

impl Stage {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn stage(parent: &Path, offer: &Offer, input: impl Read) -> Result<Stage, Error> {
    let base = parent.canonicalize().map_err(|_| Error::Staging)?;
    if !base.is_dir() {
        return Err(Error::Staging);
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| Error::Staging)?
        .as_nanos();
    let dir = base.join(format!(".osler-update-{}-{stamp}", std::process::id()));
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&dir).map_err(|_| Error::Staging)?;
    let stage = Stage {
        path: dir.join(&offer.asset.name),
        dir,
    };
    let part = stage.dir.join("download.part");
    let mut out = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&part)
        .map_err(|_| Error::Staging)?;
    digest_stream(input, &mut out, &offer.asset)?;
    out.sync_all().map_err(|_| Error::Staging)?;
    drop(out);
    fs::rename(part, &stage.path).map_err(|_| Error::Staging)?;
    Ok(stage)
}

pub fn download(offer: &Offer, private_staging_parent: &Path) -> Result<Stage, Error> {
    let url = format!(
        "{API}/repos/{DEFAULT_REPO}/releases/assets/{}",
        offer.asset.id
    );
    let response = github::agent()
        .get(&url)
        .set("Accept", "application/octet-stream")
        .call()
        .map_err(|_| Error::Transfer)?;
    stage(private_staging_parent, offer, response.into_reader())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn release(version: &str, asset_name: &str, bytes: &[u8]) -> Value {
        json!({"draft":false,"prerelease":false,"tag_name":format!("admin-v{version}"),
            "html_url":format!("https://github.com/{DEFAULT_REPO}/releases/tag/admin-v{version}"),
            "published_at":"2026-12-17T10:00:00Z",
            "assets":[{"id":42,"name":asset_name,"size":bytes.len(),"digest":format!("sha256:{:x}", Sha256::digest(bytes))}]})
    }

    #[test]
    fn only_exact_native_installer_on_stable_tags_is_offered() {
        let correct = release(
            "0.5.1",
            "osler-native-0.5.1-windows-x64-setup.exe",
            b"fixture",
        );
        let wrong = release(
            "99.1.0",
            "Osler.Instance.Manager_99.1.0_x64-setup.exe",
            b"legacy",
        );
        let mut draft = release(
            "99.2.0",
            "osler-native-99.2.0-windows-x64-setup.exe",
            b"draft",
        );
        draft["draft"] = Value::Bool(true);
        let mut pre = release(
            "99.3.0",
            "osler-native-99.3.0-windows-x64-setup.exe",
            b"prerelease",
        );
        pre["prerelease"] = Value::Bool(true);
        let Check::Available(offer) = select(
            &json!([wrong, draft, pre, correct]),
            "0.5.0",
            Platform::WindowsX64,
        )
        .unwrap() else {
            panic!("expected offer");
        };
        assert_eq!(offer.version, "0.5.1");
        assert_eq!(offer.date, "2026-12-17");
        assert_eq!(
            select(&json!([correct]), "0.5.1", Platform::WindowsX64),
            Ok(Check::Current)
        );
    }

    #[test]
    fn refuses_missing_digest_wrong_size_and_corrupt_bytes() {
        let mut item = release(
            "0.5.1",
            "osler-native-0.5.1-windows-x64-setup.exe",
            b"fixture",
        );
        let Check::Available(offer) =
            select(&json!([item]), "0.5.0", Platform::WindowsX64).unwrap()
        else {
            panic!("expected offer");
        };
        assert_eq!(
            digest_stream(&b"fixturE"[..], std::io::sink(), &offer.asset),
            Err(Error::DigestMismatch)
        );
        assert_eq!(
            digest_stream(&b"fixture too long"[..], std::io::sink(), &offer.asset),
            Err(Error::SizeMismatch)
        );
        assert_eq!(
            digest_stream(&b"short"[..], std::io::sink(), &offer.asset),
            Err(Error::SizeMismatch)
        );
        assert!(digest_stream(&b"fixture"[..], std::io::sink(), &offer.asset).is_ok());
        item["assets"][0]["digest"] = Value::Null;
        assert_eq!(
            select(&json!([item]), "0.5.0", Platform::WindowsX64),
            Err(Error::InvalidDigest)
        );
    }
}
