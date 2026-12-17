// lib.rs — module root for the Osler admin Tauri app.
//
// The Tauri boot lives in main.rs. This file exposes the modules so integration
// tests can `use osler_admin_lib::*` and so cargo test has a lib target.

pub mod app_update;
pub mod cf_limits;
pub mod cli;
pub mod cli_run;
pub mod commands;
pub mod config;
pub mod content;
pub mod core_sync;
pub mod credential_health;
pub mod d1;
pub mod deploy;
pub mod diagnostics;
pub mod github;
pub mod health;
pub mod instances;
pub mod instance_updater;
pub mod prereq;
pub mod r2_backup;
pub mod runner;
pub mod secret_store;
pub mod setup;
pub mod upstream;
pub mod update_signature;
pub mod upgrade;
pub mod worker_logs;

/// Library version string. Matches Cargo.toml `version`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
