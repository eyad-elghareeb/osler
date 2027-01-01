//! Shared Gmail relay deploy and no-side-effect preflight.

use serde_json::{json, Value};
use std::path::Path;
use std::process::Command;

use crate::migrations::last_line;

fn run_captured(
    mut cmd: Command,
    stdin: Option<&str>,
    seconds: u64,
) -> Result<(i32, String), String> {
    crate::proc::run_captured(&mut cmd, stdin, seconds)
}

fn npx_command(args: &[&str], dir: &Path) -> Command {
    crate::proc::platform_command("npx", args, dir)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmailWorkerSetup {
    pub gmail_user: String,
    pub gmail_app_password: String,
    /// Optional — generated internally when omitted, so the frontend never
    /// handles the token.
    pub email_token: Option<String>,
    pub from_name: Option<String>,
    /// Pages origin of the instance app (e.g. https://my-school.pages.dev).
    /// Written as APP_ORIGIN into the main Worker's [vars] — it drives the
    /// password-reset / verify links and gates the admin test endpoint.
    pub app_origin: Option<String>,
    /// Core D1 database name for the email_log migration.
    pub d1_name: Option<String>,
    /// Opt in to the private `[[services]]` EMAIL binding — requires a
    /// Workers Standard (paid) plan; deployment fails on the Free plan with
    /// a service binding declared. Default is the HTTPS relay (already set
    /// via EMAIL_WORKER_URL + EMAIL_WORKER_TOKEN), which works on every plan.
    #[serde(default)]
    pub use_service_binding: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PreflightError {
    BadOrigin,
    MissingRelay,
    MissingMain,
}

/// Check local requirements only. Never starts a command or writes files, and
/// does not ask for credentials. Passing is not a Wrangler or Cloudflare check.
pub fn preflight(root: &Path, origin: &str) -> Result<(), PreflightError> {
    let origin =
        crate::worker_origin::check_origin(origin).map_err(|_| PreflightError::BadOrigin)?;
    let host = origin
        .strip_prefix("https://")
        .ok_or(PreflightError::BadOrigin)?;
    if host.is_empty() || !host.contains('.') || !host.split('.').all(valid_host_label) {
        return Err(PreflightError::BadOrigin);
    }
    if !root.join("cloudflare/email-worker/wrangler.toml").is_file() {
        return Err(PreflightError::MissingRelay);
    }
    if !root.join("cloudflare/worker/wrangler.toml").is_file() {
        return Err(PreflightError::MissingMain);
    }
    Ok(())
}

fn valid_host_label(label: &str) -> bool {
    !label.is_empty()
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn deployed_url(output: &str) -> Option<String> {
    output.split_whitespace().find_map(|token| {
        let url = token.trim_matches([',', ';', '"']);
        let host = url.strip_prefix("https://")?.trim_end_matches('/');
        let prefix = host.strip_suffix(".workers.dev")?;
        prefix
            .split('.')
            .all(valid_host_label)
            .then(|| format!("https://{host}"))
    })
}

/// Deploy using the same path as the Tauri setup flow. A caller must explicitly
/// choose deployment; the preflight never calls this function.
pub fn deploy(root: &Path, setup: EmailWorkerSetup) -> Result<Value, String> {
    // Refuse unusable credentials before a process starts or a secret
    // is written: a sender that is not an address, and a supplied token
    // shorter than the relay's own 16-character floor (it would deploy
    // a relay that refuses every send as "not configured").
    let gmail_user = setup.gmail_user.trim();
    if gmail_user.is_empty()
        || gmail_user.chars().any(|c| c.is_whitespace() || c.is_control())
        || !gmail_user.contains('@')
    {
        return Err("The Gmail address is not an email address.".to_string());
    }
    if let Some(token) = setup.email_token.as_deref() {
        if !token.trim().is_empty() && token.trim().len() < 16 {
            return Err("The EMAIL_TOKEN is shorter than 16 characters; the relay refuses to run with a guessable token. Leave it empty to generate one.".to_string());
        }
    }
    let email_dir = root.join("cloudflare").join("email-worker");
    let main_dir = root.join("cloudflare").join("worker");
    if !email_dir.is_dir() {
        return Err("cloudflare/email-worker not found in this instance. Update the instance to pull in the email relay worker.".to_string());
    }
    if !main_dir.is_dir() {
        return Err("cloudflare/worker not found in this instance.".to_string());
    }
    // 0. Dependencies for the relay worker (skipped when already present).
    if !email_dir.join("node_modules").is_dir() {
        let (code, out) = run_captured(
            crate::proc::platform_command("npm", &["install"], &email_dir),
            None,
            600,
        )?;
        if code != 0 {
            return Err(format!(
                "npm install failed in email-worker: {}",
                last_line(&out)
            ));
        }
    }

    // Shared token: generated here when the frontend doesn't pass one,
    // so the token never transits the UI.
    let email_token = match setup.email_token.as_deref() {
        Some(t) if !t.trim().is_empty() => t.trim().to_string(),
        _ => {
            let (code, out) = run_captured(
                crate::proc::platform_command(
                    "node",
                    &[
                        "-e",
                        "console.log(require('crypto').randomBytes(32).toString('hex'))",
                    ],
                    &root,
                ),
                None,
                30,
            )?;
            if code != 0 {
                return Err(
                    "Could not generate the EMAIL_TOKEN — is Node.js installed?".to_string()
                );
            }
            out.lines().last().unwrap_or("").trim().to_string()
        }
    };

    // 1. Relay secrets.
    let mut secrets: Vec<(String, String)> = vec![
        ("GMAIL_USER".into(), setup.gmail_user.clone()),
        (
            "GMAIL_APP_PASSWORD".into(),
            setup.gmail_app_password.clone(),
        ),
        ("EMAIL_TOKEN".into(), email_token.clone()),
    ];
    if let Some(name) = setup.from_name.as_deref() {
        if !name.trim().is_empty() {
            secrets.push(("FROM_NAME".into(), name.trim().to_string()));
        }
    }
    for (name, value) in &secrets {
        let (code, _) = run_captured(
            npx_command(&["wrangler", "secret", "put", name], &email_dir),
            Some(value),
            120,
        )?;
        if code != 0 {
            return Err(format!(
                "Failed to set {name} on the relay Worker (exit {code})"
            ));
        }
    }

    // 2. Deploy the relay worker and read its public URL.
    let (code, out) = run_captured(npx_command(&["wrangler", "deploy"], &email_dir), None, 300)?;
    if code != 0 {
        return Err(format!("Relay worker deploy failed: {}", last_line(&out)));
    }
    let url = deployed_url(&out).ok_or_else(|| {
        "Deploy succeeded but no workers.dev URL was found in the output".to_string()
    })?;

    // 3. Relay health: it must report itself configured. The endpoint
    // deliberately never returns the sender address (an unauthenticated
    // probe must not hand out a phishing/spam target), so "ok" is the
    // whole contract — this check used to demand a `from` field the
    // relay never sends, and every setup failed here, after the
    // secrets landed and before the main Worker was wired.
    relay_health_ok(&url)?;

    let mut warnings: Vec<String> = Vec::new();

    // 4. Wire the main Worker. Secrets apply live; the private service
    // binding + APP_ORIGIN live in wrangler.toml and need a redeploy.
    // EMAIL_WORKER_URL stays as a fallback for cross-account layouts —
    // the binding takes precedence whenever present.
    for (name, value) in [
        ("EMAIL_WORKER_TOKEN", email_token.clone()),
        ("EMAIL_WORKER_URL", url.clone()),
    ] {
        let (code, _) = run_captured(
            npx_command(&["wrangler", "secret", "put", name], &main_dir),
            Some(value.as_str()),
            120,
        )?;
        if code != 0 {
            return Err(format!(
                "Failed to set {name} on the main Worker (exit {code})"
            ));
        }
    }

    let relay_name = wrangler_name(&email_dir.join("wrangler.toml"))
        .unwrap_or_else(|| "osler-email".to_string());
    // The private service binding is an explicit opt-in: Cloudflare only
    // offers Service Bindings on Workers Standard (paid), so writing the
    // [[services]] block unconditionally breaks Free-plan accounts. The
    // HTTPS relay path (EMAIL_WORKER_URL + EMAIL_WORKER_TOKEN, set above)
    // works on every plan and is the default.
    if setup.use_service_binding {
        match ensure_service_binding(&main_dir, &relay_name) {
            Ok(true) => {}
            Ok(false) => {
                warnings.push("EMAIL service binding already present — left as is".to_string())
            }
            Err(e) => warnings.push(format!(
                "Service binding not written ({e}); relay still reachable over HTTPS"
            )),
        }
    } else {
        warnings.push(
            "HTTPS relay mode (works on all plans) — the private service binding requires Workers Standard and was not written".to_string(),
        );
    }
    match setup.app_origin.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(origin) => {
            if let Err(e) = ensure_app_origin(&main_dir, origin) {
                warnings.push(format!("APP_ORIGIN not written ({e}); reset/verify links need it"));
            }
        }
        None => warnings.push("No app origin supplied — set APP_ORIGIN in the main wrangler.toml so reset/verify links work".to_string()),
    }

    let (code, out) = run_captured(npx_command(&["wrangler", "deploy"], &main_dir), None, 300)?;
    if code != 0 {
        return Err(format!(
            "Main Worker redeploy failed (binding/vars not live): {}",
            last_line(&out)
        ));
    }

    // 5. email_log migration for the admin delivery log. Best-effort:
    // logDelivery wraps its insert in try/catch, so sends work without
    // the table — a failure here warns instead of failing the setup.
    let d1 = setup
        .d1_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("osler-cloud");
    if let Err(e) = crate::migrations::apply(root, d1) {
        warnings.push(format!("D1 migration notice: {}", e.english()));
    }

    Ok(json!({
        "url": url,
        "mode": if setup.use_service_binding { "binding" } else { "https" },
        "warnings": warnings,
    }))
}

/// What /health answers when the relay can actually send: `{"ok":true}`.
/// Anything else — ok false, a missing field, a sender address alone —
/// is not proof the secrets landed.
fn health_is_ok(body: &Value) -> bool {
    body.get("ok").and_then(Value::as_bool) == Some(true)
}

/// GET the relay's /health endpoint and require it to report configured.
/// Proves the deployed relay answers and its secrets landed.
fn relay_health_ok(relay_url: &str) -> Result<(), String> {
    let health_url = format!("{}/health", relay_url.trim_end_matches('/'));
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(20))
        .build();
    let resp = agent
        .get(&health_url)
        .call()
        .map_err(|e| format!("Relay deployed but its /health check failed: {e}"))?;
    if resp.status() < 200 || resp.status() >= 300 {
        return Err(format!(
            "Relay deployed but /health returned HTTP {}",
            resp.status()
        ));
    }
    let body: Value = resp
        .into_json()
        .map_err(|e| format!("Relay /health returned non-JSON: {e}"))?;
    if health_is_ok(&body) {
        Ok(())
    } else {
        Err("Relay is live but reports itself not configured — check the Gmail address, App Password and EMAIL_TOKEN, then retry".to_string())
    }
}

pub fn wrangler_name(toml_path: &Path) -> Option<String> {
    let content = std::fs::read_to_string(toml_path).ok()?;
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("name =") {
            return trimmed
                .split('=')
                .nth(1)
                .map(|v| v.trim().trim_matches('"').trim_matches('\'').to_string())
                .filter(|s| !s.is_empty());
        }
    }
    None
}

/// Ensure the private `EMAIL` service binding exists in the main Worker's
/// wrangler.toml: uncomment the template block when present, else append.
/// Returns true when the file was changed.
fn ensure_service_binding(main_dir: &Path, relay_name: &str) -> Result<bool, String> {
    let path = main_dir.join("wrangler.toml");
    let content =
        std::fs::read_to_string(&path).map_err(|e| format!("cannot read wrangler.toml: {e}"))?;
    if content.lines().any(|l| l.trim() == "binding = \"EMAIL\"") {
        return Ok(false);
    }
    let live = format!("[[services]]\nbinding = \"EMAIL\"\nservice = \"{relay_name}\"");
    let lines: Vec<&str> = content.lines().collect();
    let mut replaced = false;
    let mut out: Vec<String> = Vec::with_capacity(lines.len() + 3);
    let mut i = 0;
    while i < lines.len() {
        if !replaced
            && lines[i].trim() == "# [[services]]"
            && lines
                .get(i + 1)
                .is_some_and(|l| l.trim() == "# binding = \"EMAIL\"")
            && lines
                .get(i + 2)
                .is_some_and(|l| l.trim().starts_with("# service ="))
        {
            for part in live.lines() {
                out.push(part.to_string());
            }
            i += 3;
            replaced = true;
        } else {
            out.push(lines[i].to_string());
            i += 1;
        }
    }
    let mut body = out.join("\n");
    if content.ends_with('\n') {
        body.push('\n');
    }
    if !replaced {
        if !body.ends_with('\n') {
            body.push('\n');
        }
        body.push_str(&format!("\n{live}\n"));
    }
    std::fs::write(&path, body).map_err(|e| format!("cannot write wrangler.toml: {e}"))?;
    Ok(true)
}

/// Ensure `APP_ORIGIN = "<origin>"` exists in the main Worker's [vars]:
/// replace the line (commented template or stale value) when present, else
/// insert after WORKER_URL, else append. Returns true when changed.
fn ensure_app_origin(main_dir: &Path, origin: &str) -> Result<bool, String> {
    if origin.contains('"') || origin.contains('\n') || !origin.contains("://") {
        return Err(format!("refusing to write suspicious origin: {origin}"));
    }
    let path = main_dir.join("wrangler.toml");
    let content =
        std::fs::read_to_string(&path).map_err(|e| format!("cannot read wrangler.toml: {e}"))?;
    let (body, changed) = crate::worker_origin::set_toml_string(&content, "APP_ORIGIN", origin);
    if changed {
        std::fs::write(&path, body).map_err(|e| format!("cannot write wrangler.toml: {e}"))?;
    }
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preflight_reads_both_worker_configs_and_leaves_them_unchanged() {
        let root =
            std::env::temp_dir().join(format!("osler-email-preflight-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let relay = root.join("cloudflare/email-worker/wrangler.toml");
        let main = root.join("cloudflare/worker/wrangler.toml");
        let origin = "https://school.example";
        assert_eq!(
            preflight(&root, "https://school.example/path"),
            Err(PreflightError::BadOrigin)
        );
        assert_eq!(preflight(&root, origin), Err(PreflightError::MissingRelay));
        std::fs::create_dir_all(relay.parent().unwrap()).unwrap();
        std::fs::write(&relay, "name = \"relay\"\n").unwrap();
        assert_eq!(preflight(&root, origin), Err(PreflightError::MissingMain));
        std::fs::create_dir_all(main.parent().unwrap()).unwrap();
        std::fs::write(&main, "name = \"main\"\n").unwrap();
        assert_eq!(preflight(&root, origin), Ok(()));
        assert_eq!(std::fs::read_to_string(&main).unwrap(), "name = \"main\"\n");
        assert_eq!(
            std::fs::read_to_string(&relay).unwrap(),
            "name = \"relay\"\n"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn health_ok_is_the_whole_contract() {
        assert!(health_is_ok(&json!({ "ok": true })));
        assert!(!health_is_ok(&json!({ "ok": false })));
        assert!(!health_is_ok(&json!({})));
        // The sender address alone was the old, never-sent shape.
        assert!(!health_is_ok(&json!({ "from": "school@gmail.com" })));
    }

    #[test]
    fn the_health_target_has_a_workers_dev_hostname() {
        assert_eq!(
            deployed_url("deployed https://relay.example.workers.dev"),
            Some("https://relay.example.workers.dev".into())
        );
        assert_eq!(deployed_url("Docs https://example.com"), None);
    }
}
