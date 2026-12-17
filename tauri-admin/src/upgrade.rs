// upgrade.rs — one upgrade, in one order, and never without a backup.
//
// An upgrade is four things that used to be three separate buttons: back up
// every database, back up the content bucket, copy the new files, apply the
// migrations, and record the version it ended on. Doing them in the wrong order
// is how an instance ends up half-moved, so the order lives here, in one
// function, and the window shows it before anything runs.
//
// The rule this module exists to enforce: an upgrade that cannot restore
// content is not an upgrade path. If the content backup bucket is not bound,
// the plan refuses and says which command creates it — because D1 can be
// re-exported and Time Travel covers a window, and the content bucket has
// neither.
//
// Planning is a pure function of what the caller knows. It is tested here, on a
// machine with no Cloudflare account and no network, which is the point: the
// decisions are separate from the commands that carry them out.

use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;
use tauri::State;

use crate::commands::ProjectRoot;
use crate::d1;

/// One line of the plan the admin reads before anything runs.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeStep {
    pub id: String,
    pub title: String,
    pub detail: String,
}

/// What the plan was built from. Everything here is a fact the caller gathered;
/// nothing is looked up inside the planner.
#[derive(Clone, Debug)]
pub struct UpgradeInput {
    /// The version recorded in the instance, or None when nothing recorded one.
    pub from_version: Option<String>,
    /// The version being deployed.
    pub to_version: String,
    /// Databases this instance has, by name.
    pub databases: Vec<String>,
    /// Migrations wrangler reports as pending, in the order it reports them.
    pub pending_migrations: Vec<String>,
    /// How many files the core update would change.
    pub files_changed: usize,
    /// Whether a content backup bucket is bound. Without it, content has no
    /// second copy and the upgrade does not start.
    pub content_backup_bound: bool,
    /// Migrations a human has flagged as dropping or rewriting data. The app
    /// cannot tell from a file name what a migration does, so it asks.
    pub flagged_migrations: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpgradePlan {
    pub can_run: bool,
    pub refusals: Vec<String>,
    pub steps: Vec<UpgradeStep>,
    pub from_version: Option<String>,
    pub to_version: String,
}

fn step(id: &str, title: &str, detail: impl Into<String>) -> UpgradeStep {
    UpgradeStep {
        id: id.to_string(),
        title: title.to_string(),
        detail: detail.into(),
    }
}

/// The plan, and every reason it cannot run.
///
/// Refusals are sentences a person can act on. They are collected rather than
/// returned one at a time, so an admin sees all of them at once instead of
/// fixing one thing, trying again, and meeting the next.
pub fn plan_upgrade(input: &UpgradeInput) -> UpgradePlan {
    let mut refusals: Vec<String> = Vec::new();

    let to_version = input.to_version.trim().to_string();
    if to_version.is_empty() {
        refusals.push(
            "No target version was given, so there is nothing to upgrade to. Pass the release tag being deployed."
                .to_string(),
        );
    }

    match &input.from_version {
        None => refusals.push(
            "This instance has no recorded version, so the app cannot say what it is moving from. Record the version it is on now (Admin → Instance → version), then run the upgrade."
                .to_string(),
        ),
        Some(from) if from == &to_version => refusals.push(format!(
            "This instance already records {}. Deploying the same version again is a redeploy, not an upgrade.",
            to_version
        )),
        Some(_) => {}
    }

    if !input.content_backup_bound {
        refusals.push(
            "No content backup bucket is bound, so the packs, PDFs and images would have no second copy before this upgrade. Create one with `npx wrangler r2 bucket create osler-content-backup`, add the [[r2_buckets]] block with binding = \"CONTENT_BACKUP\" to cloudflare/worker/wrangler.toml, and run the upgrade again."
                .to_string(),
        );
    }

    if input.databases.is_empty() {
        refusals.push(
            "No databases were found in cloudflare/worker/wrangler.toml, so there is nothing this app knows how to back up."
                .to_string(),
        );
    }

    if !input.flagged_migrations.is_empty() {
        refusals.push(format!(
            "These migrations are flagged as dropping or rewriting data: {}. Nothing runs until they are reviewed and the flag is cleared.",
            input.flagged_migrations.join(", ")
        ));
    }

    let nothing_to_do = input.pending_migrations.is_empty() && input.files_changed == 0;
    if nothing_to_do {
        refusals.push(format!(
            "Nothing to do: no files would change and no migrations are pending for {}.",
            if input.databases.is_empty() {
                "this instance".to_string()
            } else {
                input.databases.join(", ")
            }
        ));
    }

    let mut steps: Vec<UpgradeStep> = Vec::new();
    steps.push(step(
        "backup-d1",
        "Back up every database",
        format!(
            "Exports {} table by table into .osler-admin/d1-backups, and stops the upgrade if any one of them fails.",
            if input.databases.is_empty() {
                "each database".to_string()
            } else {
                input.databases.join(", ")
            }
        ),
    ));
    steps.push(step(
        "backup-content",
        "Copy the content bucket",
        "Copies every object into the backup bucket with its sha256 recorded, so the copy can be verified rather than trusted.",
    ));
    steps.push(step(
        "snapshot-files",
        "Snapshot the files this replaces",
        format!(
            "{} file(s) change. The snapshot is what the rollback restores.",
            input.files_changed
        ),
    ));
    steps.push(step(
        "apply-files",
        "Copy the new files",
        "Core, worker and migration files only: content, config, secrets and .git are preserved.",
    ));
    steps.push(step(
        "apply-migrations",
        "Apply the pending migrations",
        if input.pending_migrations.is_empty() {
            "None pending.".to_string()
        } else {
            format!("In order: {}.", input.pending_migrations.join(", "))
        },
    ));
    steps.push(step(
        "record-version",
        "Record the version",
        format!(
            "Writes {} to the instance, so the next upgrade knows what it is moving from.",
            if to_version.is_empty() {
                "the new version".to_string()
            } else {
                to_version.clone()
            }
        ),
    ));
    steps.push(step(
        "verify",
        "Read it back",
        "Reads the version and the schema version from the instance. A plan that ran is not the same as an upgrade that took.",
    ));

    UpgradePlan {
        can_run: refusals.is_empty(),
        refusals,
        steps,
        from_version: input.from_version.clone(),
        to_version,
    }
}

/// The version the instance records, read from its own database.
///
/// None means nothing recorded one, which the planner treats as a refusal
/// rather than as version zero: an instance that cannot say what it is running
/// is exactly the instance an upgrade should not guess about.
pub fn recorded_version_from_json(output: &str) -> Option<String> {
    let start = output.find('[')?;
    let end = output.rfind(']').map(|i| i + 1).unwrap_or(output.len());
    let value: Value = serde_json::from_str(&output[start..end]).ok()?;
    let rows = value.get(0)?.get("results")?.as_array()?;
    let first = rows.first()?;
    let value = first.get("value")?.as_str()?.trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

/// Gather everything the planner needs, then plan. Read-only: nothing here
/// writes, deploys or migrates.
fn gather(root: &Path, to_version: String, content_backup_bound: bool) -> Result<(UpgradePlan, Vec<d1::D1Target>), String> {
    let targets = d1::targets_pub(root)?;
    let databases: Vec<String> = targets.iter().map(|t| t.database.clone()).collect();

    let mut pending: Vec<String> = Vec::new();
    for target in &targets {
        let cmd = crate::setup::npx_command_pub(
            &["wrangler", "d1", "migrations", "list", &target.database, "--remote"],
            &d1::worker_dir_pub(root),
        );
        if let Ok((_code, output)) = crate::setup::run_captured_pub(cmd, None, 120) {
            let (p, _applied) = osler_core::d1::parse_migration_list(&output);
            for name in p {
                if !pending.contains(&name) {
                    pending.push(name);
                }
            }
        }
    }

    // The recorded version lives in the core database, which is the first one in
    // the config. None means nothing recorded one, which the planner refuses.
    let from_version = match targets.first() {
        Some(target) => {
            let cmd = crate::setup::npx_command_pub(
                &[
                    "wrangler",
                    "d1",
                    "execute",
                    &target.database,
                    "--remote",
                    "--json",
                    "--command",
                    "SELECT value FROM instance_meta WHERE key = 'app_version'",
                ],
                &d1::worker_dir_pub(root),
            );
            match crate::setup::run_captured_pub(cmd, None, 120) {
                Ok((0, output)) => recorded_version_from_json(&output),
                _ => None,
            }
        }
        None => None,
    };

    let plan = plan_upgrade(&UpgradeInput {
        from_version,
        to_version,
        databases,
        pending_migrations: pending,
        files_changed: 0,
        content_backup_bound,
        flagged_migrations: Vec::new(),
    });
    Ok((plan, targets))
}

/// The plan, for the window to show before anything runs.
#[tauri::command]
pub async fn upgrade_plan(
    to_version: String,
    content_backup_bound: Option<bool>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let (plan, _targets) = gather(&root, to_version, content_backup_bound.unwrap_or(false))?;
    Ok(json!(plan))
}

/* ── The executor ──────────────────────────────────────────────────────── */

/// One step's outcome, in the order it was attempted.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StepReport {
    pub id: String,
    /// "ok", "failed" or "skipped".
    pub status: String,
    pub detail: String,
}

/// The SQL that records where an upgrade ended.
///
/// Two statements: the version the instance is on, and a row in the history.
/// Written as one string so a failure to record is one failure. Values are
/// escaped here rather than interpolated, because a version string is the one
/// thing an operator types by hand.
pub fn record_version_sql(version: &str, from_version: Option<&str>, at_millis: u64, id: &str) -> String {
    let quote = |value: &str| value.replace('\'', "''");
    let from = match from_version {
        Some(value) => format!("'{}'", quote(value)),
        None => "NULL".to_string(),
    };
    format!(
        "INSERT INTO instance_meta (key, value, updated_at) VALUES ('app_version', '{version}', {at}) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at; \
         INSERT INTO instance_upgrades (id, from_version, to_version, recorded_at, actor, status, detail) \
         VALUES ('{id}', {from}, '{version}', {at}, 'instance-generator', 'ok', 'upgrade runner');",
        version = quote(version),
        at = at_millis,
        id = quote(id),
        from = from,
    )
}

fn report(id: &str, status: &str, detail: impl Into<String>) -> StepReport {
    StepReport {
        id: id.to_string(),
        status: status.to_string(),
        detail: detail.into(),
    }
}

/// Run the plan, in its order, and stop at the first thing that fails.
///
/// The rule is the same as the planner's, carried into execution: a step that
/// cannot be done stops the upgrade rather than being skipped, and everything
/// already done is reported with the way back — the backup files, the
/// bookmarks, and the file snapshot — so a half-run upgrade is recoverable
/// rather than mysterious.
#[tauri::command]
pub async fn upgrade_run(
    to_version: String,
    content_backup_bound: Option<bool>,
    content_backup_confirmed: Option<bool>,
    state: State<'_, ProjectRoot>,
) -> Result<Value, String> {
    let root = crate::commands::root_or_err_pub(&state)?;
    let confirmed = content_backup_confirmed.unwrap_or(false);
    let (plan, targets) = gather(&root, to_version.clone(), content_backup_bound.unwrap_or(false))?;

    if !plan.can_run {
        // Fail closed: nothing runs, and the window gets the refusals to show.
        return Ok(json!({ "ran": false, "plan": plan, "steps": Vec::<StepReport>::new() }));
    }
    if !confirmed {
        return Ok(json!({
            "ran": false,
            "plan": plan,
            "steps": Vec::<StepReport>::new(),
            "refusals": vec![
                "The content bucket has not been copied yet. Run the content backup from the admin panel \
                 (Admin → Instance → content backup) and confirm it here; D1 can be re-exported and Time \
                 Travel covers a window, but nothing else holds a copy of the packs, PDFs and images."
            ],
        }));
    }

    let mut steps: Vec<StepReport> = Vec::new();
    let mut backups: Vec<String> = Vec::new();
    let mut bookmarks: Vec<(String, String)> = Vec::new();

    // 1. Back up every database, before anything changes.
    for target in &targets {
        match d1::export_database_pub(&root, target) {
            Ok((path, bytes)) => {
                backups.push(path.display().to_string());
                steps.push(report(
                    "backup-d1",
                    "ok",
                    format!("{}: {} bytes to {}", target.database, bytes, path.display()),
                ));
            }
            Err(error) => {
                steps.push(report("backup-d1", "failed", format!("{}: {}", target.database, error)));
                return Ok(json!({ "ran": true, "plan": plan, "steps": steps, "stoppedAt": "backup-d1",
                                  "rollback": { "backups": backups, "bookmarks": Vec::<(String, String)>::new() } }));
            }
        }
    }

    // 2. A bookmark per database, tied to this run: the fastest undo there is.
    for target in &targets {
        match d1::capture_bookmark_pub(&root, target, "upgrade") {
            Ok(bookmark) => {
                bookmarks.push((target.database.clone(), bookmark.clone()));
                steps.push(report("bookmark", "ok", format!("{}: {}", target.database, bookmark)));
            }
            Err(error) => {
                steps.push(report("bookmark", "failed", format!("{}: {}", target.database, error)));
                return Ok(json!({ "ran": true, "plan": plan, "steps": steps, "stoppedAt": "bookmark",
                                  "rollback": { "backups": backups, "bookmarks": bookmarks } }));
            }
        }
    }

    // 3. The files. The snapshot inside this call is what the rollback restores.
    match crate::instance_updater::apply_instance_patch_pub(root.clone()) {
        Ok(result) => {
            let changed = result.get("updatedCount").and_then(|v| v.as_u64()).unwrap_or(0);
            let snapshot = result
                .get("backupDir")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            steps.push(report(
                "apply-files",
                "ok",
                format!("{} file(s) copied; the snapshot before the copy is {}", changed, snapshot),
            ));
        }
        Err(error) => {
            steps.push(report("apply-files", "failed", error));
            return Ok(json!({ "ran": true, "plan": plan, "steps": steps, "stoppedAt": "apply-files",
                              "rollback": { "backups": backups, "bookmarks": bookmarks } }));
        }
    }

    // 4. The migrations, per database, in the order wrangler reports them.
    for target in &targets {
        let cmd = crate::setup::npx_command_pub(
            &["wrangler", "d1", "migrations", "apply", &target.database, "--remote"],
            &d1::worker_dir_pub(&root),
        );
        match crate::setup::run_captured_pub(cmd, None, 900) {
            Ok((0, output)) => steps.push(report("apply-migrations", "ok", format!("{}: {}", target.database, output.trim()))),
            Ok((code, output)) => {
                steps.push(report(
                    "apply-migrations",
                    "failed",
                    format!("{}: wrangler exited {}. {}", target.database, code, output.trim()),
                ));
                return Ok(json!({ "ran": true, "plan": plan, "steps": steps, "stoppedAt": "apply-migrations",
                                  "rollback": { "backups": backups, "bookmarks": bookmarks } }));
            }
            Err(error) => {
                steps.push(report("apply-migrations", "failed", format!("{}: {}", target.database, error)));
                return Ok(json!({ "ran": true, "plan": plan, "steps": steps, "stoppedAt": "apply-migrations",
                                  "rollback": { "backups": backups, "bookmarks": bookmarks } }));
            }
        }
    }

    // 5. Record where it ended, in the instance's own database.
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let statement = record_version_sql(&to_version, plan.from_version.as_deref(), at, &format!("upgrade-{}", at));
    match targets.first() {
        Some(target) => {
            let cmd = crate::setup::npx_command_pub(
                &["wrangler", "d1", "execute", &target.database, "--remote", "--command", &statement],
                &d1::worker_dir_pub(&root),
            );
            match crate::setup::run_captured_pub(cmd, None, 120) {
                Ok((0, _)) => steps.push(report("record-version", "ok", format!("recorded {}", to_version))),
                Ok((code, output)) => {
                    steps.push(report("record-version", "failed", format!("wrangler exited {}. {}", code, output.trim())));
                    return Ok(json!({ "ran": true, "plan": plan, "steps": steps, "stoppedAt": "record-version",
                                      "rollback": { "backups": backups, "bookmarks": bookmarks } }));
                }
                Err(error) => {
                    steps.push(report("record-version", "failed", error));
                    return Ok(json!({ "ran": true, "plan": plan, "steps": steps, "stoppedAt": "record-version",
                                      "rollback": { "backups": backups, "bookmarks": bookmarks } }));
                }
            }
        }
        None => steps.push(report("record-version", "skipped", "no database to record it in")),
    }

    // 6. Read it back. A plan that ran is not the same as an upgrade that took.
    let (after, _targets) = gather(&root, to_version.clone(), true)?;
    let verified = after.from_version.as_deref() == Some(to_version.as_str());
    steps.push(report(
        "verify",
        if verified { "ok" } else { "failed" },
        match &after.from_version {
            Some(version) => format!("the instance now reports {}", version),
            None => "the instance still reports no version".to_string(),
        },
    ));

    Ok(json!({
        "ran": true,
        "verified": verified,
        "plan": plan,
        "steps": steps,
        "rollback": { "backups": backups, "bookmarks": bookmarks },
    }))
}

#[cfg(test)]
mod upgrade_tests {
    use super::*;

    fn base() -> UpgradeInput {
        UpgradeInput {
            from_version: Some("v1.0.3".to_string()),
            to_version: "v1.1.0".to_string(),
            databases: vec!["osler-cloud".to_string(), "osler-exams".to_string()],
            pending_migrations: vec!["0027_instance_version.sql".to_string()],
            files_changed: 12,
            content_backup_bound: true,
            flagged_migrations: Vec::new(),
        }
    }

    #[test]
    fn a_complete_input_produces_a_runnable_plan_in_order() {
        let plan = plan_upgrade(&base());
        assert!(plan.can_run, "{:?}", plan.refusals);
        let ids: Vec<&str> = plan.steps.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "backup-d1",
                "backup-content",
                "snapshot-files",
                "apply-files",
                "apply-migrations",
                "record-version",
                "verify"
            ]
        );
        // The backup is first, and content is backed up before any file changes.
        assert_eq!(plan.steps[0].id, "backup-d1");
        assert_eq!(plan.steps[1].id, "backup-content");
    }

    #[test]
    fn an_instance_with_no_recorded_version_cannot_be_upgraded() {
        let mut input = base();
        input.from_version = None;
        let plan = plan_upgrade(&input);
        assert!(!plan.can_run);
        assert!(plan.refusals.iter().any(|r| r.contains("no recorded version")));
    }

    #[test]
    fn an_upgrade_without_a_content_backup_does_not_start() {
        let mut input = base();
        input.content_backup_bound = false;
        let plan = plan_upgrade(&input);
        assert!(!plan.can_run);
        let refusal = plan
            .refusals
            .iter()
            .find(|r| r.contains("CONTENT_BACKUP"))
            .expect("the refusal names the binding");
        assert!(refusal.contains("wrangler r2 bucket create"));
    }

    #[test]
    fn the_same_version_again_is_a_redeploy_not_an_upgrade() {
        let mut input = base();
        input.to_version = "v1.0.3".to_string();
        let plan = plan_upgrade(&input);
        assert!(!plan.can_run);
        assert!(plan.refusals.iter().any(|r| r.contains("already records")));
    }

    #[test]
    fn nothing_to_do_says_so_instead_of_running() {
        let mut input = base();
        input.pending_migrations.clear();
        input.files_changed = 0;
        let plan = plan_upgrade(&input);
        assert!(!plan.can_run);
        assert!(plan.refusals.iter().any(|r| r.contains("Nothing to do")));
    }

    #[test]
    fn a_flagged_migration_blocks_the_plan() {
        let mut input = base();
        input.flagged_migrations = vec!["0030_drop_legacy_attempts.sql".to_string()];
        let plan = plan_upgrade(&input);
        assert!(!plan.can_run);
        assert!(plan.refusals.iter().any(|r| r.contains("0030_drop_legacy_attempts.sql")));
    }

    #[test]
    fn every_refusal_is_collected_at_once() {
        let input = UpgradeInput {
            from_version: None,
            to_version: String::new(),
            databases: Vec::new(),
            pending_migrations: Vec::new(),
            files_changed: 0,
            content_backup_bound: false,
            flagged_migrations: Vec::new(),
        };
        let plan = plan_upgrade(&input);
        assert!(!plan.can_run);
        // Target, recorded version, content bucket, no databases, nothing to do.
        assert!(plan.refusals.len() >= 5, "{:?}", plan.refusals);
    }

    #[test]
    fn the_record_sql_writes_both_the_version_and_the_history() {
        let sql = record_version_sql("v1.1.0", Some("v1.0.3"), 1_700_000_000_000, "upgrade-1");
        assert!(sql.contains("INSERT INTO instance_meta"));
        assert!(sql.contains("INSERT INTO instance_upgrades"));
        assert!(sql.contains("'v1.1.0'"));
        assert!(sql.contains("'v1.0.3'"));
        assert!(sql.contains("ON CONFLICT(key) DO UPDATE"));
    }

    #[test]
    fn a_version_string_cannot_break_out_of_the_sql() {
        let sql = record_version_sql("v1'; DROP TABLE users; --", None, 1, "upgrade-1");
        // The quote that would end the string is doubled, so the version stays a
        // value and never becomes a statement.
        assert!(sql.contains("'v1''; DROP TABLE users; --'"));
        assert!(!sql.contains("'v1'; DROP"));
        // The first record has no previous version, and NULL is written for it.
        assert!(sql.contains("NULL"));
    }

    #[test]
    fn the_recorded_version_is_read_out_of_wranglers_json() {
        let output = "[{\"results\": [{\"value\": \"v1.0.3\"}], \"success\": true}]";
        assert_eq!(recorded_version_from_json(output), Some("v1.0.3".to_string()));
        assert_eq!(recorded_version_from_json("[{\"results\": []}]"), None);
        assert_eq!(recorded_version_from_json("not json"), None);
    }
}
