//! Editing one value in an instance's `public/osler.config.json`.
//!
//! The file is the owner's, not ours: it is checked in, hand-edited, and read by
//! the site itself. So a save replaces the value it was asked to replace and
//! leaves every other byte where it was - the key order, the indentation, the
//! comments nobody should have added but may have. A round trip through a JSON
//! map would rewrite the whole file, and whether it keeps the order would then
//! depend on a Cargo feature, which is not a thing a config file should depend
//! on.

use std::path::{Path, PathBuf};

/// Where an instance's config lives, relative to its root.
pub const CONFIG_REL: &str = "public/osler.config.json";

pub fn config_path(root: &Path) -> PathBuf {
    root.join("public").join("osler.config.json")
}

/// A refused edit, with the sentence the window shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfigError {
    /// There is no config file to edit.
    Missing,
    /// The file has no `cloud` object to put the address in.
    NoCloudSection,
    /// The file is not readable as JSON at all.
    NotJson(String),
    /// The address was empty.
    NoValue,
    /// The file could not be written.
    WriteFailed(String),
}

impl ConfigError {
    pub fn english(&self) -> String {
        match self {
            ConfigError::Missing => {
                format!("There is no {CONFIG_REL} in this project, so there is nothing to save into.")
            }
            ConfigError::NoCloudSection => {
                "This project's config has no cloud section to write the Worker address into."
                    .to_string()
            }
            ConfigError::NotJson(why) => {
                format!("{CONFIG_REL} is not readable as JSON: {why}")
            }
            ConfigError::NoValue => "The Worker address is empty.".to_string(),
            ConfigError::WriteFailed(why) => format!("{CONFIG_REL} could not be written: {why}"),
        }
    }
}

/// The JSON string body for `text`, without its surrounding quotes.
fn escaped(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// Where a key's value starts in `text`, searching only inside `from..to`.
///
/// A key is matched as a quoted token followed by a colon, so `"apiUrl"` does
/// not match `"apiUrlOld"`, and the search stays inside the object it was given
/// so a key in a nested object cannot be mistaken for the one at this level.
fn value_start(text: &str, key: &str, from: usize, to: usize) -> Option<usize> {
    let needle = format!("\"{key}\"");
    let mut at = from;
    while let Some(found) = text[at..to].find(&needle) {
        let start = at + found + needle.len();
        let mut rest = text[start..to].trim_start();
        let mut offset = start + (text[start..to].len() - rest.len());
        if rest.starts_with(':') {
            rest = rest[1..].trim_start();
            offset = to - rest.len();
            return Some(offset);
        }
        at = start;
    }
    None
}

/// The byte range of the object that follows a key, `{`..`}` inclusive.
fn object_span(text: &str, key: &str, from: usize, to: usize) -> Option<(usize, usize)> {
    let start = value_start(text, key, from, to)?;
    if !text[start..].starts_with('{') {
        return None;
    }
    let mut depth = 0i32;
    let mut in_string = false;
    let mut escaped_char = false;
    for (index, c) in text[start..to].char_indices() {
        if in_string {
            if escaped_char {
                escaped_char = false;
            } else if c == '\\' {
                escaped_char = true;
            } else if c == '"' {
                in_string = false;
            }
            continue;
        }
        match c {
            '"' => in_string = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some((start, start + index));
                }
            }
            _ => {}
        }
    }
    None
}

/// Set `cloud.apiUrl` in `text`, returning the new file contents.
///
/// Split out from the file handling so the edit itself can be tested against the
/// shapes a real config has: nested objects, arrays, a value that already
/// exists, and a `cloud` object that has no address yet.
pub fn set_cloud_api_url_in(text: &str, url: &str) -> Result<String, ConfigError> {
    set_string_in_section(text, "cloud", "apiUrl", url)
}

/// Set `site.url`, the address the site publishes at. Same edit, same rules.
pub fn set_site_url_in(text: &str, url: &str) -> Result<String, ConfigError> {
    set_string_in_section(text, "site", "url", url)
}

/// Set one string value inside one section object, leaving the file's every
/// other byte alone.
pub fn set_string_in_section(
    text: &str,
    section: &str,
    key: &str,
    value_text: &str,
) -> Result<String, ConfigError> {
    if value_text.trim().is_empty() {
        return Err(ConfigError::NoValue);
    }
    serde_json::from_str::<serde_json::Value>(text)
        .map_err(|e| ConfigError::NotJson(e.to_string()))?;
    let (open, close) =
        object_span(text, section, 0, text.len()).ok_or(ConfigError::NoCloudSection)?;
    let value = format!("\"{}\"", escaped(value_text.trim()));

    if let Some(start) = value_start(text, key, open + 1, close) {
        // Replace the string that is there, quotes and all.
        let end = if text[start..].starts_with('"') {
            let mut escaped_char = false;
            let mut end = None;
            for (index, c) in text[start + 1..].char_indices() {
                if escaped_char {
                    escaped_char = false;
                } else if c == '\\' {
                    escaped_char = true;
                } else if c == '"' {
                    end = Some(start + 1 + index + 1);
                    break;
                }
            }
            end.ok_or_else(|| ConfigError::NotJson("an unterminated string".to_string()))?
        } else {
            // A number or a bare word: replace up to the next comma or brace.
            text[start..]
                .find(|c: char| c == ',' || c == '}')
                .map(|offset| start + offset)
                .unwrap_or(close)
        };
        let mut out = String::with_capacity(text.len() + value.len());
        out.push_str(&text[..start]);
        out.push_str(&value);
        out.push_str(&text[end..]);
        return Ok(out);
    }

    // No address yet: put it first in the cloud object, on its own line, in the
    // indentation the file already uses for that object's keys.
    let inner = &text[open + 1..close];
    let indent = inner
        .lines()
        .find(|line| line.trim_start().starts_with('"'))
        .map(|line| line[..line.len() - line.trim_start().len()].to_string())
        .unwrap_or_else(|| "    ".to_string());
    let insert_at = open + 1;
    let addition = format!("\n{indent}\"{key}\": {value},");
    let mut out = String::with_capacity(text.len() + addition.len());
    out.push_str(&text[..insert_at]);
    out.push_str(&addition);
    out.push_str(&text[insert_at..]);
    Ok(out)
}

/// Save the site's own address into the project's config, touching nothing else.
pub fn set_site_url(root: &Path, url: &str) -> Result<PathBuf, ConfigError> {
    let path = config_path(root);
    let text = std::fs::read_to_string(&path).map_err(|_| ConfigError::Missing)?;
    let edited = set_site_url_in(&text, url)?;
    std::fs::write(&path, edited).map_err(|e| ConfigError::WriteFailed(e.to_string()))?;
    Ok(path)
}

/// Save the Worker address into the project's config, touching nothing else.
pub fn set_cloud_api_url(root: &Path, url: &str) -> Result<PathBuf, ConfigError> {
    let path = config_path(root);
    let text = std::fs::read_to_string(&path).map_err(|_| ConfigError::Missing)?;
    let edited = set_cloud_api_url_in(&text, url)?;
    std::fs::write(&path, edited).map_err(|e| ConfigError::WriteFailed(e.to_string()))?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONFIG: &str = r#"{
  "site": {
    "name": "osler",
    "url": "https://site.example"
  },
  "cloud": {
    "workerName": "site-cloud",
    "apiUrl": "https://old.example",
    "d1Name": "site-db"
  },
  "engines": ["quiz", "flashcards"]
}
"#;

    /// Everything but the address is byte-for-byte what it was: the order of
    /// the keys, the indentation, the arrays.
    #[test]
    fn only_the_address_changes() {
        let edited = set_cloud_api_url_in(CONFIG, "https://new.example").unwrap();
        assert!(edited.contains("\"apiUrl\": \"https://new.example\""), "{edited}");
        assert!(!edited.contains("old.example"), "{edited}");
        let untouched = edited.replace("https://new.example", "https://old.example");
        assert_eq!(untouched, CONFIG);
    }

    /// A key that only starts with the same letters is not the key.
    #[test]
    fn a_lookalike_key_is_not_the_one_we_came_for() {
        let text = r#"{"cloud": {"apiUrlOld": "https://old.example", "apiUrl": "https://x"}}"#;
        let edited = set_cloud_api_url_in(text, "https://new.example").unwrap();
        assert!(edited.contains("\"apiUrlOld\": \"https://old.example\""), "{edited}");
        assert!(edited.contains("\"apiUrl\": \"https://new.example\""), "{edited}");
    }

    /// A cloud object with no address yet gets one, and keeps its own keys.
    #[test]
    fn a_missing_address_is_added_inside_the_cloud_object() {
        let text = r#"{
  "cloud": {
    "workerName": "site-cloud"
  }
}"#;
        let edited = set_cloud_api_url_in(text, "https://new.example").unwrap();
        assert!(edited.contains("\"apiUrl\": \"https://new.example\""), "{edited}");
        assert!(edited.contains("\"workerName\": \"site-cloud\""), "{edited}");
        // And it is valid JSON afterwards.
        let value: serde_json::Value = serde_json::from_str(&edited).unwrap();
        assert_eq!(value["cloud"]["apiUrl"], "https://new.example");
    }

    #[test]
    fn a_config_without_a_cloud_section_is_refused() {
        let text = r#"{"site": {"name": "osler"}}"#;
        assert_eq!(
            set_cloud_api_url_in(text, "https://x"),
            Err(ConfigError::NoCloudSection)
        );
        assert!(ConfigError::NoCloudSection.english().contains("cloud section"));
    }

    #[test]
    fn an_empty_address_is_refused_and_a_bad_file_is_named() {
        assert_eq!(set_cloud_api_url_in(CONFIG, "   "), Err(ConfigError::NoValue));
        assert!(matches!(
            set_cloud_api_url_in("{not json", "https://x"),
            Err(ConfigError::NotJson(_))
        ));
    }

    /// The quote in a value cannot break out of the string it is written into.
    #[test]
    fn a_quote_in_the_address_is_escaped() {
        let edited = set_cloud_api_url_in(CONFIG, "https://x/\"y\"").unwrap();
        let value: serde_json::Value = serde_json::from_str(&edited).unwrap();
        assert_eq!(value["cloud"]["apiUrl"], "https://x/\"y\"");
    }

    /// The whole path: a real file on disk, edited in place.
    #[test]
    fn the_file_is_written_and_the_rest_of_it_is_untouched() {
        let root = std::env::temp_dir().join("osler-config-edit");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("public")).unwrap();
        std::fs::write(config_path(&root), CONFIG).unwrap();
        set_cloud_api_url(&root, "https://new.example").unwrap();
        let after = std::fs::read_to_string(config_path(&root)).unwrap();
        assert!(after.contains("https://new.example"), "{after}");
        assert_eq!(after.replace("https://new.example", "https://old.example"), CONFIG);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_project_without_a_config_is_refused() {
        let root = std::env::temp_dir().join("osler-config-missing");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        assert_eq!(set_cloud_api_url(&root, "https://x"), Err(ConfigError::Missing));
        assert!(ConfigError::Missing.english().contains(CONFIG_REL));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// The site's own address is the same edit against a different section.
    #[test]
    fn the_site_address_is_edited_the_same_way() {
        let edited = set_site_url_in(CONFIG, "https://new.example").unwrap();
        assert!(edited.contains("\"url\": \"https://new.example\""), "{edited}");
        // The cloud address is not the site address: it stays as it was.
        assert!(edited.contains("\"apiUrl\": \"https://old.example\""), "{edited}");
        assert_eq!(
            edited.replace("https://new.example", "https://site.example"),
            CONFIG
        );
    }

    /// A config with no site section is refused by name, not silently skipped.
    #[test]
    fn a_config_without_a_site_section_is_refused() {
        let text = r#"{"cloud": {"apiUrl": "https://x"}}"#;
        assert_eq!(
            set_site_url_in(text, "https://y"),
            Err(ConfigError::NoCloudSection)
        );
    }
}
