// screens/migrations.rs — Database migrations, with a backup in front of them.
//
// The reference gives every database the Worker declares its own card: what is
// still pending, when it was last backed up, and one button that applies. The
// apply button stays unavailable until a usable backup exists, because a
// migration that goes wrong cannot be fixed by deploying again.
//
// Local targets and Wrangler status are shared with Tauri through osler-core.
// Backup, apply and restore are still not wired here; see NOT-WIRED.md.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc};

use osler_core::d1_guard::{Outcome, Refusal, Review};
use osler_core::upgrade_probe::{self, ProbeError, RecordedVersion};

use egui::{Sense, Vec2};
use fastframe_ui::{Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::{column, row_ui};
use crate::theme::Theme;
use crate::tokens::metrics;
use osler_core::Ctx;

mod rhythm {
    pub const HEADER_TO_CARD: f32 = 20.0;
    pub const CARD_GAP: f32 = 14.0;
    pub const CARD_PAD: f32 = 20.0;
}

/// One database the Worker declares, and what the project says about it.
#[derive(Clone, Debug, PartialEq)]
pub struct Database {
    pub binding: String,
    pub name: String,
    pub dir: String,
    /// The migration files in that directory, newest last.
    pub files: Vec<String>,
    local_backups: LocalBackups,
}

#[derive(Clone, Debug, PartialEq)]
struct LocalBackup {
    name: String,
    stamp: u64,
    bytes: u64,
}

#[derive(Clone, Debug, PartialEq)]
enum LocalBackups {
    Listed(Vec<LocalBackup>),
    Unreadable,
}

impl LocalBackups {
    fn read(root: &Path, database: &str) -> Self {
        let dir = osler_core::d1_backups::backup_dir(root);
        match osler_core::d1_backups::read_backups_for(&dir, database) {
            Ok(backups) => Self::Listed(backups.into_iter().map(|(stamp, path, bytes)| LocalBackup {
                name: path.file_name().unwrap_or_default().to_string_lossy().into_owned(),
                stamp,
                bytes,
            }).collect()),
            Err(_) => Self::Unreadable,
        }
    }

    fn latest(&self) -> Option<&LocalBackup> {
        match self {
            Self::Listed(backups) => backups.first(),
            Self::Unreadable => None,
        }
    }
}

enum Check {
    Waiting(mpsc::Receiver<Result<Review, Refusal>>),
    Finished(Result<Review, Refusal>),
}

enum VersionCheck {
    Waiting(mpsc::Receiver<Result<RecordedVersion, ProbeError>>),
    Finished(Result<RecordedVersion, ProbeError>),
}

/// The acting half of one database card: the confirmed apply, and what came
/// back. It holds no review of its own - the review it consumed is the one the
/// Check button produced, so a plan cannot be confirmed without being reviewed.
enum ApplyState {
    Running(mpsc::Receiver<Outcome>),
    Done(Outcome),
}

/// A local SQL backup of one database. It reads the live database and writes a
/// file; it changes nothing on Cloudflare, which is why it is the one acting
/// control here that needs no confirmation.
/// A Time Travel point taken by hand. It reads the live database and writes a
/// local record; it changes nothing, so it needs no confirmation either.
enum PointState {
    Running(mpsc::Receiver<Result<osler_core::d1_bookmarks::BookmarkRecord, String>>),
    Done(Result<osler_core::d1_bookmarks::BookmarkRecord, String>),
}

enum BackupState {
    Running(mpsc::Receiver<Result<osler_core::d1_export::Exported, String>>),
    Done(Result<osler_core::d1_export::Exported, String>),
}

pub struct Migrations {
    root: Option<PathBuf>,
    databases: Vec<Database>,
    checks: HashMap<String, Check>,
    applies: HashMap<String, ApplyState>,
    backups: HashMap<String, BackupState>,
    points: HashMap<String, PointState>,
    /// The database whose apply is waiting for the second click.
    confirming: Option<String>,
    proof: Option<std::io::Result<Option<osler_core::restore_proof::Proof>>>,
    undo: Option<std::io::Result<Vec<osler_core::d1_bookmarks::BookmarkRecord>>>,
    cloud_index: Option<std::io::Result<osler_core::r2_index::R2Index>>,
    version_check: Option<VersionCheck>,
}

impl Default for Migrations {
    fn default() -> Self {
        Self {
            root: None,
            databases: Vec::new(),
            checks: HashMap::new(),
            applies: HashMap::new(),
            backups: HashMap::new(),
            points: HashMap::new(),
            confirming: None,
            proof: None,
            undo: None,
            cloud_index: None,
            version_check: None,
        }
    }
}

impl Migrations {
    // Refresh when re-opening the view after a backup made in the shipped app.
    // For a new project, ui() will load fresh database cards before painting.
    pub fn refresh_local_backups(&mut self, ctx: &Ctx) {
        let root = ctx.root();
        if root == self.root {
            if let Some(root) = root.as_ref() {
                for database in &mut self.databases {
                    database.local_backups = LocalBackups::read(root, &database.name);
                }
            }
        }
    }

    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<Ctx>) {
        let root = ctx.root();
        if root != self.root {
            self.root = root.clone();
            self.checks.clear();
            self.applies.clear();
            self.backups.clear();
            self.points.clear();
            self.confirming = None;
            self.proof = None;
            self.undo = None;
            self.cloud_index = None;
            self.version_check = None;
            self.databases = root
                .as_ref()
                .map(|root| databases_in(root))
                .unwrap_or_default();
        }

        for check in self.checks.values_mut() {
            if let Check::Waiting(rx) = check {
                match rx.try_recv() {
                    Ok(result) => *check = Check::Finished(result),
                    Err(mpsc::TryRecvError::Disconnected) => {
                        *check = Check::Finished(Err(Refusal::UnknownHistory));
                    }
                    Err(mpsc::TryRecvError::Empty) => {}
                }
            }
        }

        // A render fixture: a plan that was never read from a database, so the
        // confirmation can be looked at without one. It is inert - confirming it
        // runs the same gated path, which then refuses for want of a real
        // target - and it exists only while the variable is set.
        if std::env::var_os("OSLER_MIGRATIONS_DRAW_FIXTURE").is_some()
            && self.checks.is_empty()
            && self.confirming.is_none()
        {
            if let Some(root) = root.as_ref() {
                if let Some(database) = self.databases.first().map(|db| db.name.clone()) {
                    let review = osler_core::d1_guard::qa_review_for_local_render(
                        root,
                        &database,
                        &["0012_example.sql", "0013_another.sql"],
                    );
                    self.checks.insert(database.clone(), Check::Finished(Ok(review)));
                    self.confirming = Some(database);
                }
            }
        }

        let mut took_point = false;
        for state in self.points.values_mut() {
            if let PointState::Running(rx) = state {
                match rx.try_recv() {
                    Ok(result) => {
                        took_point |= result.is_ok();
                        *state = PointState::Done(result);
                    }
                    Err(mpsc::TryRecvError::Disconnected) => {
                        *state = PointState::Done(Err(i18n::t(lang, "migrations.pointInterrupted").to_string()))
                    }
                    Err(mpsc::TryRecvError::Empty) => {}
                }
            }
        }
        if took_point {
            // The list above the cards is a read of the file this just wrote.
            self.undo = root.as_ref().map(|path| osler_core::d1_bookmarks::read_undo_points(path, 5));
        }

        for state in self.backups.values_mut() {
            if let BackupState::Running(rx) = state {
                match rx.try_recv() {
                    Ok(result) => *state = BackupState::Done(result),
                    Err(mpsc::TryRecvError::Disconnected) => {
                        *state = BackupState::Done(Err(i18n::t(lang, "migrations.backupInterrupted").to_string()))
                    }
                    Err(mpsc::TryRecvError::Empty) => {}
                }
            }
        }

        for state in self.applies.values_mut() {
            if let ApplyState::Running(rx) = state {
                match rx.try_recv() {
                    Ok(result) => *state = ApplyState::Done(result),
                    // A vanished worker cannot say that nothing was dispatched.
                    Err(mpsc::TryRecvError::Disconnected) => {
                        *state = ApplyState::Done(Outcome::Unconfirmed { bookmark: String::new() })
                    }
                    Err(mpsc::TryRecvError::Empty) => {}
                }
            }
        }

        if let Some(VersionCheck::Waiting(rx)) = self.version_check.as_ref() {
            match rx.try_recv() {
                Ok(result) => self.version_check = Some(VersionCheck::Finished(result)),
                Err(mpsc::TryRecvError::Disconnected) => {
                    self.version_check = Some(VersionCheck::Finished(Err(ProbeError::Command(String::new()))));
                }
                Err(mpsc::TryRecvError::Empty) => {}
            }
        }

        // The page is taller than the window: the cards do not fit at once.
        // The scroll area inherits the screen's direction and would stack its
        // children sideways in Arabic, so everything lives in one column inside it.
        egui::ScrollArea::vertical()
            .auto_shrink([false, false])
            .show(ui, |ui| {
        ui.with_layout(column(lang), |ui| {
            ui.add(Label::new(i18n::t(lang, "migrations.title")).font(TextRole::Title));
            ui.add_space(6.0);
            ui.add(
                Label::new(i18n::t(lang, "migrations.subtitle"))
                    .font(TextRole::Subheadline)
                    .color(theme.muted()),
            );
            ui.add_space(10.0);
            note_box(
                ui,
                lang,
                theme,
                i18n::t(lang, "migrations.reassure"),
                theme.palette().surface_2,
                theme.text(),
            );
            ui.add_space(rhythm::HEADER_TO_CARD);

            if self.databases.is_empty() {
                card(ui, lang, theme, |ui| {
                    ui.add(
                        Label::new(i18n::t(lang, "migrations.empty"))
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                });
                ui.add_space(rhythm::CARD_GAP);
            }

            let databases = self.databases.clone();
            let mut check_database = None;
            let mut confirm_apply: Option<String> = None;
            let mut backup_database: Option<String> = None;
            let mut point_database: Option<String> = None;
            let mut cancel_apply = false;
            for db in databases.iter() {
                card(ui, lang, theme, |ui| {
                    ui.add(
                        Label::new(format!("{} · {}", db.name, db.binding))
                            .font(TextRole::Subheadline)
                            .color(theme.text()),
                    );
                    ui.add_space(4.0);
                    // The label is Arabic and the file names stay as they are:
                    // they are file names, and translating them would send the
                    // reader looking for a directory that does not exist.
                    let count = i18n::t(lang, "migrations.count")
                        .replace("{n}", &db.files.len().to_string());
                    ui.add(
                        Label::new(count)
                            .text_size(12.0)
                            .color(theme.text()),
                    );
                    ui.add_space(2.0);
                    let detail = if db.files.is_empty() {
                        i18n::t(lang, "migrations.notChecked").to_string()
                    } else {
                        // One file name, not two joined by a separator: two
                        // Latin runs in one right-to-left line are laid out in
                        // reverse, which made the newest file look older than
                        // the one before it.
                        i18n::t(lang, "migrations.newest").to_string()
                    };
                    ui.add(
                        Label::new(detail)
                            .text_size(11.0)
                            .color(theme.muted()),
                    );
                    // The file name is a token, not a sentence: painted as one
                    // left-to-right run so its underscores cannot reorder it.
                    if let Some(newest) = db.files.last() {
                        crate::text::label_ltr(ui, newest.clone(), 11.0, theme.muted());
                    }
                    ui.add_space(10.0);
                    paint_local_backup(ui, lang, theme, &db.local_backups);
                    ui.add_space(10.0);
                    // A plan exists only after a review finished for this
                    // database and found something to do. Without one the apply
                    // button stays unavailable rather than guessing a plan.
                    let planned = matches!(
                        self.checks.get(&db.name),
                        Some(Check::Finished(Ok(review))) if review.pending().next().is_some()
                    );
                    let applying = matches!(self.applies.get(&db.name), Some(ApplyState::Running(_)));
                    row_ui(ui, lang, 34.0, |ui| {
                        ui.spacing_mut().item_spacing.x = 8.0;
                        let checking = matches!(self.checks.get(&db.name), Some(Check::Waiting(_)));
                        if ui.add_enabled_ui(!checking && !applying, |ui| {
                            secondary_button(ui, theme, i18n::t(lang, "migrations.check"))
                        }).inner {
                            self.confirming = None;
                            check_database = Some(db.name.clone());
                        }
                        let taking_point = matches!(self.points.get(&db.name), Some(PointState::Running(_)));
                        if ui.add_enabled_ui(!checking && !applying && !taking_point, |ui| {
                            secondary_button(ui, theme, i18n::t(lang, "migrations.bookmark"))
                        }).inner {
                            point_database = Some(db.name.clone());
                        }
                        let backing_up = matches!(self.backups.get(&db.name), Some(BackupState::Running(_)));
                        if ui.add_enabled_ui(!checking && !applying && !backing_up, |ui| {
                            secondary_button(ui, theme, i18n::t(lang, "migrations.backup"))
                        }).inner {
                            backup_database = Some(db.name.clone());
                        }
                        if ui.add_enabled_ui(planned && !applying, |ui| {
                            if planned {
                                super::run_publish::danger_button(ui, theme, i18n::t(lang, "migrations.apply"))
                            } else {
                                secondary_button(ui, theme, i18n::t(lang, "migrations.apply"))
                            }
                        }).inner {
                            self.confirming = Some(db.name.clone());
                        }
                    });
                    if let Some(check) = self.checks.get(&db.name) {
                        ui.add_space(8.0);
                        paint_check(ui, lang, theme, check);
                    }
                    // The second click. It says what will happen and what the
                    // way back is, because a migration that goes wrong cannot be
                    // fixed by deploying again.
                    if self.confirming.as_deref() == Some(db.name.as_str()) {
                        if let Some(Check::Finished(Ok(review))) = self.checks.get(&db.name) {
                            let count = review.pending().count().to_string();
                            let rehearsal = match review.rehearsal() {
                                osler_core::d1_guard::Rehearsal::Recent => "d1Guard.rehearsalRecent",
                                osler_core::d1_guard::Rehearsal::Old => "d1Guard.rehearsalOld",
                                osler_core::d1_guard::Rehearsal::Missing => "d1Guard.rehearsalMissing",
                                osler_core::d1_guard::Rehearsal::UnsuccessfulOrUnknown => "d1Guard.rehearsalUnknown",
                            };
                            ui.add_space(8.0);
                            egui::Frame::NONE
                                .fill(theme.palette().surface_2)
                                .stroke(egui::Stroke::new(1.0, theme.palette().danger))
                                .corner_radius(metrics::RADIUS)
                                .inner_margin(egui::Margin::symmetric(12, 10))
                                .show(ui, |ui| {
                                    ui.add(
                                        Label::new(i18n::t_args(
                                            lang,
                                            "migrations.applyConfirm",
                                            &[("count", &count), ("database", &db.name)],
                                        ))
                                        .text_size(12.0)
                                        .color(theme.text()),
                                    );
                                    ui.add_space(6.0);
                                    ui.add(Label::new(i18n::t(lang, rehearsal)).text_size(11.0).color(theme.muted()));
                                    ui.add(Label::new(i18n::t(lang, "d1Guard.warning")).text_size(11.0).color(theme.warning()));
                                    ui.add(Label::new(i18n::t(lang, "d1Guard.bookmarkWarning")).text_size(11.0).color(theme.warning()));
                                    ui.add_space(8.0);
                                    row_ui(ui, lang, 34.0, |ui| {
                                        ui.spacing_mut().item_spacing.x = 8.0;
                                        if ui.add_enabled_ui(!applying, |ui| {
                                            crate::screens::content::primary_button_for(ui, theme, i18n::t(lang, "d1Guard.confirm"))
                                        }).inner {
                                            confirm_apply = Some(db.name.clone());
                                        }
                                        if secondary_button(ui, theme, i18n::t(lang, "common.cancel")) {
                                            cancel_apply = true;
                                        }
                                    });
                                });
                        }
                    }
                    if let Some(state) = self.points.get(&db.name) {
                        ui.add_space(8.0);
                        paint_point(ui, lang, theme, &db.name, state);
                    }
                    if let Some(state) = self.backups.get(&db.name) {
                        ui.add_space(8.0);
                        paint_backup(ui, lang, theme, state);
                    }
                    if let Some(state) = self.applies.get(&db.name) {
                        ui.add_space(8.0);
                        paint_apply(ui, lang, theme, state);
                    }
                    ui.add_space(8.0);
                    ui.add(
                        Label::new(i18n::t(lang, "migrations.applyHint"))
                            .text_size(11.0)
                            .color(theme.muted()),
                    );
                    paint_backup_history(ui, lang, theme, &db.local_backups);
                });
                ui.add_space(rhythm::CARD_GAP);
            }

            if cancel_apply {
                self.confirming = None;
            }
            if let Some(database) = point_database {
                if let Some(root) = root.as_ref() {
                    if let Ok(targets) = osler_core::d1::targets(root) {
                        if let Some(target) = targets.into_iter().find(|t| t.database == database) {
                            let (tx, rx) = mpsc::channel();
                            self.points.insert(database.clone(), PointState::Running(rx));
                            let root = root.clone();
                            let redraw = ui.ctx().clone();
                            std::thread::spawn(move || {
                                let _ = tx.send(osler_core::d1_bookmarks::capture(&root, &target, "manual"));
                                redraw.request_repaint();
                            });
                            ui.ctx().request_repaint();
                        }
                    }
                }
            }
            if let Some(database) = backup_database {
                if let Some(root) = root.as_ref() {
                    if let Ok(targets) = osler_core::d1::targets(root) {
                        if let Some(target) = targets.into_iter().find(|t| t.database == database) {
                            let (tx, rx) = mpsc::channel();
                            self.backups.insert(database.clone(), BackupState::Running(rx));
                            let root = root.clone();
                            let redraw = ui.ctx().clone();
                            std::thread::spawn(move || {
                                let _ = tx.send(osler_core::d1_export::export(&root, &target));
                                redraw.request_repaint();
                            });
                            ui.ctx().request_repaint();
                        }
                    }
                }
            }
            if let Some(database) = confirm_apply {
                self.confirming = None;
                // The review the user just read is the only plan this click can
                // confirm, so it is taken out of the card and consumed.
                let review = match self.checks.remove(&database) {
                    Some(Check::Finished(Ok(review))) => Some(review),
                    other => {
                        if let Some(other) = other {
                            self.checks.insert(database.clone(), other);
                        }
                        None
                    }
                };
                match review {
                    Some(review) => {
                        let (tx, rx) = mpsc::channel();
                        self.applies.insert(database, ApplyState::Running(rx));
                        let redraw = ui.ctx().clone();
                        std::thread::spawn(move || {
                            let _ = tx.send(osler_core::d1_guard::apply_confirmed(review));
                            redraw.request_repaint();
                        });
                        ui.ctx().request_repaint();
                    }
                    None => {
                        self.applies
                            .insert(database, ApplyState::Done(Outcome::Refused(Refusal::UnknownHistory)));
                    }
                }
            }

            if let (Some(database), Some(root)) = (check_database, root.as_ref()) {
                let (tx, rx) = mpsc::channel();
                self.checks.insert(database.clone(), Check::Waiting(rx));
                let root = root.clone();
                let redraw = ui.ctx().clone();
                std::thread::spawn(move || {
                    let _ = tx.send(super::guarded_d1::review(&root, &database));
                    redraw.request_repaint();
                });
                ui.ctx().request_repaint();
            }

            card(ui, lang, theme, |ui| {
                ui.add(Label::new(i18n::t(lang, "migrations.versionTitle")).font(TextRole::Subheadline).color(theme.text()));
                ui.add_space(6.0);
                ui.add(Label::new(i18n::t(lang, "migrations.versionReadOnly")).text_size(12.0).color(theme.muted()));
                ui.add_space(10.0);
                let waiting = matches!(self.version_check, Some(VersionCheck::Waiting(_)));
                let pressed = ui.add_enabled_ui(root.is_some() && !waiting, |ui| {
                    secondary_button(ui, theme, i18n::t(lang, "migrations.versionCheck"))
                }).inner;
                if pressed {
                    if let Some(root) = root.clone() {
                        let (tx, rx) = mpsc::channel();
                        self.version_check = Some(VersionCheck::Waiting(rx));
                        let context = ui.ctx().clone();
                        std::thread::spawn(move || {
                            let _ = tx.send(upgrade_probe::read_recorded_version(&root));
                            context.request_repaint();
                        });
                        ui.ctx().request_repaint();
                    }
                }
                if let Some(check) = &self.version_check {
                    ui.add_space(8.0);
                    match check {
                        VersionCheck::Waiting(_) => {
                            ui.add(Label::new(i18n::t(lang, "migrations.checking")).text_size(12.0).color(theme.muted()));
                        }
                        VersionCheck::Finished(Ok(RecordedVersion::Recorded(version))) => {
                            crate::text::label_ltr(ui, version.clone(), 12.0, theme.text());
                        }
                        VersionCheck::Finished(Ok(RecordedVersion::NotRecorded)) => {
                            ui.add(Label::new(i18n::t(lang, "migrations.versionNotRecorded")).text_size(12.0).color(theme.muted()));
                        }
                        VersionCheck::Finished(Err(error)) => {
                            let key = match error {
                                ProbeError::Project(_) | ProbeError::MissingMainBinding | ProbeError::AmbiguousMainBinding | ProbeError::InvalidDatabaseName
                                    => "migrations.versionUnknownDatabase",
                                ProbeError::Command(_) | ProbeError::Failed(_) | ProbeError::Unrecognized
                                    => "migrations.versionUnknown",
                            };
                            ui.add(Label::new(i18n::t(lang, key)).text_size(12.0).color(theme.warning()));
                        }
                    }
                }
            });
            ui.add_space(rhythm::CARD_GAP);

            // Read saved points without asking Cloudflare to create or restore one.
            card(ui, lang, theme, |ui| {
                ui.add(Label::new(i18n::t(lang, "migrations.undoTitle")).font(TextRole::Subheadline).color(theme.text()));
                ui.add_space(6.0);
                ui.add(Label::new(i18n::t(lang, "migrations.undoLocalOnly")).text_size(12.0).color(theme.muted()));
                ui.add_space(10.0);
                row_ui(ui, lang, 34.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    if secondary_button(ui, theme, i18n::t(lang, "migrations.undoRead")) {
                        self.undo = root.as_ref().map(|path| osler_core::d1_bookmarks::read_undo_points(path, 5));
                    }
                });
                if let Some(result) = self.undo.as_ref() {
                    ui.add_space(8.0);
                    match result {
                        Ok(points) if points.is_empty() => {
                            ui.add(Label::new(i18n::t(lang, "migrations.undoEmpty")).text_size(12.0).color(theme.muted()));
                        }
                        Ok(points) => {
                            for point in points {
                                ui.separator();
                                let when = if point.at == 0 {
                                    i18n::t(lang, "migrations.undoUnknownDate").to_string()
                                } else {
                                    osler_core::d1_bookmarks::format_epoch(point.at)
                                };
                                crate::text::label_ltr(ui, format!("{}  ·  {when}", point.database), 12.0, theme.text());
                                let label = match point.label.as_str() {
                                    "apply" => "migrations.point.apply",
                                    "restore" => "migrations.point.restore",
                                    "manual" => "migrations.point.manual",
                                    "workflow" => "migrations.point.workflow",
                                    _ => "migrations.putBackUnlabelled",
                                };
                                ui.add(Label::new(i18n::t(lang, label)).text_size(11.0).color(theme.muted()));
                                ui.add_enabled_ui(false, |ui| {
                                    secondary_button(ui, theme, i18n::t(lang, "migrations.putBack"));
                                });
                            }
                        }
                        Err(_) => {
                            ui.add(Label::new(i18n::t(lang, "migrations.undoUnreadable")).text_size(12.0).color(theme.warning()));
                        }
                    }
                }
            });
            ui.add_space(rhythm::CARD_GAP);

            // The file is an index of previous operations, not a bucket listing.
            card(ui, lang, theme, |ui| {
                ui.add(Label::new(i18n::t(lang, "migrations.cloudTitle")).font(TextRole::Subheadline).color(theme.text()));
                ui.add_space(6.0);
                ui.add(Label::new(i18n::t(lang, "migrations.cloudLocalOnly")).text_size(12.0).color(theme.muted()));
                ui.add_space(10.0);
                if secondary_button(ui, theme, i18n::t(lang, "migrations.cloudRead")) {
                    self.cloud_index = root.as_ref().map(|path| osler_core::r2_index::read_index(path));
                }
                if let Some(result) = self.cloud_index.as_ref() {
                    ui.add_space(8.0);
                    let text = match result {
                        Ok(index) if index.bucket.is_empty() => i18n::t(lang, "migrations.cloudNoLocalBucket").to_string(),
                        Ok(index) => {
                            crate::text::label_ltr(ui, index.bucket.clone(), 12.0, theme.text());
                            i18n::t(lang, "migrations.cloudIndexed").replace("{count}", &index.objects.len().to_string())
                        }
                        Err(_) => i18n::t(lang, "migrations.cloudLocalUnreadable").to_string(),
                    };
                    ui.add(Label::new(text).text_size(12.0).color(theme.text()));
                }
                ui.add_space(8.0);
                row_ui(ui, lang, 34.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    ui.add_enabled_ui(false, |ui| {
                        secondary_button(ui, theme, i18n::t(lang, "migrations.cloudSave"));
                        secondary_button(ui, theme, i18n::t(lang, "migrations.cloudUpload"));
                        secondary_button(ui, theme, i18n::t(lang, "migrations.cloudPrune"));
                    });
                });
            });
            ui.add_space(rhythm::CARD_GAP);

            // This preview reads the saved rehearsal only. Running a rehearsal
            // creates a scratch database, which is not available here.
            card(ui, lang, theme, |ui| {
                ui.add(Label::new(i18n::t(lang, "migrations.proofTitle")).font(TextRole::Subheadline));
                ui.add_space(6.0);
                ui.add(Label::new(i18n::t(lang, "migrations.proofLocalOnly")).text_size(12.0).color(theme.muted()));
                ui.add_space(10.0);
                row_ui(ui, lang, 34.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    if secondary_button(ui, theme, i18n::t(lang, "migrations.proofRead")) {
                        self.proof = root.as_ref().map(|path| osler_core::restore_proof::read(path));
                    }
                    ui.add_enabled_ui(false, |ui| {
                        secondary_button(ui, theme, i18n::t(lang, "migrations.proofButton"));
                    });
                });
                if let Some(proof) = &self.proof {
                    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                        .map_or(0, |elapsed| elapsed.as_secs());
                    let key = match proof {
                        Ok(Some(record)) if record.is_fresh(now) => "migrations.proofLocalFresh",
                        Ok(Some(record)) if record.ok && record.at > 0 && record.at <= now => "migrations.proofLocalExpired",
                        Ok(Some(record)) if !record.ok => "migrations.proofLocalFailed",
                        Ok(Some(_)) | Err(_) => "migrations.proofLocalUnreadable",
                        Ok(None) => "migrations.proofLocalMissing",
                    };
                    ui.add_space(8.0);
                    ui.add(Label::new(i18n::t(lang, key)).text_size(12.0).color(theme.text()));
                }
            });


        });
            });
    }
}

fn paint_local_backup(ui: &mut egui::Ui, lang: Lang, theme: Theme, backups: &LocalBackups) {
    let (key, ink) = match backups {
        LocalBackups::Unreadable => ("migrations.localBackupUnreadable", theme.warning()),
        LocalBackups::Listed(entries) if entries.is_empty() => ("migrations.localBackupMissing", theme.muted()),
        LocalBackups::Listed(_) => ("migrations.localBackupFound", theme.text()),
    };
    ui.add(Label::new(i18n::t(lang, key)).text_size(12.0).color(ink));
    if let Some(backup) = backups.latest() {
        paint_backup_metadata(ui, lang, theme, backup);
    }
}

fn paint_backup_metadata(ui: &mut egui::Ui, lang: Lang, theme: Theme, backup: &LocalBackup) {
    crate::text::label_ltr(ui, backup.name.clone(), 11.0, theme.muted());
    if backup.stamp == 0 {
        ui.add(Label::new(i18n::t(lang, "migrations.undoUnknownDate")).text_size(11.0).color(theme.muted()));
    } else {
        crate::text::label_ltr(ui, osler_core::d1_bookmarks::format_epoch(backup.stamp), 11.0, theme.muted());
    }
    let size = i18n::t(lang, "migrations.localBackupSize").replace("{bytes}", &backup.bytes.to_string());
    ui.add(Label::new(size).text_size(11.0).color(theme.muted()));
}

fn paint_backup_history(ui: &mut egui::Ui, lang: Lang, theme: Theme, backups: &LocalBackups) {
    let LocalBackups::Listed(entries) = backups else { return };
    if entries.is_empty() {
        return;
    }
    ui.add_space(16.0);
    ui.separator();
    ui.add_space(12.0);
    ui.add(Label::new(i18n::t(lang, "migrations.backupsTitle")).text_size(13.0).color(theme.text()));
    ui.add(Label::new(i18n::t(lang, "migrations.localBackupRestoreUnavailable")).text_size(11.0).color(theme.muted()));
    for backup in entries {
        ui.add_space(6.0);
        paint_backup_metadata(ui, lang, theme, backup);
        ui.add_enabled_ui(false, |ui| {
            secondary_button(ui, theme, i18n::t(lang, "migrations.restore"));
        });
    }
}

/// The point that was just taken, or the sentence explaining why none was.
fn paint_point(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    database: &str,
    state: &PointState,
) {
    match state {
        PointState::Running(_) => {
            ui.add(Label::new(i18n::t(lang, "migrations.pointTaking")).text_size(12.0).color(theme.muted()));
        }
        PointState::Done(Ok(record)) => {
            ui.add(
                Label::new(i18n::t(lang, "migrations.bookmarkDone").replace("{database}", database))
                    .text_size(12.0)
                    .color(theme.text()),
            );
            crate::text::label_ltr(ui, record.bookmark.clone(), 11.0, theme.muted());
        }
        PointState::Done(Err(why)) => {
            ui.add(Label::new(why.clone()).text_size(12.0).color(theme.warning()));
        }
    }
}

/// A backup either finished with a file or refused with a sentence; both are
/// shown where the button is, so a failed backup cannot look like a taken one.
fn paint_backup(ui: &mut egui::Ui, lang: Lang, theme: Theme, state: &BackupState) {
    match state {
        BackupState::Running(_) => {
            ui.add(Label::new(i18n::t(lang, "migrations.backingUp")).text_size(12.0).color(theme.muted()));
        }
        BackupState::Done(Ok(exported)) => {
            let name = exported
                .path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            let kb = (exported.bytes / 1024).to_string();
            ui.add(
                Label::new(i18n::t(lang, "migrations.backupAt").replace("{kb}", &kb))
                    .text_size(12.0)
                    .color(theme.text()),
            );
            crate::text::label_ltr(ui, name, 11.0, theme.muted());
            crate::text::label_ltr(ui, format!("sha256 {}", exported.sha256), 10.0, theme.muted());
        }
        BackupState::Done(Err(why)) => {
            ui.add(Label::new(why.clone()).text_size(12.0).color(theme.warning()));
        }
    }
}

/// What the confirmed apply came back with. The three outcomes are kept apart
/// because only one of them says the migrations landed: an unconfirmed run may
/// have applied some of them, and a refusal means nothing was dispatched.
fn paint_apply(ui: &mut egui::Ui, lang: Lang, theme: Theme, state: &ApplyState) {
    match state {
        ApplyState::Running(_) => {
            ui.add(Label::new(i18n::t(lang, "d1Guard.applying")).text_size(12.0).color(theme.muted()));
        }
        ApplyState::Done(outcome) => match outcome {
            Outcome::Refused(refusal) => {
                ui.add(
                    Label::new(i18n::t(lang, super::guarded_d1::reason(refusal)))
                        .text_size(12.0)
                        .color(theme.warning()),
                );
                ui.add(Label::new(i18n::t(lang, "d1Guard.noDispatch")).text_size(11.0).color(theme.muted()));
            }
            Outcome::Verified { bookmark } => {
                ui.add(Label::new(i18n::t(lang, "d1Guard.verified")).text_size(12.0).color(theme.text()));
                ui.add(Label::new(i18n::t(lang, "d1Guard.bookmarkSaved")).text_size(11.0).color(theme.muted()));
                crate::text::label_ltr(ui, bookmark.clone(), 11.0, theme.muted());
            }
            Outcome::Unconfirmed { bookmark } => {
                ui.add(Label::new(i18n::t(lang, "d1Guard.unconfirmed")).text_size(12.0).color(theme.warning()));
                if !bookmark.is_empty() {
                    ui.add(Label::new(i18n::t(lang, "d1Guard.bookmarkSaved")).text_size(11.0).color(theme.muted()));
                    crate::text::label_ltr(ui, bookmark.clone(), 11.0, theme.muted());
                }
            }
        },
    }
}

fn paint_check(ui: &mut egui::Ui, lang: Lang, theme: Theme, check: &Check) {
    let (text, ink) = match check {
        Check::Waiting(_) => (i18n::t(lang, "migrations.checking").to_string(), theme.muted()),
        Check::Finished(Ok(status)) if status.pending().next().is_none() =>
            (i18n::t(lang, "migrations.noPending").to_string(), theme.text()),
        Check::Finished(Ok(status)) => (
            i18n::t(lang, "migrations.pendingTotal").replace("{count}", &status.pending().count().to_string()),
            theme.warning(),
        ),
        Check::Finished(Err(error)) => {
            let key = super::guarded_d1::reason(error);
            (i18n::t(lang, key).to_string(), theme.warning())
        }
    };
    ui.add(Label::new(text).text_size(12.0).color(ink));
    if let Check::Finished(Ok(status)) = check {
        for filename in status.pending() {
            crate::text::label_ltr(ui, filename, 11.0, theme.muted());
        }
    }
}

/// The databases the Worker declares, with their migration files.
///
/// The parsing is osler-core's (crates/osler-core/src/d1.rs) because the Tauri
/// window asks the same question, and two parsers of one wrangler.toml is how
/// the two windows start disagreeing about which databases exist.
pub fn databases_in(root: &Path) -> Vec<Database> {
    let Ok(targets) = osler_core::d1::targets(root) else {
        return Vec::new();
    };
    targets
        .into_iter()
        .map(|t| Database {
            files: osler_core::d1::migration_files(root, &t),
            binding: t.binding,
            local_backups: LocalBackups::read(root, &t.database),
            name: t.database,
            dir: t.migrations_dir,
        })
        .collect()
}

fn card(ui: &mut egui::Ui, lang: Lang, theme: Theme, add: impl FnOnce(&mut egui::Ui)) {
    let width = ui.available_width();
    let pad = rhythm::CARD_PAD as i8;
    egui::Frame::NONE
        .fill(theme.surface())
        .stroke(egui::Stroke::new(1.0, theme.border()))
        .corner_radius(metrics::RADIUS)
        .inner_margin(egui::Margin::symmetric(pad, pad))
        .show(ui, |ui| {
            ui.set_width((width - 2.0 * rhythm::CARD_PAD - 2.0).max(220.0));
            ui.with_layout(column(lang), |ui| add(ui));
        });
}

fn note_box(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    text: &str,
    fill: egui::Color32,
    ink: egui::Color32,
) {
    let width = ui.available_width();
    egui::Frame::NONE
        .fill(fill)
        .corner_radius(metrics::RADIUS_SM)
        .inner_margin(egui::Margin::symmetric(12, 10))
        .show(ui, |ui| {
            ui.set_width((width - 26.0).max(200.0));
            ui.with_layout(column(lang), |ui| {
                ui.add(Label::new(text.to_string()).text_size(12.0).color(ink));
            });
        });
}

fn secondary_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    button(ui, theme, label, theme.palette().surface_2, theme.text())
}

fn button(
    ui: &mut egui::Ui,
    theme: Theme,
    label: &str,
    fill: egui::Color32,
    ink: egui::Color32,
) -> bool {
    let enabled = ui.is_enabled();
    let ink = if enabled { ink } else { theme.dim() };
    let galley = crate::text::galley(ui, label.to_string(), egui::FontId::proportional(13.0), ink);
    let size = Vec2::new(galley.size().x + 28.0, galley.size().y + 16.0);
    let sense = if enabled { Sense::click() } else { Sense::hover() };
    let (rect, response) = ui.allocate_exact_size(size, sense);
    let (fill, stroke) = if !enabled {
        (theme.surface(), egui::Stroke::new(1.0, theme.border()))
    } else if response.hovered() {
        (fill.gamma_multiply(1.08), egui::Stroke::NONE)
    } else {
        (fill, egui::Stroke::NONE)
    };
    ui.painter().rect(rect, metrics::RADIUS_SM, fill, stroke, egui::StrokeKind::Inside);
    let pos = rect.center() - galley.size() / 2.0;
    ui.painter().galley(pos, galley, ink);
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        eprintln!(
            "OSLER_RECT migrations-button label={label} px={:.0},{:.0} enabled={enabled} clicked={}",
            rect.center().x,
            rect.center().y,
            response.clicked()
        );
    }
    response.clicked()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn existing_export_metadata_is_not_confused_with_empty_or_unreadable() {
        let root = std::env::temp_dir().join(format!("osler-native-backup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let db = "school-cloud";
        assert_eq!(LocalBackups::read(&root, db), LocalBackups::Listed(Vec::new()));
        let dir = osler_core::d1_backups::backup_dir(&root);
        std::fs::create_dir_all(&dir).unwrap();
        let older = dir.join("school-cloud-100.sql");
        let latest = dir.join("school-cloud-200.sql");
        let other_db = dir.join("school-cloud-2-500.sql");
        std::fs::write(&older, b"test").unwrap();
        std::fs::write(&latest, b"contents not read").unwrap();
        std::fs::write(&other_db, b"not this database").unwrap();
        assert_eq!(LocalBackups::read(&root, db), LocalBackups::Listed(vec![
            LocalBackup { name: "school-cloud-200.sql".into(), stamp: 200, bytes: 17 },
            LocalBackup { name: "school-cloud-100.sql".into(), stamp: 100, bytes: 4 },
        ]));
        assert_eq!(std::fs::read(&latest).unwrap(), b"contents not read");
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::write(dir, b"not a directory").unwrap();
        assert_eq!(LocalBackups::read(&root, db), LocalBackups::Unreadable);
        std::fs::remove_dir_all(root).unwrap();
    }
}
