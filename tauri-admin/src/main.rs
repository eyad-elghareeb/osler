// main.rs — Tauri boot for the Osler admin dashboard.
//
// The app starts with no project root selected. The frontend calls
// `pick_project_root` on launch (and from Settings) to bind the app to an
// Osler project folder. All subsequent commands operate relative to that root.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use osler_admin_lib::commands::{ProjectRoot, RunnerState};
use osler_admin_lib::{cf_limits, commands, config, core_sync, d1, deploy, github, health, instance_updater, instances, prereq, setup, worker_logs};
use std::sync::Arc;

/// Run one command line and return the exit code, or None when there is no
/// command line and the window should open. A command line and a button reach
/// the same dispatches, so they cannot behave differently.
fn cli_entry() -> Option<i32> {
    use osler_admin_lib::cli::{self, Parsed};
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        return None;
    }
    match cli::parse(&args) {
        Ok(Parsed::Help) => {
            println!("{}", cli::USAGE);
            Some(0)
        }
        Ok(Parsed::Run(request)) => {
            let config_dir = osler_admin_lib::cli_run::config_dir(osler_admin_lib::cli_run::APP_IDENTIFIER);
            match osler_admin_lib::cli_run::run(request.clone(), config_dir.as_deref()) {
                Ok(outcome) => {
                    if request.json {
                        let printed = serde_json::to_string_pretty(&outcome.json)
                            .unwrap_or_else(|_| outcome.json.to_string());
                        println!("{}", printed);
                    } else {
                        println!("{}", outcome.text);
                    }
                    Some(0)
                }
                Err(message) => {
                    eprintln!("{}", message);
                    Some(1)
                }
            }
        }
        Err(message) => {
            eprintln!("{}", message);
            Some(2)
        }
    }
}

fn main() {
    if let Some(code) = cli_entry() {
        std::process::exit(code);
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_process::init())
        .manage(ProjectRoot(Arc::new(std::sync::Mutex::new(None))))
        .manage(RunnerState::default())
        .invoke_handler(tauri::generate_handler![
            // Project / picker
            commands::set_project_root,
            commands::project_state,
            // File CRUD
            commands::list_files,
            commands::load_file,
            commands::save_file,
            commands::create_file,
            commands::create_folder,
            commands::delete_path,
            commands::move_path,
            commands::rename_path,
            // Build / start
            commands::run_build,
            commands::run_start,
            commands::install_project_dependencies,
            commands::stop_runner,
            commands::runner_status,
            // Git — basic (status/add/commit/push/pull/remote)
            commands::git_status,
            commands::git_add,
            commands::git_commit,
            commands::git_push,
            commands::git_pull,
            commands::git_remote,
            // Git — extended (branch/checkout/push_branch/list_branches/clone/remote/fetch)
            commands::git_repo_identity,
            commands::git_create_branch,
            commands::git_checkout,
            commands::git_push_branch,
            commands::git_list_branches,
            commands::git_current_branch,
            commands::git_add_remote,
            commands::git_fetch_remote,
            commands::git_clone,
            // GitHub — OAuth sign-in, repos, fork, PR workflow
            github::gh_get_oauth_config,
            github::gh_set_oauth_config,
            github::gh_sign_in,
            github::gh_sign_out,
            github::gh_auth_status,
            github::gh_list_user_repos,
            github::gh_get_repo_info,
            github::gh_fork_repo,
            github::gh_create_pr,
            github::gh_list_prs,
            github::gh_merge_pr,
            github::gh_close_pr,
            github::gh_dispatch_deploy,
            github::gh_dispatch_migration,
            github::gh_migration_run_status,
            github::gh_dispatch_update,
            github::gh_update_run_status,
            github::gh_deploy_run_status,
            github::gh_deploy_setup_state,
            github::gh_set_repo_variable,
            github::gh_set_env_variable,
            github::gh_set_env_secret,
            d1::d1_targets,
            d1::d1_migration_status,
            d1::d1_backup,
            d1::d1_apply_migrations,
            d1::d1_backups,
            d1::d1_restore,
            d1::d1_bookmark,
            d1::d1_bookmarks,
            d1::d1_undo_points,
            d1::d1_restore_bookmark,
            d1::d1_record_bookmark,
            // Instances — the list of Osler instances on this computer
            instances::instances_list,
            instances::instances_add,
            instances::instances_remove,
            instances::instances_set_repo,
            instances::instances_repo,
            instances::instances_default_root,
            instances::instances_plan_updates,
            instances::instances_update_all,
            // Deploy (Vercel / GitHub Pages / Cloudflare Pages / Netlify)
            deploy::get_deploy_config,
            deploy::set_deploy_config,
            deploy::clear_deploy_provider,
            deploy::test_deploy_connection,
            deploy::deploy,
            worker_logs::worker_logs_capture,
            health::health_check,
            deploy::deploy_status,
            deploy::deploy_stop,
            deploy::clear_deploy_logs,
            deploy::build_project,
            deploy::deploy_pages_cli,
            deploy::deploy_worker_cli,
            deploy::deploy_cloudflare_full_stack,
            // Prerequisites
            prereq::check_prerequisites,
            prereq::install_prerequisite,
            prereq::check_r2_access,
            // Assisted post-deploy setup (secrets, first admin, health check)
            setup::setup_generate_secret,
            setup::setup_write_secrets,
            setup::setup_delete_secrets,
            setup::setup_set_turnstile,
            setup::setup_promote_admin,
            setup::setup_create_admin,
            setup::setup_demote_admin,
            setup::setup_list_admins,
            setup::update_worker_origin,
            setup::disable_email,
            setup::setup_apply_d1_migrations,
            setup::setup_exams_status,
            setup::setup_provision_exams_db,
            setup::setup_apply_exams_migrations,
            setup::setup_check_health,
            setup::deploy_email_worker,
            // Instance updater & patches
            cf_limits::cf_limits_prepare,
            cf_limits::cf_limits_connect,
            core_sync::plan_core_update,
            core_sync::apply_core_update,
            core_sync::instance_core_version,
            instance_updater::check_instance_update,
            instance_updater::apply_instance_patch,
            instance_updater::rollback_instance_patch,
            instance_updater::list_instance_backups,
            // osler.config.json
            config::read_config,
            config::write_config,
            config::config_exists,
            config::generate_instance,
            // Shell / open
            commands::open_external,
            commands::open_admin_window,
            // Misc
            commands::ping,
        ])
        .setup(|_app| {
            #[cfg(debug_assertions)]
            {
                use tauri_plugin_dialog::DialogExt;
                _app.dialog()
                    .message("Osler Admin ready. Pick a project root to begin.");
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
