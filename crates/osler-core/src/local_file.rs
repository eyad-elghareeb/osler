//! Atomic writes and cross-process locks for local app state.

use fs2::FileExt;
use std::ffi::OsString;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::time::{Duration, Instant};

pub(crate) fn is_link(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Junctions and other reparse points also redirect a path.
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

pub(crate) fn regular_or_missing(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && !is_link(&meta) => Ok(true),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a regular file",
        )),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

fn parent(path: &Path) -> io::Result<&Path> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "no containing directory"))?;
    let meta = fs::symlink_metadata(parent)?;
    if !meta.is_dir() || is_link(&meta) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "linked or invalid containing directory",
        ));
    }
    Ok(parent)
}

/// The returned handle owns the lock. Keep the lock file after unlocking so
/// concurrent processes can never lock different files at the same path.
/// How long a writer waits for another instance to finish before it gives up.
/// Long enough that a second window saving the same file is invisible to the
/// user, short enough that a genuinely stuck writer does not hang the app.
const LOCK_WAIT: Duration = Duration::from_secs(2);
const LOCK_RETRY: Duration = Duration::from_millis(10);

pub(crate) fn lock(path: &Path) -> io::Result<File> {
    lock_within(path, LOCK_WAIT)
}

/// Take the lock, waiting up to `wait` for whoever holds it.
///
/// The syscall stays non-blocking so a caller can never sleep inside the
/// kernel; the waiting is here, bounded and visible. A second window saving
/// while the first is still writing used to surface as "Resource temporarily
/// unavailable", which tells a user nothing they can act on and looks like a
/// corrupt file rather than a moment of contention.
fn lock_within(path: &Path, wait: Duration) -> io::Result<File> {
    let dir = parent(path)?;
    let mut name = OsString::from(".");
    name.push(
        path.file_name()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "no file name"))?,
    );
    name.push(".lock");
    let lock = dir.join(name);
    regular_or_missing(&lock)?;
    let f = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock)?;
    let deadline = Instant::now() + wait;
    loop {
        match FileExt::try_lock_exclusive(&f) {
            Ok(()) => return Ok(f),
            Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    return Err(io::Error::new(
                        io::ErrorKind::WouldBlock,
                        format!(
                            "another instance is writing {}; waited {}s for it to finish",
                            path.display(),
                            wait.as_secs_f32()
                        ),
                    ));
                }
                std::thread::sleep(LOCK_RETRY);
            }
            Err(err) => return Err(err),
        }
    }
}

pub(crate) fn replace(path: &Path, text: &str) -> io::Result<()> {
    let dir = parent(path)?;
    regular_or_missing(path)?;
    let mut staged = tempfile::NamedTempFile::new_in(dir)?;
    staged.write_all(text.as_bytes())?;
    staged.as_file().sync_all()?;
    staged.persist(path).map_err(|err| err.error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "osler-local-file-{name}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_second_writer_waits_its_turn_instead_of_failing() {
        let dir = scratch("turn");
        let target = dir.join("state.json");
        let done = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..2 {
            let target = target.clone();
            let done = done.clone();
            handles.push(std::thread::spawn(move || {
                // The first holder keeps the lock long enough that the second
                // thread is guaranteed to find it taken.
                let held = lock(&target).expect("both writers must be able to lock");
                std::thread::sleep(Duration::from_millis(60));
                done.fetch_add(1, Ordering::SeqCst);
                drop(held);
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
        assert_eq!(done.load(Ordering::SeqCst), 2, "both writers finished");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_lock_still_held_after_the_deadline_names_the_other_writer() {
        let dir = scratch("deadline");
        let target = dir.join("state.json");
        let held = lock(&target).unwrap();
        let err = lock_within(&target, Duration::from_millis(50)).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::WouldBlock);
        let message = err.to_string();
        assert!(message.contains("another instance is writing"), "{message}");
        assert!(
            message.contains("state.json"),
            "the message names the file: {message}"
        );
        assert!(
            !message.contains("Resource temporarily unavailable"),
            "{message}"
        );
        drop(held);
        // Once the holder is gone the same call succeeds, so the error is about
        // contention and not a wedged lock file.
        assert!(lock_within(&target, Duration::from_millis(50)).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }
}
