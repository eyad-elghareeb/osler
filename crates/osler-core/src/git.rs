// git.rs — the working-tree facts both windows need.
//
// The Tauri app grew these inside its own command module, shelling out to git
// with a private helper. The native window needs the same three answers, so the
// implementation lives here and the Tauri commands call through: one version of
// the parsing, one place to fix it, and no second copy to drift.
//
// Reads and the four writes that follow them: stage, commit, push, pull. The
// writes keep the sentences the Tauri app already produced, because those are
// what the owner reads when a push is refused.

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

/// Run git with a deadline, returning the whole output so a failure can quote
/// the exit status. A push that hangs on a credential prompt must not hold a
/// worker thread for ever.
pub fn run_timed(
    root: &Path,
    args: &[&str],
    secs: u64,
) -> Result<std::process::Output, String> {
    use std::io::Read;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| format!("Failed to spawn git: {e}"))?;
    let start = Instant::now();
    let timeout = Duration::from_secs(secs);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut stdout = Vec::new();
                let mut stderr = Vec::new();
                if let Some(out) = child.stdout.as_mut() {
                    let _ = out.read_to_end(&mut stdout);
                }
                if let Some(err) = child.stderr.as_mut() {
                    let _ = err.read_to_end(&mut stderr);
                }
                return Ok(std::process::Output {
                    status,
                    stdout,
                    stderr,
                });
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    return Err(format!("git did not finish within {secs} seconds"));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// A failed git command, in pieces.
///
/// The wrapper sentence around it is ours, so each window writes it in its own
/// language; git's own words stay English inside the brackets, because that is
/// the tool talking. Keeping the pieces apart is what makes that possible.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    /// "push", "pull", "commit" — the verb the window names the action by.
    pub verb: String,
    /// Git's exit status, as git prints it.
    pub status: String,
    /// Git's reason, not its hint.
    pub detail: String,
}

impl Failure {
    /// The sentence the Tauri app shows, unchanged from what it showed before
    /// the wrapper was split out.
    pub fn english(&self) -> String {
        format!("Git {} failed ({}): {}", self.verb, self.status, self.detail)
    }
}

/// Turn a failed git exit into something the owner can act on.
///
/// Git puts the reason on stderr, and the last line is often a hint rather than
/// the reason: a refused push ends with `git push --set-upstream origin master`,
/// which tells the owner nothing about why it failed. So a `fatal:` or `error:`
/// line wins, and the last non-empty line is only the fallback.
pub fn describe_failure(verb: &str, out: &std::process::Output) -> Failure {
    let stderr = String::from_utf8_lossy(&out.stderr);
    let stdout = String::from_utf8_lossy(&out.stdout);
    let lines: Vec<&str> = stderr
        .lines()
        .chain(stdout.lines())
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let detail = lines
        .iter()
        .rev()
        .find(|l| l.starts_with("fatal:") || l.starts_with("error:"))
        .or_else(|| lines.last())
        .copied()
        .unwrap_or("no reason was reported");
    Failure {
        verb: verb.to_string(),
        status: out.status.to_string(),
        detail: detail.to_string(),
    }
}

/// The English sentence, for the Tauri app.
pub fn failure(verb: &str, out: &std::process::Output) -> String {
    describe_failure(verb, out).english()
}

/// Stage exactly these paths. Returns how many were asked for, which is what
/// the Tauri command reports back.
pub fn add(root: &Path, paths: &[String]) -> Result<usize, String> {
    let mut args: Vec<&str> = vec!["add"];
    args.extend(paths.iter().map(|p| p.as_str()));
    run(root, &args)?;
    Ok(paths.len())
}

/// The paths `git_commit` stages before it commits: the content folder, the
/// manifest and the sources. Staging them together is what the Tauri app has
/// always done, and a project that lacks one of them fails the same way it did
/// there rather than silently committing half of it.
pub const COMMIT_PATHS: [&str; 3] = ["public/osler-content", "package.json", "src/"];

/// The message used when the owner leaves the field empty.
pub const DEFAULT_COMMIT_MESSAGE: &str = "Content update via Osler Admin";

/// Stage the content paths and commit them. Returns the message that was used,
/// which is the default sentence when the field was blank.
pub fn commit(root: &Path, message: &str) -> Result<String, String> {
    for path in COMMIT_PATHS {
        run(root, &["add", path])?;
    }
    let msg = if message.trim().is_empty() {
        DEFAULT_COMMIT_MESSAGE.to_string()
    } else {
        message.to_string()
    };
    run(root, &["commit", "-m", &msg])?;
    Ok(msg)
}

/// Push the current branch to its upstream. A non-zero exit is a failed push
/// (auth, non-fast-forward, protected branch) and must be reported as one: git
/// writes the reason to stderr, and reporting success would tell the owner
/// their content shipped when nothing left the machine.
pub fn push(root: &Path) -> Result<String, Failure> {
    push_timeout(root, 60)
}

/// The same, with the caller's own deadline: a deploy gives the push 20 seconds
/// and carries on if it does not make it.
pub fn push_timeout(root: &Path, secs: u64) -> Result<String, Failure> {
    let out = run_timed(root, &["push"], secs).map_err(|e| Failure {
        verb: "push".to_string(),
        status: "no exit".to_string(),
        detail: format!("git did not finish: {e}"),
    })?;
    if !out.status.success() {
        return Err(describe_failure("push", &out));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Pull the current branch. Same rule: a non-zero exit is a failure.
pub fn pull(root: &Path) -> Result<String, Failure> {
    let out = run_timed(root, &["pull"], 60).map_err(|e| Failure {
        verb: "pull".to_string(),
        status: "no exit".to_string(),
        detail: format!("git did not finish: {e}"),
    })?;
    if !out.status.success() {
        return Err(describe_failure("pull", &out));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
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

    /// A repository with the three paths `commit` stages, and one commit so a
    /// push has something to send.
    fn content_repo(tag: &str) -> std::path::PathBuf {
        let dir = repo(tag);
        std::fs::create_dir_all(dir.join("public/osler-content")).unwrap();
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("public/osler-content/page.json"), "{}").unwrap();
        std::fs::write(dir.join("src/lib.rs"), "").unwrap();
        std::fs::write(dir.join("package.json"), "{}").unwrap();
        dir
    }

    #[test]
    fn staging_names_exactly_what_was_asked_for() {
        let dir = repo("add");
        std::fs::write(dir.join("one.txt"), "1").unwrap();
        std::fs::write(dir.join("two.txt"), "2").unwrap();
        let staged = add(&dir, &["one.txt".to_string(), "two.txt".to_string()]).unwrap();
        assert_eq!(staged, 2);
        let entries = status(&dir).unwrap();
        assert!(entries.iter().any(|e| e.path == "one.txt" && e.status == "A"));
        assert!(entries.iter().any(|e| e.path == "two.txt"));
    }

    #[test]
    fn a_commit_uses_the_message_given_and_the_default_when_it_is_blank() {
        let dir = content_repo("commit");
        let used = commit(&dir, "Content update via Osler Admin").unwrap();
        assert_eq!(used, "Content update via Osler Admin");
        let log = run(&dir, &["log", "-1", "--pretty=%s"]).unwrap();
        assert_eq!(log.trim(), "Content update via Osler Admin");

        std::fs::write(dir.join("public/osler-content/page.json"), "{\"a\":1}").unwrap();
        let used = commit(&dir, "   ").unwrap();
        assert_eq!(used, DEFAULT_COMMIT_MESSAGE, "a blank field uses the default sentence");
        let log = run(&dir, &["log", "-1", "--pretty=%s"]).unwrap();
        assert_eq!(log.trim(), DEFAULT_COMMIT_MESSAGE);
    }

    #[test]
    fn a_push_reaches_the_remote_and_a_pull_brings_a_commit_back() {
        // Two clones of one bare remote, so the push and the pull are real git
        // transfers over the filesystem rather than a mocked result.
        let base = temp_dir("push");
        let bare = base.join("remote.git");
        std::fs::create_dir_all(&bare).unwrap();
        git_ok(&bare, &["init", "-q", "--bare"]);

        let a = content_repo("push-a");
        git_ok(&a, &["remote", "add", "origin", bare.to_str().unwrap()]);
        git_ok(&a, &["add", "-A"]);
        git_ok(&a, &["commit", "-q", "-m", "first"]);
        git_ok(&a, &["push", "-q", "-u", "origin", "HEAD"]);

        let b = base.join("clone-b");
        let out = Command::new("git")
            .args(["clone", "-q", bare.to_str().unwrap(), b.to_str().unwrap()])
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        git_ok(&b, &["config", "user.email", "t@example.com"]);
        git_ok(&b, &["config", "user.name", "Test"]);

        std::fs::write(a.join("public/osler-content/page.json"), "{\"b\":2}").unwrap();
        commit(&a, "second").unwrap();
        push(&a).expect("a clean fast-forward push succeeds");

        let pulled = pull(&b).expect("the clone can pull it back");
        assert!(pulled.contains("page.json"), "pull output: {pulled}");
        let seen = std::fs::read_to_string(b.join("public/osler-content/page.json")).unwrap();
        assert_eq!(seen, "{\"b\":2}");
    }

    #[test]
    fn a_refused_push_is_reported_as_a_failure_with_gits_own_reason() {
        // A remote that does not exist: git exits non-zero. The old code
        // returned success here, which told the owner their content shipped.
        let dir = content_repo("push-fail");
        let missing = temp_dir("push-fail-nowhere").join("nothing.git");
        git_ok(&dir, &["remote", "add", "origin", missing.to_str().unwrap()]);
        git_ok(&dir, &["add", "-A"]);
        git_ok(&dir, &["commit", "-q", "-m", "first"]);
        let err = push(&dir).unwrap_err();
        assert_eq!(err.verb, "push");
        assert!(err.english().starts_with("Git push failed"), "{}", err.english());
        assert!(
            err.detail.starts_with("fatal:") || err.detail.starts_with("error:"),
            "git's own reason should be quoted: {}",
            err.detail
        );
        assert!(
            !err.detail.contains("git push --set-upstream"),
            "the hint is not the reason: {}",
            err.detail
        );
    }

    #[test]
    fn a_failure_quotes_the_reason_rather_than_gits_hint() {
        // The shape git actually produces for a refused push: the reason on one
        // line, advice under it.
        let out = std::process::Output {
            status: {
                #[cfg(unix)]
                {
                    use std::os::unix::process::ExitStatusExt;
                    std::process::ExitStatus::from_raw(128 << 8)
                }
                #[cfg(not(unix))]
                {
                    std::process::Command::new("git")
                        .arg("--version")
                        .output()
                        .unwrap()
                        .status
                }
            },
            stdout: b"".to_vec(),
            stderr: b"fatal: '/tmp/x.git' does not appear to be a git repository\nTo https://example/x\n  git push --set-upstream origin master\n".to_vec(),
        };
        let described = describe_failure("push", &out);
        let msg = described.english();
        assert!(msg.starts_with("Git push failed"), "{msg}");
        assert_eq!(described.verb, "push");
        assert!(described.detail.contains("does not appear"), "{}", described.detail);
        assert!(
            msg.contains("does not appear to be a git repository"),
            "the reason, not the hint: {msg}"
        );
    }

    #[test]
    fn a_pull_in_a_folder_that_is_not_a_repository_says_so() {
        let dir = temp_dir("pull-fail");
        let err = pull(&dir).unwrap_err();
        assert_eq!(err.verb, "pull");
        assert!(err.english().starts_with("Git pull failed"), "{}", err.english());
    }
}
