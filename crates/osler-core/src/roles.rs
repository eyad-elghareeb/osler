//! Changing a user's role in the instance's database.
//!
//! Admin is never granted at registration; setting a role is an explicit act by
//! the owner. It is one `UPDATE` against the instance's D1, run through
//! wrangler, and the username in it comes from a text field - so the username is
//! held to the rule the Worker itself enforces at registration, and the quote in
//! the SQL is doubled as well. Both, because this is the one place where a text
//! field reaches a statement.
//!
//! The role set is not written here. `roles_generated.rs` is the Worker's list
//! (cloudflare/worker/src/roles.ts), and `npm run audit:roles` fails when the
//! two disagree. This module used to accept `admin` and `student` only, which
//! silently made `content_admin` - a role the Worker recognises - impossible to
//! set from this window.

use std::path::{Path, PathBuf};

use crate::roles_generated::ROLES;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Updated {
    pub username: String,
    pub role: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RolesError {
    /// Not a username the instance would accept at registration.
    BadUsername(String),
    /// Not a database name.
    BadDatabase(String),
    /// Not a role the instance has.
    BadRole(String),
    NoWorkerDir(PathBuf),
    /// The statement ran but no such user came back.
    NoSuchUser(String),
    Failed { action: String, why: String },
    NotStarted(String),
}

impl RolesError {
    pub fn english(&self) -> String {
        match self {
            RolesError::BadUsername(_) => "Invalid username: use 3-32 letters, digits, dots, dashes or underscores (the same rule the instance uses at registration).".to_string(),
            RolesError::BadDatabase(name) => {
                format!("Invalid D1 database name: {name:?}. Letters, digits and dashes only.")
            }
            RolesError::BadRole(role) => format!(
                "Unknown role {role:?}: the instance has {}.",
                ROLES.join(", ")
            ),
            RolesError::NoWorkerDir(dir) => {
                format!("Worker directory not found: {}", dir.display())
            }
            RolesError::NoSuchUser(user) => format!(
                "No registered user named '{user}' was found. Register that username in the instance, then try again."
            ),
            RolesError::Failed { action, why } => {
                format!("Failed to {action}: {why}")
            }
            RolesError::NotStarted(why) => format!("wrangler could not be started: {why}"),
        }
    }
}

/// The username rule, which is the Worker's own: 3 to 32 characters of letters,
/// digits, dot, dash and underscore.
///
/// It is deliberately the same rule rather than a blocklist of dangerous
/// characters: the username reaches a SQL string and, on Windows, a `cmd /C`
/// command line, where `& | < > ^ % "` are metacharacters even inside quotes.
/// The Worker refuses every character outside this class at registration, so
/// matching it exactly turns no real account away.
pub fn valid_username(value: &str) -> bool {
    let len = value.chars().count();
    (3..=32).contains(&len)
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')
}

/// The statements that change one user's role.
///
/// `users.role` holds only `student` and `admin` (the baseline CHECK constraint
/// allows nothing else), so a content admin is a `student` row plus a
/// `user_scopes` row. This is the desktop twin of the Worker's
/// `roleWritePlan`: the same three cases, written as SQL. Setting a role clears
/// the other half so the two cannot disagree.
pub fn role_sql(username: &str, role: &str) -> String {
    let safe = username.replace('\'', "''");
    let stored = if role == "admin" { "admin" } else { "student" };
    let mut sql = format!(
        "UPDATE users SET role = '{stored}' WHERE username = '{safe}' COLLATE NOCASE RETURNING username;"
    );
    if role == "content_admin" {
        sql.push_str(&format!(
            " INSERT OR IGNORE INTO user_scopes (user_id, scope, granted_at, granted_by) SELECT id, 'content_admin', CAST(unixepoch() AS INTEGER) * 1000, 'admin-app' FROM users WHERE username = '{safe}' COLLATE NOCASE;"
        ));
    } else {
        sql.push_str(&format!(
            " DELETE FROM user_scopes WHERE user_id = (SELECT id FROM users WHERE username = '{safe}' COLLATE NOCASE);"
        ));
    }
    sql
}

/// `wrangler d1 execute <db> --remote --command <sql>`, as arguments.
pub fn execute_args(database: &str, sql: &str) -> Vec<String> {
    [
        "wrangler",
        "d1",
        "execute",
        database,
        "--remote",
        "--command",
        sql,
    ]
    .iter()
    .map(|part| part.to_string())
    .collect()
}

/// Set one user's role. Writes to the owner's database.
pub fn set_role(
    root: &Path,
    database: &str,
    username: &str,
    role: &str,
) -> Result<Updated, RolesError> {
    let user = username.trim().to_string();
    if !valid_username(&user) {
        return Err(RolesError::BadUsername(user));
    }
    if !crate::migrations::valid_database_name(database) {
        return Err(RolesError::BadDatabase(database.to_string()));
    }
    // Any other word would be written into the column as-is, so it is refused
    // here - against the Worker's own list, not a second one written below it.
    if !ROLES.contains(&role) {
        return Err(RolesError::BadRole(role.to_string()));
    }
    let dir = root.join("cloudflare").join("worker");
    if !dir.is_dir() {
        return Err(RolesError::NoWorkerDir(dir));
    }
    let action = if role == "admin" {
        "promote to admin"
    } else {
        "change the role"
    };
    let sql = role_sql(&user, role);
    let args = execute_args(database, &sql);
    let borrowed: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let (code, out) = crate::proc::npx(&borrowed, &dir, 120).map_err(RolesError::NotStarted)?;
    if code != 0 {
        return Err(RolesError::Failed {
            action: action.to_string(),
            why: crate::migrations::last_line(&out),
        });
    }
    // RETURNING gives the username back only when a row matched, which is how a
    // typo is told apart from a successful update.
    if !out.to_ascii_lowercase().contains(&user.to_ascii_lowercase()) {
        return Err(RolesError::NoSuchUser(user));
    }
    Ok(Updated {
        username: user,
        role: role.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The rule mirrors the Worker's validators. If the Worker changes them,
    /// these fail and point at the drift instead of letting the two disagree.
    #[test]
    fn the_username_rule_matches_the_worker() {
        for good in ["admin", "dr.house", "a_b-c.d", "Abc123"] {
            assert!(valid_username(good), "{good} should be accepted");
        }
        for bad in [
            "ab",
            "",
            "with space",
            "üser",
            "a@b",
            "bob&calc",
            "bob|calc",
            "bob>out.txt",
            "bob^calc",
            "bob%PATH%",
            "bob\"x",
            "bob' OR 1=1",
            "bob; DROP TABLE users",
            &"x".repeat(33),
        ] {
            assert!(!valid_username(bad), "{bad:?} must be rejected");
        }
        assert!(RolesError::BadUsername("x".into())
            .english()
            .contains("Invalid username"));
    }

    /// Every role the Worker recognises can be set from this window.
    ///
    /// The regression: this crate accepted `admin` and `student` only, so
    /// `content_admin` - a role the Worker grants and the admin panel offers -
    /// could not be set from the desktop app at all. A valid role now reaches
    /// the worker-directory check, which is as far as a test can go without
    /// starting wrangler; an invalid one is refused before it.
    #[test]
    fn every_worker_role_can_be_set_here() {
        let root = std::env::temp_dir().join("osler-roles-every-role");
        for role in ROLES {
            assert!(
                matches!(set_role(&root, "site-db", "admin", role), Err(RolesError::NoWorkerDir(_))),
                "{role} must be accepted by the desktop role tool"
            );
        }
        assert!(
            ROLES.contains(&"content_admin"),
            "content_admin is the role this crate used to refuse"
        );
        let sentence = RolesError::BadRole("owner".into()).english();
        for role in ROLES {
            assert!(sentence.contains(role), "the refusal should name {role}: {sentence}");
        }
    }

    /// The statement names the role and the user, and a quote in the user cannot
    /// end the string it is in - even though the rule above already refuses one.
    #[test]
    fn the_statement_escapes_its_own_quotes() {
        assert_eq!(
            role_sql("admin", "admin"),
            "UPDATE users SET role = 'admin' WHERE username = 'admin' COLLATE NOCASE RETURNING username; DELETE FROM user_scopes WHERE user_id = (SELECT id FROM users WHERE username = 'admin' COLLATE NOCASE);"
        );
        assert!(role_sql("o'brien", "student").contains("'o''brien'"));
    }

    /// A content admin is stored the only way the schema allows: `student` in
    /// the column, and the tier as a scope row. Writing the tier into the
    /// column is the statement the CHECK constraint refuses.
    #[test]
    fn a_content_admin_is_a_scope_row_not_a_column_value() {
        let sql = role_sql("bob", "content_admin");
        assert!(sql.contains("SET role = 'student'"), "{sql}");
        assert!(sql.contains("INSERT OR IGNORE INTO user_scopes"), "{sql}");
        assert!(sql.contains("'content_admin'"), "{sql}");
        assert!(!sql.contains("role = 'content_admin'"), "{sql}");
        // No % anywhere: the statement rides a cmd /C line on Windows,
        // where a % pair is variable expansion (strftime('%s',…) was).
        for role in ROLES {
            assert!(!role_sql("bob", role).contains('%'), "{role}");
        }
        assert!(role_sql("bob", "admin").contains("DELETE FROM user_scopes"));
        assert!(role_sql("bob", "student").contains("DELETE FROM user_scopes"));
    }

    #[test]
    fn the_command_carries_the_statement_as_one_argument() {
        let args = execute_args("site-db", "SELECT 1;");
        assert_eq!(
            args,
            ["wrangler", "d1", "execute", "site-db", "--remote", "--command", "SELECT 1;"]
        );
    }

    /// Every refusal that can be made before a process starts, is.
    #[test]
    fn refusals_happen_before_wrangler_is_started() {
        let root = std::env::temp_dir().join("osler-roles-refusals");
        assert_eq!(
            set_role(&root, "site-db", "bob&calc", "admin"),
            Err(RolesError::BadUsername("bob&calc".to_string()))
        );
        assert_eq!(
            set_role(&root, "site db", "admin", "admin"),
            Err(RolesError::BadDatabase("site db".to_string()))
        );
        assert!(matches!(
            set_role(&root, "site-db", "admin", "admin"),
            Err(RolesError::NoWorkerDir(_))
        ));
        assert_eq!(
            set_role(&root, "site-db", "admin", "owner"),
            Err(RolesError::BadRole("owner".to_string()))
        );
        assert!(RolesError::NoSuchUser("bob".into())
            .english()
            .contains("No registered user named 'bob'"));
    }
}
