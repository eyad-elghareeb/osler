// screens/upgrade.rs — one upgrade, in one order, with the plan shown first.
//
// The reference view asks for a plan, shows the plan and every reason it cannot
// run, and starts the run when the plan says it can. The plan itself is the
// shared one in `osler_core::upgrade`, moved out of the Tauri backend so both
// windows decide the same way.
//
// What this screen can gather on its own is the recorded version (through the
// existing read-only probe), the databases the Worker declares, and whether a
// content backup bucket is bound. What it cannot gather yet is how many files a
// core update would change and which migrations are pending, because those come
// from commands that still live in the Tauri backend. The run button therefore
// stays unavailable, and NOT-WIRED.md says why.

use std::path::PathBuf;
use std::sync::{mpsc, Arc};

use osler_core::upgrade::{plan_upgrade_with_unknowns, Unknowns, UpgradeInput, UpgradePlan};
use osler_core::upgrade_probe::{self, RecordedVersion};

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

/// The facts the plan is built from, gathered off the window's own thread
/// because reading the recorded version runs wrangler.
struct Gathered {
    from_version: Option<String>,
    databases: Vec<String>,
    content_backup_bound: bool,
}

#[derive(Default)]
pub struct Upgrade {
    to_version: String,
    content_confirmed: bool,
    plan: Option<UpgradePlan>,
    gathering: Option<mpsc::Receiver<Gathered>>,
    /// The app's own sentence for "enter a version first", shown under the field
    /// rather than as a toast so it cannot scroll away.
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
        }
        self.poll();
        // A render hook, the same shape as OSLER_UPDATER_CHECK: open the plan
        // without a click, so a screenshot can show it.
        if !self.booted_hook && std::env::var("OSLER_UPGRADE_CHECK").is_ok() {
            self.booted_hook = true;
            if self.to_version.trim().is_empty() {
                self.to_version = "v1.1.0".to_string();
            }
            self.start_gather();
        }

        let mut to_version = self.to_version.clone();
        let mut content_confirmed = self.content_confirmed;
        let mut check = false;
        let can_run = self.plan.as_ref().is_some_and(|plan| plan.can_run) && self.content_confirmed;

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

            // ── What is being upgraded to, and the content gate ──
            card(ui, lang, theme, |ui| {
                ui.add(
                    Label::new(i18n::t(lang, "upgrade.toVersion"))
                        .font(TextRole::Subheadline)
                        .color(theme.text()),
                );
                ui.add_space(6.0);
                egui::Frame::NONE
                    .fill(theme.palette().surface_2)
                    .stroke(egui::Stroke::new(1.0, theme.palette().border_strong))
                    .corner_radius(metrics::RADIUS)
                    .inner_margin(egui::Margin::symmetric(12, 6))
                    .show(ui, |ui| {
                        ui.add_sized(
                            [ui.available_width() - 26.0, 20.0],
                            egui::TextEdit::singleline(&mut to_version)
                                .hint_text("v1.1.0")
                                .frame(egui::Frame::NONE)
                                .text_color(theme.text())
                                .font(egui::FontId::monospace(13.0)),
                        );
                    });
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
                ui.add(egui::Checkbox::new(
                    &mut content_confirmed,
                    egui::RichText::new(i18n::t(lang, "upgrade.contentConfirmed")).size(13.0),
                ));
                ui.add_space(6.0);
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
                    ) {
                        check = true;
                    }
                    ui.add_space(8.0);
                    // Drawn, and unavailable. The page disables it until the plan
                    // can run and the content backup is confirmed; here it stays
                    // unavailable because the run's own commands are still in the
                    // Tauri backend (NOT-WIRED.md). A button that looks pressable
                    // and does nothing is worse than one that says it cannot.
                    run_button(ui, theme, i18n::t(lang, "upgrade.run"), can_run);
                });
            });

            if let Some(plan) = &self.plan {
                ui.add_space(rhythm::CARD_GAP);
                self.plan_card(ui, lang, theme, plan);
            }

            ui.add_space(24.0);
        });

        if to_version != self.to_version {
            self.to_version = to_version;
            // A new target makes the old plan a statement about a different
            // upgrade, so it goes.
            self.plan = None;
        }
        self.content_confirmed = content_confirmed;

        if check {
            if self.to_version.trim().is_empty() {
                self.missing_version = true;
                self.plan = None;
            } else {
                self.missing_version = false;
                self.start_gather();
            }
        }
    }

    fn poll(&mut self) {
        let Some(rx) = self.gathering.take() else { return };
        match rx.try_recv() {
            Ok(facts) => {
                self.plan = Some(plan_upgrade_with_unknowns(&UpgradeInput {
                    from_version: facts.from_version,
                    to_version: self.to_version.trim().to_string(),
                    databases: facts.databases,
                    // Unknown from this window: the commands that report them
                    // are still in the Tauri backend.
                    pending_migrations: Vec::new(),
                    files_changed: 0,
                    content_backup_bound: facts.content_backup_bound,
                    flagged_migrations: Vec::new(),
                }, Unknowns { pending_migrations: true, files_changed: true }));
            }
            Err(mpsc::TryRecvError::Empty) => self.gathering = Some(rx),
            Err(mpsc::TryRecvError::Disconnected) => {}
        }
    }

    fn start_gather(&mut self) {
        let Some(root) = self.root.clone() else { return };
        let (tx, rx) = mpsc::channel();
        self.gathering = Some(rx);
        std::thread::spawn(move || {
            let from_version = match upgrade_probe::read_recorded_version(&root) {
                Ok(RecordedVersion::Recorded(version)) => Some(version),
                _ => None,
            };
            let databases = osler_core::d1::targets(&root)
                .map(|targets| targets.into_iter().map(|t| t.database).collect())
                .unwrap_or_default();
            let wrangler = std::fs::read_to_string(
                root.join("cloudflare").join("worker").join("wrangler.toml"),
            )
            .unwrap_or_default();
            let content_backup_bound = wrangler.contains("CONTENT_BACKUP");
            let _ = tx.send(Gathered {
                from_version,
                databases,
                content_backup_bound,
            });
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
                            ui.add(Label::new(reason.as_str()).text_size(12.5).color(theme.muted()));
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
    ui.painter().galley(rect.center() - galley.size() / 2.0, galley, ink);
    false
}
