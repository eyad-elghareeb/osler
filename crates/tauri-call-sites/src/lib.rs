// lib.rs — the mirror that lets a Tauri-side change be checked without GTK.
//
// Why this crate exists: `tauri-admin` cannot be compiled on the development
// box at all. `glib-sys` wants the GTK development headers, so `cargo check
// --manifest-path tauri-admin/Cargo.toml` fails before it reaches any of our
// code. That means every change the Tauri app makes against `osler-core` — a
// moved function, a changed signature, a dependency missing from its
// Cargo.toml — compiles nowhere until a CI runner sees it.
//
// That is not hypothetical: three batches of call-throughs shipped with
// `osler-core` never declared in `tauri-admin/Cargo.toml`, and eleven uses of
// it were unresolved in CI while every local check passed.
//
// So each call site in `tauri-admin/src` is mirrored here, with the same
// argument and field names the Tauri code uses, and `cargo check` on this crate
// proves the core still satisfies them. The tests at the bottom keep the mirror
// honest: they read `tauri-admin/src`, collect every `osler_core::` path the app
// actually uses, and fail if one is not mirrored here, or if the Tauri manifest
// stops depending on the core.
//
// This crate is a check, not a library. Nothing ships from it.

use std::path::Path;

pub use osler_core::d1::Target as D1Target;
pub use osler_core::deploy::{DeployLine, DeployState};
pub use osler_core::runner::LogLine;

/// `instance_updater.rs`: list only local-source patch snapshots in Tauri.
pub use osler_core::patch_backups::BackupEntry;

pub fn list_instance_backups(root: &Path) -> Result<Vec<BackupEntry>, String> {
    osler_core::patch_backups::list(root, false)
}

/// `r2_backup.rs`: saved index read and compatible write path.
use osler_core::r2_index::{index_file, read_index, R2Index, R2Object};

pub fn r2_status(root: &Path) -> std::io::Result<serde_json::Value> {
    let _ = index_file(root);
    let index: R2Index = read_index(root)?;
    let objects: Vec<R2Object> = index.objects;
    Ok(serde_json::json!({"configured": !index.bucket.is_empty(), "bucket": index.bucket, "objects": objects}))
}

/// `d1.rs`: local SQL backup lookup and metadata used in migration and R2 views.
pub use osler_core::d1_backups::{backup_stamp, find_backup};
use osler_core::d1_backups::{backup_dir, backup_file_name, backup_is_usable, list_backups_for, read_backups_for};

pub fn sql_backup_metadata(root: &Path, database: &str) -> std::io::Result<Vec<(u64, std::path::PathBuf, u64)>> {
    let dir = backup_dir(root);
    let name = backup_file_name(database, 0);
    let _ = (backup_is_usable(&dir.join(&name)), list_backups_for(&dir, database));
    read_backups_for(&dir, database)
}

/// `d1.rs`: shared bookmark history and UTC formatting for local undo points.
pub use osler_core::d1_bookmarks::{format_epoch, looks_like_bookmark, BookmarkRecord};
use osler_core::d1_bookmarks::bookmark_file;

pub fn undo_points(root: &Path, limit: usize) -> std::io::Result<Vec<BookmarkRecord>> {
    let _ = bookmark_file(root);
    osler_core::d1_bookmarks::read_undo_points(root, limit)
}

/// `d1.rs`: the saved restore-proof location, gate, and read shape.
use osler_core::restore_proof::{proof_file, proof_is_fresh};

pub fn restore_proof(root: &Path, now: u64) -> Result<serde_json::Value, String> {
    let _ = (proof_file(root), proof_is_fresh("", now));
    let proof = osler_core::restore_proof::read(root).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "fresh": proof.as_ref().is_some_and(|p| p.is_fresh(now)),
        "recorded": proof.is_some(),
        "ok": proof.as_ref().is_some_and(|p| p.ok),
        "at": proof.as_ref().map_or(0, |p| p.at),
        "scratch": proof.as_ref().map_or("", |p| p.scratch.as_str()),
        "now": now,
        "ttl": osler_core::restore_proof::PROOF_TTL_SECS,
    }))
}

/// `upgrade.rs`: the upgrade plan reads the same migration list as both windows.
pub fn upgrade_pending_migrations(output: &str) -> Vec<String> {
    osler_core::d1::parse_migration_list(output).0
}

/// `d1.rs`: migration status response shape consumed by Tauri.
pub fn migration_status(root: &Path, database: &str) -> Result<serde_json::Value, String> {
    let status = osler_core::d1::migration_status(root, database).map_err(|e| e.english())?;
    Ok(serde_json::json!({ "database": status.database, "binding": status.binding,
        "pending": status.pending, "applied": status.applied, "raw": status.raw }))
}

/// `commands.rs` — `runner_status`: the JSON the frontend polls.
pub fn runner_status_json() -> serde_json::Value {
    let s = osler_core::runner::status();
    serde_json::json!({
        "kind": s.kind,
        "running": s.running,
        "exitCode": s.exit_code,
        "startedAt": s.started_at,
        "endedAt": s.ended_at,
        "stopRequested": s.stop_requested,
        "logs": s.logs,
    })
}

/// `commands.rs` — `run_build`, `run_start`, `stop_runner`.
pub fn run_the_runner(kind: &str, root: &Path) -> Result<(), String> {
    osler_core::runner::spawn(kind, root)?;
    osler_core::runner::stop();
    Ok(())
}

/// `commands.rs` — `git_status`: the three fields the frontend reads.
pub fn git_status_json(root: &Path) -> Result<serde_json::Value, String> {
    let entries: Vec<serde_json::Value> = osler_core::git::status(root)?
        .into_iter()
        .map(|e| serde_json::json!({ "status": e.status, "path": e.path, "raw": e.raw }))
        .collect();
    Ok(serde_json::json!({ "entries": entries }))
}

/// `commands.rs` — `git_remote` and `git_current_branch`.
pub fn git_facts(root: &Path) -> Result<(String, String), String> {
    let remote = osler_core::git::remote(root)?;
    let branch = osler_core::git::branch(root)?;
    Ok((remote, branch))
}

/// `github.rs` — `gh_dispatch_deploy`: the inputs and the refusals.
pub fn dispatch_deploy(
    token: &str,
    owner: &str,
    repo: &str,
    git_ref: &str,
    dry_run: bool,
) -> Result<serde_json::Value, String> {
    let value = osler_core::github::dispatch_deploy(token, owner, repo, git_ref, dry_run)
        .map_err(|e| e.english())?;
    let inputs = osler_core::github::deploy_dispatch_inputs(dry_run);
    Ok(serde_json::json!({ "dispatch": value, "inputs": inputs }))
}

/// `github.rs` — `gh_create_pr`.
pub fn open_pull(
    token: &str,
    owner: &str,
    repo: &str,
    title: &str,
    head: &str,
    base: &str,
    body: Option<&str>,
) -> Result<serde_json::Value, String> {
    let created = osler_core::github::create_pull(token, owner, repo, title, head, base, body)
        .map_err(|e| e.english())?;
    Ok(serde_json::json!({
        "created": true,
        "number": created.number,
        "htmlUrl": created.html_url,
        "state": created.state,
        "title": created.title,
    }))
}

/// `deploy.rs` — creating a Pages deployment: the address, the body, the answer.
pub fn pages_deployment(account_id: &str, project: &str, branch: &str) -> serde_json::Value {
    let url = osler_core::deploy::deployments_url(account_id, project);
    let body = osler_core::deploy::pages_deployment_body(branch, "BOUNDARY");
    let deployment = osler_core::deploy::parse_deployment(&serde_json::json!({}), account_id, project);
    serde_json::json!({
        "url": url,
        "body": String::from_utf8_lossy(&body).to_string(),
        "id": deployment.id,
        "deploymentUrl": deployment.url,
        "refusal": osler_core::deploy::deployment_refusal(400, "bad"),
    })
}

/// `deploy.rs` — the sealed settings file both windows read and write.
pub fn deploy_settings(root: &Path) -> Result<serde_json::Value, String> {
    let path = osler_core::deploy::config_path(root);
    let read = osler_core::deploy::read_config(root);
    osler_core::deploy::write_config(root, &read)?;
    let sealed = osler_core::secret_store::read(&path).unwrap_or_default();
    let fields = osler_core::deploy::display_fields(root, &read);
    Ok(serde_json::json!({ "path": path, "read": read, "sealedBytes": sealed.len(), "fields": fields }))
}

/// `deploy.rs` — `run_deploy`: the whole sequence, handed to the core.
pub fn run_deploy(provider: &str, root: &Path, cfg: &serde_json::Value) -> Result<String, String> {
    osler_core::deploy::run(provider, root, cfg)
}

/// `setup.rs`: relay deployment and the shared Wrangler name reader.
pub use osler_core::email_relay::EmailWorkerSetup;

pub fn email_relay(root: &Path, setup: EmailWorkerSetup) -> Result<serde_json::Value, String> {
    let _name = osler_core::email_relay::wrangler_name(root);
    osler_core::email_relay::deploy(root, setup)
}

/// `setup.rs` — `setup_promote_admin` / `setup_demote_admin`.
pub fn user_roles(root: &Path) -> Result<serde_json::Value, String> {
    let _valid: bool = osler_core::roles::valid_username("admin");
    let _sql: String = osler_core::roles::role_sql("admin", "admin");
    let _args: Vec<String> = osler_core::roles::execute_args("site-db", "SELECT 1;");
    let updated = osler_core::roles::set_role(root, "site-db", "admin", "admin")
        .map_err(|e| e.english())?;
    Ok(serde_json::json!({ "updated": true, "username": updated.username, "role": updated.role }))
}

/// `setup.rs` — `setup_write_secrets` / `setup_delete_secrets`.
pub fn worker_secrets(root: &Path) -> Result<serde_json::Value, String> {
    let _put: Vec<String> = osler_core::secrets::put_args("GOOGLE_CLIENT_ID");
    let _delete: Vec<String> = osler_core::secrets::delete_args("GOOGLE_CLIENT_ID");
    let _optional: bool = osler_core::secrets::is_optional("TURNSTILE_SECRET_KEY");
    let _gone: bool = osler_core::secrets::already_gone("not found");
    let _names: &[&str] = osler_core::secrets::OPTIONAL_SECRETS;
    osler_core::secrets::put_batch(root, &[("GOOGLE_CLIENT_ID".into(), "value".into())]).map_err(|e| e.english())?;
    osler_core::secrets::delete_batch(root, &["GOOGLE_CLIENT_ID".into()]).map_err(|e| e.english())?;
    Ok(serde_json::json!({ "ok": true }))
}

/// `setup.rs` — `setup_apply_d1_migrations`: the command lines and the refusal.
pub fn d1_migrations(root: &Path, database: &str) -> Result<serde_json::Value, String> {
    let _apply: Vec<String> = osler_core::migrations::apply_args(database);
    let _list: Vec<String> = osler_core::migrations::list_args(database);
    let _valid: bool = osler_core::migrations::valid_database_name(database);
    let _last: String = osler_core::migrations::last_line("a\nb");
    let applied = osler_core::migrations::apply(root, database).map_err(|e| e.english())?;
    Ok(serde_json::json!({ "applied": true, "database": applied.database }))
}

/// `setup.rs` — the captured runner every wrangler question goes through.
pub fn captured(root: &Path) -> Result<(i32, String), String> {
    let mut cmd = osler_core::proc::platform_command("npx", &["--version"], root);
    osler_core::proc::run_captured(&mut cmd, None, 30)
}

/// `setup.rs` — `update_worker_origin`: the two vars and the site address.
pub fn worker_origin(root: &Path) -> Result<serde_json::Value, String> {
    let checked: String = osler_core::worker_origin::check_origin("https://site.example")
        .map_err(|e| e.english())?;
    let (body, changed): (String, bool) =
        osler_core::worker_origin::set_toml_string("[vars]\n", "APP_ORIGIN", &checked);
    let report = osler_core::worker_origin::update_worker_origin(root, &checked)
        .map_err(|e| e.english())?;
    let _site: Result<std::path::PathBuf, osler_core::config_edit::ConfigError> =
        osler_core::config_edit::set_site_url(root, &checked);
    Ok(serde_json::json!({
        "updated": report.changed,
        "origin": report.origin,
        "toml": body,
        "changed": changed,
    }))
}

/// `worker_logs.rs` — the bounded `wrangler tail` capture and its parsing.
pub fn worker_logs(root: &Path) -> Result<serde_json::Value, String> {
    let _args: [&'static str; 4] = osler_core::worker_logs::tail_args();
    let _entries: Vec<osler_core::worker_logs::Entry> =
        osler_core::worker_logs::parse_capture(&["{\"type\":\"welcome\"}".to_string()]);
    let _refusal: String = osler_core::worker_logs::capture_refusal();
    osler_core::worker_logs::capture(root, 10)
}

/// `setup.rs` — `setup_check_health`: the address, the request, the answer.
pub fn worker_health(worker_url: &str) -> Result<serde_json::Value, String> {
    let url: String = osler_core::health::health_url(worker_url).map_err(|e| e.english())?;
    let report = osler_core::health::check_worker_health(worker_url).map_err(|e| e.english())?;
    let _parsed: osler_core::health::HealthReport = report.clone();
    Ok(serde_json::json!({
        "url": url,
        "ok": report.ok,
        "status": report.status,
        "body": report.body,
    }))
}

/// `deploy.rs` — the two deploys that run the project's own npm scripts.
pub fn script_deploy(provider: &str, root: &Path) -> Result<serde_json::Value, String> {
    osler_core::deploy::start_script_deploy(provider, root)
}

/// `deploy.rs` — the full-stack deploy: the plan, its argument list, the start.
pub fn full_stack_deploy(root: &Path) -> Result<serde_json::Value, String> {
    let plan = osler_core::deploy::FullStackPlan {
        origin: "https://site.example",
        project: "site",
        worker_name: "site-cloud",
        d1: "site-db",
        r2: "site-content",
        worker_url: None,
    };
    let _args: Vec<String> = osler_core::deploy::full_stack_args(&plan);
    let _plan: &osler_core::deploy::FullStackPlan = &plan;
    osler_core::deploy::start_full_stack_deploy(root, &plan)
}

/// `deploy.rs` — `build_project` streams its npm output through the core.
pub fn build_stream(root: &Path) -> Result<String, String> {
    osler_core::deploy::stream_command("npm", &["run", "build"], root)
}

/// `deploy.rs` — the deploy state slot, its log, its status and its stop.
pub fn deploy_slot_round_trip() -> serde_json::Value {
    osler_core::deploy::lock().reset("cloudflare_pages");
    osler_core::deploy::log("info", "hello");
    let _started = osler_core::deploy::now_millis();
    let snapshot: DeployState = osler_core::deploy::status();
    let lines: Vec<DeployLine> = snapshot.logs.clone();
    osler_core::deploy::cancel();
    let _stopping: bool = osler_core::deploy::stop_requested();
    let _sentence: String = osler_core::deploy::stopped_error();
    osler_core::deploy::clear_logs();
    let _slot: &'static std::sync::Arc<std::sync::Mutex<DeployState>> = osler_core::deploy::slot();
    serde_json::json!({
        "provider": snapshot.provider,
        "running": snapshot.running,
        "success": snapshot.success,
        "startedAt": snapshot.started_at,
        "endedAt": snapshot.ended_at,
        "logs": lines,
        "resultUrl": snapshot.result_url,
        "error": snapshot.error,
        "stopRequested": snapshot.stop_requested,
    })
}

/// `deploy.rs` — `test_deploy_connection` for Cloudflare Pages.
pub fn test_pages(
    token: &str,
    account_id: &str,
    project: &str,
) -> Result<serde_json::Value, String> {
    let found = osler_core::deploy::test_pages_connection(token, account_id, project)
        .map_err(|e| e.english())?;
    Ok(serde_json::json!({ "ok": true, "details": osler_core::deploy::connection_details(&found) }))
}

/// `github.rs` — `gh_list_prs`: the request and the fields it maps.
pub fn pull_list(token: &str, owner: &str, repo: &str, state: &str) -> Result<serde_json::Value, String> {
    let pulls = osler_core::github::list_pulls(token, owner, repo, state)
        .map_err(|e| e.english())?;
    let compact: Vec<serde_json::Value> = pulls
        .into_iter()
        .map(|pr| {
            serde_json::json!({
                "number": pr.number,
                "title": pr.title,
                "state": pr.state,
                "draft": pr.draft,
                "htmlUrl": pr.html_url,
                "user": pr.user,
                "head": pr.head,
                "headRepo": pr.head_repo,
                "base": pr.base,
                "baseRepo": pr.base_repo,
                "mergeable": pr.mergeable,
                "body": pr.body,
                "updatedAt": pr.updated_at,
            })
        })
        .collect();
    Ok(serde_json::json!({ "prs": compact }))
}

/// `commands.rs` — `git_add`, `git_commit`, `git_push`, `git_pull`.
pub fn git_writes(root: &Path, message: &str) -> Result<serde_json::Value, String> {
    let added = osler_core::git::add(root, &["-A".to_string()])?;
    let committed = osler_core::git::commit(root, message)?;
    let pushed = osler_core::git::push(root).map_err(|f| f.english())?;
    let pulled = osler_core::git::pull(root).map_err(|f| f.english())?;
    Ok(serde_json::json!({
        "added": added,
        "committed": true,
        "message": committed,
        "pushed": true,
        "output": pushed,
        "pulled": true,
        "pullOutput": pulled,
    }))
}

/// `github.rs` — `gh_list_user_repos`: the request and the fields it maps.
pub fn user_repos(token: &str, per_page: u64) -> Result<serde_json::Value, String> {
    let repos =
        osler_core::github::list_user_repos(token, per_page).map_err(|e| e.english())?;
    let compact: Vec<serde_json::Value> = repos
        .into_iter()
        .map(|r| {
            serde_json::json!({
                "id": r.id,
                "fullName": r.full_name,
                "owner": r.owner,
                "description": r.description,
                "private": r.private,
                "fork": r.fork,
                "defaultBranch": r.default_branch,
                "htmlUrl": r.html_url,
                "cloneUrl": r.clone_url,
                "updatedAt": r.updated_at,
                "permissions": r.permissions,
            })
        })
        .collect();
    Ok(serde_json::json!({ "repos": compact }))
}

/// `d1.rs` — `parse_d1_targets` and the database list the Migrations screen reads.
pub fn d1_targets(toml: &str, root: &Path) -> Result<(Vec<D1Target>, Vec<D1Target>), String> {
    Ok((
        osler_core::d1::parse_targets(toml),
        osler_core::d1::targets(root)?,
    ))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::path::{Path, PathBuf};

    fn repo_root() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .canonicalize()
            .expect("the crate sits two levels under the repository root")
    }

    /// Every `osler_core::a::b` path in the Tauri sources.
    fn core_paths_in_the_tauri_app() -> BTreeSet<String> {
        let dir = repo_root().join("tauri-admin/src");
        let mut found = BTreeSet::new();
        let mut stack = vec![dir];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
                    let text = std::fs::read_to_string(&path).unwrap_or_default();
                    for (idx, _) in text.match_indices("osler_core::") {
                        let rest = &text[idx..];
                        let end = rest
                            .find(|c: char| !(c.is_alphanumeric() || c == '_' || c == ':'))
                            .unwrap_or(rest.len());
                        let mut path = rest[..end].trim_end_matches(':').to_string();
                        // `osler_core::d1::Target` is mirrored as the alias
                        // `D1Target`, so compare on module and item.
                        if let Some((_, item)) = path.rsplit_once("::") {
                            if path.matches("::").count() >= 2 {
                                path = format!("osler_core::{item}");
                            }
                        }
                        found.insert(path);
                    }
                }
            }
        }
        found
    }

    /// The whole point of the crate: a call the app makes but the core no longer
    /// answers fails here, on the development box, instead of on a runner.
    #[test]
    fn every_core_call_the_tauri_app_makes_is_mirrored_here() {
        let mirror = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs"),
        )
        .unwrap();
        let mut missing = Vec::new();
        for path in core_paths_in_the_tauri_app() {
            // The alias form (`D1Target`, `LogLine`) carries the item name.
            let item = path.rsplit("::").next().unwrap_or(&path).to_string();
            if !mirror.contains(&path) && !mirror.contains(&item) {
                missing.push(path);
            }
        }
        assert!(
            missing.is_empty(),
            "these osler-core calls are used in tauri-admin but not mirrored here: {missing:?}"
        );
    }

    /// A `#[derive]` left above a `pub use` is E0774, and it has now happened
    /// twice: a struct replaced by a re-export keeps its derive. The app cannot
    /// be compiled here, so the shape is checked here instead.
    #[test]
    fn no_derive_sits_above_a_reexport() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tauri-admin/src");
        let mut offenders = Vec::new();
        for entry in std::fs::read_dir(&src).unwrap().flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("rs") {
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap_or_default();
            let lines: Vec<&str> = text.lines().collect();
            for (i, line) in lines.iter().enumerate() {
                if !line.trim_start().starts_with("#[derive(") {
                    continue;
                }
                // The item the derive applies to is the next non-attribute line.
                for next in lines.iter().skip(i + 1).take(4) {
                    let trimmed = next.trim_start();
                    if trimmed.is_empty() || trimmed.starts_with("#[") || trimmed.starts_with("//")
                    {
                        continue;
                    }
                    if trimmed.starts_with("pub use ") || trimmed.starts_with("use ") {
                        offenders.push(format!(
                            "{}:{} derives above `{}`",
                            path.file_name().unwrap().to_string_lossy(),
                            i + 1,
                            trimmed
                        ));
                    }
                    break;
                }
            }
        }
        assert!(offenders.is_empty(), "derives above a re-export: {offenders:?}");
    }

    /// Every command the app registers must still exist in the source.
    ///
    /// This catches the other half of a bad edit: `main.rs` registering
    /// `github::gh_create_pr` while the function had been overwritten by a
    /// neighbouring one. That compiled nowhere until a runner saw it, and the
    /// core-call mirror above could not see it either.
    #[test]
    fn every_registered_command_has_a_definition() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tauri-admin/src");
        let main = std::fs::read_to_string(src.join("main.rs")).unwrap();
        let start = main.find("generate_handler![").expect("a handler list");
        let rest = &main[start..];
        let end = rest.find(']').expect("the handler list ends");
        let list = &rest["generate_handler![".len()..end];
        // The list carries `//` comments between its entries; a comment is not a
        // command, so the lines are stripped before anything is split.
        let list: String = list
            .lines()
            .map(|line| match line.find("//") {
                Some(idx) => &line[..idx],
                None => line,
            })
            .collect::<Vec<_>>()
            .join("\n");

        let mut missing = Vec::new();
        let mut checked = 0;
        for entry in list.split(',') {
            let entry = entry.trim();
            if entry.is_empty() || entry.contains(char::is_whitespace) {
                continue;
            }
            let (module, function) = match entry.split_once("::") {
                Some((m, f)) => (m.trim().to_string(), f.trim().to_string()),
                None => ("commands".to_string(), entry.to_string()),
            };
            let file = src.join(format!("{module}.rs"));
            let Ok(text) = std::fs::read_to_string(&file) else {
                missing.push(format!("{module}::{function} (no src/{module}.rs)"));
                continue;
            };
            checked += 1;
            if !text.contains(&format!("fn {function}(")) {
                missing.push(format!("{module}::{function}"));
            }
        }
        assert!(checked > 50, "the handler list should be long, saw {checked}");
        assert!(
            missing.is_empty(),
            "registered commands with no definition: {missing:?}"
        );
    }

    /// The mistake that reached CI three times: the app calls the core without
    /// declaring it.
    #[test]
    fn the_tauri_manifest_depends_on_the_core() {
        let manifest = std::fs::read_to_string(repo_root().join("tauri-admin/Cargo.toml")).unwrap();
        assert!(
            manifest.contains("osler-core"),
            "tauri-admin/Cargo.toml must depend on osler-core"
        );
    }
}
