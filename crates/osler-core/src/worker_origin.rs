//! The address a deployed instance answers on, written into the Worker's vars.
//!
//! Two variables follow the app's origin: `APP_ORIGIN` builds the reset and
//! verify links, and `ALLOWED_ORIGIN` decides which browser origins may call the
//! Worker at all. Both live in `cloudflare/worker/wrangler.toml`, a file the
//! owner also edits by hand, so this writes the two lines and leaves the rest of
//! it - comments, order, indentation - where it was.
//!
//! The site's own address in `public/osler.config.json` follows too, through the
//! same in-place edit as the Worker address.

use std::path::{Path, PathBuf};

/// What the write did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OriginReport {
    /// Whether anything in wrangler.toml changed: writing the same origin twice
    /// leaves the file untouched and says so.
    pub changed: bool,
    pub origin: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OriginError {
    /// The origin is not one we will put in a TOML string.
    Suspicious(String),
    /// There is no Worker directory to write into.
    NoWorkerDir(PathBuf),
    Read(String),
    Write(String),
}

impl OriginError {
    pub fn english(&self) -> String {
        match self {
            OriginError::Suspicious(origin) => format!(
                "Enter a valid origin like https://my-school.pages.dev (no path, no spaces, no quotes): {origin}"
            ),
            OriginError::NoWorkerDir(dir) => {
                format!("Worker directory not found: {}", dir.display())
            }
            OriginError::Read(why) => format!("cannot read wrangler.toml: {why}"),
            OriginError::Write(why) => format!("cannot write wrangler.toml: {why}"),
        }
    }
}

/// Refuse anything that would break out of the TOML string it is written into.
///
/// A quote closes the string, a newline starts a new line of TOML, and a space
/// has no business in an origin. `://` is the cheapest proof it is an origin at
/// all rather than a path someone pasted.
pub fn check_origin(origin: &str) -> Result<String, OriginError> {
    let trimmed = origin.trim();
    if trimmed.is_empty()
        || trimmed.contains('"')
        || trimmed.contains('\n')
        || trimmed.contains('\r')
        || trimmed.contains(' ')
        || !trimmed.contains("://")
    {
        return Err(OriginError::Suspicious(origin.to_string()));
    }
    Ok(trimmed.trim_end_matches('/').to_string())
}

/// Set `KEY = "value"` in a TOML body, returning the new body and whether it
/// changed.
///
/// A commented-out `# KEY = ...` is the template's way of saying "this line
/// belongs here, uncomment it", so it is replaced rather than duplicated. When
/// there is no line at all, the new one goes after `WORKER_URL` if that exists,
/// because the two belong together, and at the end otherwise.
pub fn set_toml_string(text: &str, key: &str, value: &str) -> (String, bool) {
    let want = format!("{key} = \"{value}\"");
    let commented = format!("# {key}");
    let mut out: Vec<String> = Vec::new();
    let mut done = false;
    let mut changed = false;
    for line in text.lines() {
        let trimmed = line.trim_start();
        let is_ours = trimmed.starts_with(&format!("{key} ="))
            || trimmed.starts_with(&format!("{key}="))
            || trimmed.starts_with(&commented);
        if !done && is_ours {
            out.push(want.clone());
            done = true;
            changed = line != want;
        } else {
            out.push(line.to_string());
        }
    }
    if !done {
        let mut inserted = false;
        let mut with_insert: Vec<String> = Vec::with_capacity(out.len() + 1);
        for line in out {
            let after_worker_url = line.trim_start().starts_with("WORKER_URL");
            with_insert.push(line);
            if !inserted && after_worker_url {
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
    let mut body = out.join("\n");
    if text.ends_with('\n') {
        body.push('\n');
    }
    (body, changed)
}

/// Write the app's origin into the Worker's vars and the site's address.
pub fn update_worker_origin(root: &Path, origin: &str) -> Result<OriginReport, OriginError> {
    let origin = check_origin(origin)?;
    let main_dir = root.join("cloudflare").join("worker");
    let path = main_dir.join("wrangler.toml");
    if !path.is_file() {
        return Err(OriginError::NoWorkerDir(main_dir));
    }
    let text = std::fs::read_to_string(&path).map_err(|e| OriginError::Read(e.to_string()))?;
    let (after_app, app_changed) = set_toml_string(&text, "APP_ORIGIN", &origin);
    let (after_allowed, allowed_changed) = set_toml_string(&after_app, "ALLOWED_ORIGIN", &origin);
    let changed = app_changed || allowed_changed;
    if changed {
        std::fs::write(&path, &after_allowed).map_err(|e| OriginError::Write(e.to_string()))?;
    }
    // Best-effort, and by design: a project without a readable config still gets
    // its Worker vars written, because that is the half that gates browser calls.
    let _ = crate::config_edit::set_site_url(root, &origin);
    Ok(OriginReport { changed, origin })
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOML: &str = r#"name = "site-cloud"
main = "src/index.ts"

[vars]
WORKER_URL = "https://site.example.workers.dev"
# APP_ORIGIN = "https://template.example"
ALLOWED_ORIGIN = "https://old.example"
D1_NAME = "site-db"
"#;

    #[test]
    fn an_origin_is_checked_before_it_is_written() {
        for bad in [
            "",
            "   ",
            "https://a b",
            "https://a\"b",
            "https://a\nb",
            "site.example",
            "/relative/path",
        ] {
            assert!(
                matches!(check_origin(bad), Err(OriginError::Suspicious(_))),
                "{bad:?} must be refused"
            );
        }
        assert_eq!(check_origin(" https://a.example/ ").unwrap(), "https://a.example");
        assert!(OriginError::Suspicious("x".into())
            .english()
            .contains("valid origin"));
    }

    #[test]
    fn both_vars_follow_the_origin_and_the_commented_line_is_the_one_used() {
        let (after_app, changed) = set_toml_string(TOML, "APP_ORIGIN", "https://new.example");
        assert!(changed);
        assert!(after_app.contains("APP_ORIGIN = \"https://new.example\""), "{after_app}");
        assert!(!after_app.contains("# APP_ORIGIN"), "{after_app}");
        // Nothing else moved.
        assert!(after_app.contains("WORKER_URL = \"https://site.example.workers.dev\""));
        assert!(after_app.contains("D1_NAME = \"site-db\""));
        let (after_allowed, _) = set_toml_string(&after_app, "ALLOWED_ORIGIN", "https://new.example");
        assert!(after_allowed.contains("ALLOWED_ORIGIN = \"https://new.example\""), "{after_allowed}");
        assert!(!after_allowed.contains("https://old.example"), "{after_allowed}");
    }

    #[test]
    fn a_var_with_no_line_is_inserted_next_to_the_worker_url() {
        let text = "[vars]\nWORKER_URL = \"https://x\"\nD1_NAME = \"d\"\n";
        let (out, changed) = set_toml_string(text, "APP_ORIGIN", "https://y");
        assert!(changed);
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines[1], "WORKER_URL = \"https://x\"");
        assert_eq!(lines[2], "APP_ORIGIN = \"https://y\"");
        assert_eq!(lines[3], "D1_NAME = \"d\"");
    }

    #[test]
    fn writing_the_same_origin_twice_leaves_the_file_alone() {
        let (once, _) = set_toml_string(TOML, "APP_ORIGIN", "https://new.example");
        let (twice, changed) = set_toml_string(&once, "APP_ORIGIN", "https://new.example");
        assert!(!changed);
        assert_eq!(once, twice);
    }

    #[test]
    fn a_project_without_a_worker_directory_is_refused_by_name() {
        let root = std::env::temp_dir().join("osler-origin-no-worker");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let why = update_worker_origin(&root, "https://a.example").unwrap_err();
        assert!(matches!(why, OriginError::NoWorkerDir(_)));
        assert!(why.english().contains("Worker directory not found"), "{:?}", why.english());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// The whole path on disk: the two vars change, the site address follows,
    /// and every other line of the TOML is where it was.
    #[test]
    fn the_files_are_written_and_the_rest_of_the_toml_is_untouched() {
        let root = std::env::temp_dir().join("osler-origin-write");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("cloudflare").join("worker")).unwrap();
        std::fs::create_dir_all(root.join("public")).unwrap();
        std::fs::write(root.join("cloudflare").join("worker").join("wrangler.toml"), TOML).unwrap();
        let config = "{\n  \"site\": {\n    \"name\": \"osler\",\n    \"url\": \"https://old.example\"\n  },\n  \"cloud\": {\n    \"apiUrl\": \"https://w.example\"\n  }\n}\n";
        std::fs::write(crate::config_edit::config_path(&root), config).unwrap();

        let report = update_worker_origin(&root, "https://new.example").unwrap();
        assert!(report.changed);
        assert_eq!(report.origin, "https://new.example");

        let toml = std::fs::read_to_string(root.join("cloudflare").join("worker").join("wrangler.toml")).unwrap();
        assert!(toml.contains("APP_ORIGIN = \"https://new.example\""), "{toml}");
        assert!(toml.contains("ALLOWED_ORIGIN = \"https://new.example\""), "{toml}");
        let toml_restored = toml
            .replace("APP_ORIGIN = \"https://new.example\"", "# APP_ORIGIN = \"https://template.example\"")
            .replace("ALLOWED_ORIGIN = \"https://new.example\"", "ALLOWED_ORIGIN = \"https://old.example\"");
        assert_eq!(toml_restored, TOML);

        let cfg = std::fs::read_to_string(crate::config_edit::config_path(&root)).unwrap();
        assert!(cfg.contains("\"url\": \"https://new.example\""), "{cfg}");
        assert_eq!(cfg.replace("https://new.example", "https://old.example"), config);

        // And a second write of the same origin changes nothing.
        let again = update_worker_origin(&root, "https://new.example").unwrap();
        assert!(!again.changed);
        let _ = std::fs::remove_dir_all(&root);
    }
}
