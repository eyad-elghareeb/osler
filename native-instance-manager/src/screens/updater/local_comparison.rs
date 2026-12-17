//! View-only local patch comparison, separate from the GitHub review/apply.

use super::{debug_rect, source_field};
use crate::i18n::{self, Lang};
use crate::screens::row_ui;
use crate::theme::Theme;
use crate::tokens::metrics;
use fastframe_ui::{Label, TextRole};
use osler_core::local_patch::{self, CheckError, Plan};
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
}

impl Comparison {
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
                    source_field(
                        ui,
                        lang,
                        theme,
                        "updater.localFolder",
                        &mut self.source,
                        "/path/to/osler-source",
                    );
                    let pair = (self.source.trim().to_owned(), target.trim().to_owned());
                    self.update_fields(&pair, applying);
                    self.poll(ui.ctx());
                    ui.add_space(8.0);
                    row_ui(ui, lang, 28.0, |ui| {
                        let can_check = !applying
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
                });
            });
    }

    fn update_fields(&mut self, pair: &Pair, applying: bool) {
        if self.current.as_ref() != Some(pair) || applying {
            self.current = Some(pair.clone());
            self.result = None;
            // The obsolete job can finish reading, but it cannot deliver a
            // result to the form after either field was edited.
            self.check_rx = None;
        }
    }

    fn start(&mut self, pair: &Pair, ctx: &egui::Context) {
        self.result = None;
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
            egui::ScrollArea::vertical()
                .id_salt("local-patch-files")
                .max_height(160.0)
                .show(ui, |ui| {
                    ui.set_width(files_width);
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
                                    crate::text::label_ltr(
                                        ui,
                                        entry.path.clone(),
                                        12.0,
                                        theme.text(),
                                    );
                                });
                            ui.add_space(4.0);
                        }
                    });
                });
        });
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
