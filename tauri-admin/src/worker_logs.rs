// worker_logs.rs — the Worker's own log lines, read from the instance.
//
// The reading is osler_core::worker_logs: the same `wrangler tail` capture, the
// same parsing of its lines and the same bounded window, so the native window
// shows exactly what this one shows. What stays here is the command's plumbing:
// which instance is open.

use serde_json::Value;
use tauri::State;

use crate::commands::ProjectRoot;

/// Listen to the Worker for a few seconds and hand back what arrived.
#[tauri::command]
pub fn worker_logs_capture(seconds: Option<u64>, state: State<'_, ProjectRoot>) -> Result<Value, String> {
    let root = state
        .0
        .lock()
        .map_err(|_| "The app could not read which instance is open.".to_string())?
        .clone()
        .ok_or_else(|| "Pick an instance first.".to_string())?;
    osler_core::worker_logs::capture(&root, seconds.unwrap_or(10))
}
