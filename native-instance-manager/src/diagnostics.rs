// diagnostics.rs — the one file a person can send when something is wrong.
//
// He has no terminal, so this is the only way he can hand over the state of an
// installation. It is written where he chooses, and it holds facts, not
// secrets: every setting whose name looks like a credential is written as
// `<set>` or `<empty>`, and no token is ever read into it.

use std::path::Path;

use crate::i18n::Lang;
use crate::theme::Theme;

/// Words that mark a settings key as a credential rather than a preference.
const SECRET_HINTS: [&str; 8] = [
    "token",
    "secret",
    "password",
    "passwd",
    "key",
    "credential",
    "cookie",
    "session",
];

fn looks_secret(name: &str) -> bool {
    let lower = name.to_lowercase();
    SECRET_HINTS.iter().any(|hint| lower.contains(hint))
}

/// What a settings file says, with anything that looks like a credential
/// reduced to `<set>` or `<empty>`.
fn settings_summary(path: &Path) -> String {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(_) => return "(no settings file)".to_string(),
    };
    let value: serde_json::Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(error) => return format!("(unreadable: {error})"),
    };
    let mut lines = Vec::new();
    if let Some(map) = value.as_object() {
        for (name, entry) in map {
            let shown = if looks_secret(name) {
                let empty = match entry {
                    serde_json::Value::Null => true,
                    serde_json::Value::String(s) => s.is_empty(),
                    _ => false,
                };
                if empty { "<empty>" } else { "<set>" }.to_string()
            } else {
                entry.to_string()
            };
            lines.push(format!("  {name}: {shown}"));
        }
    }
    if lines.is_empty() {
        "  (empty)".to_string()
    } else {
        lines.join("\n")
    }
}

/// The whole report, as plain text. English field names: this file is read by
/// whoever is helping, not by the window.
pub fn text(ctx: &osler_core::Ctx, lang: Lang, theme: Theme) -> String {
    let mut out = String::new();
    out.push_str("Osler Instance Manager - diagnostics\n");
    out.push_str("=====================================\n\n");

    out.push_str("[app]\n");
    out.push_str(&format!("  version: {}\n", env!("CARGO_PKG_VERSION")));
    out.push_str(&format!(
        "  platform: {} {}\n",
        std::env::consts::OS,
        std::env::consts::ARCH
    ));
    out.push_str(&format!(
        "  language: {}\n",
        if lang.rtl() { "ar" } else { "en" }
    ));
    out.push_str(&format!(
        "  theme: {}\n",
        if theme.is_dark() { "dark" } else { "light" }
    ));
    out.push_str(&format!(
        "  config folder: {}\n",
        ctx.platform().config_dir().to_string_lossy()
    ));
    out.push('\n');

    out.push_str("[project]\n");
    match ctx.root() {
        Some(root) => {
            out.push_str(&format!("  root: {}\n", root.to_string_lossy()));
            let config = root.join("public").join("osler.config.json");
            out.push_str(&format!(
                "  osler.config.json: {}\n",
                if config.is_file() { "present" } else { "missing" }
            ));
            let (remote, branch) = git_facts(&root);
            out.push_str(&format!("  git remote: {}\n", if remote.is_empty() { "(none)" } else { &remote }));
            out.push_str(&format!("  git branch: {}\n", if branch.is_empty() { "(none)" } else { &branch }));
        }
        None => out.push_str("  root: (none chosen)\n"),
    }
    out.push('\n');

    out.push_str("[settings]\n");
    out.push_str(&settings_summary(&crate::settings::path(ctx)));
    out.push_str("\n\n");

    out.push_str("[prerequisites]\n");
    let report = osler_core::prereq::check_prerequisites();
    for item in &report.items {
        out.push_str(&format!(
            "  {}: {} {}\n",
            item.name,
            if item.satisfied { "ok" } else { "missing" },
            item.version
        ));
    }
    out.push('\n');

    out.push_str("[instances]\n");
    let rows = osler_core::instances::list(ctx);
    if rows.is_empty() {
        out.push_str("  (none)\n");
    }
    for row in rows {
        out.push_str(&format!(
            "  {} | {} | {} | {} | {}\n",
            row.name,
            row.path,
            if row.exists { "exists" } else { "missing" },
            if row.repo.is_empty() { "(no repo)" } else { &row.repo },
            if row.branch.is_empty() { "(no branch)" } else { &row.branch },
        ));
    }
    out
}

/// Write the report and hand back the path it landed on.
pub fn write(
    ctx: &osler_core::Ctx,
    path: &Path,
    lang: Lang,
    theme: Theme,
) -> Result<String, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::write(path, text(ctx, lang, theme)).map_err(|error| error.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

fn git_facts(root: &Path) -> (String, String) {
    let config = std::fs::read_to_string(root.join(".git").join("config")).unwrap_or_default();
    let remote = config
        .lines()
        .map(str::trim)
        .skip_while(|line| !line.starts_with("[remote \"origin\"]"))
        .skip(1)
        .take_while(|line| !line.starts_with('['))
        .find_map(|line| line.strip_prefix("url = ").map(|url| url.trim().to_string()))
        .unwrap_or_default();
    let head = std::fs::read_to_string(root.join(".git").join("HEAD")).unwrap_or_default();
    let branch = head
        .trim()
        .strip_prefix("ref: refs/heads/")
        .unwrap_or_default()
        .to_string();
    (remote, branch)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_credential_shaped_setting_is_never_written_out() {
        let dir = std::env::temp_dir().join("osler-diagnostics-test");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("app-settings.json");
        std::fs::write(
            &path,
            r#"{"theme":"dark","github_token":"ghp_secret_value","empty_secret":""}"#,
        )
        .unwrap();
        let summary = settings_summary(&path);
        assert!(!summary.contains("ghp_secret_value"), "{summary}");
        assert!(summary.contains("github_token: <set>"), "{summary}");
        assert!(summary.contains("empty_secret: <empty>"), "{summary}");
        assert!(summary.contains("theme: \"dark\""), "{summary}");
    }

    #[test]
    fn a_secret_name_is_recognised_however_it_is_written() {
        assert!(looks_secret("GITHUB_TOKEN"));
        assert!(looks_secret("cloudflare_api_key"));
        assert!(!looks_secret("theme"));
        assert!(!looks_secret("lang"));
    }
}
