// upgrade.rs — one upgrade, in one order, and never without a backup.
//
// An upgrade is four things that used to be three separate buttons: back up
// every database, back up the content bucket, copy the new files, apply the
// migrations, and record the version it ended on. Doing them in the wrong order
// is how an instance ends up half-moved, so the order lives here, in one
// function, and the window shows it before anything runs.
//
// Planning is a pure function of what the caller knows, which is what lets it be
// tested on a machine with no Cloudflare account and no network: the decisions
// are separate from the commands that carry them out. The commands live in
// `upgrade_run`, which gathers these facts, asks this planner, and only then
// touches anything.

use serde::Serialize;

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
    /// Whether a content backup bucket is bound. Read out of the instance's
    /// own wrangler.toml, not asked of the operator: a tick cannot create a
    /// binding, and without one content has no second copy.
    pub content_backup_bound: bool,
    /// Whether the instance credential is saved in the OS vault. The runner
    /// makes and verifies the content copy itself through the instance's
    /// admin API, so without the credential there is no copy this app can
    /// stand behind — only an operator's word, which is not a backup.
    pub credential_saved: bool,
    /// This platform has no OS credential vault the app will use, so
    /// "save it on this screen" would be an instruction nobody here can
    /// follow. The refusal says that instead, once.
    pub credential_vault_unsupported: bool,
    /// The instance's Worker address, when known. The address itself, not
    /// just its existence: it comes out of a config file in the instance
    /// folder, and it is where the vault credential will be sent, so the
    /// plan carries it for the operator to read before anything runs.
    pub worker_address: Option<String>,
    // No restore-proof gate here, deliberately: the native app cannot yet
    // run the rehearsal that writes the proof, so gating on it would make
    // the run button refuse forever with an instruction nobody can follow.
    // The backups and bookmarks this run takes first are the way back it
    // stands behind; when the rehearsal is wired, the gate belongs here.
    /// Reads that failed while gathering. A failed read is not an empty
    /// list: a migration list the app could not read says nothing about what
    /// is pending, and a version it could not read is not version zero.
    pub read_failures: Vec<String>,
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
    /// What the instance's config says about the backup bucket, so the window
    /// can show the fact the plan was built on instead of only its verdict.
    pub content_backup_bound: bool,
    /// Where the credential will be sent, shown in the plan so a config
    /// pointing somewhere unexpected is visible before the run, not after.
    pub worker_address: Option<String>,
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

/// The inputs a caller could not gather. A plan built without them cannot tell
/// "there is no work" from "this window cannot see the work", and those are
/// different things to tell an admin.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Unknowns {
    pub pending_migrations: bool,
    pub files_changed: bool,
}

pub fn plan_upgrade(input: &UpgradeInput) -> UpgradePlan {
    build(input, true)
}

/// The same plan, for a caller that could not gather every input. The difference
/// is one sentence: where the full planner would say there is nothing to do, this
/// one says the work is unknown here.
pub fn plan_upgrade_with_unknowns(input: &UpgradeInput, unknowns: Unknowns) -> UpgradePlan {
    build(
        input,
        !(unknowns.pending_migrations || unknowns.files_changed),
    )
}

fn build(input: &UpgradeInput, work_known: bool) -> UpgradePlan {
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
            "No content backup bucket is bound in cloudflare/worker/wrangler.toml, so the packs, PDFs and images would have no second copy before this upgrade. Create one with `npx wrangler r2 bucket create osler-content-backup`, add the [[r2_buckets]] block with binding = \"CONTENT_BACKUP\" to that file, deploy the Worker, and run the upgrade again."
                .to_string(),
        );
    }

    if input.credential_vault_unsupported {
        refusals.push(
            "This computer has no operating-system credential vault this app can use (Windows Credential Manager or the macOS Keychain), so the instance credential cannot be saved here and the content copy cannot be made or verified from this machine. Nothing was written to a file instead. Run the upgrade from a Windows or macOS machine."
                .to_string(),
        );
    } else if !input.credential_saved {
        refusals.push(
            "No instance credential is saved in this computer's credential vault, so this app cannot make and verify the content copy itself. Mint an admin-scope API token in the instance's admin panel (Admin \u{2192} API tokens) and save it on this screen; it is kept in the operating-system vault, never in a file."
                .to_string(),
        );
    }

    if input.worker_address.is_none() {
        refusals.push(
            "This instance's Worker address is not set (cloud.apiUrl in public/osler.config.json), so the content copy cannot be asked for. Set it on the Cloud services screen, then check the plan again."
                .to_string(),
        );
    }

    for failure in &input.read_failures {
        refusals.push(failure.clone());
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

    let nothing_to_do = input.pending_migrations.is_empty()
        && input.files_changed == 0
        && input.read_failures.is_empty();
    if !work_known {
        refusals.push(
            "This window cannot see which migrations are pending or how many files a core update would change, so it cannot tell whether there is work to do. That is unknown here, not none."
                .to_string(),
        );
    } else if nothing_to_do {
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
        "Copy the content bucket, and verify the copy",
        "Asks the instance itself to copy every object into the backup bucket, then verifies each one against its recorded sha256. The upgrade stops if the copy or the verify does not finish clean.",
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
        content_backup_bound: input.content_backup_bound,
        worker_address: input.worker_address.clone(),
    }
}

/// Whether the instance's config binds a bucket for the content copy.
///
/// The binding is either in the file or it is not, and no tick in a window can
/// change that. Comments are stripped first: a commented-out block is not a
/// binding, and a check a comment can satisfy is worse than no check, because
/// it reports success.
pub fn content_backup_bound_in(config: &str) -> bool {
    // Exact, and in place: the value must be precisely CONTENT_BACKUP (not
    // CONTENT_BACKUP_OLD, not a longer name that contains it) and it must sit
    // in an r2_buckets table, because a `binding` line under [vars] binds
    // nothing and a plan that calls it a backup bucket is a false green.
    let exact = |text: &str| {
        let Some((key, value)) = text.split_once('=') else {
            return false;
        };
        key.trim() == "binding" && matches!(value.trim(), "\"CONTENT_BACKUP\"" | "'CONTENT_BACKUP'")
    };
    let mut in_r2_buckets = false;
    for raw in config.lines() {
        let line = raw.split('#').next().unwrap_or("").trim();
        if line.starts_with('[') {
            // [[r2_buckets]] or an env-scoped [[env.production.r2_buckets]];
            // any other table ends the one before it.
            in_r2_buckets = line.starts_with("[[")
                && line
                    .trim_start_matches('[')
                    .trim_end_matches(']')
                    .trim()
                    .rsplit('.')
                    .next()
                    == Some("r2_buckets");
            continue;
        }
        if in_r2_buckets && exact(line) {
            return true;
        }
        // The inline-table spelling: r2_buckets = [{ binding = "CONTENT_BACKUP", … }]
        if let Some((key, value)) = line.split_once('=') {
            if key.trim().rsplit('.').next() == Some("r2_buckets")
                && value
                    .split([',', '{', '}'])
                    .any(|part| exact(part.trim().trim_matches(['[', ']']).trim()))
            {
                return true;
            }
        }
    }
    false
}

/// The version the instance records, read from its own database.
///
/// None means nothing recorded one, which the planner treats as a refusal
/// rather than as version zero: an instance that cannot say what it is running
/// is exactly the instance an upgrade should not guess about.

#[cfg(test)]
mod upgrade_tests {
    use super::*;

    fn base() -> UpgradeInput {
        UpgradeInput {
            from_version: Some("v1.0.3".to_string()),
            to_version: "v1.1.0".to_string(),
            databases: vec!["osler-cloud".to_string(), "osler-exams".to_string()],
            pending_migrations: vec!["0027_instance_version.sql".to_string()],
            // The real caller computes this from the core-update plan, so 0
            // here would be testing a state the caller cannot produce.
            files_changed: 12,
            content_backup_bound: true,
            credential_saved: true,
            credential_vault_unsupported: false,
            worker_address: Some("https://school.example.workers.dev".to_string()),
            read_failures: Vec::new(),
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
        assert!(plan
            .refusals
            .iter()
            .any(|r| r.contains("no recorded version")));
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
        assert!(plan
            .refusals
            .iter()
            .any(|r| r.contains("0030_drop_legacy_attempts.sql")));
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
            credential_saved: false,
            credential_vault_unsupported: false,
            worker_address: None,
            read_failures: Vec::new(),
            flagged_migrations: Vec::new(),
        };
        let plan = plan_upgrade(&input);
        assert!(!plan.can_run);
        // Target, recorded version, content bucket, credential, address,
        // no databases, nothing to do.
        assert!(plan.refusals.len() >= 7, "{:?}", plan.refusals);
    }

    #[test]
    fn without_the_vault_credential_the_copy_cannot_be_made_here() {
        let mut input = base();
        input.credential_saved = false;
        let plan = plan_upgrade(&input);
        assert!(!plan.can_run);
        assert!(
            plan.refusals.iter().any(|r| r.contains("credential vault")),
            "{:?}",
            plan.refusals
        );
    }

    #[test]
    fn a_platform_without_a_vault_is_told_once_and_not_told_to_save() {
        let mut input = base();
        input.credential_saved = false;
        input.credential_vault_unsupported = true;
        let plan = plan_upgrade(&input);
        assert!(!plan.can_run);
        let vault_refusals: Vec<&String> = plan
            .refusals
            .iter()
            .filter(|r| r.contains("credential"))
            .collect();
        assert_eq!(vault_refusals.len(), 1, "{:?}", plan.refusals);
        assert!(vault_refusals[0].contains("Windows or macOS"));
        assert!(!vault_refusals[0].contains("save it on this screen"));
    }

    #[test]
    fn a_read_that_failed_is_not_nothing_to_do() {
        let mut input = base();
        input.pending_migrations.clear();
        input.files_changed = 0;
        input.read_failures = vec![
            "Could not read the pending migrations for school-db (wrangler exited 1).".to_string(),
        ];
        let plan = plan_upgrade(&input);
        assert!(!plan.can_run);
        assert!(plan
            .refusals
            .iter()
            .any(|r| r.contains("Could not read the pending migrations")));
        assert!(
            !plan.refusals.iter().any(|r| r.contains("Nothing to do")),
            "an unreadable list must not read as nothing to do: {:?}",
            plan.refusals
        );
    }

    #[test]
    fn an_instance_behind_on_files_only_is_not_nothing_to_do() {
        let mut input = base();
        input.pending_migrations.clear();
        input.files_changed = 7;
        let plan = plan_upgrade(&input);
        assert!(plan.can_run, "{:?}", plan.refusals);
        let snapshot = plan
            .steps
            .iter()
            .find(|s| s.id == "snapshot-files")
            .expect("the snapshot step is in the plan");
        assert!(snapshot.detail.contains("7 file(s)"), "{}", snapshot.detail);
    }

    #[test]
    fn a_commented_out_binding_is_not_a_binding() {
        assert!(content_backup_bound_in(
            "[[r2_buckets]]\nbinding = \"CONTENT_BACKUP\"\nbucket_name = \"osler-content-backup\""
        ));
        assert!(!content_backup_bound_in("# binding = \"CONTENT_BACKUP\""));
        assert!(!content_backup_bound_in("binding = \"CONTENT\""));
        assert!(!content_backup_bound_in(""));
        // A longer name that merely contains it, a binding outside an
        // r2_buckets table, and a binding in the table after it: none of
        // these binds a bucket, so none may read as one.
        assert!(!content_backup_bound_in(
            "[[r2_buckets]]\nbinding = \"CONTENT_BACKUP_OLD\""
        ));
        assert!(!content_backup_bound_in(
            "[vars]\nbinding = \"CONTENT_BACKUP\""
        ));
        assert!(!content_backup_bound_in(
            "[[r2_buckets]]\nbinding = \"CONTENT\"\n[vars]\nbinding = \"CONTENT_BACKUP\""
        ));
        assert!(!content_backup_bound_in(
            "[[r2_buckets]]\nbinding_name = \"CONTENT_BACKUP\""
        ));
        // The other spellings wrangler accepts still count.
        assert!(content_backup_bound_in(
            "[[env.production.r2_buckets]]\nbinding = 'CONTENT_BACKUP'"
        ));
        assert!(content_backup_bound_in(
            "r2_buckets = [{ binding = \"CONTENT_BACKUP\", bucket_name = \"osler-content-backup\" }]"
        ));
    }

    #[test]
    fn a_plan_that_could_not_see_the_work_says_unknown_rather_than_none() {
        let mut input = base();
        input.pending_migrations.clear();
        input.files_changed = 0;
        // With every input known, this is the "nothing to do" case.
        let known = plan_upgrade(&input);
        assert!(!known.can_run);
        assert!(known
            .refusals
            .iter()
            .any(|r| r.starts_with("Nothing to do:")));

        // With two of them unknown, the same input must not claim there is no work.
        let unknown = plan_upgrade_with_unknowns(
            &input,
            Unknowns {
                pending_migrations: true,
                files_changed: true,
            },
        );
        assert!(!unknown.can_run);
        assert!(unknown
            .refusals
            .iter()
            .any(|r| r.contains("That is unknown here, not none.")));
        assert!(!unknown
            .refusals
            .iter()
            .any(|r| r.starts_with("Nothing to do:")));
    }
}
