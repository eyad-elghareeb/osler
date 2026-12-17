//! Native TOML adapter for the shared D1 review and its refusal messages.

use std::path::{Path, PathBuf};

use osler_core::d1_guard::{self, Candidate, Refusal, Review};
use toml_edit::{DocumentMut, Table};

pub fn review(root: &Path, name: &str) -> Result<Review, Refusal> {
    let path = osler_core::d1::worker_dir(root).join("wrangler.toml");
    let source = std::fs::read_to_string(path).map_err(|_| Refusal::InvalidProject)?;
    d1_guard::review(root, candidate(&source, name)?)
}

fn string<'a>(table: &'a Table, key: &str) -> Option<&'a str> {
    table.get(key).and_then(|value| value.as_str())
}

fn candidate(source: &str, selection: &str) -> Result<Candidate, Refusal> {
    let doc = source
        .parse::<DocumentMut>()
        .map_err(|_| Refusal::UnsupportedConfig)?;
    if doc
        .get("compliance_region")
        .is_some_and(|item| item.as_str() != Some("public"))
    {
        return Err(Refusal::UnsupportedConfig);
    }
    let targets = doc
        .get("d1_databases")
        .and_then(|item| item.as_array_of_tables())
        .ok_or(Refusal::UnsupportedConfig)?;
    let mut matching = targets
        .iter()
        .filter(|table| string(table, "database_name") == Some(selection));
    let target = matching.next().ok_or(Refusal::UnsupportedConfig)?;
    if matching.next().is_some() {
        return Err(Refusal::UnsupportedConfig);
    }
    let binding = string(target, "binding").ok_or(Refusal::UnsupportedConfig)?;
    // Wrangler resolves the first matching name OR binding. Reject collisions
    // against either field in the rest of the config before using the binding.
    if targets
        .iter()
        .filter(|t| {
            string(t, "binding") == Some(binding) || string(t, "database_name") == Some(binding)
        })
        .count()
        != 1
    {
        return Err(Refusal::UnsupportedConfig);
    }
    if [
        "migrations_pattern",
        "migrations_table",
        "database_internal_env",
    ]
    .iter()
    .any(|key| target.contains_key(key))
    {
        return Err(Refusal::UnsupportedConfig);
    }
    let id = string(target, "database_id")
        .filter(|id| !id.trim().is_empty())
        .ok_or(Refusal::MissingDatabaseId)?;
    let account = match doc.get("account_id") {
        Some(value) => Some(value.as_str().ok_or(Refusal::UnsupportedConfig)?.to_owned()),
        None => None,
    };
    let migration_dir = match target.get("migrations_dir") {
        Some(value) => value.as_str().ok_or(Refusal::UnsupportedConfig)?,
        None => "migrations",
    };
    Ok(Candidate {
        name: selection.to_owned(),
        binding: binding.to_owned(),
        id: id.to_owned(),
        account,
        migration_dir: PathBuf::from(migration_dir),
        config_hash: d1_guard::config_hash(source.as_bytes()),
    })
}

pub fn reason(error: &Refusal) -> &'static str {
    match error {
        Refusal::InvalidProject => "d1Guard.badProject",
        Refusal::UnsupportedConfig => "d1Guard.unsupported",
        Refusal::MissingDatabaseId => "d1Guard.needId",
        Refusal::MissingAccountId => "d1Guard.needAccount",
        Refusal::UnsupportedWrangler => "d1Guard.needWrangler",
        Refusal::Changed => "d1Guard.changed",
        Refusal::UnknownIdentity => "d1Guard.unknownIdentity",
        Refusal::IdentityMismatch => "d1Guard.wrongIdentity",
        Refusal::UnknownHistory => "d1Guard.unknownHistory",
        Refusal::UnreadableFiles => "d1Guard.unreadableFiles",
        Refusal::NothingPending => "migrations.noPending",
        Refusal::BookmarkUnavailable => "d1Guard.noBookmark",
        Refusal::BookmarkNotSaved => "d1Guard.unsavedBookmark",
        Refusal::CouldNotStage => "d1Guard.stageFailed",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const TARGET: &str = r#"
[[d1_databases]]
binding = "DB"
database_name = "school-db"
database_id = "01234567-0123-0123-0123-0123456789ab"
"#;

    #[test]
    fn the_default_declaration_has_one_explicit_id_and_cannot_use_a_comment() {
        let config = format!("# database_id = \"wrong\"\n{TARGET}");
        let spec = candidate(&config, "school-db").unwrap();
        assert_eq!(spec.id, "01234567-0123-0123-0123-0123456789ab");
        assert_eq!(spec.migration_dir, PathBuf::from("migrations"));
        let missing = TARGET.replace("database_id", "# database_id");
        assert_eq!(
            candidate(&missing, "school-db"),
            Err(Refusal::MissingDatabaseId)
        );
        assert_eq!(
            candidate(TARGET, "other-db"),
            Err(Refusal::UnsupportedConfig)
        );
    }

    #[test]
    fn custom_patterns_and_name_binding_collisions_refuse() {
        let custom = format!("{TARGET}\nmigrations_pattern = \"migrations/*/migration.sql\"\n");
        assert_eq!(
            candidate(&custom, "school-db"),
            Err(Refusal::UnsupportedConfig)
        );
        let ambiguous =
            format!("{TARGET}\n[[d1_databases]]\nbinding = \"EXAMS_DB\"\ndatabase_name = \"DB\"\n");
        assert_eq!(
            candidate(&ambiguous, "school-db"),
            Err(Refusal::UnsupportedConfig)
        );
    }
}
