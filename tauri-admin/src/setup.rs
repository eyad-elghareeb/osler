// setup.rs — Post-deploy assisted setup commands for the instance generator.
//
// The deployment pipeline (scripts/cloudflare-init.js) provisions D1/R2/
// Worker/Pages, applies migrations, and sets JWT_SECRET. Everything that can
// only happen AFTER the Worker is live lives here:
//   * writing optional Worker secrets (Google OAuth credentials)
//   * promoting the first admin user
//   * verifying the deployment with a health check
//   * the Gmail relay worker A-to-Z (deploy_email_worker: relay deploy +
//     secrets, /health sender check, EMAIL_WORKER_URL + APP_ORIGIN on the
//     main Worker, main redeploy, email_log migration; the private service
//     binding is an explicit opt-in — Workers Standard plans only)
//
// The wizard's "Ready" step drives these so a fresh instance goes from zero
// to fully configured without touching a terminal.

use serde_json::{json, Value};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tauri::State;

use crate::commands::{root_or_err_pub, ProjectRoot};

fn worker_dir(root: &Path) -> PathBuf {
    root.join("cloudflare").join("worker")
}

fn valid_resource_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 63
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
}

/// Generic platform command — npm/npx are .cmd shims on Windows, so those go
/// through cmd /C there (same convention as deploy.rs).
fn platform_command(program: &str, args: &[&str], cwd: &Path) -> Command {
    let mut cmd = if cfg!(target_os = "windows") {
        let mut c = Command::new("cmd");
        c.args(["/C", program]);
        for a in args {
            c.arg(a);
        }
        c
    } else {
        let mut c = Command::new(program);
        c.args(args);
        c
    };
    cmd.current_dir(cwd);
    // A tool installed earlier in this session (winget Node/Git, npm
    // Wrangler) must be reachable here, not only in the prereq check.
    crate::prereq::apply_fresh_path(&mut cmd);
    cmd
}

/// `npx wrangler …` Command — npx is a .cmd shim on Windows, so go through
/// cmd /C there (same convention as deploy.rs).
fn npx_command(args: &[&str], cwd: &Path) -> Command {
    platform_command("npx", args, cwd)
}

/// Spawn with piped stdio (optionally feeding stdin), wait up to `secs`,
/// return (exit_code, combined_output).
fn run_captured(
    mut cmd: Command,
    stdin_data: Option<&str>,
    secs: u64,
) -> Result<(i32, String), String> {
    crate::prereq::apply_fresh_path(&mut cmd);
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(if stdin_data.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
    let mut child = cmd.spawn().map_err(|e| format!("Failed to spawn: {}", e))?;
    if let (Some(mut sin), Some(data)) = (child.stdin.take(), stdin_data) {
        let _ = sin.write_all(data.as_bytes());
        let _ = sin.write_all(b"\n");
    }
    drop(child.stdin.take()); // signal EOF so wrangler doesn't wait for more input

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

/// Thin re-exports so sibling modules can write Worker vars and run Wrangler
/// without duplicating the command conventions (and the PATH refresh) that
/// live in this module.
pub fn worker_dir_pub(root: &Path) -> PathBuf {
    worker_dir(root)
}
pub fn run_captured_pub(cmd: Command, stdin_data: Option<&str>, secs: u64) -> Result<(i32, String), String> {
    run_captured(cmd, stdin_data, secs)
}
pub fn npx_command_pub(args: &[&str], cwd: &Path) -> Command {
    npx_command(args, cwd)
}
pub use set_worker_var as set_worker_var_pub;

/// Write a top-level string var into the Worker configuration, replacing an
/// existing assignment of the same key.
pub fn set_worker_var(root: &Path, key: &str, value: &str) -> Result<(), String> {
    let toml_path = worker_dir(root).join("wrangler.toml");
    let raw = std::fs::read_to_string(&toml_path)
        .map_err(|e| format!("Could not read the Worker configuration: {}", e))?;
    let mut out = String::with_capacity(raw.len() + value.len() + key.len() + 8);
    let mut replaced = false;
    for line in raw.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with(&format!("{} =", key)) && !line.starts_with(char::is_whitespace) {
            out.push_str(&format!("{} = \"{}\"", key, value));
            replaced = true;
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    if !replaced {
        out.push_str(&format!("\n{} = \"{}\"\n", key, value));
    }
    std::fs::write(&toml_path, out)
        .map_err(|e| format!("Could not update the Worker configuration: {}", e))
}

/// Generate a cryptographically random secret via Node's crypto (Node is a
/// hard prerequisite of the toolchain, so no extra Rust dependency).
#[tauri::command]
pub async fn setup_generate_secret() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (code, out) = run_captured(
            {
                let mut c = Command::new("node");
                c.arg("-e")
                    .arg("console.log(require('crypto').randomBytes(32).toString('hex'))");
                c
            },
            None,
            30,
        )?;
        let secret = out.lines().last().unwrap_or("").trim().to_string();
        if code != 0 || secret.is_empty() {
            return Err("Could not generate a secret — is Node.js installed?".to_string());
        }
        Ok(json!({ "secret": secret }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Write Worker secrets (`npx wrangler secret put <name>`) in the bound
/// instance. Values are never logged. Returns per-secret results.
#[tauri::command]
pub async fn setup_write_secrets(
    target_dir: Option<String>,
    secrets: Vec<SecretInput>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = if let Some(td) = target_dir {
        PathBuf::from(td)
    } else {
        root_or_err_pub(&state)?
    };
    let dir = worker_dir(&root);
    if !dir.is_dir() {
        return Err(format!("Worker directory not found: {}", dir.display()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut results = Vec::new();
        for secret in secrets {
            let (code, out) = run_captured(
                npx_command(&["wrangler", "secret", "put", &secret.name], &dir),
                Some(&secret.value),
                120,
            )?;
            results.push(json!({
                "name": secret.name,
                "ok": code == 0,
            }));
            if code != 0 {
                return Err(format!(
                    "Failed to set secret {}: {}",
                    secret.name,
                    out.lines().last().unwrap_or("unknown error")
                ));
            }
        }
        Ok(json!({ "written": results }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Deserialize)]
pub struct SecretInput {
    pub name: String,
    pub value: String,
}

/// Mirrors the Worker's own `validUsername` so a typo is caught in the app with
/// a readable message instead of coming back as "Invalid registration details"
/// from an API call the owner cannot debug.
pub fn valid_username(value: &str) -> bool {
    let len = value.chars().count();
    (3..=32).contains(&len)
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')
}

/// Mirrors the Worker's `validPassword`: 8-200 chars and at least two of
/// lower / upper / digit / symbol. Checked here so the rule is stated while the
/// user is still looking at the form.
pub fn password_problem(password: &str) -> Option<&'static str> {
    let len = password.chars().count();
    if !(8..=200).contains(&len) {
        return Some("use between 8 and 200 characters");
    }
    let classes = [
        password.chars().any(|c| c.is_ascii_lowercase()),
        password.chars().any(|c| c.is_ascii_uppercase()),
        password.chars().any(|c| c.is_ascii_digit()),
        password.chars().any(|c| !c.is_ascii_alphanumeric()),
    ]
    .iter()
    .filter(|present| **present)
    .count();
    if classes < 2 {
        return Some("mix at least two of: lowercase, uppercase, a number, a symbol");
    }
    None
}

pub fn valid_email(value: &str) -> bool {
    value.is_empty()
        || (value.len() <= 254
            && !value.contains(char::is_whitespace)
            && value.split('@').count() == 2
            && value.split('@').nth(1).map_or(false, |host| host.contains('.')))
}

/// Create the instance's first administrator: register a complete account
/// through the Worker's own API, then mark it verified and give it the admin
/// role.
///
/// The account is created exactly the way a student's is — same validation, same
/// server-side password hashing — and only then elevated. Hashing it locally
/// would risk producing a credential the Worker cannot read, and inserting a row
/// directly would skip every invariant the registration path enforces.
/// Verification is stamped because there is no mailbox to verify from: the owner
/// is sitting at the machine that just deployed this instance.
#[tauri::command]
pub async fn setup_create_admin(
    target_dir: Option<String>,
    d1_name: Option<String>,
    worker_url: String,
    origin: String,
    username: String,
    email: String,
    display_name: String,
    password: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = match target_dir {
        Some(td) => PathBuf::from(td),
        None => root_or_err_pub(&state)?,
    };
    let username = username.trim().to_string();
    let email = email.trim().to_string();
    let origin = if origin.trim().is_empty() {
        worker_url.trim().trim_end_matches('/').to_string()
    } else {
        origin.trim().to_string()
    };
    let worker_url = worker_url.trim().trim_end_matches('/').to_string();
    if !valid_username(&username) {
        return Err("Choose a username of 3-32 characters using letters, numbers, dot, dash or underscore.".into());
    }
    if !valid_email(&email) {
        return Err("That email address does not look complete.".into());
    }
    if let Some(problem) = password_problem(&password) {
        return Err(format!("That password cannot be accepted — {} .", problem));
    }
    if worker_url.is_empty() {
        return Err("The Worker address is not known yet. Finish the deployment first.".into());
    }

    // 1) Register through the real API. The Origin header matters: the Worker
    // rejects a request whose origin is not its allow-listed one with a bare
    // 403, which without the header is indistinguishable from a network fault.
    let mut payload = json!({ "username": username, "password": password, "displayName": display_name.trim() });
    if !email.is_empty() {
        payload["email"] = json!(email);
    }
    let resp = ureq::post(&format!("{}/v1/auth/register", worker_url))
        .set("Content-Type", "application/json")
        .set("Origin", &origin)
        .set("User-Agent", "osler-instance-manager")
        .send_string(&payload.to_string());
    let (status, body) = match resp {
        Ok(r) => (r.status(), r.into_string().unwrap_or_default()),
        Err(ureq::Error::Status(code, r)) => (code, r.into_string().unwrap_or_default()),
        Err(e) => return Err(format!("Could not reach the new instance: {}", e)),
    };
    let api_error = |body: &str| -> String {
        serde_json::from_str::<Value>(body)
            .ok()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
            .unwrap_or_else(|| "the instance refused the registration".to_string())
    };
    match status {
        201 => {}
        409 => return Err("That username or email is already in use.".into()),
        400 if body.contains("Verification failed") => {
            return Err("Bot protection is switched on, so the Worker will not accept an account created outside a browser. Turn protection off, create this account, then turn it back on.".into())
        }
        403 => {
            return Err(format!(
                "The instance rejected this request as coming from the wrong address. Expected {}.",
                origin
            ))
        }
        other => return Err(format!("The instance refused the account ({}): {}", other, api_error(&body))),
    }

    // 2) Elevate: verified + admin in one statement.
    let sql = format!(
        "UPDATE users SET email_verified_at = COALESCE(email_verified_at, {ms}), role = 'admin', updated_at = {ms} WHERE username = '{name}' COLLATE NOCASE",
        ms = now_ms(),
        name = username.replace('\'', "''")
    );
    let (code, out) = run_captured(
        npx_command(
            &["wrangler", "d1", "execute", &d1_name.unwrap_or_else(|| "osler-cloud".into()), "--remote", "--command", &sql],
            &worker_dir(&root),
        ),
        None,
        120,
    )?;
    if code != 0 {
        return Err(format!(
            "The account was created, but making it an administrator failed: {}",
            out.lines().last().unwrap_or("unknown error")
        ));
    }

    Ok(json!({
        "username": username,
        "email": if email.is_empty() { Value::Null } else { json!(email) },
        "verified": true,
        "role": "admin",
    }))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The bot-protection site key saved in the instance config, if any.
fn read_turnstile_site_key(root: &Path) -> String {
    std::fs::read_to_string(root.join("public/osler.config.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.pointer("/cloud/turnstileSiteKey").and_then(|k| k.as_str()).map(String::from))
        .unwrap_or_default()
        .trim()
        .to_string()
}

/// Turn a boolean Worker variable on/off in wrangler.toml without disturbing
/// anything else in the file, then deploy so the change takes effect.
///
/// Needed because a secret alone does not enable a feature: the Worker reads
/// `TURNSTILE_ENABLED` as a plain var, so pasting the Turnstile secret while
/// the flag is "false" leaves the Worker ignoring it — while the student app,
/// which keys off the site key in the config, still demands a challenge. The
/// pair has to move together.
pub fn set_worker_flag(root: &Path, key: &str, value: bool) -> Result<bool, String> {
    let toml_path = worker_dir(root).join("wrangler.toml");
    let raw = std::fs::read_to_string(&toml_path)
        .map_err(|e| format!("Could not read the Worker configuration: {}", e))?;
    let wanted = if value { "true" } else { "false" };
    let mut out = String::with_capacity(raw.len());
    let mut changed = false;
    for line in raw.lines() {
        let trimmed = line.trim_start();
        // Only a top-level assignment — an indented one belongs to a nested
        // table and must be left alone.
        if trimmed.starts_with(&format!("{} =", key)) && !line.starts_with(char::is_whitespace) {
            out.push_str(&format!("{} = \"{}\"", key, wanted));
            changed = true;
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    if !changed {
        // Absent rather than false is the common shipped shape; append it to
        // the top level so the owner's file keeps working.
        out.push_str(&format!("\n{} = \"{}\"\n", key, wanted));
    }
    std::fs::write(&toml_path, out)
        .map_err(|e| format!("Could not update the Worker configuration: {}", e))?;
    Ok(changed)
}

/// Enable or disable bot protection end to end: flip the Worker flag, keep the
/// secret in step, and redeploy. Disabling removes the secret too, so a stopped
/// feature leaves nothing behind.
#[tauri::command]
pub async fn setup_set_turnstile(
    target_dir: Option<String>,
    enabled: bool,
    secret: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = match target_dir {
        Some(td) => PathBuf::from(td),
        None => root_or_err_pub(&state)?,
    };
    tauri::async_runtime::spawn_blocking(move || {
        let dir = worker_dir(&root);
        if !dir.is_dir() {
            return Err(format!("Worker directory not found: {}", dir.display()));
        }
        if enabled {
            let secret = secret
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Enter the secret key from Cloudflare to turn protection on.".to_string())?;
            // The Worker verifies the challenge FAIL-CLOSED, and the client only
            // shows the widget when the config carries a site key. Enabling the
            // Worker flag without one therefore locks every user out of an
            // instance that has no way to present a challenge — refuse rather
            // than let that happen behind a "done" message.
            let site_key = read_turnstile_site_key(&root);
            if site_key.is_empty() {
                return Err(
                    "This instance has no bot-protection site key saved, so turning the check on would lock everyone out. Add the site key on the generator's Cloudflare step first, then try again."
                        .into(),
                );
            }
            let (code, out) = run_captured(
                npx_command(
                    &["wrangler", "secret", "put", "TURNSTILE_SECRET_KEY"],
                    &dir,
                ),
                Some(&secret),
                120,
            )?;
            if code != 0 {
                return Err(format!(
                    "Cloudflare rejected the secret: {}",
                    out.lines().last().unwrap_or("unknown error")
                ));
            }
        } else {
            // Already-off is a success, so turning it off twice is harmless.
            let _ = run_captured(
                npx_command(&["wrangler", "secret", "delete", "TURNSTILE_SECRET_KEY", "-y"], &dir),
                None,
                120,
            );
        }
        set_worker_flag(&root, "TURNSTILE_ENABLED", enabled)?;
        // The flag only takes effect on the next deploy.
        let (code, out) = run_captured(npx_command(&["wrangler", "deploy"], &dir), None, 600)?;
        if code != 0 {
            return Err(format!(
                "Protection was saved but the Worker could not be redeployed: {}",
                out.lines().last().unwrap_or("unknown error")
            ));
        }
        Ok(json!({ "enabled": enabled, "deployed": true }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Delete Worker secrets (`npx wrangler secret delete <name> -y`). This is
/// the OFF switch for optional integrations (Google Sign-In, Turnstile):
/// deleting the secret disables the feature server-side without touching
/// any other config. Missing secrets are treated as already-off (ok:true).
#[tauri::command]
pub async fn setup_delete_secrets(
    target_dir: Option<String>,
    names: Vec<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = if let Some(td) = target_dir {
        PathBuf::from(td)
    } else {
        root_or_err_pub(&state)?
    };
    let dir = worker_dir(&root);
    if !dir.is_dir() {
        return Err(format!("Worker directory not found: {}", dir.display()));
    }
    // Allow-list: only optional-integration secrets can be deleted here.
    // Anything else is a likely typo — refuse rather than delete blindly.
    const DELETABLE: &[&str] = &[
        "GOOGLE_CLIENT_ID",
        "GOOGLE_CLIENT_SECRET",
        "TURNSTILE_SECRET_KEY",
        "EMAIL_WORKER_URL",
        "EMAIL_TOKEN",
        "EMAIL_WORKER_TOKEN",
        "RESEND_API_KEY",
        "EMAIL_FROM",
    ];
    for n in &names {
        if !DELETABLE.contains(&n.as_str()) {
            return Err(format!("Refusing to delete non-optional secret: {}", n));
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut results = Vec::new();
        for name in names {
            let (code, out) = run_captured(
                npx_command(&["wrangler", "secret", "delete", &name, "-y"], &dir),
                None,
                120,
            )?;
            let already_gone = out.to_lowercase().contains("not found")
                || out.to_lowercase().contains("does not exist")
                || out.to_lowercase().contains("no such");
            results.push(json!({ "name": name, "ok": code == 0 || already_gone }));
            if code != 0 && !already_gone {
                return Err(format!(
                    "Failed to delete secret {}: {}",
                    name,
                    out.lines().last().unwrap_or("unknown error")
                ));
            }
        }
        Ok(json!({ "deleted": results }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Validate a username for role changes. Shared by promote/demote so both
/// refuse the same injection shapes (quotes, statement chaining, comments).
///
/// It is deliberately the SAME rule as `valid_username`, not a hand-written
/// blocklist. The username reaches a SQL string here, and on Windows it also
/// reaches a `cmd /C` command line, because `npx` is a `.cmd` shim and the
/// wrangler call goes through cmd.exe. There `& | < > ^ % "` are
/// metacharacters even inside quotes, so a blocklist that only refuses `'`,
/// `;` and `--` would still let `bob&calc` through. The Worker already refuses
/// every character outside this class at registration, so no real account is
/// turned away by matching it exactly.
fn valid_admin_username(user: &str) -> bool {
    valid_username(user)
}

/// Promote a registered user to admin in the instance's D1 database.
/// Admin is never granted at registration — this is the assisted equivalent
/// of the manual SQL step in SELF-HOSTING.md §4 step 8.
#[tauri::command]
pub async fn setup_promote_admin(
    target_dir: Option<String>,
    d1_name: Option<String>,
    username: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    set_user_role(target_dir, d1_name, username, "admin", state).await
}

/// Demote an admin back to a regular user. The symmetric off-switch for
/// promotion — the account keeps its data, it just loses admin rights.
#[tauri::command]
pub async fn setup_demote_admin(
    target_dir: Option<String>,
    d1_name: Option<String>,
    username: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    set_user_role(target_dir, d1_name, username, "student", state).await
}

async fn set_user_role(
    target_dir: Option<String>,
    d1_name: Option<String>,
    username: String,
    role: &'static str,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = if let Some(td) = target_dir {
        PathBuf::from(td)
    } else {
        root_or_err_pub(&state)?
    };
    let dir = worker_dir(&root);
    if !dir.is_dir() {
        return Err(format!("Worker directory not found: {}", dir.display()));
    }
    let user = username.trim().to_string();
    if !valid_admin_username(&user) {
        return Err(
            "Invalid username: use 3–32 letters, digits, dots, dashes or underscores (the same rule the instance uses at registration)."
                .to_string(),
        );
    }
    let db = d1_name.unwrap_or_else(|| "osler-cloud".to_string());
    if !valid_resource_name(&db) {
        return Err("Invalid D1 database name".to_string());
    }
    let action = if role == "admin" { "promote" } else { "demote" };
    let sql = format!(
        "UPDATE users SET role = '{role}' WHERE username = '{}' COLLATE NOCASE RETURNING username;",
        user.replace('\'', "''")
    );
    tauri::async_runtime::spawn_blocking(move || {
        let (code, out) = run_captured(
            npx_command(
                &["wrangler", "d1", "execute", &db, "--remote", "--command", &sql],
                &dir,
            ),
            None,
            120,
        )?;
        if code != 0 {
            return Err(format!(
                "Failed to {action} admin: {}",
                out.lines().last().unwrap_or("unknown error")
            ));
        }
        if !out.to_ascii_lowercase().contains(&user.to_ascii_lowercase()) {
            return Err(format!(
                "No registered user named '{}' was found. Register that username in the instance, then try again.",
                user
            ));
        }
        Ok(json!({ "updated": true, "username": user, "role": role }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// List the instance's admin accounts (username + email) from D1.
/// Powers the Administrators card so owners can see who controls the
/// instance before promoting or demoting anyone.
#[tauri::command]
pub async fn setup_list_admins(
    target_dir: Option<String>,
    d1_name: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = if let Some(td) = target_dir {
        PathBuf::from(td)
    } else {
        root_or_err_pub(&state)?
    };
    let dir = worker_dir(&root);
    if !dir.is_dir() {
        return Err(format!("Worker directory not found: {}", dir.display()));
    }
    let db = d1_name.unwrap_or_else(|| "osler-cloud".to_string());
    if !valid_resource_name(&db) {
        return Err("Invalid D1 database name".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (code, out) = run_captured(
            npx_command(
                &[
                    "wrangler", "d1", "execute", &db, "--remote", "--json",
                    "--command", "SELECT username, email FROM users WHERE role = 'admin' ORDER BY username;",
                ],
                &dir,
            ),
            None,
            120,
        )?;
        if code != 0 {
            return Err(format!(
                "Failed to list admins: {}",
                out.lines().last().unwrap_or("unknown error")
            ));
        }
        // Wrangler prints a JSON array of per-statement results; the rows
        // live in the first `results` array. Anything unparseable surfaces
        // as an error rather than a silent empty list — an empty admin set
        // and a failed query must never look the same.
        let parsed: Value = serde_json::from_str(&out)
            .map_err(|_| "Could not parse the admin list — is this D1 database migrated?".to_string())?;
        let rows = parsed
            .as_array()
            .and_then(|arr| arr.first())
            .and_then(|first| first.get("results"))
            .and_then(|r| r.as_array())
            .cloned()
            .unwrap_or_default();
        let admins: Vec<Value> = rows
            .iter()
            .map(|r| {
                json!({
                    "username": r.get("username").and_then(|v| v.as_str()).unwrap_or(""),
                    "email": r.get("email").and_then(|v| v.as_str()).unwrap_or(""),
                })
            })
            .collect();
        Ok(json!({ "admins": admins }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Apply all pending main D1 migrations for an existing instance.
#[tauri::command]
pub async fn setup_apply_d1_migrations(
    target_dir: Option<String>,
    d1_name: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    if !valid_resource_name(&d1_name) {
        return Err("Invalid D1 database name".to_string());
    }
    let root = if let Some(td) = target_dir {
        PathBuf::from(td)
    } else {
        root_or_err_pub(&state)?
    };
    let dir = worker_dir(&root);
    if !dir.is_dir() {
        return Err(format!("Worker directory not found: {}", dir.display()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (code, out) = run_captured(
            npx_command(
                &[
                    "wrangler",
                    "d1",
                    "migrations",
                    "apply",
                    &d1_name,
                    "--remote",
                ],
                &dir,
            ),
            None,
            180,
        )?;
        if code != 0 {
            return Err(format!(
                "Failed to apply D1 migrations: {}",
                last_line(&out)
            ));
        }
        Ok(json!({ "applied": true, "database": d1_name }))
    })
    .await
    .map_err(|e| e.to_string())?
}

// ── Exams database (exam mode: dedicated D1, deliberately no core fallback) ──

struct ExamsBinding {
    present: bool,
    database_name: Option<String>,
    id: Option<String>,
}

/// Parse the EXAMS_DB `[[d1_databases]]` block out of wrangler.toml. The
/// block ends at the next uncommented table header (commented shard blocks
/// are skipped over).
fn exams_binding(toml: &str) -> ExamsBinding {
    let mut state = ExamsBinding { present: false, database_name: None, id: None };
    for line in toml.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            if state.present {
                break; // next real table; the exams block is over
            }
            continue;
        }
        if !state.present && trimmed.starts_with("binding = ") && trimmed.contains("EXAMS_DB") {
            state.present = true;
        } else if state.present && trimmed.starts_with("database_name = ") {
            state.database_name = Some(trimmed.trim_start_matches("database_name = ").trim_matches('"').to_string());
        } else if state.present && trimmed.starts_with("database_id = ") {
            let id = trimmed.trim_start_matches("database_id = ").trim_matches('"').to_string();
            state.id = (!id.is_empty() && !id.contains("REPLACE_")).then_some(id);
        }
    }
    state
}

/// Wrangler prints database ids in prose or as JSON; both carry a UUID.
/// Hand-rolled — the crate has no regex dependency, and this is a fixed shape.
fn parse_d1_id(out: &str) -> Option<String> {
    let ok = |six: &[u8]| six.iter().all(|b| b.is_ascii_alphanumeric());
    let bytes = out.as_bytes();
    if bytes.len() < 36 {
        return None;
    }
    for win in bytes.windows(36) {
        if win[8] == b'-' && win[13] == b'-' && win[18] == b'-' && win[23] == b'-' {
            if ok(&win[0..8]) && ok(&win[9..13]) && ok(&win[14..18]) && ok(&win[19..23]) && ok(&win[24..36]) {
                if let Ok(id) = String::from_utf8(win.to_vec()) {
                    return Some(id);
                }
            }
        }
    }
    None
}

/// Locate a database's uuid in `wrangler d1 list` output (JSON array, or a
/// prose fallback). Name first, uuid second is the JSON order; the reverse
/// covers the tabulated form.
fn d1_id_for(list: &str, name: &str) -> Option<String> {
    if let Ok(v) = serde_json::from_str::<Value>(list) {
        for row in v.as_array().unwrap_or(&vec![]) {
            if row.get("name").and_then(Value::as_str) == Some(name) {
                return row.get("uuid").and_then(Value::as_str).map(str::to_string);
            }
        }
    }
    if let Some(idx) = list.find(name) {
        let around = &list[idx.saturating_sub(80)..(idx + name.len() + 200).min(list.len())];
        return parse_d1_id(around);
    }
    None
}

/// Core D1 name — the first active `database_name` in the file. Used to
/// derive the sibling exams name for instances whose toml pre-dates exam
/// mode, matching the generator's own derivation in config.rs.
fn core_d1_name(toml: &str) -> String {
    for line in toml.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('#') || trimmed.starts_with('[') {
            continue;
        }
        if let Some(v) = trimmed.strip_prefix("database_name = ") {
            let name = v.trim_matches('"').trim();
            if !name.is_empty() {
                return name.to_string();
            }
        }
    }
    "osler-cloud".to_string()
}

/// Write the real database id into the EXAMS_DB block, replacing a
/// placeholder assignment or inserting the line at the end of the block
/// when it carries no id at all. Everything outside the exams block is
/// preserved byte-for-byte.
fn set_exams_database_id(toml: &str, id: &str) -> Result<String, String> {
    let mut seen = false;
    let mut replaced = false;
    let mut out: Vec<String> = Vec::new();
    for line in toml.lines() {
        let trimmed = line.trim_start();
        let is_table = trimmed.starts_with('[') && !trimmed.starts_with("# [");
        if !seen && trimmed.starts_with("binding = ") && trimmed.contains("EXAMS_DB") {
            seen = true;
        } else if seen && is_table {
            if !replaced {
                out.push(format!("database_id = \"{id}\""));
                replaced = true;
            }
            seen = false;
        }
        if seen && !replaced && trimmed.starts_with("database_id = ") {
            out.push(format!("database_id = \"{id}\""));
            replaced = true;
            continue;
        }
        out.push(line.to_string());
    }
    if !seen && !replaced {
        return Err("No EXAMS_DB binding found in the Worker configuration.".to_string());
    }
    if seen && !replaced {
        out.push(format!("database_id = \"{id}\""));
    }
    let mut body = out.join("\n");
    if toml.ends_with('\n') {
        body.push('\n');
    }
    Ok(body)
}

const EXAMS_PLACEHOLDER_DB_ID: &str = "REPLACE_WITH_EXAMS_D1_DATABASE_ID";

fn provision_exams_db_sync(root: &Path) -> Result<Value, String> {
    let toml_path = worker_dir(root).join("wrangler.toml");
    if !toml_path.is_file() {
        return Err(format!("Worker configuration not found: {}", toml_path.display()));
    }
    let raw = std::fs::read_to_string(&toml_path)
        .map_err(|e| format!("Could not read the Worker configuration: {}", e))?;
    let dir = worker_dir(root);

    // 1. The binding itself. Instances whose toml pre-dates exam mode get
    //    the canonical block appended; its name derives from the core D1
    //    name exactly like the Instance Generator's (crate::config::exams_db_name).
    let mut raw = raw;
    let mut block_injected = false;
    let mut binding = exams_binding(&raw);
    if !binding.present {
        raw.push_str(&format!(
            "\n# ── Dedicated exams database (REQUIRED for exam mode) ──\n\
             # Exams, attempts and per-question stats live in their OWN database.\
             \n# Added by the Osler Instance Manager. Without this binding every\
             \n# /v1/exams* route answers 503 exams_not_configured.\
             \n[[d1_databases]]\nbinding = \"EXAMS_DB\"\ndatabase_name = \"{}\"\ndatabase_id = \"{}\"\nmigrations_dir = \"migrations-exams\"\n",
            crate::config::exams_db_name(&core_d1_name(&raw)),
            EXAMS_PLACEHOLDER_DB_ID,
        ));
        binding = exams_binding(&raw);
        block_injected = true;
    }
    let Some(database_name) = binding.database_name.clone() else {
        return Err("The EXAMS_DB binding block is unreadable (no database_name).".to_string());
    };
    if !valid_resource_name(&database_name) {
        return Err(format!("\"{}\" is not a valid D1 database name.", database_name));
    }

    // 2. A real database id — create the DB, or reuse one already in the account.
    let mut id = binding.id;
    let mut created = false;
    if id.is_none() {
        let (code, out) = run_captured(
            npx_command(&["wrangler", "d1", "create", &database_name], &dir),
            None,
            120,
        )?;
        if code == 0 {
            if let Some(found) = parse_d1_id(&out) {
                id = Some(found);
                created = true;
            }
        }
        if id.is_none() {
            // The name may already exist in this account (or the create ran
            // into a transient failure): look the name up before giving up.
            let (_, list) = run_captured(npx_command(&["wrangler", "d1", "list"], &dir), None, 60)?;
            id = d1_id_for(&list, &database_name);
        }
        if id.is_none() {
            return Err(format!(
                "Could not create or find the D1 database \"{}\": {}",
                database_name,
                last_line(&out)
            ));
        }
    }
    let id = id.unwrap_or_default();

    // 3. Record the id — scoped to the exams block, never the core one.
    let toml = if block_injected {
        raw.replace(EXAMS_PLACEHOLDER_DB_ID, &id)
    } else {
        set_exams_database_id(&raw, &id)?
    };
    std::fs::write(&toml_path, toml)
        .map_err(|e| format!("Could not update the Worker configuration: {}", e))?;
    Ok(json!({
        "blockInjected": block_injected,
        "created": created,
        "databaseName": database_name,
        "databaseId": id,
    }))
}

/// Status of the exams database binding for the Cloud services card.
#[tauri::command]
pub async fn setup_exams_status(
    target_dir: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = match target_dir {
        Some(td) => PathBuf::from(td),
        None => root_or_err_pub(&state)?,
    };
    let toml_path = worker_dir(&root).join("wrangler.toml");
    let raw = std::fs::read_to_string(&toml_path)
        .map_err(|e| format!("Could not read the Worker configuration: {}", e))?;
    let binding = exams_binding(&raw);
    Ok(json!({
        "bindingPresent": binding.present,
        "databaseName": binding.database_name,
        "idConfigured": binding.id.is_some(),
    }))
}

/// Create (or adopt) the instance's own exams D1 database and record its id
/// in wrangler.toml. Safe to re-run: an existing binding and id are kept.
#[tauri::command]
pub async fn setup_provision_exams_db(
    target_dir: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = match target_dir {
        Some(td) => PathBuf::from(td),
        None => root_or_err_pub(&state)?,
    };
    tauri::async_runtime::spawn_blocking(move || provision_exams_db_sync(&root))
        .await
        .map_err(|e| e.to_string())?
}

/// Apply the dedicated migrations-exams/ directory to the instance's exams
/// database. Requires setup_provision_exams_db to have written the id.
#[tauri::command]
pub async fn setup_apply_exams_migrations(
    target_dir: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = match target_dir {
        Some(td) => PathBuf::from(td),
        None => root_or_err_pub(&state)?,
    };
    let dir = worker_dir(&root);
    if !dir.is_dir() {
        return Err(format!("Worker directory not found: {}", dir.display()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let toml_path = dir.join("wrangler.toml");
        let raw = std::fs::read_to_string(&toml_path)
            .map_err(|e| format!("Could not read the Worker configuration: {}", e))?;
        let binding = exams_binding(&raw);
        if !binding.present {
            return Err(
                "No EXAMS_DB binding in the Worker configuration — provision the exams database first.".to_string(),
            );
        }
        if binding.id.is_none() {
            return Err("The exams database has no id yet — provision it first.".to_string());
        }
        let Some(name) = binding.database_name.clone() else {
            return Err("The EXAMS_DB binding block is unreadable (no database_name).".to_string());
        };
        if !valid_resource_name(&name) {
            return Err(format!("\"{}\" is not a valid D1 database name.", name));
        }
        let (code, out) = run_captured(
            npx_command(&["wrangler", "d1", "migrations", "apply", &name, "--remote"], &dir),
            None,
            300,
        )?;
        if code != 0 {
            return Err(format!("Failed to apply exams migrations: {}", last_line(&out)));
        }
        Ok(json!({ "applied": true, "database": name }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Health check against the deployed Worker (`GET /v1/health`). The Tauri
/// webview CSP blocks cross-origin fetches, so this runs on the Rust side.
#[tauri::command]
pub async fn setup_check_health(worker_url: String) -> Result<Value, String> {
    let url = worker_url.trim().trim_end_matches('/').to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let agent = ureq::AgentBuilder::new().timeout_read(Duration::from_secs(8)).timeout(Duration::from_secs(10)).build();
        let res = agent
            .get(&format!("{}/v1/health", url))
            .call()
            .map_err(|e| format!("Health check failed: {}", e))?;
        let status = res.status();
        let body = res.into_string().unwrap_or_default();
        let ok = status == 200 && body.contains("\"ok\":true");
        Ok(json!({ "ok": ok, "status": status, "body": body.chars().take(300).collect::<String>() }))
    })
    .await
    .map_err(|e| e.to_string())?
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

/// Inputs for deploying the AI worker (cloudflare/ai-worker). Nothing here is
/// a provider key: those are set from the admin panel afterwards and never
/// transit the setup wizard.
#[derive(Debug, serde::Deserialize)]
pub struct AiWorkerSetup {
    /// Shared secret between the main Worker and the AI worker. Generated
    /// internally when omitted, so the frontend never handles it.
    pub worker_token: Option<String>,
    /// Optional Cloudflare API token for an authenticated AI Gateway. Left
    /// empty for a direct-to-provider instance, which is the default.
    pub gateway_token: Option<String>,
    /// Write the private `AI_SERVICE` binding and redeploy the main Worker.
    /// Defaults to true: unlike the email relay there is deliberately no
    /// public fallback, so without the binding the AI routes answer 503.
    #[serde(default = "default_true")]
    pub use_service_binding: bool,
}

fn default_true() -> bool {
    true
}

#[cfg(test)]
mod tests {
    use super::EmailWorkerSetup;
    use super::{password_problem, valid_admin_username, valid_email, valid_username};
    use super::{core_d1_name, d1_id_for, exams_binding, parse_d1_id, set_exams_database_id};
    use serde_json::json;

    /// The app validates locally so the owner reads a rule, not an opaque 400.
    /// These assertions mirror the Worker's own validators — if the Worker
    /// changes them, these fail and point at the drift instead of letting the
    /// two disagree silently.
    #[test]
    fn username_rules_match_the_worker() {
        for good in ["admin", "dr.house", "a_b-c.d", "Abc123"] {
            assert!(valid_username(good), "{} should be accepted", good);
        }
        for bad in ["ab", "", "with space", "üser", "a@b", &"x".repeat(33)] {
            assert!(!valid_username(bad), "{} should be rejected", bad);
        }
    }

    #[test]
    fn admin_role_changes_refuse_shell_metacharacters_too() {
        // The username lands in a `cmd /C` command line on Windows (npx is a
        // .cmd shim), where these are metacharacters even inside quotes.
        // (`bob--` is NOT here: `-` is inside the worker's username charset,
        // and the rule is deliberate parity with it - see valid_admin_username.)
        for bad in [
            "bob&calc",
            "bob|calc",
            "bob>out.txt",
            "bob^calc",
            "bob%PATH%",
            "bob\"x",
            "bob' OR 1=1",
            "bob; DROP TABLE users",
            "with space",
            "ab",
            "",
        ] {
            assert!(!valid_admin_username(bad), "{:?} must be rejected", bad);
        }
        for good in ["admin", "dr.house", "a_b-c.d", "Abc123"] {
            assert!(valid_admin_username(good), "{} should be accepted", good);
        }
    }

    #[test]
    fn password_rules_match_the_worker() {
        assert!(password_problem("Str0ng!pass").is_none());
        // lower + digit = two classes, accepted.
        assert!(password_problem("passw0rd").is_none());
        // One class only — the Worker requires at least two.
        assert!(password_problem("password").is_some(), "lowercase only");
        assert!(password_problem("lowercaseonly").is_some(), "lowercase only");
        assert!(password_problem("1234567").is_some(), "digits only");
        assert!(password_problem("short1").is_some(), "under 8");
        assert!(password_problem(&"a1!".repeat(80)).is_some(), "over 200");
    }

    #[test]
    fn email_rules_match_the_worker_and_allow_omitting_it() {
        assert!(valid_email(""), "an omitted address is valid");
        assert!(valid_email("a@b.co"));
        assert!(!valid_email("nope"));
        assert!(!valid_email("a@b"));
        assert!(!valid_email("a b@c.co"));
        assert!(!valid_email("a@b@c.co"));
    }

    #[test]
    fn email_setup_accepts_frontend_camel_case_fields() {
        let setup: EmailWorkerSetup = serde_json::from_value(json!({
            "gmailUser": "admin@example.com",
            "gmailAppPassword": "abcd efgh ijkl mnop",
            "fromName": "Osler",
            "appOrigin": "https://school.pages.dev",
            "d1Name": "school-db",
            "useServiceBinding": false
        }))
        .expect("frontend email setup payload should deserialize");

        assert_eq!(setup.gmail_user, "admin@example.com");
        assert_eq!(setup.d1_name.as_deref(), Some("school-db"));
    }

    const SAMPLE_TOML: &str = "\
[[d1_databases]]
binding = \"DB\"
database_name = \"school-db\"
database_id = \"11111111-1111-1111-1111-111111111111\"

# ── Dedicated exams database (REQUIRED for exam mode) ──
[[d1_databases]]
binding = \"EXAMS_DB\"
database_name = \"school-db-exams\"
database_id = \"22222222-2222-2222-2222-222222222222\"
migrations_dir = \"migrations-exams\"

# [[d1_databases]]
# binding = \"DB_SYNC_1\"
# database_name = \"osler-sync-1\"

[[r2_buckets]]
binding = \"CONTENT\"
bucket_name = \"school-content\"
";

    #[test]
    fn exams_binding_reads_only_the_exams_block() {
        let b = exams_binding(SAMPLE_TOML);
        assert!(b.present);
        assert_eq!(b.database_name.as_deref(), Some("school-db-exams"));
        assert_eq!(b.id.as_deref(), Some("22222222-2222-2222-2222-222222222222"));
        // A commented shard binding below the block must not leak in, and the
        // core database's name/id must not be attributed to exams either.
        assert_ne!(b.database_name.as_deref(), Some("osler-sync-1"));
    }

    #[test]
    fn exams_binding_reports_absent_and_unconfigured_blocks() {
        assert!(!exams_binding("name = \"school\"\n[[r2_buckets]]\nbinding = \"CONTENT\"\n").present);
        let bare_toml = SAMPLE_TOML.replace(
            "database_id = \"22222222-2222-2222-2222-222222222222\"",
            "database_id = \"REPLACE_WITH_EXAMS_D1_DATABASE_ID\"",
        );
        let bare = exams_binding(&bare_toml);
        assert!(bare.present);
        assert!(!bare.id.is_some(), "the placeholder must not read as configured");
    }

    #[test]
    fn core_d1_name_skips_comments_and_tables() {
        assert_eq!(core_d1_name(SAMPLE_TOML), "school-db");
        assert_eq!(core_d1_name("# database_name = \"nope\"\n"), "osler-cloud");
    }

    #[test]
    fn set_exams_database_id_touches_only_the_exams_block() {
        let id = "33333333-3333-3333-3333-333333333333";
        let placeholder_toml = SAMPLE_TOML.replace(
            "database_id = \"22222222-2222-2222-2222-222222222222\"",
            "database_id = \"REPLACE_WITH_EXAMS_D1_DATABASE_ID\"",
        );
        let patched = set_exams_database_id(&placeholder_toml, id)
            .unwrap();
        assert!(patched.contains(&format!("database_id = \"{id}\"")));
        assert!(patched.contains("database_id = \"11111111-1111-1111-1111-111111111111\""), "core id preserved");
        assert!(patched.contains("migrations_dir = \"migrations-exams\""));

        // A block with no id line at all gets one inserted at its end.
        let no_id = SAMPLE_TOML.lines()
            .filter(|l| !l.contains("22222222-2222-2222-2222-222222222222"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            set_exams_database_id(&no_id, id)
                .unwrap()
                .contains(&format!("database_id = \"{id}\""))
        );

        // The core-only toml has nothing to patch — it is refused loudly.
        assert!(set_exams_database_id("binding = \"DB\"\n", id).is_err());
    }

    #[test]
    fn d1_creation_output_yields_the_database_id() {
        assert_eq!(parse_d1_id("no database id in this text"), None);
        let good = "wrangler d1 create school-db-exams\n\ndatabase_id = \"fc97bfab-3a19-44d6-b6cb-79caa739e65b\"";
        assert_eq!(parse_d1_id(good), Some("fc97bfab-3a19-44d6-b6cb-79caa739e65b".to_string()), "actual: {:?}", parse_d1_id(good));

        let list = "[{\"name\":\"osler-cloud\",\"uuid\":\"11111111-1111-1111-1111-111111111111\"},{\"name\":\"school-db-exams\",\"uuid\":\"22222222-2222-2222-2222-222222222222\"}]";
        assert_eq!(
            d1_id_for(list, "school-db-exams").as_deref(),
            Some("22222222-2222-2222-2222-222222222222")
        );
        assert!(d1_id_for(list, "unknown-db").is_none());
    }
}

/// Deploy the standalone Gmail relay worker (cloudflare/email-worker) inside
/// a generated instance and wire it to that instance's main Worker, A to Z:
///   1. writes GMAIL_USER / GMAIL_APP_PASSWORD / EMAIL_TOKEN (+ FROM_NAME)
///      as relay secrets
///   2. runs `npx wrangler deploy` in cloudflare/email-worker, parses the
///      workers.dev URL from the output, and verifies /health reports the
///      configured sender (fail fast on a wrong address / bad App Password)
///   3. wires the main Worker: EMAIL_WORKER_TOKEN (+ URL fallback) secrets
///      and APP_ORIGIN in its wrangler.toml, then redeploys so they take
///      effect; the private [[services]] EMAIL binding is written only when
///      the caller opts in (Workers Standard plans only)
///   4. applies the email_log D1 migration for the admin delivery log
/// Secret values are piped over stdin and never logged. The migration is
/// best-effort (sends work without it) and surfaces as a warning instead of
/// failing the whole setup.
#[tauri::command]
pub async fn deploy_email_worker(
    target_dir: Option<String>,
    setup: EmailWorkerSetup,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = if let Some(td) = target_dir {
        PathBuf::from(td)
    } else {
        root_or_err_pub(&state)?
    };
    let email_dir = root.join("cloudflare").join("email-worker");
    let main_dir = root.join("cloudflare").join("worker");
    if !email_dir.is_dir() {
        return Err("cloudflare/email-worker not found in this instance — update the instance to pull in the email relay worker".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        // 0. Dependencies for the relay worker (skipped when already present).
        if !email_dir.join("node_modules").is_dir() {
            let (code, out) = run_captured(platform_command("npm", &["install"], &email_dir), None, 600)?;
            if code != 0 {
                return Err(format!("npm install failed in email-worker: {}", last_line(&out)));
            }
        }

        // Shared token: generated here when the frontend doesn't pass one,
        // so the token never transits the UI.
        let email_token = match setup.email_token.as_deref() {
            Some(t) if !t.trim().is_empty() => t.trim().to_string(),
            _ => {
                let (code, out) = run_captured(
                    platform_command("node", &["-e", "console.log(require('crypto').randomBytes(32).toString('hex'))"], &root),
                    None,
                    30,
                )?;
                if code != 0 {
                    return Err("Could not generate the EMAIL_TOKEN — is Node.js installed?".to_string());
                }
                out.lines().last().unwrap_or("").trim().to_string()
            }
        };

        // 1. Relay secrets.
        let mut secrets: Vec<(String, String)> = vec![
            ("GMAIL_USER".into(), setup.gmail_user.clone()),
            ("GMAIL_APP_PASSWORD".into(), setup.gmail_app_password.clone()),
            ("EMAIL_TOKEN".into(), email_token.clone()),
        ];
        if let Some(name) = setup.from_name.as_deref() {
            if !name.trim().is_empty() {
                secrets.push(("FROM_NAME".into(), name.trim().to_string()));
            }
        }
        for (name, value) in &secrets {
            let (code, out) = run_captured(
                npx_command(&["wrangler", "secret", "put", name], &email_dir),
                Some(value),
                120,
            )?;
            if code != 0 {
                return Err(format!("Failed to set {name}: {}", last_line(&out)));
            }
        }

        // 2. Deploy the relay worker and read its public URL.
        let (code, out) = run_captured(npx_command(&["wrangler", "deploy"], &email_dir), None, 300)?;
        if code != 0 {
            return Err(format!("Relay worker deploy failed: {}", last_line(&out)));
        }
        let url = out
            .split_whitespace()
            .find(|token| token.starts_with("https://") && token.contains(".workers.dev"))
            .map(|token| token.trim_matches(|c: char| ",;\"".contains(c)).to_string())
            .ok_or_else(|| "Deploy succeeded but no workers.dev URL was found in the output".to_string())?;

        // 3. Relay health: it must report our sender address. A mismatch
        // means the secrets didn't land (or a typo in the Gmail address) —
        // fail fast instead of wiring a dead relay.
        let relay_sender = relay_health_sender(&url)?;
        if relay_sender.to_lowercase() != setup.gmail_user.trim().to_lowercase() {
            return Err(format!(
                "Relay is live but reports sender '{}' instead of '{}' — check the Gmail address and App Password, then retry",
                relay_sender,
                setup.gmail_user.trim()
            ));
        }

        let mut warnings: Vec<String> = Vec::new();

        // 4. Wire the main Worker. Secrets apply live; the private service
        // binding + APP_ORIGIN live in wrangler.toml and need a redeploy.
        // EMAIL_WORKER_URL stays as a fallback for cross-account layouts —
        // the binding takes precedence whenever present.
        for (name, value) in [("EMAIL_WORKER_TOKEN", email_token.clone()), ("EMAIL_WORKER_URL", url.clone())] {
            let (code, out) = run_captured(
                npx_command(&["wrangler", "secret", "put", name], &main_dir),
                Some(value.as_str()),
                120,
            )?;
            if code != 0 {
                return Err(format!("Failed to set {name} on the main Worker: {}", last_line(&out)));
            }
        }

        let relay_name = wrangler_name(&email_dir.join("wrangler.toml")).unwrap_or_else(|| "osler-email".to_string());
        // The private service binding is an explicit opt-in: Cloudflare only
        // offers Service Bindings on Workers Standard (paid), so writing the
        // [[services]] block unconditionally breaks Free-plan accounts. The
        // HTTPS relay path (EMAIL_WORKER_URL + EMAIL_WORKER_TOKEN, set above)
        // works on every plan and is the default.
        if setup.use_service_binding {
            match ensure_service_binding(&main_dir, &relay_name) {
                Ok(true) => {}
                Ok(false) => warnings.push("EMAIL service binding already present — left as is".to_string()),
                Err(e) => warnings.push(format!("Service binding not written ({e}); relay still reachable over HTTPS")),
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
            return Err(format!("Main Worker redeploy failed (binding/vars not live): {}", last_line(&out)));
        }

        // 5. email_log migration for the admin delivery log. Best-effort:
        // logDelivery wraps its insert in try/catch, so sends work without
        // the table — a failure here warns instead of failing the setup.
        let d1 = setup.d1_name.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("osler-cloud");
        match run_captured(npx_command(&["wrangler", "d1", "migrations", "apply", d1, "--remote"], &main_dir), None, 180) {
            Ok((0, _)) => {}
            Ok((_, out)) => warnings.push(format!("D1 migration notice: {}", last_line(&out))),
            Err(e) => warnings.push(format!("D1 migration skipped: {e}")),
        }

        Ok(json!({
            "url": url,
            "mode": if setup.use_service_binding { "binding" } else { "https" },
            "relay_sender": relay_sender,
            "warnings": warnings,
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Generate a secret with Node, so it never passes through the frontend.
fn generate_secret(dir: &Path, encoding: &str) -> Result<String, String> {
    let expr = if encoding == "base64url" {
        "console.log(require('crypto').randomBytes(32).toString('base64url'))"
    } else {
        "console.log(require('crypto').randomBytes(32).toString('hex'))"
    };
    let (code, out) = run_captured(platform_command("node", &["-e", expr], dir), None, 30)?;
    if code != 0 {
        return Err("Could not generate a secret — is Node.js installed?".to_string());
    }
    Ok(out.lines().last().unwrap_or("").trim().to_string())
}

/// Deploy the standalone AI worker (cloudflare/ai-worker) and wire it to this
/// instance's main Worker, A to Z:
///   1. dependencies (skipped when node_modules is already there)
///   2. AI_WORKER_TOKEN and AI_KEY_ENCRYPTION_KEY, generated here when the
///      caller supplies neither, plus AI_GATEWAY_TOKEN when one was given
///   3. deploys the AI worker
///   4. the same AI_WORKER_TOKEN on the main Worker
///   5. the private AI_SERVICE binding, then a main Worker redeploy
///
/// Unlike the email relay there is no public fallback: the AI worker has no
/// route, so a missing binding means the AI routes answer 503. This function
/// therefore returns Err rather than deploying a main Worker that expects a
/// binding which is not there — and the redeploy doubles as the binding check,
/// because wrangler refuses a service binding that names a Worker which does
/// not exist on the account.
#[tauri::command]
pub async fn deploy_ai_worker(
    target_dir: Option<String>,
    setup: AiWorkerSetup,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = if let Some(td) = target_dir {
        PathBuf::from(td)
    } else {
        root_or_err_pub(&state)?
    };
    let ai_dir = root.join("cloudflare").join("ai-worker");
    let main_dir = root.join("cloudflare").join("worker");
    if !ai_dir.is_dir() {
        return Err(
            "cloudflare/ai-worker not found in this instance — update the instance to pull in the AI worker"
                .to_string(),
        );
    }

    tauri::async_runtime::spawn_blocking(move || {
        // 0. Dependencies (skipped when already present).
        if !ai_dir.join("node_modules").is_dir() {
            let (code, out) = run_captured(platform_command("npm", &["install"], &ai_dir), None, 600)?;
            if code != 0 {
                return Err(format!("npm install failed in ai-worker: {}", last_line(&out)));
            }
        }

        // 1. Secrets. The token never transits the UI when the caller omits it.
        let worker_token = match setup.worker_token.as_deref() {
            Some(t) if !t.trim().is_empty() => t.trim().to_string(),
            _ => generate_secret(&root, "hex")?,
        };
        let key_encryption = generate_secret(&root, "base64url")?;

        let mut secrets: Vec<(String, String)> = vec![
            ("AI_WORKER_TOKEN".to_string(), worker_token.clone()),
            ("AI_KEY_ENCRYPTION_KEY".to_string(), key_encryption),
        ];
        let gateway_set = setup
            .gateway_token
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|token| {
                secrets.push(("AI_GATEWAY_TOKEN".to_string(), token.to_string()));
                true
            })
            .unwrap_or(false);

        for (name, value) in &secrets {
            let (code, out) = run_captured(
                npx_command(&["wrangler", "secret", "put", name], &ai_dir),
                Some(value),
                120,
            )?;
            if code != 0 {
                return Err(format!("Failed to set {name}: {}", last_line(&out)));
            }
        }

        // 2. Deploy the AI worker.
        let (code, out) = run_captured(npx_command(&["wrangler", "deploy"], &ai_dir), None, 300)?;
        if code != 0 {
            return Err(format!("AI worker deploy failed: {}", last_line(&out)));
        }
        let ai_name = wrangler_name(&ai_dir.join("wrangler.toml")).unwrap_or_else(|| "osler-ai".to_string());

        // 3. The same token on the main Worker, or every bound call answers 401.
        let (code, out) = run_captured(
            npx_command(&["wrangler", "secret", "put", "AI_WORKER_TOKEN"], &main_dir),
            Some(worker_token.as_str()),
            120,
        )?;
        if code != 0 {
            return Err(format!(
                "Failed to set AI_WORKER_TOKEN on the main Worker: {}",
                last_line(&out)
            ));
        }

        // 4. The binding is not optional. Refuse to deploy without it.
        if !setup.use_service_binding {
            return Err(
                "The AI worker has no public route, so the private AI_SERVICE binding is required. Setup stopped before redeploying a main Worker that could not reach it."
                    .to_string(),
            );
        }
        ensure_named_service_binding(&main_dir, "AI_SERVICE", &ai_name)?;

        // 5. Redeploy the main Worker. This is the binding check: wrangler
        //    fails the deploy when the bound service does not exist.
        let (code, out) = run_captured(npx_command(&["wrangler", "deploy"], &main_dir), None, 300)?;
        if code != 0 {
            return Err(format!(
                "Main Worker redeploy failed — the AI_SERVICE binding may not resolve: {}",
                last_line(&out)
            ));
        }

        Ok(json!({
            "worker": ai_name,
            "binding": "AI_SERVICE",
            "mode": "binding",
            "gateway_token": gateway_set,
            "next": "Open Admin -> AI in the app (GET /v1/admin/ai/status) to confirm the binding answers before setting a provider key",
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn last_line(out: &str) -> String {
    out.lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("unknown error")
        .to_string()
}

/// GET the relay's /health endpoint and return its reported sender address.
/// Proves the deployed relay answers and its secrets landed.
fn relay_health_sender(relay_url: &str) -> Result<String, String> {
    let health_url = format!("{}/health", relay_url.trim_end_matches('/'));
    let agent = ureq::AgentBuilder::new()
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
    Ok(body
        .get("from")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string())
}

/// First `name = "…"` value in a wrangler.toml (the Worker's script name).
fn wrangler_name(toml_path: &Path) -> Option<String> {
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

/// Uncomment (or append) a private service binding block in the main Worker's
/// wrangler.toml. Shared by every worker the instance calls privately, so a new
/// one cannot invent its own half-working variant.
fn ensure_named_service_binding(
    main_dir: &Path,
    binding: &str,
    service: &str,
) -> Result<bool, String> {
    let path = main_dir.join("wrangler.toml");
    let content =
        std::fs::read_to_string(&path).map_err(|e| format!("cannot read wrangler.toml: {e}"))?;
    let binding_line = format!("binding = \"{binding}\"");
    if content.lines().any(|l| l.trim() == binding_line) {
        return Ok(false);
    }
    let live = format!("[[services]]\n{binding_line}\nservice = \"{service}\"");
    let lines: Vec<&str> = content.lines().collect();
    let mut replaced = false;
    let mut out: Vec<String> = Vec::with_capacity(lines.len() + 3);
    let mut i = 0;
    while i < lines.len() {
        if !replaced
            && lines[i].trim() == "# [[services]]"
            && lines.get(i + 1).is_some_and(|l| l.trim() == format!("# {binding_line}"))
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
    let want = format!("APP_ORIGIN = \"{origin}\"");
    let lines: Vec<&str> = content.lines().collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len() + 1);
    let mut done = false;
    let mut changed = false;
    for line in &lines {
        let t = line.trim();
        if !done && (t.starts_with("APP_ORIGIN") || t.starts_with("# APP_ORIGIN")) {
            out.push(want.clone());
            done = true;
            changed = *line != want;
        } else {
            out.push(line.to_string());
        }
    }
    if !done {
        let mut inserted = false;
        let mut with_insert: Vec<String> = Vec::with_capacity(out.len() + 1);
        for line in out {
            with_insert.push(line.clone());
            if !inserted && line.trim().starts_with("WORKER_URL") {
                with_insert.push(want.clone());
                inserted = true;
            }
        }
        if !inserted {
            with_insert.push(want.clone());
        }
        out = with_insert;
        changed = true;
    }
    if !changed {
        return Ok(false);
    }
    let mut body = out.join("\n");
    if content.ends_with('\n') {
        body.push('\n');
    }
    std::fs::write(&path, body).map_err(|e| format!("cannot write wrangler.toml: {e}"))?;
    Ok(true)
}

/// Remove the private `EMAIL` service binding from the main Worker's
/// wrangler.toml (the OFF half of email disable): the live block is folded
/// back into the commented template so a later opt-in restores it cleanly.
/// Returns true when the file was changed.
fn remove_service_binding(main_dir: &Path) -> Result<bool, String> {
    let path = main_dir.join("wrangler.toml");
    let content =
        std::fs::read_to_string(&path).map_err(|e| format!("cannot read wrangler.toml: {e}"))?;
    if !content.lines().any(|l| l.trim() == "binding = \"EMAIL\"") {
        return Ok(false);
    }
    let commented = "# [[services]]\n# binding = \"EMAIL\"\n# service = \"osler-email\"";
    let lines: Vec<&str> = content.lines().collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut i = 0;
    let mut removed = false;
    while i < lines.len() {
        if !removed
            && lines[i].trim() == "[[services]]"
            && lines.get(i + 1).is_some_and(|l| l.trim() == "binding = \"EMAIL\"")
            && lines
                .get(i + 2)
                .is_some_and(|l| l.trim().starts_with("service ="))
        {
            for part in commented.lines() {
                out.push(part.to_string());
            }
            i += 3;
            removed = true;
        } else {
            out.push(lines[i].to_string());
            i += 1;
        }
    }
    let mut body = out.join("\n");
    if content.ends_with('\n') {
        body.push('\n');
    }
    std::fs::write(&path, body).map_err(|e| format!("cannot write wrangler.toml: {e}"))?;
    Ok(true)
}

/// Worker identity command: rewrite ALLOWED_ORIGIN (+ APP_ORIGIN) in the
/// bound instance's main wrangler.toml. The caller redeploys afterwards
/// (`deploy_worker_cli`) so the new origin takes effect live.
#[tauri::command]
pub async fn update_worker_origin(
    app_origin: String,
    target_dir: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let origin = app_origin.trim().trim_end_matches('/').to_string();
    if origin.contains('"') || origin.contains('\n') || origin.contains(' ') || !origin.contains("://") {
        return Err("Enter a valid origin like https://my-school.pages.dev (no path, no spaces).".to_string());
    }
    let root = if let Some(td) = target_dir {
        PathBuf::from(td)
    } else {
        root_or_err_pub(&state)?
    };
    let main_dir = root.join("cloudflare").join("worker");
    if !main_dir.join("wrangler.toml").is_file() {
        return Err(format!("Worker directory not found: {}", main_dir.display()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let path = main_dir.join("wrangler.toml");
        // ALLOWED_ORIGIN gates browser calls; APP_ORIGIN builds reset/verify
        // links. Both follow the app origin. Reuse the APP_ORIGIN writer for
        // its half, then handle ALLOWED_ORIGIN with the same replace/insert.
        let mut changed = ensure_app_origin(&main_dir, &origin)?;
        let want = format!("ALLOWED_ORIGIN = \"{origin}\"");
        // Re-read after the APP_ORIGIN write so both edits compose.
        let content =
            std::fs::read_to_string(&path).map_err(|e| format!("cannot read wrangler.toml: {e}"))?;
        let mut out: Vec<String> = Vec::new();
        let mut done = false;
        let mut origin_changed = false;
        for line in content.lines() {
            let t = line.trim();
            if !done && (t.starts_with("ALLOWED_ORIGIN") || t.starts_with("# ALLOWED_ORIGIN")) {
                out.push(want.clone());
                done = true;
                origin_changed = *line != want;
            } else {
                out.push(line.to_string());
            }
        }
        if !done {
            out.push(want.clone());
            origin_changed = true;
        }
        if origin_changed {
            let mut body = out.join("\n");
            if content.ends_with('\n') {
                body.push('\n');
            }
            std::fs::write(&path, body).map_err(|e| format!("cannot write wrangler.toml: {e}"))?;
            changed = true;
        }
        // Keep the app's canonical site URL in step: it drives social
        // preview images and defaults the origin inputs across the app.
        // Best-effort — a missing/unparseable config must not fail the
        // origin update itself.
        let cfg_path = root.join("public").join("osler.config.json");
        if let Ok(text) = std::fs::read_to_string(&cfg_path) {
            if let Ok(mut cfg) = serde_json::from_str::<Value>(&text) {
                if let Some(site) = cfg.get_mut("site").and_then(|v| v.as_object_mut()) {
                    site.insert("url".into(), json!(origin));
                }
                let _ = std::fs::write(&cfg_path, serde_json::to_string_pretty(&cfg).unwrap());
            }
        }
        Ok(json!({ "updated": changed, "origin": origin }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Email disable command: unwire the Gmail relay from the bound instance —
/// delete the relay secrets on both workers, fold the private service
/// binding back into its commented template, and flip `email.enabled` off
/// in osler.config.json so the app hides the reset/verify forms. The relay
/// worker itself stays deployed on the account (harmless, unwired); the
/// Email card's Deploy path re-enables everything.
#[tauri::command]
pub async fn disable_email(
    target_dir: Option<String>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = if let Some(td) = target_dir {
        PathBuf::from(td)
    } else {
        root_or_err_pub(&state)?
    };
    let email_dir = root.join("cloudflare").join("email-worker");
    let main_dir = root.join("cloudflare").join("worker");
    if !main_dir.is_dir() {
        return Err(format!("Worker directory not found: {}", main_dir.display()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut warnings: Vec<String> = Vec::new();
        // 1. Relay-side secrets (best-effort: the relay may never have been
        // deployed on this machine — missing wrangler state is "already off").
        if email_dir.is_dir() {
            for name in ["GMAIL_USER", "GMAIL_APP_PASSWORD", "EMAIL_TOKEN", "FROM_NAME"] {
                match run_captured(
                    npx_command(&["wrangler", "secret", "delete", name, "-y"], &email_dir),
                    None,
                    120,
                ) {
                    Ok((0, _)) => {}
                    Ok((_, out)) => {
                        let low = out.to_lowercase();
                        if !(low.contains("not found") || low.contains("does not exist") || low.contains("no such")) {
                            warnings.push(format!("Relay secret {name} not removed: {}", last_line(&out)));
                        }
                    }
                    Err(e) => warnings.push(format!("Relay secret {name} not removed: {e}")),
                }
            }
        }
        // 2. Main-worker relay + Resend secrets.
        for name in ["EMAIL_WORKER_URL", "EMAIL_WORKER_TOKEN", "RESEND_API_KEY", "EMAIL_FROM"] {
            match run_captured(
                npx_command(&["wrangler", "secret", "delete", name, "-y"], &main_dir),
                None,
                120,
            ) {
                Ok((0, _)) => {}
                Ok((_, out)) => {
                    let low = out.to_lowercase();
                    if !(low.contains("not found") || low.contains("does not exist") || low.contains("no such")) {
                        warnings.push(format!("Main secret {name} not removed: {}", last_line(&out)));
                    }
                }
                Err(e) => warnings.push(format!("Main secret {name} not removed: {e}")),
            }
        }
        // 3. Fold the private binding back into its commented template.
        match remove_service_binding(&main_dir) {
            Ok(_) => {}
            Err(e) => warnings.push(format!("Service binding left as is: {e}")),
        }
        // 4. Flip the app-level master switch so forms hide.
        let cfg_path = root.join("public").join("osler.config.json");
        match std::fs::read_to_string(&cfg_path) {
            Ok(text) => match serde_json::from_str::<Value>(&text) {
                Ok(mut cfg) => {
                    if let Some(obj) = cfg.as_object_mut() {
                        obj.insert("email".into(), json!({ "enabled": false }));
                    }
                    if let Err(e) = std::fs::write(&cfg_path, serde_json::to_string_pretty(&cfg).unwrap()) {
                        warnings.push(format!("osler.config.json not updated: {e}"));
                    }
                }
                Err(e) => warnings.push(format!("osler.config.json not parsed: {e}")),
            },
            Err(e) => warnings.push(format!("osler.config.json not found: {e}")),
        }
        // 5. Redeploy the main Worker so secret/binding removal takes effect.
        match run_captured(npx_command(&["wrangler", "deploy"], &main_dir), None, 300) {
            Ok((0, _)) => {}
            Ok((_, out)) => warnings.push(format!("Main Worker redeploy notice: {}", last_line(&out))),
            Err(e) => warnings.push(format!("Main Worker redeploy skipped: {e}")),
        }
        Ok(json!({ "disabled": true, "warnings": warnings }))
    })
    .await
    .map_err(|e| e.to_string())?
}
