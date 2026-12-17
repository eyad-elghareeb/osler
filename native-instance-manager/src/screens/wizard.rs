// screens/wizard.rs — the first-time setup wizard.
//
// Seven steps in the reference's order, with its own step bar: Site identity,
// GitHub repo, GitHub sign-in, Engine plugins, Theme, Language, Review. The
// window is reached from the Dashboard's config banner, which is where the
// reference sends someone whose project has no `osler.config.json` yet.
//
// Steps one and two are built here, with the reference's fields and hints, and
// pre-filled from the project's own config when one exists. The rest say they
// are not built yet rather than showing an empty card, and the footer has no
// Save button until the review step that builds the config exists: a Save that
// wrote half a config would be worse than no Save.

use std::path::PathBuf;
use std::sync::Arc;

use egui::{Sense, Vec2};
use fastframe_ui::{Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::{column, row_ui};
use crate::theme::Theme;
use crate::tokens::metrics;
use osler_core::Ctx;

/// The seven steps, in the reference's order, with the key each one's title
/// and chip label come from.
const STEPS: [&str; 7] = [
    "wizard.step.site",
    "wizard.step.repo",
    "wizard.step.oauth",
    "wizard.step.engines",
    "wizard.step.theme",
    "wizard.step.language",
    "wizard.step.review",
];

/// Which steps have a body. The others say so in their card.
const BUILT: usize = 2;

mod rhythm {
    pub const HEADER_TO_BAR: f32 = 20.0;
    pub const BAR_TO_CARD: f32 = 24.0;
    pub const CARD_PAD: f32 = 20.0;
    pub const FIELD_GAP: f32 = 14.0;
    pub const LABEL_GAP: f32 = 4.0;
}

#[derive(Default)]
pub struct Wizard {
    step: usize,
    site_name: String,
    short_name: String,
    tagline: String,
    organisation: String,
    support_email: String,
    github_repo: String,
    /// The root the fields were read from, so a change of project re-reads.
    loaded_root: Option<PathBuf>,
}

impl Wizard {
    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<Ctx>) {
        let root = ctx.root();
        if root != self.loaded_root {
            self.loaded_root = root.clone();
            if let Some(root) = &root {
                self.prefill(root);
            }
        }
        ui.with_layout(column(lang), |ui| {
            ui.add(Label::new(i18n::t(lang, "wizard.title")).font(TextRole::Title));
            ui.add_space(6.0);
            ui.add(
                Label::new(i18n::t(lang, "wizard.subtitle"))
                    .font(TextRole::Subheadline)
                    .color(theme.muted()),
            );
            ui.add_space(rhythm::HEADER_TO_BAR);
            self.step_bar(ui, lang, theme);
            ui.add_space(rhythm::BAR_TO_CARD);
            self.card(ui, lang, theme);
            ui.add_space(rhythm::BAR_TO_CARD);
            self.footer(ui, lang, theme);
        });
    }

    /// The reference's step bar: a numbered chip per step, the current one in
    /// the primary colour on the dimmed primary fill, the rest muted on the
    /// surface. Every chip is a button, which is how the reference lets someone
    /// jump back to a step they have already seen.
    fn step_bar(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let mut go: Option<usize> = None;
        row_ui(ui, lang, 30.0, |ui| {
            ui.spacing_mut().item_spacing.x = 8.0;
            for (index, key) in STEPS.iter().enumerate() {
                let label = format!(
                    "{}  {}",
                    index + 1,
                    i18n::t(lang, &format!("{key}.title"))
                );
                if chip(ui, lang, theme, &label, index == self.step) {
                    go = Some(index);
                }
            }
        });
        if let Some(index) = go {
            self.step = index;
        }
    }

    fn card(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let width = ui.available_width();
        egui::Frame::NONE
            .fill(theme.surface())
            .stroke(egui::Stroke::new(1.0, theme.border()))
            .corner_radius(metrics::RADIUS)
            .inner_margin(egui::Margin::symmetric(
                rhythm::CARD_PAD as i8,
                rhythm::CARD_PAD as i8,
            ))
            .show(ui, |ui| {
                ui.set_width((width - 2.0 * rhythm::CARD_PAD - 2.0).max(240.0));
                ui.with_layout(column(lang), |ui| {
                    let key = STEPS[self.step];
                    ui.add(
                        Label::new(i18n::t(lang, &format!("{key}.title")))
                            .font(TextRole::Headline),
                    );
                    ui.add_space(6.0);
                    if self.step < BUILT {
                        ui.add(
                            Label::new(i18n::t(lang, &format!("{key}.desc")))
                                .font(TextRole::Subheadline)
                                .color(theme.muted()),
                        );
                        ui.add_space(rhythm::FIELD_GAP);
                    }
                    match self.step {
                        0 => self.site(ui, lang, theme),
                        1 => self.repo(ui, lang, theme),
                        _ => {
                            ui.add(
                                Label::new(crate::screens::stub_note(lang))
                                    .font(TextRole::Subheadline)
                                    .color(theme.muted()),
                            );
                        }
                    }
                });
            });
    }

    /// Step one: the five fields of the site's identity, with the reference's
    /// hints under the two that need one.
    fn site(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        field(
            ui,
            lang,
            theme,
            "wizard.step.site.name",
            Some("wizard.step.site.nameHint"),
            &mut self.site_name,
        );
        field(
            ui,
            lang,
            theme,
            "wizard.step.site.shortName",
            Some("wizard.step.site.shortNameHint"),
            &mut self.short_name,
        );
        field(ui, lang, theme, "wizard.step.site.tagline", None, &mut self.tagline);
        field(
            ui,
            lang,
            theme,
            "wizard.step.site.organisation",
            None,
            &mut self.organisation,
        );
        field(
            ui,
            lang,
            theme,
            "wizard.step.site.supportEmail",
            None,
            &mut self.support_email,
        );
    }

    /// Step two: the repository URL, and the reference's preview of the link as
    /// it will read, plus the policy sentence.
    fn repo(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        field(
            ui,
            lang,
            theme,
            "wizard.step.repo.url",
            Some("wizard.step.repo.urlHint"),
            &mut self.github_repo,
        );
        ui.add_space(rhythm::FIELD_GAP);
        let width = ui.available_width();
        egui::Frame::NONE
            .fill(theme.palette().surface_2)
            .corner_radius(metrics::RADIUS_SM)
            .inner_margin(egui::Margin::symmetric(12, 10))
            .show(ui, |ui| {
                ui.set_width((width - 26.0).max(200.0));
                ui.with_layout(column(lang), |ui| {
                    ui.add(
                        Label::new(i18n::t(lang, "wizard.step.repo.preview"))
                            .text_size(11.0)
                            .color(theme.muted()),
                    );
                    ui.add_space(4.0);
                    let link = if self.github_repo.is_empty() {
                        "—".to_string()
                    } else {
                        self.github_repo.clone()
                    };
                    ui.add(
                        crate::screens::data_label(link, lang)
                            .text_size(13.0)
                            .color(theme.primary()),
                    );
                });
            });
        ui.add_space(10.0);
        ui.add(
            Label::new(i18n::t(lang, "wizard.step.repo.policy"))
                .font(TextRole::Subheadline)
                .color(theme.muted()),
        );
    }

    /// `wizard.previous` on the start of the line, `wizard.next` on the end.
    /// The reference's Save lives on the last step and needs the review step
    /// that builds the config, so there is no Save button until that exists.
    fn footer(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let width = ui.available_width();
        egui::Frame::NONE
            .inner_margin(egui::Margin::symmetric(0, 12))
            .show(ui, |ui| {
                ui.set_width(width);
                row_ui(ui, lang, 34.0, |ui| {
                    if self.step > 0
                        && secondary_button(
                            ui,
                            theme,
                            &format!("← {}", i18n::t(lang, "wizard.previous")),
                        )
                    {
                        self.step -= 1;
                    }
                    if self.step + 1 < STEPS.len()
                        && primary_button(
                            ui,
                            theme,
                            &format!("{} →", i18n::t(lang, "wizard.next")),
                        )
                    {
                        self.step += 1;
                    }
                });
            });
    }

    /// The project's own config, when there is one: re-running the wizard shows
    /// what the site says today instead of the reference's defaults.
    fn prefill(&mut self, root: &std::path::Path) {
        let path = root.join("public/osler.config.json");
        let Ok(text) = std::fs::read_to_string(&path) else {
            return;
        };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
            return;
        };
        let site = value.get("site");
        let pick = |key: &str| {
            site.and_then(|s| s.get(key))
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string()
        };
        self.site_name = pick("name");
        self.short_name = pick("shortName");
        self.tagline = pick("tagline");
        self.organisation = pick("organisation");
        self.support_email = pick("supportEmail");
        self.github_repo = pick("githubRepo");
    }
}

/// One labelled field: the reference's `.field`, which is the label, the input
/// and the hint stacked.
fn field(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    label_key: &str,
    hint_key: Option<&str>,
    value: &mut String,
) {
    let width = ui.available_width();
    ui.add(
        Label::new(i18n::t(lang, label_key))
            .text_size(12.5)
            .color(theme.text()),
    );
    ui.add_space(rhythm::LABEL_GAP);
    egui::Frame::NONE
        .fill(theme.palette().surface_2)
        .stroke(egui::Stroke::new(1.0, theme.palette().border_strong))
        .corner_radius(metrics::RADIUS_SM)
        .inner_margin(egui::Margin::symmetric(12, 7))
        .show(ui, |ui| {
            ui.set_width((width - 26.0).max(200.0));
            ui.add_sized(
                [(width - 26.0).max(200.0), 18.0],
                egui::TextEdit::singleline(value)
                    .frame(egui::Frame::NONE)
                    .text_color(theme.text())
                    .font(egui::FontId::proportional(13.0)),
            );
        });
    if let Some(hint) = hint_key {
        ui.add_space(4.0);
        ui.add(
            Label::new(i18n::t(lang, hint))
                .text_size(11.5)
                .color(theme.muted()),
        );
    }
    ui.add_space(rhythm::FIELD_GAP);
}

/// A step chip: the number and the step's name, on the primary dim fill when it
/// is the step being shown.
fn chip(ui: &mut egui::Ui, lang: Lang, theme: Theme, label: &str, current: bool) -> bool {
    let galley = crate::text::galley(
        ui,
        label.to_string(),
        egui::FontId::proportional(12.0),
        if current { theme.primary() } else { theme.muted() },
    );
    let size = Vec2::new(galley.size().x + 24.0, galley.size().y + 14.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::click());
    let (fill, stroke) = if current {
        (
            theme.primary_dim(),
            egui::Stroke::new(1.0, theme.primary()),
        )
    } else {
        (
            theme.surface(),
            egui::Stroke::new(1.0, theme.border()),
        )
    };
    ui.painter().rect(rect, metrics::RADIUS_SM, fill, stroke, egui::StrokeKind::Inside);
    let pos = if lang.rtl() {
        egui::pos2(rect.right() - 12.0 - galley.size().x, rect.center().y - galley.size().y / 2.0)
    } else {
        egui::pos2(rect.left() + 12.0, rect.center().y - galley.size().y / 2.0)
    };
    let ink = if current { theme.primary() } else { theme.muted() };
    ui.painter().galley(pos, galley, ink);
    response.clicked()
}

fn primary_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    button(ui, theme, label, theme.primary(), theme.palette().primary_foreground)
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
    let galley = crate::text::galley(
        ui,
        label.to_string(),
        egui::FontId::proportional(13.0),
        ink,
    );
    let size = Vec2::new(galley.size().x + 28.0, galley.size().y + 16.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::click());
    let fill = if response.hovered() {
        fill.gamma_multiply(1.08)
    } else {
        fill
    };
    ui.painter()
        .rect(rect, metrics::RADIUS_SM, fill, egui::Stroke::NONE, egui::StrokeKind::Inside);
    let pos = rect.center() - galley.size() / 2.0;
    ui.painter().galley(pos, galley, ink);
    response.clicked()
}
