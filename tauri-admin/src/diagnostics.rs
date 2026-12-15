// diagnostics.rs — one file the owner can send when something is wrong.
//
// He has no terminal, so "send me the error" has to mean one button and one
// file. The file carries what a person reading it needs to see the state of an
// instance without asking him to type commands: the app and OS versions, the
// instance, the core commit it runs, its repository, its config, the health
// check, the tool versions, and the list of instances on this computer.
//
// It carries no secrets. Nothing here reads `.env`, `.dev.vars`, the Cloudflare
// wrangler file or the saved GitHub token. Any config value whose name looks
// like a credential is replaced before it is written, and a value that looks
// like a credential whatever its key (a token pasted into the wrong field, a
// URL with a password in its userinfo) is replaced too, so a secret that ends
// up in a config file by mistake still does not leave the computer.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;

use crate::commands::ProjectRoot;

/// Names that mean "this value is a credential". A segment match, so
/// `encryption_key` and `api_token` are caught while `keyboard` and `site_name`
/// are not: a bundle that hides the site's name is useless, and one that leaks a
/// token is worse than no bundle.
pub fn looks_secret(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    for needle in ["token", "secret", "password", "passwd", "credential", "authorization", "cookie"] {
        if lower.contains(needle) {
            return true;
        }
    }
    lower
        .split(|c: char| c == '_' || c == '-' || c == '.' || c == ' ')
        .any(|part| matches!(part, "key" | "apikey" | "dsn" | "pin" | "private"))
}

/// Replace every credential-looking value, at any depth. Non-empty strings
/// become `<set>` and empty ones `<empty>`, so the reader learns whether a
/// credential exists without learning what it is.
pub fn redact(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (key, inner) in map {
                if looks_secret(key) {
                    out.insert(key.clone(), secret_marker(inner));
                } else {
                    out.insert(key.clone(), redact(inner));
                }
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(redact).collect()),
        Value::String(s) => {
            if looks_secret_value(s) {
                json!("<redacted>")
            } else {
                Value::String(s.clone())
            }
        }
        other => other.clone(),
    }
}

/// A string that is a credential even though its key did not look like one.
/// Key-name redaction alone leaves these in the file: a token pasted into a
/// field called `repository` or `note`, a bearer header captured from a log,
/// or a URL whose userinfo carries a password. The file claims it holds no
/// secrets, so the value has to be checked too, not only the name.
pub fn looks_secret_value(s: &str) -> bool {
    let t = s.trim();
    for prefix in [
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "glpat-",
        "xoxb-",
        "xoxp-",
        "sk-",
        "AKIA",
        "ASIA",
        "-----BEGIN",
    ] {
        if t.starts_with(prefix) {
            return true;
        }
    }
    let lower = t.to_ascii_lowercase();
    if lower.starts_with("bearer ") || lower.starts_with("basic ") {
        return true;
    }
    // scheme://user:password@host — the password is in the value, not the key.
    if let Some((_, rest)) = lower.split_once("://") {
        let authority = rest.split(|c| c == '/' || c == '?' || c == '#').next().unwrap_or("");
        if let Some((userinfo, host)) = authority.rsplit_once('@') {
            if userinfo.contains(':') && !host.is_empty() {
                return true;
            }
        }
    }
    false
}

fn secret_marker(value: &Value) -> Value {
    let empty = match value {
        Value::Null => true,
        Value::String(s) => s.trim().is_empty(),
        Value::Array(a) => a.is_empty(),
        Value::Object(o) => o.is_empty(),
        Value::Bool(_) | Value::Number(_) => false,
    };
    json!(if empty { "<empty>" } else { "<set>" })
}

/// `YYYY-MM-DD HH:MM UTC` for a unix timestamp. Written out rather than pulled
/// from a date library: this is the only date the app formats, and a wrong one
/// would make every report look untrustworthy.
pub fn stamp(unix_secs: u64) -> String {
    let days = (unix_secs / 86_400) as i64;
    let secs_of_day = unix_secs % 86_400;
    let (year, month, day) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02} UTC",
        year,
        month,
        day,
        secs_of_day / 3600,
        (secs_of_day % 3600) / 60
    )
}

/// Days since 1970-01-01 to a civil date (Howard Hinnant's algorithm, the same
/// one the C++ standard library uses).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// The file itself: a title, then one section per heading.
pub fn render(sections: &[(String, String)]) -> String {
    let mut out = String::from("Osler admin diagnostics\n");
    out.push_str("=======================\n\n");
    out.push_str(
        "This file holds no tokens, passwords or secret keys. Any setting whose name looks \
         like a credential is written as <set> or <empty>, and a value that itself looks like a \
         token or a URL with a password is written as <redacted>.\n",
    );
    for (title, body) in sections {
        out.push_str("\n## ");
        out.push_str(title);
        out.push('\n');
        out.push_str(body.trim_end());
        out.push('\n');
    }
    out
}

fn json_block(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|_| "could not be written".into())
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Write the bundle to `path`. The caller picks the path (a save dialog), so
/// nothing is ever written somewhere the owner did not choose.
#[tauri::command]
pub async fn save_diagnostics(
    app: tauri::AppHandle,
    path: String,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let sections = tauri::async_runtime::spawn_blocking(move || collect(&app, &root))
        .await
        .map_err(|e| e.to_string())?;
    let text = render(&sections);
    let target = PathBuf::from(&path);
    if let Some(dir) = target.parent() {
        if !dir.as_os_str().is_empty() && !dir.is_dir() {
            return Err(format!("{} does not exist.", dir.display()));
        }
    }
    std::fs::write(&target, text.as_bytes())
        .map_err(|e| format!("Could not write {}: {}", target.display(), e))?;
    Ok(json!({ "path": target.display().to_string(), "bytes": text.len(), "sections": sections.len() }))
}

fn collect(app: &tauri::AppHandle, root: &Path) -> Vec<(String, String)> {
    let mut sections: Vec<(String, String)> = Vec::new();

    sections.push((
        "This report".into(),
        format!(
            "Generated: {}\nApp version: {}\nComputer: {} {}\n",
            stamp(now_secs()),
            crate::VERSION,
            std::env::consts::OS,
            std::env::consts::ARCH
        ),
    ));

    let config = crate::config::read_config_value(root);
    let deploy = crate::deploy::read_deploy_config_pub(root);
    let registry = crate::instances::read_registry_pub(app);
    let entry = crate::instances::find_instance(&registry.instances, &root.display().to_string());

    let mut instance = format!(
        "Folder: {}\nLooks like an instance: {}\nConfig file: {}\n",
        root.display(),
        crate::instances::is_instance_dir(root),
        if config.as_object().map(|o| !o.is_empty()).unwrap_or(false) { "present" } else { "missing" }
    );
    match &entry {
        Some(entry) => instance.push_str(&format!(
            "Name in the list: {}\nLinked repository: {}\nBranch: {}\n",
            entry.name,
            if entry.repo.is_empty() { "(none)" } else { &entry.repo },
            entry.branch
        )),
        None => instance.push_str("Name in the list: (this folder is not in the list)\n"),
    }
    instance.push_str(&format!(
        "Core commit applied here: {}\n",
        crate::core_sync::read_core_marker(root).unwrap_or_else(|| "(never updated by this app)".into())
    ));
    instance.push_str(&format!(
        "Git remote: {}\nGit branch: {}\n",
        crate::commands::git_remote_string_pub(root).unwrap_or_else(|e| format!("({})", e)),
        crate::commands::git_branch_string(root).unwrap_or_else(|e| format!("({})", e))
    ));
    sections.push(("The instance".into(), instance));

    sections.push(("Site settings".into(), json_block(&redact(&config))));
    sections.push(("Deploy settings".into(), json_block(&redact(&deploy))));

    let repo_linked = entry.as_ref().map(|e| !e.repo.is_empty()).unwrap_or(false);
    let health = crate::health::run_public(
        &config,
        &deploy,
        repo_linked,
        crate::github::has_stored_token(Some(root)),
    );
    let mut health_text = format!("Overall: {}\n", health["overall"].as_str().unwrap_or("unknown"));
    for check in health["checks"].as_array().cloned().unwrap_or_default() {
        health_text.push_str(&format!(
            "- {}: {} ({})\n",
            check["id"].as_str().unwrap_or("?"),
            check["status"].as_str().unwrap_or("?"),
            check["detail"].as_str().unwrap_or("")
        ));
    }
    sections.push(("Health check".into(), health_text));

    let mut prereq_text = String::new();
    match crate::prereq::check_prerequisites_sync_public() {
        Ok(report) => {
            for item in report.items {
                prereq_text.push_str(&format!(
                    "- {}: {} (needs {}, {})\n",
                    item.label,
                    item.version,
                    item.required_version,
                    if item.satisfied { "ok" } else { "not satisfied" }
                ));
            }
        }
        Err(_) => prereq_text.push_str("The prerequisite checks could not run.\n"),
    }
    sections.push(("Tools on this computer".into(), prereq_text));

    let mut list = String::new();
    for row in &registry.instances {
        list.push_str(&format!(
            "- {} | {} | {} | {}\n",
            row.name,
            row.path,
            if row.repo.is_empty() { "(no repository)" } else { &row.repo },
            row.branch
        ));
    }
    if list.is_empty() {
        list.push_str("No instances are in the list.\n");
    }
    sections.push(("Instances on this computer".into(), list));

    sections
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_credential_is_recognised_by_its_name() {
        for key in [
            "api_token",
            "githubToken",
            "CLIENT_SECRET",
            "db_password",
            "encryption_key",
            "authorization",
            "session_cookie",
            "cf_dsn",
        ] {
            assert!(looks_secret(key), "{} must be treated as a credential", key);
        }
        for key in ["site_name", "d1_name", "keyboard", "tagline", "theme", "enabled_engines"] {
            assert!(!looks_secret(key), "{} must stay readable", key);
        }
    }

    #[test]
    fn a_secret_is_replaced_but_its_presence_is_kept() {
        let config = json!({
            "site_name": "Osler",
            "api_token": "ghp_realtoken",
            "google": { "client_secret": "" },
            "engines": ["quiz", "bank"],
            "deploy": { "d1_id": "00002de2-secret-id" }
        });
        let safe = redact(&config);
        assert_eq!(safe["site_name"], json!("Osler"));
        assert_eq!(safe["api_token"], json!("<set>"));
        assert_eq!(safe["google"]["client_secret"], json!("<empty>"));
        assert_eq!(safe["engines"], json!(["quiz", "bank"]));
        assert_eq!(safe["deploy"]["d1_id"], json!("00002de2-secret-id"));
        let text = json_block(&safe);
        assert!(!text.contains("ghp_realtoken"), "the token must not appear in the file");
    }

    #[test]
    fn a_credential_is_recognised_by_its_value_too() {
        for value in [
            "ghp_realtoken",
            "github_pat_11ABCDEF",
            "Bearer abcdef123456",
            "https://user:hunter2@github.com/owner/repo.git",
            "postgres://osler:pw@db.example.com:5432/main",
        ] {
            assert!(looks_secret_value(value), "{} must be treated as a credential", value);
        }
        for value in [
            "https://github.com/owner/repo.git",
            "git@github.com:owner/repo.git",
            "Osler",
            "osler-site",
            "",
        ] {
            assert!(!looks_secret_value(value), "{} must stay readable", value);
        }
        let safe = redact(&json!({
            "repository": "https://user:hunter2@github.com/owner/repo.git",
            "branch": "dev",
            "note": "ghp_realtoken"
        }));
        assert_eq!(safe["repository"], json!("<redacted>"));
        assert_eq!(safe["note"], json!("<redacted>"));
        assert_eq!(safe["branch"], json!("dev"));
        assert!(!json_block(&safe).contains("hunter2"));
    }

    #[test]
    fn dates_are_right_at_the_edges_that_break_naive_code() {
        assert_eq!(stamp(0), "1970-01-01 00:00 UTC");
        // A leap day in a leap century.
        assert_eq!(stamp(951_782_400), "2000-02-29 00:00 UTC");
        assert_eq!(stamp(1_765_411_200), "2025-12-11 00:00 UTC");
        assert_eq!(stamp(1_765_426_020), "2025-12-11 04:07 UTC");
    }

    #[test]
    fn the_file_says_what_it_does_not_contain() {
        let text = render(&[("A".into(), "one\n".into()), ("B".into(), "two".into())]);
        assert!(text.starts_with("Osler admin diagnostics"));
        assert!(text.contains("no tokens, passwords or secret keys"));
        assert!(text.contains("\n## A\none\n"));
        assert!(text.contains("\n## B\ntwo\n"));
    }
}
