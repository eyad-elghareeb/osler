// settings.rs — the choices a person makes about this window itself.
//
// Language and theme belong to the installation, not to a project, so they live
// in the app's config folder beside the instance list, in one small JSON file.
// The environment hooks (`OSLER_LANG`, `OSLER_THEME`) still decide what the
// window opens with, so a render can ask for either one without a click; a
// click on the Configure screen changes the window and is remembered for the
// next start.

use std::path::{Path, PathBuf};

use crate::i18n::Lang;
use crate::theme::Theme;

/// Where the two choices live, inside the app's config folder.
pub const FILE: &str = "app-settings.json";

/// What the file held, if anything. A missing or unreadable file is not an
/// error: it is a first start.
pub struct Stored {
    pub lang: Option<Lang>,
    pub theme: Option<Theme>,
    pub project_root: Option<PathBuf>,
}

pub fn path(ctx: &osler_core::Ctx) -> PathBuf {
    ctx.platform().config_dir().join(FILE)
}

pub fn load(ctx: &osler_core::Ctx) -> Stored {
    let value = load_value(&path(ctx)).unwrap_or_default();
    decode(&value)
}

pub fn load_value(path: &Path) -> Result<serde_json::Value, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(serde_json::json!({})),
        Err(error) => return Err(error.to_string()),
    };
    let value: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    if !value.is_object() { return Err("Invalid native settings document.".into()); }
    Ok(value)
}

pub fn decode(value: &serde_json::Value) -> Stored {
    Stored {
        lang: match value.get("lang").and_then(|v| v.as_str()) {
            Some("ar") => Some(Lang::Ar),
            Some("en") => Some(Lang::En),
            _ => None,
        },
        theme: match value.get("theme").and_then(|v| v.as_str()) {
            Some("light") => Some(Theme::Light),
            Some("dark") => Some(Theme::Dark),
            _ => None,
        },
        project_root: value.get("projectRoot").and_then(serde_json::Value::as_str).map(PathBuf::from),
    }
}

pub fn remembered_text(ctx: &osler_core::Ctx, key: &str) -> Option<String> {
    let value = load_value(&path(ctx)).ok()?;
    value.get(key).and_then(serde_json::Value::as_str).map(str::to_owned)
}

/// One choice changed, everything else exactly as it was, including the order
/// the keys were written in: the migration writes this file too, and a save must
/// not quietly reshape what it wrote.
fn merged(existing: Option<&str>, key: &str, value: &str) -> serde_json::Value {
    let mut body = existing
        .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}));
    body[key] = serde_json::Value::String(value.to_string());
    body
}

/// Write one choice and keep the other one as it was.
fn save(ctx: &osler_core::Ctx, key: &str, value: &str) {
    let dir = ctx.platform().config_dir();
    let _ = std::fs::create_dir_all(&dir);
    let existing = std::fs::read_to_string(dir.join(FILE)).ok();
    let body = merged(existing.as_deref(), key, value);
    let _ = std::fs::write(dir.join(FILE), body.to_string());
}

pub fn save_lang(ctx: &osler_core::Ctx, lang: Lang) {
    save(ctx, "lang", if lang.rtl() { "ar" } else { "en" });
}

pub fn save_theme(ctx: &osler_core::Ctx, theme: Theme) {
    save(ctx, "theme", if theme.is_dark() { "dark" } else { "light" });
}

/// Native keeps the selected root across launches without adding a registry entry.
pub fn save_project_root(ctx: &osler_core::Ctx, root: &Path) {
    if let Some(root) = root.to_str() { save(ctx, "projectRoot", root); }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_file_is_a_first_start_not_an_error() {
        let dir = std::env::temp_dir().join(format!("osler-settings-missing-{}", std::process::id()));
        let value = load_value(&dir.join(FILE)).unwrap();
        assert_eq!(value, serde_json::json!({}));
        assert!(decode(&value).lang.is_none());
        assert!(decode(&value).theme.is_none());
        assert!(decode(&value).project_root.is_none());
    }

    #[test]
    fn a_document_that_is_not_an_object_is_refused() {
        let dir = std::env::temp_dir().join(format!("osler-settings-list-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE);
        std::fs::write(&path, "[1, 2, 3]").unwrap();
        assert!(load_value(&path).is_err());
        std::fs::write(&path, "{ not json").unwrap();
        assert!(load_value(&path).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_two_choices_and_the_root_are_read_and_unknown_keys_ignored() {
        let value = serde_json::json!({
            "tauriProfileImported": 1,
            "lang": "ar",
            "theme": "light",
            "projectRoot": "C:/work/instance",
            "somethingElse": "kept"
        });
        let stored = decode(&value);
        assert!(matches!(stored.lang, Some(Lang::Ar)));
        assert!(matches!(stored.theme, Some(Theme::Light)));
        assert_eq!(stored.project_root.unwrap().to_str().unwrap(), "C:/work/instance");
    }

    #[test]
    fn saving_one_choice_keeps_the_others_and_their_order() {
        let existing = r#"{"tauriProfileImported":1,"lang":"ar","theme":"light","projectRoot":"C:/work"}"#;
        let body = merged(Some(existing), "theme", "dark");
        assert_eq!(
            body.to_string(),
            r#"{"tauriProfileImported":1,"lang":"ar","theme":"dark","projectRoot":"C:/work"}"#
        );
    }

    #[test]
    fn saving_into_a_file_that_makes_no_sense_still_writes_the_choice() {
        let body = merged(Some("not json at all"), "lang", "en");
        assert_eq!(body.to_string(), r#"{"lang":"en"}"#);
    }
}
