//! A recovery ledger is separate from legacy file copies. Publishing a ledger
//! means its before-images were verified. It does not mean a restore ran.

use super::{digest, excluded, fingerprint, guarded_path, Plan, ReviewTarget};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

const BASE: &str = ".osler-local-recovery";
const VERSION: u8 = 1;

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
struct Entry {
    path: String,
    before: Option<[u8; 32]>,
    after: [u8; 32],
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
struct Ledger {
    version: u8,
    root: PathBuf,
    config: [u8; 32],
    entries: Vec<Entry>,
    missing_dirs: Vec<String>,
}

fn permitted(path: &str) -> bool {
    if path == "package.json" {
        return true;
    }
    if excluded(path) {
        return false;
    }
    crate::core_sync::CORE_FILES
        .iter()
        .chain(super::LOCAL_EXTRA_FILES)
        .any(|p| *p == path)
        || crate::core_sync::CORE_DIRS
            .iter()
            .chain(super::LOCAL_EXTRA_DIRS)
            .any(|dir| {
                path.strip_prefix(dir)
                    .and_then(|rest| rest.strip_prefix('/'))
                    .is_some_and(|rest| !rest.is_empty())
            })
}

fn parent_dirs(path: &str) -> impl Iterator<Item = &str> {
    path.match_indices('/').map(move |(end, _)| &path[..end])
}

fn missing_dirs(root: &Path, entries: &[Entry]) -> Result<Vec<String>, String> {
    let mut dirs = std::collections::BTreeSet::new();
    for entry in entries.iter().filter(|e| e.before.is_none()) {
        for dir in parent_dirs(&entry.path) {
            if guarded_path(root, dir, true)?.is_none() {
                dirs.insert(dir.to_owned());
            }
        }
    }
    Ok(dirs.into_iter().collect())
}

// Record directories this patch actually creates. Undo never removes an
// existing directory or removes a directory recursively.
fn create_parents(root: &Path, base: &str, ledger: &Ledger, path: &str) -> Result<(), String> {
    for dir in parent_dirs(path) {
        if guarded_path(root, dir, true)?.is_some() {
            continue;
        }
        let index = ledger
            .missing_dirs
            .binary_search_by(|candidate| candidate.as_str().cmp(dir))
            .map_err(|_| format!("{dir} disappeared after review."))?;
        fs::create_dir(root.join(dir)).map_err(|e| format!("Cannot create {dir}: {e}"))?;
        let marker = format!("{base}/{index}.created-dir");
        let outcome = guarded_path(root, &marker, false)
            .and_then(|_| write_private(&root.join(marker), dir.as_bytes()));
        if let Err(error) = outcome {
            fs::remove_dir(root.join(dir))
                .map_err(|e| format!("Could not record or remove {dir}: {error}; {e}"))?;
            return Err(format!(
                "Could not record newly created directory {dir}: {error}"
            ));
        }
    }
    Ok(())
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = options.open(path).map_err(|e| e.to_string())?;
    out.write_all(bytes)
        .and_then(|_| out.sync_all())
        .map_err(|e| e.to_string())
}

fn private_dir(path: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path).map_err(|e| e.to_string())
}

fn ledger_path(id: &str) -> Result<String, String> {
    let stamp = id
        .strip_prefix("v1-")
        .ok_or("Not a local recovery snapshot ID.")?;
    if stamp.is_empty() || stamp.len() > 39 || !stamp.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Not a local recovery snapshot ID.".into());
    }
    Ok(format!("{BASE}/{id}"))
}

fn validate(target: &ReviewTarget, base: &str, ledger: &Ledger) -> Result<(), String> {
    if ledger.version != VERSION
        || ledger.root != target.path()
        || ledger.config != target.config_digest()
        || ledger.entries.is_empty()
    {
        return Err("The snapshot does not match this instance or recovery format.".into());
    }
    let mut seen = std::collections::BTreeSet::new();
    for (index, entry) in ledger.entries.iter().enumerate() {
        if !permitted(&entry.path)
            || !seen.insert(entry.path.to_ascii_lowercase())
            || entry.before == Some(entry.after)
        {
            return Err("The snapshot lists an invalid or duplicate change.".into());
        }
        guarded_path(target.path(), &entry.path, false)?;
        let backup = format!("{base}/{index}.before");
        if fingerprint(target.path(), &backup).map_err(|_| "Could not read the snapshot file.")?
            != entry.before
        {
            return Err(format!(
                "The snapshot is incomplete or damaged: {}.",
                entry.path
            ));
        }
    }
    let mut previous = None;
    for dir in &ledger.missing_dirs {
        if previous.is_some_and(|p: &String| p >= dir)
            || !ledger
                .entries
                .iter()
                .any(|e| e.before.is_none() && parent_dirs(&e.path).any(|p| p == dir))
        {
            return Err("The recovery snapshot lists an invalid directory.".into());
        }
        guarded_path(target.path(), dir, true)?;
        previous = Some(dir);
    }
    Ok(())
}

fn open(target: &ReviewTarget, id: &str) -> Result<Ledger, String> {
    let base = ledger_path(id)?;
    let manifest = format!("{base}/manifest.json");
    if guarded_path(target.path(), &manifest, false)?.is_none() {
        return Err("The complete snapshot manifest was not found.".into());
    }
    let ledger: Ledger = serde_json::from_reader(
        fs::File::open(target.path().join(&manifest)).map_err(|e| e.to_string())?,
    )
    .map_err(|_| "The snapshot manifest is invalid.")?;
    validate(target, &base, &ledger)?;
    Ok(ledger)
}

/// Capture every before-image, including the exact prior dependency manifest,
/// before a caller can write any reviewed framework file. An absent before-image
/// is explicit, so undo can safely distinguish additions from replacements.
fn prepare(plan: &Plan) -> Result<String, String> {
    let target = ReviewTarget::read(&plan.target)?;
    if target != plan.identity || plan.reviewed.is_empty() {
        return Err("The reviewed instance is not ready to apply.".into());
    }
    for entry in &plan.reviewed {
        if !permitted(&entry.path)
            || fingerprint(target.path(), &entry.path)
                .map_err(|_| "A reviewed path could not be read.")?
                != entry.before
        {
            return Err(format!("{} changed since review.", entry.path));
        }
    }
    if guarded_path(target.path(), BASE, true)?.is_none() {
        private_dir(&target.path().join(BASE))?;
    }
    guarded_path(target.path(), BASE, true)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let id = format!("v1-{stamp}");
    let base = ledger_path(&id)?;
    private_dir(&target.path().join(&base))?;
    let mut ledger = Ledger {
        version: VERSION,
        root: target.path().to_owned(),
        config: target.config_digest(),
        entries: plan
            .reviewed
            .iter()
            .map(|entry| Entry {
                path: entry.path.clone(),
                before: entry.before,
                after: entry.after,
            })
            .collect(),
        missing_dirs: Vec::new(),
    };
    ledger.missing_dirs = missing_dirs(target.path(), &ledger.entries)?;
    for (index, entry) in ledger.entries.iter().enumerate() {
        if let Some(before) = entry.before {
            if guarded_path(target.path(), &entry.path, false)?.is_none() {
                return Err(format!("{} no longer exists.", entry.path));
            }
            let bytes = fs::read(target.path().join(&entry.path)).map_err(|e| e.to_string())?;
            if digest(&bytes) != before {
                return Err(format!(
                    "{} changed while saving its recovery copy.",
                    entry.path
                ));
            }
            let backup = format!("{base}/{index}.before");
            guarded_path(target.path(), &backup, false)?;
            write_private(&target.path().join(backup), &bytes)?;
        }
    }
    validate(&target, &base, &ledger)?;
    if ReviewTarget::read(target.path())? != target {
        return Err("The instance changed while saving its recovery copy.".into());
    }
    let marker = format!("{base}/manifest.json");
    guarded_path(target.path(), &marker, false)?;
    write_private(
        &target.path().join(marker),
        &serde_json::to_vec(&ledger).map_err(|e| e.to_string())?,
    )?;
    if open(&target, &id)? != ledger {
        return Err("The snapshot could not be read back exactly as saved.".into());
    }
    Ok(id)
}

/// Outcome gets an ID even if a write may have landed before verification
/// failed. The UI must never present `error` as success or as "nothing changed".
#[derive(Debug, PartialEq, Eq)]
pub struct OperationReport {
    pub snapshot_id: String,
    pub verified_files: usize,
    pub error: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct RollbackPlan {
    target: ReviewTarget,
    snapshot_id: String,
    ledger: Ledger,
    states: Vec<Option<[u8; 32]>>,
    created_dirs: Vec<String>,
}

impl RollbackPlan {
    pub fn target(&self) -> &Path {
        self.target.path()
    }
    pub fn snapshot_id(&self) -> &str {
        &self.snapshot_id
    }
    /// (path, remove an addition) for files still needing undo.
    pub fn created_dirs(&self) -> impl Iterator<Item = &str> {
        self.created_dirs.iter().map(String::as_str)
    }
    pub fn changes(&self) -> impl Iterator<Item = (&str, bool)> {
        self.ledger
            .entries
            .iter()
            .zip(&self.states)
            .filter_map(|(e, state)| {
                (*state != e.before).then_some((e.path.as_str(), e.before.is_none()))
            })
    }
}

fn current(root: &Path, path: &str) -> Result<Option<[u8; 32]>, String> {
    fingerprint(root, path).map_err(|_| format!("Could not verify {path}."))
}

fn assert_target(target: &ReviewTarget) -> Result<(), String> {
    if ReviewTarget::read(target.path())? != *target {
        return Err("The instance changed during the local operation.".into());
    }
    Ok(())
}

// Stage privately inside the snapshot. If the process stops between writing
// and atomic publish, a staging file stays in recovery storage, never in the
// framework tree. A patch cannot add a file with an overwrite fallback.
fn install(
    root: &Path,
    base: &str,
    path: &str,
    bytes: &[u8],
    before: Option<[u8; 32]>,
) -> Result<(), String> {
    if current(root, path)? != before {
        return Err(format!(
            "{path} changed before the write; it was not overwritten."
        ));
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let stage_path = format!("{base}/write-{}-{stamp}.stage", std::process::id());
    if guarded_path(root, &stage_path, false)?.is_some() {
        return Err("The local staging path is already in use.".into());
    }
    let staging = root.join(stage_path);
    let target = root.join(path);
    let result = (|| {
        write_private(&staging, bytes)?;
        let metadata = guarded_path(root, path, false)?;
        if current(root, path)? != before {
            return Err(format!("{path} changed before the staged write."));
        }
        if let Some(metadata) = metadata {
            fs::set_permissions(&staging, metadata.permissions()).map_err(|e| e.to_string())?;
            fs::rename(&staging, &target).map_err(|e| format!("Could not replace {path}: {e}"))
        } else {
            fs::hard_link(&staging, &target).map_err(|e| format!("Could not add {path}: {e}"))
        }
    })();
    let cleanup = match fs::remove_file(&staging) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Could not remove local staging file: {e}")),
    };
    result.and(cleanup)
}

pub fn apply(plan: &Plan) -> Result<OperationReport, String> {
    apply_with(plan, |_, _| Ok(()))
}

fn apply_with(
    plan: &Plan,
    mut before_write: impl FnMut(usize, &str) -> Result<(), String>,
) -> Result<OperationReport, String> {
    let _operation = crate::core_sync::INSTANCE_UPDATE_LOCK
        .lock()
        .map_err(|_| "A local operation stopped unexpectedly.")?;
    if super::check(&plan.source, &plan.target).as_ref() != Ok(plan) {
        return Err("The source or instance changed since review. Compare again.".into());
    }
    let snapshot_id = prepare(plan)?;
    let target = &plan.identity;
    let base = ledger_path(&snapshot_id)?;
    let ledger = open(target, &snapshot_id)?;
    let mut report = OperationReport {
        snapshot_id,
        verified_files: 0,
        error: None,
    };
    let result = (|| {
        for (index, entry) in plan.reviewed.iter().enumerate() {
            before_write(index, &entry.path)?;
            assert_target(target)?;
            let bytes = if entry.path == "package.json" {
                plan.merged_manifest
                    .as_ref()
                    .ok_or("Missing reviewed manifest merge.")?
                    .clone()
            } else {
                if guarded_path(&plan.source, &entry.path, false)?.is_none() {
                    return Err(format!(
                        "{} is no longer present in the source.",
                        entry.path
                    ));
                }
                fs::read(plan.source.join(&entry.path)).map_err(|e| e.to_string())?
            };
            if digest(&bytes) != entry.after {
                return Err(format!(
                    "{} no longer matches the reviewed source.",
                    entry.path
                ));
            }
            if entry.before.is_none() {
                create_parents(target.path(), &base, &ledger, &entry.path)?;
            }
            install(target.path(), &base, &entry.path, &bytes, entry.before)?;
            if current(target.path(), &entry.path)? != Some(entry.after) {
                return Err(format!("Could not verify the write to {}.", entry.path));
            }
            report.verified_files += 1;
        }
        assert_target(target)?;
        for entry in &plan.reviewed {
            if current(target.path(), &entry.path)? != Some(entry.after) {
                return Err(format!("{} changed before final verification.", entry.path));
            }
        }
        Ok(())
    })();
    report.error = result.err();
    Ok(report)
}

/// Discover snapshots after a restart. An ID is not proof of recoverability;
/// `review_rollback` verifies all before-images and the current target state.
pub fn snapshot_ids(root: &Path) -> Result<Vec<String>, String> {
    let target = ReviewTarget::read(root)?;
    if guarded_path(target.path(), BASE, true)?.is_none() {
        return Ok(Vec::new());
    }
    let mut ids = Vec::new();
    for entry in fs::read_dir(target.path().join(BASE)).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let Some(id) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Ok(base) = ledger_path(&id) else {
            continue;
        };
        if guarded_path(target.path(), &format!("{base}/manifest.json"), false)
            .is_ok_and(|m| m.is_some())
        {
            ids.push(id);
        }
    }
    ids.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| b.cmp(a)));
    Ok(ids)
}

/// Read-only. Untouched paths and paths already restored are both safe no-ops.
/// Unexpected edits, incomplete snapshots, and linked paths block all writes.
pub fn review_rollback(root: &Path, snapshot_id: &str) -> Result<RollbackPlan, String> {
    let target = ReviewTarget::read(root)?;
    let ledger = open(&target, snapshot_id)?;
    let mut states = Vec::with_capacity(ledger.entries.len());
    for entry in &ledger.entries {
        let state = current(target.path(), &entry.path)?;
        if state != entry.before && state != Some(entry.after) {
            return Err(format!(
                "{} changed outside this patch; undo would overwrite or remove unrelated work.",
                entry.path
            ));
        }
        states.push(state);
    }
    let base = ledger_path(snapshot_id)?;
    let mut created_dirs = Vec::new();
    for (index, dir) in ledger.missing_dirs.iter().enumerate() {
        let marker = format!("{base}/{index}.created-dir");
        if guarded_path(target.path(), &marker, false)?.is_some() {
            if current(target.path(), &marker)? != Some(digest(dir.as_bytes())) {
                return Err(format!("The recovery record for {dir} is damaged."));
            }
            if guarded_path(target.path(), dir, true)?.is_some() {
                created_dirs.push(dir.clone());
            }
        }
    }
    assert_target(&target)?;
    Ok(RollbackPlan {
        target,
        snapshot_id: snapshot_id.into(),
        ledger,
        states,
        created_dirs,
    })
}

pub fn rollback(plan: &RollbackPlan) -> Result<OperationReport, String> {
    let _operation = crate::core_sync::INSTANCE_UPDATE_LOCK
        .lock()
        .map_err(|_| "A local operation stopped unexpectedly.")?;
    if review_rollback(plan.target(), plan.snapshot_id()).as_ref() != Ok(plan) {
        return Err(
            "The instance or snapshot changed since undo review. Review undo again.".into(),
        );
    }
    let base = ledger_path(&plan.snapshot_id)?;
    let target = &plan.target;
    let mut report = OperationReport {
        snapshot_id: plan.snapshot_id.clone(),
        verified_files: 0,
        error: None,
    };
    let result = (|| {
        for (index, (entry, state)) in plan
            .ledger
            .entries
            .iter()
            .zip(&plan.states)
            .enumerate()
            .rev()
        {
            if *state == entry.before {
                continue;
            }
            assert_target(target)?;
            if current(target.path(), &entry.path)? != *state {
                return Err(format!("{} changed during undo.", entry.path));
            }
            if let Some(expected) = entry.before {
                let file = format!("{base}/{index}.before");
                if guarded_path(target.path(), &file, false)?.is_none() {
                    return Err(format!("The safety copy for {} was removed.", entry.path));
                }
                let old = fs::read(target.path().join(file)).map_err(|e| e.to_string())?;
                if digest(&old) != expected {
                    return Err(format!("The safety copy for {} was modified.", entry.path));
                }
                install(target.path(), &base, &entry.path, &old, *state)?;
            } else {
                fs::remove_file(target.path().join(&entry.path))
                    .map_err(|e| format!("Could not remove the added file {}: {e}", entry.path))?;
            }
            if current(target.path(), &entry.path)? != entry.before {
                return Err(format!("Could not verify undo for {}.", entry.path));
            }
            report.verified_files += 1;
        }
        assert_target(target)?;
        for entry in &plan.ledger.entries {
            if current(target.path(), &entry.path)? != entry.before {
                return Err(format!(
                    "{} changed before final undo verification.",
                    entry.path
                ));
            }
        }
        for dir in plan.created_dirs.iter().rev() {
            if guarded_path(target.path(), dir, true)?.is_some() {
                // remove_dir refuses nonempty directories, leaving unrelated work intact.
                fs::remove_dir(target.path().join(dir))
                    .map_err(|e| format!("The previously added directory {dir} was kept: {e}"))?;
            }
        }
        Ok(())
    })();
    report.error = result.err();
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_patch::tests::Fixture;

    #[test]
    fn snapshot_preserves_exact_bytes_and_records_absence() {
        let f = Fixture::new();
        f.put("source/src/app/index.ts", b"new bytes");
        f.put("source/src/app/added.ts", b"new path");
        let plan = f.check().unwrap();
        let id = prepare(&plan).unwrap();
        let ledger = open(&plan.identity, &id).unwrap();
        assert!(ledger.entries[0].before.is_none());
        assert_eq!(ledger.entries[1].before, Some(digest(b"same")));
        let before = plan.target.join(ledger_path(&id).unwrap()).join("1.before");
        assert_eq!(fs::read(&before).unwrap(), b"same");
        assert_eq!(
            fs::read(plan.target.join("src/app/index.ts")).unwrap(),
            b"same"
        );
        assert!(!plan.target.join("src/app/added.ts").exists());
        fs::write(before, b"corrupt").unwrap();
        assert!(open(&plan.identity, &id).is_err());
        assert!(open(&plan.identity, "../different-copy").is_err());
    }

    #[test]
    fn apply_and_rollback_restore_bytes_and_file_absence() {
        let f = Fixture::new();
        f.put("source/src/app/index.ts", b"reviewed replacement");
        f.put("source/src/app/new/nested/f.ts", b"reviewed addition");
        let previous_pkg =
            b"{\n \"name\": \"instance\", \"dependencies\": { \"base\": \"1\" }\n}\n";
        f.put("instance/package.json", previous_pkg);
        f.put(
            "source/package.json",
            br#"{"dependencies":{"base":"2","new":"1"}}"#,
        );
        f.put("instance/src/personal.ts", b"untouched local file");
        f.put("source/src/.env.local", b"excluded unshared value");
        let plan = f.check().unwrap();
        let report = apply(&plan).unwrap();
        assert_eq!(report.error, None);
        assert_eq!(report.verified_files, 3);
        assert_eq!(
            fs::read(plan.target.join("src/app/index.ts")).unwrap(),
            b"reviewed replacement"
        );
        assert_eq!(
            fs::read(plan.target.join("src/app/new/nested/f.ts")).unwrap(),
            b"reviewed addition"
        );
        assert_eq!(
            snapshot_ids(&plan.target).unwrap(),
            vec![report.snapshot_id.clone()]
        );
        let undo = review_rollback(&plan.target, &report.snapshot_id).unwrap();
        assert_eq!(
            undo.changes().collect::<Vec<_>>(),
            vec![
                ("src/app/index.ts", false),
                ("src/app/new/nested/f.ts", true),
                ("package.json", false)
            ]
        );
        let restored = rollback(&undo).unwrap();
        assert_eq!(restored.error, None);
        assert_eq!(restored.verified_files, 3);
        assert_eq!(
            fs::read(plan.target.join("src/app/index.ts")).unwrap(),
            b"same"
        );
        assert_eq!(
            fs::read(plan.target.join("package.json")).unwrap(),
            previous_pkg
        );
        assert_eq!(
            fs::read(plan.target.join("public/osler.config.json")).unwrap(),
            b"{ }\n"
        );
        assert_eq!(
            fs::read(plan.target.join("src/personal.ts")).unwrap(),
            b"untouched local file"
        );
        assert!(!plan.target.join("src/app/new/nested/f.ts").exists());
        assert!(!plan.target.join("src/.env.local").exists());
        assert!(!plan.target.join("src/app/new").exists());
        let no_op = review_rollback(&plan.target, &report.snapshot_id).unwrap();
        assert_eq!(no_op.changes().count(), 0);
    }

    #[test]
    fn interrupted_apply_can_be_undone_without_overwriting_later_edits() {
        let f = Fixture::new();
        f.put("source/src/app/index.ts", b"replacement");
        f.put("source/src/app/new.ts", b"addition");
        let plan = f.check().unwrap();
        let id = prepare(&plan).unwrap();
        // Emulate exit after the first operation with the real write primitive.
        install(
            &plan.target,
            &ledger_path(&id).unwrap(),
            "src/app/index.ts",
            b"replacement",
            Some(digest(b"same")),
        )
        .unwrap();
        let undo = review_rollback(&plan.target, &id).unwrap();
        assert_eq!(
            undo.changes().collect::<Vec<_>>(),
            vec![("src/app/index.ts", false)]
        );
        f.put("instance/src/app/index.ts", b"user edit after undo review");
        assert!(rollback(&undo).is_err());
        assert!(review_rollback(&plan.target, &id).is_err());
        assert_eq!(
            fs::read(plan.target.join("src/app/index.ts")).unwrap(),
            b"user edit after undo review"
        );
        assert!(!plan.target.join("src/app/new.ts").exists());
        f.put("instance/src/app/index.ts", b"replacement");
        let undo = review_rollback(&plan.target, &id).unwrap();
        assert_eq!(rollback(&undo).unwrap().error, None);
        assert_eq!(
            fs::read(plan.target.join("src/app/index.ts")).unwrap(),
            b"same"
        );
    }

    #[test]
    fn source_change_or_snapshot_corruption_refuses_before_writes() {
        let f = Fixture::new();
        f.put("source/src/app/index.ts", b"replacement");
        let plan = f.check().unwrap();
        f.put("source/src/app/index.ts", b"drift");
        assert!(apply(&plan).is_err());
        assert!(!plan.target.join(BASE).exists());
        f.put("source/src/app/index.ts", b"replacement");
        let report = apply(&plan).unwrap();
        let undo = review_rollback(&plan.target, &report.snapshot_id).unwrap();
        let base = ledger_path(&report.snapshot_id).unwrap();
        fs::write(plan.target.join(base).join("0.before"), b"corrupt").unwrap();
        assert!(rollback(&undo).is_err());
        assert_eq!(
            fs::read(plan.target.join("src/app/index.ts")).unwrap(),
            b"replacement"
        );
    }

    #[test]
    fn partial_report_has_verified_count_and_usable_recovery_id() {
        let f = Fixture::new();
        f.put("source/src/app/index.ts", b"replacement");
        f.put("source/src/app/new.ts", b"addition");
        let plan = f.check().unwrap();
        let partial = apply_with(&plan, |index, _| {
            if index == 1 {
                Err("fixture stops the second write".into())
            } else {
                Ok(())
            }
        })
        .unwrap();
        assert_eq!(
            partial.error.as_deref(),
            Some("fixture stops the second write")
        );
        assert_eq!(partial.verified_files, 1);
        assert_eq!(
            snapshot_ids(&plan.target).unwrap(),
            vec![partial.snapshot_id.clone()]
        );
        let review = review_rollback(&plan.target, &partial.snapshot_id).unwrap();
        assert_eq!(
            review.changes().collect::<Vec<_>>(),
            vec![("src/app/index.ts", false)]
        );
        assert_eq!(rollback(&review).unwrap().error, None);
        assert_eq!(
            fs::read(plan.target.join("src/app/index.ts")).unwrap(),
            b"same"
        );
        assert!(!plan.target.join("src/app/new.ts").exists());
    }

    #[test]
    fn stale_review_writes_no_snapshot() {
        let f = Fixture::new();
        f.put("source/src/app/index.ts", b"new bytes");
        let plan = f.check().unwrap();
        f.put("instance/src/app/index.ts", b"newer than review");
        assert!(prepare(&plan).is_err());
        assert!(!plan.target.join(BASE).exists());
    }
}
