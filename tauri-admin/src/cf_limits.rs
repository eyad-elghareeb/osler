// cf_limits.rs — wire an instance's Worker to live Cloudflare usage limits.
//
// The admin panel already draws a Cloudflare limits card, but the Worker only
// fills it with LIVE numbers when two things are configured: the account id and
// an API token that can read account analytics. Without them the panel falls
// back to D1-derived estimates, which quietly understate a real limit and leave
// an owner believing they have headroom they do not have.
//
// What can be automated, and what cannot:
//   • The ACCOUNT ID is derivable — `wrangler whoami` already ran during setup.
//     Fully automatic.
//   • The API TOKEN cannot be minted here. Cloudflare only lets a token that
//     already holds `User > API Tokens > Write` create another token, and the
//     token Wrangler stores does not carry that. So this module does the next
//     best thing: it supplies a ready-made name and description, opens the exact
//     Cloudflare page with the required permission spelled out, verifies whatever
//     the owner pastes against Cloudflare's own API, and stores it as a Worker
//     secret. The owner performs one deliberate step; everything after it is
//     automated.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub use crate::setup::set_worker_var_pub as set_worker_var;
pub use crate::setup::worker_dir_pub as worker_dir;

/// Defaults the owner can accept as-is. Anything they type wins.
pub fn default_token_name(site: &str) -> String {
    let label = site.trim();
    if label.is_empty() {
        "Osler instance usage limits".to_string()
    } else {
        format!("Osler — {} usage limits", label)
    }
}

pub const DEFAULT_TOKEN_DESCRIPTION: &str =
    "Lets this Osler instance read its own Cloudflare usage and limits so the \
     admin dashboard can show live quota instead of estimates. Read-only. \
     Safe to delete once the instance is retired.";

/// The single permission the token needs, phrased the way Cloudflare's own
/// dashboard phrases it (the panel reuses these labels verbatim).
pub const REQUIRED_PERMISSION: &str = "Account Analytics: Read";

/// Extract the 32-hex account id from `wrangler whoami` output.
///
/// Wrangler prints a header block per account, e.g.
///   ┌──────────────────────────────┐
///   │ Account Name │ 0123456789abcdef… │
/// One 32-hex run per account is the id. Pure so it can be tested against
/// captured output.
pub fn parse_account_ids(whoami: &str) -> Vec<String> {
    let mut ids = Vec::new();
    for token in whoami.split(|c: char| !(c.is_ascii_alphanumeric() || c == '-')) {
        let candidate = token.trim_start_matches('-');
        if candidate.len() == 32 && candidate.chars().all(|c| c.is_ascii_hexdigit()) {
            let lower = candidate.to_lowercase();
            if !ids.contains(&lower) {
                ids.push(lower);
            }
        }
    }
    ids
}

/// Ask Cloudflare whether a token is usable, and what it is called. This is the
/// check that lets the UI say "connected" instead of the owner guessing.
pub fn verify_token(token: &str) -> Result<(String, String), String> {
    if token.trim().len() < 20 {
        return Err("That does not look like a Cloudflare API token.".into());
    }
    let resp = ureq::get("https://api.cloudflare.com/client/v4/user/tokens/verify")
        .set("Authorization", &format!("Bearer {}", token.trim()))
        .set("User-Agent", "osler-instance-manager")
        .call();
    let (status, body) = match resp {
        Ok(r) => (r.status(), r.into_string().unwrap_or_default()),
        Err(ureq::Error::Status(code, r)) => (code, r.into_string().unwrap_or_default()),
        Err(e) => return Err(format!("Could not reach Cloudflare: {}", e)),
    };
    if status == 401 || status == 403 {
        return Err("Cloudflare rejected that token. Copy it again, and check it is active.".into());
    }
    if !(200..300).contains(&status) {
        return Err(format!("Cloudflare returned an unexpected status ({}).", status));
    }
    let v: Value = serde_json::from_str(&body).map_err(|_| "Cloudflare sent an unreadable reply.")?;
    if v.get("success").and_then(|s| s.as_bool()) == Some(false) {
        let msg = v
            .pointer("/errors/0/message")
            .and_then(|m| m.as_str())
            .unwrap_or("the token was rejected");
        return Err(msg.to_string());
    }
    let status_text = v
        .pointer("/result/status")
        .and_then(|s| s.as_str())
        .unwrap_or("active")
        .to_string();
    let name = v
        .pointer("/result/name")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    Ok((status_text, name))
}

/// Where to send the owner to create the token. The account-scoped settings
/// page is where Cloudflare keeps API tokens; the permission to enable is
/// printed in the UI beside the button so the page never has to be guessed at.
pub fn token_creation_url(account_id: &str) -> String {
    format!("https://dash.cloudflare.com/{}/settings/api-tokens", account_id)
}

/// Read the site name for the default token label, from the instance config.
pub fn site_name(root: &Path) -> String {
    std::fs::read_to_string(root.join("public/osler.config.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.pointer("/site/name").and_then(|n| n.as_str()).map(String::from))
        .unwrap_or_default()
}

// ── Tauri commands ───────────────────────────────────────────────────────────

/// Everything the UI needs to offer the limits connection: the account id we
/// detected, the ready-made name and description, the exact permission to
/// enable, and where to do it.
#[tauri::command]
pub async fn cf_limits_prepare(
    target_path: Option<String>,
) -> Result<Value, String> {
    let root = target_path.map(PathBuf::from);
    let site = root.as_deref().map(site_name).unwrap_or_default();
    let whoami = run_whoami();
    let accounts = parse_account_ids(&whoami);
    Ok(json!({
        "accounts": accounts,
        "accountId": accounts.first().cloned().unwrap_or_default(),
        "tokenName": default_token_name(&site),
        "tokenDescription": DEFAULT_TOKEN_DESCRIPTION,
        "permission": REQUIRED_PERMISSION,
        "tokenUrl": accounts
            .first()
            .map(|a| token_creation_url(a))
            .unwrap_or_else(|| "https://dash.cloudflare.com".to_string()),
        "siteName": site,
    }))
}

/// Confirm a pasted token against Cloudflare and, if it is good, wire it up:
/// store it as a Worker secret, record the account id and bucket, and redeploy
/// so the dashboard switches from estimates to live numbers.
#[tauri::command]
pub async fn cf_limits_connect(
    target_path: Option<String>,
    token: String,
    account_id: String,
    state: tauri::State<'_, crate::commands::ProjectRoot>,
) -> Result<Value, String> {
    let root = match target_path {
        Some(p) => PathBuf::from(p),
        None => crate::commands::root_or_err_pub(&state)?,
    };
    let (status, name) = verify_token(&token)?;
    if !status.eq_ignore_ascii_case("active") {
        return Err(format!(
            "That token is {}, so it cannot be used. Create an active one.",
            status
        ));
    }
    let account_id = account_id.trim().to_lowercase();
    if account_id.len() != 32 || !account_id.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(
            "The Cloudflare account id is missing. Run the Cloudflare login check on step 1, then try again."
                .into(),
        );
    }
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::setup::worker_dir_pub(&root);
        if !dir.is_dir() {
            return Err(format!("Worker directory not found: {}", dir.display()));
        }
        let (code, out) = crate::setup::run_captured_pub(
            crate::setup::npx_command_pub(&["wrangler", "secret", "put", "CF_ANALYTICS_TOKEN"], &dir),
            Some(token.trim()),
            120,
        )?;
        if code != 0 {
            return Err(format!(
                "Cloudflare would not store the token: {}",
                out.lines().last().unwrap_or("unknown error")
            ));
        }
        // The account id and bucket are not secret — plain vars in the toml.
        crate::setup::set_worker_var_pub(&root, "CF_ACCOUNT_ID", &account_id)?;
        let bucket = std::fs::read_to_string(root.join("public/osler.config.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.pointer("/cloud/r2Bucket").and_then(|b| b.as_str()).map(String::from))
            .unwrap_or_else(|| "osler-content".to_string());
        crate::setup::set_worker_var_pub(&root, "CF_R2_BUCKET", &bucket)?;

        let (code, out) = crate::setup::run_captured_pub(
            crate::setup::npx_command_pub(&["wrangler", "deploy"], &dir),
            None,
            600,
        )?;
        if code != 0 {
            return Err(format!(
                "The token was saved but the Worker could not be redeployed: {}",
                out.lines().last().unwrap_or("unknown error")
            ));
        }
        Ok(json!({
            "connected": true,
            "tokenName": name,
            "accountId": account_id,
            "bucket": bucket,
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn run_whoami() -> String {
    use std::process::{Command, Stdio};
    let mut cmd = if cfg!(target_os = "windows") {
        let mut c = Command::new("cmd");
        c.args(["/C", "npx", "--no-install", "wrangler", "whoami"]);
        c
    } else {
        let mut c = Command::new("npx");
        c.args(["--no-install", "wrangler", "whoami"]);
        c
    };
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    crate::prereq::apply_fresh_path(&mut cmd);
    match cmd.output() {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).to_string(),
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Box-drawing characters are irrelevant to the parser; what matters is a
    // 32-hex run sitting inside a line of account output.
    const WHOAMI: &str = "Getting User settings...\n| Account Name   | 0123456789abcdef0123456789abcdef |\n";

    #[test]
    fn account_id_is_read_out_of_whoami_output() {
        let ids = parse_account_ids(WHOAMI);
        assert_eq!(ids, vec!["0123456789abcdef0123456789abcdef".to_string()]);
    }

    #[test]
    fn several_accounts_are_all_reported_without_duplicates() {
        let two = format!("{}\n│ Second │ fedcba9876543210fedcba9876543210 │\n{}", WHOAMI, WHOAMI);
        let ids = parse_account_ids(&two);
        assert_eq!(ids.len(), 2, "got {:?}", ids);
    }

    #[test]
    fn noise_is_not_mistaken_for_an_account_id() {
        assert!(parse_account_ids("no accounts here\n│ nothing │\n").is_empty());
        // Too short, and not hex: both must be rejected.
        assert!(parse_account_ids("0123456789abcdef").is_empty());
        assert!(parse_account_ids("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz").is_empty());
    }

    #[test]
    fn the_default_label_names_the_instance() {
        assert_eq!(default_token_name("Faculty of Medicine"), "Osler — Faculty of Medicine usage limits");
        assert_eq!(
            default_token_name(""),
            "Osler instance usage limits",
            "an unnamed instance must not produce a doubled label"
        );
        assert_eq!(default_token_name("  "), "Osler instance usage limits");
    }

    #[test]
    fn the_default_description_states_the_purpose_and_the_rights() {
        assert!(DEFAULT_TOKEN_DESCRIPTION.contains("read"));
        assert!(DEFAULT_TOKEN_DESCRIPTION.contains("delete"));
    }

    #[test]
    fn token_creation_url_targets_the_account_settings_page() {
        let url = token_creation_url("abc123");
        assert_eq!(url, "https://dash.cloudflare.com/abc123/settings/api-tokens");
        assert!(url.starts_with("https://"));
    }

    #[test]
    fn an_implausibly_short_token_is_rejected_before_any_network_call() {
        assert!(verify_token("nope").is_err());
    }
}
