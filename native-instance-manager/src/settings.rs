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

/// Write one choice and keep the other one as it was.
fn save(ctx: &osler_core::Ctx, key: &str, value: &str) {
    let dir = ctx.platform().config_dir();
    let _ = std::fs::create_dir_all(&dir);
    let mut body = std::fs::read_to_string(dir.join(FILE))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}));
    body[key] = serde_json::Value::String(value.to_string());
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
