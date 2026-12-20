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
/// Detached signature over the manifest, published next to it.
pub const MANIFEST_SUFFIX: &str = ".manifest";
pub const SIGNATURE_SUFFIX: &str = ".manifest.sig";
const MAX_MANIFEST_BYTES: u64 = 4096;
const MAX_SIGNATURE_BYTES: u64 = 1024;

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
    manifest: Asset,
    signature: Asset,
}

impl Offer {
    pub fn asset_name(&self) -> &str {
        &self.asset.name
    }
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
    /// A newer release exists but does not carry a manifest and a detached
    /// signature, so it is not offered and nothing is downloaded.
    Unsigned {
        version: String,
        release_url: String,
    },
    Current,
    NoEligibleBuild,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Metadata,
    Manifest,
    Signature,
    Mismatch,
    NoTrustAnchor,
    Unsigned,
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
    let companion = |suffix: &str| {
        release
            .get("assets")
            .and_then(Value::as_array)
            .and_then(|assets| {
                assets.iter().find(|a| {
                    a.get("name").and_then(Value::as_str)
                        == Some(format!("{name}{suffix}").as_str())
                })
            })
            .and_then(|a| {
                let id = a.get("id").and_then(Value::as_u64).filter(|id| *id > 0)?;
                let size = a.get("size").and_then(Value::as_u64).filter(|n| *n > 0)?;
                let name = a.get("name").and_then(Value::as_str)?.to_owned();
                let digest = a
                    .get("digest")
                    .and_then(Value::as_str)
                    .and_then(|d| d.strip_prefix("sha256:"))
                    .filter(|d| d.len() == 64 && d.bytes().all(|b| b.is_ascii_hexdigit()))
                    .unwrap_or("")
                    .to_ascii_lowercase();
                Some(Asset {
                    id,
                    name,
                    size,
                    digest,
                })
            })
    };
    let manifest = companion(MANIFEST_SUFFIX);
    let signature = companion(SIGNATURE_SUFFIX);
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
    let (Some(manifest), Some(signature)) = (manifest, signature) else {
        return Ok(Check::Unsigned {
            version,
            release_url: release_url.clone(),
        });
    };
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
        manifest,
        signature,
    }))
}

pub fn platform_name(platform: Platform) -> &'static str {
    match platform {
        Platform::WindowsX64 => "windows-x64",
    }
}

/// The exact bytes a release signs. The signing workflow writes this same
/// text, so the format is part of the contract and is documented.
pub fn manifest_text(
    version: &str,
    platform: Platform,
    asset: &str,
    size: u64,
    digest: &str,
) -> String {
    format!(
        "osler-update-manifest v1\nversion={version}\nplatform={}\nasset={asset}\nsize={size}\nsha256={digest}\n",
        platform_name(platform)
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Manifest {
    pub version: String,
    pub platform: String,
    pub asset: String,
    pub size: u64,
    pub digest: String,
}

/// Strict: a missing, duplicated or unknown field is not a manifest.
pub fn parse_manifest(bytes: &[u8]) -> Result<Manifest, Error> {
    let text = std::str::from_utf8(bytes).map_err(|_| Error::Manifest)?;
    let mut lines = text.lines();
    if lines.next() != Some("osler-update-manifest v1") {
        return Err(Error::Manifest);
    }
    let (mut version, mut platform, mut asset, mut size, mut digest) =
        (None, None, None, None, None);
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let (key, value) = line.split_once('=').ok_or(Error::Manifest)?;
        let slot = match key {
            "version" => &mut version,
            "platform" => &mut platform,
            "asset" => &mut asset,
            "size" => &mut size,
            "sha256" => &mut digest,
            _ => return Err(Error::Manifest),
        };
        if slot.is_some() || value.is_empty() || value.trim() != value {
            return Err(Error::Manifest);
        }
        *slot = Some(value.to_owned());
    }
    let (Some(version), Some(platform), Some(asset), Some(size), Some(digest)) =
        (version, platform, asset, size, digest)
    else {
        return Err(Error::Manifest);
    };
    let size = size.parse::<u64>().map_err(|_| Error::Manifest)?;
    if size == 0
        || size > MAX_BYTES
        || triplet(&version).is_none()
        || !matches!(platform.as_str(), "windows-x64")
        || asset.is_empty()
        || asset.contains('/')
        || asset.contains('\\')
        || asset.contains("..")
        || digest.len() != 64
        || !digest.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(Error::Manifest);
    }
    Ok(Manifest {
        version,
        platform,
        asset,
        size,
        digest: digest.to_ascii_lowercase(),
    })
}

/// The public half compiled into this build, base64, or `None` when the build
/// carries no key. A key that could be changed at runtime would be a setting an
/// attacker with file access can change too, so it is a build-time constant.
pub fn embedded_pubkey() -> Option<[u8; 32]> {
    use base64::Engine;
    let raw = option_env!("OSLER_UPDATE_PUBKEY")?.trim();
    if raw.is_empty() {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(raw).ok()?;
    bytes.as_slice().try_into().ok()
}

pub fn verify_signature(manifest: &[u8], signature_b64: &str, key: &[u8; 32]) -> Result<(), Error> {
    use base64::Engine;
    let raw = base64::engine::general_purpose::STANDARD
        .decode(signature_b64.trim())
        .map_err(|_| Error::Signature)?;
    let signature: [u8; 64] = raw.as_slice().try_into().map_err(|_| Error::Signature)?;
    let verifying = ed25519_dalek::VerifyingKey::from_bytes(key).map_err(|_| Error::Signature)?;
    verifying
        .verify_strict(manifest, &ed25519_dalek::Signature::from_bytes(&signature))
        .map_err(|_| Error::Signature)
}

/// Verify a detached signature with the compiled-in key. A build with no key
/// refuses every update rather than accepting one it cannot check.
pub fn verify_manifest(manifest: &[u8], signature_b64: &str) -> Result<Manifest, Error> {
    let key = embedded_pubkey().ok_or(Error::NoTrustAnchor)?;
    verify_signature(manifest, signature_b64, &key)?;
    parse_manifest(manifest)
}

/// A signed manifest is only useful if it describes the asset being installed.
fn manifest_matches(offer: &Offer, manifest: &Manifest) -> bool {
    manifest.version == offer.version
        && manifest.platform == platform_name(Platform::WindowsX64)
        && manifest.asset == offer.asset.name
        && manifest.size == offer.asset.size
        && manifest.digest == offer.asset.digest
}

fn fetch_asset_bytes(id: u64, max: u64) -> Result<Vec<u8>, Error> {
    let url = format!("{API}/repos/{DEFAULT_REPO}/releases/assets/{id}");
    let response = github::agent()
        .get(&url)
        .set("Accept", "application/octet-stream")
        .call()
        .map_err(|_| Error::Transfer)?;
    let mut out = Vec::new();
    response
        .into_reader()
        .take(max + 1)
        .read_to_end(&mut out)
        .map_err(|_| Error::Transfer)?;
    if out.len() as u64 > max {
        return Err(Error::Manifest);
    }
    Ok(out)
}

/// Fetch the manifest and its signature, verify both against the compiled-in
/// key, require them to describe exactly the offered asset, and only then
/// download the installer and check its size and digest.
pub fn prepare(offer: &Offer, private_staging_parent: &Path) -> Result<Stage, Error> {
    if embedded_pubkey().is_none() {
        return Err(Error::NoTrustAnchor);
    }
    let manifest_bytes = fetch_asset_bytes(offer.manifest.id, MAX_MANIFEST_BYTES)?;
    if !offer.manifest.digest.is_empty()
        && format!("{:x}", Sha256::digest(&manifest_bytes)) != offer.manifest.digest
    {
        return Err(Error::Manifest);
    }
    let signature_bytes = fetch_asset_bytes(offer.signature.id, MAX_SIGNATURE_BYTES)?;
    let signature = std::str::from_utf8(&signature_bytes).map_err(|_| Error::Signature)?;
    let manifest = verify_manifest(&manifest_bytes, signature)?;
    if !manifest_matches(offer, &manifest) {
        return Err(Error::Mismatch);
    }
    download(offer, private_staging_parent)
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

    /// Keep the staged file after the stage goes out of scope, for the caller
    /// that is about to run the installer. The file is the one whose size and
    /// digest were checked as it was written.
    pub fn keep(self) -> PathBuf {
        let path = self.path.clone();
        std::mem::forget(self);
        path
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
        let digest = format!("sha256:{:x}", Sha256::digest(bytes));
        json!({"draft":false,"prerelease":false,"tag_name":format!("admin-v{version}"),
        "html_url":format!("https://github.com/{DEFAULT_REPO}/releases/tag/admin-v{version}"),
        "published_at":"2026-12-17T10:00:00Z",
        "assets":[
            {"id":42,"name":asset_name,"size":bytes.len(),"digest":digest},
            {"id":43,"name":format!("{asset_name}{MANIFEST_SUFFIX}"),"size":180,"digest":format!("sha256:{:x}", Sha256::digest(b"manifest"))},
            {"id":44,"name":format!("{asset_name}{SIGNATURE_SUFFIX}"),"size":88,"digest":format!("sha256:{:x}", Sha256::digest(b"signature"))}
        ]})
    }

    fn key() -> ed25519_dalek::SigningKey {
        ed25519_dalek::SigningKey::from_bytes(&[7u8; 32])
    }

    fn signed(offer: &Offer) -> (Vec<u8>, String) {
        use base64::Engine;
        use ed25519_dalek::Signer;
        let text = manifest_text(
            &offer.version,
            Platform::WindowsX64,
            &offer.asset.name,
            offer.asset.size,
            &offer.asset.digest,
        );
        let signature = key().sign(text.as_bytes());
        (
            text.into_bytes(),
            base64::engine::general_purpose::STANDARD.encode(signature.to_bytes()),
        )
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

    #[test]
    fn a_signed_manifest_is_accepted_and_every_tamper_is_refused() {
        let item = release(
            "0.5.1",
            "osler-native-0.5.1-windows-x64-setup.exe",
            b"fixture",
        );
        let Check::Available(offer) =
            select(&json!([item]), "0.5.0", Platform::WindowsX64).unwrap()
        else {
            panic!("expected offer");
        };
        let (manifest, signature) = signed(&offer);
        let verifying = key().verifying_key().to_bytes();
        assert!(verify_signature(&manifest, &signature, &verifying).is_ok());
        assert_eq!(parse_manifest(&manifest).unwrap().version, "0.5.1");
        assert!(manifest_matches(
            &offer,
            &parse_manifest(&manifest).unwrap()
        ));

        let mut tampered = manifest.clone();
        let at = tampered.iter().position(|b| *b == b'5').unwrap();
        tampered[at] = b'6';
        assert_eq!(
            verify_signature(&tampered, &signature, &verifying),
            Err(Error::Signature)
        );
        let other = ed25519_dalek::SigningKey::from_bytes(&[9u8; 32]);
        assert_eq!(
            verify_signature(&manifest, &signature, &other.verifying_key().to_bytes()),
            Err(Error::Signature)
        );
        assert_eq!(
            verify_signature(&manifest, "", &verifying),
            Err(Error::Signature)
        );
        assert_eq!(
            verify_signature(&manifest, "not base64!", &verifying),
            Err(Error::Signature)
        );
        assert_eq!(
            verify_signature(&manifest, "AAAA", &verifying),
            Err(Error::Signature)
        );
    }

    #[test]
    fn a_manifest_that_describes_another_asset_is_a_mismatch() {
        let item = release(
            "0.5.1",
            "osler-native-0.5.1-windows-x64-setup.exe",
            b"fixture",
        );
        let Check::Available(offer) =
            select(&json!([item]), "0.5.0", Platform::WindowsX64).unwrap()
        else {
            panic!("expected offer");
        };
        let (bytes, _) = signed(&offer);
        let good = parse_manifest(&bytes).unwrap();
        assert!(manifest_matches(&offer, &good));
        let mut other = good.clone();
        other.digest = "0".repeat(64);
        assert!(!manifest_matches(&offer, &other));
        let mut other = good.clone();
        other.size += 1;
        assert!(!manifest_matches(&offer, &other));
        let mut other = good;
        other.version = "9.9.9".to_owned();
        assert!(!manifest_matches(&offer, &other));
    }

    #[test]
    fn a_manifest_is_strict_about_its_fields() {
        let good = "osler-update-manifest v1\nversion=0.5.1\nplatform=windows-x64\nasset=osler-native-0.5.1-windows-x64-setup.exe\nsize=7\nsha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n";
        assert!(parse_manifest(good.as_bytes()).is_ok());
        for bad in [
            good.replace("osler-update-manifest v1", "osler-update-manifest v2"),
            good.replace("platform=windows-x64\n", ""),
            good.replace("size=7", "size=0"),
            good.replace("size=7", "size=seven"),
            good.replace("sha256=aaaa", "sha256=AAA"),
            good.replace("asset=osler", "asset=../osler"),
            format!("{good}extra=1\n"),
            good.replace("version=0.5.1\n", "version=0.5.1\nversion=0.5.2\n"),
        ] {
            assert!(parse_manifest(bad.as_bytes()).is_err(), "accepted {bad:?}");
        }
    }

    #[test]
    fn a_release_without_a_manifest_is_not_offered() {
        let mut item = release(
            "0.5.1",
            "osler-native-0.5.1-windows-x64-setup.exe",
            b"fixture",
        );
        item["assets"].as_array_mut().unwrap().remove(1);
        match select(&json!([item]), "0.5.0", Platform::WindowsX64).unwrap() {
            Check::Unsigned {
                version,
                release_url,
            } => {
                assert_eq!(version, "0.5.1");
                assert!(release_url.ends_with("admin-v0.5.1"));
            }
            other => panic!("expected an unsigned refusal, got {other:?}"),
        }
    }

    #[test]
    fn without_a_compiled_in_key_nothing_is_prepared() {
        if embedded_pubkey().is_some() {
            return;
        }
        let item = release(
            "0.5.1",
            "osler-native-0.5.1-windows-x64-setup.exe",
            b"fixture",
        );
        let Check::Available(offer) =
            select(&json!([item]), "0.5.0", Platform::WindowsX64).unwrap()
        else {
            panic!("expected offer");
        };
        let dir = std::env::temp_dir();
        assert_eq!(prepare(&offer, &dir).err(), Some(Error::NoTrustAnchor));
    }

    /// The release workflow signs with `openssl pkeyutl`; the app verifies with
    /// ed25519-dalek. This fixture is a signature made by the former and checked
    /// by the latter, so the two cannot drift apart unnoticed. The private half
    /// of this throwaway key was discarded when the fixture was made.
    #[test]
    fn a_signature_made_by_openssl_verifies() {
        use base64::Engine;
        let manifest = "osler-update-manifest v1\nversion=0.6.1\nplatform=windows-x64\nasset=osler-native-0.6.1-windows-x64-setup.exe\nsize=7\nsha256=f16d05ec6b29248d2c61adb1e9263f78e4f7bace1b955014a2d17872cfe4064d\n";
        let key: [u8; 32] = base64::engine::general_purpose::STANDARD
            .decode("vKY9caS4hw5bvVyQphxyT5ua+g4t+nMmq5As3g813aM=")
            .unwrap()
            .as_slice()
            .try_into()
            .unwrap();
        assert!(verify_signature(manifest.as_bytes(), "I9sz97FLxa4xYqnZ5Kku1q+LTCTLagFCfJgs0TFwalYqpuUA7Ux2wHfn9cEIByqs96R/eTgbVuqVsLiQXA1NBQ==", &key).is_ok());
        assert!(parse_manifest(manifest.as_bytes()).is_ok());
        assert_eq!(verify_signature(b"other", "I9sz97FLxa4xYqnZ5Kku1q+LTCTLagFCfJgs0TFwalYqpuUA7Ux2wHfn9cEIByqs96R/eTgbVuqVsLiQXA1NBQ==", &key), Err(Error::Signature));
    }
}
