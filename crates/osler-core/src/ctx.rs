// ctx.rs — what every call into this crate needs: the open project, the
// platform, and somewhere to report progress.
//
// The Tauri app carries the project root in a managed `State<ProjectRoot>` (a
// `Mutex<Option<PathBuf>>`) and asks Tauri for the app's folders on the side.
// Both apps need the same three things, so they travel together:
//
//   Ctx { root, platform, events }
//
// The Tauri adapter manages an `Arc<Ctx>` and hands it to every command; the
// native app owns one for the life of the window. `set_root` is what the
// project picker calls, and it is the only mutation.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use crate::error::OslerError;
use crate::events::{Event, EventSink};
use crate::platform::Platform;

/// The sentence the frontend has always shown when no project is open. It is
/// kept verbatim: the window shows backend sentences as they arrive.
const NO_ROOT: &str = "No project root selected. Pick a folder first.";

pub struct Ctx {
    root: Mutex<Option<PathBuf>>,
    platform: Arc<dyn Platform>,
    events: EventSink,
}

impl Ctx {
    pub fn new(platform: Arc<dyn Platform>, events: EventSink) -> Self {
        Self {
            root: Mutex::new(None),
            platform,
            events,
        }
    }

    /// The same context with a project already open, which is what a test and
    /// the command line want.
    pub fn with_root(self, root: impl Into<PathBuf>) -> Self {
        *self.root.lock().unwrap_or_else(|p| p.into_inner()) = Some(root.into());
        self
    }

    /// Open a project, or close the open one with `None`.
    pub fn set_root(&self, root: Option<PathBuf>) {
        *self.root.lock().unwrap_or_else(|p| p.into_inner()) = root;
    }

    /// The open project, if there is one.
    pub fn root(&self) -> Option<PathBuf> {
        self.root.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// The open project, or the refusal the window already knows how to show.
    pub fn root_or_err(&self) -> Result<PathBuf, OslerError> {
        self.root()
            .ok_or_else(|| OslerError::new("no-project", NO_ROOT))
    }

    pub fn platform(&self) -> &dyn Platform {
        self.platform.as_ref()
    }

    /// Report something that happened. Cheap: the sink decides what to do.
    pub fn emit(&self, event: Event) {
        (self.events)(event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::{noop_sink, JobStatus, Stream};
    use crate::platform::OpenMode;
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct FakePlatform {
        config: PathBuf,
        opened: AtomicUsize,
    }

    impl Platform for FakePlatform {
        fn config_dir(&self) -> PathBuf {
            self.config.clone()
        }
        fn resource_dir(&self) -> Option<PathBuf> {
            None
        }
        fn open_url(&self, _url: &str) -> Result<(), String> {
            self.opened.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }
        fn open_path(&self, _path: &Path, _mode: OpenMode) -> Result<(), String> {
            self.opened.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }
    }

    fn ctx() -> Ctx {
        Ctx::new(
            Arc::new(FakePlatform {
                config: PathBuf::from("/tmp/osler-config"),
                opened: AtomicUsize::new(0),
            }),
            noop_sink(),
        )
    }

    #[test]
    fn a_closed_context_refuses_with_the_sentence_the_window_shows() {
        let err = ctx().root_or_err().unwrap_err();
        assert_eq!(
            err.message,
            "No project root selected. Pick a folder first."
        );
        assert_eq!(err.code, "no-project");
    }

    #[test]
    fn a_project_can_be_opened_and_closed() {
        let ctx = ctx();
        ctx.set_root(Some(PathBuf::from("/home/me/Osler Instances/school")));
        assert_eq!(
            ctx.root_or_err().unwrap(),
            PathBuf::from("/home/me/Osler Instances/school")
        );
        ctx.set_root(None);
        assert!(ctx.root_or_err().is_err());
    }

    #[test]
    fn the_platform_is_reachable_through_the_context() {
        let ctx = ctx();
        assert_eq!(
            ctx.platform().config_dir(),
            PathBuf::from("/tmp/osler-config")
        );
        ctx.platform().open_url("https://github.com").unwrap();
    }

    #[test]
    fn events_reach_the_sink() {
        let seen = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&seen);
        let ctx = Ctx::new(
            Arc::new(FakePlatform {
                config: PathBuf::from("/tmp"),
                opened: AtomicUsize::new(0),
            }),
            Arc::new(move |_event| {
                counter.fetch_add(1, Ordering::Relaxed);
            }),
        );
        ctx.emit(Event::Status {
            job: 1,
            status: JobStatus::Running,
            exit: None,
        });
        ctx.emit(Event::Log {
            job: 1,
            stream: Stream::Stdout,
            line: "building".to_owned(),
            ts: 0,
        });
        assert_eq!(seen.load(Ordering::Relaxed), 2);
    }
}
