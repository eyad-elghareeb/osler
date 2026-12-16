// events.rs — how long work tells the UI what happened.
//
// Today the Tauri app's frontend polls: `runner_status`, `deploy_status`,
// `gh_*_run_status`. The backend keeps a log buffer and a state, and the view
// asks for it every so often. That works, and it is why the Tauri backend never
// emits a single event.
//
// The native app must not poll: it draws frames, and a frame that has nothing
// to show should not exist. So the shared code reports through a sink instead,
// and each app decides what to do with the events:
//
//   • the Tauri sink appends to the same buffer its views already poll, so the
//     views do not change at all;
//   • the native sink forwards to its channel, and the frame loop drains it.
//
// Same producer, same states, two deliveries. Nothing here knows about a UI.

use std::sync::Arc;

/// Identifies one run of one action, so events from two jobs cannot be mixed up.
pub type JobId = u64;

/// Which stream a log line came from. Matches the `stream` field the Tauri
/// frontend already reads (`"stdout" | "stderr" | "exit"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stream {
    Stdout,
    Stderr,
    Exit,
}

/// The states every long action moves through, unchanged from the Tauri app's
/// runner: idle is the absence of a job, not a value here.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobStatus {
    Running,
    Stopped,
    Done,
    Failed,
}

/// One thing that happened during a job.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    Log {
        job: JobId,
        stream: Stream,
        line: String,
        /// Epoch milliseconds, the same unit the Tauri app's log lines use.
        ts: u64,
    },
    Status {
        job: JobId,
        status: JobStatus,
        exit: Option<i32>,
    },
    Progress {
        job: JobId,
        done: u64,
        total: Option<u64>,
    },
}

/// Where events go. Cheap to clone, callable from any thread.
pub type EventSink = Arc<dyn Fn(Event) + Send + Sync>;

/// A sink that drops everything, for tests and for callers that only want the
/// final return value.
pub fn noop_sink() -> EventSink {
    Arc::new(|_| {})
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn a_sink_receives_what_is_sent() {
        let seen: Arc<Mutex<Vec<Event>>> = Arc::new(Mutex::new(Vec::new()));
        let store = Arc::clone(&seen);
        let sink: EventSink = Arc::new(move |event| {
            store.lock().unwrap().push(event);
        });

        sink(Event::Log {
            job: 1,
            stream: Stream::Stdout,
            line: "npm install".to_owned(),
            ts: 1_766_000_000_000,
        });
        sink(Event::Status {
            job: 1,
            status: JobStatus::Done,
            exit: Some(0),
        });

        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert!(matches!(seen[0], Event::Log { job: 1, .. }));
        assert!(matches!(
            seen[1],
            Event::Status {
                status: JobStatus::Done,
                exit: Some(0),
                ..
            }
        ));
    }

    #[test]
    fn the_noop_sink_swallows_events_without_complaint() {
        noop_sink()(Event::Progress {
            job: 7,
            done: 1,
            total: Some(10),
        });
    }
}
