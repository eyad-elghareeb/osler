//! The Worker's own log lines, read from the instance.
//
// A Worker that answers 500s or stops answering leaves no trace on the owner's
// computer: the only record is what Cloudflare saw. `wrangler tail` streams
// that, and it is the one path that needs no extra token, because the same
// credentials a deploy already uses are the ones it reads with.
//
// A stream has no natural end, so a capture is bounded: it listens for a few
// seconds, stops the stream, and hands back what arrived. Nothing is kept
// afterwards; the app is not a log store.

use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// One line as the view shows it: when it happened, how loud it was, and what
/// it said.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub at: u64,
    pub level: String,
    pub text: String,
}

/// `wrangler tail` arguments. JSON because the pretty format is written for a
/// person watching a terminal, and the app needs the fields.
pub fn tail_args() -> [&'static str; 4] {
    ["wrangler", "tail", "--format", "json"]
}

fn text_of(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// The message of one log call. Wrangler gives it as an array of arguments,
/// the way `console.log("a", 1)` was written.
fn message_of(message: &Value) -> String {
    match message {
        Value::Array(parts) => parts.iter().map(text_of).collect::<Vec<_>>().join(" "),
        other => text_of(other),
    }
}

/// Every entry in one line of `wrangler tail --format json`. One line can carry
/// several log calls, and a request with no log call still carries its outcome.
pub fn parse_line(line: &str) -> Vec<Entry> {
    let value: Value = match serde_json::from_str(line.trim()) {
        Ok(value) => value,
        Err(_) => return Vec::new(),
    };
    if value.get("type").and_then(Value::as_str) == Some("welcome") {
        let text = value
            .get("message")
            .map(text_of)
            .unwrap_or_else(|| "Connected to the Worker.".to_string());
        return vec![Entry { at: 0, level: "info".to_string(), text }];
    }
    let at = value
        .get("eventTimestamp")
        .and_then(Value::as_u64)
        .unwrap_or_default();

    let mut entries = Vec::new();
    if let Some(logs) = value.get("logs").and_then(Value::as_array) {
        for log in logs {
            let level = log
                .get("level")
                .and_then(Value::as_str)
                .unwrap_or("log")
                .to_string();
            let text = log.get("message").map(message_of).unwrap_or_default();
            if text.is_empty() {
                continue;
            }
            entries.push(Entry {
                at: log.get("timestamp").and_then(Value::as_u64).unwrap_or(at),
                level,
                text,
            });
        }
    }

    for exception in value.get("exceptions").and_then(Value::as_array).into_iter().flatten() {
        let name = exception.get("name").and_then(Value::as_str).unwrap_or("Exception");
        let message = exception.get("message").and_then(Value::as_str).unwrap_or("");
        entries.push(Entry {
            at,
            level: "error".to_string(),
            text: format!("{}: {}", name, message).trim_end_matches(": ").to_string(),
        });
    }

    // A request that logged nothing still says how it ended, which is exactly
    // what an owner needs when the site looks broken but nothing was written.
    if entries.is_empty() {
        if let Some(outcome) = value.get("outcome").and_then(Value::as_str) {
            let request = value.get("event").and_then(|e| e.get("request"));
            let method = request
                .and_then(|r| r.get("method"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let url = request
                .and_then(|r| r.get("url"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let path = url
                .split("://")
                .nth(1)
                .and_then(|rest| rest.find('/').map(|i| &rest[i..]))
                .unwrap_or("");
            let status = value
                .get("event")
                .and_then(|e| e.get("response"))
                .and_then(|r| r.get("status"))
                .and_then(Value::as_u64)
                .map(|s| s.to_string())
                .unwrap_or_default();
            let text = format!("{} {} {} {}", method, path, status, outcome)
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            entries.push(Entry {
                at,
                level: if outcome == "ok" { "info".to_string() } else { "warn".to_string() },
                text,
            });
        }
    }
    entries
}

/// Every entry in a whole capture, newest last.
pub fn parse_capture(lines: &[String]) -> Vec<Entry> {
    lines.iter().flat_map(|line| parse_line(line)).collect()
}

fn tail_command(dir: &Path) -> Command {
    let args = tail_args();
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let mut c = Command::new("cmd");
        c.args(["/C", "npx"]);
        c.args(args);
        c.creation_flags(CREATE_NO_WINDOW);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("npx");
        c.args(args);
        c
    };
    cmd.current_dir(dir);
    cmd
}

/// What a project with no Worker folder is told. Its own sentence, because the
/// owner can act on it: the folder is missing, not the network.
pub fn capture_refusal() -> String {
    "This instance has no cloudflare/worker folder, so there is no Worker to read logs from."
        .to_string()
}

/// Listen to the Worker for `seconds` and return what arrived. Bounded on
/// purpose: a stream has no end, and a view has to draw something.
pub fn capture(root: &Path, seconds: u64) -> Result<Value, String> {
    let seconds = seconds.clamp(2, 60);
    let worker = crate::deploy::worker_dir(root);
    if !worker.is_dir() {
        return Err(capture_refusal());
    }
    let mut cmd = tail_command(&worker);
    if let Some((token, account_id)) = crate::deploy::cloudflare_credentials(root) {
        cmd.env("CLOUDFLARE_API_TOKEN", token);
        cmd.env("CLOUDFLARE_ACCOUNT_ID", account_id);
    }
    crate::prereq::apply_fresh_path(&mut cmd);
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Wrangler could not be started: {}", e))?;

    let lines: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let errors: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let mut readers = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        let sink = lines.clone();
        readers.push(std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Ok(mut held) = sink.lock() {
                    held.push(line);
                }
            }
        }));
    }
    if let Some(stderr) = child.stderr.take() {
        let sink = errors.clone();
        readers.push(std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if let Ok(mut held) = sink.lock() {
                    held.push(line);
                }
            }
        }));
    }

    std::thread::sleep(Duration::from_secs(seconds));
    let _ = child.kill();
    let _ = child.wait();
    for reader in readers {
        let _ = reader.join();
    }

    let captured = lines.lock().map(|l| l.clone()).unwrap_or_default();
    let complaints = errors.lock().map(|l| l.clone()).unwrap_or_default();
    let entries = parse_capture(&captured);
    let note = if entries.is_empty() {
        let said = complaints.join(" ").trim().to_string();
        if said.is_empty() {
            format!(
                "Nothing arrived in {} seconds. That is normal on a quiet site: the Worker only logs when someone uses it.",
                seconds
            )
        } else {
            said
        }
    } else {
        format!("{} lines in {} seconds.", entries.len(), seconds)
    };
    Ok(json!({
        "entries": entries.iter().map(|e| json!({"at": e.at, "level": e.level, "text": e.text})).collect::<Vec<_>>(),
        "seconds": seconds,
        "note": note,
    }))
}

#[cfg(test)]
mod tests {
    use super::{capture_refusal, parse_capture, parse_line, tail_args};

    const REQUEST: &str = r#"{"outcome":"ok","scriptName":"osler","logs":[{"message":["GET","/api/health"],"level":"log","timestamp":1733000000000}],"exceptions":[],"eventTimestamp":1733000000100,"event":{"request":{"url":"https://osler.example.workers.dev/api/health","method":"GET"},"response":{"status":200}}}"#;

    #[test]
    fn a_log_call_keeps_its_level_and_its_words() {
        let entries = parse_line(REQUEST);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].level, "log");
        assert_eq!(entries[0].text, "GET /api/health");
        assert_eq!(entries[0].at, 1733000000000);
    }

    #[test]
    fn several_arguments_become_one_readable_line() {
        let line = r#"{"logs":[{"message":["upload failed",{"id":7},42],"level":"error"}],"eventTimestamp":5}"#;
        let entries = parse_line(line);
        assert_eq!(entries[0].text, "upload failed {\"id\":7} 42");
        assert_eq!(entries[0].level, "error");
        assert_eq!(entries[0].at, 5);
    }

    #[test]
    fn a_request_that_logged_nothing_still_says_how_it_ended() {
        let line = r#"{"outcome":"exception","logs":[],"exceptions":[],"eventTimestamp":9,"event":{"request":{"url":"https://osler.example.workers.dev/api/sync","method":"POST"},"response":{"status":500}}}"#;
        let entries = parse_line(line);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].level, "warn");
        assert_eq!(entries[0].text, "POST /api/sync 500 exception");
    }

    #[test]
    fn an_exception_is_never_silently_dropped() {
        let line = r#"{"outcome":"exception","logs":[],"exceptions":[{"name":"TypeError","message":"x is undefined"}],"eventTimestamp":3}"#;
        let entries = parse_line(line);
        assert_eq!(entries[0].level, "error");
        assert_eq!(entries[0].text, "TypeError: x is undefined");
    }

    #[test]
    fn the_connection_line_and_junk_are_handled() {
        let welcome = parse_line(r#"{"type":"welcome","message":"Connected to osler"}"#);
        assert_eq!(welcome[0].level, "info");
        assert!(welcome[0].text.contains("Connected"));
        assert!(parse_line("not json at all").is_empty());
        assert!(parse_line("").is_empty());
    }

    #[test]
    fn a_capture_is_every_line_in_order() {
        let lines = vec![
            r#"{"type":"welcome","message":"Connected"}"#.to_string(),
            REQUEST.to_string(),
            String::new(),
        ];
        let entries = parse_capture(&lines);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[1].text, "GET /api/health");
    }

    #[test]
    fn the_stream_is_asked_for_machine_readable_lines() {
        assert_eq!(tail_args(), ["wrangler", "tail", "--format", "json"]);
    }
}

#[cfg(test)]
mod refusal_tests {
    use super::*;

    /// The sentence names the folder that is missing, so the owner knows what to
    /// look at rather than reading "logs failed".
    #[test]
    fn the_refusal_names_the_missing_folder() {
        let why = capture_refusal();
        assert!(why.contains("cloudflare/worker"), "{why}");
        assert!(why.contains("no Worker"), "{why}");
    }

    /// A project with no Worker folder is refused before wrangler is started.
    #[test]
    fn a_project_without_a_worker_folder_is_refused_before_the_stream() {
        let root = std::env::temp_dir().join("osler-logs-no-worker");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let why = capture(&root, 2).unwrap_err();
        assert_eq!(why, capture_refusal());
        let _ = std::fs::remove_dir_all(&root);
    }
}
