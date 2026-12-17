// deploy.rs — Deploy pipelines for the Osler admin dashboard.
//
// One provider: Cloudflare, driven by an API token supplied by the user and
// stored in a per-project config file. Vercel, Netlify and GitHub Pages were
// removed; their blocks are stripped from the config on first load.

use crate::commands::ProjectRoot;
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

/// Deploy targets this app supports. Vercel, Netlify and GitHub Pages were
/// removed: their credentials, API clients and cards are gone, and only
/// Cloudflare remains.
const SUPPORTED_PROVIDERS: [&str; 1] = ["cloudflare_pages"];
/// Providers that used to exist. Named so the app can say why a saved config
/// or an old call is refused instead of calling it unknown.
const REMOVED_PROVIDERS: [&str; 3] = ["vercel", "netlify", "github_pages"];

fn provider_is_supported(id: &str) -> bool {
    SUPPORTED_PROVIDERS.contains(&id)
}

/// The first key in an incoming config that belongs to a removed provider, so
/// a save can refuse it instead of quietly writing a dead credential back.
fn removed_provider_key(config: &Value) -> Option<String> {
    let obj = config.as_object()?;
    REMOVED_PROVIDERS
        .iter()
        .find(|id| obj.contains_key(**id))
        .map(|id| id.to_string())
}

fn unsupported_provider_message(id: &str) -> String {
    if REMOVED_PROVIDERS.contains(&id) {
        format!(
            "{} deploys were removed. Cloudflare is the only deploy target now.",
            id
        )
    } else {
        format!("Unknown deploy provider: {}", id)
    }
}

/// Drop the blocks the cancelled providers left in `.osler-admin/deploy.json`,
/// leaving the Cloudflare block alone. Writes the file back only when
/// something was actually removed, and returns what it removed so the Deploy
/// page can say so once.
fn strip_removed_providers(root: &Path) -> Vec<String> {
    let mut cfg = read_deploy_config(root);
    let mut removed: Vec<String> = Vec::new();
    if let Some(obj) = cfg.as_object_mut() {
        for id in REMOVED_PROVIDERS {
            if obj.remove(id).is_some() {
                removed.push(id.to_string());
            }
        }
    }
    if removed.is_empty() {
        return removed;
    }
    match write_deploy_config(root, &cfg) {
        Ok(()) => log_info(format!(
            "Removed cancelled provider settings from deploy.json: {}.",
            removed.join(", ")
        )),
        Err(e) => log_warn(format!(
            "Could not rewrite deploy.json after removing cancelled providers: {}",
            e
        )),
    }
    removed
}

fn admin_dir(root: &Path) -> PathBuf {
    root.join(ADMIN_DIR)
}

/// The deploy settings for callers that hold a root, not a Tauri state.
pub(crate) fn read_deploy_config_pub(root: &Path) -> Value {
    read_deploy_config(root)
}

fn deploy_config_path(root: &Path) -> PathBuf {
    admin_dir(root).join(DEPLOY_CONFIG_FILE)
}

fn read_deploy_config(root: &Path) -> Value {
    let p = deploy_config_path(root);
    if !p.is_file() {
        return json!({});
    }
    match crate::secret_store::read(&p) {
        Some(s) => serde_json::from_str(&s).unwrap_or_else(|_| json!({})),
        None => json!({}),
    }
}

fn write_deploy_config(root: &Path, cfg: &Value) -> Result<(), String> {
    let dir = admin_dir(root);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let body = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    let p = deploy_config_path(root);
    // Windows: sealed in the Credential Manager, file keeps a marker (see
    // src/secret_store.rs). Unix: the file, as before.
    crate::secret_store::write(&p, &body)?;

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
    // Cancelled providers are cleared the first time the Deploy page loads, so
    // no dead credential stays on disk waiting for someone to press Clear.
    let removed = strip_removed_providers(&root);
    let mut payload = redact_config(read_deploy_config(&root));
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("_removedProviders".to_string(), json!(removed));
    }
    Ok(payload)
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
    if let Some(id) = removed_provider_key(&config) {
        return Err(unsupported_provider_message(&id));
    }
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
        // The request and its refusals are osler-core's now: the native window
        // tests the same connection through the same function.
        "cloudflare_pages" => {
            let token = read_field_or_err(&cfg, "cloudflare_pages", "api_token", "API token")?;
            let account_id =
                read_field_or_err(&cfg, "cloudflare_pages", "account_id", "Account ID")?;
            let project =
                read_field_or_err(&cfg, "cloudflare_pages", "project_name", "Project name")?;
            osler_core::deploy::test_pages_connection(&token, &account_id, &project)
                .map(|p| osler_core::deploy::connection_details(&p))
                .map_err(|e| e.english())
        }
        other => Err(unsupported_provider_message(other)),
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

/// Whether a config key names a credential.
///
/// `token` is safe to substring-match. `pat` is not: `path`, `pattern`, `patch`
/// and `compatible` all contain it, so a provider field called `path` was being
/// redacted to bullets on read and then skipped on write, which made a cleared
/// path silently keep its old value. A PAT key is `pat` on its own or at the end
/// of a camel/snake name (`github_pat`, `githubPat`).
fn is_secret_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    if lower.contains("token") || lower == "password" || lower == "api_key" {
        return true;
    }
    lower == "pat" || lower.ends_with("pat")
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
        let is_secret = is_secret_key(k);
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
            if val.is_string() && is_secret_key(k) {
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
    log_info("Pushing current branch to remote… (capped at 20s; non-blocking)");
    stop_if_requested()?;
    match git_push_quiet(root, 20) {
        Ok(()) => log_ok("Git push complete."),
        Err(e) => log_warn(format!("Git push skipped or failed (continuing with deploy anyway): {}", e)),
    }

    // Step 2 — Dispatch to provider pipeline.
    log_info(format!("Phase: dispatching to provider '{}'", provider));
    stop_if_requested()?;
    let url = match provider {
        "cloudflare_pages" | "cloudflare" => {
            log_info("Checkpoint: calling deploy_cloudflare (Pages + Worker)…");
            let r = deploy_cloudflare_everything(root, cfg)?;
            log_info("Checkpoint: deploy_cloudflare returned");
            r
        }
        other => return Err(unsupported_provider_message(other)),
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

/// The Cloudflare API token and account id this instance already deploys with.
/// `wrangler tail` reads with the same credentials, so a Worker command needs no
/// second setup. None means the instance has not been set up for Cloudflare yet.
pub(crate) fn cloudflare_credentials(root: &Path) -> Option<(String, String)> {
    let cfg = read_deploy_config(root);
    let token = read_field(&cfg, "cloudflare_pages", "api_token")?;
    let account_id = read_field(&cfg, "cloudflare_pages", "account_id")?;
    Some((token, account_id))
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

#[cfg(test)]
mod provider_removal_tests {
    use super::*;

    #[test]
    fn only_cloudflare_is_supported() {
        assert!(provider_is_supported("cloudflare_pages"));
        for gone in ["vercel", "netlify", "github_pages"] {
            assert!(!provider_is_supported(gone), "{} should be gone", gone);
        }
        assert!(!provider_is_supported("heroku"));
    }

    #[test]
    fn a_removed_provider_is_named_as_removed_not_unknown() {
        let msg = unsupported_provider_message("vercel");
        assert!(msg.contains("removed"));
        assert!(!msg.contains("Unknown"));
        assert!(unsupported_provider_message("heroku").contains("Unknown"));
    }

    #[test]
    fn an_incoming_config_cannot_bring_a_removed_provider_back() {
        let incoming = json!({ "vercel": { "token": "x" } });
        assert_eq!(removed_provider_key(&incoming).as_deref(), Some("vercel"));
        let fine = json!({ "cloudflare_pages": { "api_token": "x" } });
        assert!(removed_provider_key(&fine).is_none());
    }

    #[test]
    fn loading_strips_cancelled_blocks_and_keeps_cloudflare() {
        let root = std::env::temp_dir().join(format!(
            "osler-deploy-migration-{}",
            std::process::id()
        ));
        let admin = root.join(".osler-admin");
        std::fs::create_dir_all(&admin).unwrap();
        let file = admin.join("deploy.json");
        std::fs::write(
            &file,
            r#"{"cloudflare_pages":{"api_token":"keep"},"vercel":{"token":"drop"},"netlify":{"token":"drop"},"github_pages":{"token":"drop"}}"#,
        )
        .unwrap();

        let removed = strip_removed_providers(&root);
        assert_eq!(removed.len(), 3);

        // Read back through secret_store: on Windows the rewrite seals the
        // document in the Credential Manager and the file holds only a marker.
        let after: Value =
            serde_json::from_str(&crate::secret_store::read(&file).unwrap()).unwrap();
        assert!(after.get("vercel").is_none());
        assert!(after.get("netlify").is_none());
        assert!(after.get("github_pages").is_none());
        assert_eq!(after["cloudflare_pages"]["api_token"], json!("keep"));

        // A second load has nothing to remove and leaves the file alone.
        assert!(strip_removed_providers(&root).is_empty());

        let _ = std::fs::remove_dir_all(&root);
    }
}

/// Cloudflare's own check that a token is usable, and the expiry it reports.
/// `0` means the request never left.
pub fn verify_cloudflare_token(token: &str) -> (u16, String) {
    let req = ureq::get("https://api.cloudflare.com/client/v4/user/tokens/verify")
        .set("User-Agent", "osler-instance-manager")
        .set("Authorization", &format!("Bearer {}", token));
    match req.call() {
        Ok(resp) => (resp.status(), resp.into_string().unwrap_or_default()),
        Err(ureq::Error::Status(code, resp)) => (code, resp.into_string().unwrap_or_default()),
        Err(_) => (0, String::new()),
    }
}

#[cfg(test)]
mod secret_key_tests {
    use super::*;

    #[test]
    fn a_path_is_not_a_credential() {
        for key in ["path", "pattern", "patch", "compatible", "deploy_path", "site_name"] {
            assert!(!is_secret_key(key), "{} must stay readable and overwritable", key);
        }
        for key in ["github_pat", "githubPat", "pat", "api_token", "cf_token", "password", "api_key"] {
            assert!(is_secret_key(key), "{} must be treated as a credential", key);
        }
    }

    #[test]
    fn a_cleared_path_survives_the_merge() {
        let mut into = json!({ "provider": { "path": "/api/deploy", "api_token": "real" } });
        let from = json!({ "provider": { "path": "", "api_token": "" } });
        merge_provider(&mut into["provider"], &from["provider"]);
        assert_eq!(into["provider"]["path"], json!(""));
        assert_eq!(into["provider"]["api_token"], json!("real"));
    }
}
