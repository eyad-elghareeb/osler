//! Read-only local-source patch comparison. No Git, network, backups or writes.

use crate::core_sync::{
    guarded_path, is_protected_path, linked, ReviewTarget, CORE_DIRS, CORE_FILES,
};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

// Tauri's local patch scope includes AI Worker source and two of its build
// files. Do not change the separate GitHub path's scope as a side effect.
const LOCAL_EXTRA_DIRS: &[&str] = &["cloudflare/ai-worker/src"];
const LOCAL_EXTRA_FILES: &[&str] = &[
    "cloudflare/ai-worker/package.json",
    "cloudflare/ai-worker/tsconfig.json",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckError {
    InvalidSource,
    InvalidTarget,
    OverlappingFolders,
    MissingFramework,
    Unreadable,
    TargetChanged,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Change {
    pub path: String,
    pub added: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Plan {
    pub source: PathBuf,
    pub target: PathBuf,
    pub changes: Vec<Change>,
    pub added: usize,
    pub modified: usize,
}

fn excluded(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    is_protected_path(&path)
        || path.split('/').any(|part| {
            matches!(
                part,
                ".git" | ".env" | ".dev.vars" | "node_modules" | ".osler-backup" | ".osler-admin"
            ) || part.starts_with(".env.")
                || part.starts_with(".dev.vars.")
        })
}

fn fingerprint(root: &Path, relative: &str) -> Result<Option<[u8; 32]>, CheckError> {
    if guarded_path(root, relative, false)
        .map_err(|_| CheckError::Unreadable)?
        .is_none()
    {
        return Ok(None);
    }
    let mut file = File::open(root.join(relative)).map_err(|_| CheckError::Unreadable)?;
    let mut hash = Sha256::new();
    let mut buf = [0; 32 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|_| CheckError::Unreadable)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(Some(hash.finalize().into()))
}

fn paths(root: &Path) -> Result<BTreeSet<String>, CheckError> {
    let mut paths = BTreeSet::new();
    let mut dirs = Vec::new();
    for dir in CORE_DIRS.iter().chain(LOCAL_EXTRA_DIRS) {
        if guarded_path(root, dir, true)
            .map_err(|_| CheckError::Unreadable)?
            .is_some()
        {
            dirs.push(dir.to_string());
        }
    }
    while let Some(dir) = dirs.pop() {
        if guarded_path(root, &dir, true)
            .map_err(|_| CheckError::Unreadable)?
            .is_none()
        {
            return Err(CheckError::Unreadable);
        }
        for entry in fs::read_dir(root.join(&dir)).map_err(|_| CheckError::Unreadable)? {
            let entry = entry.map_err(|_| CheckError::Unreadable)?;
            let child = format!(
                "{dir}/{}",
                entry.file_name().to_str().ok_or(CheckError::Unreadable)?
            );
            if excluded(&child) {
                continue;
            }
            let meta = fs::symlink_metadata(entry.path()).map_err(|_| CheckError::Unreadable)?;
            if linked(&meta) {
                return Err(CheckError::Unreadable);
            }
            if meta.is_dir() {
                dirs.push(child);
            } else if meta.is_file() {
                paths.insert(child);
            } else {
                return Err(CheckError::Unreadable);
            }
        }
    }
    if paths.is_empty() {
        return Err(CheckError::MissingFramework);
    }
    for path in CORE_FILES.iter().chain(LOCAL_EXTRA_FILES) {
        if guarded_path(root, path, false)
            .map_err(|_| CheckError::Unreadable)?
            .is_some()
        {
            paths.insert(path.to_string());
        }
    }
    Ok(paths)
}

/// Compare existing source files only. Target-only files are never candidates.
pub fn check(source: &Path, target: &Path) -> Result<Plan, CheckError> {
    if source.as_os_str().is_empty() {
        return Err(CheckError::InvalidSource);
    }
    let source = source
        .canonicalize()
        .map_err(|_| CheckError::InvalidSource)?;
    if guarded_path(&source, "package.json", false)
        .ok()
        .flatten()
        .is_none()
        || guarded_path(&source, "src/app", true)
            .ok()
            .flatten()
            .is_none()
    {
        return Err(CheckError::InvalidSource);
    }
    let target = ReviewTarget::read(target).map_err(|_| CheckError::InvalidTarget)?;
    if source.starts_with(target.path()) || target.path().starts_with(&source) {
        return Err(CheckError::OverlappingFolders);
    }
    let mut changes = Vec::new();
    let mut added = 0;
    let mut seen = BTreeSet::new();
    for path in paths(&source)? {
        if !seen.insert(path.to_ascii_lowercase()) {
            return Err(CheckError::Unreadable);
        }
        let initial = fingerprint(&source, &path)?.ok_or(CheckError::Unreadable)?;
        let previous = fingerprint(target.path(), &path)?;
        if previous != Some(initial) {
            added += usize::from(previous.is_none());
            changes.push(Change {
                path,
                added: previous.is_none(),
            });
        }
    }
    if ReviewTarget::read(target.path()).ok().as_ref() != Some(&target) {
        return Err(CheckError::TargetChanged);
    }
    Ok(Plan {
        source,
        target: target.path().to_owned(),
        modified: changes.len() - added,
        added,
        changes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "local-plan-{}-{:?}",
                std::process::id(),
                std::thread::current().id()
            ));
            fs::create_dir(&dir).unwrap();
            let f = Self(dir);
            f.put("source/package.json", b"{}");
            f.put("source/src/app/index.ts", b"same");
            f.put("instance/package.json", b"{}");
            f.put("instance/public/osler.config.json", b"{ }\n");
            f.put("instance/src/app/index.ts", b"same");
            f
        }
        fn put(&self, path: &str, data: &[u8]) {
            let path = self.0.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, data).unwrap();
        }
        fn check(&self) -> Result<Plan, CheckError> {
            check(&self.0.join("source"), &self.0.join("instance"))
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn reports_changes_and_additions_without_touching_either_folder() {
        let f = Fixture::new();
        f.put("source/src/app/index.ts", b"new!");
        f.put("source/cloudflare/ai-worker/src/index.ts", b"worker");
        f.put("source/public/osler-content/sample.json", b"content");
        f.put("source/cloudflare/ai-worker/wrangler.toml", b"binding");
        f.put("source/src/.env.local", b"not a candidate");
        f.put("instance/src/local-only.ts", b"retained");
        let plan = f.check().unwrap();
        assert_eq!((plan.modified, plan.added), (1, 1));
        assert_eq!(
            plan.changes,
            vec![
                Change {
                    path: "cloudflare/ai-worker/src/index.ts".into(),
                    added: true
                },
                Change {
                    path: "src/app/index.ts".into(),
                    added: false
                }
            ]
        );
        assert_eq!(
            fs::read(plan.target.join("src/app/index.ts")).unwrap(),
            b"same"
        );
        assert_eq!(
            fs::read(plan.target.join("src/local-only.ts")).unwrap(),
            b"retained"
        );
        assert_eq!(
            fs::read(plan.target.join("public/osler.config.json")).unwrap(),
            b"{ }\n"
        );
        assert!(!plan.target.join("cloudflare").exists());
        assert!(!plan.target.join(".osler-backup").exists());
    }

    #[test]
    fn distinguishes_no_changes_empty_source_and_overlapping_folders() {
        let f = Fixture::new();
        assert!(f.check().unwrap().changes.is_empty());
        let nested = f.0.join("source/nested");
        f.put("source/nested/package.json", b"{}");
        f.put("source/nested/public/osler.config.json", b"{}");
        assert_eq!(
            check(&f.0.join("source"), &nested),
            Err(CheckError::OverlappingFolders)
        );
        fs::remove_file(f.0.join("source/src/app/index.ts")).unwrap();
        assert_eq!(f.check(), Err(CheckError::MissingFramework));
    }

    #[cfg(unix)]
    #[test]
    fn refuses_linked_framework_files_in_either_folder() {
        use std::os::unix::fs::symlink;
        let f = Fixture::new();
        f.put("outside", b"only a fixture");
        let link = f.0.join("source/src/app/link.ts");
        symlink(f.0.join("outside"), &link).unwrap();
        assert_eq!(f.check(), Err(CheckError::Unreadable));
        fs::remove_file(&link).unwrap();
        fs::write(&link, b"ordinary source").unwrap();
        symlink(f.0.join("outside"), f.0.join("instance/src/app/link.ts")).unwrap();
        assert_eq!(f.check(), Err(CheckError::Unreadable));
    }
}
