// runner.rs — the build/start runner: one process, its streamed log, and the
// stop that kills the tree it spawned.
//
// This lived in the Tauri command module, in a global static next to the
// commands that used it. The native window needs the same runner, so the state
// and the process handling live here and both windows call through.
//
// What is testable without spawning anything is tested here: the log ring, the
// status snapshot, and which package manager and arguments a run uses. What is
// not: that `bun run build` actually starts, that the log keeps up under a real
// build, and that the process-tree kill reaches the grandchild `next` spawns.
// Those are named in the batch report rather than claimed.

use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// How many log lines are kept. A four-minute Next build prints thousands; the
/// window shows the tail, and an unbounded Vec would grow for as long as the
/// process lives.
pub const LOG_CAP: usize = 2000;

/// Serialized into the Tauri app's JSON status, so the shape the frontend reads
/// stays what it was: stream, text, ts.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct LogLine {
    pub stream: String,
    pub text: String,
    pub ts: u64,
}

#[derive(Debug, Default, Clone)]
pub struct RunnerInner {
    pub kind: String,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub started_at: u64,
    pub ended_at: u64,
    pub logs: Vec<LogLine>,
    pub stop_requested: bool,
    pub child_pid: Option<u32>,
}

pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl RunnerInner {
    pub fn reset(&mut self, kind: &str) {
        self.kind = kind.to_string();
        self.running = true;
        self.exit_code = None;
        self.started_at = now_millis();
        self.ended_at = 0;
        self.logs.clear();
        self.stop_requested = false;
        self.child_pid = None;
    }

    /// Push one line, dropping the oldest when the cap is reached. A run that
    /// prints more than LOG_CAP lines keeps its most recent output, which is
    /// what the reader wants.
    pub fn push(&mut self, stream: &str, text: &str) {
        self.logs.push(LogLine {
            stream: stream.to_string(),
            text: text.to_string(),
            ts: now_millis(),
        });
        if self.logs.len() > LOG_CAP {
            let cut = self.logs.len() - LOG_CAP;
            self.logs.drain(0..cut);
        }
    }
}

/// The one runner slot. The latest spawn fills it; threads from an earlier spawn
/// keep writing but their writes are ignored once a new spawn resets it.
fn shared() -> &'static Arc<Mutex<RunnerInner>> {
    static SHARED: OnceLock<Arc<Mutex<RunnerInner>>> = OnceLock::new();
    SHARED.get_or_init(|| Arc::new(Mutex::new(RunnerInner::default())))
}

/// Poison-tolerant access: a panicked holder must not wedge the runner for the
/// rest of the session.
pub fn lock() -> std::sync::MutexGuard<'static, RunnerInner> {
    match shared().lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    }
}

/// A snapshot for the status command. Copying here means the UI never holds the
/// lock while it paints.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub kind: String,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub started_at: u64,
    pub ended_at: u64,
    pub stop_requested: bool,
    pub logs: Vec<LogLine>,
}

pub fn status() -> Snapshot {
    let g = lock();
    Snapshot {
        kind: g.kind.clone(),
        running: g.running,
        exit_code: g.exit_code,
        started_at: g.started_at,
        ended_at: g.ended_at,
        stop_requested: g.stop_requested,
        logs: g.logs.clone(),
    }
}

/// Which package manager and which arguments a run uses.
///
/// bun when it is installed, npm otherwise, and the same subcommand for both.
/// Kept as a function of the two answers so the choice is testable without
/// either being installed.
pub fn plan_for(kind: &str, has_bun: bool, has_npm: bool) -> Result<(String, Vec<String>), String> {
    let pm = if has_bun {
        "bun"
    } else if has_npm {
        "npm"
    } else {
        return Err("Neither bun nor npm found on PATH".to_string());
    };
    let sub = match kind {
        "build" => "build",
        "start" => "start",
        other => return Err(format!("Unknown runner kind: {other}")),
    };
    Ok((pm.to_string(), vec!["run".to_string(), sub.to_string()]))
}

/// Best-effort child-tree kill. `npm run build` spawns a grandchild (next), so
/// killing only the direct child orphans the server: /T on Windows, a
/// process-group kill on Unix.
pub fn kill_tree(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .output();
    }
    #[cfg(not(target_os = "windows"))]
    {
        // Negative PID targets the process group started by the shell.
        let _ = Command::new("kill")
            .args(["-TERM", &format!("-{pid}")])
            .output();
    }
}

/// Start a run. The resolved package-manager path is used rather than the bare
/// name, because PATH resolution differs between interactive and non-interactive
/// processes on Windows (nvm-windows).
pub fn spawn(kind: &str, root: &Path) -> Result<(), String> {
    let bun = which("bun");
    let npm = which("npm");
    let (pm, args) = plan_for(kind, bun.is_some(), npm.is_some())?;
    let pm_path = if pm == "bun" {
        bun.expect("checked above")
    } else {
        npm.expect("checked above")
    };

    lock().reset(kind);

    let mut cmd = Command::new(pm_path);
    cmd.args(&args)
        .current_dir(root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let pid = child.id();
    lock().child_pid = Some(pid);

    // One thread per stream: a build that writes a lot to stderr while stdout is
    // quiet would otherwise block on a full pipe.
    if let Some(out) = child.stdout.take() {
        stream_lines(out, "stdout");
    }
    if let Some(err) = child.stderr.take() {
        stream_lines(err, "stderr");
    }
    let child = Arc::new(Mutex::new(child));
    wait_for_exit(child);
    Ok(())
}

fn stream_lines<R: std::io::Read + Send + 'static>(reader: R, stream: &'static str) {
    std::thread::spawn(move || {
        use std::io::{BufRead, BufReader};
        let buf = BufReader::new(reader);
        for line in buf.lines() {
            let Ok(line) = line else { break };
            lock().push(stream, &line);
        }
    });
}

fn wait_for_exit(child: Arc<Mutex<Child>>) {
    std::thread::spawn(move || {
        let status = {
            let mut c = match child.lock() {
                Ok(c) => c,
                Err(p) => p.into_inner(),
            };
            c.wait()
        };
        let mut g = lock();
        // A stop already wrote its own ending; the exit of a killed process must
        // not overwrite it.
        if g.stop_requested {
            return;
        }
        g.running = false;
        g.ended_at = now_millis();
        g.child_pid = None;
        match status {
            Ok(s) => {
                g.exit_code = s.code();
                // Not `{:?}`: that printed `Some(0)` into the window's log.
                let text = match s.code() {
                    Some(code) => format!("Exited with code {code}"),
                    None => "Exited without a code".to_string(),
                };
                g.push("exit", &text);
            }
            Err(e) => {
                g.exit_code = Some(-1);
                g.push("exit", &format!("Failed to wait: {e}"));
            }
        }
    });
}

/// Stop the current run, if any. The PID is taken under the lock and killed
/// outside it, so a hung kill cannot wedge the runner.
pub fn stop() -> bool {
    let pid = {
        let mut g = lock();
        g.stop_requested = true;
        g.running = false;
        g.ended_at = now_millis();
        g.push("exit", "Stopped by user");
        g.child_pid.take()
    };
    if let Some(pid) = pid {
        kill_tree(pid);
        true
    } else {
        false
    }
}

/// `which`, without taking a dependency for it: an executable file on PATH.
fn which(name: &str) -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        for candidate in [dir.join(name), dir.join(format!("{name}.exe"))] {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_log_keeps_its_most_recent_lines() {
        let mut g = RunnerInner::default();
        for i in 0..(LOG_CAP + 25) {
            g.push("stdout", &format!("line {i}"));
        }
        assert_eq!(g.logs.len(), LOG_CAP);
        assert_eq!(g.logs.last().unwrap().text, format!("line {}", LOG_CAP + 24));
        // The oldest 25 are gone, not the newest.
        assert_eq!(g.logs.first().unwrap().text, "line 25");
    }

    #[test]
    fn a_reset_clears_the_previous_run() {
        let mut g = RunnerInner::default();
        g.reset("build");
        g.push("stdout", "working");
        g.running = false;
        g.exit_code = Some(1);
        g.reset("start");
        assert_eq!(g.kind, "start");
        assert!(g.running);
        assert_eq!(g.exit_code, None);
        assert!(g.logs.is_empty());
        assert!(!g.stop_requested);
    }

    #[test]
    fn bun_wins_when_it_is_installed_and_npm_is_the_fallback() {
        assert_eq!(
            plan_for("build", true, true).unwrap(),
            ("bun".to_string(), vec!["run".to_string(), "build".to_string()])
        );
        assert_eq!(
            plan_for("start", false, true).unwrap(),
            ("npm".to_string(), vec!["run".to_string(), "start".to_string()])
        );
    }

    #[test]
    fn neither_package_manager_and_an_unknown_kind_are_refused_in_words() {
        let err = plan_for("build", false, false).unwrap_err();
        assert!(err.contains("Neither bun nor npm"), "{err}");
        let err = plan_for("deploy", true, true).unwrap_err();
        assert!(err.contains("Unknown runner kind"), "{err}");
    }

    /// The runner is one process-wide slot, so the tests that touch it take
    /// turns; the rest run in parallel as usual.
    fn serial() -> std::sync::MutexGuard<'static, ()> {
        static M: OnceLock<Mutex<()>> = OnceLock::new();
        M.get_or_init(|| Mutex::new(()))
            .lock()
            .unwrap_or_else(|p| p.into_inner())
    }

    #[test]
    fn the_status_snapshot_is_a_copy_not_a_handle() {
        let _turn = serial();
        {
            let mut g = lock();
            g.reset("build");
            g.push("stdout", "hello");
        }
        let snap = status();
        assert_eq!(snap.kind, "build");
        assert!(snap.running);
        assert_eq!(snap.logs.len(), 1);
        // Mutating the slot afterwards must not change the snapshot the UI holds.
        lock().push("stdout", "later");
        assert_eq!(snap.logs.len(), 1);
    }

    /// A real spawn, with a stand-in package manager on PATH: this is the part
    /// of the runner that can be checked without a Next project. It covers the
    /// spawn, both stream threads, the wait and the exit code. It does not cover
    /// bun or npm themselves, nor the tree kill, which needs a real build.
    #[cfg(unix)]
    #[test]
    fn a_run_streams_both_streams_and_records_its_exit_code() {
        use std::io::Write;
        use std::os::unix::fs::PermissionsExt;

        let _turn = serial();
        let dir = std::env::temp_dir().join(format!("osler-runner-{}", std::process::id()));
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let shim = bin.join("bun");
        let mut f = std::fs::File::create(&shim).unwrap();
        f.write_all(b"#!/bin/sh\necho building $1 $2\necho a warning 1>&2\nexit 3\n")
            .unwrap();
        drop(f);
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).unwrap();

        let old_path = std::env::var_os("PATH");
        let mut path = bin.clone().into_os_string();
        if let Some(rest) = &old_path {
            path.push(":");
            path.push(rest);
        }
        // SAFETY-adjacent but single-threaded here: the serial guard keeps the
        // other slot tests out while PATH points at the shim.
        std::env::set_var("PATH", &path);

        spawn("build", &dir).expect("the shim is on PATH");

        // The threads write, the wait thread ends the run; give them a moment.
        let mut done = None;
        for _ in 0..200 {
            let s = status();
            if !s.running {
                done = Some(s);
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if let Some(rest) = old_path {
            std::env::set_var("PATH", rest);
        }
        let _ = std::fs::remove_dir_all(&dir);

        let s = done.expect("the run should end on its own");
        assert_eq!(s.exit_code, Some(3));
        let out: Vec<&str> = s.logs.iter().map(|l| l.text.as_str()).collect();
        assert!(
            out.iter().any(|l| *l == "building run build"),
            "stdout lines: {out:?}"
        );
        assert!(
            s.logs
                .iter()
                .any(|l| l.stream == "stderr" && l.text == "a warning"),
            "stderr lines: {out:?}"
        );
        assert!(
            out.iter().any(|l| l.starts_with("Exited with code")),
            "exit line: {out:?}"
        );
    }
}
