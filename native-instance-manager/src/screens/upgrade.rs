// screens/upgrade.rs — one upgrade, in one order, with the plan shown first.
//
// The plan is the shared one in `osler_core::upgrade`; gathering its facts
// and carrying it out live in `osler_core::upgrade_run`, so this screen is
// only the window: a version, the instance credential's home in the OS
// vault, the plan with every refusal, the run button, and what happened.
//
// The content copy is not a tick any more. The runner asks the instance to
// copy and verify its content bucket through the admin API, authenticated
// with the admin-scope API token saved in the vault, and stops if that does
// not finish clean. This screen never holds the token beyond the paste
// field, and clears that field the moment the vault has it.

use std::path::PathBuf;
use std::sync::{mpsc, Arc};

use osler_core::upgrade::UpgradePlan;
use osler_core::upgrade_run::{self, StepReport, UpgradeReport};

use egui::Vec2;
use fastframe_ui::{Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::{column, row_ui};
use crate::theme::Theme;
use crate::tokens::metrics;
use osler_core::Ctx;

mod rhythm {
    pub const TITLE_TO_CARD: f32 = 20.0;
    pub const CARD_GAP: f32 = 16.0;
    pub const CARD_PAD: f32 = 20.0;
}

enum RunEvent {
    Step(StepReport),
    Done(Box<UpgradeReport>),
}

#[derive(Default)]
pub struct Upgrade {
    to_version: String,
    plan: Option<UpgradePlan>,
    gathering: Option<mpsc::Receiver<UpgradePlan>>,
    running: Option<mpsc::Receiver<RunEvent>>,
    live_steps: Vec<StepReport>,
    result: Option<UpgradeReport>,
    /// The paste field. Cleared as soon as the vault accepts the token, and
    /// never read back out of the vault into this screen.
    credential_input: String,
    credential_saved: Option<bool>,
    notice: Option<(String, bool)>,
    /// The app's own sentence for "enter a version first", shown under the
    /// field rather than as a toast so it cannot scroll away.
    missing_version: bool,
    booted_hook: bool,
    root: Option<PathBuf>,
}

impl Upgrade {
    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<Ctx>) {
        let root = ctx.root();
        if root != self.root {
            self.root = root.clone();
            self.plan = None;
            self.gathering = None;
            self.result = None;
            self.live_steps.clear();
            self.credential_input.clear();
            self.credential_saved = None;
            self.notice = None;
        }
        if self.credential_saved.is_none() {
            if let Some(root) = &self.root {
                self.credential_saved = Some(
                    osler_core::vault::read_instance_token(root)
                        .map(|token| token.is_some())
                        .unwrap_or(false),
                );
            }
        }
        self.poll(ui.ctx());
        // A render hook, the same shape as OSLER_UPDATER_CHECK: open the plan
        // without a click, so a screenshot can show it.
        if !self.booted_hook && std::env::var("OSLER_UPGRADE_CHECK").is_ok() {
            self.booted_hook = true;
            if self.to_version.trim().is_empty() {
                self.to_version = "v1.1.0".to_string();
            }
            self.start_gather();
        }

        let busy = self.gathering.is_some() || self.running.is_some();
        let can_run = !busy && self.plan.as_ref().is_some_and(|plan| plan.can_run);
        let mut to_version = self.to_version.clone();
        let mut credential_input = self.credential_input.clone();
        let mut check = false;
        let mut run = false;
        let mut save_credential = false;
        let mut clear_credential = false;

        ui.with_layout(column(lang), |ui| {
            ui.add_space(24.0);
            ui.add(
                Label::new(i18n::t(lang, "upgrade.title"))
                    .font(TextRole::Title)
                    .color(theme.text()),
            );
            ui.add_space(4.0);
            ui.add(
                Label::new(i18n::t(lang, "upgrade.subtitle"))
                    .text_size(13.0)
                    .color(theme.muted()),
            );
            ui.add_space(rhythm::TITLE_TO_CARD);

            if let Some((text, is_error)) = self.notice.clone() {
                ui.add(
                    Label::new(text)
                        .font(TextRole::Subheadline)
                        .color(if is_error {
                            theme.palette().danger
                        } else {
                            theme.muted()
                        }),
                );
                ui.add_space(rhythm::CARD_GAP);
            }

            // ── What is being upgraded to ──
            card(ui, lang, theme, |ui| {
                ui.add(
                    Label::new(i18n::t(lang, "upgrade.toVersion"))
                        .font(TextRole::Subheadline)
                        .color(theme.text()),
                );
                ui.add_space(6.0);
                field(ui, theme, &mut to_version, "v1.1.0", false);
                ui.add_space(6.0);
                ui.add(
                    Label::new(i18n::t(lang, "upgrade.toVersionHint"))
                        .text_size(12.0)
                        .color(theme.muted()),
                );
                if self.missing_version {
                    ui.add_space(4.0);
                    ui.add(
                        Label::new(i18n::t(lang, "upgrade.needVersion"))
                            .text_size(12.0)
                            .color(theme.palette().danger),
                    );
                }
                ui.add_space(14.0);
                ui.add(
                    Label::new(i18n::t(lang, "upgrade.contentHint"))
                        .text_size(12.0)
                        .color(theme.muted()),
                );
                ui.add_space(16.0);
                row_ui(ui, lang, 34.0, |ui| {
                    if crate::screens::configure::secondary_button_for(
                        ui,
                        theme,
                        i18n::t(lang, "upgrade.check"),
                    ) && !busy
                    {
                        check = true;
                    }
                    ui.add_space(8.0);
                    if run_button(ui, theme, i18n::t(lang, "upgrade.run"), can_run) {
                        run = true;
                    }
                    if busy {
                        ui.add_space(8.0);
                        ui.add(
                            Label::new(i18n::t(
                                lang,
                                if self.running.is_some() {
                                    "upgrade.running"
                                } else {
                                    "upgrade.checking"
                                },
                            ))
                            .text_size(12.5)
                            .color(theme.muted()),
                        );
                    }
                });
            });

            // ── The credential, and where it lives ──
            ui.add_space(rhythm::CARD_GAP);
            card(ui, lang, theme, |ui| {
                ui.add(
                    Label::new(i18n::t(lang, "upgrade.credentialTitle"))
                        .font(TextRole::Subheadline)
                        .color(theme.text()),
                );
                ui.add_space(6.0);
                ui.add(
                    Label::new(i18n::t(lang, "upgrade.credentialHint"))
                        .text_size(12.0)
                        .color(theme.muted()),
                );
                ui.add_space(8.0);
                ui.add(
                    Label::new(i18n::t(
                        lang,
                        if self.credential_saved == Some(true) {
                            "upgrade.credentialSaved"
                        } else {
                            "upgrade.credentialMissing"
                        },
                    ))
                    .text_size(12.5)
                    .color(theme.text()),
                );
                ui.add_space(8.0);
                field(
                    ui,
                    theme,
                    &mut credential_input,
                    i18n::t(lang, "upgrade.credentialPlaceholder"),
                    true,
                );
                ui.add_space(12.0);
                row_ui(ui, lang, 34.0, |ui| {
                    if crate::screens::configure::secondary_button_for(
                        ui,
                        theme,
                        i18n::t(lang, "upgrade.credentialSave"),
                    ) && !busy
                    {
                        save_credential = true;
                    }
                    if self.credential_saved == Some(true) {
                        ui.add_space(8.0);
                        if crate::screens::configure::secondary_button_for(
                            ui,
                            theme,
                            i18n::t(lang, "upgrade.credentialClear"),
                        ) && !busy
                        {
                            clear_credential = true;
                        }
                    }
                });
            });

            if let Some(plan) = &self.plan {
                ui.add_space(rhythm::CARD_GAP);
                self.plan_card(ui, lang, theme, plan);
            }

            if !self.live_steps.is_empty() || self.result.is_some() {
                ui.add_space(rhythm::CARD_GAP);
                self.result_card(ui, lang, theme);
            }

            ui.add_space(24.0);
        });

        if to_version != self.to_version {
            self.to_version = to_version;
            // A new target makes the old plan a statement about a different
            // upgrade, so it goes.
            self.plan = None;
            self.result = None;
        }
        self.credential_input = credential_input;

        if save_credential {
            self.save_credential(lang);
        }
        if clear_credential {
            self.clear_credential(lang);
        }
        if check {
            if self.to_version.trim().is_empty() {
                self.missing_version = true;
                self.plan = None;
            } else {
                self.missing_version = false;
                self.result = None;
                self.start_gather();
            }
        }
        if run {
            self.start_run();
        }
    }

    fn save_credential(&mut self, lang: Lang) {
        let Some(root) = self.root.clone() else {
            return;
        };
        match osler_core::vault::write_instance_token(&root, &self.credential_input) {
            Ok(()) => {
                self.credential_input.clear();
                self.credential_saved = Some(true);
                // The plan was built without this fact; it is stale now.
                self.plan = None;
                self.notice = Some((
                    i18n::t(lang, "upgrade.credentialSavedToast").to_string(),
                    false,
                ));
            }
            Err(err) => {
                self.notice = Some((err.english(), true));
            }
        }
    }

    fn clear_credential(&mut self, lang: Lang) {
        let Some(root) = self.root.clone() else {
            return;
        };
        match osler_core::vault::delete_instance_token(&root) {
            Ok(()) => {
                self.credential_saved = Some(false);
                self.plan = None;
                self.notice = Some((
                    i18n::t(lang, "upgrade.credentialClearedToast").to_string(),
                    false,
                ));
            }
            Err(err) => {
                self.notice = Some((err.english(), true));
            }
        }
    }

    fn poll(&mut self, ctx: &egui::Context) {
        if let Some(rx) = self.gathering.take() {
            match rx.try_recv() {
                Ok(plan) => self.plan = Some(plan),
                Err(mpsc::TryRecvError::Empty) => {
                    self.gathering = Some(rx);
                    ctx.request_repaint();
                }
                Err(mpsc::TryRecvError::Disconnected) => {}
            }
        }
        if let Some(rx) = self.running.take() {
            let mut still_running = true;
            loop {
                match rx.try_recv() {
                    Ok(RunEvent::Step(step)) => self.live_steps.push(step),
                    Ok(RunEvent::Done(report)) => {
                        self.plan = Some(report.plan.clone());
                        self.result = Some(*report);
                        still_running = false;
                    }
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => {
                        still_running = false;
                        break;
                    }
                }
            }
            if still_running {
                self.running = Some(rx);
                ctx.request_repaint();
            }
        }
    }

    fn start_gather(&mut self) {
        let Some(root) = self.root.clone() else {
            return;
        };
        let to_version = self.to_version.trim().to_string();
        let (tx, rx) = mpsc::channel();
        self.gathering = Some(rx);
        std::thread::spawn(move || {
            let _ = tx.send(upgrade_run::gather(&root, &to_version).plan);
        });
    }

    fn start_run(&mut self) {
        let Some(root) = self.root.clone() else {
            return;
        };
        let to_version = self.to_version.trim().to_string();
        let (tx, rx) = mpsc::channel();
        self.running = Some(rx);
        self.live_steps.clear();
        self.result = None;
        self.notice = None;
        std::thread::spawn(move || {
            let steps_tx = tx.clone();
            let report = upgrade_run::run(&root, &to_version, &mut |step| {
                let _ = steps_tx.send(RunEvent::Step(step.clone()));
            });
            let _ = tx.send(RunEvent::Done(Box::new(report)));
        });
    }

    fn plan_card(&self, ui: &mut egui::Ui, lang: Lang, theme: Theme, plan: &UpgradePlan) {
        card(ui, lang, theme, |ui| {
            ui.add(
                Label::new(i18n::t(lang, "upgrade.planTitle"))
                    .font(TextRole::Title3)
                    .color(theme.text()),
            );
            ui.add_space(6.0);
            let from = plan
                .from_version
                .clone()
                .unwrap_or_else(|| i18n::t(lang, "upgrade.unknownVersion").to_string());
            ui.add(
                Label::new(i18n::t_args(
                    lang,
                    "upgrade.planFromTo",
                    &[("from", &from), ("to", &plan.to_version)],
                ))
                .text_size(13.0)
                .color(theme.muted()),
            );
            if let Some(address) = &plan.worker_address {
                ui.add_space(4.0);
                ui.add(
                    Label::new(i18n::t_args(
                        lang,
                        "upgrade.planWorker",
                        &[("address", address)],
                    ))
                    .text_size(12.5)
                    .color(theme.muted()),
                );
            }

            if !plan.can_run {
                ui.add_space(12.0);
                egui::Frame::NONE
                    .fill(theme.palette().surface_2)
                    .stroke(egui::Stroke::new(1.0, theme.palette().danger))
                    .corner_radius(metrics::RADIUS)
                    .inner_margin(egui::Margin::symmetric(14, 12))
                    .show(ui, |ui| {
                        ui.add(
                            Label::new(i18n::t(lang, "upgrade.refused"))
                                .font(TextRole::Subheadline)
                                .color(theme.text()),
                        );
                        for reason in &plan.refusals {
                            ui.add_space(6.0);
                            ui.add(
                                Label::new(reason.as_str())
                                    .text_size(12.5)
                                    .color(theme.muted()),
                            );
                        }
                    });
            }

            for (index, step) in plan.steps.iter().enumerate() {
                ui.add_space(10.0);
                egui::Frame::NONE
                    .fill(theme.palette().surface_2)
                    .stroke(egui::Stroke::new(1.0, theme.border()))
                    .corner_radius(metrics::RADIUS)
                    .inner_margin(egui::Margin::symmetric(14, 10))
                    .show(ui, |ui| {
                        ui.add(
                            Label::new(format!("{}. {}", index + 1, step.title))
                                .font(TextRole::Subheadline)
                                .color(theme.text()),
                        );
                        if !step.detail.is_empty() {
                            ui.add_space(4.0);
                            ui.add(
                                Label::new(step.detail.as_str())
                                    .text_size(12.5)
                                    .color(theme.muted()),
                            );
                        }
                    });
            }
        });
    }

    fn result_card(&self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        card(ui, lang, theme, |ui| {
            ui.add(
                Label::new(i18n::t(lang, "upgrade.resultTitle"))
                    .font(TextRole::Title3)
                    .color(theme.text()),
            );
            ui.add_space(6.0);
            let headline = match &self.result {
                None => i18n::t(lang, "upgrade.running").to_string(),
                Some(report) if !report.ran => i18n::t(lang, "upgrade.didNotRun").to_string(),
                Some(report) if report.verified => i18n::t(lang, "upgrade.verified").to_string(),
                Some(report) => i18n::t_args(
                    lang,
                    "upgrade.stoppedAt",
                    &[("step", report.stopped_at.as_deref().unwrap_or(""))],
                ),
            };
            ui.add(Label::new(headline).text_size(13.0).color(theme.muted()));

            let steps: &[StepReport] = match &self.result {
                Some(report) => &report.steps,
                None => &self.live_steps,
            };
            for step in steps {
                ui.add_space(10.0);
                let failed = step.status == "failed";
                egui::Frame::NONE
                    .fill(theme.palette().surface_2)
                    .stroke(egui::Stroke::new(
                        1.0,
                        if failed {
                            theme.palette().danger
                        } else {
                            theme.border()
                        },
                    ))
                    .corner_radius(metrics::RADIUS)
                    .inner_margin(egui::Margin::symmetric(14, 10))
                    .show(ui, |ui| {
                        ui.add(
                            Label::new(format!(
                                "{} — {}",
                                step.id,
                                i18n::t(lang, &format!("upgrade.status.{}", step.status))
                            ))
                            .font(TextRole::Subheadline)
                            .color(theme.text()),
                        );
                        if !step.detail.is_empty() {
                            ui.add_space(4.0);
                            ui.add(
                                Label::new(step.detail.as_str())
                                    .text_size(12.5)
                                    .color(theme.muted()),
                            );
                        }
                    });
            }

            if let Some(report) = &self.result {
                if !report.rollback.commands.is_empty() || !report.rollback.snapshot_dir.is_empty()
                {
                    ui.add_space(14.0);
                    ui.add(
                        Label::new(i18n::t(lang, "upgrade.wayBack"))
                            .font(TextRole::Subheadline)
                            .color(theme.text()),
                    );
                    ui.add_space(4.0);
                    ui.add(
                        Label::new(report.rollback.how.as_str())
                            .text_size(12.5)
                            .color(theme.muted()),
                    );
                    for command in &report.rollback.commands {
                        ui.add_space(4.0);
                        crate::text::label_ltr(ui, command.clone(), 12.0, theme.text());
                    }
                    if !report.rollback.snapshot_dir.is_empty() {
                        ui.add_space(4.0);
                        crate::text::label_ltr(
                            ui,
                            report.rollback.snapshot_dir.clone(),
                            12.0,
                            theme.text(),
                        );
                    }
                }
            }
        });
    }
}

fn field(ui: &mut egui::Ui, theme: Theme, value: &mut String, hint: &str, password: bool) {
    egui::Frame::NONE
        .fill(theme.palette().surface_2)
        .stroke(egui::Stroke::new(1.0, theme.palette().border_strong))
        .corner_radius(metrics::RADIUS)
        .inner_margin(egui::Margin::symmetric(12, 6))
        .show(ui, |ui| {
            ui.add_sized(
                [ui.available_width() - 26.0, 20.0],
                egui::TextEdit::singleline(value)
                    .hint_text(hint)
                    .password(password)
                    .frame(egui::Frame::NONE)
                    .text_color(theme.text())
                    .font(egui::FontId::monospace(13.0)),
            );
        });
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

#[allow(dead_code)]
fn _unused(_: Vec2) {}

/// The primary button, or the same shape in the "cannot be pressed" colours.
/// `content::primary_button_for` always draws a live button, so an unavailable
/// one is drawn here rather than left looking pressable.
fn run_button(ui: &mut egui::Ui, theme: Theme, label: &str, enabled: bool) -> bool {
    if enabled {
        return crate::screens::content::primary_button_for(ui, theme, label);
    }
    // The page disables the button and the browser dims the same fill, so the
    // shape stays the primary one and only its strength drops.
    let palette = theme.palette();
    let fill = palette.primary.gamma_multiply(0.45);
    let ink = palette.primary_foreground.gamma_multiply(0.55);
    let galley = crate::text::galley(ui, label.to_string(), egui::FontId::proportional(13.0), ink);
    let size = Vec2::new(galley.size().x + 28.0, galley.size().y + 16.0);
    let (rect, _) = ui.allocate_exact_size(size, egui::Sense::hover());
    ui.painter().rect(
        rect,
        metrics::RADIUS,
        fill,
        egui::Stroke::new(1.0, fill),
        egui::StrokeKind::Inside,
    );
    ui.painter()
        .galley(rect.center() - galley.size() / 2.0, galley, ink);
    false
}
