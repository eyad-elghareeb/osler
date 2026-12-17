//! Offline Windows desktop transition transaction. Keeps the legacy shortcut,
//! CLI and registry path. It cannot install a release by itself: the packaged
//! installer must establish the target and supervise actual process health.

use crate::core_sync::{guarded_path, linked};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

const GUI: &str = "osler-admin.exe";
const CLI: &str = "osler.exe";
const SETTINGS: &str = "app-settings.json";
const REGISTRY: &str = "instances.json";
const JOURNAL: &str = ".osler-native-transition";
const OLD_GUI: &str = "old-gui.exe";
const NEW_GUI: &str = "new-gui.exe";
const OLD_SETTINGS: &str = "old-settings.json";
const NEW_SETTINGS: &str = "new-settings.json";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Roots {
    install: PathBuf,
    config: PathBuf,
}

impl Roots {
    /// Only the installer resolves these paths, in the installing user's
    /// session. A real acceptance run must establish this resolves the original
    /// install scope and uses the existing shortcut and uninstaller identity.
    pub fn existing(install: &Path, config: &Path) -> Result<Self, String> {
        fn directory(path: &Path) -> Result<PathBuf, String> {
            let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
            if linked(&meta) || !meta.is_dir() {
                return Err("Installation or profile folder is not a regular directory.".into());
            }
            path.canonicalize().map_err(|e| e.to_string())
        }
        let install = directory(install)?;
        let config = directory(config)?;
        if install.starts_with(&config) || config.starts_with(&install) {
            return Err("Installation and profile roots must be separate.".into());
        }
        Ok(Self { install, config })
    }
}

type Hash = [u8; 32];

pub struct SettingsStage {
    before: Option<Hash>,
    bytes: Vec<u8>,
}

/// Bind the import to the current native settings bytes. A caller cannot
/// replace settings that changed in the time between import and install.
pub fn stage_profile(
    roots: &Roots,
    legacy: &crate::profile_bridge::TauriProfile,
) -> Result<Option<SettingsStage>, String> {
    let previous = if guarded_path(&roots.config, SETTINGS, false)?.is_some() {
        Some(fs::read(roots.config.join(SETTINGS)).map_err(|e| e.to_string())?)
    } else {
        None
    };
    let staged = legacy.stage_settings(previous.as_deref())?;
    Ok(staged.map(|bytes| SettingsStage {
        before: previous.as_deref().map(hash),
        bytes,
    }))
}
fn hash(bytes: &[u8]) -> Hash {
    Sha256::digest(bytes).into()
}

fn inspect(root: &Path, file: &str) -> Result<Option<Hash>, String> {
    if guarded_path(root, file, false)?.is_none() {
        return Ok(None);
    }
    let mut input = fs::File::open(root.join(file)).map_err(|e| e.to_string())?;
    let mut digest = Sha256::new();
    let mut chunk = [0; 64 * 1024];
    loop {
        let n = input.read(&mut chunk).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        digest.update(&chunk[..n]);
    }
    Ok(Some(digest.finalize().into()))
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
struct Record {
    version: u8,
    install: PathBuf,
    config: PathBuf,
    old_gui: Hash,
    new_gui: Hash,
    cli: Hash,
    old_settings: Option<Hash>,
    new_settings: Option<Hash>,
    registry: Option<Hash>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Installed,
    RolledBack(String),
    RecoveryNeeded(String),
}

fn sync_dir(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    fs::File::open(path)
        .and_then(|d| d.sync_all())
        .map_err(|e| e.to_string())?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn copy_once(src: &Path, dest: &Path) -> Result<(), String> {
    let mut input = fs::File::open(src).map_err(|e| e.to_string())?;
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut output = options.open(dest).map_err(|e| e.to_string())?;
    std::io::copy(&mut input, &mut output).map_err(|e| e.to_string())?;
    output.sync_all().map_err(|e| e.to_string())
}

fn write_once(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|e| e.to_string())?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|e| e.to_string())
}

fn journal(roots: &Roots) -> Result<PathBuf, String> {
    if guarded_path(&roots.install, JOURNAL, true)?.is_none() {
        return Err("No transition journal exists for this installation.".into());
    }
    Ok(roots.install.join(JOURNAL))
}

fn checked(root: &Path, path: &str, wanted: Option<Hash>) -> Result<(), String> {
    if inspect(root, path)? != wanted {
        return Err(format!(
            "{path} does not match its expected transition bytes."
        ));
    }
    Ok(())
}

fn create_state(
    roots: &Roots,
    candidate: &Path,
    installed_hash: Hash,
    candidate_hash: Hash,
    settings: Option<&SettingsStage>,
) -> Result<Record, String> {
    if installed_hash == candidate_hash {
        return Err("The candidate is already the installed build.".into());
    }
    checked(&roots.install, GUI, Some(installed_hash))?;
    let cli = inspect(&roots.install, CLI)?
        .ok_or("The current CLI is missing; this is not an eligible install.")?;
    let registry = inspect(&roots.config, REGISTRY)?;
    let old_settings = inspect(&roots.config, SETTINGS)?;
    if settings.is_some_and(|staged| staged.before != old_settings) {
        return Err("Native settings changed after profile review.".into());
    }
    let meta = fs::symlink_metadata(candidate).map_err(|e| e.to_string())?;
    if linked(&meta) || !meta.is_file() {
        return Err("The candidate is not a regular file.".into());
    }
    let dir = roots.install.join(JOURNAL);
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(&dir)
        .map_err(|e| format!("Could not create a fresh transition stage: {e}"))?;
    let result = (|| {
        copy_once(&roots.install.join(GUI), &dir.join(OLD_GUI))?;
        copy_once(candidate, &dir.join(NEW_GUI))?;
        if old_settings.is_some() {
            copy_once(&roots.config.join(SETTINGS), &dir.join(OLD_SETTINGS))?;
        }
        if let Some(settings) = settings {
            write_once(&dir.join(NEW_SETTINGS), &settings.bytes)?;
        }
        let record = Record {
            version: 1,
            install: roots.install.clone(),
            config: roots.config.clone(),
            old_gui: installed_hash,
            new_gui: candidate_hash,
            cli,
            old_settings,
            new_settings: settings.map(|staged| hash(&staged.bytes)),
            registry,
        };
        check_copies(&dir, &record)?;
        verify_originals(roots, &record)?;
        let marker = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
        write_once(&dir.join("journal.tmp"), &marker)?;
        fs::rename(dir.join("journal.tmp"), dir.join("journal.json")).map_err(|e| e.to_string())?;
        sync_dir(&dir)?;
        sync_dir(&roots.install)?;
        Ok(record)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&dir);
    }
    result
}

fn read(roots: &Roots) -> Result<Record, String> {
    let dir = journal(roots)?;
    if guarded_path(&dir, "journal.json", false)?.is_none() {
        return Err("The transition journal is incomplete.".into());
    }
    let input = fs::File::open(dir.join("journal.json")).map_err(|e| e.to_string())?;
    let record: Record = serde_json::from_reader(input.take(64 * 1024))
        .map_err(|_| "The transition journal is not readable.")?;
    if record.version != 1 || record.install != roots.install || record.config != roots.config {
        return Err("The transition journal does not belong to this installation.".into());
    }
    check_copies(&dir, &record)?;
    Ok(record)
}

fn check_copies(dir: &Path, record: &Record) -> Result<(), String> {
    checked(dir, OLD_GUI, Some(record.old_gui))?;
    checked(dir, NEW_GUI, Some(record.new_gui))?;
    checked(dir, OLD_SETTINGS, record.old_settings)?;
    checked(dir, NEW_SETTINGS, record.new_settings)
}

fn verify_originals(roots: &Roots, record: &Record) -> Result<(), String> {
    checked(&roots.install, GUI, Some(record.old_gui))?;
    checked(&roots.config, SETTINGS, record.old_settings)?;
    checked(&roots.install, CLI, Some(record.cli))?;
    checked(&roots.config, REGISTRY, record.registry)
}

fn replace(
    root: &Path,
    name: &str,
    from: &Path,
    before: Option<Hash>,
    after: Hash,
) -> Result<(), String> {
    checked(root, name, before)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let step = format!(".osler-transition-{}-{now}.stage", std::process::id());
    let temp = root.join(&step);
    let result = (|| {
        copy_once(from, &temp)?;
        checked(root, &step, Some(after))?;
        checked(root, name, before)?;
        fs::rename(&temp, root.join(name)).map_err(|e| e.to_string())?;
        sync_dir(root)?;
        checked(root, name, Some(after))
    })();
    if temp.exists() {
        let _ = fs::remove_file(temp);
    }
    result
}

fn finish(roots: &Roots, marker: &str) -> Result<(), String> {
    let dir = journal(roots)?;
    if guarded_path(&dir, marker, false)?.is_none() {
        write_once(&dir.join(marker), b"verified\n")?;
        sync_dir(&dir)?;
    }
    Ok(())
}

/// Recover an unfinished transition only if the current files still match
/// the journal. Never overwrite later edits or unrelated installs.
pub fn recover(roots: &Roots) -> Result<(), String> {
    let record = read(roots)?;
    let dir = journal(roots)?;
    if guarded_path(&dir, "completed", false)?.is_some() {
        return Err("This transition already completed.".into());
    }
    checked(&roots.install, CLI, Some(record.cli))?;
    checked(&roots.config, REGISTRY, record.registry)?;
    let actual_gui = inspect(&roots.install, GUI)?;
    let actual_settings = inspect(&roots.config, SETTINGS)?;
    if actual_gui != Some(record.old_gui) && actual_gui != Some(record.new_gui)
        || (actual_settings != record.old_settings
            && (record.new_settings.is_none() || actual_settings != record.new_settings))
    {
        return Err("The installation or profile contains changes outside this transition.".into());
    }
    if actual_gui == Some(record.new_gui) {
        replace(
            &roots.install,
            GUI,
            &dir.join(OLD_GUI),
            actual_gui,
            record.old_gui,
        )?;
    }
    if actual_settings != record.old_settings {
        if let Some(old) = record.old_settings {
            replace(
                &roots.config,
                SETTINGS,
                &dir.join(OLD_SETTINGS),
                actual_settings,
                old,
            )?;
        } else {
            checked(&roots.config, SETTINGS, actual_settings)?;
            fs::remove_file(roots.config.join(SETTINGS)).map_err(|e| e.to_string())?;
            sync_dir(&roots.config)?;
        }
    }
    verify_originals(roots, &record)?;
    finish(roots, "restored")
}

/// Remove only this transaction's known private artifacts, after verifying
/// the terminal state. Never sweep or remove the current install/user data.
pub fn cleanup(roots: &Roots) -> Result<(), String> {
    let record = read(roots)?;
    let dir = journal(roots)?;
    let completed = guarded_path(&dir, "completed", false)?.is_some();
    let restored = guarded_path(&dir, "restored", false)?.is_some();
    match (completed, restored) {
        (true, false) => {
            checked(&roots.install, GUI, Some(record.new_gui))?;
            checked(
                &roots.config,
                SETTINGS,
                record.new_settings.or(record.old_settings),
            )?;
            checked(&roots.install, CLI, Some(record.cli))?;
            checked(&roots.config, REGISTRY, record.registry)?;
        }
        (false, true) => verify_originals(roots, &record)?,
        _ => return Err("Do not remove a transition before its final state is verified.".into()),
    }
    let names = [
        OLD_GUI,
        NEW_GUI,
        OLD_SETTINGS,
        NEW_SETTINGS,
        "journal.json",
        "completed",
        "restored",
    ];
    let paths = fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .map(|item| {
            let item = item.map_err(|e| e.to_string())?;
            let name = item.file_name();
            let name = name.to_str().ok_or("Unexpected transition artifact.")?;
            if !names.contains(&name) || guarded_path(&dir, name, false)?.is_none() {
                return Err("Unexpected transition artifact; nothing was removed.".into());
            }
            Ok(item.path())
        })
        .collect::<Result<Vec<_>, String>>()?;
    for path in paths {
        fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    fs::remove_dir(&dir).map_err(|e| e.to_string())?;
    sync_dir(&roots.install)
}

/// Preflight is a supervised launch of the staged candidate with read-only
/// profile overrides. Installed health checks the real entry point after the
/// swap. Both callbacks must return only after their probe child has exited,
/// so recovery can replace the file even on Windows.
pub fn transition(
    roots: &Roots,
    candidate: &Path,
    installed_hash: Hash,
    candidate_hash: Hash,
    stage_settings: Option<&SettingsStage>,
    preflight: impl FnOnce(&Path, Option<&Path>) -> Result<(), String>,
    installed_health: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<Outcome, String> {
    let record = create_state(
        roots,
        candidate,
        installed_hash,
        candidate_hash,
        stage_settings,
    )?;
    let dir = journal(roots)?;
    let settings = record.new_settings.map(|_| dir.join(NEW_SETTINGS));
    let result = (|| {
        preflight(&dir.join(NEW_GUI), settings.as_deref())?;
        check_copies(&dir, &record)?;
        verify_originals(roots, &record)?;
        if let (Some(new), Some(source)) = (record.new_settings, settings.as_deref()) {
            replace(&roots.config, SETTINGS, source, record.old_settings, new)?;
        }
        // The old entry point is unchanged until the private candidate and
        // profile have been verified. Replace the executable last.
        replace(
            &roots.install,
            GUI,
            &dir.join(NEW_GUI),
            Some(record.old_gui),
            record.new_gui,
        )?;
        installed_health(&roots.install.join(GUI))?;
        checked(&roots.install, GUI, Some(record.new_gui))?;
        checked(&roots.install, CLI, Some(record.cli))?;
        checked(&roots.config, REGISTRY, record.registry)?;
        checked(
            &roots.config,
            SETTINGS,
            record.new_settings.or(record.old_settings),
        )?;
        finish(roots, "completed")
    })();
    Ok(match result {
        Ok(()) => Outcome::Installed,
        Err(error) => match recover(roots) {
            Ok(()) => Outcome::RolledBack(error),
            Err(recovery) => {
                Outcome::RecoveryNeeded(format!("{error} Recovery did not complete: {recovery}"))
            }
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        base: PathBuf,
        roots: Roots,
        candidate: PathBuf,
    }
    impl Fixture {
        fn new() -> Self {
            let base = std::env::temp_dir().join(format!(
                "transition-{}-{:?}",
                std::process::id(),
                std::thread::current().id()
            ));
            let install = base.join("existing-install");
            let config = base.join("existing-config");
            fs::create_dir_all(&install).unwrap();
            fs::create_dir(&config).unwrap();
            let candidate = base.join("candidate.exe");
            fs::write(&candidate, b"new native").unwrap();
            fs::write(install.join(GUI), b"old tauri").unwrap();
            fs::write(install.join(CLI), b"existing cli").unwrap();
            fs::write(
                config.join(REGISTRY),
                br#"{"two":["instance 1","instance 2"]}"#,
            )
            .unwrap();
            fs::write(config.join(SETTINGS), b"existing settings").unwrap();
            Self {
                roots: Roots::existing(&install, &config).unwrap(),
                candidate,
                base,
            }
        }
        fn run(
            &self,
            preflight: impl FnOnce(&Path, Option<&Path>) -> Result<(), String>,
            installed: impl FnOnce(&Path) -> Result<(), String>,
        ) -> Outcome {
            transition(
                &self.roots,
                &self.candidate,
                hash(b"old tauri"),
                hash(b"new native"),
                Some(&SettingsStage {
                    before: Some(hash(b"existing settings")),
                    bytes: b"merged settings".to_vec(),
                }),
                preflight,
                installed,
            )
            .unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    #[test]
    fn staged_probe_keeps_legacy_live_and_switches_only_after_verified() {
        let f = Fixture::new();
        let before = fs::read(f.roots.config.join(REGISTRY)).unwrap();
        let outcome = f.run(
            |candidate, settings| {
                assert_eq!(fs::read(candidate).unwrap(), b"new native");
                assert_eq!(fs::read(settings.unwrap()).unwrap(), b"merged settings");
                assert_eq!(
                    fs::read(f.roots.config.join(SETTINGS)).unwrap(),
                    b"existing settings"
                );
                assert_eq!(fs::read(f.roots.install.join(GUI)).unwrap(), b"old tauri");
                Ok(())
            },
            |installed| {
                assert_eq!(installed, f.roots.install.join(GUI));
                assert_eq!(fs::read(installed).unwrap(), b"new native");
                assert_eq!(
                    fs::read(f.roots.install.join(CLI)).unwrap(),
                    b"existing cli"
                );
                Ok(())
            },
        );
        assert_eq!(outcome, Outcome::Installed);
        assert_eq!(fs::read(f.roots.config.join(REGISTRY)).unwrap(), before);
        assert!(recover(&f.roots).is_err());
        cleanup(&f.roots).unwrap();
        assert!(!f.roots.install.join(JOURNAL).exists());
    }

    #[test]
    fn failed_post_launch_and_interrupted_partial_commit_recover_the_originals() {
        let f = Fixture::new();
        assert!(matches!(
            f.run(|_, _| Ok(()), |_| Err("probe failed".into())),
            Outcome::RolledBack(_)
        ));
        assert_eq!(fs::read(f.roots.install.join(GUI)).unwrap(), b"old tauri");
        assert_eq!(
            fs::read(f.roots.config.join(SETTINGS)).unwrap(),
            b"existing settings"
        );
        drop(f);
        let f = Fixture::new();
        let r = create_state(
            &f.roots,
            &f.candidate,
            hash(b"old tauri"),
            hash(b"new native"),
            Some(&SettingsStage {
                before: Some(hash(b"existing settings")),
                bytes: b"merged settings".to_vec(),
            }),
        )
        .unwrap();
        let dir = journal(&f.roots).unwrap();
        replace(
            &f.roots.config,
            SETTINGS,
            &dir.join(NEW_SETTINGS),
            r.old_settings,
            r.new_settings.unwrap(),
        )
        .unwrap();
        // A killed parent left the settings write, but not the GUI swap.
        recover(&f.roots).unwrap();
        assert_eq!(fs::read(f.roots.install.join(GUI)).unwrap(), b"old tauri");
        assert_eq!(
            fs::read(f.roots.config.join(SETTINGS)).unwrap(),
            b"existing settings"
        );
    }
}
