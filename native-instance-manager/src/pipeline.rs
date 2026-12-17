// pipeline.rs — the deploy pipeline's state machine.
//
// The Tauri wizard tracks the deploy with one string (`state.provisioning`:
// idle, running, failed, succeeded) and a status line per stage it paints as
// each command reports. This is the same machine in one place, so the window
// asks it what to show instead of inferring it: which stage is running, which
// ones are done, what failed, and whether the Finish button may be pressed.
//
// Nothing here runs a command. The caller drives it: `start`, then `begin`
// and `finish` per stage, or `fail` with the sentence the log showed. The card
// that draws it lands next, so the machine is unused until then and says so.

/// The five stages the reference runs, in its order.
#[allow(dead_code)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Stage {
    /// Scaffold the project into the target folder.
    Scaffold,
    /// Create the D1 database and run its migrations.
    Database,
    /// Create the R2 bucket.
    Bucket,
    /// Deploy the Worker.
    Worker,
    /// Publish Pages.
    Pages,
}

#[allow(dead_code)]
impl Stage {
    pub const ALL: [Stage; 5] = [
        Stage::Scaffold,
        Stage::Database,
        Stage::Bucket,
        Stage::Worker,
        Stage::Pages,
    ];

    /// The i18n key of the stage's name.
    pub fn key(self) -> &'static str {
        match self {
            Stage::Scaffold => "instance.stage.scaffold",
            Stage::Database => "instance.stage.database",
            Stage::Bucket => "instance.stage.bucket",
            Stage::Worker => "instance.stage.worker",
            Stage::Pages => "instance.stage.pages",
        }
    }
}

/// What one stage is doing, or did.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Status {
    Pending,
    Running,
    Done,
    Failed,
}

/// The pipeline as a whole.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum State {
    /// Nothing has run. Finish is allowed here only when the deploy is not
    /// needed at all, which is the reference's `!cloud.enabled && idle` case.
    Idle,
    Running,
    Failed,
    Succeeded,
}

#[allow(dead_code)]
pub struct Pipeline {
    state: State,
    statuses: [Status; 5],
    /// The sentence the log ended on, when a stage failed.
    failure: Option<String>,
}

impl Default for Pipeline {
    fn default() -> Self {
        Self {
            state: State::Idle,
            statuses: [Status::Pending; 5],
            failure: None,
        }
    }
}

#[allow(dead_code)]
impl Pipeline {
    pub fn state(&self) -> State {
        self.state
    }

    pub fn status(&self, stage: Stage) -> Status {
        self.statuses[stage as usize]
    }

    pub fn failure(&self) -> Option<&str> {
        self.failure.as_deref()
    }

    /// Start, or restart after a failure: every stage goes back to pending,
    /// which is what Retry has to do before it runs anything again.
    pub fn start(&mut self) {
        self.state = State::Running;
        self.statuses = [Status::Pending; 5];
        self.failure = None;
    }

    /// A stage began. Starting a stage that is not next is a caller bug, and
    /// the machine refuses it rather than painting a lie.
    pub fn begin(&mut self, stage: Stage) -> bool {
        if self.state != State::Running {
            return false;
        }
        let expected = self
            .statuses
            .iter()
            .position(|s| *s != Status::Done)
            .map(|index| Stage::ALL[index]);
        if expected != Some(stage) {
            return false;
        }
        self.statuses[stage as usize] = Status::Running;
        true
    }

    /// The stage finished. The last one finishing is what makes the whole
    /// pipeline succeeded, and that is what opens Finish.
    pub fn finish(&mut self, stage: Stage) {
        if self.status(stage) != Status::Running {
            return;
        }
        self.statuses[stage as usize] = Status::Done;
        if self.statuses.iter().all(|s| *s == Status::Done) {
            self.state = State::Succeeded;
        }
    }

    /// The stage failed, with the sentence the log showed. Everything from that
    /// stage on stays as it was, and the pipeline is failed until Retry.
    pub fn fail(&mut self, stage: Stage, message: impl Into<String>) {
        if self.status(stage) == Status::Running {
            self.statuses[stage as usize] = Status::Failed;
        }
        self.state = State::Failed;
        self.failure = Some(message.into());
    }

    /// Whether the Finish button may be pressed: only once everything
    /// succeeded, or when the deploy was not needed at all. This is the
    /// reference's own rule for `#pipeline-finish-btn`.
    pub fn can_finish(&self, cloud_enabled: bool) -> bool {
        self.state == State::Succeeded || (!cloud_enabled && self.state == State::Idle)
    }

    /// Whether Retry and Edit belong on the card.
    pub fn can_retry(&self) -> bool {
        self.state == State::Failed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fresh_pipeline_is_idle_and_cannot_finish() {
        let pipeline = Pipeline::default();
        assert_eq!(pipeline.state(), State::Idle);
        assert!(!pipeline.can_finish(true));
        assert!(!pipeline.can_retry());
        for stage in Stage::ALL {
            assert_eq!(pipeline.status(stage), Status::Pending);
        }
    }

    #[test]
    fn finish_opens_only_after_the_last_stage() {
        let mut pipeline = Pipeline::default();
        pipeline.start();
        for stage in Stage::ALL {
            assert!(pipeline.begin(stage));
            assert_eq!(pipeline.status(stage), Status::Running);
            assert!(!pipeline.can_finish(true));
            pipeline.finish(stage);
        }
        assert_eq!(pipeline.state(), State::Succeeded);
        assert!(pipeline.can_finish(true));
    }

    #[test]
    fn a_stage_cannot_start_out_of_order() {
        let mut pipeline = Pipeline::default();
        pipeline.start();
        assert!(!pipeline.begin(Stage::Pages));
        assert!(pipeline.begin(Stage::Scaffold));
    }

    #[test]
    fn a_failure_stops_the_pipeline_and_offers_retry() {
        let mut pipeline = Pipeline::default();
        pipeline.start();
        pipeline.begin(Stage::Scaffold);
        pipeline.finish(Stage::Scaffold);
        pipeline.begin(Stage::Database);
        pipeline.fail(Stage::Database, "not logged in");
        assert_eq!(pipeline.state(), State::Failed);
        assert_eq!(pipeline.status(Stage::Database), Status::Failed);
        assert_eq!(pipeline.failure(), Some("not logged in"));
        assert!(pipeline.can_retry());
        assert!(!pipeline.can_finish(true));
        // and Retry clears it back to the start
        pipeline.start();
        assert_eq!(pipeline.state(), State::Running);
        assert_eq!(pipeline.status(Stage::Scaffold), Status::Pending);
        assert_eq!(pipeline.failure(), None);
    }

    #[test]
    fn idle_may_finish_when_the_deploy_was_not_needed() {
        let pipeline = Pipeline::default();
        assert!(pipeline.can_finish(false));
    }
}
