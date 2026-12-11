// commands.rs — All Tauri IPC commands for the Osler admin dashboard.
//
// The app binds to a project root (an Osler Next.js project folder) on launch.
// All commands operate relative to that root:
//   - File CRUD on `public/osler-content/`
//   - Run `npm`/`bun` build and start, with streamed stdout/stderr
//   - Git add/commit/push/pull against the project's git remote
//
// The frontend polls `runner_status` for build/start log lines.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use tauri::{State, Window};

/// Shared project-root state. `None` until the user picks a folder.
pub struct ProjectRoot(pub Arc<std::sync::Mutex<Option<PathBuf>>>);

/// One captured line of stdout/stderr from a running build/start process.
#[derive(Clone, serde::Serialize)]
pub struct LogLine {
    pub stream: String, // "stdout" | "stderr" | "exit"
    pub text: String,
    pub ts: u64, // epoch millis
}

#[derive(Default, Clone)]
struct RunnerInner {
    /// "build" | "start" | "" (idle)
    pub kind: String,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub started_at: u64,
    pub ended_at: u64,
    pub logs: Vec<LogLine>,
    pub stop_requested: bool,
    pub child_pid: Option<u32>,
}

impl RunnerInner {
    fn reset(&mut self, kind: &str) {
        self.kind = kind.to_string();
        self.running = true;
        self.exit_code = None;
        self.started_at = now_millis();
        self.ended_at = 0;
        self.logs.clear();
        self.stop_requested = false;
        self.child_pid = None;
    }
}

/// Poison-tolerant mutex access: a panicked holder must not wedge the
/// runner for the rest of the session (deploy.rs template).
fn lock_runner() -> std::sync::MutexGuard<'static, RunnerInner> {
    match shared_runner().lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    }
}

/// A single shared runner-state slot. The latest spawn fills it; the previous
/// spawn's threads keep writing but their writes are ignored once a new
/// spawn resets the slot.
fn shared_runner() -> &'static Arc<std::sync::Mutex<RunnerInner>> {
    static SHARED: OnceLock<Arc<std::sync::Mutex<RunnerInner>>> = OnceLock::new();
    SHARED.get_or_init(|| Arc::new(std::sync::Mutex::new(RunnerInner::default())))
}

/// Tauri-managed state — empty marker so we can inject the dialog plugin's
/// Window into commands that need it. The actual runner state lives in the
/// shared static above.
#[derive(Default)]
pub struct RunnerState;

fn now_millis() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn root_or_err(state: &State<ProjectRoot>) -> Result<PathBuf, String> {
    state
        .0
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
        .ok_or_else(|| "No project root selected. Pick a folder first.".to_string())
}

/// Public re-export so `deploy.rs` can resolve the project root in its own
/// command handlers (Tauri injects `State<ProjectRoot>` per command, but
/// not all internal helpers take it).
pub fn root_or_err_pub(state: &State<ProjectRoot>) -> Result<PathBuf, String> {
    root_or_err(state)
}

/// Resolve a relative path against the project root. Verifies the result is
/// still inside the root to prevent path traversal.
///
/// The containment test normalises `..` FIRST. A plain string-prefix check does
/// not: `root.join("../proj-evil/x")` stringifies to `<root>/../proj-evil/x`,
/// which still starts with `<root>`, so the guard passes and the write lands
/// outside the project. Canonicalising the parent and appending the file name
/// is what actually answers "is this inside?".
fn resolve(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = rel.trim().replace('\\', "/");
    let rel = rel.trim_matches('/');
    if rel.is_empty() || rel == "." {
        return Ok(root.to_path_buf());
    }
    let joined = root.join(&rel);
    if !is_inside(root, &joined) {
        return Err(format!("Path escapes project root: {}", rel));
    }
    Ok(joined)
}

/// Resolve a content-relative path (relative to `public/osler-content/`).
/// Verifies the result stays inside the content root (path traversal check).
fn resolve_content(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let base = content_root(root);
    let rel = rel.trim().replace('\\', "/");
    let rel = rel.trim_matches('/');
    if rel.is_empty() {
        return Err("Empty content path".to_string());
    }
    let joined = base.join(&rel);
    if !is_inside(&base, &joined) {
        return Err(format!("Path escapes content root: {}", rel));
    }
    Ok(joined)
}

/// Is `candidate` genuinely inside `root`?
///
/// Both sides are normalised in the SAME mode. A string-prefix test cannot do
/// this: `<root>/../evil` still *starts with* the root, so the old guard passed
/// and the write landed outside the project.
///
/// The candidate often does not exist yet — these commands create content files
/// in folders that have not been written — so canonicalisation falls back to
/// resolving `.`/`..` lexically. Mixing modes would compare a canonical root
/// against a lexical candidate and report a false escape whenever the project
/// path itself contains a symlink, so when the candidate cannot be canonicalised
/// the root is compared lexically too.
fn is_inside(root: &Path, candidate: &Path) -> bool {
    match candidate.canonicalize() {
        Ok(c) => root.canonicalize().map(|r| c.starts_with(r)).unwrap_or(false),
        Err(_) => lexical_normalize(candidate).starts_with(lexical_normalize(root)),
    }
}

/// Resolve `.` and `..` without touching the filesystem, for paths that do not
/// exist yet. `Path::components` is the language's own answer to this and needs
/// no new dependency.
fn lexical_normalize(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/* ═══════════════════════════════════════════════════════════════════════
   Project picker + state
   ═══════════════════════════════════════════════════════════════════════ */

#[tauri::command]
pub fn ping() -> String {
    format!("osler-admin {}", crate::VERSION)
}

/// The version the window reports in its sidebar. The static text in the HTML
/// is only a fallback: it was left at 0.4.2 through several releases, so the
/// window told him he was running a build he did not have.
#[tauri::command]
pub fn version() -> String {
    crate::VERSION.to_string()
}

/// What content the open instance holds, and what is wrong with it. Read-only:
/// it walks the instance's content folder and writes nothing.
#[tauri::command]
pub async fn content_report(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    tauri::async_runtime::spawn_blocking(move || Ok(crate::content::report(&root)))
        .await
        .map_err(|e| e.to_string())?
}

/// Is there a newer release of this app? Check and notify only: it reports the
/// version, its date and the release page, and installs nothing.
#[tauri::command]
pub async fn update_check(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = state.0.lock().ok().and_then(|r| r.clone());
    // A signed-out window is not an error: a public repository still answers.
    let token = crate::github::require_token(root.as_deref())
        .ok()
        .map(|(token, _source)| token);
    crate::app_update::fetch(crate::VERSION, token.as_deref())
}

#[tauri::command]
pub async fn set_project_root(root: String, state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let path = PathBuf::from(&root);
    if !path.is_dir() {
        return Err("Not a valid directory".to_string());
    }
    let has_pkg = path.join("package.json").exists();
    let has_content = path.join("public/osler-content").is_dir();
    *state.0.lock().unwrap_or_else(|p| p.into_inner()) = Some(path.clone());
    Ok(json!({
        "root": path.to_string_lossy(),
        "hasPackageJson": has_pkg,
        "hasContentDir": has_content,
    }))
}

#[tauri::command]
pub async fn project_state(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = state.0.lock().unwrap_or_else(|p| p.into_inner()).clone();
    tauri::async_runtime::spawn_blocking(move || match root {
        Some(p) => {
            let has_pkg = p.join("package.json").exists();
            let has_content = p.join("public/osler-content").is_dir();
            // The one file every instance has and nothing else does: the
            // generator writes it, the repo tracks it, and a folder picked by
            // mistake never has one. The views use it to say "this is not an
            // instance" instead of failing one call at a time.
            let has_config = p.join("public/osler.config.json").is_file();
            Ok(json!({
                "root": p.to_string_lossy(),
                "hasPackageJson": has_pkg,
                "hasContentDir": has_content,
                "hasConfig": has_config,
                "gitRemote": git_remote_string_pub(&p).ok(),
                "gitBranch": git_branch_string(&p).ok(),
            }))
        }
        None => Ok(json!({ "root": null })),
    })
    .await
    .map_err(|e| e.to_string())?
}

/* ═══════════════════════════════════════════════════════════════════════
   File CRUD — operate under `public/osler-content/`
   ═══════════════════════════════════════════════════════════════════════ */

const CONTENT_BASE: &str = "public/osler-content";

fn content_root(root: &Path) -> PathBuf {
    root.join(CONTENT_BASE)
}

#[tauri::command]
pub async fn list_files(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let base = content_root(&root);
        if !base.is_dir() {
            return Ok(json!({ "items": [] }));
        }
        let tree = walk_dir(&base, &base)?;
        Ok(json!({ "items": tree }))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn walk_dir(dir: &Path, base: &Path) -> Result<Vec<Value>, String> {
    let mut out = Vec::new();
    let mut rd = std::fs::read_dir(dir).map_err(|e| e.to_string())?;
    let mut entries: Vec<_> = rd.by_ref().flatten().collect();
    entries.sort_by_key(|e| e.file_name());

    for entry in entries {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name == "manifest.json" {
            continue;
        }
        let p = entry.path();
        let rel = p
            .strip_prefix(base)
            .ok()
            .map(|x| x.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|| name.clone());

        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };

        if meta.is_dir() {
            let children = walk_dir(&p, base)?;
            out.push(json!({
                "type": "folder",
                "name": name,
                "path": rel + "/",
                "items": children,
            }));
        } else if meta.is_file() {
            let size = meta.len();
            let ext = p
                .extension()
                .map(|e| e.to_string_lossy().to_string())
                .unwrap_or_default();
            out.push(json!({
                "type": "file",
                "name": name,
                "path": rel,
                "ext": ext,
                "size": size,
            }));
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn load_file(path: String, state: State<'_, ProjectRoot>) -> Result<Value, String> {
  let root = root_or_err(&state)?;
  tauri::async_runtime::spawn_blocking(move || {
    let p = resolve_content(&root, &path)?;
    if !p.is_file() { return Err(format!("Not a file: {}", path)); }
    let content = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
    Ok(json!({ "path": path, "content": content }))
  })
  .await
  .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_file(
    path: String,
    content: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let p = resolve_content(&root, &path)?;
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&p, content).map_err(|e| e.to_string())?;
        Ok(json!({ "saved": true, "path": path }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn create_file(
    path: String,
    content: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let rel = path.trim_start_matches('/');
        let full_rel = if rel.starts_with(CONTENT_BASE) { rel.to_string() } else { format!("{}/{}", CONTENT_BASE, rel) };
        let p = resolve(&root, &full_rel)?;
        if p.exists() { return Err(format!("Already exists: {}", path)); }
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let body = content.unwrap_or_default();
        let body = if body.is_empty() && p.extension().and_then(|e| e.to_str()) == Some("json") {
            match p.file_name().and_then(|n| n.to_str()) {
                Some("questions.json") => r#"{"questions":[]}"#.to_string(),
                Some("cards.json")     => r#"{"cards":[]}"#.to_string(),
                Some("passages.json")  => r#"{"passages":[]}"#.to_string(),
                Some("prompts.json")   => r#"{"prompts":[]}"#.to_string(),
                Some("stations.json")  => r#"{"stations":[]}"#.to_string(),
                Some("videos.json")    => r#"{"videos":[]}"#.to_string(),
                _                      => "{}".to_string(),
            }
        } else { body };
        std::fs::write(&p, body).map_err(|e| e.to_string())?;
        Ok(json!({ "created": true, "path": full_rel }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn create_folder(path: String, state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let rel = path.trim_start_matches('/');
        let full_rel = if rel.starts_with(CONTENT_BASE) { rel.to_string() } else { format!("{}/{}", CONTENT_BASE, rel) };
        let p = resolve(&root, &full_rel)?;
        if p.exists() { return Err(format!("Already exists: {}", path)); }
        std::fs::create_dir_all(&p).map_err(|e| e.to_string())?;
        Ok(json!({ "created": true, "path": full_rel }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_path(path: String, state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let p = resolve_content(&root, &path)?;
        if !p.exists() { return Err(format!("Not found: {}", path)); }
        if p.is_dir() { std::fs::remove_dir_all(&p).map_err(|e| e.to_string())?; }
        else { std::fs::remove_file(&p).map_err(|e| e.to_string())?; }
        Ok(json!({ "deleted": true, "path": path }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn move_path(
    from: String,
    to_folder: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let src = resolve(&root, &from)?;
        let dst_dir = resolve(&root, &to_folder)?;
        if !dst_dir.is_dir() { return Err(format!("Destination folder not found: {}", to_folder)); }
        let filename = src.file_name().ok_or_else(|| "No file name".to_string())?.to_string_lossy().to_string();
        let dst = dst_dir.join(&filename);
        if dst.exists() { return Err(format!("Destination already exists: {}", filename)); }
        std::fs::rename(&src, &dst).map_err(|e| e.to_string())?;
        Ok(json!({ "moved": true, "from": from, "to": to_folder + "/" + &filename }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn rename_path(
    path: String,
    new_name: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let src = resolve(&root, &path)?;
        if !src.exists() { return Err(format!("Not found: {}", path)); }
        let parent = src.parent().ok_or_else(|| "Cannot rename root".to_string())?;
        let dst = parent.join(new_name.trim_end_matches('/'));
        if dst.exists() { return Err(format!("Target already exists: {}", new_name)); }
        std::fs::rename(&src, &dst).map_err(|e| e.to_string())?;
        let new_rel = dst.strip_prefix(&root).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or(new_name);
        Ok(json!({ "renamed": true, "from": path, "to": new_rel }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/* ═══════════════════════════════════════════════════════════════════════
   Build / Start runner — spawn npm/bun, stream logs into shared state
   ═══════════════════════════════════════════════════════════════════════ */

#[tauri::command]
pub fn run_build(
    _state: State<'_, ProjectRoot>,
    _runner: State<'_, RunnerState>,
) -> Result<Value, String> {
    let root = root_or_err(&_state)?;
    spawn_runner("build", &root)?;
    Ok(json!({ "started": true, "kind": "build" }))
}

#[tauri::command]
pub fn run_start(
    _state: State<'_, ProjectRoot>,
    _runner: State<'_, RunnerState>,
) -> Result<Value, String> {
    let root = root_or_err(&_state)?;
    spawn_runner("start", &root)?;
    Ok(json!({ "started": true, "kind": "start" }))
}

/// Install the generated instance's root dependencies before a local run.
/// The generator intentionally excludes node_modules, so a fresh target needs
/// this explicit step even when it is not being deployed to Cloudflare.
#[tauri::command]
pub async fn install_project_dependencies(
    target_dir: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = if let Some(td) = target_dir {
        PathBuf::from(td)
    } else {
        root_or_err(&state)?
    };
    tauri::async_runtime::spawn_blocking(move || {
        if root.join("node_modules/next/package.json").is_file() {
            return Ok(json!({ "installed": true, "skipped": true }));
        }
        let npm = which::which("npm")
            .map_err(|_| "npm was not found on PATH. Install Node.js 20.9 or newer, then try again.".to_string())?;
        let mut cmd = if cfg!(target_os = "windows") {
            let mut command = std::process::Command::new("cmd");
            command.args(["/C", "npm", "install"]);
            command
        } else {
            let mut command = std::process::Command::new(npm);
            command.arg("install");
            command
        };
        cmd.current_dir(&root);
        crate::prereq::apply_fresh_path(&mut cmd);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let output = crate::deploy::run_cmd_timeout(cmd, 900)?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            let detail = stderr
                .lines()
                .rev()
                .chain(stdout.lines().rev())
                .find(|line| !line.trim().is_empty())
                .unwrap_or("npm install failed");
            return Err(format!("npm install failed: {}", detail.trim()));
        }
        Ok(json!({ "installed": true, "skipped": false }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn stop_runner(_runner: State<'_, RunnerState>) -> Result<Value, String> {
    // Capture the child PID first, then kill outside the lock so a hung
    // kill can never wedge the runner mutex.
    let pid = {
        let mut g = lock_runner();
        g.stop_requested = true;
        g.running = false;
        g.ended_at = now_millis();
        g.logs.push(LogLine {
            stream: "exit".into(),
            text: "Stopped by user".into(),
            ts: now_millis(),
        });
        g.child_pid.take()
    };
    if let Some(pid) = pid {
        kill_child_tree(pid);
    }
    Ok(json!({ "stopped": true }))
}

/// Best-effort child-tree kill. `npm run build/start` spawns a grandchild
/// (next), so killing only the direct child orphans the server — hence
/// /T (Windows) and a process-group kill (Unix).
fn kill_child_tree(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .output();
    }
    #[cfg(not(target_os = "windows"))]
    {
        // Negative PID targets the process group started by the shell.
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &format!("-{}", pid)])
            .output();
    }
}

#[tauri::command]
pub fn runner_status(_runner: State<'_, RunnerState>) -> Value {
    let g = lock_runner();
    json!({
        "kind": g.kind,
        "running": g.running,
        "exitCode": g.exit_code,
        "startedAt": g.started_at,
        "endedAt": g.ended_at,
        "stopRequested": g.stop_requested,
        "logs": g.logs.clone(),
    })
}

fn spawn_runner(kind: &str, root: &Path) -> Result<(), String> {
    use std::process::Stdio;

    // Pick the package manager: prefer `bun` if available, fall back to `npm`.
    // Keep the resolved absolute path from `which` so Command::new can find it
    // reliably on Windows (where PATH resolution differs between interactive
    // and non-interactive processes, e.g. nvm-windows).
    let (pm_path, pm_name) = which::which("bun")
        .map(|p| (p, "bun"))
        .or_else(|_| which::which("npm").map(|p| (p, "npm")))
        .map_err(|_| "Neither bun nor npm found on PATH".to_string())?;

    let args: Vec<&str> = match (pm_name, kind) {
        ("bun", "build") => vec!["run", "build"],
        ("bun", "start") => vec!["run", "start"],
        ("npm", "build") => vec!["run", "build"],
        ("npm", "start") => vec!["run", "start"],
        _ => return Err(format!("Unknown runner kind: {}", kind)),
    };

    // Reset shared state
    {
        let mut g = lock_runner();
        g.reset(kind);
    }

    let mut cmd = std::process::Command::new(pm_path);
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
    {
        let mut g = lock_runner();
        g.child_pid = Some(pid);
    }
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    if let Some(out) = stdout {
        let shared = shared_runner().clone();
        std::thread::spawn(move || {
            use std::io::BufRead;
            let reader = std::io::BufReader::new(out);
            for line in reader.lines().flatten() {
                let mut g = shared.lock().unwrap_or_else(|p| p.into_inner());
                g.logs.push(LogLine {
                    stream: "stdout".into(),
                    text: line,
                    ts: now_millis(),
                });
            }
        });
    }
    if let Some(err) = stderr {
        let shared = shared_runner().clone();
        std::thread::spawn(move || {
            use std::io::BufRead;
            let reader = std::io::BufReader::new(err);
            for line in reader.lines().flatten() {
                let mut g = shared.lock().unwrap_or_else(|p| p.into_inner());
                g.logs.push(LogLine {
                    stream: "stderr".into(),
                    text: line,
                    ts: now_millis(),
                });
            }
        });
    }

    // Waiter thread — updates running/exitCode when the process exits.
    let shared = shared_runner().clone();
    std::thread::spawn(move || {
        let status = child.wait();
        let mut g = shared.lock().unwrap_or_else(|p| p.into_inner());
        // Don't clobber a stop-requested state.
        if g.stop_requested {
            return;
        }
        g.running = false;
        g.ended_at = now_millis();
        match status {
            Ok(s) => {
                g.exit_code = s.code();
                g.logs.push(LogLine {
                    stream: "exit".into(),
                    text: format!("Exited with code {:?}", s.code()),
                    ts: now_millis(),
                });
            }
            Err(e) => {
                g.exit_code = Some(-1);
                g.logs.push(LogLine {
                    stream: "exit".into(),
                    text: format!("Failed to wait: {}", e),
                    ts: now_millis(),
                });
            }
        }
    });

    Ok(())
}

/* ═══════════════════════════════════════════════════════════════════════
   Git — thin wrappers around `git` CLI
   ═══════════════════════════════════════════════════════════════════════ */

fn git(root: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = std::process::Command::new("git");
    cmd.args(args).current_dir(root);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

pub(crate) fn git_remote_string_pub(root: &Path) -> Result<String, String> {
    let s = git(root, &["config", "--get", "remote.origin.url"])?;
    Ok(s.trim().to_string())
}

pub fn git_branch_string(root: &Path) -> Result<String, String> {
    let s = git(root, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    Ok(s.trim().to_string())
}

#[tauri::command]
pub fn git_status(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    let s = git(&root, &["status", "--porcelain=v1"])?;
    let lines: Vec<Value> = s
        .lines()
        .map(|l| {
            let l = l.trim();
            if l.len() < 3 {
                return json!({ "raw": l });
            }
            let xy = &l[..2];
            let path = l[3..].to_string();
            json!({ "status": xy, "path": path, "raw": l })
        })
        .collect();
    Ok(json!({ "entries": lines }))
}

#[tauri::command]
pub fn git_add(paths: Vec<String>, state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    let mut args = vec!["add".to_string()];
    args.extend(paths.iter().cloned());
    let args_ref: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    git(&root, &args_ref)?;
    Ok(json!({ "added": paths.len() }))
}

#[tauri::command]
pub fn git_commit(message: String, state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    // Stage everything under public/osler-content + manifests, then commit.
    git(&root, &["add", "public/osler-content"])?;
    git(&root, &["add", "package.json"])?;
    git(&root, &["add", "src/"])?;
    let msg = if message.trim().is_empty() {
        "Content update via Osler Admin".to_string()
    } else {
        message
    };
    git(&root, &["commit", "-m", &msg])?;
    Ok(json!({ "committed": true, "message": msg }))
}

#[tauri::command]
pub fn git_push(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    let mut cmd = std::process::Command::new("git");
    cmd.args(["push"]).current_dir(&root);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = crate::deploy::run_cmd_timeout(cmd, 60)
        .map_err(|e| format!("Git push timed out or failed: {}", e))?;
    // A non-zero exit is a FAILED push (auth, non-fast-forward, protected
    // branch). Reporting success here told the owner their content shipped
    // when nothing left the machine — git writes the reason to stderr.
    if !out.status.success() {
        return Err(git_failure("push", &out));
    }
    Ok(json!({ "pushed": true, "output": String::from_utf8_lossy(&out.stdout).trim() }))
}

#[tauri::command]
pub fn git_pull(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    let mut cmd = std::process::Command::new("git");
    cmd.args(["pull"]).current_dir(&root);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = crate::deploy::run_cmd_timeout(cmd, 60)
        .map_err(|e| format!("Git pull timed out or failed: {}", e))?;
    if !out.status.success() {
        return Err(git_failure("pull", &out));
    }
    Ok(json!({ "pulled": true, "output": String::from_utf8_lossy(&out.stdout).trim() }))
}

/// Turn a failed git exit into something the owner can act on. Git puts the
/// useful line on stderr, and its stdout is often empty.
fn git_failure(verb: &str, out: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&out.stderr);
    let stdout = String::from_utf8_lossy(&out.stdout);
    let detail = stderr
        .lines()
        .chain(stdout.lines())
        .map(str::trim)
        .rev()
        .find(|l| !l.is_empty())
        .unwrap_or("no reason was reported");
    format!("Git {} failed ({}): {}", verb, out.status, detail)
}

#[tauri::command]
pub fn git_remote(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    let remote = git_remote_string_pub(&root)?;
    let branch = git_branch_string(&root)?;
    Ok(json!({ "remote": remote, "branch": branch }))
}

/// Resolve `owner/repo` from a GitHub remote URL. Accepts SSH
/// (git@github.com:owner/repo.git), HTTPS (https://github.com/owner/repo.git),
/// and bare `owner/repo` strings. Returns None if the URL doesn't look like a
/// GitHub repo URL.
fn parse_github_owner_repo(remote_url: &str) -> Option<(String, String)> {
    let s = remote_url.trim();
    // SSH form: git@github.com:owner/repo.git
    if let Some(rest) = s.strip_prefix("git@github.com:") {
        let rest = rest.trim_end_matches(".git");
        let parts: Vec<&str> = rest.splitn(2, '/').collect();
        if parts.len() == 2 {
            return Some((parts[0].to_string(), parts[1].to_string()));
        }
    }
    // HTTPS form: https://github.com/owner/repo(.git)
    for prefix in ["https://github.com/", "http://github.com/"] {
        if let Some(rest) = s.strip_prefix(prefix) {
            let rest = rest.trim_end_matches(".git");
            let parts: Vec<&str> = rest.splitn(2, '/').collect();
            if parts.len() == 2 {
                return Some((parts[0].to_string(), parts[1].to_string()));
            }
        }
    }
    // Bare owner/repo
    let parts: Vec<&str> = s.splitn(2, '/').collect();
    if parts.len() == 2 && !parts[0].is_empty() && !parts[1].is_empty() && !s.contains("://") {
        return Some((parts[0].to_string(), parts[1].to_string()));
    }
    None
}

/// Returns the (owner, repo) tuple for the current project's `origin` remote.
/// Used by the PR workflow so the frontend doesn't have to parse git URLs.
#[tauri::command]
pub fn git_repo_identity(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    let remote = git_remote_string_pub(&root)?;
    match parse_github_owner_repo(&remote) {
        Some((owner, repo)) => Ok(json!({ "owner": owner, "repo": repo, "remote": remote })),
        None => Ok(json!({ "owner": null, "repo": null, "remote": remote })),
    }
}

/// Create a new local branch from `base` (defaults to the current branch) and
/// check it out. Used by the "Start content session" wizard.
#[tauri::command]
pub fn git_create_branch(
    name: String,
    base: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    let base = match base {
        Some(b) if !b.is_empty() => b,
        _ => git_branch_string(&root)?,
    };
    // Create the branch from base (without checking it out yet).
    git(&root, &["branch", &name, &base])?;
    // Check it out.
    git(&root, &["checkout", &name])?;
    Ok(json!({ "created": true, "branch": name, "base": base }))
}

/// Check out an existing local (or remote-tracking) branch.
#[tauri::command]
pub fn git_checkout(branch: String, state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    git(&root, &["checkout", &branch])?;
    Ok(json!({ "checkedOut": branch }))
}

/// Push a local branch to a remote (defaults to `origin`), setting up upstream
/// tracking so future `git push` / `git pull` need no arguments. If the push
/// fails with a 403-style error (no write access), the error is surfaced to
/// the frontend so it can trigger the auto-fork flow.
#[tauri::command]
pub fn git_push_branch(
    branch: String,
    remote: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    let remote = remote.unwrap_or_else(|| "origin".to_string());
    let mut cmd = std::process::Command::new("git");
    cmd.args(["push", "-u", &remote, &branch]).current_dir(&root);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = crate::deploy::run_cmd_timeout(cmd, 60)
        .map_err(|e| format!("Git push failed: {}", e))?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if !out.status.success() {
        return Err(format!(
            "git push -u {} {} failed.\nstdout: {}\nstderr: {}",
            remote, branch, stdout, stderr
        ));
    }
    Ok(json!({ "pushed": true, "remote": remote, "branch": branch, "output": stdout + &stderr }))
}

/// List local + remote-tracking branches. Returns each branch's name, whether
/// it's the current branch, and whether it's a remote-tracking ref.
#[tauri::command]
pub fn git_list_branches(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    let current = git_branch_string(&root).unwrap_or_default();
    let s = git(&root, &["branch", "--all", "--format=%(refname:short)\t%(objectname:short)"])?;
    let branches: Vec<Value> = s
        .lines()
        .map(|l| {
            let l = l.trim();
            if l.is_empty() {
                return json!(null);
            }
            let mut parts = l.splitn(2, '\t');
            let name = parts.next().unwrap_or("").to_string();
            let sha = parts.next().unwrap_or("").to_string();
            let is_remote = name.contains('/');
            json!({
                "name": name,
                "sha": sha,
                "current": name == current,
                "remote": is_remote,
            })
        })
        .filter(|v| !v.is_null())
        .collect();
    Ok(json!({ "branches": branches, "current": current }))
}

/// Convenience: return the current branch name.
#[tauri::command]
pub fn git_current_branch(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    let b = git_branch_string(&root)?;
    Ok(json!({ "branch": b }))
}

/// Add a new git remote (e.g. a fork). Refuses to overwrite an existing remote
/// of the same name unless `force` is true.
#[tauri::command]
pub fn git_add_remote(
    name: String,
    url: String,
    force: Option<bool>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    let args: Vec<&str> = if force.unwrap_or(false) {
        vec!["remote", "add", "-f", &name, &url]
    } else {
        vec!["remote", "add", &name, &url]
    };
    git(&root, &args)?;
    Ok(json!({ "added": true, "name": name, "url": url }))
}

/// Fetch a single remote (default: origin). Useful after adding a fork remote
/// to materialize its remote-tracking branches before opening a PR.
#[tauri::command]
pub fn git_fetch_remote(
    remote: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_or_err(&state)?;
    let remote = remote.unwrap_or_else(|| "origin".to_string());
    let mut cmd = std::process::Command::new("git");
    cmd.args(["fetch", &remote]).current_dir(&root);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = crate::deploy::run_cmd_timeout(cmd, 120)
        .map_err(|e| format!("Git fetch failed: {}", e))?;
    let s = String::from_utf8_lossy(&out.stdout).to_string();
    Ok(json!({ "fetched": true, "remote": remote, "output": s }))
}

/// Clone a remote repo into `target_dir`. The target's parent must exist; the
/// target itself must not (or must be empty). Runs `git clone <url> <dir>` and
/// blocks until done — typical clones take 5-60 seconds depending on repo size.
#[tauri::command]
pub fn git_clone(
    url: String,
    target_dir: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let _root = root_or_err(&state)?;
    let target = PathBuf::from(&target_dir);
    if target.exists() && target.is_dir() {
        let mut entries = std::fs::read_dir(&target).map_err(|e| e.to_string())?;
        if entries.next().is_some() {
            return Err(format!("Target directory is not empty: {}", target.display()));
        }
    } else if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    let mut cmd = std::process::Command::new("git");
    cmd.args(["clone", &url, &target_dir]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = crate::deploy::run_cmd_timeout(cmd, 300)
        .map_err(|e| format!("Git clone failed: {}", e))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).to_string();
        return Err(format!("git clone failed: {}", stderr));
    }
    let branch = git_branch_string(&target).unwrap_or_else(|_| "main".to_string());
    let remote = git_remote_string_pub(&target).unwrap_or_else(|_| url.clone());
    Ok(json!({
        "cloned": true,
        "url": url,
        "targetDir": target_dir_absolute(&target),
        "branch": branch,
        "remote": remote,
    }))
}

/// Cross-platform helper that returns the absolute path of `target` as a
/// string. Used by `git_clone` so the response is always absolute regardless
/// of what the caller passed in.
fn target_dir_absolute(target: &Path) -> String {
    let canonical = std::fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    canonical.to_string_lossy().to_string()
}

/* ═══════════════════════════════════════════════════════════════════════
   Misc
   ═══════════════════════════════════════════════════════════════════════ */

#[tauri::command]
pub fn open_external(url: String, window: Window) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    window.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

/// Compose the console URL that `open_admin_window` opens.
///
/// `base` is the instance's frontend origin - `osler.config.json` -> `site.url`,
/// or whatever the user typed. `path` is the console route and defaults to
/// `/admin`. A base that already ends in `/admin` is not doubled, so pasting a
/// console link into the field still works, and only http(s) with a host is
/// accepted: this string is handed to a webview as a URL.
pub fn admin_console_target(base: &str, path: Option<&str>) -> Result<String, String> {
    let base = base.trim();
    if base.is_empty() {
        return Err("Enter the instance's web address first, for example https://my-school.pages.dev.".into());
    }
    if base.chars().any(char::is_whitespace) {
        return Err("That is not a web address. It must start with https:// (or http:// on a local build).".into());
    }
    let (scheme, rest) = base.split_once("://").ok_or_else(|| {
        "That is not a web address. It must start with https:// (or http:// on a local build).".to_string()
    })?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err("Only http:// and https:// addresses can be opened.".into());
    }
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host.is_empty() {
        return Err("That address has no host. It should look like https://my-school.pages.dev.".into());
    }

    let mut origin = base.trim_end_matches('/').to_string();
    if let Some(stripped) = origin.strip_suffix("/admin") {
        origin = stripped.to_string();
    }

    let path = path.unwrap_or("/admin").trim();
    let path = if path.is_empty() { "/admin" } else { path };
    if !path.starts_with('/') || path.contains("://") || path.chars().any(char::is_whitespace) {
        return Err("The console path must start with / and stay on this site.".into());
    }
    let path = path.trim_end_matches('/');
    let path = if path.is_empty() { "/admin" } else { path };

    Ok(format!("{}{}", origin, path))
}

/// Open the instance's admin console in its own top-level window.
///
/// The console is served by the instance, not by this bundle, so it must not
/// share this app's privileges: `capabilities/default.json` lists only the
/// `main` window and has no `remote` block, which is what keeps the instance's
/// own code from reaching the file, git and deploy commands below. The window
/// is reused when it already exists, so a deep link navigates the console
/// instead of stacking a second copy of it.
#[tauri::command]
pub fn open_admin_window(
    app: tauri::AppHandle,
    base: String,
    path: Option<String>,
) -> Result<String, String> {
    use tauri::Manager;
    let target = admin_console_target(&base, path.as_deref())?;
    let invalid = || "That is not a web address.".to_string();

    if let Some(existing) = app.get_webview_window("admin") {
        existing.navigate(target.parse().map_err(|_| invalid())?).map_err(|e| e.to_string())?;
        let _ = existing.set_focus();
        return Ok(target);
    }

    tauri::WebviewWindowBuilder::new(
        &app,
        "admin",
        tauri::WebviewUrl::External(target.parse().map_err(|_| invalid())?),
    )
    .title("Osler Admin")
    .inner_size(1440.0, 900.0)
    .min_inner_size(960.0, 640.0)
    .build()
    .map_err(|e| format!("Could not open the admin window: {}", e))?;

    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::instance_updater::{format_epoch, is_safe_backup_id};

    // -- Admin console window -------------------------------------------------

    #[test]
    fn admin_console_target_defaults_to_the_admin_route() {
        assert_eq!(
            admin_console_target("https://mu61.pages.dev", None).unwrap(),
            "https://mu61.pages.dev/admin"
        );
    }

    #[test]
    fn admin_console_target_trims_a_trailing_slash() {
        assert_eq!(
            admin_console_target("  https://mu61.pages.dev/  ", None).unwrap(),
            "https://mu61.pages.dev/admin"
        );
    }

    #[test]
    fn admin_console_target_does_not_double_an_admin_link() {
        // Pasting the console address itself is the obvious thing to do.
        assert_eq!(
            admin_console_target("https://mu61.pages.dev/admin", None).unwrap(),
            "https://mu61.pages.dev/admin"
        );
        assert_eq!(
            admin_console_target("https://mu61.pages.dev/admin/", None).unwrap(),
            "https://mu61.pages.dev/admin"
        );
    }

    #[test]
    fn admin_console_target_keeps_a_deep_link_on_the_same_host() {
        assert_eq!(
            admin_console_target("https://mu61.pages.dev", Some("/admin/content")).unwrap(),
            "https://mu61.pages.dev/admin/content"
        );
        // A local build serves the console from localhost.
        assert_eq!(
            admin_console_target("http://localhost:3000", Some("/admin/review")).unwrap(),
            "http://localhost:3000/admin/review"
        );
    }

    #[test]
    fn admin_console_target_refuses_anything_but_a_web_address() {
        for bad in ["", "   ", "mu61.pages.dev", "javascript:alert(1)", "file:///etc/passwd"] {
            assert!(
                admin_console_target(bad, None).is_err(),
                "{:?} must be refused, not opened",
                bad
            );
        }
        assert!(admin_console_target("https://mu61.pages.dev", Some("admin")).is_err());
        assert!(admin_console_target("https://mu61.pages.dev", Some("/admin?x=https://evil")).is_err());
    }

    /// The console window is remote content, so it must stay outside every
    /// capability. Adding it to `windows`, or adding a `remote` block, would
    /// hand the instance's own JavaScript this app's IPC commands - file
    /// writes, git pushes and deploys - which is the whole point of keeping it
    /// in a separate webview.
    #[test]
    fn the_remote_admin_window_stays_outside_every_capability() {
        let raw = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/capabilities/default.json"
        ))
        .expect("capabilities/default.json must exist");
        let cap: Value = serde_json::from_str(&raw).expect("capabilities/default.json must parse");
        let windows: Vec<String> = serde_json::from_value(cap["windows"].clone())
            .expect("capability must list its windows");
        assert_eq!(
            windows,
            vec!["main".to_string()],
            "only the main window may hold IPC; adding the admin window would give the instance's own code this app's commands"
        );
        assert!(
            cap.get("remote").is_none(),
            "a `remote` block would grant IPC to the instance's origin"
        );
    }

    fn scratch(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("osler-{}-{}", tag, nanos));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A string-prefix test alone accepts `..`: `<root>/../evil` still *starts
    /// with* the root string, so the previous guard passed and the write landed
    /// outside the project. These assert the escape is refused.
    #[test]
    fn resolve_rejects_a_relative_path_that_climbs_out() {
        let root = scratch("resolve");
        let outside = scratch("outside");
        let escape = format!(
            "../{}/stolen.json",
            outside.file_name().unwrap().to_string_lossy()
        );
        assert!(
            resolve(&root, &escape).is_err(),
            "must refuse to leave the project root"
        );
        // Paths that stay inside are still fine.
        assert!(resolve(&root, "public/osler-content/qbank/pack.json").is_ok());
        assert!(resolve(&root, ".").is_ok());
        assert!(resolve(&root, "").is_ok());
        // A sibling directory sharing the root's name prefix must not pass.
        assert!(resolve(&root, format!("../{}-x/y", root.file_name().unwrap().to_string_lossy()).as_str()).is_err());
        std::fs::remove_dir_all(&root).ok();
        std::fs::remove_dir_all(&outside).ok();
    }

    #[test]
    fn content_resolve_rejects_climbing_out() {
        let root = scratch("content");
        std::fs::create_dir_all(content_root(&root)).unwrap();
        assert!(resolve_content(&root, "../../secrets.env").is_err());
        assert!(resolve_content(&root, "qbank/pack.json").is_ok());
        assert!(resolve_content(&root, "").is_err());
        std::fs::remove_dir_all(&root).ok();
    }

    /// `Backup @ 1723870000s` was rendered raw in the backups list — it is not a
    /// date. And a rollback id must be a plain directory name, never a path
    /// that resolves outside the instance.
    #[test]
    fn backup_ids_are_single_directory_names() {
        for bad in ["../evil", "..", "a/b", "/abs", "sub\\win"] {
            assert!(
                !is_safe_backup_id(bad),
                "{} must not be accepted as a backup id",
                bad
            );
        }
        for good in ["backup-1723870000", "core-1723870000"] {
            assert!(is_safe_backup_id(good), "{} should be accepted", good);
        }
    }

    #[test]
    fn backup_dates_read_as_dates_not_epoch_suffixes() {
        let formatted = format_epoch(1_723_870_000);
        assert!(!formatted.contains("s\n"), "got {:?}", formatted);
        assert!(formatted.contains("2024"), "expected a year, got {}", formatted);
        assert_eq!(format_epoch(0), "Unknown");
    }
}
