//! Native D1 migration review and confirmed apply. Review only reads database
//! state through SELECTs, because Wrangler's `migrations list` initializes its
//! journal table. The confirmed path uses a frozen set of reviewed SQL files.

use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const TRACKER_SELECT: &str =
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'";
const APPLIED_SELECT: &str = "SELECT name FROM d1_migrations ORDER BY id";
const PINNED_WRANGLER: &str = "4.157.0";
const MAX_MIGRATION_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PLAN_BYTES: usize = 64 * 1024 * 1024;
static NEXT: AtomicU64 = AtomicU64::new(0);

/// The native shell decodes the exact TOML bytes with a TOML parser. This
/// boundary still checks every argument and binds the review to those bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Candidate {
    pub name: String,
    pub binding: String,
    pub id: String,
    pub account: Option<String>,
    pub migration_dir: PathBuf,
    pub config_hash: [u8; 32],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    InvalidProject,
    UnsupportedConfig,
    MissingDatabaseId,
    MissingAccountId,
    UnsupportedWrangler,
    Changed,
    UnknownIdentity,
    IdentityMismatch,
    UnknownHistory,
    UnreadableFiles,
    NothingPending,
    BookmarkUnavailable,
    BookmarkNotSaved,
    CouldNotStage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rehearsal {
    Recent,
    Old,
    Missing,
    UnsuccessfulOrUnknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SqlFile {
    name: String,
    bytes: Vec<u8>,
}

pub struct Review {
    root: PathBuf,
    target: Candidate,
    pending: Vec<SqlFile>,
    applied: Vec<String>,
    rehearsal: Rehearsal,
}

impl Review {
    pub fn database(&self) -> &Candidate {
        &self.target
    }
    pub fn root(&self) -> &Path {
        &self.root
    }
    pub fn pending(&self) -> impl Iterator<Item = &str> {
        self.pending.iter().map(|f| f.name.as_str())
    }
    pub fn applied(&self) -> &[String] {
        &self.applied
    }
    pub fn rehearsal(&self) -> Rehearsal {
        self.rehearsal
    }
}

pub fn config_hash(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

fn rehearsal(root: &Path) -> Rehearsal {
    match crate::restore_proof::read(root) {
        Ok(Some(proof)) if proof.is_fresh(now()) => Rehearsal::Recent,
        Ok(Some(proof)) if proof.ok && proof.at > 0 && proof.at <= now() => Rehearsal::Old,
        Ok(None) => Rehearsal::Missing,
        _ => Rehearsal::UnsuccessfulOrUnknown,
    }
}

fn hex_with_len(text: &str, size: usize) -> bool {
    text.len() == size && text.bytes().all(|b| b.is_ascii_hexdigit())
}

fn valid_id(id: &str) -> bool {
    let sizes: Vec<_> = id.split('-').map(|p| p.len()).collect();
    sizes == [8, 4, 4, 4, 12]
        && id
            .split('-')
            .all(|p| p.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn valid_token(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 64
        && text.as_bytes()[0].is_ascii_alphanumeric()
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn worker(root: &Path) -> Result<PathBuf, Refusal> {
    let path = crate::d1::worker_dir(root);
    let physical = path.canonicalize().map_err(|_| Refusal::InvalidProject)?;
    if !physical.starts_with(root) || !physical.is_dir() {
        return Err(Refusal::InvalidProject);
    }
    Ok(physical)
}

fn check_config(directory: &Path, candidate: &Candidate) -> Result<(), Refusal> {
    let path = directory.join("wrangler.toml");
    if fs::symlink_metadata(&path)
        .map_err(|_| Refusal::InvalidProject)?
        .file_type()
        .is_symlink()
    {
        return Err(Refusal::InvalidProject);
    }
    let bytes = fs::read(path).map_err(|_| Refusal::InvalidProject)?;
    if config_hash(&bytes) != candidate.config_hash {
        return Err(Refusal::Changed);
    }
    Ok(())
}

fn load_files(dir: &Path, candidate: &Candidate) -> Result<Vec<SqlFile>, Refusal> {
    let relative = &candidate.migration_dir;
    if relative.as_os_str().is_empty()
        || !relative
            .components()
            .all(|p| matches!(p, Component::Normal(_) | Component::CurDir))
    {
        return Err(Refusal::UnsupportedConfig);
    }
    let path = dir.join(relative);
    let physical = path.canonicalize().map_err(|_| Refusal::UnreadableFiles)?;
    if !physical.starts_with(dir) {
        return Err(Refusal::UnsupportedConfig);
    }
    let mut files = Vec::new();
    let mut seen = HashSet::new();
    let mut total = 0usize;
    for entry in fs::read_dir(physical).map_err(|_| Refusal::UnreadableFiles)? {
        let entry = entry.map_err(|_| Refusal::UnreadableFiles)?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            return Err(Refusal::UnreadableFiles);
        };
        if name.starts_with('.') || !name.ends_with(".sql") {
            continue;
        }
        let meta = fs::symlink_metadata(entry.path()).map_err(|_| Refusal::UnreadableFiles)?;
        if meta.is_dir() {
            continue;
        }
        let stem = name
            .strip_suffix(".sql")
            .ok_or(Refusal::UnsupportedConfig)?;
        let (n, _) = stem.split_once('_').ok_or(Refusal::UnsupportedConfig)?;
        let number = n.parse::<u32>().map_err(|_| Refusal::UnsupportedConfig)?;
        if !valid_token(stem)
            || !n.bytes().all(|b| b.is_ascii_digit())
            || !seen.insert(name.to_ascii_lowercase())
        {
            return Err(Refusal::UnsupportedConfig);
        }
        if !meta.is_file() || meta.len() > MAX_MIGRATION_BYTES {
            return Err(Refusal::UnreadableFiles);
        }
        let bytes = fs::read(entry.path()).map_err(|_| Refusal::UnreadableFiles)?;
        total = total.saturating_add(bytes.len());
        if bytes.len() as u64 > MAX_MIGRATION_BYTES || total > MAX_PLAN_BYTES {
            return Err(Refusal::UnreadableFiles);
        }
        files.push((number, SqlFile { name, bytes }));
    }
    // Wrangler's flat default pattern sorts by the leading integer and then
    // by the exact filename. Unsupported custom patterns are refused by the shell.
    files.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.name.cmp(&b.1.name)));
    Ok(files.into_iter().map(|(_, file)| file).collect())
}

fn json_object(output: &str) -> Option<serde_json::Value> {
    serde_json::Deserializer::from_str(output.trim_start_matches('\u{feff}').trim())
        .into_iter::<serde_json::Value>()
        .next()?
        .ok()
}

fn query_named(
    run: &mut impl FnMut(&[&str], &Path, u64) -> Result<(i32, String), String>,
    dir: &Path,
    binding: &str,
    config: &str,
    sql: &str,
) -> Result<Vec<String>, Refusal> {
    let (code, output) = run(
        &[
            "wrangler",
            "d1",
            "execute",
            binding,
            "--remote",
            "--json",
            "--config",
            config,
            "--command",
            sql,
        ],
        dir,
        90,
    )
    .map_err(|_| Refusal::UnknownHistory)?;
    if code != 0 {
        return Err(Refusal::UnknownHistory);
    }
    let value = json_object(&output).ok_or(Refusal::UnknownHistory)?;
    let row = value
        .as_array()
        .and_then(|rows| if rows.len() == 1 { rows.first() } else { None })
        .ok_or(Refusal::UnknownHistory)?;
    if row.get("success").and_then(|x| x.as_bool()) != Some(true) {
        return Err(Refusal::UnknownHistory);
    }
    row.get("results")
        .and_then(|x| x.as_array())
        .ok_or(Refusal::UnknownHistory)?
        .iter()
        .map(|x| {
            x.get("name")
                .and_then(|x| x.as_str())
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
                .ok_or(Refusal::UnknownHistory)
        })
        .collect()
}

fn applied(
    run: &mut impl FnMut(&[&str], &Path, u64) -> Result<(i32, String), String>,
    dir: &Path,
    binding: &str,
    config: &str,
) -> Result<Vec<String>, Refusal> {
    match query_named(run, dir, binding, config, TRACKER_SELECT)?.as_slice() {
        [] => Ok(Vec::new()),
        [table] if table == "d1_migrations" => {
            query_named(run, dir, binding, config, APPLIED_SELECT)
        }
        _ => Err(Refusal::UnknownHistory),
    }
}

fn confirm_identity(
    run: &mut impl FnMut(&[&str], &Path, u64) -> Result<(i32, String), String>,
    dir: &Path,
    target: &Candidate,
    config: &str,
) -> Result<(), Refusal> {
    let (code, output) = run(
        &[
            "wrangler",
            "d1",
            "info",
            &target.binding,
            "--json",
            "--config",
            config,
        ],
        dir,
        90,
    )
    .map_err(|_| Refusal::UnknownIdentity)?;
    if code != 0 {
        return Err(Refusal::UnknownIdentity);
    }
    let data = json_object(&output).ok_or(Refusal::UnknownIdentity)?;
    let (Some(id), Some(name)) = (
        data.get("uuid").and_then(|x| x.as_str()),
        data.get("name").and_then(|x| x.as_str()),
    ) else {
        return Err(Refusal::UnknownIdentity);
    };
    if !id.eq_ignore_ascii_case(&target.id) || name != target.name {
        return Err(Refusal::IdentityMismatch);
    }
    Ok(())
}

fn pinned_entry(dir: &Path) -> Result<PathBuf, Refusal> {
    let package = dir.join("node_modules").join("wrangler");
    let metadata =
        fs::read(package.join("package.json")).map_err(|_| Refusal::UnsupportedWrangler)?;
    let json: serde_json::Value =
        serde_json::from_slice(&metadata).map_err(|_| Refusal::UnsupportedWrangler)?;
    if json.get("name").and_then(|v| v.as_str()) != Some("wrangler")
        || json.get("version").and_then(|v| v.as_str()) != Some(PINNED_WRANGLER)
    {
        return Err(Refusal::UnsupportedWrangler);
    }
    let cli = package.join("bin").join("wrangler.js");
    if !cli.is_file() {
        return Err(Refusal::UnsupportedWrangler);
    }
    Ok(cli)
}

fn pinned_command(
    path: &Path,
    account: Option<&str>,
    args: &[&str],
    dir: &Path,
    timeout: u64,
) -> Result<(i32, String), String> {
    let path = path.to_str().ok_or("Wrangler's path is not valid UTF-8")?;
    let Some(("wrangler", argv)) = args.split_first().map(|(program, rest)| (*program, rest))
    else {
        return Err("Unexpected command".into());
    };
    let all = std::iter::once(path)
        .chain(argv.iter().copied())
        .collect::<Vec<_>>();
    let mut command = crate::proc::platform_command("node", &all, dir);
    if let Some(account) = account {
        command.env("CLOUDFLARE_ACCOUNT_ID", account);
    }
    // This workflow only supports public-cloud instances. Do not inherit an
    // alternate host or compliance region and send a user's credential there.
    command.env(
        "CLOUDFLARE_API_BASE_URL",
        "https://api.cloudflare.com/client/v4",
    );
    command.env_remove("CF_API_BASE_URL");
    command.env("CLOUDFLARE_COMPLIANCE_REGION", "public");
    command.env("WRANGLER_API_ENVIRONMENT", "production");
    command.env("WRANGLER_SEND_METRICS", "false");
    command.env("WRANGLER_SEND_ERROR_REPORTS", "false");
    command.env_remove("NODE_OPTIONS");
    crate::proc::run_captured(&mut command, None, timeout)
}

fn single_account(out: &str) -> Option<String> {
    let parsed = json_object(out)?;
    if parsed.get("loggedIn").and_then(|v| v.as_bool()) != Some(true) {
        return None;
    }
    let [account] = parsed.get("accounts")?.as_array()?.as_slice() else {
        return None;
    };
    account
        .get("id")?
        .as_str()
        .filter(|id| hex_with_len(id, 32))
        .map(str::to_owned)
}

fn supported_environment() -> bool {
    !std::env::var("WRANGLER_API_ENVIRONMENT").is_ok_and(|value| value != "production")
        && !std::env::var("CLOUDFLARE_COMPLIANCE_REGION").is_ok_and(|value| value != "public")
        && !["CLOUDFLARE_API_BASE_URL", "CF_API_BASE_URL"]
            .iter()
            .any(|name| {
                std::env::var(name).is_ok_and(|value| {
                    value.trim_end_matches('/') != "https://api.cloudflare.com/client/v4"
                })
            })
}

pub fn review(root: &Path, mut target: Candidate) -> Result<Review, Refusal> {
    if !supported_environment() {
        return Err(Refusal::UnsupportedConfig);
    }
    let absolute = root.canonicalize().map_err(|_| Refusal::InvalidProject)?;
    let dir = worker(&absolute)?;
    check_config(&dir, &target)?;
    let cli = pinned_entry(&dir)?;
    if target.account.is_none() {
        target.account = std::env::var("CLOUDFLARE_ACCOUNT_ID").ok();
    }
    if target.account.is_none() {
        let (code, out) = pinned_command(
            &cli,
            None,
            &["wrangler", "whoami", "--json", "--config", "wrangler.toml"],
            &dir,
            90,
        )
        .map_err(|_| Refusal::MissingAccountId)?;
        if code != 0 {
            return Err(Refusal::MissingAccountId);
        }
        target.account = single_account(&out);
    }
    let account = target.account.clone().ok_or(Refusal::MissingAccountId)?;
    review_with(&absolute, target, &mut |args, dir, timeout| {
        pinned_command(&cli, Some(&account), args, dir, timeout)
    })
}

fn review_with(
    root: &Path,
    target: Candidate,
    run: &mut impl FnMut(&[&str], &Path, u64) -> Result<(i32, String), String>,
) -> Result<Review, Refusal> {
    if target.account.is_none() {
        return Err(Refusal::MissingAccountId);
    }
    if !valid_token(&target.binding)
        || !crate::migrations::valid_database_name(&target.name)
        || target.name.starts_with('-')
        || !valid_id(&target.id)
        || target
            .account
            .as_ref()
            .is_some_and(|id| !hex_with_len(id, 32))
    {
        return Err(Refusal::UnsupportedConfig);
    }
    let root = root.canonicalize().map_err(|_| Refusal::InvalidProject)?;
    let dir = worker(&root)?;
    check_config(&dir, &target)?;
    let files = load_files(&dir, &target)?;
    confirm_identity(run, &dir, &target, "wrangler.toml")?;
    let applied = applied(run, &dir, &target.binding, "wrangler.toml")?;
    check_config(&dir, &target)?;
    let pending = files
        .into_iter()
        .filter(|file| !applied.contains(&file.name))
        .collect();
    let rehearsal = rehearsal(&root);
    Ok(Review {
        root,
        target,
        pending,
        applied,
        rehearsal,
    })
}

#[derive(Debug)]
pub enum Outcome {
    /// No migration command was dispatched. A local bookmark record may have
    /// been written if the final recheck refused after saving it.
    Refused(Refusal),
    Verified {
        bookmark: String,
    },
    /// The command was dispatched but the result is not known in full. Some
    /// migrations may have run; do not report a clean rollback or auto-retry.
    Unconfirmed {
        bookmark: String,
    },
}

struct Stage {
    dir: PathBuf,
    config: String,
}
impl Drop for Stage {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn label() -> String {
    format!(
        "{}-{}-{}",
        std::process::id(),
        now(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}

impl Stage {
    fn prepare(dir: &Path, plan: &Review) -> Result<Self, Refusal> {
        let fail = |_| Refusal::CouldNotStage;
        let base = dir.join(".wrangler");
        fs::create_dir_all(&base).map_err(fail)?;
        if !base.canonicalize().map_err(fail)?.starts_with(dir) {
            return Err(Refusal::CouldNotStage);
        }
        let folder = format!(".wrangler/osler-d1-{}", label());
        let stage_dir = dir.join(&folder);
        fs::create_dir(&stage_dir).map_err(fail)?;
        let stage = Stage {
            dir: stage_dir,
            config: format!("{folder}/wrangler.toml"),
        };
        let mut text = String::from("name = \"osler-d1-confirmed-apply\"\n");
        if let Some(account) = &plan.target.account {
            text.push_str(&format!("account_id = \"{account}\"\n"));
        }
        let Candidate {
            name, binding, id, ..
        } = &plan.target;
        // All interpolated tokens are validated before running any command.
        text.push_str(&format!("[[d1_databases]]\nbinding = \"{binding}\"\ndatabase_name = \"{name}\"\ndatabase_id = \"{id}\"\n"));
        fs::write(stage.dir.join("wrangler.toml"), text).map_err(fail)?;
        let sql = stage.dir.join("migrations");
        fs::create_dir(&sql).map_err(fail)?;
        for migration in &plan.pending {
            fs::write(sql.join(&migration.name), &migration.bytes).map_err(fail)?;
        }
        Ok(stage)
    }
}

fn save_bookmark(root: &Path, target: &Candidate, bookmark: &str) -> std::io::Result<()> {
    use std::io::{Error, ErrorKind};
    let path = crate::d1_bookmarks::bookmark_file(root);
    let dir = path.parent().ok_or(ErrorKind::InvalidInput)?;
    fs::create_dir_all(dir)?;
    if !dir.canonicalize()?.starts_with(root) {
        return Err(ErrorKind::InvalidInput.into());
    }
    let current = |path: &Path| match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => fs::read(path).map(Some),
        Ok(_) => Err(ErrorKind::InvalidInput.into()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    };
    let original = current(&path)?;
    let mut history: Vec<crate::d1_bookmarks::BookmarkRecord> = match &original {
        Some(bytes) => serde_json::from_slice(bytes).map_err(Error::other)?,
        None => Vec::new(),
    };
    if !history
        .iter()
        .any(|record| record.database == target.name && record.bookmark == bookmark)
    {
        history.push(crate::d1_bookmarks::BookmarkRecord {
            database: target.name.clone(),
            bookmark: bookmark.to_owned(),
            at: now(),
            label: "apply".to_owned(),
        });
    }
    let encoded = serde_json::to_vec_pretty(&history).map_err(Error::other)?;
    let temp = dir.join(format!(".d1-bookmarks-{}.tmp", label()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)?;
    let prepared = file.write_all(&encoded).and_then(|_| file.sync_all());
    drop(file);
    let result = prepared.and_then(|()| {
        if current(&path)? != original {
            return Err(ErrorKind::WouldBlock.into());
        }
        fs::rename(&temp, &path)
    });
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

/// Call only after the user explicitly accepts this exact review. Consume it
/// so the same UI acceptance cannot be used to issue a second migration.
/// A review built only so the native window's confirmation can be drawn in a
/// render. It reads no database and dispatches nothing: the rehearsal it reports
/// comes from the instance's own saved proof, so a fixture can show either side
/// of the gate. Not part of any real flow.
#[doc(hidden)]
pub fn qa_review_for_local_render(root: &Path, database: &str, pending: &[&str]) -> Review {
    Review {
        root: root.to_path_buf(),
        target: Candidate {
            name: database.to_owned(),
            binding: "DB".to_owned(),
            id: "01234567-0123-0123-0123-0123456789ab".to_owned(),
            account: Some("0123456789abcdef0123456789abcdef".to_owned()),
            migration_dir: root.join("cloudflare").join("worker").join("migrations"),
            config_hash: [0; 32],
        },
        pending: pending
            .iter()
            .map(|name| SqlFile {
                name: (*name).to_owned(),
                bytes: format!("-- {name}\n").into_bytes(),
            })
            .collect(),
        applied: Vec::new(),
        rehearsal: rehearsal(root),
    }
}

pub fn apply_confirmed(review: Review) -> Outcome {
    if !supported_environment() {
        return Outcome::Refused(Refusal::UnsupportedConfig);
    }
    let Ok(dir) = worker(&review.root) else {
        return Outcome::Refused(Refusal::InvalidProject);
    };
    let Ok(cli) = pinned_entry(&dir) else {
        return Outcome::Refused(Refusal::UnsupportedWrangler);
    };
    let Some(account) = review.target.account.clone() else {
        return Outcome::Refused(Refusal::MissingAccountId);
    };
    apply_with(review, &mut |args, dir, timeout| {
        pinned_command(&cli, Some(&account), args, dir, timeout)
    })
}

fn apply_with(
    plan: Review,
    run: &mut impl FnMut(&[&str], &Path, u64) -> Result<(i32, String), String>,
) -> Outcome {
    match attempt(plan, run) {
        Ok(outcome) => outcome,
        Err(why) => Outcome::Refused(why),
    }
}

fn attempt(
    plan: Review,
    run: &mut impl FnMut(&[&str], &Path, u64) -> Result<(i32, String), String>,
) -> Result<Outcome, Refusal> {
    if plan.pending.is_empty() {
        return Err(Refusal::NothingPending);
    }
    let refreshed = review_with(&plan.root, plan.target.clone(), run)?;
    if refreshed.pending != plan.pending || refreshed.applied != plan.applied {
        return Err(Refusal::Changed);
    }
    let dir = worker(&plan.root)?;
    let stage = Stage::prepare(&dir, &plan)?;
    let binding = plan.target.binding.as_str();
    let config = stage.config.as_str();
    confirm_identity(run, &dir, &plan.target, config)?;
    let (code, output) = run(
        &[
            "wrangler",
            "d1",
            "time-travel",
            "info",
            binding,
            "--json",
            "--config",
            config,
        ],
        &dir,
        90,
    )
    .map_err(|_| Refusal::BookmarkUnavailable)?;
    if code != 0 {
        return Err(Refusal::BookmarkUnavailable);
    }
    let bookmark = json_object(&output)
        .and_then(|v| {
            v.get("bookmark")
                .and_then(|v| v.as_str())
                .map(str::to_owned)
        })
        .filter(|v| v.trim() == v && crate::d1_bookmarks::looks_like_bookmark(v))
        .ok_or(Refusal::BookmarkUnavailable)?;
    save_bookmark(&plan.root, &plan.target, &bookmark).map_err(|_| Refusal::BookmarkNotSaved)?;
    if applied(run, &dir, binding, config)? != plan.applied {
        return Err(Refusal::Changed);
    }
    check_config(&dir, &plan.target)?;
    // Only the reviewed files exist in this config. Wrangler can't include
    // a migration added to the project's original directory after review.
    let attempted = run(
        &[
            "wrangler",
            "d1",
            "migrations",
            "apply",
            binding,
            "--remote",
            "--config",
            config,
        ],
        &dir,
        600,
    );
    let verified = matches!(attempted, Ok((0, _)))
        && applied(run, &dir, binding, config)
            .is_ok_and(|rows| plan.pending.iter().all(|file| rows.contains(&file.name)));
    Ok(if verified {
        Outcome::Verified { bookmark }
    } else {
        Outcome::Unconfirmed { bookmark }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "01234567-0123-0123-0123-0123456789ab";
    const ACCOUNT: &str = "0123456789abcdef0123456789abcdef";
    const BOOKMARK: &str = "0000000a-00000000-0000-0000-000000000000";
    const MIGRATION: &str = "0012_example.sql";

    struct Fixture {
        root: PathBuf,
        target: Candidate,
    }
    impl Fixture {
        fn setup() -> Self {
            let root = std::env::temp_dir().join(format!("osler-guard-{}", label()));
            let worker = crate::d1::worker_dir(&root);
            fs::create_dir_all(worker.join("migrations")).unwrap();
            fs::write(
                worker.join("migrations").join(MIGRATION),
                b"fixture, never executed",
            )
            .unwrap();
            let config = format!("[[d1_databases]]\nbinding = \"DB\"\ndatabase_name = \"school-db\"\ndatabase_id = \"{ID}\"\n");
            fs::write(worker.join("wrangler.toml"), &config).unwrap();
            let target = Candidate {
                name: "school-db".into(),
                binding: "DB".into(),
                id: ID.into(),
                account: Some(ACCOUNT.into()),
                migration_dir: "migrations".into(),
                config_hash: config_hash(config.as_bytes()),
            };
            Self { root, target }
        }
        fn review(&self) -> Review {
            review_with(&self.root, self.target.clone(), &mut |args, _, _| {
                match args {
                    ["wrangler", "d1", "info", "DB", "--json", "--config", "wrangler.toml"] => Ok(identity(ID)),
                    ["wrangler", "d1", "execute", "DB", "--remote", "--json", "--config", "wrangler.toml", "--command", TRACKER_SELECT] => Ok(rows(&[])),
                    _ => panic!("review tried an unexpected command: {args:?}"),
                }
            }).unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn rows(names: &[&str]) -> (i32, String) {
        (0, serde_json::json!([{"success":true,"results":names.iter().map(|name| serde_json::json!({"name":name})).collect::<Vec<_>>()}]).to_string())
    }
    fn identity(id: &str) -> (i32, String) {
        (
            0,
            serde_json::json!({"uuid": id, "name":"school-db"}).to_string(),
        )
    }

    #[test]
    fn account_discovery_cannot_choose_from_multiple_accounts() {
        let good = serde_json::json!({"loggedIn":true,"accounts":[{"id":ACCOUNT}]}).to_string();
        assert_eq!(single_account(&good).as_deref(), Some(ACCOUNT));
        let many = serde_json::json!({"loggedIn":true,"accounts":[{"id":ACCOUNT},{"id":"abcdef0123456789abcdef0123456789"}]}).to_string();
        assert!(single_account(&many).is_none());
        assert!(single_account(r#"{"loggedIn":false,"accounts":[]}"#).is_none());
    }

    #[test]
    fn review_of_an_uninitialized_tracker_is_read_only_and_holds_exact_plan() {
        let fixture = Fixture::setup();
        let plan = fixture.review();
        assert_eq!(plan.pending().collect::<Vec<_>>(), [MIGRATION]);
        assert_eq!(plan.rehearsal(), Rehearsal::Missing);
        assert!(!fixture.root.join(".osler-admin").exists());
        assert!(!crate::d1::worker_dir(&fixture.root)
            .join(".wrangler")
            .exists());
    }

    #[test]
    fn mismatched_identity_and_failed_select_do_not_form_a_review() {
        let fixture = Fixture::setup();
        let wrong = review_with(&fixture.root, fixture.target.clone(), &mut |args, _, _| {
            assert_eq!(args[2], "info");
            Ok(identity("76543210-0123-0123-0123-0123456789ab"))
        });
        assert!(matches!(wrong, Err(Refusal::IdentityMismatch)));
        let missing = review_with(&fixture.root, fixture.target.clone(), &mut |args, _, _| {
            if args[2] == "info" {
                Ok(identity(ID))
            } else {
                Ok((1, rows(&[]).1))
            }
        });
        assert!(matches!(missing, Err(Refusal::UnknownHistory)));
    }

    #[test]
    fn edits_to_reviewed_sql_or_remote_history_cancel_before_any_apply() {
        let fixture = Fixture::setup();
        let changed_file = fixture.review();
        fs::write(
            crate::d1::worker_dir(&fixture.root)
                .join("migrations")
                .join(MIGRATION),
            b"different fixture",
        )
        .unwrap();
        let outcome = apply_with(changed_file, &mut |args, _, _| match args[2] {
            "info" => Ok(identity(ID)),
            "execute" => Ok(rows(&[])),
            _ => panic!("unexpected dispatch"),
        });
        assert!(matches!(outcome, Outcome::Refused(Refusal::Changed)));
        let changed_history = fixture.review();
        let outcome = apply_with(changed_history, &mut |args, _, _| match args[2] {
            "info" => Ok(identity(ID)),
            "execute" if args.last() == Some(&TRACKER_SELECT) => Ok(rows(&["d1_migrations"])),
            "execute" => Ok(rows(&[MIGRATION])),
            _ => panic!("unexpected dispatch"),
        });
        assert!(matches!(outcome, Outcome::Refused(Refusal::Changed)));
        let changed_config = fixture.review();
        let path = crate::d1::worker_dir(&fixture.root).join("wrangler.toml");
        fs::OpenOptions::new()
            .append(true)
            .open(path)
            .unwrap()
            .write_all(b"# changed\n")
            .unwrap();
        let outcome = apply_with(changed_config, &mut |_, _, _| {
            panic!("unexpected launch after config change")
        });
        assert!(matches!(outcome, Outcome::Refused(Refusal::Changed)));
    }

    #[test]
    fn a_failed_bookmark_and_a_malformed_history_both_stop_before_dispatch() {
        let fixture = Fixture::setup();
        for fail_remote in [true, false] {
            let plan = fixture.review();
            let history = crate::d1_bookmarks::bookmark_file(&fixture.root);
            fs::create_dir_all(history.parent().unwrap()).unwrap();
            fs::write(&history, b"malformed bookmark history").unwrap();
            let outcome = apply_with(plan, &mut |args, _, _| match args[2] {
                "info" => Ok(identity(ID)),
                "execute" => Ok(rows(&[])),
                "time-travel" => Ok((
                    i32::from(fail_remote),
                    serde_json::json!({"bookmark":BOOKMARK}).to_string(),
                )),
                _ => panic!("unexpected dispatch"),
            });
            let expected = if fail_remote {
                Refusal::BookmarkUnavailable
            } else {
                Refusal::BookmarkNotSaved
            };
            assert!(matches!(outcome, Outcome::Refused(actual) if actual == expected));
            assert_eq!(fs::read(&history).unwrap(), b"malformed bookmark history");
        }
    }

    #[test]
    fn confirmed_dispatch_uses_only_the_frozen_files_and_saves_the_bookmark_first() {
        for mode in ["verified", "failed", "unreadable-postcheck"] {
            let fixture = Fixture::setup();
            let plan = fixture.review();
            let mut dispatched = false;
            let outcome = apply_with(plan, &mut |args, dir, _| match args[2] {
                "info" => Ok(identity(ID)),
                "execute" if dispatched && mode == "unreadable-postcheck" => {
                    Ok((1, "blocked after apply".into()))
                }
                "execute" if !dispatched => Ok(rows(&[])),
                "execute" if args.last() == Some(&TRACKER_SELECT) => Ok(rows(&["d1_migrations"])),
                "execute" => Ok(rows(&[MIGRATION])),
                "time-travel" => Ok((0, serde_json::json!({"bookmark":BOOKMARK}).to_string())),
                "migrations" => {
                    assert!(!dispatched);
                    assert_eq!(
                        &args[..7],
                        [
                            "wrangler",
                            "d1",
                            "migrations",
                            "apply",
                            "DB",
                            "--remote",
                            "--config"
                        ]
                    );
                    let file = dir.join(args[7]);
                    let sql = file.parent().unwrap().join("migrations");
                    assert_eq!(fs::read_dir(&sql).unwrap().count(), 1);
                    assert_eq!(
                        fs::read(sql.join(MIGRATION)).unwrap(),
                        b"fixture, never executed"
                    );
                    assert!(fs::read_to_string(&file).unwrap().contains(ID));
                    assert_eq!(
                        crate::d1_bookmarks::read_undo_points(&fixture.root, 5).unwrap()[0]
                            .bookmark,
                        BOOKMARK
                    );
                    dispatched = true;
                    Ok((i32::from(mode == "failed"), "fixture completed".into()))
                }
                _ => panic!("unexpected invocation"),
            });
            assert!(dispatched);
            assert_eq!(
                fs::read_dir(crate::d1::worker_dir(&fixture.root).join(".wrangler"))
                    .unwrap()
                    .count(),
                0
            );
            if mode == "verified" {
                assert!(matches!(outcome, Outcome::Verified { bookmark } if bookmark == BOOKMARK));
            } else {
                assert!(
                    matches!(outcome, Outcome::Unconfirmed { bookmark } if bookmark == BOOKMARK)
                );
            }
        }
    }
}
