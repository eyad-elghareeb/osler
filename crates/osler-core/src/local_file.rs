//! Atomic writes and nonblocking cross-process locks for local app state.

use fs2::FileExt;
use std::ffi::OsString;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Write};
use std::path::Path;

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
pub(crate) fn lock(path: &Path) -> io::Result<File> {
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
    FileExt::try_lock_exclusive(&f)?;
    Ok(f)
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
