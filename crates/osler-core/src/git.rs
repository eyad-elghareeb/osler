// git.rs — the working-tree facts both windows need.
//
// The Tauri app grew these inside its own command module, shelling out to git
// with a private helper. The native window needs the same three answers, so the
// implementation lives here and the Tauri commands call through: one version of
// the parsing, one place to fix it, and no second copy to drift.
//
// Reads only. Staging, committing, pushing and pulling move here next, on the
// same shape.

use std::path::Path;
use std::process::Command;

/// One row of `git status --porcelain=v1`: the two-letter XY code, the path, and
/// the untouched line, which the Tauri window's own table still shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatusEntry {
    pub status: String,
    pub path: String,
    pub raw: String,
}

/// Run git in `root` and return its stdout. A failed command returns git's own
/// stderr, because "fatal: not a git repository" is the answer the user needs,
/// not an io error.
pub fn run(root: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(root);
    // Windows: no console window may flash when the app shells out.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

/// The `origin` URL, empty when the project has no remote configured.
pub fn remote(root: &Path) -> Result<String, String> {
    match run(root, &["config", "--get", "remote.origin.url"]) {
        Ok(s) => Ok(s.trim().to_string()),
        // An unset key is git exiting 1 with nothing on stderr, which is not a
        // failure the user should see: a project can have no remote yet.
        Err(e) if e.is_empty() => Ok(String::new()),
        Err(e) => Err(e),
    }
}

/// The checked-out branch. A detached HEAD answers `HEAD`, as git does.
pub fn branch(root: &Path) -> Result<String, String> {
    let s = run(root, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    Ok(s.trim().to_string())
}

/// Every changed path, in git's own order.
///
/// A line shorter than four bytes is not a porcelain row (`git status` can emit
/// a lone newline); it is skipped rather than turned into an entry with an empty
/// path. Renames keep git's `old -> new` form in the path, which is what the
/// Tauri table has always shown.
pub fn status(root: &Path) -> Result<Vec<StatusEntry>, String> {
    let out = run(root, &["status", "--porcelain=v1"])?;
    Ok(parse_porcelain(&out))
}

/// The parser on its own, so the row shapes git actually writes are testable
/// without a repository on disk.
pub fn parse_porcelain(text: &str) -> Vec<StatusEntry> {
    text.lines()
        .filter_map(|line| {
            if line.len() < 4 {
                return None;
            }
            let raw = line.trim();
            let status = line[..2].trim().to_string();
            let path = line[3..].to_string();
            Some(StatusEntry {
                status,
                path,
                raw: raw.to_string(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "osler-git-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn git_ok(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git runs");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// A real repository, because the point of this module is what git prints,
    /// not what a fixture says it prints.
    fn repo(tag: &str) -> std::path::PathBuf {
        let dir = temp_dir(tag);
        git_ok(&dir, &["init", "-q"]);
        git_ok(&dir, &["config", "user.email", "t@example.com"]);
        git_ok(&dir, &["config", "user.name", "Test"]);
        dir
    }

    #[test]
    fn porcelain_rows_split_into_status_and_path() {
        let rows = parse_porcelain(" M src/app.rs\n?? new.txt\nR  old.rs -> new.rs\n D gone.rs\n");
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0].status, "M");
        assert_eq!(rows[0].path, "src/app.rs");
        assert_eq!(rows[1].status, "??");
        assert_eq!(rows[1].path, "new.txt");
        assert_eq!(rows[2].status, "R");
        assert_eq!(rows[2].path, "old.rs -> new.rs");
        assert_eq!(rows[3].status, "D");
    }

    #[test]
    fn a_stray_newline_is_not_an_entry() {
        assert!(parse_porcelain("\n\n").is_empty());
        assert!(parse_porcelain("").is_empty());
    }

    #[test]
    fn a_clean_tree_has_no_entries_and_a_dirty_one_names_the_file() {
        let dir = repo("status");
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        let dirty = status(&dir).unwrap();
        assert_eq!(dirty.len(), 1);
        assert_eq!(dirty[0].status, "??");
        assert_eq!(dirty[0].path, "a.txt");

        git_ok(&dir, &["add", "a.txt"]);
        git_ok(&dir, &["commit", "-q", "-m", "first"]);
        assert!(status(&dir).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_branch_and_the_remote_come_from_the_repository() {
        let dir = repo("facts");
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        git_ok(&dir, &["add", "a.txt"]);
        git_ok(&dir, &["commit", "-q", "-m", "first"]);
        // The default branch name depends on the machine's git config, so the
        // assertion is that ours is reported, not that it is called anything.
        let branch = branch(&dir).unwrap();
        assert!(!branch.is_empty());
        assert_ne!(branch, "HEAD");
        git_ok(
            &dir,
            &["remote", "add", "origin", "https://github.com/x/y.git"],
        );
        assert_eq!(remote(&dir).unwrap(), "https://github.com/x/y.git");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_project_with_no_remote_answers_empty_rather_than_failing() {
        let dir = repo("noremote");
        assert_eq!(remote(&dir).unwrap(), "");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_folder_that_is_not_a_repository_reports_gits_own_words() {
        let dir = temp_dir("notrepo");
        let err = status(&dir).unwrap_err();
        assert!(
            err.to_lowercase().contains("not a git repository"),
            "unexpected error: {err}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
