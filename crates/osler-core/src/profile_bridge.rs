//! Schema for the one-time installed Tauri UI profile handoff. The bridge only
//! carries allowlisted UI preferences. Registry entries, instance folders and
//! credentials already have their own stores and must stay in place.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const FORMAT: &str = "osler-tauri-profile";
pub const VERSION: u8 = 1;
pub const EXPORT_MAX_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TauriProfile {
    format: String,
    version: u8,
    pub lang: Option<String>,
    pub theme: Option<String>,
    pub project_root: Option<String>,
    pub admin_console_base: Option<String>,
    pub actions_repo: Option<String>,
    pub actions_ref: Option<String>,
    pub actions_instance: Option<String>,
    pub migrate_repo: Option<String>,
    pub migrate_ref: Option<String>,
}

impl TauriProfile {
    pub fn parse(bytes: &[u8]) -> Result<Self, &'static str> {
        if bytes.len() > EXPORT_MAX_BYTES {
            return Err("Tauri profile export is too large.");
        }
        let profile: Self =
            serde_json::from_slice(bytes).map_err(|_| "Invalid Tauri profile export.")?;
        if profile.format != FORMAT || profile.version != VERSION {
            return Err("Unsupported Tauri profile export version.");
        }
        if profile
            .lang
            .as_deref()
            .is_some_and(|lang| !matches!(lang, "en" | "ar"))
            || profile
                .theme
                .as_deref()
                .is_some_and(|theme| !matches!(theme, "dark" | "light"))
        {
            return Err("Invalid language or theme in Tauri profile export.");
        }
        for value in profile.preferences().into_iter().filter_map(|(_, v)| v) {
            if value.len() > 8192 || value.trim().is_empty() || value.chars().any(char::is_control)
            {
                return Err("Invalid value in Tauri profile export.");
            }
        }
        if let Some(url) = &profile.admin_console_base {
            let authority = url
                .strip_prefix("https://")
                .or_else(|| url.strip_prefix("http://"))
                .and_then(|rest| rest.split('/').next())
                .unwrap_or_default();
            if authority.is_empty() || authority.contains('@') || url.contains(['?', '#', '\\']) {
                return Err("Invalid admin console URL in Tauri profile export.");
            }
        }
        Ok(profile)
    }

    fn preferences(&self) -> [(&'static str, Option<&str>); 9] {
        [
            ("lang", self.lang.as_deref()),
            ("theme", self.theme.as_deref()),
            ("projectRoot", self.project_root.as_deref()),
            ("adminConsoleBase", self.admin_console_base.as_deref()),
            ("actionsRepo", self.actions_repo.as_deref()),
            ("actionsRef", self.actions_ref.as_deref()),
            ("actionsInstance", self.actions_instance.as_deref()),
            ("migrateRepo", self.migrate_repo.as_deref()),
            ("migrateRef", self.migrate_ref.as_deref()),
        ]
    }

    /// Compute a staged native settings document. This does not write to the
    /// profile or registry. The installer owns committing it with the app.
    /// Repeated entry is a no-op and never overwrites a native choice.
    pub fn stage_settings(&self, existing: Option<&[u8]>) -> Result<Option<Vec<u8>>, &'static str> {
        let mut settings = match existing {
            Some(bytes) => serde_json::from_slice::<Value>(bytes)
                .map_err(|_| "Cannot read existing native settings.")?,
            None => serde_json::json!({}),
        };
        let object = settings
            .as_object_mut()
            .ok_or("Invalid existing native settings.")?;
        if object.contains_key("tauriProfileImported") {
            return match object.get("tauriProfileImported").and_then(Value::as_u64) {
                Some(1) => Ok(None),
                _ => Err("Unknown previous profile import; native settings were left intact."),
            };
        }
        for (key, value) in self.preferences() {
            if let Some(value) = value {
                object
                    .entry(key)
                    .or_insert_with(|| Value::String(value.to_owned()));
            }
        }
        object.insert("tauriProfileImported".into(), Value::from(VERSION));
        let mut result =
            serde_json::to_vec_pretty(&settings).map_err(|_| "Could not stage native settings.")?;
        result.push(b'\n');
        Ok(Some(result))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stages_allowlisted_fields_and_never_overwrites_native_choices() {
        let profile = TauriProfile::parse(
            br#"{
            "format":"osler-tauri-profile","version":1,"lang":"ar","theme":"light",
            "projectRoot":"C:\\Users\\Fixture\\Osler Instance",
            "adminConsoleBase":"http://localhost:3000",
            "actionsRepo":"fixture/osler","actionsRef":"checked-ref","actionsInstance":"primary",
            "migrateRepo":"fixture/secondary","migrateRef":"dev"
        }"#,
        )
        .unwrap();
        let staged = profile
            .stage_settings(Some(br#"{"theme":"dark","preserved":{"key":7}}"#))
            .unwrap()
            .unwrap();
        let settings: Value = serde_json::from_slice(&staged).unwrap();
        assert_eq!(settings["lang"], "ar");
        assert_eq!(settings["theme"], "dark");
        assert_eq!(settings["projectRoot"], r"C:\Users\Fixture\Osler Instance");
        assert_eq!(settings["actionsRepo"], "fixture/osler");
        assert_eq!(settings["migrateRef"], "dev");
        assert_eq!(settings["preserved"]["key"], 7);
        assert_eq!(profile.stage_settings(Some(&staged)), Ok(None));
    }

    #[test]
    fn refuses_corrupt_unknown_or_overbroad_exports_without_replacing_settings() {
        assert!(TauriProfile::parse(br#"{"format":"osler-tauri-profile","version":2}"#).is_err());
        assert!(TauriProfile::parse(
            br#"{"format":"osler-tauri-profile","version":1,"githubToken":"fixture"}"#
        )
        .is_err());
        assert!(TauriProfile::parse(br#"{"format":"osler-tauri-profile","version":1,"adminConsoleBase":"https://user:credential@fixture.invalid"}"#).is_err());
        let valid =
            TauriProfile::parse(br#"{"format":"osler-tauri-profile","version":1}"#).unwrap();
        assert!(valid.stage_settings(Some(b"broken")).is_err());
        assert!(valid
            .stage_settings(Some(br#"{"tauriProfileImported":5}"#))
            .is_err());
    }
}
