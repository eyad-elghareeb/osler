// lib.rs — the logic both Osler desktop apps share.
//
// The Tauri admin app and the native Instance Manager must not drift on the
// instance registry, the update preserve-list, the D1 safety rules, the GitHub
// workflow payloads, or the sentences users read when something fails. So the
// code that does those things lives here, once, and both apps are thin shells
// around it.
//
// Three rules hold for everything in this crate:
//
//   1. No Tauri, no egui, no windowing. The crate is plain Rust, synchronous,
//      and testable without a running app. Whatever needs a platform goes
//      through `platform::Platform`, which the app implements.
//   2. A failure is an `OslerError`, not a bare `String`: it carries the
//      sentence the user reads *and* a stable code, so the native app can say
//      the same thing in Arabic while the Tauri app keeps showing the sentence
//      it shows today. `From<String>` exists so the existing code kept its
//      `return Err("...".into())` shape during the extraction.
//   3. Long work reports through `events::EventSink` instead of owning a UI.
//      The Tauri app appends events to the buffer its views poll; the native
//      app forwards them to its frame loop. One implementation, two deliveries.
//
// The extraction ladder that fills this crate is in
// native-instance-manager/CRATE-SPLIT.md. Until the last commit of that ladder
// lands, `tauri-admin/` still holds its own copy of the modules already moved
// here, and each of those files says so at the top.

pub mod cli;
pub mod config_edit;
pub mod content;
pub mod content_check;
pub mod core_sync;
pub mod d1;
pub mod d1_backups;
pub mod d1_export;
pub mod d1_bookmarks;
pub mod d1_guard;
pub mod deploy;
pub mod desktop_transition;
pub mod desktop_update;
pub mod email_relay;
pub mod ctx;
pub mod error;
pub mod events;
pub mod git;
pub mod github;
pub mod health;
pub mod instances;
pub mod migrations;
pub mod patch_backups;
pub mod local_patch;
pub mod platform;
pub mod prereq;
pub mod local_storage;
pub mod profile_bridge;
pub mod proc;
pub mod r2_index;
pub mod restore_proof;
pub mod upgrade;
pub mod upgrade_probe;
pub mod roles;
pub mod runner;
pub mod secret_store;
pub mod secrets;
pub mod upstream;
pub mod worker_logs;
pub mod worker_origin;

pub use ctx::Ctx;
pub use error::OslerError;
pub use events::{Event, EventSink, JobId, JobStatus, Stream};
pub use platform::{OpenMode, Platform};
