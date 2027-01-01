//! Running a command and keeping what it said.
//!
//! Some commands are asked a question rather than started as a job: a
//! migration apply, a wrangler list, a probe. They have to finish, their output
//! is the answer, and they must not be able to hang the window that asked. So:
//! piped output, an optional line of stdin, a cap, and the exit code back with
//! everything it printed.

use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// The command a `.cmd` shim needs on Windows.
///
/// `npm` and `npx` are batch files there, so they only run through `cmd /C`;
/// `node` is a real executable and must not, because cmd re-parses its command
/// line.
pub fn platform_command(program: &str, args: &[&str], cwd: &Path) -> Command {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        if program.eq_ignore_ascii_case("node") {
            let mut c = Command::new(program);
            c.args(args);
            c
        } else {
            let mut c = Command::new("cmd");
            c.args(["/C", program]);
            c.args(args);
            c
        }
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = Command::new(program);
        c.args(args);
        c
    };
    cmd.current_dir(cwd);
    cmd
}

/// The character cmd.exe treats as syntax even inside quotes, if the
/// argument has one. Windows runs `npm`/`npx` through `cmd.exe` (they
/// are `.cmd` shims), so an argument carrying one of these — a database
/// or table name read back from a remote instance, a path under a
/// folder named with `&`, a SQL string with `%…%` — would be re-parsed
/// as a second command or silently expanded. Every cmd-routed spawn
/// refuses such an argument instead; this is the one spelling of the
/// rule (deploy's streaming runner uses it too).
pub fn shell_metacharacter(argument: &str) -> Option<char> {
    argument
        .chars()
        .find(|c| matches!(c, '&' | '|' | '<' | '>' | '^' | '%' | '"' | '\r' | '\n'))
}

/// Spawn with piped stdio, wait up to `secs`, and return the exit code with the
/// command's combined output.
pub fn run_captured(
    cmd: &mut Command,
    stdin_data: Option<&str>,
    secs: u64,
) -> Result<(i32, String), String> {
    // A cmd-routed spawn re-parses its command line; refuse the
    // arguments cmd would read as syntax before anything starts.
    #[cfg(windows)]
    {
        let program = cmd.get_program().to_string_lossy().to_lowercase();
        if program == "cmd" || program == "cmd.exe" {
            for arg in cmd.get_args() {
                if let Some(text) = arg.to_str() {
                    if let Some(bad) = shell_metacharacter(text) {
                        return Err(format!(
                            "Refusing to run: the argument {text:?} contains {bad:?}, which the Windows shell would read as syntax"
                        ));
                    }
                }
            }
        }
    }
    crate::prereq::apply_fresh_path(cmd);
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(if stdin_data.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
    let mut child = cmd.spawn().map_err(|e| format!("Failed to spawn: {e}"))?;
    if let (Some(mut sin), Some(data)) = (child.stdin.take(), stdin_data) {
        let _ = sin.write_all(data.as_bytes());
        let _ = sin.write_all(b"\n");
    }
    // EOF on stdin, so a command that asks a question does not wait for one.
    drop(child.stdin.take());

    let start = Instant::now();
    let timeout = Duration::from_secs(secs);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut out = String::new();
                if let Some(mut s) = child.stdout.take() {
                    let _ = std::io::Read::read_to_string(&mut s, &mut out);
                }
                if let Some(mut s) = child.stderr.take() {
                    let _ = std::io::Read::read_to_string(&mut s, &mut out);
                }
                return Ok((status.code().unwrap_or(-1), out));
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("Command timed out after {secs}s"));
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Process error: {e}"));
            }
        }
    }
}

/// `npx <args>` in a directory, run to completion.
pub fn npx(args: &[&str], cwd: &Path, secs: u64) -> Result<(i32, String), String> {
    let mut cmd = platform_command("npx", args, cwd);
    run_captured(&mut cmd, None, secs)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The cap is real: a command that outlives it is killed and reported.
    #[test]
    fn a_command_that_outlives_its_cap_is_killed() {
        let root = std::env::temp_dir();
        let mut cmd = platform_command("sleep", &["30"], &root);
        let started = Instant::now();
        let why = run_captured(&mut cmd, None, 1).unwrap_err();
        assert!(why.contains("timed out"), "{why}");
        assert!(started.elapsed() < Duration::from_secs(10), "the cap did not hold");
    }

    /// Output and the exit code come back together, both streams.
    #[test]
    fn the_output_and_the_exit_code_come_back() {
        let root = std::env::temp_dir();
        let mut ok = platform_command("sh", &["-c", "echo out; echo err 1>&2"], &root);
        let (code, out) = run_captured(&mut ok, None, 10).unwrap();
        assert_eq!(code, 0);
        assert!(out.contains("out"), "{out}");
        assert!(out.contains("err"), "{out}");
        let mut bad = platform_command("sh", &["-c", "exit 3"], &root);
        assert_eq!(run_captured(&mut bad, None, 10).unwrap().0, 3);
    }

    /// The cmd guard names the syntax characters and leaves ordinary
    /// wrangler/SQL arguments alone.
    #[test]
    fn shell_metacharacters_are_named() {
        for bad in ["x&calc", "x|calc", "x%PATH%", "x\"y", "x^y", "a<b", "a>b", "a\nb"] {
            assert!(shell_metacharacter(bad).is_some(), "{bad:?}");
        }
        for good in ["wrangler", "osler-cloud", "--command", "SELECT name FROM t WHERE x = 'y';", "C:\\Users\\a b\\f.sql"] {
            assert_eq!(shell_metacharacter(good), None, "{good:?}");
        }
    }

    /// A line of stdin reaches the command, and its end of input is closed so a
    /// prompt cannot wait for ever.
    #[test]
    fn stdin_is_fed_and_then_closed() {
        let root = std::env::temp_dir();
        let mut cmd = platform_command("cat", &[], &root);
        let (code, out) = run_captured(&mut cmd, Some("answer"), 10).unwrap();
        assert_eq!(code, 0);
        assert!(out.contains("answer"), "{out}");
    }
}
