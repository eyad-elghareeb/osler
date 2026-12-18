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

use std::path::{Path, PathBuf};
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
const BUILT: usize = 7;

/// The eight engine plugins, in the reference's order, with the reference's own
/// labels and descriptions. They are English literals in the reference too:
/// `constants.js` has no dictionary keys for them.
const ENGINES: [(&str, &str, &str); 8] = [
    ("quiz", "Quiz", "Standard MCQ quizzes with 5 choices"),
    ("bank", "Question Bank", "Passage-based questions with shared context"),
    ("written", "Written", "Free-text prompts with rubric review"),
    ("flashcard", "Flashcards", "Spaced-repetition decks with subdecks"),
    ("osce", "OSCE", "Clinical exam simulator with AI voice"),
    ("library", "Library", "Markdown article reader with highlighting"),
    ("video", "Videos", "Video library with YouTube / mp4 / HLS"),
    ("exam", "Exams", "Proctored, scheduled exams on a dedicated database (opt-in)"),
];

/// The theme presets the reference offers here: the built-in two plus the seven
/// named presets, each with the variant the reference prints under its name.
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
    pub const FIELD_GAP: f32 = 14.0;
    pub const LABEL_GAP: f32 = 4.0;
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
    /// The line under the review step once Save has run: the reference's
    /// `wizard.saved`, or the error that stopped the write.
    save_note: Option<(String, bool)>,
    /// Whether the fields were seeded: a fresh wizard starts from the
    /// reference's defaults, and a project with a config starts from its values.
    /// The root the fields were read from, so a change of project re-reads.
    loaded_root: Option<PathBuf>,
}

impl Default for Wizard {
    /// The reference's `defaultState`: every engine on, the dark theme, English,
    /// and the same defaults a project with no config yet would get.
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
            save_note: None,
            loaded_root: None,
        }
    }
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
            let root = root.clone();
            self.footer(ui, lang, theme, root.as_ref());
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
                    // The page's `h2` at its own 1.5rem of a 14px base, semibold.
                    // The 13px above it is the browser's own `margin-block-start`
                    // on an `h2` that the page never overrides, and the 14 below is
                    // its `margin-bottom: 0.5rem` plus the description's margin,
                    // both measured off the reference rather than guessed.
                    ui.add_space(13.0);
                    ui.add(
                        Label::new(i18n::t(lang, &format!("{key}.title")))
                            .font(TextRole::Title2)
                            .text_size(21.0),
                    );
                    ui.add_space(14.0);
                    if self.step < BUILT {
                        // The description is the page's 0.875rem, and its own
                        // `margin-bottom: 1rem` is what separates it from the
                        // first field.
                        ui.add(
                            Label::new(i18n::t(lang, &format!("{key}.desc")))
                                .font(TextRole::Body)
                                .text_size(14.0)
                                .color(theme.muted()),
                        );
                        ui.add_space(16.0);
                    }
                    match self.step {
                        0 => self.site(ui, lang, theme),
                        1 => self.repo(ui, lang, theme),
                        2 => self.oauth(ui, lang, theme),
                        3 => self.engine_grid(ui, lang, theme),
                        4 => self.theme_grid(ui, lang, theme),
                        5 => self.language_grid(ui, lang, theme),
                        _ => self.review(ui, lang, theme),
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
    fn footer(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, root: Option<&PathBuf>) {
        let mut save = false;
        // The reference's hairline above the footer, drawn as a rule rather than
        // as a frame: a frame here owns the buttons' rects, and they end up
        // painting somewhere a click cannot reach.
        ui.add_space(4.0);
        let width = ui.available_width();
        let (rule, _) = ui.allocate_exact_size(Vec2::new(width, 1.0), Sense::hover());
        ui.painter().hline(
            rule.x_range(),
            rule.center().y,
            egui::Stroke::new(1.0, theme.border()),
        );
        ui.add_space(11.0);
        // `.wizard-footer { justify-content: space-between }`: Previous at the
        // start of the row and the forward button at its end, both always drawn.
        // On the first step Previous is drawn unavailable rather than missing,
        // which is what the page shows.
        row_ui(ui, lang, 34.0, |ui| {
            let previous = format!("← {}", i18n::t(lang, "wizard.previous"));
            if self.step > 0 {
                if secondary_button(ui, theme, &previous) {
                    self.step -= 1;
                }
            } else {
                unavailable_button(ui, theme, &previous);
            }
            let forward = if self.step + 1 < STEPS.len() {
                format!("{} →", i18n::t(lang, "wizard.next"))
            } else {
                i18n::t(lang, "wizard.save").to_string()
            };
            let galley = crate::text::galley(
                ui,
                forward.clone(),
                egui::FontId::proportional(13.0),
                theme.text(),
            );
            let pad = (ui.available_width() - galley.size().x - 30.0).max(0.0);
            ui.add_space(pad);
            if self.step + 1 < STEPS.len() {
                if primary_button(ui, theme, &forward) {
                    self.step += 1;
                }
            } else if primary_button(ui, theme, &forward) {
                save = true;
            }
        });
        if save {
            if let Some(root) = root {
                self.save(root, lang);
            }
        }
    }

    /// Step three: the two optional OAuth fields and the reference's help block
    /// with the redirect URI it registers.
    fn oauth(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        field(
            ui,
            lang,
            theme,
            "wizard.step.oauth.clientId",
            None,
            &mut self.oauth_client_id,
        );
        field(
            ui,
            lang,
            theme,
            "wizard.step.oauth.clientSecret",
            Some("wizard.step.oauth.clientSecretHint"),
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

    /// Step four: the eight engine tiles, a 2x4 grid, each with the reference's
    /// toggle drawn on the right and the tile in the primary colour when it is
    /// on.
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
                    if toggle_tile(
                        ui,
                        lang,
                        theme,
                        ENGINES[index].1,
                        ENGINES[index].2,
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

    /// Step five: the nine theme presets in the reference's three-column grid.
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
                        variant,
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

    /// Step six: the two languages, each with the reference's mark and the
    /// "native · direction" line under it.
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

    /// Step seven: what the wizard will write, one row per value, then the
    /// reference's ready line, then Save in the footer.
    fn review(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let enabled = self.engines.iter().filter(|on| **on).count();
        let rows = [
            (
                i18n::t(lang, "wizard.step.site.name"),
                self.site_name.clone(),
            ),
            (
                i18n::t(lang, "wizard.step.site.shortName"),
                self.short_name.clone(),
            ),
            (
                i18n::t(lang, "wizard.step.site.tagline"),
                self.tagline.clone(),
            ),
            (
                i18n::t(lang, "wizard.step.site.organisation"),
                self.organisation.clone(),
            ),
            (
                i18n::t(lang, "wizard.step.repo.url"),
                self.github_repo.clone(),
            ),
            (
                i18n::t(lang, "wizard.step.engines.title"),
                format!("{enabled} / {}", ENGINES.len()),
            ),
            (
                i18n::t(lang, "wizard.step.theme.title"),
                THEMES
                    .iter()
                    .find(|(id, _, _)| *id == self.default_theme)
                    .map(|(_, name, _)| (*name).to_string())
                    .unwrap_or_else(|| self.default_theme.clone()),
            ),
            (
                i18n::t(lang, "wizard.step.language.title"),
                if self.default_lang == "ar" {
                    "Arabic (RTL)".to_string()
                } else {
                    "English (LTR)".to_string()
                },
            ),
        ];
        for (label, value) in rows {
            review_row(ui, lang, theme, label, &value);
        }
        let off: Vec<&str> = ENGINES
            .iter()
            .enumerate()
            .filter(|(index, _)| !self.engines[*index])
            .map(|(_, engine)| engine.1)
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
        note_box(
            ui,
            lang,
            theme,
            &format!("✓  {}", i18n::t(lang, "wizard.step.review.ready")),
            theme.primary_dim(),
            theme.primary(),
        );
        if let Some((text, error)) = &self.save_note {
            ui.add_space(10.0);
            ui.add(
                Label::new(text.clone())
                    .font(TextRole::Subheadline)
                    .color(if *error { theme.danger() } else { theme.success() }),
            );
        }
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
        if !file.get("site").map(|site| site.is_object()).unwrap_or(false) {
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
            for (index, (id, _, _)) in ENGINES.iter().enumerate() {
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
        if !file
            .get("defaults")
            .map(|d| d.is_object())
            .unwrap_or(false)
        {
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
            for (index, (id, _, _)) in ENGINES.iter().enumerate() {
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
    // `.label { margin-bottom: 0.4rem }`
    ui.add_space(6.4);
    egui::Frame::NONE
        .fill(theme.palette().surface_2)
        .stroke(egui::Stroke::new(1.0, theme.palette().border_strong))
        .corner_radius(metrics::RADIUS_SM)
        // `.input { padding: 6px 12px }`
        .inner_margin(egui::Margin::symmetric(12, 6))
        .show(ui, |ui| {
            ui.set_width((width - 26.0).max(200.0));
            let response = ui.add_sized(
                [(width - 26.0).max(200.0), 18.0],
                egui::TextEdit::singleline(value)
                    .frame(egui::Frame::NONE)
                    .text_color(theme.text())
                    .font(egui::FontId::proportional(13.0)),
            );
            if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
                let ppp = ui.ctx().pixels_per_point();
                eprintln!(
                    "OSLER_RECT wizard-field key={label_key} px={:.0},{:.0}",
                    response.rect.center().x * ppp,
                    response.rect.center().y * ppp
                );
            }
        });
    if let Some(hint) = hint_key {
        ui.add_space(4.0);
        ui.add(
            Label::new(i18n::t(lang, hint))
                .text_size(11.5)
                .color(theme.muted()),
        );
    }
    // `.field { margin-bottom: 1rem }`, less the two pixels the label's own
    // line box already gives back, so the field pitch lands on the reference's 101.
    ui.add_space(12.0);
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
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        eprintln!(
            "OSLER_RECT wizard-chip px={:.0},{:.0} current={current}",
            rect.center().x * ppp,
            rect.center().y * ppp
        );
    }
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
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        eprintln!(
            "OSLER_RECT wizard-button label={label} px={:.0},{:.0} ppp={ppp} size={:.0}x{:.0} clicked={} hovered={} press={} released={} ptr={:?} clip={:?}",
            rect.center().x * ppp,
            rect.center().y * ppp,
            rect.width() * ppp,
            rect.height() * ppp,
            response.clicked(),
            response.hovered(),
            ui.input(|i| i.pointer.any_pressed()),
            ui.input(|i| i.pointer.any_released()),
            ui.input(|i| i.pointer.interact_pos()),
            ui.clip_rect()
        );
    }
    response.clicked()
}

/// The redirect URI the reference prints in the OAuth help block.
const REDIRECT_URI: &str = "http://localhost:7878/callback";

/// The reference's grey note box: a `strong` glyph, then the sentence.
fn note_box(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    text: &str,
    fill: egui::Color32,
    ink: egui::Color32,
) {
    // The reference's help sentences carry `<code>` around the redirect URI.
    // egui paints plain text, so the tags come out and the URI stays.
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

/// One engine tile: name and description, the reference's toggle on the far
/// side, the whole tile a button.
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
        (
            theme.primary_dim(),
            egui::Stroke::new(2.0, theme.primary()),
        )
    } else {
        (theme.surface(), egui::Stroke::new(1.0, theme.border()))
    };
    ui.painter()
        .rect(rect, metrics::RADIUS, fill, stroke, egui::StrokeKind::Inside);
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
    // The switch: 36x20, a pill, primary when on.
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
    let knob_x = if on {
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

/// A theme preset tile: the name, then the variant in the reference's small
/// upper-case line.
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
        (
            theme.primary_dim(),
            egui::Stroke::new(2.0, theme.primary()),
        )
    } else {
        (theme.surface(), egui::Stroke::new(1.0, theme.border()))
    };
    ui.painter()
        .rect(rect, metrics::RADIUS, fill, stroke, egui::StrokeKind::Inside);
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
    ui.painter().galley(variant_pos, variant_galley, theme.muted());
    response.clicked()
}

/// A language tile: the reference's brand mark, then the name and the
/// "native · direction" line.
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
        (
            theme.primary_dim(),
            egui::Stroke::new(2.0, theme.primary()),
        )
    } else {
        (theme.surface(), egui::Stroke::new(1.0, theme.border()))
    };
    ui.painter()
        .rect(rect, metrics::RADIUS, fill, stroke, egui::StrokeKind::Inside);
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
    let mark_galley = crate::text::galley(
        ui,
        mark.to_string(),
        egui::FontId::proportional(12.0),
        if active {
            theme.palette().primary_foreground
        } else {
            theme.muted()
        },
    );
    ui.painter()
        .galley(mark_center - mark_galley.size() / 2.0, mark_galley, theme.text());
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
            egui::pos2(text_x - line_galley.size().x, rect.top() + 12.0 + label_galley.size().y + 3.0),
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
            themes_before["themes"]["custom"].as_array().map(|a| a.len()),
            "the custom themes must survive"
        );
        assert_eq!(
            after, before,
            "a save with nothing changed must leave the real file byte for byte"
        );
        std::fs::remove_dir_all(&dir).ok();
    }
}

/// A button drawn in the page's disabled colours, taking no click.
fn unavailable_button(ui: &mut egui::Ui, theme: Theme, label: &str) {
    let palette = theme.palette();
    let galley = crate::text::galley(
        ui,
        label.to_string(),
        egui::FontId::proportional(13.0),
        theme.dim(),
    );
    let size = Vec2::new(galley.size().x + 28.0, galley.size().y + 16.0);
    let (rect, _) = ui.allocate_exact_size(size, egui::Sense::hover());
    ui.painter().rect(
        rect,
        metrics::RADIUS,
        palette.surface_2,
        egui::Stroke::new(1.0, palette.border_strong),
        egui::StrokeKind::Inside,
    );
    ui.painter().galley(rect.center() - galley.size() / 2.0, galley, theme.dim());
}
