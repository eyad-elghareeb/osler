// screens/wizard.rs — the guided first-time setup.
//
// Four steps in the words a person setting up a school would use, not the
// config file's: what's your school called, how should it look, is this
// computer ready, review and start. The technical fields the old seven-step
// wizard led with — the source-code link, a custom GitHub sign-in app — live
// under one collapsed "Advanced" disclosure on the first step, with the
// defaults already filled in, because almost nobody needs to touch them.
//
// Every field is checked as it is typed, and the sentence under it says what
// is wrong and what to do, in plain words. A step with a problem cannot be
// left forwards, its chip carries a "!", and the review step lists every
// problem with a button back to the step that owns it — nobody discovers a
// mistake only at Save.
//
// The device step runs the real prerequisite probes (the same ones the
// Prerequisites screen runs) on their own thread. A computer that is not
// ready does not block saving: the setup file is local, and the step says so.
// Saving is all this wizard does — publishing from here is not connected, and
// the review step says that out loud rather than letting "Save" imply a site
// went live.

use std::path::PathBuf;
use std::sync::mpsc::Receiver;
use std::sync::Arc;

use egui::{Sense, Vec2};
use fastframe_ui::{Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::{column, row_ui};
use crate::theme::Theme;
use crate::tokens::metrics;
use osler_core::prereq::{self, PrereqStatus, PrereqsReport};
use osler_core::Ctx;

/// The four steps, in order, with the key each one's title and description
/// come from.
const STEPS: [&str; 4] = [
    "wizard.step.name",
    "wizard.step.look",
    "wizard.step.device",
    "wizard.step.review",
];

/// The eight engines, in the reference's order. Their names and descriptions
/// are dictionary strings now (`wizard.engine.<id>.*`), so an Arabic speaker
/// reads what each one is instead of an English label.
const ENGINES: [&str; 8] = [
    "quiz",
    "bank",
    "written",
    "flashcard",
    "osce",
    "library",
    "video",
    "exam",
];

/// The theme presets on offer: the built-in two plus the seven named presets,
/// each with the variant printed under its name. The names are proper names
/// and stay as they are in both languages; the variant word is translated.
const THEMES: [(&str, &str, &str); 9] = [
    ("dark", "Dark", "dark"),
    ("light", "Light", "light"),
    ("forest-rounds", "Forest Rounds", "dark"),
    ("crimson-ed", "Crimson ED", "dark"),
    ("midnight", "Midnight", "dark"),
    ("slate", "Slate", "dark"),
    ("warm-sand", "Warm Sand", "light"),
    ("sky-blue", "Sky Blue", "dark"),
    ("starlight", "Starlight", "dark"),
];

mod rhythm {
    pub const HEADER_TO_BAR: f32 = 20.0;
    pub const BAR_TO_CARD: f32 = 24.0;
    pub const CARD_PAD: f32 = 20.0;
}

pub struct Wizard {
    step: usize,
    site_name: String,
    short_name: String,
    tagline: String,
    organisation: String,
    support_email: String,
    github_repo: String,
    oauth_client_id: String,
    oauth_client_secret: String,
    engines: [bool; 8],
    default_theme: String,
    default_lang: String,
    /// The technical fields start folded away; the defaults serve almost
    /// everyone, and a problem inside them is announced on the folded row.
    advanced_open: bool,
    /// The device check: the report once it lands, the channel while it runs,
    /// and whether it has ever been started, so entering the step runs it
    /// once and "Check again" is the person's own choice after that.
    device_report: Option<PrereqsReport>,
    device_rx: Option<Receiver<PrereqsReport>>,
    device_started: bool,
    /// The line under the review step once Save has run: the saved sentence,
    /// or the error that stopped the write.
    save_note: Option<(String, bool)>,
    /// The root the fields were read from, so a change of project re-reads.
    loaded_root: Option<PathBuf>,
}

impl Default for Wizard {
    /// Every engine on, the dark theme, English, and the same defaults a
    /// project with no config yet would get.
    fn default() -> Self {
        Self {
            step: 0,
            site_name: "Osler".to_string(),
            short_name: "Osler".to_string(),
            tagline: "Medical Study Platform".to_string(),
            organisation: "Osler Team".to_string(),
            support_email: String::new(),
            github_repo: "https://github.com/eyad-elghareeb/osler".to_string(),
            oauth_client_id: String::new(),
            oauth_client_secret: String::new(),
            engines: [true; 8],
            default_theme: "dark".to_string(),
            default_lang: "en".to_string(),
            advanced_open: false,
            device_report: None,
            device_rx: None,
            device_started: false,
            save_note: None,
            loaded_root: None,
        }
    }
}

impl Wizard {
    /// A render hook, the same shape as `OSLER_ROUTE`: open on a given step
    /// so a screenshot of it does not need four clicks first.
    pub fn open_at(&mut self, step: usize, advanced: bool) {
        self.step = step.min(STEPS.len() - 1);
        self.advanced_open = advanced;
    }

    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<Ctx>) {
        let root = ctx.root();
        if root != self.loaded_root {
            self.loaded_root = root.clone();
            if let Some(root) = &root {
                self.prefill(root);
            }
        }
        self.poll_device();
        if self.step >= 2 && !self.device_started {
            self.start_device_check();
        }
        if self.device_rx.is_some() {
            // egui repaints on input only; the check finishing is not input.
            ui.ctx()
                .request_repaint_after(std::time::Duration::from_millis(120));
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
            self.progress(ui, lang, theme);
            ui.add_space(12.0);
            self.step_bar(ui, lang, theme);
            ui.add_space(rhythm::BAR_TO_CARD);
            self.card(ui, lang, theme);
            ui.add_space(rhythm::BAR_TO_CARD);
            let root = root.clone();
            self.footer(ui, lang, theme, root.as_ref());
        });
    }

    /// Where am I: "Step 2 of 4" over a bar that fills as the steps pass.
    /// The fill animates over a quarter second from wherever it is, so moving
    /// backwards shrinks it the same way forwards grew it.
    fn progress(&self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        ui.add(
            Label::new(i18n::t_args(
                lang,
                "wizard.progress",
                &[
                    ("step", &(self.step + 1).to_string()),
                    ("total", &STEPS.len().to_string()),
                ],
            ))
            .text_size(12.0)
            .color(theme.muted()),
        );
        ui.add_space(6.0);
        let width = ui.available_width();
        let (track, _) = ui.allocate_exact_size(Vec2::new(width, 6.0), Sense::hover());
        ui.painter()
            .rect_filled(track, 3.0, theme.palette().surface_2);
        let target = (self.step + 1) as f32 / STEPS.len() as f32;
        let shown =
            ui.ctx()
                .animate_value_with_time(egui::Id::unique("wizard-progress"), target, 0.25);
        if shown > 0.0 {
            let fill = if lang.rtl() {
                egui::Rect::from_min_max(
                    egui::pos2(track.right() - track.width() * shown, track.top()),
                    track.max,
                )
            } else {
                egui::Rect::from_min_max(
                    track.min,
                    egui::pos2(track.left() + track.width() * shown, track.bottom()),
                )
            };
            ui.painter().rect_filled(fill, 3.0, theme.primary());
        }
    }

    /// One chip per step. The current step is filled, a finished step carries
    /// a check, a step with a problem carries a "!" in the danger colour, and
    /// a chip only takes a click when every step before it is clean — the
    /// guided path cannot be skipped past a mistake, but going back is
    /// always allowed.
    fn step_bar(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let mut go: Option<usize> = None;
        row_ui(ui, lang, 34.0, |ui| {
            ui.spacing_mut().item_spacing.x = 8.0;
            for (index, key) in STEPS.iter().enumerate() {
                let problems = !self.step_problems(index, lang).is_empty();
                let mark = if problems {
                    "!".to_string()
                } else if index < self.step {
                    "✓".to_string()
                } else {
                    (index + 1).to_string()
                };
                let label = format!("{}  {}", mark, i18n::t(lang, &format!("{key}.title")));
                let reachable = self.can_go_to(index, lang);
                if chip(
                    ui,
                    lang,
                    theme,
                    &label,
                    index == self.step,
                    problems,
                    reachable,
                ) {
                    go = Some(index);
                }
            }
        });
        if let Some(index) = go {
            self.step = index;
        }
    }

    /// Backwards always; forwards only over clean steps.
    fn can_go_to(&self, index: usize, lang: Lang) -> bool {
        index <= self.step || (0..index).all(|earlier| self.step_problems(earlier, lang).is_empty())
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
                            .font(TextRole::Title2)
                            .text_size(21.0),
                    );
                    ui.add_space(8.0);
                    ui.add(
                        Label::new(i18n::t(lang, &format!("{key}.desc")))
                            .font(TextRole::Body)
                            .text_size(14.0)
                            .color(theme.muted()),
                    );
                    ui.add_space(20.0);
                    match self.step {
                        0 => self.name_step(ui, lang, theme),
                        1 => self.look_step(ui, lang, theme),
                        2 => self.device_step(ui, lang, theme),
                        _ => self.review(ui, lang, theme),
                    }
                });
            });
    }

    /// Step one: who the school is, in the order a person would say it, then
    /// the technical fields folded away underneath.
    fn name_step(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let name_error = self.name_error(lang);
        field(
            ui,
            lang,
            theme,
            "wizard.step.site.name",
            Some("wizard.step.site.nameHint"),
            name_error.as_deref(),
            false,
            None,
            &mut self.site_name,
        );
        let short_error = self.short_name_error(lang);
        field(
            ui,
            lang,
            theme,
            "wizard.step.site.shortName",
            Some("wizard.step.site.shortNameHint"),
            short_error.as_deref(),
            false,
            None,
            &mut self.short_name,
        );
        field(
            ui,
            lang,
            theme,
            "wizard.step.site.tagline",
            None,
            None,
            false,
            None,
            &mut self.tagline,
        );
        field(
            ui,
            lang,
            theme,
            "wizard.step.site.organisation",
            None,
            None,
            false,
            None,
            &mut self.organisation,
        );
        let email_error = self.email_error(lang);
        field(
            ui,
            lang,
            theme,
            "wizard.step.site.supportEmail",
            Some("wizard.step.site.supportEmailHint"),
            email_error.as_deref(),
            false,
            None,
            &mut self.support_email,
        );
        ui.add_space(6.0);
        self.advanced(ui, lang, theme);
    }

    /// The folded technical half of step one: the source-code link and a
    /// custom GitHub sign-in app. Folded, a problem inside still shows on
    /// the row, so "Next" never refuses for a reason nobody can see.
    fn advanced(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let width = ui.available_width();
        let (rect, response) = ui.allocate_exact_size(Vec2::new(width, 40.0), Sense::click());
        let problems = self.advanced_problems(lang);
        let fill = if response.hovered() {
            theme.palette().surface_2.gamma_multiply(1.08)
        } else {
            theme.palette().surface_2
        };
        ui.painter().rect(
            rect,
            metrics::RADIUS_SM,
            fill,
            egui::Stroke::new(
                1.0,
                if problems.is_empty() {
                    theme.border()
                } else {
                    theme.danger()
                },
            ),
            egui::StrokeKind::Inside,
        );
        let chevron = if self.advanced_open {
            "▾"
        } else if lang.rtl() {
            "◂"
        } else {
            "▸"
        };
        let title = format!("{chevron}  {}", i18n::t(lang, "wizard.advanced.title"));
        let galley = crate::text::galley(ui, title, egui::FontId::proportional(13.0), theme.text());
        let pos = if lang.rtl() {
            egui::pos2(
                rect.right() - 14.0 - galley.size().x,
                rect.center().y - galley.size().y / 2.0,
            )
        } else {
            egui::pos2(rect.left() + 14.0, rect.center().y - galley.size().y / 2.0)
        };
        ui.painter().galley(pos, galley, theme.text());
        if response.clicked() {
            self.advanced_open = !self.advanced_open;
        }
        if !self.advanced_open {
            if let Some(first) = problems.first() {
                ui.add_space(6.0);
                ui.add(
                    Label::new(first.clone())
                        .text_size(12.0)
                        .color(theme.danger()),
                );
            }
            return;
        }
        ui.add_space(12.0);
        ui.add(
            Label::new(i18n::t(lang, "wizard.advanced.desc"))
                .font(TextRole::Subheadline)
                .color(theme.muted()),
        );
        ui.add_space(14.0);
        let repo_error = self.repo_error(lang);
        field(
            ui,
            lang,
            theme,
            "wizard.step.repo.url",
            Some("wizard.step.repo.urlHint"),
            repo_error.as_deref(),
            false,
            None,
            &mut self.github_repo,
        );
        let preview = if self.github_repo.trim().is_empty() {
            "—".to_string()
        } else {
            self.github_repo.trim().to_string()
        };
        note_box(
            ui,
            lang,
            theme,
            &format!("{}: {preview}", i18n::t(lang, "wizard.step.repo.preview")),
            theme.palette().surface_2,
            theme.muted(),
        );
        ui.add_space(14.0);
        let oauth_error = self.oauth_error(lang);
        field(
            ui,
            lang,
            theme,
            "wizard.step.oauth.clientId",
            None,
            oauth_error.as_deref(),
            false,
            Some("wizard.step.oauth.clientIdPh"),
            &mut self.oauth_client_id,
        );
        field(
            ui,
            lang,
            theme,
            "wizard.step.oauth.clientSecret",
            Some("wizard.step.oauth.clientSecretHint"),
            None,
            true,
            Some("wizard.step.oauth.clientSecretPh"),
            &mut self.oauth_client_secret,
        );
        note_box(
            ui,
            lang,
            theme,
            &i18n::t_args(
                lang,
                "wizard.step.oauth.help",
                &[("redirect", REDIRECT_URI)],
            ),
            theme.palette().surface_2,
            theme.muted(),
        );
    }

    /// Step two: colours, starting language, and what's inside — the three
    /// choices a student actually sees, on one screen instead of three.
    fn look_step(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        section_heading(ui, lang, theme, "wizard.look.theme");
        self.theme_grid(ui, lang, theme);
        if let Some(error) = self.theme_error(lang) {
            ui.add_space(6.0);
            ui.add(Label::new(error).text_size(12.0).color(theme.danger()));
        }
        ui.add_space(18.0);
        section_heading(ui, lang, theme, "wizard.look.language");
        self.language_grid(ui, lang, theme);
        if let Some(error) = self.language_error(lang) {
            ui.add_space(6.0);
            ui.add(Label::new(error).text_size(12.0).color(theme.danger()));
        }
        ui.add_space(18.0);
        section_heading(ui, lang, theme, "wizard.look.engines");
        self.engine_grid(ui, lang, theme);
        if let Some(error) = self.engines_error(lang) {
            ui.add_space(6.0);
            ui.add(Label::new(error).text_size(12.0).color(theme.danger()));
        }
    }

    /// The nine colour schemes in a three-column grid.
    fn theme_grid(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let width = ui.available_width();
        let gap = 12.0;
        let tile_width = ((width - gap * 2.0) / 3.0).max(120.0);
        let mut picked: Option<String> = None;
        for chunk in 0..3 {
            row_ui(ui, lang, 60.0, |ui| {
                ui.spacing_mut().item_spacing.x = gap;
                for column in 0..3 {
                    let index = chunk * 3 + column;
                    let (id, name, variant) = THEMES[index];
                    if preset_tile(
                        ui,
                        lang,
                        theme,
                        name,
                        i18n::t(lang, &format!("wizard.theme.{variant}")),
                        self.default_theme == id,
                        tile_width,
                        60.0,
                    ) {
                        picked = Some(id.to_string());
                    }
                }
            });
            ui.add_space(8.0);
        }
        if let Some(id) = picked {
            self.default_theme = id;
        }
        ui.add_space(4.0);
        note_box(
            ui,
            lang,
            theme,
            i18n::t(lang, "wizard.step.theme.note"),
            theme.palette().surface_2,
            theme.muted(),
        );
    }

    /// The two starting languages, each with its mark and direction.
    fn language_grid(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let width = ui.available_width().min(480.0);
        let gap = 12.0;
        let tile_width = ((width - gap) / 2.0).max(160.0);
        let options = [
            ("en", "English", "English · LTR", "EN"),
            ("ar", "Arabic", "العربية · RTL", "ع"),
        ];
        let mut picked: Option<String> = None;
        row_ui(ui, lang, 62.0, |ui| {
            ui.spacing_mut().item_spacing.x = gap;
            for (id, label, line, mark) in options {
                if language_tile(
                    ui,
                    lang,
                    theme,
                    mark,
                    label,
                    line,
                    self.default_lang == id,
                    tile_width,
                ) {
                    picked = Some(id.to_string());
                }
            }
        });
        if let Some(id) = picked {
            self.default_lang = id;
        }
    }

    /// The eight engines as toggle tiles, named in the reader's language.
    fn engine_grid(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let width = ui.available_width();
        let gap = 12.0;
        let tile_width = ((width - gap) / 2.0).max(180.0);
        let mut flip: Option<usize> = None;
        for pair in 0..4 {
            row_ui(ui, lang, 74.0, |ui| {
                ui.spacing_mut().item_spacing.x = gap;
                for column in 0..2 {
                    let index = pair * 2 + column;
                    let id = ENGINES[index];
                    if toggle_tile(
                        ui,
                        lang,
                        theme,
                        i18n::t(lang, &format!("wizard.engine.{id}.name")),
                        i18n::t(lang, &format!("wizard.engine.{id}.desc")),
                        self.engines[index],
                        tile_width,
                    ) {
                        flip = Some(index);
                    }
                }
            });
            ui.add_space(8.0);
        }
        if let Some(index) = flip {
            self.engines[index] = !self.engines[index];
        }
        ui.add_space(4.0);
        note_box(
            ui,
            lang,
            theme,
            i18n::t(lang, "wizard.step.engines.note"),
            theme.palette().surface_2,
            theme.muted(),
        );
    }

    /// Step three: the real probes, said plainly. Each row names the tool,
    /// what it is for, and what the check found; a missing tool is a "not
    /// ready yet", never a dead end, and the banner says saving still works.
    fn device_step(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let Some(report) = self.device_report.clone() else {
            note_box(
                ui,
                lang,
                theme,
                i18n::t(lang, "wizard.device.checking"),
                theme.palette().surface_2,
                theme.muted(),
            );
            return;
        };
        if report.all_satisfied {
            note_box(
                ui,
                lang,
                theme,
                &format!(
                    "✓  {} {}",
                    i18n::t(lang, "wizard.device.ready"),
                    i18n::t(lang, "wizard.device.readyDesc")
                ),
                theme.primary_dim(),
                theme.success(),
            );
        } else {
            note_box(
                ui,
                lang,
                theme,
                &format!(
                    "{} {}",
                    i18n::t(lang, "wizard.device.missing"),
                    i18n::t(lang, "wizard.device.missingDesc")
                ),
                theme.palette().surface_2,
                theme.warning(),
            );
        }
        ui.add_space(16.0);
        for item in &report.items {
            device_row(ui, lang, theme, item);
        }
        ui.add_space(14.0);
        let checking = self.device_rx.is_some();
        row_ui(ui, lang, 34.0, |ui| {
            if checking {
                unavailable_button(ui, theme, i18n::t(lang, "wizard.device.checking"));
            } else if secondary_button(ui, theme, i18n::t(lang, "wizard.device.recheck")) {
                self.start_device_check();
            }
        });
    }

    fn start_device_check(&mut self) {
        self.device_started = true;
        let (tx, rx) = std::sync::mpsc::channel();
        self.device_rx = Some(rx);
        std::thread::spawn(move || {
            let _ = tx.send(prereq::check_prerequisites());
        });
    }

    fn poll_device(&mut self) {
        if let Some(rx) = &self.device_rx {
            if let Ok(report) = rx.try_recv() {
                self.device_report = Some(report);
                self.device_rx = None;
            }
        }
    }

    /// Step four: everything once, the problems first with a way back to
    /// each, then the honest line about publishing, then Save in the footer.
    fn review(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let problems = self.all_problems(lang);
        if !problems.is_empty() {
            ui.add(
                Label::new(i18n::t(lang, "wizard.review.problems"))
                    .text_size(13.0)
                    .color(theme.danger()),
            );
            ui.add_space(8.0);
            let mut fix: Option<usize> = None;
            for (step, problem) in &problems {
                row_ui(ui, lang, 32.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 10.0;
                    if secondary_button(ui, theme, i18n::t(lang, "wizard.review.fix")) {
                        fix = Some(*step);
                    }
                    ui.add(
                        Label::new(problem.clone())
                            .text_size(12.5)
                            .color(theme.danger()),
                    );
                });
                ui.add_space(4.0);
            }
            if let Some(step) = fix {
                self.step = step;
            }
            ui.add_space(12.0);
        }

        let enabled = self.engines.iter().filter(|on| **on).count();
        let mut rows: Vec<(&str, String)> = vec![
            (
                i18n::t(lang, "wizard.step.site.name"),
                self.site_name.trim().to_string(),
            ),
            (
                i18n::t(lang, "wizard.step.site.shortName"),
                self.short_name.trim().to_string(),
            ),
            (
                i18n::t(lang, "wizard.review.tagline"),
                self.tagline.trim().to_string(),
            ),
            (
                i18n::t(lang, "wizard.review.organisation"),
                self.organisation.trim().to_string(),
            ),
        ];
        if !self.support_email.trim().is_empty() {
            rows.push((
                i18n::t(lang, "wizard.review.supportEmail"),
                self.support_email.trim().to_string(),
            ));
        }
        rows.push((
            i18n::t(lang, "wizard.step.repo.url"),
            self.github_repo.trim().to_string(),
        ));
        rows.push((
            i18n::t(lang, "wizard.look.engines"),
            format!("{enabled} / {}", ENGINES.len()),
        ));
        rows.push((
            i18n::t(lang, "wizard.look.theme"),
            THEMES
                .iter()
                .find(|(id, _, _)| *id == self.default_theme)
                .map(|(_, name, _)| (*name).to_string())
                .unwrap_or_else(|| self.default_theme.clone()),
        ));
        rows.push((
            i18n::t(lang, "wizard.look.language"),
            if self.default_lang == "ar" {
                "Arabic (RTL)".to_string()
            } else {
                "English (LTR)".to_string()
            },
        ));
        rows.push((
            i18n::t(lang, "wizard.review.device"),
            match &self.device_report {
                Some(report) if report.all_satisfied => {
                    i18n::t(lang, "wizard.review.deviceReady").to_string()
                }
                Some(_) => i18n::t(lang, "wizard.review.deviceMissing").to_string(),
                None => i18n::t(lang, "wizard.review.deviceChecking").to_string(),
            },
        ));
        for (label, value) in rows {
            review_row(ui, lang, theme, label, &value);
        }
        let off: Vec<String> = ENGINES
            .iter()
            .enumerate()
            .filter(|(index, _)| !self.engines[*index])
            .map(|(_, id)| i18n::t(lang, &format!("wizard.engine.{id}.name")).to_string())
            .collect();
        if !off.is_empty() {
            ui.add_space(4.0);
            ui.add(
                Label::new(format!(
                    "{}: {}",
                    i18n::t(lang, "wizard.step.review.disabled"),
                    off.join(", ")
                ))
                .font(TextRole::Subheadline)
                .color(theme.muted()),
            );
        }
        ui.add_space(12.0);
        // The honesty this step exists for: Save writes a local file. The
        // publishing half of setup is not connected in this wizard, and the
        // person is told where it does live instead of being left to assume
        // their school just went online.
        note_box(
            ui,
            lang,
            theme,
            i18n::t(lang, "wizard.review.notPublished"),
            theme.palette().surface_2,
            theme.warning(),
        );
        if problems.is_empty() {
            ui.add_space(10.0);
            note_box(
                ui,
                lang,
                theme,
                &format!("✓  {}", i18n::t(lang, "wizard.step.review.ready")),
                theme.primary_dim(),
                theme.primary(),
            );
        }
        if let Some((text, error)) = &self.save_note {
            ui.add_space(10.0);
            ui.add(
                Label::new(text.clone())
                    .font(TextRole::Subheadline)
                    .color(if *error {
                        theme.danger()
                    } else {
                        theme.success()
                    }),
            );
        }
    }

    /// Back at the start of the line, the forward button at its end. The
    /// forward button is drawn unavailable while the step has a problem, and
    /// the first problem is repeated right above it, so the refusal always
    /// comes with its reason attached.
    fn footer(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, root: Option<&PathBuf>) {
        let mut save = false;
        let last = self.step + 1 == STEPS.len();
        let problems = if last {
            self.all_problems(lang)
                .into_iter()
                .map(|(_, problem)| problem)
                .collect::<Vec<_>>()
        } else {
            self.step_problems(self.step, lang)
        };
        if let Some(first) = problems.first() {
            ui.add(
                Label::new(first.clone())
                    .text_size(12.5)
                    .color(theme.danger()),
            );
            ui.add_space(8.0);
        }
        let width = ui.available_width();
        let (rule, _) = ui.allocate_exact_size(Vec2::new(width, 1.0), Sense::hover());
        ui.painter().hline(
            rule.x_range(),
            rule.center().y,
            egui::Stroke::new(1.0, theme.border()),
        );
        ui.add_space(11.0);
        row_ui(ui, lang, 34.0, |ui| {
            let back = if lang.rtl() {
                format!("{} →", i18n::t(lang, "wizard.previous"))
            } else {
                format!("← {}", i18n::t(lang, "wizard.previous"))
            };
            if self.step > 0 {
                if secondary_button(ui, theme, &back) {
                    self.step -= 1;
                }
            } else {
                unavailable_button(ui, theme, &back);
            }
            let forward = if last {
                i18n::t(lang, "wizard.save").to_string()
            } else if lang.rtl() {
                format!("← {}", i18n::t(lang, "wizard.next"))
            } else {
                format!("{} →", i18n::t(lang, "wizard.next"))
            };
            let galley = crate::text::galley(
                ui,
                forward.clone(),
                egui::FontId::proportional(13.0),
                theme.text(),
            );
            let pad = (ui.available_width() - galley.size().x - 30.0).max(0.0);
            ui.add_space(pad);
            if !problems.is_empty() {
                unavailable_button(ui, theme, &forward);
            } else if primary_button(ui, theme, &forward) {
                if last {
                    save = true;
                } else {
                    self.step += 1;
                }
            }
        });
        if save {
            match root {
                Some(root) => self.save(root, lang),
                // Nowhere to write is a sentence, not a silent no-op.
                None => {
                    self.save_note = Some((i18n::t(lang, "wizard.error.noRoot").to_string(), true));
                }
            }
        }
    }

    // ---- Immediate validation -------------------------------------------
    //
    // Each checker answers with the sentence to show under its field, or
    // nothing. They run on every frame the field is drawn, so the sentence
    // appears and clears as the person types — never first at Save.

    fn name_error(&self, lang: Lang) -> Option<String> {
        let name = self.site_name.trim();
        if name.is_empty() {
            Some(i18n::t(lang, "wizard.error.nameEmpty").to_string())
        } else if name.chars().count() > 60 {
            Some(i18n::t(lang, "wizard.error.nameLong").to_string())
        } else {
            None
        }
    }

    fn short_name_error(&self, lang: Lang) -> Option<String> {
        let short = self.short_name.trim();
        let count = short.chars().count();
        if short.is_empty() {
            Some(i18n::t(lang, "wizard.error.shortEmpty").to_string())
        } else if count > 12 {
            Some(i18n::t_args(
                lang,
                "wizard.error.shortLong",
                &[("count", &count.to_string())],
            ))
        } else {
            None
        }
    }

    fn email_error(&self, lang: Lang) -> Option<String> {
        let email = self.support_email.trim();
        if email.is_empty() || looks_like_email(email) {
            None
        } else {
            Some(i18n::t(lang, "wizard.error.email").to_string())
        }
    }

    fn repo_error(&self, lang: Lang) -> Option<String> {
        if looks_like_repo_link(self.github_repo.trim()) {
            None
        } else {
            Some(i18n::t(lang, "wizard.error.repo").to_string())
        }
    }

    fn oauth_error(&self, lang: Lang) -> Option<String> {
        let id = self.oauth_client_id.trim();
        let secret = self.oauth_client_secret.trim();
        if id.is_empty() && !secret.is_empty() {
            Some(i18n::t(lang, "wizard.error.oauthSecretOnly").to_string())
        } else if id.chars().any(char::is_whitespace) || secret.chars().any(char::is_whitespace) {
            Some(i18n::t(lang, "wizard.error.oauthSpaces").to_string())
        } else {
            None
        }
    }

    fn engines_error(&self, lang: Lang) -> Option<String> {
        if self.engines.iter().any(|on| *on) {
            None
        } else {
            Some(i18n::t(lang, "wizard.error.noEngines").to_string())
        }
    }

    fn theme_error(&self, lang: Lang) -> Option<String> {
        if THEMES.iter().any(|(id, _, _)| *id == self.default_theme) {
            None
        } else {
            Some(i18n::t(lang, "wizard.error.theme").to_string())
        }
    }

    fn language_error(&self, lang: Lang) -> Option<String> {
        if self.default_lang == "en" || self.default_lang == "ar" {
            None
        } else {
            Some(i18n::t(lang, "wizard.error.language").to_string())
        }
    }

    fn advanced_problems(&self, lang: Lang) -> Vec<String> {
        [self.repo_error(lang), self.oauth_error(lang)]
            .into_iter()
            .flatten()
            .collect()
    }

    /// Every problem on one step, in the order the fields appear. The device
    /// step never blocks: an unready computer is information, not a mistake
    /// in the setup being saved.
    fn step_problems(&self, step: usize, lang: Lang) -> Vec<String> {
        match step {
            0 => [
                self.name_error(lang),
                self.short_name_error(lang),
                self.email_error(lang),
            ]
            .into_iter()
            .flatten()
            .chain(self.advanced_problems(lang))
            .collect(),
            1 => [
                self.theme_error(lang),
                self.language_error(lang),
                self.engines_error(lang),
            ]
            .into_iter()
            .flatten()
            .collect(),
            _ => Vec::new(),
        }
    }

    fn all_problems(&self, lang: Lang) -> Vec<(usize, String)> {
        (0..STEPS.len())
            .flat_map(|step| {
                self.step_problems(step, lang)
                    .into_iter()
                    .map(move |problem| (step, problem))
            })
            .collect()
    }
    /// The review step's Save: the config's own sections are kept, and only the
    /// values this wizard collects are replaced, which is what the reference
    /// does on a re-run. Nothing is written outside the project root.
    fn save(&mut self, root: &std::path::Path, lang: Lang) {
        let path = root.join("public/osler.config.json");
        let mut file = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .unwrap_or_else(|| serde_json::json!({}));
        if !file.is_object() {
            file = serde_json::json!({});
        }
        if !file
            .get("site")
            .map(|site| site.is_object())
            .unwrap_or(false)
        {
            file["site"] = serde_json::json!({});
        }
        if let Some(site) = file["site"].as_object_mut() {
            for (key, value) in [
                ("name", &self.site_name),
                ("shortName", &self.short_name),
                ("tagline", &self.tagline),
                ("organisation", &self.organisation),
                ("supportEmail", &self.support_email),
                ("githubRepo", &self.github_repo),
            ] {
                site.insert(
                    key.to_string(),
                    serde_json::Value::String(value.trim().to_string()),
                );
            }
        }
        if !file.get("engines").map(|e| e.is_object()).unwrap_or(false) {
            file["engines"] = serde_json::json!({});
        }
        if let Some(engines) = file["engines"].as_object_mut() {
            for (index, id) in ENGINES.iter().enumerate() {
                let entry = engines
                    .entry((*id).to_string())
                    .or_insert_with(|| serde_json::json!({}));
                if !entry.is_object() {
                    *entry = serde_json::json!({});
                }
                if let Some(map) = entry.as_object_mut() {
                    map.insert(
                        "enabled".to_string(),
                        serde_json::Value::Bool(self.engines[index]),
                    );
                }
            }
        }
        if !file.get("themes").map(|t| t.is_object()).unwrap_or(false) {
            file["themes"] = serde_json::json!({});
        }
        if let Some(themes) = file["themes"].as_object_mut() {
            themes.insert(
                "default".to_string(),
                serde_json::Value::String(self.default_theme.clone()),
            );
        }
        if !file.get("defaults").map(|d| d.is_object()).unwrap_or(false) {
            file["defaults"] = serde_json::json!({});
        }
        if !file["defaults"]
            .get("language")
            .map(|l| l.is_object())
            .unwrap_or(false)
        {
            file["defaults"]["language"] = serde_json::json!({});
        }
        if let Some(language) = file["defaults"]["language"].as_object_mut() {
            language.insert(
                "ui".to_string(),
                serde_json::Value::String(self.default_lang.clone()),
            );
        }
        let result = serde_json::to_string_pretty(&file)
            .map_err(|error| error.to_string())
            .and_then(|pretty| {
                std::fs::write(&path, format!("{pretty}\n")).map_err(|error| error.to_string())
            });
        self.save_note = Some(match result {
            Ok(()) => (i18n::t(lang, "wizard.saved").to_string(), false),
            Err(error) => (error, true),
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
        // The page writes `state.shortName = cfg.site?.shortName ?? state.shortName`:
        // a key the file does not carry leaves the wizard's own default in place.
        // Overwriting with an empty string is what made these fields look bare.
        let keep = |field: &mut String, key: &str| {
            if let Some(value) = site.and_then(|s| s.get(key)).and_then(|v| v.as_str()) {
                if !value.is_empty() {
                    *field = value.to_string();
                }
            }
        };
        keep(&mut self.site_name, "name");
        keep(&mut self.short_name, "shortName");
        keep(&mut self.tagline, "tagline");
        keep(&mut self.organisation, "organisation");
        keep(&mut self.support_email, "supportEmail");
        keep(&mut self.github_repo, "githubRepo");
        if let Some(themes) = value.get("themes") {
            if let Some(default) = themes.get("default").and_then(|v| v.as_str()) {
                if !default.is_empty() {
                    self.default_theme = default.to_string();
                }
            }
        }
        if let Some(ui) = value
            .get("defaults")
            .and_then(|d| d.get("language"))
            .and_then(|l| l.get("ui"))
            .and_then(|v| v.as_str())
        {
            if !ui.is_empty() {
                self.default_lang = ui.to_string();
            }
        }
        if let Some(engines) = value.get("engines").and_then(|e| e.as_object()) {
            for (index, id) in ENGINES.iter().enumerate() {
                if let Some(entry) = engines.get(*id) {
                    let enabled = entry
                        .get("enabled")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                    self.engines[index] = enabled;
                }
            }
        }
    }
}

/// Enough of an email check to catch the typo a person actually makes — a
/// missing @, a missing dot, a space from a paste — without rejecting an
/// unusual but real address.
fn looks_like_email(email: &str) -> bool {
    if email.chars().any(char::is_whitespace) {
        return false;
    }
    let mut parts = email.split('@');
    let (Some(local), Some(domain), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    if local.is_empty() || domain.is_empty() {
        return false;
    }
    match domain.rsplit_once('.') {
        Some((host, tld)) => !host.is_empty() && tld.chars().count() >= 2,
        None => false,
    }
}

/// The source link is a GitHub repository address: the full https link with
/// an owner and a repository in it. A trailing slash or `.git` is the same
/// link pasted a different way, so both pass.
fn looks_like_repo_link(link: &str) -> bool {
    if link.chars().any(char::is_whitespace) {
        return false;
    }
    let Some(rest) = link.strip_prefix("https://github.com/") else {
        return false;
    };
    let rest = rest.trim_end_matches('/');
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let mut parts = rest.split('/');
    matches!(
        (parts.next(), parts.next(), parts.next()),
        (Some(owner), Some(repo), None) if !owner.is_empty() && !repo.is_empty()
    )
}

/// A section inside a step: the question the choices under it answer.
fn section_heading(ui: &mut egui::Ui, lang: Lang, theme: Theme, key: &str) {
    ui.add(
        Label::new(i18n::t(lang, key))
            .text_size(14.0)
            .color(theme.text()),
    );
    ui.add_space(10.0);
}

/// One labelled field: label, input, then either its hint or — the moment it
/// stops being true — the sentence saying what to fix, in the danger colour
/// with a matching border. The border also answers focus, so the field being
/// typed in is never ambiguous.
#[allow(clippy::too_many_arguments)]
fn field(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    label_key: &str,
    hint_key: Option<&str>,
    error: Option<&str>,
    password: bool,
    placeholder_key: Option<&str>,
    value: &mut String,
) {
    let width = ui.available_width();
    ui.add(
        Label::new(i18n::t(lang, label_key))
            .text_size(12.5)
            .color(theme.text()),
    );
    ui.add_space(6.4);
    let stroke = if error.is_some() {
        egui::Stroke::new(1.5, theme.danger())
    } else {
        egui::Stroke::new(1.0, theme.palette().border_strong)
    };
    let frame = egui::Frame::NONE
        .fill(theme.palette().surface_2)
        .stroke(stroke)
        .corner_radius(metrics::RADIUS_SM)
        .inner_margin(egui::Margin::symmetric(12, 6))
        .show(ui, |ui| {
            ui.set_width((width - 26.0).max(200.0));
            let mut edit = egui::TextEdit::singleline(value)
                .frame(egui::Frame::NONE)
                .text_color(theme.text())
                .password(password)
                .font(egui::FontId::proportional(13.0));
            if let Some(placeholder) = placeholder_key {
                edit = edit.hint_text(i18n::t(lang, placeholder));
            }
            let response = ui.add_sized([(width - 26.0).max(200.0), 18.0], edit);
            if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
                let ppp = ui.ctx().pixels_per_point();
                eprintln!(
                    "OSLER_RECT wizard-field key={label_key} px={:.0},{:.0}",
                    response.rect.center().x * ppp,
                    response.rect.center().y * ppp
                );
            }
            response
        });
    if frame.inner.has_focus() && error.is_none() {
        ui.painter().rect(
            frame.response.rect,
            metrics::RADIUS_SM,
            egui::Color32::TRANSPARENT,
            egui::Stroke::new(1.5, theme.primary()),
            egui::StrokeKind::Inside,
        );
    }
    if let Some(error) = error {
        ui.add_space(4.0);
        ui.add(
            Label::new(format!("⚠  {error}"))
                .text_size(11.5)
                .color(theme.danger()),
        );
    } else if let Some(hint) = hint_key {
        ui.add_space(4.0);
        ui.add(
            Label::new(i18n::t(lang, hint))
                .text_size(11.5)
                .color(theme.muted()),
        );
    }
    ui.add_space(12.0);
}

/// A step chip: its mark and name. Current is filled, a problem is outlined
/// in danger, and an unreachable chip is drawn quiet and takes no click.
fn chip(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    label: &str,
    current: bool,
    problem: bool,
    reachable: bool,
) -> bool {
    let ink = if problem {
        theme.danger()
    } else if current {
        theme.primary()
    } else if reachable {
        theme.muted()
    } else {
        theme.dim()
    };
    let galley = crate::text::galley(ui, label.to_string(), egui::FontId::proportional(12.0), ink);
    let size = Vec2::new(galley.size().x + 24.0, galley.size().y + 14.0);
    let sense = if reachable {
        Sense::click()
    } else {
        Sense::hover()
    };
    let (rect, response) = ui.allocate_exact_size(size, sense);
    let (fill, stroke) = if current {
        (theme.primary_dim(), egui::Stroke::new(1.0, theme.primary()))
    } else if problem {
        (theme.surface(), egui::Stroke::new(1.0, theme.danger()))
    } else {
        (theme.surface(), egui::Stroke::new(1.0, theme.border()))
    };
    let fill = if response.hovered() && reachable && !current {
        fill.gamma_multiply(1.08)
    } else {
        fill
    };
    let rect = if response.is_pointer_button_down_on() {
        rect.shrink(1.0)
    } else {
        rect
    };
    ui.painter().rect(
        rect,
        metrics::RADIUS_SM,
        fill,
        stroke,
        egui::StrokeKind::Inside,
    );
    let pos = if lang.rtl() {
        egui::pos2(
            rect.right() - 12.0 - galley.size().x,
            rect.center().y - galley.size().y / 2.0,
        )
    } else {
        egui::pos2(rect.left() + 12.0, rect.center().y - galley.size().y / 2.0)
    };
    ui.painter().galley(pos, galley, ink);
    reachable && response.clicked()
}

fn primary_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    button(
        ui,
        theme,
        label,
        theme.primary(),
        theme.palette().primary_foreground,
    )
}

fn secondary_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    button(ui, theme, label, theme.palette().surface_2, theme.text())
}

/// A button answers on pointer-down, not on release: it shrinks a pixel the
/// moment it is pressed, so the press is felt before the click lands.
fn button(
    ui: &mut egui::Ui,
    _theme: Theme,
    label: &str,
    fill: egui::Color32,
    ink: egui::Color32,
) -> bool {
    let galley = crate::text::galley(ui, label.to_string(), egui::FontId::proportional(13.0), ink);
    let size = Vec2::new(galley.size().x + 28.0, galley.size().y + 16.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::click());
    let fill = if response.hovered() {
        fill.gamma_multiply(1.08)
    } else {
        fill
    };
    let rect = if response.is_pointer_button_down_on() {
        rect.shrink(1.0)
    } else {
        rect
    };
    ui.painter().rect(
        rect,
        metrics::RADIUS_SM,
        fill,
        egui::Stroke::NONE,
        egui::StrokeKind::Inside,
    );
    let pos = rect.center() - galley.size() / 2.0;
    ui.painter().galley(pos, galley, ink);
    response.clicked()
}

/// A button drawn in the disabled colours, taking no click. It stays on
/// screen so the layout never jumps; the reason it is quiet is written
/// next to it by the caller.
fn unavailable_button(ui: &mut egui::Ui, theme: Theme, label: &str) {
    let palette = theme.palette();
    let galley = crate::text::galley(
        ui,
        label.to_string(),
        egui::FontId::proportional(13.0),
        theme.dim(),
    );
    let size = Vec2::new(galley.size().x + 28.0, galley.size().y + 16.0);
    let (rect, _) = ui.allocate_exact_size(size, Sense::hover());
    ui.painter().rect(
        rect,
        metrics::RADIUS,
        palette.surface_2,
        egui::Stroke::new(1.0, palette.border_strong),
        egui::StrokeKind::Inside,
    );
    ui.painter()
        .galley(rect.center() - galley.size() / 2.0, galley, theme.dim());
}

/// The redirect URI the OAuth help block prints.
const REDIRECT_URI: &str = "http://localhost:7878/callback";

/// A quiet note box: one sentence (or two) on a wash.
fn note_box(
    ui: &mut egui::Ui,
    lang: Lang,
    _theme: Theme,
    text: &str,
    fill: egui::Color32,
    ink: egui::Color32,
) {
    // The help sentences carry `<code>` around the redirect URI in the
    // dictionary; egui paints plain text, so the tags come out and the URI
    // stays.
    let text = text.replace("<code>", "").replace("</code>", "");
    let width = ui.available_width();
    egui::Frame::NONE
        .fill(fill)
        .corner_radius(metrics::RADIUS_SM)
        .inner_margin(egui::Margin::symmetric(12, 10))
        .show(ui, |ui| {
            ui.set_width((width - 26.0).max(200.0));
            ui.with_layout(column(lang), |ui| {
                ui.add(Label::new(text.clone()).text_size(12.0).color(ink));
            });
        });
}

/// One row of the device check: a status mark, the tool and what it is for,
/// what the probe found, and a Ready / Not ready yet pill at the far end.
fn device_row(ui: &mut egui::Ui, lang: Lang, theme: Theme, item: &PrereqStatus) {
    let width = ui.available_width();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, 54.0), Sense::hover());
    let ready = item.satisfied;
    let mark_color = if ready {
        theme.success()
    } else {
        theme.warning()
    };
    let mark_center = egui::pos2(
        if lang.rtl() {
            rect.right() - 14.0
        } else {
            rect.left() + 14.0
        },
        rect.top() + 16.0,
    );
    ui.painter().circle_filled(
        mark_center,
        11.0,
        if ready {
            theme.primary_dim()
        } else {
            theme.palette().surface_2
        },
    );
    let mark = if ready { "✓" } else { "!" };
    let mark_galley = crate::text::galley(
        ui,
        mark.to_string(),
        egui::FontId::proportional(12.0),
        mark_color,
    );
    ui.painter().galley(
        mark_center - mark_galley.size() / 2.0,
        mark_galley,
        mark_color,
    );

    let label = crate::screens::prereq::label_for(lang, &item.name, &item.label);
    let purpose_key = format!("wizard.device.{}", item.name);
    let purpose = i18n::t(lang, &purpose_key);
    let title = if purpose == purpose_key {
        label
    } else {
        format!("{label} — {purpose}")
    };
    let detail = crate::screens::prereq::detail_for(lang, item, false);
    let title_galley =
        crate::text::galley(ui, title, egui::FontId::proportional(13.0), theme.text());
    let detail_galley =
        crate::text::galley(ui, detail, egui::FontId::proportional(11.5), theme.muted());
    let text_start = if lang.rtl() {
        rect.right() - 36.0
    } else {
        rect.left() + 36.0
    };
    let (title_pos, detail_pos) = if lang.rtl() {
        (
            egui::pos2(text_start - title_galley.size().x, rect.top() + 6.0),
            egui::pos2(
                text_start - detail_galley.size().x,
                rect.top() + 6.0 + title_galley.size().y + 3.0,
            ),
        )
    } else {
        (
            egui::pos2(text_start, rect.top() + 6.0),
            egui::pos2(text_start, rect.top() + 6.0 + title_galley.size().y + 3.0),
        )
    };
    ui.painter().galley(title_pos, title_galley, theme.text());
    ui.painter()
        .galley(detail_pos, detail_galley, theme.muted());

    let pill_text = i18n::t(
        lang,
        if ready {
            "wizard.device.readyPill"
        } else {
            "wizard.device.missingPill"
        },
    );
    let pill_galley = crate::text::galley(
        ui,
        pill_text.to_string(),
        egui::FontId::proportional(11.0),
        mark_color,
    );
    let pill_size = Vec2::new(pill_galley.size().x + 18.0, pill_galley.size().y + 8.0);
    let pill = if lang.rtl() {
        egui::Rect::from_min_size(egui::pos2(rect.left(), rect.top() + 6.0), pill_size)
    } else {
        egui::Rect::from_min_size(
            egui::pos2(rect.right() - pill_size.x, rect.top() + 6.0),
            pill_size,
        )
    };
    ui.painter().rect(
        pill,
        pill_size.y / 2.0,
        theme.palette().surface_2,
        egui::Stroke::new(1.0, mark_color),
        egui::StrokeKind::Inside,
    );
    ui.painter().galley(
        pill.center() - pill_galley.size() / 2.0,
        pill_galley,
        mark_color,
    );
    ui.painter().hline(
        rect.x_range(),
        rect.bottom() - 1.0,
        egui::Stroke::new(1.0, theme.border()),
    );
}

/// One engine tile: name and description, the switch on the far side, the
/// whole tile a button that answers the press.
fn toggle_tile(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    name: &str,
    desc: &str,
    on: bool,
    width: f32,
) -> bool {
    let height = 66.0;
    let (rect, response) = ui.allocate_exact_size(Vec2::new(width, height), Sense::click());
    let (fill, stroke) = if on {
        (theme.primary_dim(), egui::Stroke::new(2.0, theme.primary()))
    } else if response.hovered() {
        (
            theme.surface(),
            egui::Stroke::new(1.0, theme.palette().border_strong),
        )
    } else {
        (theme.surface(), egui::Stroke::new(1.0, theme.border()))
    };
    let rect = if response.is_pointer_button_down_on() {
        rect.shrink(1.0)
    } else {
        rect
    };
    ui.painter().rect(
        rect,
        metrics::RADIUS,
        fill,
        stroke,
        egui::StrokeKind::Inside,
    );
    let pad = 14.0;
    let name_galley = crate::text::galley(
        ui,
        name.to_string(),
        egui::FontId::proportional(13.0),
        theme.text(),
    );
    let desc_galley = crate::text::galley(
        ui,
        desc.to_string(),
        egui::FontId::proportional(11.5),
        theme.muted(),
    );
    let (name_pos, desc_pos) = if lang.rtl() {
        (
            egui::pos2(rect.right() - pad - name_galley.size().x, rect.top() + 14.0),
            egui::pos2(
                rect.right() - pad - desc_galley.size().x,
                rect.top() + 14.0 + name_galley.size().y + 4.0,
            ),
        )
    } else {
        (
            egui::pos2(rect.left() + pad, rect.top() + 14.0),
            egui::pos2(
                rect.left() + pad,
                rect.top() + 14.0 + name_galley.size().y + 4.0,
            ),
        )
    };
    ui.painter().galley(name_pos, name_galley, theme.text());
    ui.painter().galley(desc_pos, desc_galley, theme.muted());
    // The switch: 36x20, a pill, primary when on. In Arabic the knob still
    // travels towards "on" at the reading end of the pill.
    let switch = egui::Rect::from_min_size(
        egui::pos2(
            if lang.rtl() {
                rect.left() + pad
            } else {
                rect.right() - pad - 36.0
            },
            rect.top() + 16.0,
        ),
        Vec2::new(36.0, 20.0),
    );
    ui.painter().rect(
        switch,
        10.0,
        if on { theme.primary() } else { theme.border() },
        egui::Stroke::NONE,
        egui::StrokeKind::Inside,
    );
    let knob_x = if on == !lang.rtl() {
        switch.right() - 10.0
    } else {
        switch.left() + 10.0
    };
    ui.painter().circle_filled(
        egui::pos2(knob_x, switch.center().y),
        7.0,
        if on {
            theme.palette().primary_foreground
        } else {
            theme.muted()
        },
    );
    response.clicked()
}

/// A colour-scheme tile: the name, then dark/light under it.
fn preset_tile(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    name: &str,
    variant: &str,
    active: bool,
    width: f32,
    height: f32,
) -> bool {
    let (rect, response) = ui.allocate_exact_size(Vec2::new(width, height), Sense::click());
    let (fill, stroke) = if active {
        (theme.primary_dim(), egui::Stroke::new(2.0, theme.primary()))
    } else if response.hovered() {
        (
            theme.surface(),
            egui::Stroke::new(1.0, theme.palette().border_strong),
        )
    } else {
        (theme.surface(), egui::Stroke::new(1.0, theme.border()))
    };
    let rect = if response.is_pointer_button_down_on() {
        rect.shrink(1.0)
    } else {
        rect
    };
    ui.painter().rect(
        rect,
        metrics::RADIUS,
        fill,
        stroke,
        egui::StrokeKind::Inside,
    );
    let pad = 12.0;
    let name_galley = crate::text::galley(
        ui,
        name.to_string(),
        egui::FontId::proportional(13.0),
        theme.text(),
    );
    let variant_galley = crate::text::galley(
        ui,
        variant.to_string(),
        egui::FontId::proportional(10.5),
        theme.muted(),
    );
    let (name_pos, variant_pos) = if lang.rtl() {
        (
            egui::pos2(rect.right() - pad - name_galley.size().x, rect.top() + 14.0),
            egui::pos2(
                rect.right() - pad - variant_galley.size().x,
                rect.top() + 14.0 + name_galley.size().y + 4.0,
            ),
        )
    } else {
        (
            egui::pos2(rect.left() + pad, rect.top() + 14.0),
            egui::pos2(
                rect.left() + pad,
                rect.top() + 14.0 + name_galley.size().y + 4.0,
            ),
        )
    };
    ui.painter().galley(name_pos, name_galley, theme.text());
    ui.painter()
        .galley(variant_pos, variant_galley, theme.muted());
    response.clicked()
}

/// A language tile: the mark, then the name and the "native · direction" line.
fn language_tile(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    mark: &str,
    label: &str,
    line: &str,
    active: bool,
    width: f32,
) -> bool {
    let height = 58.0;
    let (rect, response) = ui.allocate_exact_size(Vec2::new(width, height), Sense::click());
    let (fill, stroke) = if active {
        (theme.primary_dim(), egui::Stroke::new(2.0, theme.primary()))
    } else if response.hovered() {
        (
            theme.surface(),
            egui::Stroke::new(1.0, theme.palette().border_strong),
        )
    } else {
        (theme.surface(), egui::Stroke::new(1.0, theme.border()))
    };
    let rect = if response.is_pointer_button_down_on() {
        rect.shrink(1.0)
    } else {
        rect
    };
    ui.painter().rect(
        rect,
        metrics::RADIUS,
        fill,
        stroke,
        egui::StrokeKind::Inside,
    );
    let pad = 12.0;
    let mark_center = egui::pos2(
        if lang.rtl() {
            rect.right() - pad - 18.0
        } else {
            rect.left() + pad + 18.0
        },
        rect.center().y,
    );
    ui.painter().circle_filled(
        mark_center,
        18.0,
        if active {
            theme.primary()
        } else {
            theme.palette().surface_2
        },
    );
    let mark_ink = if active {
        theme.palette().primary_foreground
    } else {
        theme.muted()
    };
    let mark_galley = crate::text::galley(
        ui,
        mark.to_string(),
        egui::FontId::proportional(12.0),
        mark_ink,
    );
    ui.painter().galley(
        mark_center - mark_galley.size() / 2.0,
        mark_galley,
        mark_ink,
    );
    let label_galley = crate::text::galley(
        ui,
        label.to_string(),
        egui::FontId::proportional(13.0),
        theme.text(),
    );
    let line_galley = crate::text::galley(
        ui,
        line.to_string(),
        egui::FontId::proportional(11.5),
        theme.muted(),
    );
    let text_x = if lang.rtl() {
        rect.right() - pad - 44.0
    } else {
        rect.left() + pad + 44.0
    };
    let (label_pos, line_pos) = if lang.rtl() {
        (
            egui::pos2(text_x - label_galley.size().x, rect.top() + 12.0),
            egui::pos2(
                text_x - line_galley.size().x,
                rect.top() + 12.0 + label_galley.size().y + 3.0,
            ),
        )
    } else {
        (
            egui::pos2(text_x, rect.top() + 12.0),
            egui::pos2(text_x, rect.top() + 12.0 + label_galley.size().y + 3.0),
        )
    };
    ui.painter().galley(label_pos, label_galley, theme.text());
    ui.painter().galley(line_pos, line_galley, theme.muted());
    response.clicked()
}

/// One review row: the label muted at the start of the line, the value at the
/// end, a hairline under it.
fn review_row(ui: &mut egui::Ui, lang: Lang, theme: Theme, label: &str, value: &str) {
    let width = ui.available_width();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, 32.0), Sense::hover());
    let label_galley = crate::text::galley(
        ui,
        label.to_string(),
        egui::FontId::proportional(12.5),
        theme.muted(),
    );
    let value_galley = crate::text::galley(
        ui,
        value.to_string(),
        egui::FontId::proportional(12.5),
        theme.text(),
    );
    let label_pos = if lang.rtl() {
        egui::pos2(rect.right() - label_galley.size().x, rect.top() + 6.0)
    } else {
        egui::pos2(rect.left(), rect.top() + 6.0)
    };
    let value_pos = if lang.rtl() {
        egui::pos2(rect.left(), rect.top() + 6.0)
    } else {
        egui::pos2(rect.right() - value_galley.size().x, rect.top() + 6.0)
    };
    ui.painter().galley(label_pos, label_galley, theme.muted());
    ui.painter().galley(value_pos, value_galley, theme.text());
    ui.painter().hline(
        rect.x_range(),
        rect.bottom() - 1.0,
        egui::Stroke::new(1.0, theme.border()),
    );
}
#[cfg(test)]
mod tests {
    use super::*;

    /// A config shaped like the real one: the sections the wizard collects, the
    /// sections it does not, and fourteen custom themes that must survive.
    fn config_with_fourteen_themes() -> serde_json::Value {
        let mut custom = Vec::new();
        for index in 0..14 {
            custom.push(serde_json::json!({
                "id": format!("theme-{index}"),
                "name": format!("Theme {index}"),
                "variant": "dark",
            }));
        }
        serde_json::json!({
            "$schema": "./osler.config.schema.json",
            "$comment": "hand written",
            "schemaVersion": 3,
            "site": {
                "name": "Osler",
                "shortName": "Osler",
                "tagline": "Medical Study Platform",
                "organisation": "Osler Team",
                "supportEmail": "",
                "githubRepo": "https://github.com/eyad-elghareeb/osler",
                "url": "https://my-school.pages.dev",
            },
            "engines": {
                "quiz": { "enabled": true, "extra": "kept" },
                "bank": { "enabled": true },
                "written": { "enabled": true },
                "flashcard": { "enabled": true },
                "osce": { "enabled": true },
                "library": { "enabled": true },
                "video": { "enabled": true },
                "exam": { "enabled": false },
            },
            "themes": { "default": "dark", "custom": custom },
            "defaults": { "language": { "ui": "en", "content": "ar" } },
            "cloud": { "workerUrl": "https://example.workers.dev" },
            "curriculum": { "start": "2026-09-01" },
            "wizard": { "completedAt": "2026-01-01" },
        })
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("osler-wizard-{name}-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("public")).unwrap();
        dir
    }

    #[test]
    fn a_save_that_changes_nothing_leaves_the_file_byte_for_byte() {
        let dir = scratch("same");
        let path = dir.join("public/osler.config.json");
        let text = format!(
            "{}\n",
            serde_json::to_string_pretty(&config_with_fourteen_themes()).unwrap()
        );
        std::fs::write(&path, &text).unwrap();

        let mut wizard = Wizard::default();
        wizard.prefill(&dir);
        wizard.save(&dir, Lang::En);

        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            text,
            "a save with nothing changed must leave the file byte for byte"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_save_keeps_every_section_and_key_the_wizard_does_not_collect() {
        let dir = scratch("kept");
        let path = dir.join("public/osler.config.json");
        std::fs::write(
            &path,
            format!(
                "{}\n",
                serde_json::to_string_pretty(&config_with_fourteen_themes()).unwrap()
            ),
        )
        .unwrap();

        let mut wizard = Wizard::default();
        wizard.prefill(&dir);
        wizard.site_name = "Renamed".to_string();
        wizard.engines[4] = false;
        wizard.default_theme = "midnight".to_string();
        wizard.default_lang = "ar".to_string();
        wizard.save(&dir, Lang::En);

        let value: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        // What the wizard collects, it changed.
        assert_eq!(value["site"]["name"], "Renamed");
        assert_eq!(value["engines"]["osce"]["enabled"], false);
        assert_eq!(value["themes"]["default"], "midnight");
        assert_eq!(value["defaults"]["language"]["ui"], "ar");
        // What it does not collect is still there, untouched.
        assert_eq!(value["themes"]["custom"].as_array().unwrap().len(), 14);
        assert_eq!(value["engines"].as_object().unwrap().len(), 8);
        assert_eq!(value["site"]["url"], "https://my-school.pages.dev");
        assert_eq!(value["cloud"]["workerUrl"], "https://example.workers.dev");
        assert_eq!(value["curriculum"]["start"], "2026-09-01");
        assert_eq!(value["wizard"]["completedAt"], "2026-01-01");
        assert_eq!(value["defaults"]["language"]["content"], "ar");
        assert_eq!(value["engines"]["quiz"]["extra"], "kept");
        assert_eq!(value["$schema"], "./osler.config.schema.json");
        assert_eq!(value["$comment"], "hand written");
        assert_eq!(value["schemaVersion"], 3);
        assert_eq!(wizard.save_note.as_ref().map(|note| note.1), Some(false));
        std::fs::remove_dir_all(&dir).ok();
    }
}

#[cfg(test)]
mod live {
    use super::*;

    /// The real config this machine has been testing against, with its fourteen
    /// custom themes. Skipped where it is not there, so the suite still runs on
    /// a machine that never had a project.
    fn live_config() -> Option<PathBuf> {
        let path = PathBuf::from("/tmp/osler-live/public/osler.config.json");
        path.is_file().then_some(path)
    }

    #[test]
    fn the_real_config_survives_a_save_that_changes_nothing() {
        let Some(live) = live_config() else {
            return;
        };
        let before = std::fs::read_to_string(&live).unwrap();
        let dir = std::env::temp_dir().join(format!("osler-wizard-live-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("public")).unwrap();
        let path = dir.join("public/osler.config.json");
        std::fs::write(&path, &before).unwrap();

        let mut wizard = Wizard::default();
        wizard.prefill(&dir);
        wizard.save(&dir, Lang::En);

        let after = std::fs::read_to_string(&path).unwrap();
        let themes_before: serde_json::Value = serde_json::from_str(&before).unwrap();
        let themes_after: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert_eq!(
            themes_after["themes"]["custom"].as_array().map(|a| a.len()),
            themes_before["themes"]["custom"]
                .as_array()
                .map(|a| a.len()),
            "the custom themes must survive"
        );
        assert_eq!(
            after, before,
            "a save with nothing changed must leave the real file byte for byte"
        );
        std::fs::remove_dir_all(&dir).ok();
    }
}

#[cfg(test)]
mod validation {
    use super::*;

    #[test]
    fn the_defaults_are_a_clean_setup() {
        let wizard = Wizard::default();
        assert!(wizard.all_problems(Lang::En).is_empty());
        assert!(wizard.all_problems(Lang::Ar).is_empty());
        // Every step is reachable from the start when nothing is wrong.
        assert!(wizard.can_go_to(3, Lang::En));
    }

    #[test]
    fn an_empty_school_name_is_a_problem_on_the_first_step() {
        let mut wizard = Wizard::default();
        wizard.site_name = "   ".to_string();
        let problems = wizard.step_problems(0, Lang::En);
        assert_eq!(problems.len(), 1);
        assert!(problems[0].contains("name"), "{problems:?}");
        // And the guided path stops there: step two is out of reach.
        assert!(!wizard.can_go_to(1, Lang::En));
        // Going back is never blocked.
        wizard.step = 2;
        assert!(wizard.can_go_to(0, Lang::En));
    }

    #[test]
    fn a_short_name_over_twelve_characters_says_how_many() {
        let mut wizard = Wizard::default();
        wizard.short_name = "My Medical School".to_string();
        let error = wizard.short_name_error(Lang::En).unwrap();
        assert!(error.contains("17"), "{error}");
        wizard.short_name = "كلية الطب".to_string();
        assert!(wizard.short_name_error(Lang::Ar).is_none());
    }

    #[test]
    fn the_support_email_is_optional_but_must_look_like_one() {
        let mut wizard = Wizard::default();
        assert!(wizard.email_error(Lang::En).is_none());
        wizard.support_email = "help@school".to_string();
        assert!(wizard.email_error(Lang::En).is_some());
        wizard.support_email = "help school@example.com".to_string();
        assert!(wizard.email_error(Lang::En).is_some());
        wizard.support_email = "help@school.example.com".to_string();
        assert!(wizard.email_error(Lang::En).is_none());
    }

    #[test]
    fn the_source_link_must_be_a_full_github_repository_link() {
        let mut wizard = Wizard::default();
        for bad in [
            "",
            "github.com/eyad-elghareeb/osler",
            "https://github.com/eyad-elghareeb",
            "https://example.com/eyad-elghareeb/osler",
            "https://github.com/eyad-elghareeb/osler/tree/dev",
        ] {
            wizard.github_repo = bad.to_string();
            assert!(wizard.repo_error(Lang::En).is_some(), "{bad}");
        }
        for good in [
            "https://github.com/eyad-elghareeb/osler",
            "https://github.com/eyad-elghareeb/osler/",
            "https://github.com/eyad-elghareeb/osler.git",
        ] {
            wizard.github_repo = good.to_string();
            assert!(wizard.repo_error(Lang::En).is_none(), "{good}");
        }
    }

    #[test]
    fn a_secret_without_a_client_id_is_caught() {
        let mut wizard = Wizard::default();
        wizard.oauth_client_secret = "s3cret".to_string();
        assert!(wizard.oauth_error(Lang::En).is_some());
        wizard.oauth_client_id = "Iv23abc".to_string();
        assert!(wizard.oauth_error(Lang::En).is_none());
        wizard.oauth_client_id = "Iv23 abc".to_string();
        assert!(wizard.oauth_error(Lang::En).is_some());
    }

    #[test]
    fn turning_everything_off_is_a_problem_on_the_look_step() {
        let mut wizard = Wizard::default();
        wizard.engines = [false; 8];
        assert_eq!(wizard.step_problems(1, Lang::En).len(), 1);
        wizard.engines[0] = true;
        assert!(wizard.step_problems(1, Lang::En).is_empty());
    }

    #[test]
    fn an_unknown_theme_or_language_from_a_config_is_caught() {
        let mut wizard = Wizard::default();
        wizard.default_theme = "my-own-palette".to_string();
        wizard.default_lang = "fr".to_string();
        assert_eq!(wizard.step_problems(1, Lang::En).len(), 2);
    }

    #[test]
    fn the_device_step_never_blocks_saving() {
        let wizard = Wizard::default();
        assert!(wizard.step_problems(2, Lang::En).is_empty());
        assert!(wizard.step_problems(3, Lang::En).is_empty());
    }

    #[test]
    fn every_problem_names_its_step_for_the_review_list() {
        let mut wizard = Wizard::default();
        wizard.site_name = String::new();
        wizard.engines = [false; 8];
        let problems = wizard.all_problems(Lang::Ar);
        assert_eq!(problems.len(), 2);
        assert_eq!(problems[0].0, 0);
        assert_eq!(problems[1].0, 1);
        // The Arabic sentences are Arabic, not the keys showing through.
        for (_, problem) in &problems {
            assert!(
                problem
                    .chars()
                    .any(|c| ('\u{0600}'..='\u{06FF}').contains(&c)),
                "{problem}"
            );
        }
    }
}
