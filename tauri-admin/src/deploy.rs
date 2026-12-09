// deploy.rs — Provider deploy pipelines for the Osler admin dashboard.
//
// Supports four providers, all driven by Personal Access Tokens (or equivalent
// deploy tokens) supplied by the user and stored in a per-project config file:
//
//   • Vercel           — trigger a production redeploy from the connected Git
//                        repo via the Vercel REST API.
//   • GitHub Pages     — push the local build output (or `public/` when no
//                        static export is present) to the configured branch
//                        using the GitHub Git Data API (blobs → tree → commit
//                        → ref update).
//   • Cloudflare Pages — trigger a redeploy from the connected Git branch via
//                        the Cloudflare Pages API.
//   • Netlify          — trigger a manual deploy of the connected site via
//                        the Netlify API.
//
// All network requests are issued from Rust (ureq + native-tls) so the webview
// CSP does not need to allow provider endpoints. PATs are persisted under
// `<project_root>/.osler-admin/deploy.json` with mode 0600 on Unix.

use crate::commands::ProjectRoot;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use tauri::State;

/* ═══════════════════════════════════════════════════════════════════════
   Shared deploy state — single slot, polled by the frontend
   ═══════════════════════════════════════════════════════════════════════ */

#[derive(Clone, serde::Serialize)]
pub struct DeployLogLine {
    pub stream: String, // "info" | "warn" | "error" | "success" | "exit"
    pub text: String,
    pub ts: u64,
}

#[derive(Default, Clone)]
pub struct DeployInner {
    pub provider: String,        // "" when idle
    pub running: bool,
    pub success: bool,
    pub started_at: u64,
    pub ended_at: u64,
    pub logs: Vec<DeployLogLine>,
    pub result_url: String,      // deployment URL when available
    pub error: String,
    pub stop_requested: bool,
}

fn shared_deploy() -> &'static Arc<std::sync::Mutex<DeployInner>> {
    static SHARED: OnceLock<Arc<std::sync::Mutex<DeployInner>>> = OnceLock::new();
    SHARED.get_or_init(|| Arc::new(std::sync::Mutex::new(DeployInner::default())))
}

fn now_millis() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn log(line: &str, kind: &str) {
    // Use `match` instead of `.unwrap()` so a poisoned mutex doesn't
    // cascade-panic every subsequent log call. If the mutex is poisoned
    // (e.g. a previous deploy thread panicked while holding it), we
    // recover the inner guard via `into_inner()` so logging resumes.
    let mut g = match shared_deploy().lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    g.logs.push(DeployLogLine {
        stream: kind.to_string(),
        text: line.to_string(),
        ts: now_millis(),
    });
}

fn log_info(line: impl Into<String>)  { log(&line.into(), "info"); }
fn log_warn(line: impl Into<String>)  { log(&line.into(), "warn"); }
fn log_err(line: impl Into<String>)   { log(&line.into(), "error"); }
fn log_ok(line: impl Into<String>)    { log(&line.into(), "success"); }

/* ─── Header-shorthand macros (ureq v2 hides RequestBuilder type) ──── */

macro_rules! gh_get { ($a:expr, $u:expr, $t:expr) => { $a.get($u)
    .set("Authorization", &format!("token {}", $t))
    .set("Accept", "application/vnd.github+json")
    .set("X-GitHub-Api-Version", "2022-11-28")
    .set("User-Agent", "osler-admin-tauri")
    .call() } }

macro_rules! gh_post { ($a:expr, $u:expr, $t:expr) => { $a.post($u)
    .set("Authorization", &format!("token {}", $t))
    .set("Accept", "application/vnd.github+json")
    .set("X-GitHub-Api-Version", "2022-11-28")
    .set("User-Agent", "osler-admin-tauri") } }

macro_rules! gh_patch { ($a:expr, $u:expr, $t:expr) => { $a.patch($u)
    .set("Authorization", &format!("token {}", $t))
    .set("Accept", "application/vnd.github+json")
    .set("X-GitHub-Api-Version", "2022-11-28")
    .set("User-Agent", "osler-admin-tauri") } }

macro_rules! bearer_get { ($a:expr, $u:expr, $t:expr) => { $a.get($u)
    .set("Authorization", &format!("Bearer {}", $t)) } }

macro_rules! bearer_post { ($a:expr, $u:expr, $t:expr) => { $a.post($u)
    .set("Authorization", &format!("Bearer {}", $t)) } }

/* ═══════════════════════════════════════════════════════════════════════
   Config storage — `.osler-admin/deploy.json` under the project root
   ═══════════════════════════════════════════════════════════════════════ */

const ADMIN_DIR: &str = ".osler-admin";
const DEPLOY_CONFIG_FILE: &str = "deploy.json";

fn admin_dir(root: &Path) -> PathBuf {
    root.join(ADMIN_DIR)
}

fn deploy_config_path(root: &Path) -> PathBuf {
    admin_dir(root).join(DEPLOY_CONFIG_FILE)
}

fn read_deploy_config(root: &Path) -> Value {
    let p = deploy_config_path(root);
    if !p.is_file() {
        return json!({});
    }
    match std::fs::read_to_string(&p) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_else(|_| json!({})),
        Err(_) => json!({}),
    }
}

fn write_deploy_config(root: &Path, cfg: &Value) -> Result<(), String> {
    let dir = admin_dir(root);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let body = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    let p = deploy_config_path(root);
    std::fs::write(&p, body).map_err(|e| e.to_string())?;

    // Restrict file permissions on Unix — the file contains PATs.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&p) {
            let mut perms = meta.permissions();
            perms.set_mode(0o600);
            let _ = std::fs::set_permissions(&p, perms);
        }
    }

    // Best-effort: ensure .gitignore includes .osler-admin/
    let gitignore = root.join(".gitignore");
    let mut existing = String::new();
    if let Ok(s) = std::fs::read_to_string(&gitignore) {
        existing = s;
    }
    if !existing.lines().any(|l| l.trim() == ".osler-admin/") {
        let addition = if existing.is_empty() {
            ".osler-admin/\n".to_string()
        } else if !existing.ends_with('\n') {
            format!("\n.osler-admin/\n")
        } else {
            ".osler-admin/\n".to_string()
        };
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&gitignore)
            .and_then(|mut f| std::io::Write::write_all(&mut f, addition.as_bytes()));
    }

    Ok(())
}

/* ═══════════════════════════════════════════════════════════════════════
   Public Tauri commands — read/write config, test, deploy, status
   ═══════════════════════════════════════════════════════════════════════ */

#[tauri::command]
pub async fn get_deploy_config(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    // Async so the (brief) file read doesn't block Tauri's main UI thread.
    let root = crate::commands::root_or_err_pub(&state)?;
    let cfg = read_deploy_config(&root);
    Ok(redact_config(cfg))
}

#[tauri::command]
pub async fn set_deploy_config(
    config: Value,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    // Async so the file write + .gitignore update don't block the UI thread.
    let root = crate::commands::root_or_err_pub(&state)?;
    // Merge incoming config over the existing one — incoming fields overwrite,
    // but we preserve existing fields that the frontend doesn't send (e.g.
    // tokens when the UI sends empty strings to mean "keep").
    let mut current = read_deploy_config(&root);
    merge_config(&mut current, &config);
    write_deploy_config(&root, &current)?;
    Ok(redact_config(current))
}

#[tauri::command]
pub async fn clear_deploy_provider(
    provider: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let mut cfg = read_deploy_config(&root);
    if let Some(obj) = cfg.as_object_mut() {
        obj.remove(&provider);
    }
    write_deploy_config(&root, &cfg)?;
    Ok(redact_config(cfg))
}

#[tauri::command]
pub async fn test_deploy_connection(
    provider: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    // CRITICAL: this command makes network calls (up to 15s each). The
    // previous sync version blocked Tauri's main UI thread for the entire
    // duration, freezing the webview. Async lets Tauri run it on the async
    // runtime's worker thread instead of the main UI thread.
    let root = crate::commands::root_or_err_pub(&state)?;
    let cfg = read_deploy_config(&root);
    // The test_* functions use ureq's blocking API. Calling them directly
    // inside an async command will block one async worker for up to 15s,
    // but the UI thread stays responsive. Acceptable for a one-shot test.
    let result = match provider.as_str() {
        "vercel" => test_vercel(&cfg),
        "github_pages" => test_github_pages(&cfg),
        "cloudflare_pages" => test_cloudflare_pages(&cfg),
        "netlify" => test_netlify(&cfg),
        other => Err(format!("Unknown provider: {}", other)),
    };
    match result {
        Ok(payload) => Ok(json!({ "ok": true, "details": payload })),
        Err(e) => Ok(json!({ "ok": false, "error": e })),
    }
}

#[tauri::command]
pub async fn deploy(
    provider: String,
    skip_build: Option<bool>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    // Async so the config read + mutex reset don't block the UI thread.
    // The actual deploy work runs on a plain std::thread (see below) so it
    // can use ureq's blocking HTTP client without involving tokio.
    let root = crate::commands::root_or_err_pub(&state)?;
    let cfg = read_deploy_config(&root);

    // Reset shared state. Recover from poison so a previously panicked
    // deploy thread doesn't permanently break the deploy feature.
    {
        let mut g = match shared_deploy().lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        g.provider = provider.clone();
        g.running = true;
        g.success = false;
        g.started_at = now_millis();
        g.ended_at = 0;
        g.logs.clear();
        g.result_url = String::new();
        g.error = String::new();
        g.stop_requested = false;
    }

    let skip = skip_build.unwrap_or(true);
    let provider_for_task = provider.clone();
    log_info(format!("Spawning deploy thread for provider '{}' (skip_build={})", provider, skip));
    std::thread::spawn(move || {
        log_info("Deploy thread started");
        let result = run_deploy(&provider_for_task, &root, &cfg, skip);
        // Use try_lock on completion so a stuck deploy_status poll can't
        // deadlock the deploy thread. If the lock is poisoned, we just
        // drop the result — the next deploy call resets everything.
        let mut g = match shared_deploy().lock() {
            Ok(g) => g,
            Err(e) => {
                eprintln!("deploy: shared state mutex poisoned on completion: {}", e);
                return;
            }
        };
        g.running = false;
        g.ended_at = now_millis();
        match result {
            Ok(url) => {
                g.success = true;
                g.result_url = url.clone();
                if !url.is_empty() {
                    log_ok(format!("Deployment live at: {}", url));
                } else {
                    log_ok("Deployment triggered successfully.");
                }
            }
            Err(e) => {
                g.success = false;
                g.error = e.clone();
                log_err(format!("Deploy failed: {}", e));
            }
        }
    });

    Ok(json!({ "started": true, "provider": provider }))
}

#[tauri::command]
pub async fn deploy_status() -> Value {
    // IMPORTANT: this command is `async` so Tauri 2 runs it on the async
    // runtime's worker thread instead of the main UI thread. The previous
    // sync version cloned the entire `logs: Vec<DeployLogLine>` on the
    // main thread every 1.2s, which froze the webview whenever logs grew
    // large or the deploy thread was mid-log.
    //
    // We acquire the lock (briefly — only to clone a snapshot) and recover
    // from poison so a previously panicked deploy thread doesn't break the
    // status polling. We also cap the returned logs to the last 500 lines
    // so the IPC payload stays small.
    let snapshot = {
        let g = match shared_deploy().lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let start = g.logs.len().saturating_sub(500);
        DeployInner {
            provider: g.provider.clone(),
            running: g.running,
            success: g.success,
            started_at: g.started_at,
            ended_at: g.ended_at,
            logs: g.logs[start..].to_vec(),
            result_url: g.result_url.clone(),
            error: g.error.clone(),
            stop_requested: g.stop_requested,
        }
    };
    json!({
        "provider": snapshot.provider,
        "running": snapshot.running,
        "success": snapshot.success,
        "startedAt": snapshot.started_at,
        "endedAt": snapshot.ended_at,
        "logs": snapshot.logs,
        "resultUrl": snapshot.result_url,
        "error": snapshot.error,
        "stopRequested": snapshot.stop_requested,
    })
}

#[tauri::command]
pub async fn deploy_stop() -> Value {
    // Async for the same reason as `deploy_status` — never block the
    // main thread on the shared mutex.
    if let Ok(mut g) = shared_deploy().lock() {
        g.stop_requested = true;
        g.running = false;
        g.ended_at = now_millis();
        g.success = false;
        g.error = "Cancelled by user".to_string();
    }
    json!({ "stopped": true })
}

#[tauri::command]
pub async fn clear_deploy_logs() -> Value {
    if let Ok(mut g) = shared_deploy().lock() {
        g.logs.clear();
    }
    json!({ "cleared": true })
}

/// Check if the deploy has been requested to stop. Call between steps so the
/// user's cancellation takes effect promptly.
fn stop_if_requested() -> Result<(), String> {
    let g = match shared_deploy().lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    if g.stop_requested {
        return Err("Deploy cancelled by user".to_string());
    }
    Ok(())
}

/* ═══════════════════════════════════════════════════════════════════════
   Helpers — config merge, redaction
   ═══════════════════════════════════════════════════════════════════════ */

fn merge_config(into: &mut Value, from: &Value) {
    if !into.is_object() {
        *into = from.clone();
        return;
    }
    if !from.is_object() {
        return;
    }
    let into_obj = into.as_object_mut().unwrap();
    for (k, v) in from.as_object().unwrap() {
        if let Some(existing) = into_obj.get(k).cloned() {
            // Per-provider merge: empty token strings preserve the saved one.
            if existing.is_object() && v.is_object() {
                let mut merged = existing.clone();
                merge_provider(&mut merged, v);
                into_obj.insert(k.clone(), merged);
            } else {
                into_obj.insert(k.clone(), v.clone());
            }
        } else {
            into_obj.insert(k.clone(), v.clone());
        }
    }
}

fn merge_provider(into: &mut Value, from: &Value) {
    if !into.is_object() || !from.is_object() {
        return;
    }
    let into_obj = into.as_object_mut().unwrap();
    for (k, v) in from.as_object().unwrap() {
        // Treat empty string or redacted sentinel as "don't overwrite"
        // for token-shaped fields. The frontend reads back redacted
        // values ("••••••••") and re-sends them on every save, so if we
        // don't skip them here the real token gets overwritten with the
        // sentinel whenever the user clicks Deploy or Test.
        let is_secret = k.contains("token") || k.contains("pat") || k == "password" || k == "api_key";
        if is_secret && v.is_string() {
            let s = v.as_str().unwrap_or("");
            if s.is_empty() || s == "••••••••" {
                continue;
            }
        }
        into_obj.insert(k.clone(), v.clone());
    }
}

/// Return the config with all token-like fields replaced with `••••••••` so
/// the frontend can render saved providers without ever exposing the PAT.
fn redact_config(mut cfg: Value) -> Value {
    redact_object(&mut cfg);
    cfg
}

fn redact_object(v: &mut Value) {
    if let Some(obj) = v.as_object_mut() {
        for (k, val) in obj.iter_mut() {
            if val.is_string()
                && (k.contains("token")
                    || k.contains("pat")
                    || k == "password"
                    || k == "api_key")
            {
                let s = val.as_str().unwrap_or("");
                if !s.is_empty() && s != "••••••••" {
                    *val = json!("••••••••");
                }
            } else if val.is_object() {
                redact_object(val);
            }
        }
    }
}

fn config_get<'a>(cfg: &'a Value, provider: &str) -> Option<&'a Value> {
    cfg.get(provider)
}

fn read_field(cfg: &Value, provider: &str, field: &str) -> Option<String> {
    let v = config_get(cfg, provider)?;
    let raw = v.get(field)?;
    let s = raw.as_str()?;
    if s.is_empty() || s == "••••••••" {
        None
    } else {
        Some(s.to_string())
    }
}

fn read_field_or_err(cfg: &Value, provider: &str, field: &str, label: &str) -> Result<String, String> {
    read_field(cfg, provider, field).ok_or_else(|| format!("Missing {} for {}", label, provider))
}

/* ═══════════════════════════════════════════════════════════════════════
   Top-level orchestrator — builds first (unless skipped), then dispatches
   ═══════════════════════════════════════════════════════════════════════ */

fn run_deploy(
    provider: &str,
    root: &Path,
    cfg: &Value,
    _skip_build: bool,
) -> Result<String, String> {
    log_info(format!("Starting {} deploy", provider));
    stop_if_requested()?;

    // Other providers (Vercel, GitHub Pages, Netlify) deploy cloud-side via REST API / Git remote
    // without invoking local build tasks on the user's local system.
    // Cloudflare deploys everything: Pages (Frontend) + Worker (Backend & Sync).

    // Step 1 — Push current branch to remote (non-blocking, capped at 20s) if configured
    if provider != "github_pages" {
        log_info("Pushing current branch to remote… (capped at 20s; non-blocking)");
        stop_if_requested()?;
        match git_push_quiet(root, 20) {
            Ok(()) => log_ok("Git push complete."),
            Err(e) => log_warn(format!("Git push skipped or failed (continuing with deploy anyway): {}", e)),
        }
    }

    // Step 2 — Dispatch to provider pipeline.
    log_info(format!("Phase: dispatching to provider '{}'", provider));
    stop_if_requested()?;
    let url = match provider {
        "vercel" => {
            log_info("Checkpoint: calling deploy_vercel…");
            let r = deploy_vercel(root, cfg)?;
            log_info("Checkpoint: deploy_vercel returned");
            r
        }
        "github_pages" => {
            log_info("Checkpoint: calling deploy_github_pages…");
            let r = deploy_github_pages(root, cfg)?;
            log_info("Checkpoint: deploy_github_pages returned");
            r
        }
        "cloudflare_pages" | "cloudflare" => {
            log_info("Checkpoint: calling deploy_cloudflare (Pages + Worker)…");
            let r = deploy_cloudflare_everything(root, cfg)?;
            log_info("Checkpoint: deploy_cloudflare returned");
            r
        }
        "netlify" => {
            log_info("Checkpoint: calling deploy_netlify…");
            let r = deploy_netlify(cfg)?;
            log_info("Checkpoint: deploy_netlify returned");
            r
        }
        other => return Err(format!("Unknown provider: {}", other)),
    };

    Ok(url)
}

fn git_push_quiet(root: &Path, secs: u64) -> Result<(), String> {
    let mut cmd = std::process::Command::new("git");
    cmd.args(["push"]).current_dir(root);
    // Suppress credential prompts so git push fails fast instead of hanging
    // on GCM or SSH passphrase dialogs.
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    // Also neutralise SSH askpass helpers that bypass GIT_TERMINAL_PROMPT.
    cmd.env("SSH_ASKPASS", "");
    cmd.env("SSH_ASKPASS_REQUIRE", "never");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = run_cmd_timeout(cmd, secs).map_err(|e| format!("Git push failed: {}", e))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).to_string());
    }
    Ok(())
}

/// Run a command with a timeout (in seconds). Kills the process if it does not
/// complete within the limit, preventing orphaned processes that would otherwise
/// accumulate when `git push` hangs on credential prompts.
pub(crate) fn run_cmd_timeout(mut cmd: std::process::Command, secs: u64) -> Result<std::process::Output, String> {
    crate::prereq::apply_fresh_path(&mut cmd);
    use std::io::Read;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to spawn: {}", e))?;

    let start = Instant::now();
    let timeout = Duration::from_secs(secs);

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut stdout = Vec::new();
                let mut stderr = Vec::new();
                let _ = child.stdout.as_mut().map(|s| s.read_to_end(&mut stdout));
                let _ = child.stderr.as_mut().map(|s| s.read_to_end(&mut stderr));
                return Ok(std::process::Output { status, stdout, stderr });
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("Command timed out after {}s", secs));
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Process error: {}", e));
            }
        }
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Vercel — POST /v13/deployments to trigger a production redeploy
   ═══════════════════════════════════════════════════════════════════════ */

fn build_vercel_client() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .user_agent("osler-admin/0.2 (tauri)")
        .timeout_connect(std::time::Duration::from_secs(15))
        // The POST /v13/deployments call only *creates* the deployment
        // record; the actual build runs asynchronously on Vercel's side.
        // 60s is plenty for the API round-trip and prevents the UI from
        // appearing to hang for 5 minutes when something goes wrong.
        .timeout(std::time::Duration::from_secs(60))
        .build()
}

fn test_vercel(cfg: &Value) -> Result<Value, String> {
    let token = read_field_or_err(cfg, "vercel", "token", "Personal Access Token")?;
    let client = ureq::AgentBuilder::new()
        .user_agent("osler-admin/0.2 (tauri)")
        .timeout(std::time::Duration::from_secs(15))
        .timeout_connect(std::time::Duration::from_secs(10))
        .build();
    log_info("Vercel test: GET https://api.vercel.com/v2/user …");
    let resp = client
        .get("https://api.vercel.com/v2/user")
        .set("Authorization", &format!("Bearer {}", token))
        .call()
        
        .map_err(|e| format!("Vercel connection test failed: {}", e))?;
    log_info("Vercel test: response received");
    let status = resp.status();
    if status < 200 || status >= 300 {
        let body = resp.into_string().unwrap_or_default();
        return Err(format!("Vercel rejected the token ({}): {}", status, body));
    }
    let json: Value = resp.into_json().map_err(|e| e.to_string())?;
    let user = json.get("user").and_then(|u| u.get("username")).and_then(|s| s.as_str()).unwrap_or("(unknown)");
    Ok(json!({ "user": user }))
}

fn deploy_vercel(root: &Path, cfg: &Value) -> Result<String, String> {
    let token = read_field_or_err(cfg, "vercel", "token", "Personal Access Token")?;
    let project = read_field_or_err(cfg, "vercel", "project_name", "Project name")?;
    let branch = read_field(cfg, "vercel", "branch").unwrap_or_else(|| crate::commands::git_branch_string(root).unwrap_or_else(|_| "main".to_string()));

    log_info(format!("Triggering Vercel production deploy for project '{}' (branch {})…", project, branch));

    let client = build_vercel_client();

    // ── Build the request body ───────────────────────────────────────────
    //
    // The Vercel v13/deployments endpoint accepts two shapes:
    //
    //   1. Simple redeploy — just `{ name, target }`. Vercel uses the
    //      project's already-connected Git repo and its production branch.
    //      This is the recommended path for "trigger a redeploy" UX.
    //
    //   2. Explicit Git source — `{ name, target, gitSource: { type, org,
    //      repo, ref, repoId } }`. Requires *all* of those fields; sending
    //      a half-formed `gitSource` (just `type` + `ref`) makes the API
    //      hang or 400 with a confusing error.
    //
    // The previous code sent shape #2 but with only `type` and `ref`,
    // which is why the POST appeared to hang for the full timeout. We now
    // send shape #1 by default (the common case — the user has already
    // connected their Git repo in Vercel's dashboard), and only attach a
    // full `gitSource` if the user has explicitly saved `org` + `repo` +
    // `repo_id` in the deploy config.
    let mut body = json!({
        "name": project,
        "target": "production",
    });

    let org = read_field(cfg, "vercel", "org");
    let repo = read_field(cfg, "vercel", "repo");
    let repo_id = read_field(cfg, "vercel", "repo_id");
    if org.is_some() && repo.is_some() && repo_id.is_some() {
        let repo_id_str = repo_id.unwrap();
        let repo_id_num: i64 = repo_id_str.parse().map_err(|_| {
            format!("vercel.repo_id must be a numeric GitHub repo ID (got '{}'). Find it via https://api.github.com/repos/{{owner}}/{{repo}}.", repo_id_str)
        })?;
        body["gitSource"] = json!({
            "type": "github",
            "org": org.unwrap(),
            "repo": repo.unwrap(),
            "ref": branch,
            "repoId": repo_id_num,
        });
        log_info("Using explicit gitSource (org + repo + repoId configured).");
    } else {
        // Simplest, most reliable path: let Vercel use the project's
        // already-linked Git repo. We pass `target` + `name` only.
        log_info("No explicit gitSource configured — Vercel will redeploy from the project's linked Git repo.");
    }

    let vercel_url = "https://api.vercel.com/v13/deployments?forceNew=1";
    log_info(format!("Vercel deploy: POST {} (60s timeout)…", vercel_url));
    let resp = client
        .post(vercel_url)
        .set("Authorization", &format!("Bearer {}", token))
        .send_json(&body)
        .map_err(|e| {
            // Distinguish timeout from other network errors so the user
            // can tell whether it's a network issue or a Vercel issue.
            let msg = e.to_string();
            if msg.contains("timed out") || msg.contains("deadline") {
                format!("Vercel API request timed out after 60s. Check your network connection and try again. (Body sent: {})", body)
            } else {
                format!("Vercel API request failed: {} (Body sent: {})", msg, body)
            }
        })?;
    log_info("Vercel deploy: response received");

    let status = resp.status();
    let text = resp.into_string().map_err(|e| format!("Failed to read Vercel response body: {}", e))?;
    if status < 200 || status >= 300 {
        // Try to extract Vercel's structured error message for clarity.
        let pretty = match serde_json::from_str::<Value>(&text) {
            Ok(v) => {
                let msg = v.pointer("/error/message").and_then(|s| s.as_str()).unwrap_or("");
                let code = v.pointer("/error/code").and_then(|s| s.as_str()).unwrap_or("");
                if !msg.is_empty() {
                    format!("Vercel API {} ({}): {}", status, code, msg)
                } else {
                    format!("Vercel API {}: {}", status, text)
                }
            }
            Err(_) => format!("Vercel API {}: {}", status, text),
        };
        return Err(pretty);
    }
    let json: Value = serde_json::from_str(&text).map_err(|e| format!("Vercel returned non-JSON ({}): {}", e, text))?;
    let id = json.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let url = json
        .get("url")
        .and_then(|v| v.as_str())
        .map(|s| format!("https://{}", s))
        .unwrap_or_else(|| format!("https://vercel.com/dashboard/deployments/{}", id));
    log_ok(format!("Vercel deployment created (id: {})", id));
    Ok(url)
}

/* ═══════════════════════════════════════════════════════════════════════
   GitHub Pages — push build output to the configured branch via the Git Data API
   ═══════════════════════════════════════════════════════════════════════ */

fn build_github_client() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(120))
        .build()
}

fn test_github_pages(cfg: &Value) -> Result<Value, String> {
    let token = read_field_or_err(cfg, "github_pages", "token", "Personal Access Token")?;
    let owner = read_field_or_err(cfg, "github_pages", "owner", "Owner")?;
    let repo  = read_field_or_err(cfg, "github_pages", "repo", "Repository")?;
    let client = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(15))
        .timeout_connect(std::time::Duration::from_secs(10))
        .build();

    let url = format!("https://api.github.com/repos/{}/{}", owner, repo);
    log_info(format!("GitHub test: GET {}", &url[..url.len().min(80)]));
    let resp = gh_get!(client, &url, token).map_err(|e| format!("GitHub connection test failed: {}", e))?;
    log_info("GitHub test: response received");
    let status = resp.status();
    if status < 200 || status >= 300 {
        let body = resp.into_string().unwrap_or_default();
        return Err(format!("GitHub API {}: {}", status, body));
    }
    let json: Value = resp.into_json().map_err(|e| e.to_string())?;
    let full = json.get("full_name").and_then(|s| s.as_str()).unwrap_or("");
    let default_branch = json.get("default_branch").and_then(|s| s.as_str()).unwrap_or("");
    Ok(json!({ "repo": full, "default_branch": default_branch }))
}

fn deploy_github_pages(root: &Path, cfg: &Value) -> Result<String, String> {
    let token = read_field_or_err(cfg, "github_pages", "token", "Personal Access Token")?;
    let owner = read_field_or_err(cfg, "github_pages", "owner", "Owner")?;
    let repo  = read_field_or_err(cfg, "github_pages", "repo", "Repository")?;
    let branch = read_field(cfg, "github_pages", "branch").unwrap_or_else(|| crate::commands::git_branch_string(root).unwrap_or_else(|_| "gh-pages".to_string()));
    let source_dir_name = read_field(cfg, "github_pages", "source_dir").unwrap_or_else(|| "auto".to_string());

    // Pick the source directory: explicit config > out/ if it exists > public/ as fallback.
    let source_dir = if source_dir_name == "auto" {
        let out = root.join("out");
        if out.is_dir() {
            out
        } else {
            log_warn("`out/` not found — falling back to `public/`. Configure a static export (`output: \"export\"`) for proper GitHub Pages deploys.");
            root.join("public")
        }
    } else {
        root.join(&source_dir_name)
    };

    if !source_dir.is_dir() {
        return Err(format!("Source directory not found: {}", source_dir.display()));
    }

    log_info(format!("Pushing contents of {} to {}/{} (branch {})…", source_dir.display(), owner, repo, branch));

    let client = build_github_client();
    let api = format!("https://api.github.com/repos/{}/{}", owner, repo);

    // 1. Collect files (relative path → bytes).
    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    collect_files(&source_dir, &source_dir, &mut files)?;
    log_info(format!("Found {} files to upload", files.len()));

    // 2. Get the current SHA of the target branch (or create the branch).
    let ref_url = format!("{}/git/refs/heads/{}", api, branch);
    log_info(format!("GH: GET refs/heads/{} …", branch));
    let head_sha: Option<String> = match gh_get!(client, &ref_url, token) {
        Ok(resp) if resp.status() >= 200 && resp.status() < 300 => {
            let json: Value = resp.into_json().map_err(|e| e.to_string())?;
            json.get("object").and_then(|o| o.get("sha")).and_then(|s| s.as_str()).map(|s| s.to_string())
        }
        _ => None,
    };
    log_info(format!("GH: head_sha = {:?}", head_sha.as_ref().map(|s| &s[..7.min(s.len())])));

    // 3. Get the tree SHA of the current head (if any).
    let mut base_tree: Option<String> = None;
    if let Some(sha) = &head_sha {
        let commit_url = format!("{}/git/commits/{}", api, sha);
        log_info(format!("GH: GET commit {} …", &sha[..7]));
        if let Ok(resp) = gh_get!(client, &commit_url, token) {
            if resp.status() >= 200 && resp.status() < 300 {
                if let Ok(json) = resp.into_json::<Value>() {
                    base_tree = json.get("tree").and_then(|t| t.get("sha")).and_then(|s| s.as_str()).map(|s| s.to_string());
                }
            }
        }
        log_info(format!("GH: base_tree = {:?}", base_tree.as_ref().map(|s| &s[..7.min(s.len())])));
    }

    // 4. Create a blob for each file.
    let mut tree_entries: Vec<Value> = Vec::new();
    let total = files.len();
    for (i, (path, bytes)) in files.iter().enumerate() {
        let blob_url = format!("{}/git/blobs", api);
        let body = json!({
            "content": B64.encode(bytes),
            "encoding": "base64",
        });
        log_info(format!("GH: blob {}/{} — {}", i + 1, total, path));
        let resp = gh_post!(client, &blob_url, token).send_json(&body).map_err(|e| e.to_string())?;
        if resp.status() < 200 || resp.status() >= 300 {
            let text = resp.into_string().unwrap_or_default();
            return Err(format!("Failed to create blob for {}: {}", path, text));
        }
        let blob_json: Value = resp.into_json().map_err(|e| e.to_string())?;
        let blob_sha = blob_json.get("sha").and_then(|s| s.as_str()).ok_or("Missing blob sha")?;
        tree_entries.push(json!({
            "path": path,
            "mode": "100644",
            "type": "blob",
            "sha": blob_sha,
        }));
    }
    log_info(format!("Created {} blobs", tree_entries.len()));

    // 5. Create a new tree.
    let tree_body = json!({
        "base_tree": base_tree,
        "tree": tree_entries,
    });
    let tree_url = format!("{}/git/trees", api);
    log_info("GH: POST tree …");
    let resp = gh_post!(client, &tree_url, token).send_json(&tree_body).map_err(|e| e.to_string())?;
    log_info("GH: tree response received");
    if resp.status() < 200 || resp.status() >= 300 {
        let text = resp.into_string().unwrap_or_default();
        return Err(format!("Failed to create tree: {}", text));
    }
    let tree_json: Value = resp.into_json().map_err(|e| e.to_string())?;
    let tree_sha = tree_json.get("sha").and_then(|s| s.as_str()).ok_or("Missing tree sha")?;
    log_info(format!("Created tree {}", &tree_sha[..7]));

    // 6. Create the commit.
    let mut commit_body = json!({
        "message": format!("Deploy to {} pages via Osler Admin", branch),
        "tree": tree_sha,
    });
    if let Some(sha) = &head_sha {
        commit_body["parents"] = json!([sha]);
    } else {
        commit_body["parents"] = json!([]);
    }
    let commit_url = format!("{}/git/commits", api);
    log_info("GH: POST commit …");
    let resp = gh_post!(client, &commit_url, token).send_json(&commit_body).map_err(|e| e.to_string())?;
    log_info("GH: commit response received");
    if resp.status() < 200 || resp.status() >= 300 {
        let text = resp.into_string().unwrap_or_default();
        return Err(format!("Failed to create commit: {}", text));
    }
    let commit_json: Value = resp.into_json().map_err(|e| e.to_string())?;
    let commit_sha = commit_json.get("sha").and_then(|s| s.as_str()).ok_or("Missing commit sha")?;
    log_ok(format!("Created commit {}", &commit_sha[..7]));

    // 7. Update the ref (create the branch if it doesn't exist).
    let ref_body = json!({ "sha": commit_sha, "force": true });
    let ref_resp = if head_sha.is_some() {
        log_info("GH: PATCH ref …");
        gh_patch!(client, &ref_url, token).send_json(&ref_body)
    } else {
        log_info("GH: POST ref (create branch) …");
        let create_url = format!("{}/git/refs", api);
        let create_body = json!({ "sha": commit_sha, "ref": format!("refs/heads/{}", branch) });
        gh_post!(client, &create_url, token).send_json(&create_body)
    };
    let resp = ref_resp.map_err(|e| e.to_string())?;
    log_info("GH: ref update response received");
    if resp.status() < 200 || resp.status() >= 300 {
        let text = resp.into_string().unwrap_or_default();
        return Err(format!("Failed to update ref: {}", text));
    }
    log_ok(format!("Updated {}/{} → {}", branch, repo, &commit_sha[..7]));

    let pages_url = format!("https://{}.github.io/{}/", owner, repo);
    Ok(pages_url)
}

fn collect_files(base: &Path, current: &Path, out: &mut Vec<(String, Vec<u8>)>) -> Result<(), String> {
    if !current.is_dir() {
        return Ok(());
    }
    let entries = std::fs::read_dir(current).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        if p.is_dir() {
            collect_files(base, &p, out)?;
        } else if p.is_file() {
            let rel = p.strip_prefix(base).map_err(|e| e.to_string())?;
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            let bytes = std::fs::read(&p).map_err(|e| e.to_string())?;
            out.push((rel_str, bytes));
        }
    }
    Ok(())
}

/* ═══════════════════════════════════════════════════════════════════════
   Cloudflare Pages — POST /accounts/.../projects/.../deployments to trigger
   a redeploy from the connected Git branch.
   ═══════════════════════════════════════════════════════════════════════ */

fn build_cloudflare_client() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(300))
        .build()
}

fn test_cloudflare_pages(cfg: &Value) -> Result<Value, String> {
    let token = read_field_or_err(cfg, "cloudflare_pages", "api_token", "API token")?;
    let account_id = read_field_or_err(cfg, "cloudflare_pages", "account_id", "Account ID")?;
    let project = read_field_or_err(cfg, "cloudflare_pages", "project_name", "Project name")?;
    let client = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(15))
        .timeout_connect(std::time::Duration::from_secs(10))
        .build();

    let url = format!("https://api.cloudflare.com/client/v4/accounts/{}/pages/projects/{}", account_id, project);
    log_info("Cloudflare test: GET project …");
    let resp = bearer_get!(client, &url, token).call().map_err(|e| format!("Cloudflare connection test failed: {}", e))?;
    log_info("Cloudflare test: response received");
    let status = resp.status();
    if status < 200 || status >= 300 {
        let body = resp.into_string().unwrap_or_default();
        return Err(format!("Cloudflare API {}: {}", status, body));
    }
    let json: Value = resp.into_json().map_err(|e| e.to_string())?;
    let name = json.pointer("/result/name").and_then(|s| s.as_str()).unwrap_or("");
    let subdomain = json.pointer("/result/subdomain").and_then(|s| s.as_str()).unwrap_or("");
    Ok(json!({ "project": name, "subdomain": subdomain }))
}

fn deploy_cloudflare_pages(root: &Path, cfg: &Value) -> Result<String, String> {
    let token = read_field_or_err(cfg, "cloudflare_pages", "api_token", "API token")?;
    let account_id = read_field_or_err(cfg, "cloudflare_pages", "account_id", "Account ID")?;
    let project = read_field_or_err(cfg, "cloudflare_pages", "project_name", "Project name")?;
    let branch = read_field(cfg, "cloudflare_pages", "branch").unwrap_or_else(|| crate::commands::git_branch_string(root).unwrap_or_else(|_| "main".to_string()));

    log_info(format!("Triggering Cloudflare Pages deploy for '{}' (branch {})…", project, branch));

    let client = build_cloudflare_client();
    let url = format!(
        "https://api.cloudflare.com/client/v4/accounts/{}/pages/projects/{}/deployments",
        account_id, project
    );
    // The Pages "Create Deployment" endpoint takes multipart/form-data — a
    // JSON body is undocumented and can silently deploy the default branch.
    let boundary = format!("------------------------{}", now_millis());
    let mut body: Vec<u8> = Vec::new();
    body.extend_from_slice(format!("--{}\r\n", boundary).as_bytes());
    body.extend_from_slice(b"Content-Disposition: form-data; name=\"branch\"\r\n\r\n");
    body.extend_from_slice(branch.as_bytes());
    body.extend_from_slice(format!("\r\n--{}--\r\n", boundary).as_bytes());
    log_info("Cloudflare deploy: POST deployment (300s timeout)…");
    let resp = bearer_post!(client, &url, token)
        .set("Content-Type", &format!("multipart/form-data; boundary={}", boundary))
        .send_bytes(&body)
        .map_err(|e| e.to_string())?;
    log_info("Cloudflare deploy: response received");

    let status = resp.status();
    let text = resp.into_string().map_err(|e| e.to_string())?;
    if status < 200 || status >= 300 {
        return Err(format!("Cloudflare API {}: {}", status, text));
    }
    let json: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let id = json.pointer("/result/id").and_then(|s| s.as_str()).unwrap_or("");
    let url_out = json
        .pointer("/result/url")
        .and_then(|s| s.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("https://dash.cloudflare.com/{}/pages/view/{}", account_id, project));
    log_ok(format!("Cloudflare deployment created (id: {})", id));
    Ok(url_out)
}

fn deploy_cloudflare_everything(root: &Path, cfg: &Value) -> Result<String, String> {
    let token = read_field_or_err(cfg, "cloudflare_pages", "api_token", "API token")?;
    let account_id = read_field_or_err(cfg, "cloudflare_pages", "account_id", "Account ID")?;

    // Step 1/2: Deploy Cloudflare Pages (Frontend web app)
    log_info("--- Step 1/2: Deploying Cloudflare Pages (Frontend) ---");
    let pages_url = deploy_cloudflare_pages(root, cfg)?;

    // Step 2/2: Deploy Cloudflare Worker (Backend & Sync) — a failure here
    // fails the whole pipeline: the frontend is useless without its backend,
    // so swallowing the error would report success on a broken deploy.
    log_info("--- Step 2/2: Deploying Cloudflare Worker (Backend & Sync) ---");
    deploy_cloudflare_worker(root, &token, &account_id)?;

    Ok(pages_url)
}

fn deploy_cloudflare_worker(root: &Path, token: &str, account_id: &str) -> Result<(), String> {
    let worker_dir = root.join("cloudflare").join("worker");
    if !worker_dir.is_dir() {
        log_info("No cloudflare/worker directory found — skipping Worker deploy.");
        return Ok(());
    }

    log_info("Deploying Cloudflare Worker backend from cloudflare/worker…");

    // Attempt Wrangler CLI execution first
    let pm = which::which("npx")
        .map(|_| "npx")
        .or_else(|_| which::which("bunx").map(|_| "bunx"))
        .or_else(|_| which::which("wrangler").map(|_| "wrangler"));

    let wrangler_res = if let Ok(cmd_name) = pm {
        let mut cmd = std::process::Command::new(cmd_name);
        if cmd_name == "npx" || cmd_name == "bunx" {
            cmd.args(["wrangler", "deploy"]);
        } else {
            cmd.args(["deploy"]);
        }
        cmd.current_dir(&worker_dir);
        cmd.env("CLOUDFLARE_API_TOKEN", token);
        cmd.env("CLOUDFLARE_ACCOUNT_ID", account_id);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        run_cmd_timeout(cmd, 120)
    } else {
        Err("Wrangler CLI not found on local system PATH".to_string())
    };

    // Wrangler is the only correct deploy path: a raw API upload cannot carry
    // the Worker's module graph, bindings, or Durable Object migration.
    match wrangler_res {
        Ok(out) if out.status.success() => {
            log_ok("Cloudflare Worker deployed successfully via Wrangler.");
            Ok(())
        }
        Ok(out) => Err(format!(
            "Wrangler deploy failed (exit {}): {}",
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stderr).trim()
        )),
        Err(e) => Err(format!("Wrangler CLI could not be executed: {e}")),
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Netlify — POST /sites/{site_id}/deploys to trigger a manual build from Git
   ═══════════════════════════════════════════════════════════════════════ */

fn build_netlify_client() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(300))
        .build()
}

fn test_netlify(cfg: &Value) -> Result<Value, String> {
    let token = read_field_or_err(cfg, "netlify", "token", "Personal Access Token")?;
    let site_id = read_field_or_err(cfg, "netlify", "site_id", "Site ID")?;
    let client = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(15))
        .timeout_connect(std::time::Duration::from_secs(10))
        .build();

    let url = format!("https://api.netlify.com/api/v1/sites/{}", site_id);
    log_info("Netlify test: GET site …");
    let resp = bearer_get!(client, &url, token).call().map_err(|e| format!("Netlify connection test failed: {}", e))?;
    log_info("Netlify test: response received");
    let status = resp.status();
    if status < 200 || status >= 300 {
        let body = resp.into_string().unwrap_or_default();
        return Err(format!("Netlify API {}: {}", status, body));
    }
    let json: Value = resp.into_json().map_err(|e| e.to_string())?;
    let name = json.get("name").and_then(|s| s.as_str()).unwrap_or("");
    let ssl_url = json.get("ssl_url").and_then(|s| s.as_str()).unwrap_or("");
    Ok(json!({ "name": name, "url": ssl_url }))
}

fn deploy_netlify(cfg: &Value) -> Result<String, String> {
    let token = read_field_or_err(cfg, "netlify", "token", "Personal Access Token")?;
    let site_id = read_field_or_err(cfg, "netlify", "site_id", "Site ID")?;
    let title = read_field(cfg, "netlify", "deploy_title").unwrap_or_else(|| "Osler Admin deploy".to_string());

    log_info(format!("Triggering Netlify deploy for site '{}'…", site_id));

    let client = build_netlify_client();
    let url = format!("https://api.netlify.com/api/v1/sites/{}/deploys", site_id);
    let body = json!({
        "trigger": "manual-deploy",
        "title": title,
    });
    log_info("Netlify deploy: POST deploy (300s timeout)…");
    let resp = bearer_post!(client, &url, token)
        .send_json(&body)
        .map_err(|e| e.to_string())?;
    log_info("Netlify deploy: response received");

    let status = resp.status();
    let text = resp.into_string().map_err(|e| e.to_string())?;
    if status < 200 || status >= 300 {
        return Err(format!("Netlify API {}: {}", status, text));
    }
    let json: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let id = json.get("id").and_then(|s| s.as_str()).unwrap_or("");
    let ssl_url = json.get("ssl_url").and_then(|s| s.as_str()).map(|s| s.to_string());
    log_ok(format!("Netlify deploy triggered (id: {})", id));
    Ok(ssl_url.unwrap_or_else(|| format!("https://app.netlify.com/sites/{}/deploys/{}", site_id, id)))
}

/* ═══════════════════════════════════════════════════════════════════════
   Direct CLI deployment commands (npm run deploy:pages / deploy:worker / full-stack)
   ═══════════════════════════════════════════════════════════════════════ */

fn run_streaming_cmd(cmd_name: &str, args: &[&str], cwd: &Path) -> Result<String, String> {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    log_info(format!("Executing: {} {} in {}", cmd_name, args.join(" "), cwd.display()));

    // Windows: `npm` / `npx` are `.cmd` shims, so they need cmd.exe to resolve.
    // `node` is a real executable and must NOT go through cmd.exe: cmd re-parses
    // the command line, so a project name like `app & calc` runs `calc`, and a
    // stray `&` truncates the command (deploy_full_stack passes project, worker,
    // D1, R2 and origin straight from the admin UI into a `node` invocation).
    let needs_shell = cfg!(target_os = "windows")
        && !cmd_name.eq_ignore_ascii_case("node")
        && !cmd_name.to_ascii_lowercase().ends_with(".exe");
    if needs_shell {
        // Arguments reach cmd.exe as one command line, where & | < > ^ % are
        // metacharacters even inside quotes. Refuse dynamic ones instead of
        // trying to escape them.
        for a in args {
            if a.chars().any(|c| matches!(c, '&' | '|' | '<' | '>' | '^' | '%' | '"' | '\r' | '\n')) {
                return Err(format!(
                    "Refusing to run `{}` with a shell metacharacter in argument {:?}",
                    cmd_name, a
                ));
            }
        }
    }

    let mut cmd = if needs_shell {
        let mut c = Command::new("cmd");
        c.args(["/C", cmd_name]);
        for a in args {
            c.arg(a);
        }
        c
    } else {
        let mut c = Command::new(cmd_name);
        c.args(args);
        c
    };

    cmd.current_dir(cwd);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    crate::prereq::apply_fresh_path(&mut cmd);

    let mut child = cmd.spawn().map_err(|e| format!("Failed to start command: {}", e))?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let t1 = std::thread::spawn(move || {
        if let Some(out) = stdout {
            let reader = BufReader::new(out);
            for line in reader.lines().filter_map(|l| l.ok()) {
                log_info(&line);
            }
        }
    });

    let t2 = std::thread::spawn(move || {
        if let Some(err) = stderr {
            let reader = BufReader::new(err);
            for line in reader.lines().filter_map(|l| l.ok()) {
                log_warn(&line);
            }
        }
    });

    let _ = t1.join();
    let _ = t2.join();

    let status = child.wait().map_err(|e| format!("Command error: {}", e))?;
    if !status.success() {
        return Err(format!("Command exited with status {}", status));
    }
    Ok("Command completed successfully".into())
}

/// Deploy static Next.js export to Cloudflare Pages via `npm run deploy:pages`.
/// Build the instance's frontend (`npm run build`) into `out/`.
///
/// Deploying Pages publishes the `out/` directory, so without a build the
/// deploy publishes nothing — or, worse, an `out/` left over from an earlier
/// build of different code. Making the build an explicit step removes both.
#[tauri::command]
pub async fn build_project(
    target_path: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = match target_path {
        Some(p) => std::path::PathBuf::from(p),
        None => crate::commands::root_or_err_pub(&state)?,
    };
    if !root.join("package.json").is_file() {
        return Err(format!("No project found at {}", root.display()));
    }
    {
        let mut g = match shared_deploy().lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        g.provider = "build".into();
        g.running = true;
        g.success = false;
        g.started_at = now_millis();
        g.ended_at = 0;
        g.logs.clear();
        g.error = String::new();
    }
    let root_clone = root.clone();
    std::thread::spawn(move || {
        log_info("Building the frontend (npm run build)…");
        let res = run_streaming_cmd("npm", &["run", "build"], &root_clone);
        let mut g = match shared_deploy().lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        g.running = false;
        g.ended_at = now_millis();
        match res {
            Ok(out) => {
                if !root_clone.join("out").is_dir() {
                    g.success = false;
                    g.error = "The build finished but produced no out/ folder to publish.".into();
                } else {
                    g.success = true;
                    g.result_url = format!("{}\n{}", g.result_url, out.trim()).trim().to_string();
                }
            }
            Err(e) => {
                g.success = false;
                g.error = e;
            }
        }
    });
    Ok(json!({ "started": true }))
}

#[tauri::command]
pub async fn deploy_pages_cli(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;

    {
        let mut g = match shared_deploy().lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        g.provider = "cloudflare_pages_cli".into();
        g.running = true;
        g.success = false;
        g.started_at = now_millis();
        g.ended_at = 0;
        g.logs.clear();
        g.result_url = String::new();
        g.error = String::new();
    }

    let root_clone = root.clone();
    std::thread::spawn(move || {
        log_info("Starting 'npm run deploy:pages'…");
        let res = run_streaming_cmd("npm", &["run", "deploy:pages"], &root_clone);
        let mut g = match shared_deploy().lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        g.running = false;
        g.ended_at = now_millis();
        match res {
            Ok(_) => {
                g.success = true;
                log_ok("Cloudflare Pages deployed successfully!");
            }
            Err(e) => {
                g.success = false;
                g.error = e.clone();
                log_err(format!("Cloudflare Pages deploy failed: {}", e));
            }
        }
    });

    Ok(json!({ "started": true, "command": "npm run deploy:pages" }))
}

/// Deploy backend Worker to Cloudflare Workers via `npm run deploy:worker`.
#[tauri::command]
pub async fn deploy_worker_cli(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;

    {
        let mut g = match shared_deploy().lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        g.provider = "cloudflare_worker_cli".into();
        g.running = true;
        g.success = false;
        g.started_at = now_millis();
        g.ended_at = 0;
        g.logs.clear();
        g.result_url = String::new();
        g.error = String::new();
    }

    let root_clone = root.clone();
    std::thread::spawn(move || {
        log_info("Starting 'npm run deploy:worker'…");
        let res = run_streaming_cmd("npm", &["run", "deploy:worker"], &root_clone);
        let mut g = match shared_deploy().lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        g.running = false;
        g.ended_at = now_millis();
        match res {
            Ok(_) => {
                g.success = true;
                log_ok("Cloudflare Worker deployed successfully!");
            }
            Err(e) => {
                g.success = false;
                g.error = e.clone();
                log_err(format!("Cloudflare Worker deploy failed: {}", e));
            }
        }
    });

    Ok(json!({ "started": true, "command": "npm run deploy:worker" }))
}

/// Deploy full Cloudflare stack (D1 database, R2 bucket, migrations, Worker, and Pages).
#[tauri::command]
pub async fn deploy_cloudflare_full_stack(
    target_dir: Option<String>,
    origin: String,
    project: Option<String>,
    worker_url: Option<String>,
    worker_name: Option<String>,
    d1: Option<String>,
    r2: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = if let Some(td) = target_dir {
        PathBuf::from(td)
    } else {
        crate::commands::root_or_err_pub(&state)?
    };

    {
        let mut g = match shared_deploy().lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        g.provider = "cloudflare_full_stack".into();
        g.running = true;
        g.success = false;
        g.started_at = now_millis();
        g.ended_at = 0;
        g.logs.clear();
        g.result_url = String::new();
        g.error = String::new();
    }

    let proj_name = project.unwrap_or_else(|| "osler".to_string());
    let worker_name = worker_name.unwrap_or_else(|| "osler-cloud".to_string());
    let d1_name = d1.unwrap_or_else(|| "osler-cloud".to_string());
    let r2_name = r2.unwrap_or_else(|| "osler-content".to_string());

    let root_clone = root.clone();
    std::thread::spawn(move || {
        log_info("━━━ Cloudflare Full-Stack Deploy Started ━━━");
        log_info(format!("Origin: {} | Project: {} | Worker: {} | D1: {} | R2: {}", origin, proj_name, worker_name, d1_name, r2_name));

        let mut args: Vec<String> = vec![
            "scripts/cloudflare-init.js".into(),
            "--origin".into(),
            origin,
            "--project".into(),
            proj_name,
            "--worker-name".into(),
            worker_name,
            "--d1".into(),
            d1_name,
            "--r2".into(),
            r2_name,
        ];
        if let Some(wu) = worker_url {
            if !wu.trim().is_empty() {
                args.push("--worker-url".into());
                args.push(wu);
            }
        }

        let arg_slices: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        let res = run_streaming_cmd("node", &arg_slices, &root_clone);

        let mut g = match shared_deploy().lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        g.running = false;
        g.ended_at = now_millis();
        match res {
            Ok(_) => {
                g.success = true;
                log_ok("Cloudflare Full-Stack deployment completed successfully!");
            }
            Err(e) => {
                g.success = false;
                g.error = e.clone();
                log_err(format!("Cloudflare Full-Stack deploy failed: {}", e));
            }
        }
    });

    Ok(json!({ "started": true, "pipeline": "cloudflare_full_stack" }))
}
