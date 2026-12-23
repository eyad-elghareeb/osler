//! Running one upgrade: gather the facts, ask the planner, then carry the
//! plan out in its order and stop at the first thing that fails.
//!
//! Every step reuses the mechanism that already does that job elsewhere in
//! this crate — the table-by-table D1 export, the Time Travel bookmark
//! capture, the core updater's reviewed file plan, the migrations apply, the
//! read-only version probe — so the upgrade is the same work in one order,
//! not a parallel implementation of it. The one step with no existing caller
//! is the content copy: the instance makes and verifies it through its own
//! admin API, authenticated with the admin-scope API token the operator saved
//! in the OS vault (`vault`). That copy used to be an operator's tick; a tick
//! is not a backup, so the runner asks for the copy and reads the verify
//! answer before anything else changes.
//!
//! Nothing here deploys. Copying the new files into the instance folder,
//! applying its migrations and recording the version is the documented
//! upgrade; publishing the copied code stays with Run & Publish, whose
//! reviewed deploy knows about Pages, the Worker script and the git branch
//! this runner must not guess at. The report says so in words.

use std::path::Path;

use serde::Serialize;
use serde_json::{json, Value};

use crate::core_sync::{self, CoreUpdatePlan};
use crate::d1::Target;
use crate::upgrade::{content_backup_bound_in, plan_upgrade, UpgradeInput, UpgradePlan};
use crate::upgrade_probe::{self, RecordedVersion};

/// One step's outcome, in the order it was attempted.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StepReport {
    pub id: String,
    /// "ok" or "failed". There is no "recorded": every step here is one this
    /// app performed and read the answer to, or it stopped the run.
    pub status: String,
    pub detail: String,
}

/// What the operator has to do to get back, written as commands rather than
/// as a word that reads like a button. The app does not run these: restoring
/// every database is a decision with a blast radius, and it belongs to
/// whoever is watching, with the backups named in front of them.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Rollback {
    /// (database, backup file) for every export that finished.
    pub backups: Vec<(String, String)>,
    /// (database, bookmark) for every Time Travel point captured.
    pub bookmarks: Vec<(String, String)>,
    /// The file snapshot the copy left behind, when it got that far.
    pub snapshot_dir: String,
    pub commands: Vec<String>,
    pub how: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeReport {
    /// False when the plan refused and nothing ran.
    pub ran: bool,
    /// True only when the instance was read back reporting the new version.
    pub verified: bool,
    pub plan: UpgradePlan,
    pub steps: Vec<StepReport>,
    pub stopped_at: Option<String>,
    pub rollback: Rollback,
}

/// The facts behind one plan, kept together so the run executes the plan it
/// showed: the same targets, the same reviewed file plan, the same address.
pub struct Gathered {
    pub plan: UpgradePlan,
    pub targets: Vec<Target>,
    pub core_plan: CoreUpdatePlan,
    pub worker_url: Option<String>,
}

/// The instance's Worker address from its own config: `cloud.apiUrl`, with
/// "same-origin" resolved to the site address the way the app resolves it.
/// Only an https address (or http on this machine, for a local instance) is
/// an address a credential may be sent to.
pub fn worker_url(root: &Path) -> Option<String> {
    let text = std::fs::read_to_string(root.join("public").join("osler.config.json")).ok()?;
    let config: Value = serde_json::from_str(&text).ok()?;
    let pick = |section: &str, key: &str| {
        config
            .get(section)
            .and_then(|s| s.get(key))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let raw = pick("cloud", "apiUrl")?;
    let url = if raw == "same-origin" {
        pick("site", "url")?
    } else {
        raw
    };
    let url = url.trim_end_matches('/').to_string();
    address_may_hold_a_credential(&url).then_some(url)
}

/// Whether an address may be sent the instance credential: https anywhere,
/// http only to this machine. The host is parsed and compared exactly —
/// a prefix check would wave `http://localhost.evil.example` through, and
/// userinfo (`https://school.example@evil.example`) would send the token
/// to the host after the @ while reading as the school.
fn address_may_hold_a_credential(url: &str) -> bool {
    if url
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return false;
    }
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    let host = if let Some(ipv6) = authority.strip_prefix('[') {
        match ipv6.split_once(']') {
            Some((host, "")) => host,
            Some((host, port))
                if port.starts_with(':')
                    && port[1..].bytes().all(|b| b.is_ascii_digit())
                    && port.len() > 1 =>
            {
                host
            }
            _ => return false,
        }
    } else {
        match authority.split_once(':') {
            Some((host, port)) => {
                if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
                    return false;
                }
                host
            }
            None => authority,
        }
    };
    if host.is_empty() {
        return false;
    }
    match scheme.to_ascii_lowercase().as_str() {
        "https" => true,
        "http" => matches!(
            host.to_ascii_lowercase().as_str(),
            "localhost" | "127.0.0.1" | "::1"
        ),
        _ => false,
    }
}

/// Gather everything the planner needs. Read-only: nothing here writes,
/// copies, migrates or deploys. Every read that fails becomes a refusal of
/// its own rather than a default, because a broken read and an up-to-date
/// instance must not say the same thing.
pub fn gather(root: &Path, to_version: &str) -> Gathered {
    let mut read_failures: Vec<String> = Vec::new();

    let targets = match crate::d1::targets(root) {
        Ok(targets) => targets,
        Err(why) => {
            read_failures.push(why);
            Vec::new()
        }
    };
    let databases: Vec<String> = targets.iter().map(|t| t.database.clone()).collect();

    let from_version = match upgrade_probe::read_recorded_version(root) {
        Ok(RecordedVersion::Recorded(version)) => Some(version),
        Ok(RecordedVersion::NotRecorded) => None,
        Err(err) => {
            read_failures.push(err.english());
            None
        }
    };

    let pending_migrations = match upgrade_probe::read_pending_migrations(root) {
        Ok(pending) => pending,
        Err(err) => {
            read_failures.push(err.english());
            Vec::new()
        }
    };

    // The files, compared against the release being deployed — the same
    // reviewed plan the Instance Updater applies, pinned to that tag's
    // commit, so the plan and the copy cannot disagree about the work.
    let core_plan = core_sync::build_plan(root, core_sync::DEFAULT_REPO, to_version.trim());
    let files_changed = core_plan.changed.len();
    if let Some(blocker) = &core_plan.blocker {
        read_failures.push(format!(
            "Could not compare this instance's files with {to_version} in {} ({blocker}), so this app cannot say how much the copy would change.",
            core_sync::DEFAULT_REPO
        ));
    }

    let wrangler = std::fs::read_to_string(crate::d1::worker_dir(root).join("wrangler.toml"))
        .unwrap_or_default();

    let (credential_saved, credential_vault_unsupported) =
        match crate::vault::read_instance_token(root) {
            Ok(token) => (token.is_some(), false),
            // The planner carries this refusal itself, in words that do
            // not tell the operator to save a credential this platform
            // cannot hold; pushing it here too said it twice.
            Err(crate::vault::VaultError::Unsupported) => (false, true),
            Err(err) => {
                read_failures.push(err.english());
                (false, false)
            }
        };

    let worker = worker_url(root);
    let plan = plan_upgrade(&UpgradeInput {
        from_version,
        to_version: to_version.trim().to_string(),
        databases,
        pending_migrations,
        files_changed,
        content_backup_bound: content_backup_bound_in(&wrangler),
        credential_saved,
        credential_vault_unsupported,
        worker_address: worker.clone(),
        read_failures,
        flagged_migrations: Vec::new(),
    });

    Gathered {
        plan,
        targets,
        core_plan,
        worker_url: worker,
    }
}

fn report(id: &str, status: &str, detail: impl Into<String>) -> StepReport {
    StepReport {
        id: id.to_string(),
        status: status.to_string(),
        detail: detail.into(),
    }
}

/// A path as one shell argument. A clean path keeps the double quotes the
/// operator is used to seeing; anything that could break out of them
/// (a quote, a $, a backtick, a control character) is single-quoted with
/// embedded single quotes escaped, which POSIX shells and PowerShell both
/// read literally.
fn shell_quoted(path: &str) -> String {
    if path
        .chars()
        .all(|c| !c.is_control() && !matches!(c, '"' | '$' | '`' | '\\'))
    {
        format!("\"{path}\"")
    } else {
        format!("'{}'", path.replace('\'', "'\\''"))
    }
}

/// A value inside a `#` comment line. The comment is only a comment until a
/// newline in the value ends it — after that, the rest of the value is a
/// line of its own in whatever shell the operator pastes into. Control
/// characters become spaces, so a path or a database name can name itself
/// in the comment but cannot write the next command.
fn comment_safe(value: &str) -> String {
    value
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

fn rollback_payload(
    backups: &[(String, String)],
    bookmarks: &[(String, String)],
    snapshot_dir: &str,
) -> Rollback {
    // These lines are written for a person to paste into a shell, so every
    // interpolated value is either held to a charset that cannot break out
    // of its place or quoted. A value that fails its check becomes a
    // comment naming what to do by hand, never a command.
    let mut commands: Vec<String> = Vec::new();
    for (database, path) in backups {
        if crate::migrations::valid_database_name(database)
            && !database.starts_with('-')
            && !path.chars().any(|c| c.is_control())
        {
            commands.push(format!(
                "npx wrangler d1 execute {database} --remote --file {}",
                shell_quoted(path)
            ));
        } else {
            commands.push(format!(
                "# restore the backup at {} into its database by hand: its recorded name cannot be put on a command line safely",
                comment_safe(path)
            ));
        }
    }
    for (database, bookmark) in bookmarks {
        if crate::migrations::valid_database_name(database)
            && !database.starts_with('-')
            && crate::d1_bookmarks::looks_like_bookmark(bookmark)
        {
            commands.push(format!(
                "npx wrangler d1 time-travel restore {database} --bookmark={bookmark}"
            ));
        } else {
            commands.push(format!(
                "# restore {} from its Time Travel bookmark by hand: the recorded bookmark cannot be put on a command line safely",
                comment_safe(database)
            ));
        }
    }
    Rollback {
        backups: backups.to_vec(),
        bookmarks: bookmarks.to_vec(),
        snapshot_dir: snapshot_dir.to_string(),
        commands,
        how: "Run these from cloudflare/worker: the file restore first, the bookmark second. The bookmark is the faster undo and only reaches back a short window; the file is the one that still works tomorrow. The file snapshot, when there is one, holds the files the copy replaced.".to_string(),
    }
}

/// Run the upgrade. The plan is gathered again here, fresh, so what runs is
/// never a plan the window checked against a different instance state; a
/// plan that refuses runs nothing and says why. `progress` hears each step
/// as it finishes, so the window can show the run while it is still running.
pub fn run(root: &Path, to_version: &str, progress: &mut dyn FnMut(&StepReport)) -> UpgradeReport {
    let gathered = gather(root, to_version);
    let plan = gathered.plan.clone();
    let mut steps: Vec<StepReport> = Vec::new();
    let mut backups: Vec<(String, String)> = Vec::new();
    let mut bookmarks: Vec<(String, String)> = Vec::new();
    let mut snapshot_dir = String::new();

    let mut push = |steps: &mut Vec<StepReport>, step: StepReport| {
        progress(&step);
        steps.push(step);
    };
    let stopped = |steps: Vec<StepReport>,
                   stopped_at: &str,
                   backups: &[(String, String)],
                   bookmarks: &[(String, String)],
                   snapshot_dir: &str| UpgradeReport {
        ran: true,
        verified: false,
        plan: plan.clone(),
        steps,
        stopped_at: Some(stopped_at.to_string()),
        rollback: rollback_payload(backups, bookmarks, snapshot_dir),
    };

    if !plan.can_run {
        return UpgradeReport {
            ran: false,
            verified: false,
            plan,
            steps,
            stopped_at: None,
            rollback: rollback_payload(&[], &[], ""),
        };
    }

    // 1. Back up every database, before anything changes.
    for target in &gathered.targets {
        match crate::d1_export::export(root, target) {
            Ok(exported) => {
                backups.push((target.database.clone(), exported.path.display().to_string()));
                push(
                    &mut steps,
                    report(
                        "backup-d1",
                        "ok",
                        format!(
                            "{}: {} bytes to {}",
                            target.database,
                            exported.bytes,
                            exported.path.display()
                        ),
                    ),
                );
            }
            Err(why) => {
                push(
                    &mut steps,
                    report("backup-d1", "failed", format!("{}: {why}", target.database)),
                );
                return stopped(steps, "backup-d1", &backups, &bookmarks, &snapshot_dir);
            }
        }
    }

    // 2. A Time Travel bookmark per database: the fastest undo there is.
    for target in &gathered.targets {
        match crate::d1_bookmarks::capture(root, target, "upgrade") {
            Ok(record) => {
                bookmarks.push((target.database.clone(), record.bookmark.clone()));
                push(
                    &mut steps,
                    report(
                        "bookmark",
                        "ok",
                        format!("{}: {}", target.database, record.bookmark),
                    ),
                );
            }
            Err(why) => {
                push(
                    &mut steps,
                    report("bookmark", "failed", format!("{}: {why}", target.database)),
                );
                return stopped(steps, "bookmark", &backups, &bookmarks, &snapshot_dir);
            }
        }
    }

    // The credential and the address were plan facts; read them again at the
    // step that spends them, so a vault entry removed since the plan was
    // checked stops the run instead of sending nothing.
    let token = match crate::vault::read_instance_token(root) {
        Ok(Some(token)) => token,
        Ok(None) => {
            push(
                &mut steps,
                report(
                    "backup-content",
                    "failed",
                    "The instance credential is no longer in the credential vault, so the content copy was not asked for. Save it again and run the upgrade again; the database backups above are already taken.",
                ),
            );
            return stopped(steps, "backup-content", &backups, &bookmarks, &snapshot_dir);
        }
        Err(err) => {
            push(
                &mut steps,
                report("backup-content", "failed", err.english()),
            );
            return stopped(steps, "backup-content", &backups, &bookmarks, &snapshot_dir);
        }
    };
    let Some(worker) = gathered.worker_url.clone() else {
        push(
            &mut steps,
            report(
                "backup-content",
                "failed",
                "The instance's Worker address is no longer set, so the content copy was not asked for.",
            ),
        );
        return stopped(steps, "backup-content", &backups, &bookmarks, &snapshot_dir);
    };

    // 3. The content copy, made and verified by the instance itself.
    match content_backup(&worker, &token) {
        Ok(detail) => push(&mut steps, report("backup-content", "ok", detail)),
        Err(why) => {
            push(&mut steps, report("backup-content", "failed", why));
            return stopped(steps, "backup-content", &backups, &bookmarks, &snapshot_dir);
        }
    }

    // 4. The files. The snapshot inside apply_plan is what the rollback
    // restores; a part-way copy stops the run with the failures named.
    if gathered.core_plan.changed.is_empty() {
        push(
            &mut steps,
            report(
                "snapshot-files",
                "ok",
                "No files change, so nothing to snapshot.",
            ),
        );
        push(
            &mut steps,
            report("apply-files", "ok", "No files change at this version."),
        );
    } else {
        match core_sync::apply_plan(root, &gathered.core_plan, &mut |_, _, _| {}) {
            Ok(applied) => {
                snapshot_dir = applied.backup_dir.clone();
                push(
                    &mut steps,
                    report(
                        "snapshot-files",
                        "ok",
                        format!("the files being replaced are in {}", applied.backup_dir),
                    ),
                );
                if applied.success {
                    push(
                        &mut steps,
                        report(
                            "apply-files",
                            "ok",
                            format!(
                                "{} file(s) copied; the snapshot before the copy is {}",
                                applied.updated + applied.added,
                                applied.backup_dir
                            ),
                        ),
                    );
                } else {
                    push(
                        &mut steps,
                        report(
                            "apply-files",
                            "failed",
                            format!(
                                "{} file(s) copied, {} did not land: {}",
                                applied.updated + applied.added,
                                applied.failed,
                                applied.failures.join("; ")
                            ),
                        ),
                    );
                    return stopped(steps, "apply-files", &backups, &bookmarks, &snapshot_dir);
                }
            }
            Err(why) => {
                push(&mut steps, report("apply-files", "failed", why));
                return stopped(steps, "apply-files", &backups, &bookmarks, &snapshot_dir);
            }
        }
    }

    // 5. The migrations, per database. Migrations before the Worker is
    // republished: the Worker's runtime self-heal creates some of the same
    // tables and columns, and a migration that then runs into them fails.
    for target in &gathered.targets {
        match crate::migrations::apply(root, &target.database) {
            Ok(_) => push(
                &mut steps,
                report(
                    "apply-migrations",
                    "ok",
                    format!("{}: pending migrations applied", target.database),
                ),
            ),
            Err(err) => {
                push(
                    &mut steps,
                    report(
                        "apply-migrations",
                        "failed",
                        format!("{}: {}", target.database, err.english()),
                    ),
                );
                return stopped(
                    steps,
                    "apply-migrations",
                    &backups,
                    &bookmarks,
                    &snapshot_dir,
                );
            }
        }
    }

    // 6. Record where it ended, through the instance's own audited endpoint.
    match record_version(&worker, &token, &plan.to_version) {
        Ok(()) => push(
            &mut steps,
            report(
                "record-version",
                "ok",
                format!("recorded {}", plan.to_version),
            ),
        ),
        Err(why) => {
            push(&mut steps, report("record-version", "failed", why));
            return stopped(steps, "record-version", &backups, &bookmarks, &snapshot_dir);
        }
    }

    // 7. Read it back. A plan that ran is not the same as an upgrade that took.
    let verified = matches!(
        upgrade_probe::read_recorded_version(root),
        Ok(RecordedVersion::Recorded(ref version)) if version == &plan.to_version
    );
    push(
        &mut steps,
        report(
            "verify",
            if verified { "ok" } else { "failed" },
            if verified {
                format!(
                    "the instance now reports {}. Publish the copied code from Run & Publish to finish putting this version live.",
                    plan.to_version
                )
            } else {
                "the instance does not report the new version yet; read the steps above before doing anything else".to_string()
            },
        ),
    );

    UpgradeReport {
        ran: true,
        verified,
        plan,
        steps,
        stopped_at: if verified {
            None
        } else {
            Some("verify".to_string())
        },
        rollback: rollback_payload(&backups, &bookmarks, &snapshot_dir),
    }
}

/* ── The instance admin API ─────────────────────────────────────────────── */

/// A server-reported reason, safe to show and to keep: the credential
/// redacted wherever it appears, control characters flattened, and the
/// length bounded.
fn server_reason(reason: &str, token: &str) -> String {
    let redacted = if token.is_empty() {
        reason.to_string()
    } else {
        reason.replace(token, "[the saved credential]")
    };
    let flat: String = redacted
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(300)
        .collect();
    flat.trim().to_string()
}

/// One call to the instance. The credential travels in the Authorization
/// header and nowhere else: not in the URL, not in a body, not in an error.
fn call_instance(
    worker_url: &str,
    token: &str,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<Value, String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_read(std::time::Duration::from_secs(120))
        .timeout(std::time::Duration::from_secs(130))
        // The credential goes to the address the config named and nowhere a
        // redirect points: a 3xx is an answer to report, not to follow
        // with the Authorization header attached. Same rule as deploy.rs.
        .redirects(0)
        .build();
    let url = format!("{worker_url}{path}");
    let request = agent
        .request(method, &url)
        .set("Authorization", &format!("Bearer {token}"))
        .set("Content-Type", "application/json");
    let result = match body {
        Some(body) => request.send_json(body.clone()),
        None => request.call(),
    };
    let (status, text) = match result {
        Ok(response) => {
            let status = response.status();
            (status, response.into_string().unwrap_or_default())
        }
        Err(ureq::Error::Status(code, response)) => {
            (code, response.into_string().unwrap_or_default())
        }
        Err(other) => {
            return Err(format!(
                "The instance at {worker_url} could not be reached ({other}), so nothing was asked of it."
            ));
        }
    };
    let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if !(200..300).contains(&status) {
        // The reason is the server's words, shown to the operator and kept
        // in the report. A server that echoes the Authorization header back
        // (broken, or not the instance at all) must not get the credential
        // written into either, and a reason has no business being a page.
        let why = server_reason(
            value
                .get("error")
                .and_then(|e| e.as_str())
                .unwrap_or("no reason was reported"),
            token,
        );
        return Err(match status {
            401 | 403 => format!(
                "The instance refused the saved credential (HTTP {status}: {why}). Mint a new admin-scope API token in its admin panel, save it here, and run the upgrade again."
            ),
            _ => format!("The instance answered HTTP {status}: {why}"),
        });
    }
    Ok(value)
}

/// Copy the content bucket and verify the copy, chunk by chunk, the way the
/// admin panel does. Bounded: a cursor that stops moving is a failure, not
/// a loop, and a verify that reports anything missing or mismatched stops
/// the upgrade before a single file changes.
fn content_backup(worker_url: &str, token: &str) -> Result<String, String> {
    content_backup_with(|body| {
        call_instance(
            worker_url,
            token,
            "POST",
            "/v1/admin/instance/content-backup",
            Some(&body),
        )
    })
}

fn content_backup_with(
    mut post: impl FnMut(Value) -> Result<Value, String>,
) -> Result<String, String> {
    const MAX_PAGES: usize = 10_000;

    let started = post(json!({ "action": "start" }))?;
    if started.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err("The instance did not start a content backup.".to_string());
    }
    // The run id is echoed back to the instance and written into the report
    // the operator reads, so it is held to the shape the instance mints
    // (an opaque id), not whatever a response chooses to put there.
    let run_id = started
        .get("runId")
        .and_then(|v| v.as_str())
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
        .ok_or("The instance started a content backup without naming the run.")?
        .to_string();

    let mut cursor: Option<String> = None;
    let mut objects = 0u64;
    let mut copied = false;
    for _ in 0..MAX_PAGES {
        let chunk = post(json!({ "action": "chunk", "runId": run_id, "cursor": cursor }))?;
        if chunk.get("ok").and_then(|v| v.as_bool()) != Some(true) {
            return Err(
                "A content-backup chunk did not finish, so the copy is not complete.".into(),
            );
        }
        objects = chunk
            .get("objects")
            .and_then(|v| v.as_u64())
            .unwrap_or(objects);
        if chunk.get("done").and_then(|v| v.as_bool()) == Some(true) {
            copied = true;
            break;
        }
        let next = chunk
            .get("cursor")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        if next.is_none() || next == cursor {
            return Err(
                "The content copy stopped making progress before it finished, so it is not a copy this upgrade can stand behind."
                    .to_string(),
            );
        }
        cursor = next;
    }

    if !copied {
        // The page budget ran out with the copy still going. Verifying a
        // copy that never finished would be checking a manifest, not a
        // backup, so this stops here like any other unfinished copy.
        return Err(
            "The content copy needed more pages than this app will walk; it is not complete."
                .into(),
        );
    }

    // Verify page by page until the instance says the whole copy was checked.
    let mut verify_cursor: Option<String> = None;
    let mut checked = 0u64;
    for _ in 0..MAX_PAGES {
        let page = post(json!({
            "action": "verify",
            "runId": run_id,
            "cursor": verify_cursor,
        }))?;
        if page.get("ok").and_then(|v| v.as_bool()) != Some(true) {
            return Err("The content copy could not be verified.".to_string());
        }
        let missing = page
            .get("missing")
            .and_then(|v| v.as_array())
            .map_or(0, |a| a.len());
        let mismatched = page
            .get("mismatched")
            .and_then(|v| v.as_array())
            .map_or(0, |a| a.len());
        if missing > 0 || mismatched > 0 {
            return Err(format!(
                "The content copy did not verify: {missing} object(s) missing and {mismatched} mismatched. Nothing else in this upgrade ran."
            ));
        }
        checked += page.get("checked").and_then(|v| v.as_u64()).unwrap_or(0);
        // `complete` describes the manifest, and is true on every verify
        // page once the copy finished; `done` is the page walk ending. Only
        // both together mean the whole copy was checked.
        if page.get("done").and_then(|v| v.as_bool()) == Some(true) {
            if page.get("complete").and_then(|v| v.as_bool()) != Some(true) {
                return Err(
                    "The content copy's manifest is not marked complete, so the copy is not verified."
                        .to_string(),
                );
            }
            return Ok(format!(
                "{objects} object(s) copied into the backup bucket and verified ({checked} checked, run {run_id})"
            ));
        }
        let next = page
            .get("nextCursor")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        if next.is_none() || next == verify_cursor {
            return Err(
                "Verifying the content copy stopped making progress, so the copy is not verified."
                    .to_string(),
            );
        }
        verify_cursor = next;
    }
    Err("The content copy needed more pages than this app will walk; it is not verified.".into())
}

fn record_version(worker_url: &str, token: &str, version: &str) -> Result<(), String> {
    let answer = call_instance(
        worker_url,
        token,
        "PUT",
        "/v1/admin/instance/version",
        Some(&json!({ "version": version, "note": "native upgrade runner" })),
    )?;
    match answer.get("version").and_then(|v| v.as_str()) {
        Some(recorded) if recorded == version => Ok(()),
        _ => Err(format!(
            "The instance did not confirm recording {version}, so the version record cannot be trusted yet."
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn the_content_copy_walks_chunks_then_verifies_every_page() {
        let calls = RefCell::new(Vec::new());
        let detail = content_backup_with(|body| {
            calls.borrow_mut().push(body.clone());
            Ok(match body["action"].as_str().unwrap() {
                "start" => json!({ "ok": true, "runId": "run-1" }),
                "chunk" if body["cursor"].is_null() => {
                    json!({ "ok": true, "done": false, "cursor": "c1", "objects": 3 })
                }
                "chunk" => json!({ "ok": true, "done": true, "cursor": null, "objects": 5 }),
                // `complete` is the manifest's state and is already true on
                // the first page; the walk ends on `done`, not on it.
                "verify" if body["cursor"].is_null() => json!({
                    "ok": true, "checked": 3, "missing": [], "mismatched": [],
                    "complete": true, "done": false, "nextCursor": "v1"
                }),
                "verify" => json!({
                    "ok": true, "checked": 2, "missing": [], "mismatched": [],
                    "complete": true, "done": true, "nextCursor": null
                }),
                other => panic!("unexpected action {other}"),
            })
        })
        .unwrap();
        assert!(detail.contains("5 object(s)"), "{detail}");
        assert!(detail.contains("verified"), "{detail}");
        assert_eq!(calls.borrow().len(), 5);
    }

    #[test]
    fn a_copy_that_does_not_verify_stops_the_upgrade() {
        let why = content_backup_with(|body| {
            Ok(match body["action"].as_str().unwrap() {
                "start" => json!({ "ok": true, "runId": "run-1" }),
                "chunk" => json!({ "ok": true, "done": true, "objects": 2 }),
                _ => json!({
                    "ok": true, "checked": 2, "missing": ["packs/a.json"],
                    "mismatched": [], "complete": true, "done": true
                }),
            })
        })
        .unwrap_err();
        assert!(why.contains("did not verify"), "{why}");
        assert!(why.contains("Nothing else"), "{why}");
    }

    #[test]
    fn a_stuck_cursor_is_a_failure_not_a_loop() {
        let why = content_backup_with(|body| {
            Ok(match body["action"].as_str().unwrap() {
                "start" => json!({ "ok": true, "runId": "run-1" }),
                _ => json!({ "ok": true, "done": false, "cursor": "same", "objects": 1 }),
            })
        })
        .unwrap_err();
        assert!(why.contains("stopped making progress"), "{why}");
    }

    #[test]
    fn the_worker_address_comes_from_the_instance_config() {
        let dir = tempfile::tempdir().unwrap();
        let public = dir.path().join("public");
        std::fs::create_dir_all(&public).unwrap();
        let write = |text: &str| {
            std::fs::write(public.join("osler.config.json"), text).unwrap();
        };
        write(r#"{"cloud":{"apiUrl":"https://school.example.workers.dev/"}}"#);
        assert_eq!(
            worker_url(dir.path()).as_deref(),
            Some("https://school.example.workers.dev")
        );
        write(r#"{"cloud":{"apiUrl":"same-origin"},"site":{"url":"https://school.example"}}"#);
        assert_eq!(
            worker_url(dir.path()).as_deref(),
            Some("https://school.example")
        );
        // A credential is never sent over plain http to a remote host.
        write(r#"{"cloud":{"apiUrl":"http://school.example"}}"#);
        assert_eq!(worker_url(dir.path()), None);
        write(r#"{"cloud":{"apiUrl":"http://127.0.0.1:8787"}}"#);
        assert_eq!(
            worker_url(dir.path()).as_deref(),
            Some("http://127.0.0.1:8787")
        );
        write(r#"{}"#);
        assert_eq!(worker_url(dir.path()), None);
    }

    #[test]
    fn a_host_that_only_starts_like_localhost_gets_no_credential() {
        // Prefix checks wave all of these through; the host is parsed and
        // compared exactly, and userinfo is refused outright.
        for bad in [
            "http://localhost.evil.example",
            "http://localhost.evil.example:8787",
            "http://127.0.0.1.evil.example",
            "https://school.example@evil.example",
            "http://user@localhost:8787",
            "https://",
            "ftp://school.example",
            "https://school.example:port",
        ] {
            assert!(!address_may_hold_a_credential(bad), "{bad} must be refused");
        }
        for good in [
            "https://school.example.workers.dev",
            "https://school.example:8443",
            "http://localhost:8787",
            "http://127.0.0.1:8787",
            "http://[::1]:8787",
        ] {
            assert!(address_may_hold_a_credential(good), "{good} must pass");
        }
    }

    #[test]
    fn rollback_commands_quote_paths_and_refuse_unquotable_values() {
        let rollback = rollback_payload(
            &[
                ("school-db".into(), "/backups/a b.sql".into()),
                ("school-db".into(), "/backups/$(whoami).sql".into()),
                ("bad;name".into(), "/backups/x.sql".into()),
            ],
            &[
                (
                    "school-db".into(),
                    "01234567-89ab-cdef-0123-456789abcdef".into(),
                ),
                ("school-db".into(), "x; rm -rf /".into()),
            ],
            "",
        );
        assert!(
            rollback.commands[0].contains("--file \"/backups/a b.sql\""),
            "{}",
            rollback.commands[0]
        );
        // A command substitution cannot break out of its argument.
        assert!(
            rollback.commands[1].contains("--file '/backups/$(whoami).sql'"),
            "{}",
            rollback.commands[1]
        );
        // Values that fail their charset become comments, not commands.
        assert!(
            rollback.commands[2].starts_with("# "),
            "{}",
            rollback.commands[2]
        );
        assert!(rollback.commands[3].contains("--bookmark=01234567-89ab-cdef-0123-456789abcdef"));
        assert!(
            rollback.commands[4].starts_with("# "),
            "{}",
            rollback.commands[4]
        );
        assert!(!rollback
            .commands
            .iter()
            .any(|c| c.contains("rm -rf") && !c.starts_with('#')));
    }

    #[test]
    fn a_newline_in_a_value_cannot_write_the_next_rollback_line() {
        // The fallback lines are comments meant to be pasted with the rest.
        // A newline inside the value would end the comment and leave the
        // remainder as a command of its own, so it is flattened — and a
        // path carrying one never becomes a command at all.
        let rollback = rollback_payload(
            &[
                ("bad;name".into(), "/backups/x.sql\nrm -rf /".into()),
                ("school-db".into(), "/backups/y.sql\nrm -rf /".into()),
            ],
            &[("db\nrm -rf /".into(), "not-a-bookmark".into())],
            "",
        );
        for command in &rollback.commands {
            assert!(!command.contains('\n'), "{command:?}");
            assert!(
                command.starts_with("# ") || !command.contains("rm -rf"),
                "{command}"
            );
        }
        assert!(
            rollback.commands[1].starts_with("# "),
            "{}",
            rollback.commands[1]
        );
    }

    #[test]
    fn a_copy_that_never_finishes_is_not_verified_anyway() {
        // Every chunk advances and none finishes: the page budget ends the
        // walk, and the verify must not run against the unfinished copy.
        let mut page = 0u64;
        let why = content_backup_with(|body| {
            Ok(match body["action"].as_str().unwrap() {
                "start" => json!({ "ok": true, "runId": "run-1" }),
                "chunk" => {
                    page += 1;
                    json!({ "ok": true, "done": false, "cursor": format!("c{page}"), "objects": page })
                }
                other => panic!("{other} must not run on an unfinished copy"),
            })
        })
        .unwrap_err();
        assert!(why.contains("not complete"), "{why}");
    }

    #[test]
    fn a_server_reason_cannot_carry_the_credential_into_the_report() {
        let token = "osler_mcp_0123456789abcdefABCDEF-_";
        let why = server_reason(&format!("refused Bearer {token}\nsecond line"), token);
        assert!(!why.contains(token), "{why}");
        assert!(!why.contains('\n'), "{why}");
        assert!(server_reason(&"x".repeat(1000), token).len() <= 300);
    }

    #[test]
    fn the_way_back_is_written_out_as_commands() {
        let rollback = rollback_payload(
            &[("school-db".into(), "/backups/school-db.sql".into())],
            &[(
                "school-db".into(),
                "01234567-89ab-cdef-0123-456789abcdef".into(),
            )],
            "/instance/.osler-backup/core-1",
        );
        assert_eq!(rollback.commands.len(), 2);
        assert!(rollback.commands[0].contains("--file \"/backups/school-db.sql\""));
        assert!(rollback.commands[1].contains("time-travel restore school-db"));
        assert!(rollback.how.contains("cloudflare/worker"));
    }

    #[test]
    fn a_plan_that_refuses_runs_nothing() {
        // An empty folder: no databases, no version, no credential, no proof.
        // The runner must refuse before touching anything — and say why.
        let dir = tempfile::tempdir().unwrap();
        let report = run(dir.path(), "v1.1.0", &mut |_| {
            panic!("no step may run on a refused plan")
        });
        assert!(!report.ran);
        assert!(!report.verified);
        assert!(report.steps.is_empty());
        assert!(
            !report.plan.refusals.is_empty(),
            "{:?}",
            report.plan.refusals
        );
    }
}
