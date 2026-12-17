// screens/instance_gen.rs — the Instance Generator.
//
// The Tauri window's boot route: a five-step wizard (prerequisites, identity,
// cloud stack, deploy pipeline, ready). This file holds the wizard's shell —
// the step bar and the step state — and the identity step, which is the one
// that decides everything the later steps write. The other four steps are not
// built yet and say so inside the wizard rather than going missing.

use std::sync::Arc;

use egui::{pos2, Rect, Sense, Stroke, StrokeKind, Vec2};
use fastframe_ui::{Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::configure::{card, cell_label, input_box, select};
use crate::screens::{column, row_ui};
use crate::theme::Theme;
use crate::tokens::metrics;

/// The eight engines, in the reference's order, with its own names.
const ENGINES: [(&str, &str); 8] = [
    ("quiz", "Quiz"),
    ("bank", "Bank"),
    ("written", "Written"),
    ("flashcard", "Flashcards"),
    ("osce", "OSCE"),
    ("library", "Library"),
    ("video", "Videos"),
    ("exam", "Exams"),
];

/// The theme presets the reference offers in step 2.
const THEME_PRESETS: [(&str, &str); 2] = [("dark", "Dark"), ("light", "Light")];

pub struct InstanceGen {
    step: u8,
    target_dir: String,
    site_name: String,
    short_name: String,
    tagline: String,
    organisation: String,
    support_email: String,
    site_url: String,
    github_repo: String,
    engines: [bool; 8],
    theme: String,
    default_lang: String,
    include_sample: bool,
    /// The reference's three Next-button refusals, as the key of the sentence.
    error: Option<&'static str>,
    /// The folder dialog's answer, when one is open.
    dir_rx: Option<std::sync::mpsc::Receiver<Option<std::path::PathBuf>>>,
    open_select: Option<String>,
}

impl Default for InstanceGen {
    fn default() -> Self {
        Self {
            // The wizard opens on the identity step because the prerequisite
            // step is not built yet; the Prerequisites screen covers those
            // checks today.
            step: 2,
            target_dir: String::new(),
            site_name: String::new(),
            short_name: String::new(),
            tagline: String::new(),
            organisation: String::new(),
            support_email: String::new(),
            site_url: String::new(),
            github_repo: "https://github.com/eyad-elghareeb/osler".to_string(),
            engines: [true; 8],
            theme: "dark".to_string(),
            default_lang: "en".to_string(),
            include_sample: true,
            error: None,
            dir_rx: None,
            open_select: None,
        }
    }
}


/// The reference's slugifyName: lower case, runs of anything else to one dash,
/// no leading or trailing dash, at most thirty characters, and never empty.
/// The reference's `slugifyName`: lowercase, letters and digits only.
/// Step 4 will name the instance folder with it.
#[allow(dead_code)]
fn slugify(name: &str) -> String {
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in name.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
            last_dash = false;
        } else if !last_dash && !slug.is_empty() {
            slug.push('-');
            last_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    slug.truncate(30);
    if slug.is_empty() {
        "my-school".to_string()
    } else {
        slug
    }
}

impl InstanceGen {
    /// Ask the desktop for the target folder, off the UI thread: `pick_folder`
    /// blocks until the person answers.
    fn ask_dir(&mut self, lang: Lang) {
        // A render has no dialog to answer, so a path in the environment stands
        // in for the one the person would pick.
        if let Some(path) = std::env::var_os("OSLER_GEN_DIR") {
            self.target_dir = path.to_string_lossy().to_string();
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let title = i18n::t(lang, "instance.targetDir").to_string();
        std::thread::spawn(move || {
            let picked = rfd::FileDialog::new().set_title(title).pick_folder();
            let _ = tx.send(picked);
        });
        self.dir_rx = Some(rx);
    }

    /// Take the dialog's answer. No answer means the person cancelled, which
    /// leaves the field as it was.
    fn poll_dir(&mut self) {
        let Some(rx) = &self.dir_rx else { return };
        match rx.try_recv() {
            Ok(Some(path)) => {
                self.dir_rx = None;
                self.target_dir = path.to_string_lossy().to_string();
            }
            Ok(None) => self.dir_rx = None,
            Err(std::sync::mpsc::TryRecvError::Empty) => {}
            Err(std::sync::mpsc::TryRecvError::Disconnected) => self.dir_rx = None,
        }
    }

    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, _ctx: Arc<osler_core::Ctx>) {
        self.poll_dir();
        if self.dir_rx.is_some() {
            ui.ctx().request_repaint();
        }
        ui.with_layout(column(lang), |ui| {
            ui.add(Label::new(i18n::t(lang, "instance.title")).font(TextRole::Title));
            ui.add_space(6.0);
            ui.add(
                Label::new(i18n::t(lang, "instance.subtitle"))
                    .font(TextRole::Subheadline)
                    .color(theme.muted()),
            );
            ui.add_space(20.0);

            let mut picked = None;
            self.step_bar(ui, lang, theme, &mut picked);
            if let Some(step) = picked {
                self.step = step;
                self.error = None;
            }
            ui.add_space(20.0);

            egui::ScrollArea::vertical()
                .auto_shrink([false, false])
                .show(ui, |ui| {
                    ui.with_layout(column(lang), |ui| match self.step {
                        2 => self.identity_step(ui, lang, theme),
                        other => self.pending_step(ui, lang, theme, other),
                    });
                });
        });
    }

    /// The five pills: a numbered circle and the step's name. The current one
    /// is outlined in the primary colour; every pill can be clicked, because
    /// four of the five steps are not built yet and hiding them would say
    /// nothing about what is missing.
    fn step_bar(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, picked: &mut Option<u8>) {
        let palette = theme.palette();
        let rtl = lang.rtl();
        let width = ui.available_width();
        let gap = 8.0;
        let pill_width = ((width - gap * 4.0) / 5.0).max(80.0);
        let (bar, _) = ui.allocate_exact_size(Vec2::new(width, 44.0), Sense::hover());
        let keys = [
            "instance.step.prereqs",
            "instance.step.identity",
            "instance.step.cloud",
            "instance.step.deploy",
            "instance.step.ready",
        ];
        for (index, key) in keys.iter().enumerate() {
            let number = (index + 1) as u8;
            let x = if rtl {
                bar.right() - (index as f32) * (pill_width + gap) - pill_width
            } else {
                bar.left() + (index as f32) * (pill_width + gap)
            };
            let rect = Rect::from_min_size(pos2(x, bar.top()), Vec2::new(pill_width, 44.0));
            let active = self.step == number;
            let fill = if active {
                palette.primary_dim
            } else {
                palette.surface
            };
            let stroke = if active {
                Stroke::new(1.0, palette.primary)
            } else {
                Stroke::new(1.0, palette.border)
            };
            ui.painter().rect(rect, metrics::RADIUS_SM, fill, stroke, StrokeKind::Inside);

            let circle = Rect::from_center_size(
                pos2(
                    if rtl {
                        rect.right() - 20.0
                    } else {
                        rect.left() + 20.0
                    },
                    rect.center().y,
                ),
                Vec2::splat(18.0),
            );
            let circle_fill = if self.step >= number {
                palette.primary
            } else {
                palette.border
            };
            ui.painter().circle_filled(circle.center(), 9.0, circle_fill);
            let digit = crate::text::galley(
                ui,
                number.to_string(),
                egui::FontId::proportional(11.0),
                palette.primary_foreground,
            );
            ui.painter().galley(
                circle.center() - digit.size() / 2.0,
                digit,
                palette.primary_foreground,
            );

            let text_x = if rtl {
                circle.left() - 8.0
            } else {
                circle.right() + 8.0
            };
            let galley = crate::text::galley(
                ui,
                i18n::t(lang, key).to_string(),
                egui::FontId::proportional(12.0),
                if active { theme.text() } else { theme.muted() },
            );
            let pos = if rtl {
                pos2(text_x - galley.size().x, rect.center().y - galley.size().y / 2.0)
            } else {
                pos2(text_x, rect.center().y - galley.size().y / 2.0)
            };
            ui.painter().galley(
                pos,
                galley,
                if active { theme.text() } else { theme.muted() },
            );

            let response = ui.interact(
                rect,
                ui.scope_id().with(("instance-step", index)),
                Sense::click(),
            );
            if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
                let ppp = ui.ctx().pixels_per_point();
                eprintln!(
                    "OSLER_RECT instance-step n={number} px={:.0},{:.0} ppp={ppp}",
                    rect.center().x * ppp,
                    rect.center().y * ppp
                );
            }
            if response.hovered() {
                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
            }
            if response.clicked() {
                *picked = Some(number);
            }
        }
    }

    /// A step that is not built yet says so, in place, and names the step.
    fn pending_step(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, step: u8) {
        card(ui, lang, theme, |ui| {
            let key = match step {
                1 => "instance.step.prereqs",
                3 => "instance.step.cloud",
                4 => "instance.step.deploy",
                _ => "instance.step.ready",
            };
            ui.add(Label::new(i18n::t(lang, key)).font(TextRole::Headline));
            ui.add_space(8.0);
            let text = match lang {
                Lang::En => "This step is not built yet. It is next after the identity step.",
                Lang::Ar => "هذه الخطوة لم تُبنَ بعد. تأتي بعد خطوة الهوية.",
            };
            ui.add(Label::new(text).text_size(13.0).color(theme.muted()));
        });
    }

    /// Step 2: the target folder, the site's identity, the engines, the theme
    /// and the language, the sample pack, and the two buttons that walk the
    /// wizard. Everything the later steps write comes from these fields.
    fn identity_step(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let palette = theme.palette();
        let mut open = self.open_select.clone();
        let mut next = false;
        let mut back = false;
        let mut filled: Option<String> = None;
        card(ui, lang, theme, |ui| {
            ui.add(
                Label::new(i18n::t(lang, "instance.identity.title")).font(TextRole::Headline),
            );
            ui.add_space(12.0);

            // Target directory: the field and the Browse button beside it.
            ui.add(
                Label::new(i18n::t(lang, "instance.targetDir"))
                    .text_size(13.0)
                    .color(theme.muted()),
            );
            ui.add_space(6.0);
            let browse_label = i18n::t(lang, "instance.browse");
            let browse_width = 96.0;
            let field_width = (ui.available_width() - browse_width - 8.0).max(120.0);
            row_ui(ui, lang, 34.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                ui.allocate_ui_with_layout(
                    Vec2::new(field_width, 34.0),
                    column(lang),
                    |ui| {
                        ui.set_min_width(field_width);
                        input_box(ui, theme, &mut self.target_dir, field_width);
                    },
                );
                ui.allocate_ui_with_layout(
                    Vec2::new(browse_width, 34.0),
                    column(lang),
                    |ui| {
                        ui.set_min_width(browse_width);
                        ui.add_space(1.0);
                        if crate::screens::configure::secondary_button_for(ui, theme, browse_label) {
                            self.ask_dir(lang);
                        }
                    },
                );
            });
            ui.add_space(4.0);
            ui.add(
                Label::new(i18n::t(lang, "instance.targetDirHint"))
                    .text_size(11.0)
                    .color(theme.dim()),
            );

            ui.add_space(14.0);
            let gap = 16.0;
            let cell = ((ui.available_width() - gap) / 2.0).max(80.0);
            // Six fields, two to a row, in the reference's order.
            for pair in 0..3 {
                row_ui(ui, lang, 52.0, |ui| {
                    ui.spacing_mut().item_spacing.x = gap;
                    let keys: [(&str, usize); 2] = match pair {
                        0 => [("instance.siteName", 0), ("instance.shortName", 1)],
                        1 => [("instance.tagline", 2), ("instance.organisation", 3)],
                        _ => [("instance.supportEmail", 4), ("instance.siteUrl", 5)],
                    };
                    for (key, slot) in keys {
                        ui.allocate_ui_with_layout(
                            Vec2::new(cell, 52.0),
                            column(lang),
                            |ui| {
                                ui.set_min_width(cell);
                                cell_label(ui, lang, theme, key);
                                let value = match slot {
                                    0 => &mut self.site_name,
                                    1 => &mut self.short_name,
                                    2 => &mut self.tagline,
                                    3 => &mut self.organisation,
                                    4 => &mut self.support_email,
                                    _ => &mut self.site_url,
                                };
                                let before = value.clone();
                                input_box(ui, theme, value, cell);
                                // The reference fills the short name from the
                                // site name the first time, and never again.
                                if slot == 0 && *value != before {
                                    filled = Some(value.chars().take(4).collect::<String>().to_uppercase());
                                }
                            },
                        );
                    }
                });
                ui.add_space(10.0);
            }

            ui.add(
                Label::new(format!(
                    "{} · {}",
                    i18n::t(lang, "instance.githubRepo"),
                    i18n::t(lang, "instance.optional")
                ))
                .text_size(13.0)
                .color(theme.muted()),
            );
            ui.add_space(6.0);
            let width = ui.available_width();
            input_box(ui, theme, &mut self.github_repo, width);
            ui.add_space(4.0);
            ui.add(
                Label::new(i18n::t(lang, "instance.githubRepoHint"))
                    .text_size(11.0)
                    .color(theme.dim()),
            );

            ui.add_space(14.0);
            ui.add(
                Label::new(i18n::t(lang, "instance.engines"))
                    .text_size(13.0)
                    .color(theme.muted()),
            );
            ui.add_space(4.0);
            ui.add(
                Label::new(i18n::t(lang, "instance.enginesHint"))
                    .text_size(11.0)
                    .color(theme.dim()),
            );
            ui.add_space(8.0);
            for chunk in 0..3 {
                row_ui(ui, lang, 66.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 12.0;
                    let tile = ((ui.available_width() - 24.0) / 3.0).max(90.0);
                    for column_index in 0..3 {
                        let index = chunk * 3 + column_index;
                        if index >= ENGINES.len() {
                            continue;
                        }
                        ui.allocate_ui_with_layout(
                            Vec2::new(tile, 66.0),
                            column(lang),
                            |ui| {
                                ui.set_min_width(tile);
                                let on = self.engines[index];
                                let (rect, response) = ui.allocate_exact_size(
                                    Vec2::new(tile, 66.0),
                                    Sense::click(),
                                );
                                ui.painter().rect(
                                    rect,
                                    metrics::RADIUS,
                                    if on { palette.primary_dim } else { palette.surface },
                                    Stroke::new(
                                        if on { 2.0 } else { 1.0 },
                                        if on { palette.primary } else { palette.border },
                                    ),
                                    StrokeKind::Inside,
                                );
                                let name = crate::text::galley(
                                    ui,
                                    format!(
                                        "{} {}",
                                        if on { "✓" } else { "○" },
                                        ENGINES[index].1
                                    ),
                                    egui::FontId::proportional(13.0),
                                    theme.text(),
                                );
                                ui.painter().galley(
                                    pos2(
                                        if lang.rtl() {
                                            rect.right() - 8.0 - name.size().x
                                        } else {
                                            rect.left() + 8.0
                                        },
                                        rect.top() + 8.0,
                                    ),
                                    name,
                                    theme.text(),
                                );
                                let desc = crate::text::galley_wrapped(
                                    ui,
                                    i18n::t(
                                        lang,
                                        &format!("instance.engineDesc.{}", ENGINES[index].0),
                                    )
                                    .to_string(),
                                    egui::FontId::proportional(10.0),
                                    theme.muted(),
                                    tile - 16.0,
                                );
                                let desc_x = if lang.rtl() {
                                    rect.right() - 8.0 - desc.size().x
                                } else {
                                    rect.left() + 8.0
                                };
                                ui.painter().galley(
                                    pos2(desc_x, rect.top() + 28.0),
                                    desc,
                                    theme.muted(),
                                );
                                if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
                                    let ppp = ui.ctx().pixels_per_point();
                                    eprintln!(
                                        "OSLER_RECT engine-tile id={} px={:.0},{:.0} ppp={ppp}",
                                        ENGINES[index].0,
                                        rect.center().x * ppp,
                                        rect.center().y * ppp
                                    );
                                }
                                if response.hovered() {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                }
                                if response.clicked() {
                                    self.engines[index] = !self.engines[index];
                                }
                            },
                        );
                    }
                });
                ui.add_space(8.0);
            }

            ui.add_space(6.0);
            row_ui(ui, lang, 58.0, |ui| {
                ui.spacing_mut().item_spacing.x = gap;
                ui.allocate_ui_with_layout(Vec2::new(cell, 58.0), column(lang), |ui| {
                    ui.set_min_width(cell);
                    cell_label(ui, lang, theme, "instance.theme");
                    let presets: Vec<(&str, &str)> = THEME_PRESETS.to_vec();
                    select(ui, lang, theme, "gen-theme", &mut open, &mut self.theme, &presets);
                });
                ui.allocate_ui_with_layout(Vec2::new(cell, 58.0), column(lang), |ui| {
                    ui.set_min_width(cell);
                    cell_label(ui, lang, theme, "instance.language");
                    select(
                        ui,
                        lang,
                        theme,
                        "gen-lang",
                        &mut open,
                        &mut self.default_lang,
                        &[("en", "English"), ("ar", "العربية")],
                    );
                });
            });

            ui.add_space(10.0);
            row_ui(ui, lang, 24.0, |ui| {
                if crate::screens::configure::check_row(
                    ui,
                    theme,
                    &mut self.include_sample,
                    i18n::t(lang, "instance.includeSample"),
                ) {
                    // the toggle already flipped inside
                }
            });
            ui.add_space(6.0);
            ui.add(
                Label::new(i18n::t(lang, "instance.contentNote"))
                    .text_size(11.0)
                    .color(theme.dim()),
            );

            if let Some(key) = self.error {
                ui.add_space(8.0);
                ui.add(
                    Label::new(i18n::t(lang, key))
                        .text_size(12.0)
                        .color(palette.danger),
                );
            }

            ui.add_space(16.0);
            row_ui(ui, lang, 36.0, |ui| {
                ui.with_layout(
                    if lang.rtl() {
                        egui::Layout::right_to_left(egui::Align::Center)
                    } else {
                        egui::Layout::left_to_right(egui::Align::Center)
                    },
                    |ui| {
                        if crate::screens::content::primary_button_for(
                            ui,
                            theme,
                            i18n::t(lang, "common.next"),
                        ) {
                            next = true;
                        }
                        ui.add_space(8.0);
                        if crate::screens::configure::secondary_button_for(
                            ui,
                            theme,
                            i18n::t(lang, "common.prev"),
                        ) {
                            back = true;
                        }
                    },
                );
            });
        });
        self.open_select = open;
        if let Some(short) = filled {
            if self.short_name.is_empty() {
                self.short_name = short;
            }
        }
        if back {
            self.step = 1;
            self.error = None;
        }
        if next {
            // The reference's three refusals, in its order.
            if self.target_dir.trim().is_empty() {
                self.error = Some("instance.err.noDir");
            } else if self.site_name.trim().is_empty() {
                self.error = Some("instance.err.noName");
            } else if !self.engines.iter().any(|on| *on) {
                self.error = Some("instance.err.noEngines");
            } else {
                self.error = None;
                self.step = 3;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::slugify;

    #[test]
    fn the_slug_is_the_reference_slug() {
        assert_eq!(slugify("My Medical School"), "my-medical-school");
        assert_eq!(slugify("  --Osler!!  "), "osler");
        assert_eq!(slugify(""), "my-school");
        assert_eq!(slugify("كلية"), "my-school");
        assert_eq!(
            slugify(&"a".repeat(60)),
            "a".repeat(30),
            "thirty characters, then it stops"
        );
    }
}
