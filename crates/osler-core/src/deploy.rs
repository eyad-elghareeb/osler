// deploy.rs — the deploy screens' shared pieces: the connection test, the state
// slot a running deploy fills, its log, and the stop flag.
//
// The provider steps themselves (Cloudflare Pages, the Worker, the full stack)
// are still in the Tauri app and move next; what is here is the part both
// windows must agree on, because the native window reads the same slot to show
// what a deploy is doing and to stop it.

use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};

pub const CF_API_BASE: &str = "https://api.cloudflare.com/client/v4";

/// How many log lines a deploy keeps. A full stack deploy prints hundreds; the
/// status snapshot sends the last 500, and the slot keeps more so a reader can
/// scroll back.
pub const LOG_CAP: usize = 4000;
/// How many lines a status snapshot carries.
pub const SNAPSHOT_LINES: usize = 500;

/// One line of a deploy's log. `stream` is "info", "warn", "error" or
/// "success", which is how the window colours it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct DeployLine {
    pub stream: String,
    pub text: String,
    pub ts: u64,
}

/// What a deploy is doing, and what it said.
#[derive(Debug, Default, Clone)]
pub struct DeployState {
    /// Empty when nothing has run yet.
    pub provider: String,
    pub running: bool,
    pub success: bool,
    pub started_at: u64,
    pub ended_at: u64,
    pub logs: Vec<DeployLine>,
    /// The deployment URL when the provider returned one.
    pub result_url: String,
    pub error: String,
    pub stop_requested: bool,
}

pub fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl DeployState {
    /// Clear the slot for a new deploy.
    pub fn reset(&mut self, provider: &str) {
        self.provider = provider.to_string();
        self.running = true;
        self.success = false;
        self.started_at = now_millis();
        self.ended_at = 0;
        self.logs.clear();
        self.result_url.clear();
        self.error.clear();
        self.stop_requested = false;
    }

    /// Append a line, dropping the oldest when the cap is reached.
    pub fn push(&mut self, stream: &str, text: &str) {
        self.logs.push(DeployLine {
            stream: stream.to_string(),
            text: text.to_string(),
            ts: now_millis(),
        });
        if self.logs.len() > LOG_CAP {
            let cut = self.logs.len() - LOG_CAP;
            self.logs.drain(0..cut);
        }
    }

    /// Record the outcome of a finished deploy.
    pub fn finish(&mut self, result: Result<String, String>) {
        self.running = false;
        self.ended_at = now_millis();
        match result {
            Ok(url) => {
                self.success = true;
                self.result_url = url.clone();
                if url.is_empty() {
                    self.push("success", "Deployment triggered successfully.");
                } else {
                    self.push("success", &format!("Deployment live at: {url}"));
                }
            }
            Err(e) => {
                self.success = false;
                self.error = e.clone();
                self.push("error", &format!("Deploy failed: {e}"));
            }
        }
    }
}

fn shared() -> &'static Arc<Mutex<DeployState>> {
    static SHARED: OnceLock<Arc<Mutex<DeployState>>> = OnceLock::new();
    SHARED.get_or_init(|| Arc::new(Mutex::new(DeployState::default())))
}

/// The slot itself, for a caller that sets several fields in one go. Prefer
/// `lock()`; this exists so the Tauri deploy code keeps its existing shape.
pub fn slot() -> &'static Arc<Mutex<DeployState>> {
    shared()
}

/// Poison-tolerant access: a panicked deploy thread must not wedge the slot for
/// the rest of the session.
pub fn lock() -> std::sync::MutexGuard<'static, DeployState> {
    match shared().lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    }
}

/// A copy of the slot for the status command, with the log capped so the
/// payload stays small.
pub fn status() -> DeployState {
    let g = lock();
    let start = g.logs.len().saturating_sub(SNAPSHOT_LINES);
    DeployState {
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
}

/// Append one line to the running deploy's log.
pub fn log(stream: &str, text: &str) {
    lock().push(stream, text);
}

/// Stop the running deploy.
///
/// The slot says so at once, so the window shows it stopped and the button that
/// started it is free again; the work itself asks between steps, because a
/// deploy is a sequence and each step checks before starting the next.
pub fn cancel() {
    let mut g = lock();
    g.stop_requested = true;
    g.running = false;
    g.ended_at = now_millis();
    g.success = false;
    g.error = "Cancelled by user".to_string();
    g.push("warn", "Stop requested. The deploy will stop at the next step.");
}

pub fn stop_requested() -> bool {
    lock().stop_requested
}

/// The error a step returns when the owner asked it to stop.
pub fn stopped_error() -> String {
    "Deploy cancelled by user".to_string()
}

/// Clear the log without touching the rest of the state.
pub fn clear_logs() {
    lock().logs.clear();
}

/// Bearer-authenticated Pages operations always go to the public API.
/// Tests exercise request construction without redirecting real credentials.
pub fn api_base() -> &'static str {
    CF_API_BASE
}

/// The project a Cloudflare Pages connection test asks about.
#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
pub struct PagesProject {
    pub name: String,
    pub subdomain: String,
}

/// Why a connection test failed. The wrapper is ours, so each window writes it
/// in its own language; the status is kept because it belongs in the sentence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeployError {
    /// A field the request needs is empty. The name is the one the form shows.
    MissingField(&'static str),
    Unauthorized,
    Forbidden,
    NotFound,
    Status(u16),
    Unreachable,
    NotJson,
    /// Cloudflare answered, and refused: its own body is the useful part.
    Refused(String),
}

impl DeployError {
    pub fn status(&self) -> Option<u16> {
        match self {
            DeployError::Unauthorized => Some(401),
            DeployError::Forbidden => Some(403),
            DeployError::NotFound => Some(404),
            DeployError::Status(code) => Some(*code),
            _ => None,
        }
    }

    /// The sentence the Tauri app shows, each case saying what to do next.
    pub fn english(&self) -> String {
        match self {
            DeployError::MissingField(name) => {
                format!("{name} is empty. Fill it in the deploy settings, then test again.")
            }
            DeployError::Unauthorized => {
                "Cloudflare refused the API token (401). Check the token in the deploy settings."
                    .to_string()
            }
            DeployError::Forbidden => {
                "Cloudflare accepted the token but refused this project (403). The token may not \
                 have Pages permission for this account."
                    .to_string()
            }
            DeployError::NotFound => {
                "Cloudflare has no Pages project by that name (404). Check the project name and \
                 the account id."
                    .to_string()
            }
            DeployError::Status(code) => format!("Cloudflare refused the request ({code})."),
            DeployError::Unreachable => {
                "Could not reach Cloudflare. Check the connection, then test again.".to_string()
            }
            DeployError::NotJson => {
                "Cloudflare answered with something that is not JSON.".to_string()
            }
            DeployError::Refused(what) => what.clone(),
        }
    }
}

/// The address the connection test reads.
pub fn pages_project_url(account_id: &str, project: &str) -> String {
    format!(
        "{}/accounts/{}/pages/projects/{}",
        api_base(),
        account_id.trim(),
        project.trim()
    )
}

/// Cloudflare wraps every answer in `{ result, success, errors }`. The project
/// is under `result`, and a missing one is an empty name rather than a panic.
pub fn parse_pages_project(value: &Value) -> PagesProject {
    PagesProject {
        name: value
            .pointer("/result/name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        subdomain: value
            .pointer("/result/subdomain")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    }
}

/// The three fields a Pages request needs, refused by name when one is empty so
/// the owner knows which box to fill rather than getting a 404 from Cloudflare.
pub fn require_pages_fields(
    token: &str,
    account_id: &str,
    project: &str,
) -> Result<(), DeployError> {
    if token.trim().is_empty() {
        return Err(DeployError::MissingField("API token"));
    }
    if account_id.trim().is_empty() {
        return Err(DeployError::MissingField("Account ID"));
    }
    if project.trim().is_empty() {
        return Err(DeployError::MissingField("Project name"));
    }
    let account = account_id.trim();
    let project = project.trim();
    if account.len() != 32 || !account.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(DeployError::Refused("Account ID must be 32 hexadecimal characters.".to_owned()));
    }
    if project.len() > 63 || project.starts_with('-') || project.ends_with('-')
        || !project.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(DeployError::Refused("The Pages project name is not a valid project slug.".to_owned()));
    }
    Ok(())
}

/// Ask Cloudflare whether this token can see this Pages project. A read: it
/// creates nothing and changes nothing.
pub fn test_pages_connection(
    token: &str,
    account_id: &str,
    project: &str,
) -> Result<PagesProject, DeployError> {
    require_pages_fields(token, account_id, project)?;
    let url = pages_project_url(account_id, project);
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(15))
        .user_agent("osler-instance-manager")
        .redirects(0)
        .build();
    let resp = agent
        .get(&url)
        .set("Authorization", &format!("Bearer {}", token.trim()))
        .set("Content-Type", "application/json")
        .call()
        .map_err(|error| match error {
            ureq::Error::Status(401, _) => DeployError::Unauthorized,
            ureq::Error::Status(403, _) => DeployError::Forbidden,
            ureq::Error::Status(404, _) => DeployError::NotFound,
            ureq::Error::Status(code, _) => DeployError::Status(code),
            _ => DeployError::Unreachable,
        })?;
    let value: Value = resp.into_json().map_err(|_| DeployError::NotJson)?;
    Ok(parse_pages_project(&value))
}

/// Ask Cloudflare whether this token is still accepted, and when it
/// expires if it does. The credential check's question; a read that
/// creates nothing and needs no account or project to be named first.
pub fn verify_token(token: &str) -> Result<Option<String>, DeployError> {
    if token.trim().is_empty() {
        return Err(DeployError::MissingField("API token"));
    }
    let url = format!("{}/user/tokens/verify", api_base());
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(15))
        .user_agent("osler-instance-manager")
        .redirects(0)
        .build();
    let resp = agent
        .get(&url)
        .set("Authorization", &format!("Bearer {}", token.trim()))
        .set("Content-Type", "application/json")
        .call()
        .map_err(|error| match error {
            ureq::Error::Status(401, _) => DeployError::Unauthorized,
            ureq::Error::Status(403, _) => DeployError::Forbidden,
            ureq::Error::Status(404, _) => DeployError::NotFound,
            ureq::Error::Status(code, _) => DeployError::Status(code),
            _ => DeployError::Unreachable,
        })?;
    let value: Value = resp.into_json().map_err(|_| DeployError::NotJson)?;
    parse_token_verify(&value)
}

/// Read a token-verify answer: only an `active` token works, and its
/// expiry date (when Cloudflare gives one) is what the window shows.
pub fn parse_token_verify(value: &Value) -> Result<Option<String>, DeployError> {
    let result = value.get("result").ok_or(DeployError::NotJson)?;
    match result.get("status").and_then(|v| v.as_str()) {
        Some("active") => Ok(result
            .get("expires_on")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|date| !date.is_empty())
            .map(|date| date.chars().take(10).collect())),
        Some(_) => Err(DeployError::Unauthorized),
        None => Err(DeployError::NotJson),
    }
}

/// The address a Pages deployment is created at.
pub fn deployments_url(account_id: &str, project: &str) -> String {
    format!(
        "{}/accounts/{}/pages/projects/{}/deployments",
        api_base(),
        account_id.trim(),
        project.trim()
    )
}

/// The body the Pages "create deployment" endpoint takes: multipart/form-data
/// with one field. A JSON body is undocumented there and can silently deploy
/// the default branch, which is why it is built here where it can be tested.
pub fn pages_deployment_body(branch: &str, boundary: &str) -> Vec<u8> {
    let mut body: Vec<u8> = Vec::new();
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(b"Content-Disposition: form-data; name=\"branch\"\r\n\r\n");
    body.extend_from_slice(branch.as_bytes());
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

/// A deployment Cloudflare created.
#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Deployment {
    pub id: String,
    /// The deployment's own URL, or the dashboard page for the project when
    /// Cloudflare did not send one.
    pub url: String,
}

/// Read Cloudflare's answer to a create. The dashboard link is the fallback so
/// the owner always has somewhere to look.
pub fn parse_deployment(value: &Value, account_id: &str, project: &str) -> Deployment {
    let id = value
        .pointer("/result/id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let url = value
        .pointer("/result/url")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| {
            format!(
                "https://dash.cloudflare.com/{}/pages/view/{}",
                account_id.trim(),
                project.trim()
            )
        });
    Deployment { id, url }
}

/// What a refused deployment reports.
///
/// Cloudflare's body is JSON that names the field it disliked, so the message
/// inside it is used rather than the whole document: the raw body in a sentence
/// is a wall of punctuation. A body that is not JSON is passed through as it
/// came, because then it is the only explanation there is.
pub fn deployment_refusal(status: u16, body: &str) -> String {
    let detail = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v.pointer("/errors/0/message")
                .and_then(|m| m.as_str())
                .map(|m| m.to_string())
                .or_else(|| {
                    v.get("message")
                        .and_then(|m| m.as_str())
                        .map(|m| m.to_string())
                })
        })
        .unwrap_or_else(|| body.trim().to_string());
    format!("Cloudflare API {status}: {detail}")
}

/// Create a Pages deployment for a branch. This is the mutating call: it asks
/// Cloudflare to publish, and the project it publishes is whatever the branch
/// holds at the remote.
pub fn trigger_pages_deployment(
    token: &str,
    account_id: &str,
    project: &str,
    branch: &str,
) -> Result<Deployment, DeployError> {
    require_pages_fields(token, account_id, project)?;
    let url = deployments_url(account_id, project);
    let boundary = format!("------------------------{}", now_millis());
    let body = pages_deployment_body(branch, &boundary);
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(300))
        .user_agent("osler-instance-manager")
        .redirects(0)
        .build();
    let resp = agent
        .post(&url)
        .set("Authorization", &format!("Bearer {}", token.trim()))
        .set(
            "Content-Type",
            &format!("multipart/form-data; boundary={boundary}"),
        )
        .send_bytes(&body);
    let resp = match resp {
        Ok(r) => r,
        Err(ureq::Error::Status(code, response)) => {
            let text = response.into_string().unwrap_or_default();
            return Err(match code {
                401 => DeployError::Unauthorized,
                403 => DeployError::Forbidden,
                404 => DeployError::NotFound,
                _ => DeployError::Refused(deployment_refusal(code, &text)),
            });
        }
        Err(_) => return Err(DeployError::Unreachable),
    };
    let value: Value = resp.into_json().map_err(|_| DeployError::NotJson)?;
    Ok(parse_deployment(&value, account_id, project))
}

/// The admin directory inside a project: the sealed files live here, never under
/// `public/`, because a token in the site's own tree is one careless commit from
/// being published.
pub fn admin_dir(root: &std::path::Path) -> std::path::PathBuf {
    root.join(".osler-admin")
}

/// The deploy settings file. It is the index: the secret material inside it is
/// sealed by `secret_store`.
pub fn config_path(root: &std::path::Path) -> std::path::PathBuf {
    admin_dir(root).join("deploy.json")
}

/// Read deploy settings and migrate a recognized Windows plaintext document
/// once. A bad file is not an empty configuration and should not be overwritten.
pub fn read_config_checked(root: &std::path::Path) -> Result<Value, String> {
    let parsed = crate::secret_store::read_migrating(&config_path(root), |text| {
        let mut value: Value = serde_json::from_str(text)
            .map_err(|_| "The saved deploy settings are not a recognized JSON document.".to_string())?;
        let object = value.as_object_mut()
            .ok_or_else(|| "The saved deploy settings are not a JSON object.".to_string())?;
        // v0.5.0 and the last Tauri code stored the provider at the top level.
        // Carry it forward without letting two shapes select different targets.
        if let Some(legacy) = object.remove("cloudflare_pages") {
            if !legacy.is_object() {
                return Err("The legacy Cloudflare settings are not a JSON object.".to_string());
            }
            let deploy = object.entry("deploy").or_insert_with(|| json!({}));
            let providers = deploy.as_object_mut()
                .ok_or_else(|| "The saved deploy provider list is invalid.".to_string())?;
            if providers.get("cloudflare_pages").is_some_and(|saved| saved != &legacy) {
                return Err("The file contains two different Cloudflare targets. Reconcile them before continuing.".to_string());
            }
            providers.insert("cloudflare_pages".to_string(), legacy);
        }
        if object.get("deploy").is_some_and(|deploy| !deploy.is_object()) {
            return Err("The saved deploy provider list is invalid.".to_string());
        }
        Ok(value)
    })?;
    Ok(parsed.unwrap_or_else(|| json!({})))
}

/// An informational screen can render an unconfigured state on error. Mutating
/// or credential-bearing actions should use `read_config_checked` instead.
pub fn read_config(root: &std::path::Path) -> Value {
    read_config_checked(root).unwrap_or_else(|_| json!({}))
}

/// Save the deploy settings. The token goes through the sealed store, so it is
/// never written in the clear on Windows and the file keeps only the marker.
pub fn write_config(root: &std::path::Path, cfg: &Value) -> Result<(), String> {
    let dir = admin_dir(root);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let body = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    let path = config_path(root);
    crate::secret_store::write(&path, &body)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&path) {
            let mut perms = meta.permissions();
            perms.set_mode(0o600);
            let _ = std::fs::set_permissions(&path, perms);
        }
    }
    // The sealed folder must never be committed. Done here rather than in one
    // window, so a project saved from either gets the same protection.
    let gitignore = root.join(".gitignore");
    let existing = std::fs::read_to_string(&gitignore).unwrap_or_default();
    if !existing.lines().any(|l| l.trim() == ".osler-admin/") {
        let addition = if existing.is_empty() {
            ".osler-admin/\n".to_string()
        } else if existing.ends_with('\n') {
            ".osler-admin/\n".to_string()
        } else {
            "\n.osler-admin/\n".to_string()
        };
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&gitignore)
            .and_then(|mut f| std::io::Write::write_all(&mut f, addition.as_bytes()));
    }
    Ok(())
}

/// The fields the windows show, with the instance config filling anything the
/// sealed settings do not carry. The token is never taken from the instance
/// config: it is a secret and only the sealed store may hold it.
pub fn display_fields(root: &std::path::Path, cfg: &Value) -> Value {
    let instance = std::fs::read_to_string(root.join("public").join("osler.config.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or(Value::Null);
    let mut out = json!({});
    for field in ["account_id", "project_name", "worker_name"] {
        let from_settings = cfg
            .get("deploy")
            .and_then(|d| d.get("cloudflare_pages"))
            .and_then(|p| p.get(field))
            .and_then(|v| v.as_str())
            .filter(|v| !v.trim().is_empty())
            .map(|v| v.to_string());
        let from_instance = instance
            .get("deploy")
            .and_then(|d| d.get("cloudflare_pages"))
            .and_then(|p| p.get(field))
            .and_then(|v| v.as_str())
            .filter(|v| !v.trim().is_empty())
            .map(|v| v.to_string());
        if let Some(value) = from_settings.or(from_instance) {
            out[field] = json!(value);
        }
    }
    let token_set = cfg
        .get("deploy")
        .and_then(|d| d.get("cloudflare_pages"))
        .and_then(|p| p.get("api_token"))
        .and_then(|v| v.as_str())
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    out["token_set"] = json!(token_set);
    out
}

/// One field of one provider's block in the deploy config.
pub fn config_field(cfg: &Value, provider: &str, field: &str) -> Option<String> {
    cfg.get("deploy")
        .and_then(|d| d.get(provider))
        .and_then(|p| p.get(field))
        .and_then(|v| v.as_str())
        .filter(|v| !v.trim().is_empty())
        .map(|v| v.trim().to_string())
}

/// The same, or the sentence that says which box to fill.
pub fn require_config_field(
    cfg: &Value,
    provider: &str,
    field: &str,
    label: &'static str,
) -> Result<String, DeployError> {
    config_field(cfg, provider, field).ok_or(DeployError::MissingField(label))
}

/// The message a provider id that no longer exists produces.
pub fn unsupported_provider_message(id: &str) -> String {
    format!("The deploy provider '{id}' is not supported by this build.")
}

/// The worker directory a project keeps its Worker in.
pub fn worker_dir(root: &std::path::Path) -> std::path::PathBuf {
    root.join("cloudflare").join("worker")
}

/// How wrangler is invoked, given which of the three launchers is installed.
/// Kept as a function of the answer so the mapping is testable without any of
/// them being installed.
pub fn wrangler_args(launcher: &str) -> Option<Vec<&'static str>> {
    match launcher {
        "npx" | "bunx" => Some(vec!["wrangler", "deploy"]),
        "wrangler" => Some(vec!["deploy"]),
        _ => None,
    }
}

/// The sentence a failed wrangler run produces. Wrangler writes the reason to
/// stderr, and its last line is usually the useful one.
pub fn wrangler_failure(exit: Option<i32>, stderr: &str) -> String {
    let detail = stderr
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .next_back()
        .unwrap_or("no reason was reported");
    format!(
        "Wrangler deploy failed (exit {}): {detail}",
        exit.unwrap_or(-1)
    )
}

/// Deploy the Worker with the Wrangler CLI.
///
/// Wrangler is the only correct path here: a raw API upload cannot carry the
/// Worker's module graph, bindings or Durable Object migration. A project with
/// no `cloudflare/worker` folder has no Worker to deploy, which is not a
/// failure.
pub fn worker_deploy(
    token: &str,
    account_id: &str,
    dir: &std::path::Path,
) -> Result<(), DeployError> {
    if !dir.is_dir() {
        log("info", "No cloudflare/worker directory found - skipping Worker deploy.");
        return Ok(());
    }
    let launcher = ["npx", "bunx", "wrangler"]
        .into_iter()
        .find(|name| which(name).is_some());
    let Some(launcher) = launcher else {
        return Err(DeployError::Refused(
            "Wrangler CLI not found on local system PATH".to_string(),
        ));
    };
    let args = wrangler_args(launcher).expect("a known launcher has arguments");
    let mut cmd = std::process::Command::new(launcher);
    cmd.args(&args)
        .current_dir(dir)
        .env("CLOUDFLARE_API_TOKEN", token.trim())
        .env("CLOUDFLARE_ACCOUNT_ID", account_id.trim())
        .env("CLOUDFLARE_API_BASE_URL", CF_API_BASE)
        .env_remove("CF_API_BASE_URL")
        .env("WRANGLER_API_ENVIRONMENT", "production")
        .env("CLOUDFLARE_COMPLIANCE_REGION", "public")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().map_err(|e| {
        DeployError::Refused(format!("Wrangler CLI could not be executed: {e}"))
    })?;
    if out.status.success() {
        log("success", "Cloudflare Worker deployed successfully via Wrangler.");
        return Ok(());
    }
    Err(DeployError::Refused(wrangler_failure(
        out.status.code(),
        &String::from_utf8_lossy(&out.stderr),
    )))
}

/// The Cloudflare token and account id this instance already deploys with.
///
/// `wrangler tail` reads with the same credentials, so a log capture needs no
/// second setup. None means the instance has not been set up for Cloudflare yet.
pub fn cloudflare_credentials(root: &std::path::Path) -> Option<(String, String)> {
    let cfg = read_config(root);
    let token = config_field(&cfg, "cloudflare_pages", "api_token")?;
    let account_id = config_field(&cfg, "cloudflare_pages", "account_id")?;
    Some((token, account_id))
}

/// The npm script a project deploys with, by the provider name the deploy slot
/// reports for it.
///
/// The script name is fixed here and never comes from a screen: a caller names
/// one of these two providers, and anything else is refused. That is what keeps
/// a text field from becoming a command.
pub fn script_plan(provider: &str) -> Option<(&'static str, &'static str)> {
    match provider {
        "cloudflare_pages_cli" => Some(("cloudflare_pages_cli", "deploy:pages")),
        "cloudflare_worker_cli" => Some(("cloudflare_worker_cli", "deploy:worker")),
        _ => None,
    }
}

/// The character cmd.exe treats as syntax even inside quotes, if the argument
/// has one. Windows runs `npm` through `cmd.exe` (it is a `.cmd` shim), so an
/// argument carrying one of these would be re-parsed as a second command.
fn shell_metacharacter(argument: &str) -> Option<char> {
    argument
        .chars()
        .find(|c| matches!(c, '&' | '|' | '<' | '>' | '^' | '%' | '"' | '\r' | '\n'))
}

/// Run a command, streaming each line of its output into the deploy log.
///
/// `node` is never routed through `cmd.exe`: it is a real executable, and cmd
/// re-parses the command line, so a project name containing `&` would run a
/// second program. The full-stack deploy passes project, worker, D1, R2 and
/// origin from the window straight into a `node` invocation.
pub fn stream_command(cmd_name: &str, args: &[&str], cwd: &std::path::Path) -> Result<String, String> {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    log(
        "info",
        &format!("Executing: {} {} in {}", cmd_name, args.join(" "), cwd.display()),
    );

    let needs_shell = cfg!(target_os = "windows")
        && !cmd_name.eq_ignore_ascii_case("node")
        && !cmd_name.to_ascii_lowercase().ends_with(".exe");
    if needs_shell {
        for a in args {
            if let Some(bad) = shell_metacharacter(a) {
                return Err(format!(
                    "Refusing to run `{}`: the argument {:?} contains {bad:?}, which the Windows shell would read as syntax",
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

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start `{cmd_name}`: {e}"))?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let t1 = std::thread::spawn(move || {
        if let Some(out) = stdout {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                log("info", &line);
            }
        }
    });
    let t2 = std::thread::spawn(move || {
        if let Some(err) = stderr {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                log("warn", &line);
            }
        }
    });
    let _ = t1.join();
    let _ = t2.join();

    let status = child.wait().map_err(|e| format!("Command error: {e}"))?;
    if !status.success() {
        return Err(format!("`{cmd_name}` exited with status {status}"));
    }
    Ok("Command completed successfully".into())
}

/// The inputs the full-stack deploy hands to the project's own
/// `scripts/cloudflare-init.js`.
///
/// Five names and an optional address, in the order the script reads them. The
/// address is appended only when it has something in it, so an empty field does
/// not become a positional argument the script would read as a name.
pub struct FullStackPlan<'a> {
    pub origin: &'a str,
    pub project: &'a str,
    pub worker_name: &'a str,
    pub d1: &'a str,
    pub r2: &'a str,
    pub worker_url: Option<&'a str>,
}

/// The argument list for the full-stack script, without running anything.
pub fn full_stack_args(plan: &FullStackPlan) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "scripts/cloudflare-init.js".into(),
        "--origin".into(),
        plan.origin.into(),
        "--project".into(),
        plan.project.into(),
        "--worker-name".into(),
        plan.worker_name.into(),
        "--d1".into(),
        plan.d1.into(),
        "--r2".into(),
        plan.r2.into(),
    ];
    if let Some(url) = plan.worker_url {
        if !url.trim().is_empty() {
            args.push("--worker-url".into());
            args.push(url.into());
        }
    }
    args
}

/// Start the full-stack deploy: the project's own script, on its own thread,
/// reporting through the deploy slot both windows read.
pub fn start_full_stack_deploy(
    root: &std::path::Path,
    plan: &FullStackPlan,
) -> Result<Value, String> {
    let script = root.join("scripts").join("cloudflare-init.js");
    if !script.is_file() {
        return Err(format!(
            "No project found at {}: there is no scripts/cloudflare-init.js to run",
            root.display()
        ));
    }

    lock().reset("cloudflare_full_stack");
    let root = root.to_path_buf();
    let args = full_stack_args(plan);
    // Owned before the thread starts: the plan borrows the caller's strings, and
    // a thread outlives the call that made it.
    let banner = format!(
        "Origin: {} | Project: {} | Worker: {} | D1: {} | R2: {}",
        plan.origin, plan.project, plan.worker_name, plan.d1, plan.r2
    );
    std::thread::spawn(move || {
        log("info", &banner);
        let slices: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        let outcome = stream_command("node", &slices, &root).map(|_| String::new());
        lock().finish(outcome);
    });

    Ok(json!({ "started": true, "pipeline": "cloudflare_full_stack" }))
}

/// Start one of the two deploys that run the project's own npm scripts
/// (`npm run deploy:pages`, `npm run deploy:worker`).
///
/// The work happens on its own thread and reports through the deploy slot, so
/// both windows watch the same log and the same status. What comes back is only
/// that it started, plus the command, which is what the Tauri app answers.
pub fn start_script_deploy(provider: &str, root: &std::path::Path) -> Result<Value, String> {
    let (name, script) = script_plan(provider)
        .ok_or_else(|| format!("Unknown deploy provider: {provider}"))?;
    if !root.join("package.json").is_file() {
        return Err(format!(
            "No project found at {}: there is no package.json to run `npm run {script}` from",
            root.display()
        ));
    }

    lock().reset(name);
    let root = root.to_path_buf();
    std::thread::spawn(move || {
        log("info", &format!("Starting 'npm run {script}'…"));
        let outcome = stream_command("npm", &["run", script], &root).map(|_| String::new());
        lock().finish(outcome);
    });

    Ok(json!({ "started": true, "command": format!("npm run {script}") }))
}

/// `which`, without a dependency for it: an executable file on PATH.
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

/// The local/remote identity shown before dispatch. No credential is copied
/// into the review. A changed checkout or changed target requires a fresh review.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PagesReview {
    pub root: std::path::PathBuf,
    pub account: String,
    pub project: String,
    pub branch: String,
    pub revision: String,
    pub origin: String,
    pub worker: Option<std::path::PathBuf>,
}

fn valid_branch(name: &str) -> bool {
    !name.is_empty() && name != "HEAD" && name.len() <= 200 && !name.starts_with('-')
        && name.bytes().all(|b| !b.is_ascii_control())
}

fn production_git_remote(raw: &str) -> Option<String> {
    let mut lines = raw.lines();
    let one = lines.next()?.trim();
    if lines.next().is_some() || one.len() > 512 {
        return None;
    }
    let path = ["https://github.com/", "git@github.com:", "ssh://git@github.com/",
                "https://gitlab.com/", "git@gitlab.com:", "ssh://git@gitlab.com/"]
        .into_iter().find_map(|base| one.strip_prefix(base))?;
    let parts: Vec<_> = path.trim_end_matches('/').split('/').collect();
    if parts.len() < 2 || parts.iter().any(|part| part.is_empty() || *part == "." || *part == ".."
        || !part.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))) {
        return None;
    }
    Some(one.to_owned())
}

/// Local checks only. No push, provider read or other network I/O.
pub fn review_pages(provider: &str, root: &std::path::Path, cfg: &Value) -> Result<PagesReview, String> {
    if !matches!(provider, "cloudflare_pages" | "cloudflare") {
        return Err(unsupported_provider_message(provider));
    }
    let field = |key, label| require_config_field(cfg, "cloudflare_pages", key, label).map_err(|e| e.english());
    let token = field("api_token", "API token")?;
    let account = field("account_id", "Account ID")?;
    let project = field("project_name", "Project name")?;
    require_pages_fields(&token, &account, &project).map_err(|e| e.english())?;
    let root = root.canonicalize().map_err(|_| "The selected project folder is no longer available.".to_owned())?;
    if !crate::instances::is_instance_dir(&root) {
        return Err("The selected folder is not an Osler instance.".to_owned());
    }
    let repo = crate::git::run(&root, &["rev-parse", "--show-toplevel"])?;
    if std::path::Path::new(repo.trim()).canonicalize().ok().as_deref() != Some(root.as_path()) {
        return Err("The selected folder is not the root of the Git checkout.".to_owned());
    }
    let branch = crate::git::branch(&root)?;
    if !valid_branch(&branch) || config_field(cfg, "cloudflare_pages", "branch").is_some_and(|value| value != branch) {
        return Err("The checked-out branch does not match the Cloudflare deploy settings. No push or deploy ran.".to_owned());
    }
    let revision = crate::git::run(&root, &["rev-parse", "--verify", "HEAD"])?.trim().to_owned();
    let raw_origin = crate::git::run(&root, &["remote", "get-url", "--push", "--all", "origin"])
        .map_err(|_| "This checkout has no Git origin to review. No push or deploy ran.".to_string())?;
    let origin = production_git_remote(&raw_origin)
        .ok_or_else(|| "Pages requires one supported GitHub or GitLab origin without embedded credentials. No push or deploy ran.".to_string())?;
    let candidate = worker_dir(&root);
    let worker = match std::fs::symlink_metadata(&candidate) {
        Ok(_) => {
            let physical = candidate.canonicalize().map_err(|_| "Could not resolve the Worker's folder.".to_owned())?;
            if !physical.is_dir() || !physical.starts_with(&root) {
                return Err("The Worker's folder is outside the selected instance.".to_owned());
            }
            Some(physical)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("Could not inspect the Worker's folder: {e}")),
    };
    Ok(PagesReview { root, account, project, branch, revision, origin, worker })
}

/// Push and deploy only the reviewed instance. Errors stop the sequence rather
/// than dispatching Pages against an old commit after a failed Git push.
pub fn run_reviewed(expected: PagesReview, cfg: &Value) -> Result<String, String> {
    let fresh = review_pages("cloudflare_pages", &expected.root, cfg)?;
    if expected != fresh {
        return Err("The checkout or Cloudflare target changed. Review it again before deploying.".to_owned());
    }
    let token = require_config_field(cfg, "cloudflare_pages", "api_token", "API token").map_err(|e| e.english())?;
    if stop_requested() { return Err(stopped_error()); }
    log("info", "Pushing the reviewed Git branch before deploying...");
    let refspec = format!("{}:refs/heads/{}", fresh.revision, fresh.branch);
    let pushed = crate::git::run_timed(&fresh.root, &["push", "--", &fresh.origin, &refspec], 20)?;
    if !pushed.status.success() {
        return Err(crate::git::describe_failure("push", &pushed).english());
    }
    if stop_requested() { return Err(stopped_error()); }
    log("success", "Git push complete.");
    log("info", &format!("Triggering Pages for '{}' (branch {})...", fresh.project, fresh.branch));
    let deployment = trigger_pages_deployment(&token, &fresh.account, &fresh.project, &fresh.branch)
        .map_err(|e| e.english())?;
    log("success", &format!("Pages deployment created (id: {}).", deployment.id));
    if let Some(dir) = fresh.worker {
        if stop_requested() { return Err(stopped_error()); }
        worker_deploy(&token, &fresh.account, &dir).map_err(|e| e.english())?;
    }
    Ok(deployment.url)
}

/// Shared callers without a UI can still get the same no-side-effects-first
/// validation. Native confirms the displayed review and calls run_reviewed.
pub fn run(provider: &str, root: &std::path::Path, cfg: &Value) -> Result<String, String> {
    run_reviewed(review_pages(provider, root, cfg)?, cfg)
}

/// The details a successful test reports, in the shape the Tauri command sends.
pub fn connection_details(project: &PagesProject) -> Value {
    json!({ "project": project.name, "subdomain": project.subdomain })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_field_is_refused_by_the_name_the_form_shows() {
        let err = require_pages_fields("", "acct", "site").unwrap_err();
        assert_eq!(err, DeployError::MissingField("API token"));
        assert!(err.english().contains("API token is empty"), "{}", err.english());

        let err = require_pages_fields("t", "  ", "site").unwrap_err();
        assert_eq!(err, DeployError::MissingField("Account ID"));

        let err = require_pages_fields("t", "acct", "").unwrap_err();
        assert_eq!(err, DeployError::MissingField("Project name"));
    }

    #[test]
    fn the_test_reads_the_project_address_cloudflare_documents() {
        let url = pages_project_url(" acct123 ", " my-site ");
        assert!(url.ends_with("/accounts/acct123/pages/projects/my-site"), "{url}");
        assert!(url.starts_with("https://api.cloudflare.com/client/v4"), "{url}");
    }

    #[test]
    fn cloudflares_wrapper_is_read_under_result() {
        let project = parse_pages_project(&json!({
            "success": true,
            "result": { "name": "my-site", "subdomain": "my-site.pages.dev" }
        }));
        assert_eq!(project.name, "my-site");
        assert_eq!(project.subdomain, "my-site.pages.dev");
        // An answer without a result yields empty strings, not a panic.
        let bare = parse_pages_project(&json!({ "success": false }));
        assert_eq!(bare.name, "");
        assert_eq!(bare.subdomain, "");
    }

    #[test]
    fn each_refusal_says_what_to_do_next_and_keeps_its_status() {
        assert_eq!(DeployError::Unauthorized.status(), Some(401));
        assert!(DeployError::Unauthorized.english().contains("API token"));
        assert!(DeployError::Forbidden.english().contains("Pages permission"));
        assert!(DeployError::NotFound.english().contains("project name"));
        assert!(DeployError::Status(500).english().contains("500"));
        assert!(DeployError::Unreachable.english().contains("Could not reach Cloudflare"));
        assert_eq!(DeployError::MissingField("x").status(), None);
    }

    #[test]
    fn the_details_carry_the_project_and_its_address() {
        let details = connection_details(&PagesProject {
            name: "my-site".to_string(),
            subdomain: "my-site.pages.dev".to_string(),
        });
        assert_eq!(details["project"], json!("my-site"));
        assert_eq!(details["subdomain"], json!("my-site.pages.dev"));
    }
}

#[cfg(test)]
mod job_tests {
    use super::*;

    /// The slot is process-wide, so the tests that touch it take turns.
    pub(super) fn serial() -> std::sync::MutexGuard<'static, ()> {
        static M: OnceLock<Mutex<()>> = OnceLock::new();
        M.get_or_init(|| Mutex::new(()))
            .lock()
            .unwrap_or_else(|p| p.into_inner())
    }

    #[test]
    fn a_reset_clears_the_previous_deploy() {
        let _turn = serial();
        {
            let mut g = lock();
            g.reset("cloudflare_pages");
            g.push("info", "working");
            g.finish(Ok("https://x.pages.dev".to_string()));
        }
        lock().reset("worker");
        let s = status();
        assert_eq!(s.provider, "worker");
        assert!(s.running);
        assert!(!s.success);
        assert!(s.logs.is_empty());
        assert_eq!(s.result_url, "");
        assert!(!s.stop_requested);
    }

    #[test]
    fn a_successful_finish_records_the_url_and_says_so() {
        let _turn = serial();
        lock().reset("cloudflare_pages");
        lock().finish(Ok("https://site.pages.dev".to_string()));
        let s = status();
        assert!(!s.running);
        assert!(s.success);
        assert_eq!(s.result_url, "https://site.pages.dev");
        assert!(s.logs.iter().any(|l| l.text.contains("site.pages.dev")));
        // A deploy that returns no URL still says it went through.
        lock().reset("worker");
        lock().finish(Ok(String::new()));
        let s = status();
        assert!(s.success);
        assert!(s.logs.iter().any(|l| l.text.contains("triggered successfully")));
    }

    #[test]
    fn a_failed_finish_keeps_the_reason_and_the_error_stream() {
        let _turn = serial();
        lock().reset("cloudflare_pages");
        lock().finish(Err("Cloudflare refused the request (401).".to_string()));
        let s = status();
        assert!(!s.success);
        assert_eq!(s.error, "Cloudflare refused the request (401).");
        assert!(s
            .logs
            .iter()
            .any(|l| l.stream == "error" && l.text.contains("401")));
    }

    #[test]
    fn the_log_keeps_its_most_recent_lines_and_the_snapshot_caps_what_it_sends() {
        let _turn = serial();
        lock().reset("cloudflare_pages");
        for i in 0..(LOG_CAP + 10) {
            log("info", &format!("line {i}"));
        }
        assert_eq!(lock().logs.len(), LOG_CAP);
        let s = status();
        assert_eq!(s.logs.len(), SNAPSHOT_LINES, "the snapshot is capped");
        assert!(
            s.logs.last().unwrap().text.ends_with(&format!("{}", LOG_CAP + 9)),
            "the newest line survives the cap"
        );
    }

    #[test]
    fn a_stop_is_visible_to_the_step_that_checks_it() {
        let _turn = serial();
        lock().reset("cloudflare_pages");
        assert!(!stop_requested());
        cancel();
        assert!(stop_requested());
        let s = status();
        assert!(s.stop_requested, "the slot carries the flag");
        assert!(!s.running, "a cancelled deploy is not running");
        assert_eq!(s.error, "Cancelled by user");
        assert_eq!(stopped_error(), "Deploy cancelled by user");
        // Clearing the log leaves the flag alone: a stop is not a log entry.
        clear_logs();
        assert!(lock().logs.is_empty());
        assert!(stop_requested());
        // Put the process back the way it was found. The flag is global, so a
        // test that leaves it set makes every later `run()` in this binary
        // answer "Deploy cancelled by user" - a failure with nothing to do
        // with the test that reports it.
        lock().reset("cloudflare_pages");
        assert!(!stop_requested(), "the stop flag does not outlive the test");
    }
}

#[cfg(test)]
mod deployment_tests {
    use super::*;

    #[test]
    fn the_deployment_body_carries_the_branch_as_one_form_field() {
        let body = pages_deployment_body("dev", "BOUNDARY");
        let text = String::from_utf8(body).unwrap();
        assert!(text.starts_with("--BOUNDARY\r\n"), "{text}");
        assert!(
            text.contains("Content-Disposition: form-data; name=\"branch\"\r\n\r\ndev\r\n"),
            "{text}"
        );
        assert!(text.ends_with("\r\n--BOUNDARY--\r\n"), "{text}");
    }

    #[test]
    fn the_deployment_address_is_the_one_cloudflare_documents() {
        let url = deployments_url(" acct ", "site");
        assert!(url.ends_with("/accounts/acct/pages/projects/site/deployments"), "{url}");
        assert!(url.starts_with("https://api.cloudflare.com/client/v4"), "{url}");
    }

    #[test]
    fn a_created_deployment_keeps_its_id_and_url() {
        let d = parse_deployment(
            &json!({ "result": { "id": "dep-1", "url": "https://abc.site.pages.dev" } }),
            "acct",
            "site",
        );
        assert_eq!(d.id, "dep-1");
        assert_eq!(d.url, "https://abc.site.pages.dev");
    }

    #[test]
    fn a_deployment_without_a_url_falls_back_to_the_dashboard_page() {
        let d = parse_deployment(&json!({ "result": { "id": "dep-2" } }), "acct", "site");
        assert_eq!(d.id, "dep-2");
        assert_eq!(d.url, "https://dash.cloudflare.com/acct/pages/view/site");
    }

    #[test]
    fn a_refusal_quotes_cloudflares_own_body() {
        let msg = deployment_refusal(400, "{\"errors\":[{\"message\":\"bad branch\"}]}");
        assert_eq!(msg, "Cloudflare API 400: bad branch", "the message, not the document");

        // A body that is not JSON is the only explanation there is.
        let plain = deployment_refusal(502, "  Bad Gateway  ");
        assert_eq!(plain, "Cloudflare API 502: Bad Gateway");

        // Cloudflare sometimes answers with `message` at the top level.
        let top = deployment_refusal(403, "{\"message\":\"forbidden\"}");
        assert_eq!(top, "Cloudflare API 403: forbidden");
    }
}

#[cfg(test)]
mod trigger_tests {
    use super::*;

    #[test]
    fn a_trigger_refuses_the_same_empty_fields_the_test_does() {
        let err = trigger_pages_deployment("", "acct", "site", "main").unwrap_err();
        assert_eq!(err, DeployError::MissingField("API token"));
        let err = trigger_pages_deployment("t", "acct", "", "main").unwrap_err();
        assert_eq!(err, DeployError::MissingField("Project name"));
    }

    #[test]
    fn a_refused_deployment_keeps_cloudflares_body_in_its_sentence() {
        // The sentence the window shows for a 400: Cloudflare's own words, so
        // the owner sees which field it disliked.
        let refused = DeployError::Refused(deployment_refusal(400, "{\"errors\":[{\"message\":\"no\"}]}"));
        assert!(refused.english().starts_with("Cloudflare API 400: "));
        assert!(refused.english().contains("no"));
        assert_eq!(refused.status(), None);
    }
}

#[cfg(test)]
mod orchestration_tests {
    use super::*;
    // One guard for the whole process-wide deploy slot: the stop flag lives in
    // it, and a test that leaves it set makes the next `run()` answer
    // "Deploy cancelled by user" whatever it was asked to do.
    use super::job_tests::serial;

    fn cfg() -> Value {
        json!({
            "deploy": {
                "cloudflare_pages": {
                    "api_token": "t",
                    "account_id": "acct",
                    "project_name": "site",
                    "branch": "dev"
                }
            }
        })
    }

    #[test]
    fn only_a_single_known_provider_origin_can_be_reviewed() {
        assert!(production_git_remote("git@gitlab.com:group/subgroup/repo.git").is_some());
        assert!(production_git_remote("https://example.test/owner/repo.git").is_none());
        assert!(production_git_remote("https://github.com/owner/repo\nhttps://github.com/other/repo").is_none());
        assert!(production_git_remote("https://account@github.com/owner/repo").is_none());
    }

    #[test]
    fn invalid_target_refuses_before_any_git_or_provider_work() {
        let root = std::path::Path::new("missing-local-fixture");
        assert!(run("unsupported-provider", root, &json!({})).unwrap_err().contains("unsupported-provider"));
        assert!(run("cloudflare_pages", root, &json!({})).unwrap_err().contains("API token"));
        assert!(run("cloudflare_pages", root, &cfg()).unwrap_err().contains("Account ID"));
    }

    #[test]
    fn a_review_binds_the_git_root_branch_and_revision_without_network() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir(root.join("public")).unwrap();
        std::fs::write(root.join("package.json"), "{}").unwrap();
        std::fs::write(root.join("public/osler.config.json"), "{}").unwrap();
        crate::git::run(root, &["init", "-b", "dev"]).unwrap();
        crate::git::run(root, &["remote", "add", "origin", "https://github.com/fixture/repo.git"]).unwrap();
        crate::git::run(root, &["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "fixture"]).unwrap();
        let mut settings = cfg();
        settings["deploy"]["cloudflare_pages"]["account_id"] = json!("00112233445566778899aabbccddeeff");
        let reviewed = review_pages("cloudflare_pages", root, &settings).unwrap();
        assert_eq!(reviewed.branch, "dev");
        assert_eq!(reviewed.origin, "https://github.com/fixture/repo.git");
        assert!(reviewed.revision.len() >= 40);
        settings["deploy"]["cloudflare_pages"]["project_name"] = json!("other-site");
        assert!(run_reviewed(reviewed, &settings).unwrap_err().contains("changed"));
        settings["deploy"]["cloudflare_pages"]["branch"] = json!("different-branch");
        assert!(review_pages("cloudflare_pages", root, &settings).unwrap_err().contains("branch"));
    }

    #[test]
    fn a_config_field_is_read_from_the_provider_block_or_refused_by_name() {
        assert_eq!(config_field(&cfg(), "cloudflare_pages", "project_name"), Some("site".to_string()));
        assert_eq!(config_field(&cfg(), "cloudflare_pages", "branch"), Some("dev".to_string()));
        assert_eq!(config_field(&cfg(), "cloudflare_pages", "missing"), None);
        assert_eq!(config_field(&json!({}), "cloudflare_pages", "api_token"), None);
        // A field that is only spaces is empty, not a value.
        let blank = json!({ "deploy": { "cloudflare_pages": { "api_token": "   " } } });
        assert_eq!(config_field(&blank, "cloudflare_pages", "api_token"), None);
        let err = require_config_field(&blank, "cloudflare_pages", "api_token", "API token")
            .unwrap_err();
        assert_eq!(err, DeployError::MissingField("API token"));
    }

    #[test]
    fn wrangler_is_invoked_through_whichever_launcher_is_installed() {
        assert_eq!(wrangler_args("npx"), Some(vec!["wrangler", "deploy"]));
        assert_eq!(wrangler_args("bunx"), Some(vec!["wrangler", "deploy"]));
        assert_eq!(wrangler_args("wrangler"), Some(vec!["deploy"]));
        assert_eq!(wrangler_args("pnpm"), None);
    }

    #[test]
    fn a_wrangler_failure_quotes_its_last_line_and_its_exit() {
        let msg = wrangler_failure(Some(1), "\nfirst line\nError: no such binding\n");
        assert_eq!(msg, "Wrangler deploy failed (exit 1): Error: no such binding");
        // Nothing on stderr is still a sentence rather than an empty tail.
        let bare = wrangler_failure(None, "   \n");
        assert!(bare.contains("no reason was reported"), "{bare}");
    }

    #[test]
    fn a_project_with_no_worker_folder_has_nothing_to_deploy_and_that_is_not_a_failure() {
        let dir = std::env::temp_dir().join(format!("osler-noworker-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(worker_deploy("t", "acct", &dir).is_ok());
    }

    #[test]
    fn an_unsupported_provider_is_named_rather_than_silently_ignored() {
        // The stop flag is process-wide and `run()` refuses while it is set,
        // so this test takes the same guard as every other test that touches
        // the slot. Without it, a stop test running alongside turns the answer
        // into "Deploy cancelled by user" instead of the provider message, and
        // the suite reds at random for no reason in the code under test.
        let _turn = serial();
        let msg = unsupported_provider_message("vercel");
        assert!(msg.contains("vercel"), "{msg}");
        let root = std::env::temp_dir();
        let err = run("vercel", &root, &cfg()).unwrap_err();
        assert!(err.contains("vercel"), "{err}");
    }
}

#[cfg(test)]
mod config_tests {
    use super::*;

    fn project(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "osler-deploycfg-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("public")).unwrap();
        dir
    }

    #[test]
    fn the_settings_live_outside_the_published_tree() {
        let root = project("paths");
        let path = config_path(&root);
        assert!(path.ends_with(".osler-admin/deploy.json"), "{}", path.display());
        assert!(
            !path.to_string_lossy().contains("/public/"),
            "a token must never sit under public/: {}",
            path.display()
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn settings_round_trip_through_the_sealed_file() {
        let root = project("roundtrip");
        assert_eq!(read_config(&root), json!({}), "nothing saved yet");
        let cfg = json!({
            "deploy": { "cloudflare_pages": { "api_token": "t", "account_id": "acct", "project_name": "site" } }
        });
        write_config(&root, &cfg).unwrap();
        let back = read_config(&root);
        assert_eq!(back["deploy"]["cloudflare_pages"]["project_name"], json!("site"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn legacy_provider_shape_is_read_without_discarding_the_token() {
        let root = project("legacy-provider");
        std::fs::create_dir_all(admin_dir(&root)).unwrap();
        std::fs::write(config_path(&root), r#"{"cloudflare_pages":{"api_token":"fixture","account_id":"id"}}"#).unwrap();
        let cfg = read_config_checked(&root).unwrap();
        assert_eq!(config_field(&cfg, "cloudflare_pages", "api_token"), Some("fixture".to_owned()));
        #[cfg(windows)]
        assert!(!std::fs::read_to_string(config_path(&root)).unwrap().contains("fixture"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn ambiguous_legacy_target_preserves_the_file_and_refuses() {
        let root = project("legacy-conflict");
        std::fs::create_dir_all(admin_dir(&root)).unwrap();
        let body = r#"{"cloudflare_pages":{"project_name":"old"},"deploy":{"cloudflare_pages":{"project_name":"new"}}}"#;
        std::fs::write(config_path(&root), body).unwrap();
        let error = read_config_checked(&root).unwrap_err();
        assert!(error.contains("two different Cloudflare targets"));
        assert_eq!(std::fs::read_to_string(config_path(&root)).unwrap(), body);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn saving_the_settings_keeps_the_sealed_folder_out_of_git_once() {
        let root = project("gitignore");
        let cfg = json!({ "deploy": { "cloudflare_pages": { "api_token": "t" } } });
        write_config(&root, &cfg).unwrap();
        write_config(&root, &cfg).unwrap();
        let text = std::fs::read_to_string(root.join(".gitignore")).unwrap();
        assert_eq!(
            text.matches(".osler-admin/").count(),
            1,
            "the entry is added once: {text:?}"
        );
        // A file that does not end in a newline still gets its own line.
        std::fs::write(root.join(".gitignore"), "node_modules").unwrap();
        write_config(&root, &cfg).unwrap();
        let text = std::fs::read_to_string(root.join(".gitignore")).unwrap();
        assert!(text.contains("node_modules\n.osler-admin/\n"), "{text:?}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_display_fields_fall_back_to_the_instance_config_but_never_for_the_token() {
        let root = project("display");
        std::fs::write(
            root.join("public").join("osler.config.json"),
            json!({
                "deploy": { "cloudflare_pages": { "account_id": "from-instance", "project_name": "site", "api_token": "instance-token" } }
            })
            .to_string(),
        )
        .unwrap();
        let saved = json!({ "deploy": { "cloudflare_pages": { "account_id": "from-settings" } } });
        let fields = display_fields(&root, &saved);
        // The sealed settings win where they have a value...
        assert_eq!(fields["account_id"], json!("from-settings"));
        // ...the instance config fills the rest...
        assert_eq!(fields["project_name"], json!("site"));
        // ...and the token is only ever reported as present or not.
        assert_eq!(fields["token_set"], json!(false));
        assert!(fields.get("api_token").is_none(), "the token never leaves the store");
        let _ = std::fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod script_tests {
    use super::*;

    /// The two npm-script deploys, by the provider name the slot reports.
    #[test]
    fn the_script_plan_names_the_provider_and_its_script() {
        assert_eq!(
            script_plan("cloudflare_pages_cli"),
            Some(("cloudflare_pages_cli", "deploy:pages"))
        );
        assert_eq!(
            script_plan("cloudflare_worker_cli"),
            Some(("cloudflare_worker_cli", "deploy:worker"))
        );
    }

    /// A script name is not a provider name: nothing a screen holds can be
    /// passed through as the thing to run.
    #[test]
    fn a_bare_script_name_is_not_a_provider() {
        for name in ["deploy:pages", "deploy:worker", "npm run deploy:pages", "build", ""] {
            assert!(script_plan(name).is_none(), "{name:?} must not resolve");
        }
    }

    #[test]
    fn an_unknown_provider_is_refused_before_anything_runs() {
        let root = std::env::temp_dir().join("osler-script-unknown");
        let why = start_script_deploy("deploy:pages", &root).unwrap_err();
        assert!(why.contains("Unknown deploy provider"), "{why}");
        assert!(why.contains("deploy:pages"), "{why}");
    }

    /// The refusal names the folder and the script it could not run, so the
    /// window can say which project is missing rather than "deploy failed".
    #[test]
    fn a_folder_without_a_package_json_is_refused_by_name() {
        let root = std::env::temp_dir().join("osler-script-no-package");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let why = start_script_deploy("cloudflare_pages_cli", &root).unwrap_err();
        assert!(why.contains("No project found"), "{why}");
        assert!(why.contains("package.json"), "{why}");
        assert!(why.contains("npm run deploy:pages"), "{why}");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Windows hands npm's arguments to cmd.exe, which reads these as syntax.
    #[test]
    fn the_windows_shell_characters_are_recognised() {
        for bad in ["a&b", "a|b", "a<b", "a>b", "a^b", "a%b", "a\"b", "a\nb", "a\rb"] {
            assert!(shell_metacharacter(bad).is_some(), "{bad:?}");
        }
        for fine in ["deploy:pages", "run", "--silent", "C:/work/site"] {
            assert!(shell_metacharacter(fine).is_none(), "{fine:?}");
        }
    }
}

#[cfg(test)]
mod full_stack_tests {
    use super::*;

    fn plan<'a>(worker_url: Option<&'a str>) -> FullStackPlan<'a> {
        FullStackPlan {
            origin: "https://site.example",
            project: "site",
            worker_name: "site-cloud",
            d1: "site-db",
            r2: "site-content",
            worker_url,
        }
    }

    #[test]
    fn the_script_is_given_each_name_under_its_own_flag() {
        let args = full_stack_args(&plan(None));
        assert_eq!(args[0], "scripts/cloudflare-init.js");
        assert_eq!(
            args[1..],
            [
                "--origin".to_string(),
                "https://site.example".to_string(),
                "--project".to_string(),
                "site".to_string(),
                "--worker-name".to_string(),
                "site-cloud".to_string(),
                "--d1".to_string(),
                "site-db".to_string(),
                "--r2".to_string(),
                "site-content".to_string(),
            ]
        );
    }

    #[test]
    fn an_empty_address_is_left_out_and_a_real_one_is_added() {
        let none = full_stack_args(&plan(Some("   ")));
        assert!(!none.iter().any(|a| a == "--worker-url"), "{none:?}");
        let some = full_stack_args(&plan(Some("https://site.example")));
        assert_eq!(
            some[some.len() - 2..],
            ["--worker-url".to_string(), "https://site.example".to_string()]
        );
    }

    /// The refusal names the folder and the script, so the window can say which
    /// project is missing the script rather than "deploy failed".
    #[test]
    fn a_folder_without_the_script_is_refused_by_name() {
        let root = std::env::temp_dir().join("osler-full-stack-no-script");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let why = start_full_stack_deploy(&root, &plan(None)).unwrap_err();
        assert!(why.contains("No project found"), "{why}");
        assert!(why.contains("cloudflare-init.js"), "{why}");
        let _ = std::fs::remove_dir_all(&root);
    }
}
