// credential_health.rs — do the stored credentials still work?
//
// The health check answers "is my site up". It reports whether a GitHub token
// exists, not whether GitHub still accepts it, and it says nothing about the
// Cloudflare token at all. The failure those miss is the common one: a token
// that was revoked, expired, or pasted with a typo, discovered halfway through
// a deploy.
//
// This asks the two services. Each answer is a state and its facts, never a
// sentence: the window has to say it in Arabic too.

use serde_json::{json, Value};

/// `ok`, `rejected` (the service refused the credential), `missing` (nothing
/// stored), or `unknown` (the service could not be reached).
pub fn judge_github(status: u16, body: &str, scopes: &str) -> (&'static str, Value) {
    match status {
        200 => {
            let login = serde_json::from_str::<Value>(body)
                .ok()
                .and_then(|v| v.get("login").and_then(Value::as_str).map(str::to_string))
                .unwrap_or_default();
            ("ok", json!({ "login": login, "scopes": scopes.trim() }))
        }
        401 | 403 => ("rejected", json!({})),
        0 => ("unknown", json!({})),
        _ => ("unknown", json!({})),
    }
}

/// Cloudflare's own token verification endpoint. `success` false means the
/// token is not usable, and that is a rejection, not an outage.
pub fn judge_cloudflare(status: u16, body: &str) -> (&'static str, Value) {
    if status == 0 {
        return ("unknown", json!({}));
    }
    let parsed = serde_json::from_str::<Value>(body).ok();
    let success = parsed
        .as_ref()
        .and_then(|v| v.get("success").and_then(Value::as_bool))
        .unwrap_or(false);
    if status == 200 && success {
        let result = parsed
            .as_ref()
            .and_then(|v| v.get("result"))
            .cloned()
            .unwrap_or_else(|| json!({}));
        let state = result.get("status").and_then(Value::as_str).unwrap_or("");
        if state.eq_ignore_ascii_case("active") {
            return (
                "ok",
                json!({
                    "expires": result.get("expires_on").and_then(Value::as_str).unwrap_or(""),
                    "id": result.get("id").and_then(Value::as_str).unwrap_or(""),
                }),
            );
        }
        return ("rejected", json!({ "status": state }));
    }
    if status == 401 || status == 403 || (status == 200 && !success) {
        return ("rejected", json!({}));
    }
    ("unknown", json!({}))
}

/// Ask both services whether the stored credentials still work. Read-only:
/// nothing here signs in, changes a token or writes a file.
#[tauri::command]
pub async fn credential_health(
    state: tauri::State<'_, crate::commands::ProjectRoot>,
) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state).ok();
    let deploy = root
        .as_ref()
        .map(|r| crate::deploy::read_deploy_config_pub(r))
        .unwrap_or_else(|| json!({}));
    let github_token = crate::github::read_token_for_sync();
    let cf_token = deploy
        .get("cloudflare_pages")
        .and_then(|v| v.get("api_token"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    tauri::async_runtime::spawn_blocking(move || {
        let github = match github_token.filter(|t| !t.trim().is_empty()) {
            None => json!({ "state": "missing" }),
            Some(token) => {
                let (status, body, scopes) = crate::github::get_user_with_scopes(&token);
                let (state, facts) = judge_github(status, &body, &scopes);
                let mut out = facts;
                out["state"] = json!(state);
                out
            }
        };
        let cloudflare = if cf_token.is_empty() {
            json!({ "state": "missing" })
        } else {
            let (status, body) = crate::deploy::verify_cloudflare_token(&cf_token);
            let (state, facts) = judge_cloudflare(status, &body);
            let mut out = facts;
            out["state"] = json!(state);
            out
        };
        json!({ "github": github, "cloudflare": cloudflare })
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_working_github_token_reports_the_account_and_what_it_may_do() {
        let (state, facts) = judge_github(200, r#"{"login":"eyad-elghareeb"}"#, "repo, workflow");
        assert_eq!(state, "ok");
        assert_eq!(facts["login"], json!("eyad-elghareeb"));
        assert_eq!(facts["scopes"], json!("repo, workflow"));
    }

    #[test]
    fn a_refused_github_token_is_a_rejection_not_an_outage() {
        assert_eq!(judge_github(401, r#"{"message":"Bad credentials"}"#, "").0, "rejected");
        assert_eq!(judge_github(403, r#"{"message":"forbidden"}"#, "").0, "rejected");
        // 500 and no connection are "could not ask", which must not read as
        // "your token is broken".
        assert_eq!(judge_github(500, "", "").0, "unknown");
        assert_eq!(judge_github(0, "", "").0, "unknown");
    }

    #[test]
    fn cloudflare_says_active_or_it_does_not_work() {
        let body = r#"{"success":true,"result":{"id":"abc","status":"active","expires_on":"2027-01-01T00:00:00Z"}}"#;
        let (state, facts) = judge_cloudflare(200, body);
        assert_eq!(state, "ok");
        assert_eq!(facts["expires"], json!("2027-01-01T00:00:00Z"));
        assert_eq!(facts["id"], json!("abc"));
        // An expired token answers 200 with success:false or a status that is
        // not active. Both mean the same thing to the owner.
        assert_eq!(judge_cloudflare(200, r#"{"success":false}"#).0, "rejected");
        assert_eq!(
            judge_cloudflare(200, r#"{"success":true,"result":{"status":"expired"}}"#).0,
            "rejected"
        );
        assert_eq!(judge_cloudflare(401, "").0, "rejected");
        assert_eq!(judge_cloudflare(0, "").0, "unknown");
        assert_eq!(judge_cloudflare(502, "").0, "unknown");
    }
}
