//! Reviewed local patch and recovery, separate from the GitHub review/apply.

use super::{debug_rect, source_field};
use crate::i18n::{self, Lang};
use crate::screens::row_ui;
use crate::theme::Theme;
use crate::tokens::metrics;
use fastframe_ui::{Label, TextRole};
use osler_core::local_patch::{self, CheckError, OperationReport, Plan, RollbackPlan};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::time::Duration;

type Pair = (String, String);

#[derive(Default)]
pub struct Comparison {
    source: String,
    current: Option<Pair>,
    check_rx: Option<Receiver<Result<Plan, CheckError>>>,
    result: Option<Result<Plan, CheckError>>,
    confirm_apply: bool,
    recovery: Option<Result<Vec<String>, String>>,
    undo: Option<RollbackPlan>,
    job: Option<Receiver<Event>>,
    changed: Option<(PathBuf, bool, Result<OperationReport, String>)>,
}

enum Event {
    List(Result<Vec<String>, String>),
    Undo(Result<RollbackPlan, String>),
    Changed(PathBuf, bool, Result<OperationReport, String>),
}

impl Comparison {
    pub fn busy(&self) -> bool {
        self.job.is_some()
    }

    fn run(&mut self, ctx: &egui::Context, f: impl FnOnce() -> Event + Send + 'static) {
        let (tx, rx) = mpsc::channel();
        let ctx = ctx.clone();
        std::thread::spawn(move || {
            let _ = tx.send(f());
            ctx.request_repaint();
        });
        self.job = Some(rx);
    }

    fn poll_job(&mut self, ctx: &egui::Context, target: &str) {
        let Some(rx) = &self.job else { return };
        let event = match rx.try_recv() {
            Ok(event) => event,
            Err(TryRecvError::Empty) => {
                ctx.request_repaint_after(Duration::from_millis(50));
                return;
            }
            Err(TryRecvError::Disconnected) => {
                Event::Changed(PathBuf::from(target), false, Err(String::new()))
            }
        };
        self.job = None;
        match event {
            Event::List(result) => self.recovery = Some(result),
            Event::Undo(Ok(plan)) => self.undo = Some(plan),
            Event::Undo(Err(err)) => self.recovery = Some(Err(err)),
            Event::Changed(path, undo, result) => {
                self.changed = Some((path, undo, result));
                self.recovery = None;
                self.result = None;
            }
        }
    }
    pub fn ui(
        &mut self,
        ui: &mut egui::Ui,
        lang: Lang,
        theme: Theme,
        target: &str,
        applying: bool,
    ) {
        egui::Frame::NONE
            .fill(theme.surface())
            .stroke(egui::Stroke::new(1.0, theme.border()))
            .corner_radius(metrics::RADIUS_LG)
            .inner_margin(egui::Margin::symmetric(
                metrics::CARD_PAD_X as i8,
                metrics::CARD_PAD_Y as i8,
            ))
            .show(ui, |ui| {
                ui.set_width(ui.available_width() - 2.0);
                ui.with_layout(crate::screens::column(lang), |ui| {
                    ui.add(
                        Label::new(i18n::t(lang, "updater.localCompare")).font(TextRole::Headline),
                    );
                    self.poll_job(ui.ctx(), target);
                    ui.add_enabled_ui(!self.busy() && !applying, |ui| {
                        source_field(
                            ui,
                            lang,
                            theme,
                            "updater.localFolder",
                            &mut self.source,
                            "/path/to/osler-source",
                        )
                    });
                    let pair = (self.source.trim().to_owned(), target.trim().to_owned());
                    self.update_fields(&pair, applying);
                    self.poll(ui.ctx());
                    ui.add_space(8.0);
                    row_ui(ui, lang, 28.0, |ui| {
                        let can_check = !applying
                            && !self.busy()
                            && self.check_rx.is_none()
                            && !pair.0.is_empty()
                            && !pair.1.is_empty();
                        let button = ui.add_enabled_ui(can_check, |ui| {
                            crate::screens::content::button_for(
                                ui,
                                theme,
                                i18n::t(lang, "updater.localCheck"),
                            )
                        });
                        debug_rect("local-check", button.response.rect);
                        if button.inner && can_check {
                            self.start(&pair, ui.ctx());
                        }
                    });
                    ui.add_space(4.0);
                    ui.add(
                        Label::new(i18n::t(lang, "updater.localReadOnly"))
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                    if self.check_rx.is_some() {
                        ui.add(
                            Label::new(i18n::t(lang, "updater.localChecking"))
                                .text_size(13.0)
                                .color(theme.muted()),
                        );
                    }
                    if let Some(result) = &self.result {
                        ui.add_space(12.0);
                        match result {
                            Ok(plan) => report(ui, lang, theme, plan),
                            Err(err) => {
                                let key = match err {
                                    CheckError::InvalidSource => "updater.localInvalidSource",
                                    CheckError::InvalidTarget => "updater.chooseInstance",
                                    CheckError::OverlappingFolders => "updater.localOverlap",
                                    CheckError::MissingFramework => "updater.localMissingFramework",
                                    CheckError::Unreadable => "updater.localUnreadable",
                                    CheckError::TargetChanged => "updater.localTargetChanged",
                                    CheckError::InvalidManifest => "updater.localInvalidManifest",
                                };
                                let warning = ui.add(
                                    Label::new(i18n::t(lang, key))
                                        .text_size(13.0)
                                        .color(theme.danger()),
                                );
                                debug_rect("local-error", warning.rect);
                            }
                        }
                    }
                    let can_act = !applying && !self.busy() && self.check_rx.is_none();
                    if self
                        .result
                        .as_ref()
                        .is_some_and(|r| r.as_ref().is_ok_and(|p| !p.changes.is_empty()))
                    {
                        ui.add_space(8.0);
                        if self.confirm_apply {
                            ui.add(
                                Label::new(i18n::t(lang, "updater.localApplyWarning"))
                                    .text_size(12.0)
                                    .color(theme.accent()),
                            );
                        }
                        let key = if self.confirm_apply {
                            "updater.localApplyConfirm"
                        } else {
                            "updater.localApplyReview"
                        };
                        if action(ui, lang, theme, key, can_act) {
                            if self.confirm_apply {
                                if let Some(Ok(plan)) = self.result.take() {
                                    self.confirm_apply = false;
                                    self.undo = None;
                                    self.changed = None;
                                    self.run(ui.ctx(), move || {
                                        let path = plan.target.clone();
                                        Event::Changed(path, false, local_patch::apply(&plan))
                                    });
                                }
                            } else {
                                self.confirm_apply = true;
                                self.undo = None;
                            }
                        }
                    }
                    ui.add_space(12.0);
                    if let Some((path, undo, result)) = &self.changed {
                        let key = match result {
                            Ok(r) if r.error.is_none() && *undo => "updater.localRestored",
                            Ok(r) if r.error.is_none() => "updater.localApplied",
                            Ok(_) => "updater.localPartial",
                            Err(e) if e.is_empty() => "updater.localUnknown",
                            Err(_) => "updater.localStopped",
                        };
                        ui.add(Label::new(i18n::t(lang, key)).font(TextRole::Headline));
                        path_line(ui, lang, theme, "updater.resultTarget", path);
                        match result {
                            Ok(r) => {
                                crate::text::label_ltr(
                                    ui,
                                    r.snapshot_id.clone(),
                                    11.0,
                                    theme.muted(),
                                );
                                let count =
                                    i18n::count(lang, r.verified_files as u64, "common.noun.file");
                                ui.add(
                                    Label::new(i18n::t_args(
                                        lang,
                                        "updater.localVerifiedCount",
                                        &[("count", &count)],
                                    ))
                                    .text_size(12.0)
                                    .color(theme.muted()),
                                );
                                if let Some(error) = &r.error {
                                    ui.add(
                                        Label::new(error.clone())
                                            .text_size(12.0)
                                            .color(theme.danger()),
                                    );
                                }
                            }
                            Err(e) if !e.is_empty() => {
                                ui.add(Label::new(e.clone()).text_size(12.0).color(theme.danger()));
                            }
                            _ => (),
                        }
                    }
                    if self.busy() {
                        ui.add(
                            Label::new(i18n::t(lang, "updater.localWorking"))
                                .text_size(12.0)
                                .color(theme.muted()),
                        );
                    }
                    let can_act = can_act && !self.busy();
                    if action(
                        ui,
                        lang,
                        theme,
                        "updater.localRecovery",
                        can_act && !target.trim().is_empty(),
                    ) {
                        let dir = PathBuf::from(target.trim());
                        self.undo = None;
                        self.confirm_apply = false;
                        self.run(ui.ctx(), move || {
                            Event::List(local_patch::snapshot_ids(&dir))
                        });
                    }
                    let mut review = None;
                    match &self.recovery {
                        Some(Ok(ids)) if ids.is_empty() => {
                            ui.add(
                                Label::new(i18n::t(lang, "updater.localNoRecovery"))
                                    .text_size(12.0)
                                    .color(theme.muted()),
                            );
                        }
                        Some(Ok(ids)) => {
                            for id in ids {
                                ui.push_id(id, |ui| {
                                    crate::text::label_ltr(ui, id.clone(), 12.0, theme.text());
                                    if action(
                                        ui,
                                        lang,
                                        theme,
                                        "updater.localUndoReview",
                                        can_act && !self.busy(),
                                    ) {
                                        review = Some(id.clone());
                                    }
                                });
                            }
                        }
                        Some(Err(e)) => {
                            ui.add(Label::new(e.clone()).text_size(12.0).color(theme.danger()));
                        }
                        None => (),
                    }
                    if let Some(id) = review {
                        let dir = PathBuf::from(target.trim());
                        self.confirm_apply = false;
                        self.undo = None;
                        self.run(ui.ctx(), move || {
                            Event::Undo(local_patch::review_rollback(&dir, &id))
                        });
                    }
                    if let Some(undo) = &self.undo {
                        ui.add_space(8.0);
                        path_line(ui, lang, theme, "updater.resultTarget", undo.target());
                        crate::text::label_ltr(
                            ui,
                            undo.snapshot_id().to_owned(),
                            12.0,
                            theme.muted(),
                        );
                        if undo.changes().next().is_none() && undo.created_dirs().next().is_none() {
                            ui.add(
                                Label::new(i18n::t(lang, "updater.localNothingUndo"))
                                    .text_size(12.0)
                                    .color(theme.muted()),
                            );
                        } else {
                            for (path, remove) in undo.changes() {
                                let key = if remove {
                                    "updater.localUndoRemove"
                                } else {
                                    "updater.localUndoRestore"
                                };
                                ui.add(
                                    Label::new(i18n::t(lang, key))
                                        .text_size(11.0)
                                        .color(theme.accent()),
                                );
                                egui::ScrollArea::horizontal().id_salt(("undo", path)).show(
                                    ui,
                                    |ui| {
                                        crate::text::label_ltr(
                                            ui,
                                            path.to_owned(),
                                            12.0,
                                            theme.text(),
                                        );
                                    },
                                );
                            }
                            for dir in undo.created_dirs() {
                                ui.add(
                                    Label::new(i18n::t(lang, "updater.localUndoDirectory"))
                                        .text_size(11.0)
                                        .color(theme.accent()),
                                );
                                egui::ScrollArea::horizontal()
                                    .id_salt(("undo-dir", dir))
                                    .show(ui, |ui| {
                                        crate::text::label_ltr(
                                            ui,
                                            dir.to_owned(),
                                            12.0,
                                            theme.text(),
                                        );
                                    });
                            }
                            if action(
                                ui,
                                lang,
                                theme,
                                "updater.localUndoConfirm",
                                can_act && !self.busy(),
                            ) {
                                if let Some(plan) = self.undo.take() {
                                    self.result = None;
                                    self.changed = None;
                                    self.run(ui.ctx(), move || {
                                        let path = plan.target().to_owned();
                                        Event::Changed(path, true, local_patch::rollback(&plan))
                                    });
                                }
                            }
                        }
                    }
                });
            });
    }

    fn update_fields(&mut self, pair: &Pair, applying: bool) {
        if self.current.as_ref() != Some(pair) || applying {
            self.current = Some(pair.clone());
            self.result = None;
            self.undo = None;
            self.confirm_apply = false;
            self.recovery = None;
            // The obsolete job can finish reading, but it cannot deliver a
            // result to the form after either field was edited.
            self.check_rx = None;
        }
    }

    fn start(&mut self, pair: &Pair, ctx: &egui::Context) {
        self.result = None;
        self.confirm_apply = false;
        let (source, target) = (PathBuf::from(&pair.0), PathBuf::from(&pair.1));
        let ctx = ctx.clone();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(local_patch::check(&source, &target));
            ctx.request_repaint();
        });
        self.check_rx = Some(rx);
    }

    fn poll(&mut self, ctx: &egui::Context) {
        let Some(rx) = &self.check_rx else { return };
        let result = match rx.try_recv() {
            Ok(result) => result,
            Err(TryRecvError::Disconnected) => Err(CheckError::Unreadable),
            Err(TryRecvError::Empty) => {
                ctx.request_repaint_after(Duration::from_millis(50));
                return;
            }
        };
        self.check_rx = None;
        self.result = Some(result);
    }
}

fn action(ui: &mut egui::Ui, lang: Lang, theme: Theme, key: &str, enabled: bool) -> bool {
    let response = ui.add_enabled_ui(enabled, |ui| {
        crate::screens::content::button_for(ui, theme, i18n::t(lang, key))
    });
    debug_rect(key, response.response.rect);
    enabled && response.inner
}

fn path_line(ui: &mut egui::Ui, lang: Lang, theme: Theme, key: &str, path: &Path) {
    ui.add(
        Label::new(i18n::t(lang, key))
            .text_size(11.0)
            .color(theme.muted()),
    );
    let label = path.to_string_lossy();
    egui::ScrollArea::horizontal().id_salt(key).show(ui, |ui| {
        crate::text::label_ltr(ui, label.into_owned(), 12.0, theme.text());
    });
}

fn report(ui: &mut egui::Ui, lang: Lang, theme: Theme, plan: &Plan) {
    let title = if plan.changes.is_empty() {
        i18n::t(lang, "updater.localMatch").to_string()
    } else {
        i18n::t_args(
            lang,
            "updater.localDiffers",
            &[(
                "count",
                &i18n::count(lang, plan.changes.len() as u64, "common.noun.file"),
            )],
        )
    };
    let heading = ui.add(Label::new(title).font(TextRole::Headline));
    debug_rect("local-report", heading.rect);
    path_line(ui, lang, theme, "updater.localFolder", &plan.source);
    path_line(ui, lang, theme, "updater.resultTarget", &plan.target);
    if !plan.changes.is_empty() {
        let count = |key: &str, n: usize| {
            i18n::t_args(
                lang,
                key,
                &[("count", &i18n::count(lang, n as u64, "common.noun.file"))],
            )
        };
        let counts = format!(
            "{} · {}",
            count("updater.modified", plan.modified),
            count("updater.added", plan.added)
        );
        ui.add(Label::new(counts).text_size(12.0).color(theme.muted()));
    }
    let badge_width = (ui.available_width() - 24.0).max(0.0);
    egui::Frame::NONE
        .fill(theme.success().gamma_multiply(0.08))
        .stroke(egui::Stroke::new(1.0, theme.success().gamma_multiply(0.2)))
        .corner_radius(metrics::RADIUS)
        .inner_margin(egui::Margin::symmetric(12, 8))
        .show(ui, |ui| {
            ui.set_width(badge_width);
            ui.add(
                Label::new(i18n::t(lang, "updater.localProtected"))
                    .text_size(12.0)
                    .color(theme.muted()),
            );
        });
    if plan.changes.is_empty() {
        return;
    }
    ui.add_space(8.0);
    let files_width = (ui.available_width() - 16.0).max(0.0);
    egui::Frame::NONE
        .fill(theme.palette().surface_2)
        .corner_radius(metrics::RADIUS)
        .inner_margin(8)
        .show(ui, |ui| {
            ui.set_width(files_width);
            // The surrounding Updater view owns vertical scroll.
            ui.with_layout(crate::screens::column(lang), |ui| {
                for entry in &plan.changes {
                    let (key, color) = if entry.added {
                        ("updater.diff.added", theme.success())
                    } else {
                        ("updater.diff.modified", theme.accent())
                    };
                    ui.add(Label::new(i18n::t(lang, key)).text_size(11.0).color(color));
                    egui::ScrollArea::horizontal()
                        .id_salt(&entry.path)
                        .show(ui, |ui| {
                            crate::text::label_ltr(ui, entry.path.clone(), 12.0, theme.text());
                        });
                    ui.add_space(4.0);
                }
            });
        });
    if !plan.dependency_changes.is_empty() {
        ui.add_space(8.0);
        ui.add(Label::new(i18n::t(lang, "updater.localDependencies")).font(TextRole::Headline));
        for change in &plan.dependency_changes {
            let (key, color) = if change.added {
                ("updater.diff.added", theme.success())
            } else {
                ("updater.diff.modified", theme.accent())
            };
            ui.add(Label::new(i18n::t(lang, key)).text_size(11.0).color(color));
            egui::ScrollArea::horizontal()
                .id_salt((change.section, &change.name))
                .show(ui, |ui| {
                    crate::text::label_ltr(
                        ui,
                        format!("{} / {}", change.section, change.name),
                        12.0,
                        theme.text(),
                    );
                    let hidden = i18n::t(lang, "updater.localCustomSpec");
                    if let Some(after) = &change.after {
                        let spec = match &change.before {
                            Some(before) => format!("{before} → {after}"),
                            None if change.added => after.clone(),
                            None => format!("… → {after}"),
                        };
                        crate::text::label_ltr(ui, spec, 11.0, theme.muted());
                    }
                    if change.after.is_none() || (!change.added && change.before.is_none()) {
                        ui.add(Label::new(hidden).text_size(11.0).color(theme.muted()));
                    }
                });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editing_either_folder_drops_the_in_flight_comparison_and_its_result() {
        let mut view = Comparison::default();
        let original = ("original-source".into(), "original-target".into());
        let changed = ("different-source".into(), "original-target".into());
        view.update_fields(&original, false);
        let (tx, rx) = mpsc::channel();
        view.check_rx = Some(rx);
        view.update_fields(&original, false);
        assert!(view.check_rx.is_some());
        view.update_fields(&changed, false);
        assert!(tx.send(Err(CheckError::Unreadable)).is_err());
        view.result = Some(Err(CheckError::Unreadable));
        view.update_fields(
            &("different-source".into(), "different-target".into()),
            false,
        );
        assert!(view.result.is_none());
    }
}
