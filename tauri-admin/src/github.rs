// github.rs — GitHub OAuth sign-in, repo browsing, fork, clone, and the
// branch → PR → merge workflow that powers the multi-user content management
// story for the Osler admin dashboard.
//
// The user signs in via the OAuth Web Flow:
//   1. `gh_sign_in` generates a random state, spawns a one-shot HTTP server on
//      127.0.0.1:7878, and returns the GitHub authorize URL.
//   2. The frontend opens that URL in the system browser via `open_external`.
//   3. The user authorises on github.com; GitHub redirects to
//      http://localhost:7878/callback?code=…&state=…
//   4. The local server validates the state, exchanges the code for an access
//      token via POST https://github.com/login/oauth/access_token, stores the
//      token (project-local first, global fallback), and returns a success
//      HTML page to the browser.
//   5. The frontend polls `gh_auth_status` to pick up the token.
//
// All network calls go through `ureq` from Rust so the webview CSP doesn't
// need to grow extra `connect-src` entries for github.com.
//
// Tokens are stored under:
//   • Project-local: <project_root>/.osler-admin/github.json   (mode 0600)
//   • Global:        <HOME>/.config/osler-admin/github.json     (mode 0600)
// The project-local token takes precedence; if absent, the global token is
// used. `gh_sign_out` clears both.

use crate::commands::ProjectRoot;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{State, Window};

/* ═══════════════════════════════════════════════════════════════════════
   Constants — OAuth endpoints + client_id placeholder
   ═══════════════════════════════════════════════════════════════════════ */

/// OAuth client_id, injected at build time from the `GH_OAUTH_CLIENT_ID` value
/// in the project's `.env` (a PUBLIC client id — safe to ship). If no `.env`
/// was present at build time, this resolves to an empty string and the user
/// must set their own client_id via Settings → GitHub (or the setup wizard).
/// This is a public OAuth app identifier — never a secret.
const DEFAULT_GH_CLIENT_ID: &str = match option_env!("OSLER_GH_CLIENT_ID") {
    Some(id) if !id.is_empty() => id,
    _ => "",
};

/// OAuth redirect URI. Must match what's registered for the OAuth App on
/// GitHub. The local HTTP server binds this exact port.
const REDIRECT_URI: &str = "http://localhost:7878/callback";
const LOCAL_CALLBACK_PORT: u16 = 7878;

/// OAuth scopes requested. `repo` covers read/write to public + private repos
/// (needed for fork + push + PR + merge). `user` gives us the user's identity
/// for the sign-in card.
const OAUTH_SCOPES: &str = "repo user";

const GH_API_BASE: &str = "https://api.github.com";
/// The same base, for the few callers outside this module (the update check).
pub(crate) const API_BASE: &str = GH_API_BASE;
const GH_OAUTH_AUTHORIZE: &str = "https://github.com/login/oauth/authorize";
const GH_OAUTH_TOKEN: &str = "https://github.com/login/oauth/access_token";

/* ═══════════════════════════════════════════════════════════════════════
   Shared state — OAuth pending + cached auth + OAuth config
   ═══════════════════════════════════════════════════════════════════════ */

#[derive(Default, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubAuthState {
    pub authenticated: bool,
    pub login: String,
    pub name: String,
    pub avatar_url: String,
    pub scopes: Vec<String>,
    /// Where the active token came from: "project" | "global" | ""
    pub token_source: String,
    /// Whether an OAuth flow is currently pending (server listening).
    pub oauth_pending: bool,
    /// Last OAuth error, if any.
    pub oauth_error: String,
}

#[derive(Default, Clone)]
struct OAuthPending {
    pub state: String,
    pub pending: bool,
    pub error: String,
    pub token: String,
}

/// Runtime OAuth config (client_id, optional client_secret for confidential
/// apps). Persisted at the global config path so users set it once per machine.
#[derive(Default, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthConfig {
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub client_secret: String,
}

fn shared_oauth() -> &'static Arc<Mutex<OAuthPending>> {
    static SHARED: OnceLock<Arc<Mutex<OAuthPending>>> = OnceLock::new();
    SHARED.get_or_init(|| Arc::new(Mutex::new(OAuthPending::default())))
}

fn shared_auth() -> &'static Arc<Mutex<GitHubAuthState>> {
    static SHARED: OnceLock<Arc<Mutex<GitHubAuthState>>> = OnceLock::new();
    SHARED.get_or_init(|| Arc::new(Mutex::new(GitHubAuthState::default())))
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/* ═══════════════════════════════════════════════════════════════════════
   URL encode/decode — minimal percent-encoding helpers
   ═══════════════════════════════════════════════════════════════════════ */

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for byte in s.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{:02X}", byte)),
        }
    }
    out
}

/// Escape text for the local OAuth helper page. Only what that page needs:
/// the interpolated values are error strings, never markup.
fn html_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn url_decode(s: &str) -> String {
    let mut out = Vec::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = hex_val(bytes[i + 1]);
            let lo = hex_val(bytes[i + 2]);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        if bytes[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Generate cryptographically random OAuth state and PKCE verifier material.
fn secure_random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).map_err(|e| format!("Could not generate OAuth randomness: {}", e))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn pkce_challenge(code_verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(code_verifier.as_bytes()))
}

/* ═══════════════════════════════════════════════════════════════════════
   Token storage — project-local + global
   ═══════════════════════════════════════════════════════════════════════ */

const ADMIN_DIR: &str = ".osler-admin";
const GH_TOKEN_FILE: &str = "github.json";
const GH_OAUTH_CONFIG_FILE: &str = "oauth-config.json";

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredToken {
    token: String,
    login: String,
    name: String,
    avatar_url: String,
    scopes: Vec<String>,
    saved_at: u64,
}

fn project_token_path(root: &Path) -> PathBuf {
    root.join(ADMIN_DIR).join(GH_TOKEN_FILE)
}

/// Global config dir: $HOME/.config/osler-admin on Linux, %APPDATA%/osler-admin
/// on Windows, ~/Library/Application Support/osler-admin on macOS. We don't
/// pull in the `dirs` crate for this — a simple env-based resolver keeps the
/// dependency list lean.
fn global_config_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return Some(PathBuf::from(appdata).join("osler-admin"));
        }
        if let Ok(home) = std::env::var("USERPROFILE") {
            return Some(PathBuf::from(home).join("AppData").join("Roaming").join("osler-admin"));
        }
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return Some(PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join("osler-admin"));
        }
        return None;
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            if !xdg.is_empty() {
                return Some(PathBuf::from(xdg).join("osler-admin"));
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            return Some(PathBuf::from(home).join(".config").join("osler-admin"));
        }
        None
    }
}

fn global_token_path() -> Option<PathBuf> {
    global_config_dir().map(|d| d.join(GH_TOKEN_FILE))
}

fn global_oauth_config_path() -> Option<PathBuf> {
    global_config_dir().map(|d| d.join(GH_OAUTH_CONFIG_FILE))
}

fn read_oauth_config() -> OAuthConfig {
    let p = match global_oauth_config_path() {
        Some(p) => p,
        None => return OAuthConfig::default(),
    };
    if !p.is_file() {
        return OAuthConfig::default();
    }
    match std::fs::read_to_string(&p) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_default(),
        Err(_) => OAuthConfig::default(),
    }
}

fn write_oauth_config(cfg: &OAuthConfig) -> Result<(), String> {
    let p = global_oauth_config_path().ok_or_else(|| "Could not resolve global config dir".to_string())?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let body = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    std::fs::write(&p, body).map_err(|e| e.to_string())?;
    restrict_perms(&p);
    Ok(())
}

#[allow(unused_variables)]
fn restrict_perms(p: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(p) {
            let mut perms = meta.permissions();
            perms.set_mode(0o600);
            let _ = std::fs::set_permissions(p, perms);
        }
    }
}

/// Read the stored token. Project-local takes precedence; if absent, falls
/// back to the global token. Returns `None` if neither exists.
fn read_stored_token(project_root: Option<&Path>) -> Option<(StoredToken, String)> {
    if let Some(root) = project_root {
        let p = project_token_path(root);
        if let Some(s) = crate::secret_store::read(&p) {
            if let Ok(t) = serde_json::from_str::<StoredToken>(&s) {
                return Some((t, "project".to_string()));
            }
        }
    }
    if let Some(p) = global_token_path() {
        if let Some(s) = crate::secret_store::read(&p) {
            if let Ok(t) = serde_json::from_str::<StoredToken>(&s) {
                return Some((t, "global".to_string()));
            }
        }
    }
    None
}

/// Whether the app has a stored GitHub token, without reading it out. The
/// health check needs the answer, not the secret.
pub(crate) fn has_stored_token(project_root: Option<&Path>) -> bool {
    read_stored_token(project_root).is_some()
}

/// Token lookup for the core updater: the same stored credential the deploy
/// flow uses, so pulling updates never asks for a second secret. `None` is
/// normal and simply means "public repository only".
pub fn read_token_for_sync() -> Option<String> {
    read_stored_token(None).map(|(t, _)| t.token)
}

fn write_stored_token(project_root: Option<&Path>, t: &StoredToken) -> Result<(), String> {
    let body = serde_json::to_string_pretty(t).map_err(|e| e.to_string())?;
    // Prefer project-local; fall back to global.
    if let Some(root) = project_root {
        let p = project_token_path(root);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        crate::secret_store::write(&p, &body)?;
        restrict_perms(&p);
        ensure_gitignore(root);
        return Ok(());
    }
    let p = global_token_path().ok_or_else(|| "Could not resolve global config dir".to_string())?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    crate::secret_store::write(&p, &body)?;
    restrict_perms(&p);
    Ok(())
}

fn clear_stored_tokens(project_root: Option<&Path>) {
    if let Some(root) = project_root {
        let p = project_token_path(root);
        crate::secret_store::forget(&p);
    }
    if let Some(p) = global_token_path() {
        crate::secret_store::forget(&p);
    }
}

/// Best-effort: ensure .gitignore includes .osler-admin/ so the project-local
/// token never gets committed by accident.
fn ensure_gitignore(root: &Path) {
    let gitignore = root.join(".gitignore");
    let existing = std::fs::read_to_string(&gitignore).unwrap_or_default();
    if !existing.lines().any(|l| l.trim() == ".osler-admin/") {
        let addition = if existing.is_empty() {
            ".osler-admin/\n".to_string()
        } else if !existing.ends_with('\n') {
            "\n.osler-admin/\n".to_string()
        } else {
            ".osler-admin/\n".to_string()
        };
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&gitignore)
            .and_then(|mut f| f.write_all(addition.as_bytes()));
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   GitHub API helpers — ureq wrappers with proper headers
   ═══════════════════════════════════════════════════════════════════════ */

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(30))
        .build()
}

/// What a person sees when GitHub cannot be reached at all.
///
/// ureq's own text ("Network Error: error sending request for url (...)") is
/// English, technical and unactionable, and the views show backend errors as
/// they arrive. One sentence here, translated by the window, and the technical
/// detail stays out of the toast.
pub(crate) const NETWORK_ERROR: &str = "Could not reach GitHub. Check this computer's connection and try again.";

/// A failed request is either "GitHub answered with a status", which callers
/// already turn into a plain sentence, or "GitHub was never reached".
fn request_failure(verb: &str, error: ureq::Error) -> String {
    match error {
        ureq::Error::Status(_, _) => format!("GitHub {} failed: {}", verb, error),
        ureq::Error::Transport(_) => NETWORK_ERROR.to_string(),
    }
}

fn authed_get(url: &str, token: &str) -> Result<ureq::Response, String> {
    agent()
        .get(url)
        .set("Authorization", &format!("token {}", token))
        .set("Accept", "application/vnd.github+json")
        .set("X-GitHub-Api-Version", "2022-11-28")
        .set("User-Agent", "osler-admin-tauri")
        .call()
        .map_err(|e| request_failure("GET", e))
}

fn authed_post(url: &str, token: &str, body: &Value) -> Result<ureq::Response, String> {
    agent()
        .post(url)
        .set("Authorization", &format!("token {}", token))
        .set("Accept", "application/vnd.github+json")
        .set("X-GitHub-Api-Version", "2022-11-28")
        .set("User-Agent", "osler-admin-tauri")
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| request_failure("POST", e))
}

fn authed_put(url: &str, token: &str, body: &Value) -> Result<ureq::Response, String> {
    agent()
        .put(url)
        .set("Authorization", &format!("token {}", token))
        .set("Accept", "application/vnd.github+json")
        .set("X-GitHub-Api-Version", "2022-11-28")
        .set("User-Agent", "osler-admin-tauri")
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| request_failure("PUT", e))
}

fn authed_patch(url: &str, token: &str, body: &Value) -> Result<ureq::Response, String> {
    agent()
        .patch(url)
        .set("Authorization", &format!("token {}", token))
        .set("Accept", "application/vnd.github+json")
        .set("X-GitHub-Api-Version", "2022-11-28")
        .set("User-Agent", "osler-admin-tauri")
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| request_failure("PATCH", e))
}

/// A JSON GET against the GitHub API with or without a token, so a window that
/// is not signed in can still read a public repository. Anything that is not a
/// 2xx comes back as the reason, not as an empty list.
pub(crate) fn get_json_optional_token(url: &str, token: Option<&str>) -> Result<Value, String> {
    let resp = match token.map(str::trim).filter(|t| !t.is_empty()) {
        Some(token) => authed_get(url, token)?,
        None => agent()
            .get(url)
            .set("Accept", "application/vnd.github+json")
            .set("X-GitHub-Api-Version", "2022-11-28")
            .set("User-Agent", "osler-admin-tauri")
            .call()
            .map_err(|e| request_failure("GET", e))?,
    };
    response_to_json(resp)
}

fn response_to_json(resp: ureq::Response) -> Result<Value, String> {
    resp.into_json::<Value>().map_err(|e| format!("Failed to parse GitHub response: {}", e))
}

pub(crate) fn require_token(project_root: Option<&Path>) -> Result<(String, String), String> {
    let (stored, source) = read_stored_token(project_root).ok_or_else(|| {
        "Not signed in to GitHub. Open the GitHub view and click Sign in.".to_string()
    })?;
    Ok((stored.token, source))
}

/// Best-effort: try to resolve the project root from the Tauri state. Returns
/// None if no project is picked (which is fine — we'll use the global token).
fn root_from_state(state: &State<ProjectRoot>) -> Option<PathBuf> {
    state.0.lock().unwrap().clone()
}

/* ═══════════════════════════════════════════════════════════════════════
   OAuth callback HTTP server — one-shot, listens on 127.0.0.1:7878
   ═══════════════════════════════════════════════════════════════════════ */

fn write_response_html(stream: &mut std::net::TcpStream, status: u16, body: &str) {
    let status_text = match status {
        200 => "OK",
        400 => "Bad Request",
        _ => "Internal Server Error",
    };
    let resp = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        status,
        status_text,
        body.len(),
        body
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn start_callback_server(expected_state: String, client_id: String, client_secret: String, code_verifier: String) {
    std::thread::spawn(move || {
        let listener = match TcpListener::bind(("127.0.0.1", LOCAL_CALLBACK_PORT)) {
            Ok(l) => l,
            Err(e) => {
                let mut p = shared_oauth().lock().unwrap();
                p.error = format!("Failed to bind callback server on port {}: {}", LOCAL_CALLBACK_PORT, e);
                p.pending = false;
                return;
            }
        };

        // Set the listener to non-blocking and poll with a 5-minute total
        // timeout. If the user never finishes the OAuth flow, we give up and
        // clear the pending flag so subsequent sign-in attempts work.
        if listener.set_nonblocking(true).is_err() {
            let mut p = shared_oauth().lock().unwrap();
            p.error = "Failed to set listener to non-blocking".into();
            p.pending = false;
            return;
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(300);

        let (mut stream, _) = loop {
            // Bail out if the OAuth flow was cancelled or expired.
            {
                let p = shared_oauth().lock().unwrap();
                if !p.pending {
                    return;
                }
            }
            match listener.accept() {
                Ok(s) => break s,
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if std::time::Instant::now() >= deadline {
                        let mut p = shared_oauth().lock().unwrap();
                        p.error = "OAuth flow timed out — no callback received within 5 minutes".into();
                        p.pending = false;
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(150));
                }
                Err(e) => {
                    let mut p = shared_oauth().lock().unwrap();
                    p.error = format!("Failed to accept callback connection: {}", e);
                    p.pending = false;
                    return;
                }
            }
        };

        // Restore blocking mode for the stream so we can read the request.
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));

        let mut buf = [0u8; 8192];
        let n = stream.read(&mut buf).unwrap_or(0);
        let req = String::from_utf8_lossy(&buf[..n]);

        let first_line = req.lines().next().unwrap_or("");
        let parts: Vec<&str> = first_line.split_whitespace().collect();
        if parts.len() < 2 {
            write_response_html(&mut stream, 400, "<h2>Bad request</h2>");
            let mut p = shared_oauth().lock().unwrap();
            p.error = "Bad OAuth callback request".into();
            p.pending = false;
            return;
        }

        let path = parts[1];
        let query = path.split('?').nth(1).unwrap_or("");
        let mut code = String::new();
        let mut state = String::new();
        let mut error = String::new();
        for pair in query.split('&') {
            let mut kv = pair.splitn(2, '=');
            let k = kv.next().unwrap_or("");
            let v = kv.next().unwrap_or("");
            let v_decoded = url_decode(v);
            match k {
                "code" => code = v_decoded,
                "state" => state = v_decoded,
                "error" => error = v_decoded,
                _ => {}
            }
        }

        if !error.is_empty() {
            // `error` comes straight off the query string of a request anyone
            // can make to this localhost listener, and this page is rendered
            // in the user's browser on the Worker-adjacent origin — an
            // unescaped value is a script injection into the sign-in flow.
            write_response_html(
                &mut stream,
                400,
                &format!("<h2>✗ Authorization denied</h2><p>{}</p>", html_escape(&error)),
            );
            let mut p = shared_oauth().lock().unwrap();
            p.error = format!("Authorization denied: {}", error);
            p.pending = false;
            return;
        }

        if state != expected_state {
            write_response_html(
                &mut stream,
                400,
                "<h2>✗ State mismatch</h2><p>CSRF check failed — please try signing in again.</p>",
            );
            let mut p = shared_oauth().lock().unwrap();
            p.error = "State mismatch — possible CSRF attack".into();
            p.pending = false;
            return;
        }

        match exchange_code_for_token(&code, &client_id, &client_secret, &code_verifier) {
            Ok(token) => {
                write_response_html(
                    &mut stream,
                    200,
                    "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Osler Admin — Signed in</title></head><body style=\"font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; text-align: center; padding: 3rem; background: #0f172a; color: #e2e8f0;\"><div style=\"max-width: 480px; margin: 0 auto;\"><div style=\"width: 64px; height: 64px; margin: 0 auto 1rem; border-radius: 50%; background: #22c55e; display: flex; align-items: center; justify-content: center; font-size: 32px;\">✓</div><h2 style=\"margin: 0 0 0.5rem;\">Signed in to GitHub</h2><p style=\"color: #94a3b8; margin: 0;\">You can close this tab and return to the Osler Admin app.</p></div></body></html>",
                );
                let mut p = shared_oauth().lock().unwrap();
                p.token = token;
                p.error = String::new();
                p.pending = false;
            }
            Err(e) => {
                // The exchange failure carries the provider's response body,
                // which is not ours to trust as markup either.
                write_response_html(
                    &mut stream,
                    400,
                    &format!("<h2>✗ Authentication failed</h2><p>{}</p>", html_escape(&e)),
                );
                let mut p = shared_oauth().lock().unwrap();
                p.error = e;
                p.pending = false;
            }
        }
    });
}

/// Exchange the OAuth code for an access token. Calls
/// POST https://github.com/login/oauth/access_token with `Accept: application/json`
/// so the response is parseable JSON (default is URL-encoded form).
fn exchange_code_for_token(code: &str, client_id: &str, client_secret: &str, code_verifier: &str) -> Result<String, String> {
    let mut body = json!({
        "client_id": client_id,
        "code": code,
        "code_verifier": code_verifier,
        "redirect_uri": REDIRECT_URI,
    });
    if !client_secret.is_empty() {
        body["client_secret"] = json!(client_secret);
    }

    let resp = agent()
        .post(GH_OAUTH_TOKEN)
        .set("Accept", "application/json")
        .set("User-Agent", "osler-admin-tauri")
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| format!("Token exchange failed: {}", e))?;

    let parsed: Value = resp
        .into_json()
        .map_err(|e| format!("Failed to parse token response: {}", e))?;

    if let Some(err) = parsed.get("error").and_then(|v| v.as_str()) {
        let desc = parsed
            .get("error_description")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        return Err(format!("{}: {}", err, desc));
    }

    let token = parsed
        .get("access_token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "No access_token in response".to_string())?
        .to_string();

    Ok(token)
}

/* ═══════════════════════════════════════════════════════════════════════
   Public Tauri commands
   ═══════════════════════════════════════════════════════════════════════ */

/// Get/set the OAuth client config (client_id + optional client_secret).
/// Frontend uses `gh_get_oauth_config` to show whether a client_id is set.
#[tauri::command]
pub fn gh_get_oauth_config() -> Result<Value, String> {
    let cfg = read_oauth_config();
    // The effective client_id is the user override if set, else the build-time
    // default. `usingDefaultApp` tells the UI to show a "preconfigured" hint.
    let using_default = cfg.client_id.is_empty() && !DEFAULT_GH_CLIENT_ID.is_empty();
    Ok(json!({
        "clientId": if cfg.client_id.is_empty() { DEFAULT_GH_CLIENT_ID } else { cfg.client_id.as_str() },
        "clientSecretSet": !cfg.client_secret.is_empty(),
        "redirectUri": REDIRECT_URI,
        "scopes": OAUTH_SCOPES,
        "defaultClientId": DEFAULT_GH_CLIENT_ID,
        "usingDefaultApp": using_default,
    }))
}

#[tauri::command]
pub fn gh_set_oauth_config(client_id: String, client_secret: Option<String>) -> Result<Value, String> {
    let mut cfg = read_oauth_config();
    cfg.client_id = client_id.trim().to_string();
    if let Some(secret) = client_secret {
        // Empty string clears the secret; non-empty replaces it.
        cfg.client_secret = secret.trim().to_string();
    }
    write_oauth_config(&cfg)?;
    Ok(json!({ "saved": true }))
}

/// Start the OAuth Web Flow. Generates a state, spawns the local callback
/// server, and returns the authorize URL. The frontend opens it via
/// `open_external`. The frontend then polls `gh_auth_status` until
/// `oauth_pending` flips to false and `authenticated` flips to true.
#[tauri::command]
pub fn gh_sign_in(window: Window) -> Result<Value, String> {
    let cfg = read_oauth_config();
    let client_id = if !cfg.client_id.is_empty() {
        cfg.client_id.clone()
    } else if !DEFAULT_GH_CLIENT_ID.is_empty() {
        DEFAULT_GH_CLIENT_ID.to_string()
    } else {
        return Err(
            "No GitHub OAuth client_id configured. Register an OAuth App at https://github.com/settings/developers with redirect URI http://localhost:7878/callback, then set the client_id in Settings → GitHub (or in the setup wizard)."
                .to_string(),
        );
    };

    // If a flow is already pending, refuse to start another — the port is busy.
    {
        let p = shared_oauth().lock().unwrap();
        if p.pending {
            return Err("An OAuth flow is already in progress. Wait for it to complete or restart the app.".into());
        }
    }

    let state = secure_random_token()?;
    let code_verifier = secure_random_token()?;
    let code_challenge = pkce_challenge(&code_verifier);
    {
        let mut p = shared_oauth().lock().unwrap();
        p.state = state.clone();
        p.pending = true;
        p.error = String::new();
        p.token = String::new();
    }

    start_callback_server(state.clone(), client_id.clone(), cfg.client_secret.clone(), code_verifier);

    let auth_url = format!(
        "{}?client_id={}&redirect_uri={}&scope={}&state={}&code_challenge={}&code_challenge_method=S256",
        GH_OAUTH_AUTHORIZE,
        url_encode(&client_id),
        url_encode(REDIRECT_URI),
        url_encode(OAUTH_SCOPES),
        url_encode(&state),
        url_encode(&code_challenge),
    );

    // Open in the system browser.
    use tauri_plugin_opener::OpenerExt;
    window
        .opener()
        .open_url(auth_url.clone(), None::<&str>)
        .map_err(|e| format!("Failed to open browser: {}", e))?;

    Ok(json!({ "started": true, "authUrl": auth_url, "state": state }))
}

/// Sign out: clear the in-memory auth state + delete both stored token files.
#[tauri::command]
pub fn gh_sign_out(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = root_from_state(&state);
    clear_stored_tokens(root.as_deref());
    let mut g = shared_auth().lock().unwrap();
    *g = GitHubAuthState::default();
    Ok(json!({ "signedOut": true }))
}

/// Poll the current auth state. If the OAuth flow just completed (token in
/// `shared_oauth`), this command picks it up, fetches the user's identity
/// from /user, persists the token, and returns the populated state.
#[tauri::command]
pub fn gh_auth_status(state: State<'_, ProjectRoot>) -> Result<Value, String> {
    // First, check if the OAuth flow just delivered a token.
    let pending_token = {
        let p = shared_oauth().lock().unwrap();
        if p.token.is_empty() { None } else { Some(p.token.clone()) }
    };
    if let Some(token) = pending_token {
        // Fetch the user identity.
        match fetch_user(&token) {
            Ok(user) => {
                let stored = StoredToken {
                    token: token.clone(),
                    login: user
                        .get("login")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    name: user
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    avatar_url: user
                        .get("avatar_url")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    scopes: user
                        .get("scope")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .split(',')
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect(),
                    saved_at: now_millis(),
                };
                let root = root_from_state(&state);
                let _ = write_stored_token(root.as_deref(), &stored);
                // Clear the pending token so we don't re-store it on next poll.
                {
                    let mut p = shared_oauth().lock().unwrap();
                    p.token = String::new();
                }
                let mut g = shared_auth().lock().unwrap();
                g.authenticated = true;
                g.login = stored.login.clone();
                g.name = stored.name.clone();
                g.avatar_url = stored.avatar_url.clone();
                g.scopes = stored.scopes.clone();
                g.token_source = if root.is_some() { "project" } else { "global" }.to_string();
                g.oauth_pending = false;
                g.oauth_error = String::new();
                return Ok(serde_json::to_value(&*g).map_err(|e| e.to_string())?);
            }
            Err(e) => {
                let mut p = shared_oauth().lock().unwrap();
                p.token = String::new();
                p.error = format!("Signed in but failed to fetch user: {}", e);
                p.pending = false;
            }
        }
    }

    // Check if the OAuth flow produced an error.
    let (oauth_err, oauth_pending) = {
        let p = shared_oauth().lock().unwrap();
        (p.error.clone(), p.pending)
    };
    if !oauth_err.is_empty() && !oauth_pending {
        let mut g = shared_auth().lock().unwrap();
        g.oauth_pending = false;
        g.oauth_error = oauth_err.clone();
        return Ok(serde_json::to_value(&*g).map_err(|e| e.to_string())?);
    }

    // No pending flow — return whatever's in the stored token (if any).
    let root = root_from_state(&state);
    if let Some((stored, source)) = read_stored_token(root.as_deref()) {
        let mut g = shared_auth().lock().unwrap();
        g.authenticated = true;
        g.login = stored.login;
        g.name = stored.name;
        g.avatar_url = stored.avatar_url;
        g.scopes = stored.scopes;
        g.token_source = source;
        g.oauth_pending = shared_oauth().lock().unwrap().pending;
        g.oauth_error = shared_oauth().lock().unwrap().error.clone();
        return Ok(serde_json::to_value(&*g).map_err(|e| e.to_string())?);
    }

    // Not authenticated.
    let mut g = shared_auth().lock().unwrap();
    *g = GitHubAuthState::default();
    g.oauth_pending = shared_oauth().lock().unwrap().pending;
    g.oauth_error = shared_oauth().lock().unwrap().error.clone();
    Ok(serde_json::to_value(&*g).map_err(|e| e.to_string())?)
}

/// Fetch the authenticated user's identity from GET /user.
fn fetch_user(token: &str) -> Result<Value, String> {
    let resp = authed_get(&format!("{}/user", GH_API_BASE), token)?;
    response_to_json(resp)
}

/// List the authenticated user's repositories (most recently updated first).
/// Returns a compact subset per repo: id, full_name, owner.login, description,
/// private, fork, permissions, default_branch, html_url, updated_at.
#[tauri::command]
pub fn gh_list_user_repos(
    per_page: Option<u64>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let per_page = per_page.unwrap_or(50).min(100);
    let url = format!(
        "{}/user/repos?sort=updated&per_page={}",
        GH_API_BASE, per_page
    );
    let resp = authed_get(&url, &token)?;
    let v: Value = response_to_json(resp)?;
    let arr = v.as_array().ok_or_else(|| "GitHub API did not return a repository array".to_string())?;
    let compact: Vec<Value> = arr
        .iter()
        .map(|r| {
            json!({
                "id": r.get("id").cloned().unwrap_or(json!(null)),
                "fullName": r.get("full_name").cloned().unwrap_or(json!("")),
                "owner": r.get("owner").and_then(|o| o.get("login")).cloned().unwrap_or(json!("")),
                "description": r.get("description").cloned().unwrap_or(json!("")),
                "private": r.get("private").cloned().unwrap_or(json!(false)),
                "fork": r.get("fork").cloned().unwrap_or(json!(false)),
                "defaultBranch": r.get("default_branch").cloned().unwrap_or(json!("main")),
                "htmlUrl": r.get("html_url").cloned().unwrap_or(json!("")),
                "cloneUrl": r.get("clone_url").cloned().unwrap_or(json!("")),
                "updatedAt": r.get("updated_at").cloned().unwrap_or(json!("")),
                "permissions": r.get("permissions").cloned().unwrap_or(json!({})),
            })
        })
        .collect();
    Ok(json!({ "repos": compact }))
}

/// Fetch full info about a single repo: GET /repos/{owner}/{repo}. Used to
/// check the user's permissions (admin/push/pull) before forking or opening
/// a PR, and to resolve the default branch.
#[tauri::command]
pub fn gh_get_repo_info(
    owner: String,
    repo: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let url = format!("{}/repos/{}/{}", GH_API_BASE, owner, repo);
    let resp = authed_get(&url, &token)?;
    let r: Value = response_to_json(resp)?;
    Ok(json!({
        "id": r.get("id").cloned().unwrap_or(json!(null)),
        "fullName": r.get("full_name").cloned().unwrap_or(json!("")),
        "owner": r.get("owner").and_then(|o| o.get("login")).cloned().unwrap_or(json!("")),
        "description": r.get("description").cloned().unwrap_or(json!("")),
        "private": r.get("private").cloned().unwrap_or(json!(false)),
        "fork": r.get("fork").cloned().unwrap_or(json!(false)),
        "defaultBranch": r.get("default_branch").cloned().unwrap_or(json!("main")),
        "htmlUrl": r.get("html_url").cloned().unwrap_or(json!("")),
        "cloneUrl": r.get("clone_url").cloned().unwrap_or(json!("")),
        "permissions": r.get("permissions").cloned().unwrap_or(json!({})),
        "parent": r.get("parent").and_then(|p| p.get("full_name")).cloned().unwrap_or(json!(null)),
    }))
}

/// Fork a repo: POST /repos/{owner}/{repo}/forks. Returns the fork's full
/// info once GitHub has finished creating it (we poll GET /repos/{user}/{repo}
/// a few times because forks are async).
#[tauri::command]
pub fn gh_fork_repo(
    owner: String,
    repo: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let url = format!("{}/repos/{}/{}", GH_API_BASE, owner, repo);
    let _resp = authed_post(&format!("{}/forks", url), &token, &json!({}))?;
    // GitHub forks are created async. Poll for up to ~30s.
    let user_resp = authed_get(&format!("{}/user", GH_API_BASE), &token)?;
    let user: Value = response_to_json(user_resp)?;
    let user_login = user
        .get("login")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Could not resolve current user login".to_string())?;
    let fork_url = format!("{}/repos/{}/{}", GH_API_BASE, user_login, repo);
    for _ in 0..15 {
        std::thread::sleep(std::time::Duration::from_millis(2000));
        if let Ok(resp) = authed_get(&fork_url, &token) {
            if resp.status() == 200 {
                let r: Value = response_to_json(resp)?;
                return Ok(json!({
                    "forked": true,
                    "fullName": r.get("full_name").cloned().unwrap_or(json!("")),
                    "cloneUrl": r.get("clone_url").cloned().unwrap_or(json!("")),
                    "htmlUrl": r.get("html_url").cloned().unwrap_or(json!("")),
                    "defaultBranch": r.get("default_branch").cloned().unwrap_or(json!("main")),
                }));
            }
        }
    }
    // Fork was queued but not yet ready. Tell the caller it's pending.
    Ok(json!({
        "forked": true,
        "pending": true,
        "fullName": format!("{}/{}", user_login, repo),
        "message": "Fork is being created on GitHub. Check back in a few seconds.",
    }))
}

/// Create a PR via POST /repos/{owner}/{repo}/pulls. `head` is the branch
/// with the changes (e.g. "myuser:add-cardiology-quiz" for a cross-repo PR
/// from a fork), `base` is the target branch on the upstream repo.
#[tauri::command]
pub fn gh_create_pr(
    owner: String,
    repo: String,
    title: String,
    head: String,
    base: String,
    body: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let url = format!("{}/repos/{}/{}", GH_API_BASE, owner, repo);
    let mut payload = json!({
        "title": title,
        "head": head,
        "base": base,
    });
    if let Some(b) = body {
        if !b.is_empty() {
            payload["body"] = json!(b);
        }
    }
    let resp = authed_post(&format!("{}/pulls", url), &token, &payload)?;
    let pr: Value = response_to_json(resp)?;
    Ok(json!({
        "created": true,
        "number": pr.get("number").cloned().unwrap_or(json!(null)),
        "htmlUrl": pr.get("html_url").cloned().unwrap_or(json!("")),
        "state": pr.get("state").cloned().unwrap_or(json!("open")),
        "title": pr.get("title").cloned().unwrap_or(json!(title)),
    }))
}

/// List PRs on a repo via GET /repos/{owner}/{repo}/pulls?state=. Returns a
/// compact subset per PR: number, title, state, user, head ref, base ref,
/// html_url, draft, mergeable, body.
#[tauri::command]
pub fn gh_list_prs(
    owner: String,
    repo: String,
    pr_state: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let s = pr_state.unwrap_or_else(|| "open".to_string());
    let url = format!(
        "{}/repos/{}/{}/pulls?state={}&per_page=50",
        GH_API_BASE, owner, repo, s
    );
    let resp = authed_get(&url, &token)?;
    let v: Value = response_to_json(resp)?;
    let arr = v.as_array().ok_or_else(|| "GitHub API did not return a pulls array".to_string())?;
    let compact: Vec<Value> = arr
        .iter()
        .map(|pr| {
            json!({
                "number": pr.get("number").cloned().unwrap_or(json!(null)),
                "title": pr.get("title").cloned().unwrap_or(json!("")),
                "state": pr.get("state").cloned().unwrap_or(json!("")),
                "draft": pr.get("draft").cloned().unwrap_or(json!(false)),
                "htmlUrl": pr.get("html_url").cloned().unwrap_or(json!("")),
                "user": pr.get("user").and_then(|u| u.get("login")).cloned().unwrap_or(json!("")),
                "head": pr.get("head").and_then(|h| h.get("ref")).cloned().unwrap_or(json!("")),
                "headRepo": pr.get("head").and_then(|h| h.get("repo")).and_then(|r| r.get("full_name")).cloned().unwrap_or(json!("")),
                "base": pr.get("base").and_then(|b| b.get("ref")).cloned().unwrap_or(json!("")),
                "baseRepo": pr.get("base").and_then(|b| b.get("repo")).and_then(|r| r.get("full_name")).cloned().unwrap_or(json!("")),
                "mergeable": pr.get("mergeable").cloned().unwrap_or(json!(null)),
                "body": pr.get("body").cloned().unwrap_or(json!("")),
                "updatedAt": pr.get("updated_at").cloned().unwrap_or(json!("")),
            })
        })
        .collect();
    Ok(json!({ "prs": compact }))
}

/// Merge a PR via PUT /repos/{owner}/{repo}/pulls/{number}/merge. `method`
/// is one of "merge" | "squash" | "rebase".
#[tauri::command]
pub fn gh_merge_pr(
    owner: String,
    repo: String,
    pr_number: i64,
    method: String,
    commit_message: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let m = match method.as_str() {
        "merge" | "squash" | "rebase" => method.clone(),
        _ => return Err(format!("Invalid merge method: {} (use merge|squash|rebase)", method)),
    };
    let url = format!(
        "{}/repos/{}/{}/pulls/{}/merge",
        GH_API_BASE, owner, repo, pr_number
    );
    let mut payload = json!({ "merge_method": m });
    if let Some(msg) = commit_message {
        if !msg.is_empty() {
            payload["commit_message"] = json!(msg);
        }
    }
    let resp = authed_put(&url, &token, &payload)?;
    let result: Value = response_to_json(resp)?;
    Ok(json!({
        "merged": result.get("merged").cloned().unwrap_or(json!(true)),
        "sha": result.get("sha").cloned().unwrap_or(json!("")),
        "message": result.get("message").cloned().unwrap_or(json!("")),
    }))
}

/// Close a PR (without merging) via PATCH /repos/{owner}/{repo}/pulls/{number}
/// with `{"state": "closed"}`.
#[tauri::command]
pub fn gh_close_pr(
    owner: String,
    repo: String,
    pr_number: i64,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let url = format!(
        "{}/repos/{}/{}/pulls/{}",
        GH_API_BASE, owner, repo, pr_number
    );
    let _resp = authed_patch(&url, &token, &json!({ "state": "closed" }))?;
    Ok(json!({ "closed": true, "number": pr_number }))
}

/* ═══════════════════════════════════════════════════════════════════════
   Deploy workflow — dispatch the guarded pipeline and read its run
   ═══════════════════════════════════════════════════════════════════════ */

/// The workflow file the admin app is allowed to start. It lives in
/// `.github/workflows/`, runs only on manual dispatch, defaults to a dry run
/// and gates the real deploy behind an environment that only accepts the
/// default branch.
pub(crate) const DEPLOY_WORKFLOW_FILE: &str = "deploy.yml";
pub(crate) const MIGRATE_WORKFLOW_FILE: &str = "migrate.yml";
pub(crate) const UPDATE_WORKFLOW_FILE: &str = "update.yml";

/// ureq folds the HTTP status into its error text ("…: status code 404").
/// Pulling it back out lets the app say something a person can act on instead
/// of showing a bare status number.
fn http_status_from_message(message: &str) -> Option<u16> {
    let marker = "status code ";
    let start = message.find(marker)? + marker.len();
    let digits: String = message[start..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse::<u16>().ok()
}

/// Plain-language reason a dispatch failed, keyed on the status GitHub sent.
fn dispatch_failure_message(status: Option<u16>, owner: &str, repo: &str) -> String {
    match status {
        Some(404) => format!(
            "GitHub has no deploy workflow on the default branch of {}/{}. The workflow has to reach the default branch before the app can start it. Publish that branch first, then deploy again.",
            owner, repo
        ),
        Some(401) | Some(403) => format!(
            "GitHub refused to start the workflow on {}/{}. The token this window signed in with is probably missing a permission: a fine-grained token needs Actions write and Contents read on this repository, and a classic token needs the workflow scope. Check the token's permissions, sign in again, then retry.",
            owner, repo
        ),
        Some(422) => format!(
            "GitHub rejected the dispatch for {}/{}. Check that the branch exists and that the deploy workflow is on the default branch.",
            owner, repo
        ),
        _ => "GitHub did not accept the deploy dispatch. Check the connection and the GitHub sign-in, then try again.".to_string(),
    }
}

/// Reduce one workflow run to the fields the Deploy view shows.
fn compact_run(run: &Value) -> Value {
    json!({
        "id": run.get("id").cloned().unwrap_or(json!(null)),
        "status": run.get("status").cloned().unwrap_or(json!("")),
        "conclusion": run.get("conclusion").cloned().unwrap_or(json!(null)),
        "htmlUrl": run.get("html_url").cloned().unwrap_or(json!("")),
        "branch": run.get("head_branch").cloned().unwrap_or(json!("")),
        "event": run.get("event").cloned().unwrap_or(json!("")),
        "createdAt": run.get("created_at").cloned().unwrap_or(json!("")),
        "updatedAt": run.get("updated_at").cloned().unwrap_or(json!("")),
        "title": run.get("display_title").cloned().unwrap_or(json!("")),
        "number": run.get("run_number").cloned().unwrap_or(json!(null)),
    })
}

/// GitHub returns runs newest-first. When a branch is given, only that
/// branch's runs count, so a dispatch on `dev` never shows `main`'s run.
fn pick_latest_run(runs: &Value, git_ref: Option<&str>) -> Option<Value> {
    let arr = runs.get("workflow_runs")?.as_array()?;
    let wanted = git_ref.filter(|r| !r.is_empty());
    arr.iter()
        .find(|run| match wanted {
            None => true,
            Some(reference) => run.get("head_branch").and_then(|b| b.as_str()) == Some(reference),
        })
        .cloned()
}

/// Reduce the run's jobs to name, state and per-step state, which is what a
/// person needs to see where a deploy stopped without opening the web UI.
fn compact_jobs(jobs: &Value) -> Vec<Value> {
    let arr = match jobs.get("jobs").and_then(|j| j.as_array()) {
        Some(a) => a,
        None => return Vec::new(),
    };
    arr.iter()
        .map(|job| {
            let steps: Vec<Value> = job
                .get("steps")
                .and_then(|s| s.as_array())
                .map(|s| {
                    s.iter()
                        .map(|step| {
                            json!({
                                "name": step.get("name").cloned().unwrap_or(json!("")),
                                "status": step.get("status").cloned().unwrap_or(json!("")),
                                "conclusion": step.get("conclusion").cloned().unwrap_or(json!(null)),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            json!({
                "name": job.get("name").cloned().unwrap_or(json!("")),
                "status": job.get("status").cloned().unwrap_or(json!("")),
                "conclusion": job.get("conclusion").cloned().unwrap_or(json!(null)),
                "htmlUrl": job.get("html_url").cloned().unwrap_or(json!("")),
                "steps": steps,
            })
        })
        .collect()
}

/// Start the guarded deploy workflow on a branch. `dry_run` is passed through
/// to the workflow, where it defaults to true; only an explicit false asks for
/// a real deploy.
#[tauri::command]
pub fn gh_dispatch_deploy(
    owner: String,
    repo: String,
    git_ref: String,
    dry_run: bool,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let owner = owner.trim().to_string();
    let repo = repo.trim().to_string();
    let git_ref = git_ref.trim().to_string();
    if owner.is_empty() || repo.is_empty() {
        return Err("Choose the repository to deploy before starting a deploy.".to_string());
    }
    if git_ref.is_empty() {
        return Err("Choose the branch to deploy before starting a deploy.".to_string());
    }
    let url = format!(
        "{}/repos/{}/{}/actions/workflows/{}/dispatches",
        GH_API_BASE, owner, repo, DEPLOY_WORKFLOW_FILE
    );
    let payload = json!({
        "ref": git_ref,
        "inputs": {
            "target": "both",
            "dry_run": if dry_run { "true" } else { "false" },
            "note": "Started from the Osler admin app",
        },
    });
    match authed_post(&url, &token, &payload) {
        Ok(_) => Ok(json!({
            "dispatched": true,
            "workflow": DEPLOY_WORKFLOW_FILE,
            "repo": format!("{}/{}", owner, repo),
            "ref": git_ref,
            "dryRun": dry_run,
        })),
        Err(e) => Err(dispatch_failure_message(
            http_status_from_message(&e),
            &owner,
            &repo,
        )),
    }
}

/// Newest manual run of the deploy workflow, with its jobs and steps.
#[tauri::command]
pub fn gh_deploy_run_status(
    owner: String,
    repo: String,
    git_ref: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let mut url = format!(
        "{}/repos/{}/{}/actions/workflows/{}/runs?event=workflow_dispatch&per_page=20",
        GH_API_BASE, owner, repo, DEPLOY_WORKFLOW_FILE
    );
    if let Some(reference) = git_ref.as_deref().map(str::trim).filter(|r| !r.is_empty()) {
        url.push_str(&format!("&branch={}", reference));
    }
    let runs: Value = response_to_json(authed_get(&url, &token)?)?;
    let run = match pick_latest_run(&runs, git_ref.as_deref()) {
        Some(run) => run,
        None => return Ok(json!({ "found": false })),
    };
    let run_id = run.get("id").and_then(|i| i.as_u64()).unwrap_or(0);
    let jobs_url = format!(
        "{}/repos/{}/{}/actions/runs/{}/jobs",
        GH_API_BASE, owner, repo, run_id
    );
    let jobs = match authed_get(&jobs_url, &token) {
        Ok(resp) => response_to_json(resp).map(|j| compact_jobs(&j)).unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    Ok(json!({ "found": true, "run": compact_run(&run), "jobs": jobs }))
}

/* ═══════════════════════════════════════════════════════════════════════
   Deploy setup — the environment the workflow reads, set from the app
   ═══════════════════════════════════════════════════════════════════════ */

/// The GitHub environment the deploy jobs declare. Its secret and variables
/// are the only credentials a deploy needs.
const DEPLOY_ENVIRONMENT: &str = "production";

/// Variables the deploy workflow reads, in the order the setup panel shows
/// them. Repository scope: read by the guard on every branch. Environment
/// scope: only readable by a job that declares the environment.
const REPO_VARIABLES: [&str; 2] = ["SITE_URL", "ALLOW_PRODUCTION_DEPLOY"];
const ENV_VARIABLES: [&str; 2] = ["CF_ACCOUNT_ID", "CF_PAGES_PROJECT"];
const ENV_SECRETS: [&str; 1] = ["CLOUDFLARE_API_TOKEN"];

/// Plain-language reason a variable or secret write failed.
fn setting_failure_message(status: Option<u16>, owner: &str, repo: &str, name: &str) -> String {
    match status {
        Some(401) => "GitHub did not accept the sign-in for this change. Sign in to GitHub again in the GitHub view, then retry.".to_string(),
        Some(403) => format!(
            "The signed-in GitHub account is not allowed to change {} on {}/{}. Changing deploy settings needs admin on that repository.",
            name, owner, repo
        ),
        Some(404) => format!(
            "GitHub could not find {}/{}. Check the repository name, and make sure the production environment exists.",
            owner, repo
        ),
        Some(422) => format!(
            "GitHub refused the value for {}. Names may only use letters, numbers and underscores, and cannot start with GITHUB_ or a digit.",
            name
        ),
        _ => format!(
            "GitHub did not accept the change to {}. Check the connection and the sign-in, then retry.",
            name
        ),
    }
}

/// PUT updates an existing variable and POST creates one; GitHub answers 404
/// on the PUT when it does not exist yet.
#[derive(Debug, PartialEq)]
enum VariableWrite {
    Created,
    Updated,
}

fn write_variable(url: &str, token: &str, name: &str, value: &str) -> Result<VariableWrite, String> {
    let payload = json!({ "name": name, "value": value });
    match authed_put(url, token, &payload) {
        Ok(_) => Ok(VariableWrite::Updated),
        Err(e) => match http_status_from_message(&e) {
            Some(404) => {
                let collection = match url.rsplit_once('/') {
                    Some((base, _)) => base.to_string(),
                    None => url.to_string(),
                };
                authed_post(&collection, token, &payload).map(|_| VariableWrite::Created)
            }
            _ => Err(e),
        },
    }
}

/// Names out of a GitHub list response (`{"variables": [{"name": …}]}` or
/// `{"secrets": …}`). Values are never returned by GitHub for either.
fn names_from_payload(payload: &Value, key: &str) -> Vec<String> {
    payload
        .get(key)
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("name").and_then(|n| n.as_str()).map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// Which of the deploy settings are already set, plus a plain-words note for
/// anything GitHub refused to list. Values are never fetched.
#[tauri::command]
pub fn gh_deploy_setup_state(
    owner: String,
    repo: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let (owner, repo) = (owner.trim().to_string(), repo.trim().to_string());
    let mut notes: Vec<String> = Vec::new();

    let repo_url = format!(
        "{}/repos/{}/{}/actions/variables?per_page=100",
        GH_API_BASE, owner, repo
    );
    let repo_variables = match authed_get(&repo_url, &token).and_then(response_to_json) {
        Ok(v) => names_from_payload(&v, "variables"),
        Err(e) => {
            notes.push(setting_failure_message(http_status_from_message(&e), &owner, &repo, "repository variables"));
            Vec::new()
        }
    };

    let env_base = format!(
        "{}/repos/{}/{}/environments/{}",
        GH_API_BASE, owner, repo, DEPLOY_ENVIRONMENT
    );
    let environment_exists = match authed_get(&env_base, &token) {
        Ok(_) => true,
        Err(e) => {
            if http_status_from_message(&e) == Some(404) {
                notes.push(format!(
                    "The {} environment does not exist on {}/{} yet. Create it in the repository settings, restricted to the main branch.",
                    DEPLOY_ENVIRONMENT, owner, repo
                ));
            }
            false
        }
    };

    let env_variables = match authed_get(&format!("{}/variables?per_page=100", env_base), &token).and_then(response_to_json) {
        Ok(v) => names_from_payload(&v, "variables"),
        Err(_) => Vec::new(),
    };
    let env_secrets = match authed_get(&format!("{}/secrets?per_page=100", env_base), &token).and_then(response_to_json) {
        Ok(v) => names_from_payload(&v, "secrets"),
        Err(_) => Vec::new(),
    };

    Ok(json!({
        "environment": DEPLOY_ENVIRONMENT,
        "environmentExists": environment_exists,
        "repoVariables": repo_variables,
        "envVariables": env_variables,
        "envSecrets": env_secrets,
        "wanted": {
            "repoVariables": REPO_VARIABLES,
            "envVariables": ENV_VARIABLES,
            "envSecrets": ENV_SECRETS,
        },
        "notes": notes,
    }))
}

/// Set a repository variable (SITE_URL, ALLOW_PRODUCTION_DEPLOY).
#[tauri::command]
pub fn gh_set_repo_variable(
    owner: String,
    repo: String,
    name: String,
    value: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let (owner, repo, name) = (
        owner.trim().to_string(),
        repo.trim().to_string(),
        name.trim().to_string(),
    );
    if name.is_empty() {
        return Err("Give the setting a name before saving.".to_string());
    }
    let url = format!(
        "{}/repos/{}/{}/actions/variables/{}",
        GH_API_BASE, owner, repo, name
    );
    match write_variable(&url, &token, &name, &value) {
        Ok(how) => Ok(json!({
            "saved": true,
            "name": name,
            "scope": "repository",
            "created": how == VariableWrite::Created,
        })),
        Err(e) => Err(setting_failure_message(
            http_status_from_message(&e),
            &owner,
            &repo,
            &name,
        )),
    }
}

/// Set a variable on the production environment (CF_ACCOUNT_ID,
/// CF_PAGES_PROJECT).
#[tauri::command]
pub fn gh_set_env_variable(
    owner: String,
    repo: String,
    name: String,
    value: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let (owner, repo, name) = (
        owner.trim().to_string(),
        repo.trim().to_string(),
        name.trim().to_string(),
    );
    if name.is_empty() {
        return Err("Give the setting a name before saving.".to_string());
    }
    let url = format!(
        "{}/repos/{}/{}/environments/{}/variables/{}",
        GH_API_BASE, owner, repo, DEPLOY_ENVIRONMENT, name
    );
    match write_variable(&url, &token, &name, &value) {
        Ok(how) => Ok(json!({
            "saved": true,
            "name": name,
            "scope": "environment",
            "environment": DEPLOY_ENVIRONMENT,
            "created": how == VariableWrite::Created,
        })),
        Err(e) => Err(setting_failure_message(
            http_status_from_message(&e),
            &owner,
            &repo,
            &name,
        )),
    }
}

/// Seal a value the way GitHub expects a secret: libsodium's
/// `crypto_box_seal` against the environment's public key, base64-encoded.
/// The sealed bytes are ephemeral public key, tag, ciphertext in that order,
/// which is what `DryocBox::to_vec` produces.
fn seal_for_github(public_key_b64: &str, message: &[u8]) -> Result<String, String> {
    use base64::engine::general_purpose::STANDARD as B64;
    use dryoc::dryocbox::{DryocBox, PublicKey};

    let raw = B64
        .decode(public_key_b64.trim())
        .map_err(|_| "GitHub sent a public key that is not valid base64.".to_string())?;
    let public_key = PublicKey::try_from(&raw[..])
        .map_err(|_| "GitHub sent a public key of the wrong length.".to_string())?;
    let sealed = DryocBox::seal_to_vecbox(message, &public_key)
        .map_err(|_| "Could not encrypt the value for GitHub.".to_string())?;
    Ok(B64.encode(sealed.to_vec()))
}

/// Write the Cloudflare token to the production environment as
/// CLOUDFLARE_API_TOKEN. The value is sealed here, sent once, and dropped: it
/// is never written to disk, never logged, and never returned to the caller.
#[tauri::command]
pub fn gh_set_env_secret(
    owner: String,
    repo: String,
    secret: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let (owner, repo) = (owner.trim().to_string(), repo.trim().to_string());
    if secret.trim().is_empty() {
        return Err("Paste the Cloudflare token before saving.".to_string());
    }

    let base = format!(
        "{}/repos/{}/{}/environments/{}",
        GH_API_BASE, owner, repo, DEPLOY_ENVIRONMENT
    );
    let key_payload: Value = match authed_get(&format!("{}/secrets/public-key", base), &token)
        .and_then(response_to_json)
    {
        Ok(v) => v,
        Err(e) => {
            return Err(setting_failure_message(
                http_status_from_message(&e),
                &owner,
                &repo,
                "CLOUDFLARE_API_TOKEN",
            ))
        }
    };
    let key_id = key_payload
        .get("key_id")
        .and_then(|k| k.as_str())
        .unwrap_or("")
        .to_string();
    let public_key = key_payload
        .get("key")
        .and_then(|k| k.as_str())
        .unwrap_or("")
        .to_string();
    if key_id.is_empty() || public_key.is_empty() {
        return Err(
            "GitHub did not return a usable public key for the production environment.".to_string(),
        );
    }

    // Seal, send, drop. `secret` is owned by this function and is never
    // formatted into a log line, an error, or the returned value.
    let sealed = seal_for_github(&public_key, secret.as_bytes())?;
    let payload = json!({ "encrypted_value": sealed, "key_id": key_id });
    let url = format!("{}/secrets/CLOUDFLARE_API_TOKEN", base);
    match authed_put(&url, &token, &payload) {
        Ok(_) => Ok(json!({
            "saved": true,
            "name": "CLOUDFLARE_API_TOKEN",
            "environment": DEPLOY_ENVIRONMENT,
            "stored": false,
        })),
        Err(e) => Err(setting_failure_message(
            http_status_from_message(&e),
            &owner,
            &repo,
            "CLOUDFLARE_API_TOKEN",
        )),
    }
}

/// The inputs one migration run is dispatched with.
///
/// Built here rather than at the call site so the same checks run for every
/// caller: an unknown action, a database name that is not a plain name, or a
/// restore without a bookmark is refused before anything is sent to GitHub.
pub fn migration_inputs(action: &str, database: &str, bookmark: &str) -> Result<Value, String> {
    let action = action.trim();
    if !["plan", "apply", "bookmark", "restore"].contains(&action) {
        return Err(format!(
            "{} is not a migration action. Use plan, apply, bookmark or restore.",
            action
        ));
    }
    let database = database.trim();
    let named = !database.is_empty()
        && database.len() <= 63
        && database
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !named {
        return Err(format!(
            "{} is not a database name. Use the name as it appears in wrangler.toml.",
            database
        ));
    }
    let bookmark = bookmark.trim();
    if action == "restore" && !crate::d1::looks_like_bookmark(bookmark) {
        return Err(
            "A restore needs the Time Travel bookmark to restore to, so nothing was started."
                .to_string(),
        );
    }
    Ok(json!({
        "action": action,
        "database": database,
        "bookmark": bookmark,
    }))
}

/// The bookmark a migration run published on its commit, if it published one.
///
/// The workflow writes it as a commit status with a fixed context, because a
/// job log is a zip the app cannot read. The newest matching status wins, and
/// anything that is not shaped like a bookmark is ignored.
/// The sentence a guard published when it refused to run anything. The app
/// cannot read a job log, so this is the only way the reason reaches the window:
/// the same commit-status list that carries the D1 bookmark.
pub fn parse_run_reason(statuses: &Value) -> Option<String> {
    let list = statuses.as_array()?;
    // Newest first is the API's own order; the first one wins.
    for status in list {
        let context = status.get("context").and_then(|c| c.as_str()).unwrap_or("");
        if context != "osler/run-reason" {
            continue;
        }
        let description = status
            .get("description")
            .and_then(|d| d.as_str())
            .unwrap_or("")
            .trim();
        if !description.is_empty() {
            return Some(description.to_string());
        }
    }
    None
}

pub fn parse_bookmark_status(statuses: &Value) -> Option<String> {
    let list = statuses.as_array()?;
    for status in list {
        let context = status.get("context").and_then(|c| c.as_str()).unwrap_or("");
        if context != "osler/d1-bookmark" {
            continue;
        }
        let description = status
            .get("description")
            .and_then(|d| d.as_str())
            .unwrap_or("")
            .trim();
        if crate::d1::looks_like_bookmark(description) {
            return Some(description.to_string());
        }
    }
    None
}

/// Ask GitHub to run one workflow file with these inputs. Every dispatch in the
/// app goes through here, so a missing repository or branch is refused the same
/// way everywhere and the failure message is the same shape.
pub(crate) fn dispatch_workflow(
    token: &str,
    owner: &str,
    repo: &str,
    git_ref: &str,
    workflow: &str,
    inputs: Value,
) -> Result<Value, String> {
    let url = format!(
        "{}/repos/{}/{}/actions/workflows/{}/dispatches",
        GH_API_BASE, owner, repo, workflow
    );
    let payload = json!({ "ref": git_ref, "inputs": inputs });
    match authed_post(&url, token, &payload) {
        Ok(_) => Ok(json!({
            "dispatched": true,
            "workflow": workflow,
            "repo": format!("{}/{}", owner, repo),
            "ref": git_ref,
        })),
        Err(e) => Err(dispatch_failure_message(
            http_status_from_message(&e),
            owner,
            repo,
        )),
    }
}

/// The newest run of one workflow on a branch, its jobs, and the bookmark a
/// run published on its commit (if it published one).
pub(crate) fn workflow_run_status(
    token: &str,
    owner: &str,
    repo: &str,
    workflow: &str,
    git_ref: Option<&str>,
) -> Result<Value, String> {
    let mut url = format!(
        "{}/repos/{}/{}/actions/workflows/{}/runs?event=workflow_dispatch&per_page=20",
        GH_API_BASE, owner, repo, workflow
    );
    if let Some(reference) = git_ref.map(str::trim).filter(|r| !r.is_empty()) {
        url.push_str(&format!("&branch={}", reference));
    }
    let runs: Value = response_to_json(authed_get(&url, token)?)?;
    let run = match pick_latest_run(&runs, git_ref) {
        Some(run) => run,
        None => return Ok(json!({ "found": false })),
    };
    let run_id = run.get("id").and_then(|i| i.as_u64()).unwrap_or(0);
    let jobs_url = format!(
        "{}/repos/{}/{}/actions/runs/{}/jobs",
        GH_API_BASE, owner, repo, run_id
    );
    let jobs = match authed_get(&jobs_url, token) {
        Ok(resp) => response_to_json(resp).map(|j| compact_jobs(&j)).unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    // A run that GitHub refused before it started has a job with no steps at
    // all: the environment's branch policy rejects it before the runner is
    // assigned, so there is no log to read and nothing for the window to show.
    // Saying so is the difference between "failed, no idea why" and a sentence
    // a person can act on.
    let no_steps = jobs.is_empty()
        || jobs.iter().all(|job| {
            job.get("steps")
                .and_then(Value::as_array)
                .map(|steps| steps.is_empty())
                .unwrap_or(true)
        });
    let head_sha = run
        .get("head_sha")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    let mut bookmark = None;
    let mut reason = None;
    if !head_sha.is_empty() {
        let url = format!(
            "{}/repos/{}/{}/commits/{}/statuses?per_page=100",
            GH_API_BASE, owner, repo, head_sha
        );
        if let Some(statuses) = authed_get(&url, token)
            .ok()
            .and_then(|resp| response_to_json(resp).ok())
        {
            bookmark = parse_bookmark_status(&statuses);
            reason = parse_run_reason(&statuses);
        }
    }
    Ok(json!({
        "found": true,
        "run": compact_run(&run),
        "jobs": jobs,
        "noSteps": no_steps,
        "headSha": head_sha,
        "bookmark": bookmark,
        // Why the run refused to do anything, when the guard said so.
        "reason": reason,
    }))
}

/// The inputs one "update from main" run is dispatched with. The upstream is
/// `owner/name`; an empty upstream means the project this app was built from.
pub fn update_inputs(upstream: &str, branch: &str) -> Result<Value, String> {
    let upstream = if upstream.trim().is_empty() {
        crate::core_sync::DEFAULT_REPO
    } else {
        upstream.trim()
    };
    if !crate::instances::valid_repo(upstream) {
        return Err(format!(
            "{} is not a repository in owner/name form, so nothing was started.",
            upstream
        ));
    }
    let branch = if branch.trim().is_empty() {
        crate::core_sync::DEFAULT_BRANCH
    } else {
        branch.trim()
    };
    let branch_ok = branch.len() <= 100
        && !branch.contains("..")
        && !branch.starts_with('/')
        && !branch.ends_with('/')
        && branch
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' || c == '/');
    if !branch_ok {
        return Err(format!(
            "{} is not a branch name, so nothing was started.",
            branch
        ));
    }
    Ok(json!({ "upstream": upstream, "branch": branch }))
}

/// Start an "update from main" run on GitHub: it merges the upstream into a
/// pull request in this repository and stops there.
#[tauri::command]
pub fn gh_dispatch_update(
    owner: String,
    repo: String,
    git_ref: String,
    upstream: Option<String>,
    branch: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let (owner, repo) = (owner.trim().to_string(), repo.trim().to_string());
    if owner.is_empty() || repo.is_empty() {
        return Err("Choose the repository that holds this instance before starting a run.".to_string());
    }
    let git_ref = if git_ref.trim().is_empty() { "main".to_string() } else { git_ref.trim().to_string() };
    let inputs = update_inputs(
        upstream.as_deref().unwrap_or(""),
        branch.as_deref().unwrap_or(""),
    )?;
    dispatch_workflow(&token, &owner, &repo, &git_ref, UPDATE_WORKFLOW_FILE, inputs)
}

/// The newest update run, its steps and its conclusion.
#[tauri::command]
pub fn gh_update_run_status(
    owner: String,
    repo: String,
    git_ref: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let (owner, repo) = (owner.trim().to_string(), repo.trim().to_string());
    workflow_run_status(
        &token,
        &owner,
        &repo,
        UPDATE_WORKFLOW_FILE,
        git_ref.as_deref(),
    )
}

/// Which branches the repository's `production` environment accepts.
///
/// A job that declares that environment is rejected before it starts when its
/// branch is not allowed, and GitHub reports that as a failure with no steps and
/// no log - there is nothing for the window to show. Reading the policy first
/// turns a mystery failure into one sentence before anything is dispatched.
pub(crate) fn environment_branches(token: &str, owner: &str, repo: &str, environment: &str) -> Result<Value, String> {
    let url = format!(
        "{}/repos/{}/{}/environments/{}",
        GH_API_BASE, owner, repo, environment
    );
    let body: Value = response_to_json(authed_get(&url, token)?)?;
    let policy = body.get("deployment_branch_policy").cloned().unwrap_or(json!(null));
    let custom = policy
        .get("custom_branch_policies")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let protected_only = policy
        .get("protected_branches")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut branches: Vec<String> = Vec::new();
    if custom {
        let list_url = format!(
            "{}/repos/{}/{}/environments/{}/deployment-branch-policies",
            GH_API_BASE, owner, repo, environment
        );
        if let Ok(resp) = authed_get(&list_url, token) {
            if let Ok(list) = response_to_json(resp) {
                if let Some(items) = list.get("branch_policies").and_then(Value::as_array) {
                    for item in items {
                        if let Some(name) = item.get("name").and_then(Value::as_str) {
                            branches.push(name.to_string());
                        }
                    }
                }
            }
        }
    }
    Ok(json!({
        "environment": environment,
        "exists": body.get("name").is_some(),
        // `restricted` is the honest summary: something has to be checked before
        // dispatching. `branches` is what it accepts, when it names them.
        "restricted": custom || protected_only,
        "protectedOnly": protected_only,
        "branches": branches,
    }))
}

/// The `production` environment's branch policy, for the cards that dispatch
/// into it.
#[tauri::command]
pub fn gh_environment_policy(
    owner: String,
    repo: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let (owner, repo) = (owner.trim().to_string(), repo.trim().to_string());
    if owner.is_empty() || repo.is_empty() {
        return Err("Choose the repository before checking its environment.".to_string());
    }
    match environment_branches(&token, &owner, &repo, "production") {
        Ok(v) => Ok(v),
        // A repository with no `production` environment has no restriction to
        // report; the dispatch will say whatever GitHub says.
        Err(e) if http_status_from_message(&e) == Some(404) => Ok(json!({
            "environment": "production",
            "exists": false,
            "restricted": false,
            "protectedOnly": false,
            "branches": Vec::<String>::new(),
        })),
        Err(e) => Err(e),
    }
}

/// Start a migration run on GitHub instead of running wrangler here.
#[tauri::command]
pub fn gh_dispatch_migration(
    owner: String,
    repo: String,
    git_ref: String,
    action: String,
    database: String,
    bookmark: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let owner = owner.trim().to_string();
    let repo = repo.trim().to_string();
    let git_ref = git_ref.trim().to_string();
    if owner.is_empty() || repo.is_empty() {
        return Err("Choose the repository that holds this instance before starting a run.".to_string());
    }
    if git_ref.is_empty() {
        return Err("Choose the branch to run on before starting a run.".to_string());
    }
    let inputs = migration_inputs(&action, &database, bookmark.as_deref().unwrap_or(""))?;
    let action_sent = inputs.get("action").cloned().unwrap_or(json!(""));
    let database_sent = inputs.get("database").cloned().unwrap_or(json!(""));
    let mut result = dispatch_workflow(
        &token,
        &owner,
        &repo,
        &git_ref,
        MIGRATE_WORKFLOW_FILE,
        inputs,
    )?;
    if let Some(object) = result.as_object_mut() {
        object.insert("action".to_string(), action_sent);
        object.insert("database".to_string(), database_sent);
    }
    Ok(result)
}

/// The newest migration run, its steps, and the bookmark it published.
#[tauri::command]
pub fn gh_migration_run_status(
    owner: String,
    repo: String,
    git_ref: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = root_from_state(&state);
    let (token, _src) = require_token(root.as_deref())?;
    let (owner, repo) = (owner.trim().to_string(), repo.trim().to_string());
    workflow_run_status(
        &token,
        &owner,
        &repo,
        MIGRATE_WORKFLOW_FILE,
        git_ref.as_deref(),
    )
}

#[cfg(test)]
mod migration_dispatch_tests {
    use super::{migration_inputs, parse_bookmark_status, update_inputs};
    use serde_json::json;

    const BOOKMARK: &str = "0000000a-00000000-0000-0000-000000000000";

    #[test]
    fn an_action_a_database_and_a_bookmark_are_the_whole_dispatch() {
        let inputs = migration_inputs("apply", "osler-cloud", "").unwrap();
        assert_eq!(inputs["action"], json!("apply"));
        assert_eq!(inputs["database"], json!("osler-cloud"));
        assert_eq!(inputs["bookmark"], json!(""));
    }

    #[test]
    fn a_dispatch_that_cannot_say_what_it_wants_is_refused() {
        assert!(migration_inputs("drop", "osler-cloud", "").is_err());
        assert!(migration_inputs("apply", "", "").is_err());
        assert!(migration_inputs("apply", "../osler-cloud", "").is_err());
        assert!(migration_inputs("apply", "osler-cloud --remote", "").is_err());
        // A restore with no point to restore to must not reach GitHub at all.
        assert!(migration_inputs("restore", "osler-cloud", "").is_err());
        assert!(migration_inputs("restore", "osler-cloud", "not-a-bookmark").is_err());
        assert!(migration_inputs("restore", "osler-cloud", BOOKMARK).is_ok());
    }

    #[test]
    fn an_update_names_an_upstream_and_a_branch_or_refuses_to_start() {
        let defaults = update_inputs("", "").unwrap();
        assert_eq!(defaults["upstream"], json!("eyad-elghareeb/osler"));
        assert_eq!(defaults["branch"], json!("main"));
        assert_eq!(update_inputs("eyad/osler-site", "dev").unwrap()["branch"], json!("dev"));
        assert!(update_inputs("osler-site", "main").is_err());
        assert!(update_inputs("eyad/osler-site", "../main").is_err());
        assert!(update_inputs("eyad/osler-site", "main --force").is_err());
    }

    #[test]
    fn the_bookmark_comes_only_from_the_context_the_workflow_writes() {
        let statuses = json!([
            {"context": "ci/build", "description": "passed", "state": "success"},
            {"context": "osler/d1-bookmark", "description": BOOKMARK, "state": "success"}
        ]);
        assert_eq!(parse_bookmark_status(&statuses).as_deref(), Some(BOOKMARK));
    }

    #[test]
    fn nothing_else_is_mistaken_for_a_bookmark() {
        assert_eq!(parse_bookmark_status(&json!([])), None);
        assert_eq!(
            parse_bookmark_status(&json!([{"context": "ci/build", "description": BOOKMARK}])),
            None
        );
        assert_eq!(
            parse_bookmark_status(&json!([
                {"context": "osler/d1-bookmark", "description": "restore finished"}
            ])),
            None
        );
        assert_eq!(
            parse_bookmark_status(&json!([
                {"context": "osler/d1-bookmark", "description": "0000-0000"}
            ])),
            None
        );
    }
}

#[cfg(test)]
mod deploy_setup_tests {
    use super::{
        names_from_payload, setting_failure_message, DEPLOY_ENVIRONMENT, ENV_SECRETS, ENV_VARIABLES,
        REPO_VARIABLES,
    };
    use serde_json::json;

    #[test]
    fn the_environment_the_workflow_declares_is_the_one_we_write_to() {
        assert_eq!(DEPLOY_ENVIRONMENT, "production");
        assert!(ENV_SECRETS.contains(&"CLOUDFLARE_API_TOKEN"));
        assert!(ENV_VARIABLES.contains(&"CF_PAGES_PROJECT"));
        assert!(REPO_VARIABLES.contains(&"ALLOW_PRODUCTION_DEPLOY"));
    }

    #[test]
    fn a_refused_write_names_the_permission_not_the_status() {
        let msg = setting_failure_message(Some(403), "eyad-elghareeb", "osler", "SITE_URL");
        assert!(msg.contains("SITE_URL"));
        assert!(msg.contains("admin"));
        assert!(!msg.contains("403"));
    }

    #[test]
    fn a_missing_repository_or_environment_says_which() {
        let msg = setting_failure_message(Some(404), "o", "r", "CF_PAGES_PROJECT");
        assert!(msg.contains("o/r"));
        assert!(msg.contains("production environment"));
    }

    #[test]
    fn a_bad_name_explains_the_rule() {
        let msg = setting_failure_message(Some(422), "o", "r", "CF-PAGES");
        assert!(msg.contains("letters, numbers and underscores"));
    }

    #[test]
    fn a_sealed_value_round_trips_to_the_same_bytes() {
        use super::seal_for_github;
        use base64::engine::general_purpose::STANDARD as B64;
        use base64::Engine;
        use dryoc::dryocbox::{DryocBox, KeyPair};

        let keypair = KeyPair::gen();
        let public_b64 = B64.encode(keypair.public_key.to_vec());
        let sealed_b64 = seal_for_github(&public_b64, b"cloudflare-token-value").expect("seals");
        assert_ne!(sealed_b64, "cloudflare-token-value");
        let sealed_bytes = B64.decode(sealed_b64).expect("base64");
        let opened = DryocBox::from_sealed_bytes(&sealed_bytes)
            .expect("sealed box")
            .unseal_to_vec(&keypair)
            .expect("opens with the matching key");
        assert_eq!(opened, b"cloudflare-token-value");
    }

    #[test]
    fn a_public_key_that_is_not_usable_is_refused_before_sending() {
        use super::seal_for_github;
        use base64::engine::general_purpose::STANDARD as B64;
        use base64::Engine;

        assert!(seal_for_github("not base64 !!", b"x").is_err());
        assert!(seal_for_github(&B64.encode([0u8; 8]), b"x").is_err());
    }

    #[test]
    fn names_are_read_without_values() {
        let payload = json!({ "variables": [
            { "name": "SITE_URL", "value": "https://example.test" },
            { "name": "ALLOW_PRODUCTION_DEPLOY", "value": "true" }
        ]});
        assert_eq!(
            names_from_payload(&payload, "variables"),
            vec!["SITE_URL".to_string(), "ALLOW_PRODUCTION_DEPLOY".to_string()]
        );
        assert!(names_from_payload(&json!({}), "variables").is_empty());
        assert!(names_from_payload(&json!({ "secrets": [] }), "secrets").is_empty());
    }
}

#[cfg(test)]
mod deploy_dispatch_tests {
    use super::{
        compact_jobs, compact_run, dispatch_failure_message, http_status_from_message,
        pick_latest_run,
    };
    use serde_json::json;

    #[test]
    fn reads_the_http_status_out_of_a_ureq_error() {
        assert_eq!(
            http_status_from_message(
                "GitHub POST failed: https://api.github.com/x: status code 404"
            ),
            Some(404)
        );
        assert_eq!(http_status_from_message("connection reset"), None);
    }

    #[test]
    fn a_missing_workflow_tells_the_person_what_to_do() {
        let msg = dispatch_failure_message(Some(404), "eyad-elghareeb", "osler");
        assert!(msg.contains("eyad-elghareeb/osler"));
        assert!(msg.contains("default branch"));
    }

    #[test]
    fn an_unreadable_status_does_not_leak_a_bare_number() {
        let msg = dispatch_failure_message(None, "o", "r");
        assert!(!msg.contains("status code"));
        assert!(msg.contains("try again"));
    }

    #[test]
    fn picks_the_newest_run_on_the_requested_branch_only() {
        let runs = json!({ "workflow_runs": [
            { "id": 3, "head_branch": "main", "status": "completed", "conclusion": "success" },
            { "id": 2, "head_branch": "dev", "status": "in_progress", "conclusion": null },
            { "id": 1, "head_branch": "dev", "status": "completed", "conclusion": "failure" }
        ]});
        let picked = pick_latest_run(&runs, Some("dev")).expect("a dev run exists");
        assert_eq!(picked["id"], json!(2));
        let any = pick_latest_run(&runs, None).expect("runs exist");
        assert_eq!(any["id"], json!(3));
    }

    #[test]
    fn no_run_yet_is_not_an_error() {
        assert!(pick_latest_run(&json!({ "workflow_runs": [] }), Some("dev")).is_none());
        assert!(pick_latest_run(&json!({}), None).is_none());
    }

    #[test]
    fn a_run_keeps_the_link_and_the_conclusion() {
        let run = compact_run(&json!({
            "id": 9, "status": "completed", "conclusion": "failure",
            "html_url": "https://github.com/o/r/actions/runs/9", "head_branch": "dev",
            "event": "workflow_dispatch", "created_at": "2026-12-10T10:00:00Z",
            "updated_at": "2026-12-10T10:05:00Z", "display_title": "Deploy", "run_number": 4
        }));
        assert_eq!(run["conclusion"], json!("failure"));
        assert_eq!(run["htmlUrl"], json!("https://github.com/o/r/actions/runs/9"));
        assert_eq!(run["branch"], json!("dev"));
    }

    #[test]
    fn jobs_carry_their_steps_in_order() {
        let jobs = compact_jobs(&json!({ "jobs": [
            { "name": "guard", "status": "completed", "conclusion": "success",
              "steps": [
                { "name": "Set up job", "status": "completed", "conclusion": "success" },
                { "name": "Run guard tests", "status": "completed", "conclusion": "success" }
              ] }
        ]}));
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0]["name"], json!("guard"));
        assert_eq!(jobs[0]["steps"][1]["name"], json!("Run guard tests"));
    }

    #[test]
    fn jobs_survive_a_payload_without_steps() {
        let jobs = compact_jobs(&json!({ "jobs": [{ "name": "build", "status": "queued" }] }));
        assert_eq!(jobs[0]["steps"], json!([]));
        assert_eq!(jobs[0]["status"], json!("queued"));
    }
}

#[cfg(test)]
mod oauth_pkce_tests {
    use super::{pkce_challenge, secure_random_token};

    #[test]
    fn uses_the_rfc_7636_s256_challenge_vector() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn verifier_material_is_cryptographic_and_url_safe() {
        let first = secure_random_token().expect("OS random source should be available");
        let second = secure_random_token().expect("OS random source should be available");
        assert_eq!(first.len(), 43);
        assert!(first.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'));
        assert_ne!(first, second);
    }
}

/// The signed-in account and the scopes its token carries: one request that
/// proves the token still works. `0` means the request never left, which is
/// "could not ask", not "your token is broken".
pub fn get_user_with_scopes(token: &str) -> (u16, String, String) {
    let req = ureq::get("https://api.github.com/user")
        .set("User-Agent", "osler-instance-manager")
        .set("Accept", "application/vnd.github+json")
        .set("Authorization", &format!("Bearer {}", token));
    match req.call() {
        Ok(resp) => {
            let scopes = resp.header("x-oauth-scopes").unwrap_or("").to_string();
            (resp.status(), resp.into_string().unwrap_or_default(), scopes)
        }
        Err(ureq::Error::Status(code, resp)) => {
            let scopes = resp.header("x-oauth-scopes").unwrap_or("").to_string();
            (code, resp.into_string().unwrap_or_default(), scopes)
        }
        Err(_) => (0, String::new(), String::new()),
    }
}

#[cfg(test)]
mod run_reason_tests {
    use super::{parse_bookmark_status, parse_run_reason};
    use serde_json::json;

    fn statuses() -> serde_json::Value {
        json!([
            { "context": "osler/d1-bookmark", "description": "0000000a-00000000-0000-0000-000000000000" },
            { "context": "osler/run-reason", "description": "A production deploy must run from main; this dispatch targets refs/heads/dev." }
        ])
    }

    #[test]
    fn the_refusal_a_guard_published_is_read_back() {
        let reason = parse_run_reason(&statuses()).expect("a reason");
        assert!(reason.starts_with("A production deploy must run from main"));
        // The bookmark is still found in the same list, untouched.
        assert_eq!(parse_bookmark_status(&statuses()).as_deref(), Some("0000000a-00000000-0000-0000-000000000000"));
    }

    #[test]
    fn a_run_with_no_reason_reports_none() {
        let only_bookmark = json!([{ "context": "osler/d1-bookmark", "description": "0000000a-00000000-0000-0000-000000000000" }]);
        assert!(parse_run_reason(&only_bookmark).is_none());
        // An empty description is not a reason.
        let blank = json!([{ "context": "osler/run-reason", "description": "   " }]);
        assert!(parse_run_reason(&blank).is_none());
        assert!(parse_run_reason(&json!([])).is_none());
    }
}
