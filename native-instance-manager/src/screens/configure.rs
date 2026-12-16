// screens/configure.rs — Configure: the two-tab wrapper, and App settings.
//
// The Tauri window's Configure screen is a wrapper around two older views: the
// osler.config.json editor, which has its own inner bar of seven tabs, and App
// settings (language, theme, project root). This file builds the wrapper and
// the settings tab. The config editor is the next build; until it lands its tab
// says so in one line instead of showing an empty page.
//
// The tab bar is hand-painted from the stylesheet's `.tabbar` / `.tabbar-item`
// rules, because it is the second place a tab row appears and the first one
// that is not the sidebar: it has to carry Arabic and Latin labels through the
// same reordering every other line in this window goes through.

use std::path::PathBuf;
use std::sync::Arc;

use egui::{pos2, Rect, Sense, Stroke, StrokeKind, Vec2};
use fastframe_ui::{Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::{column, row, row_ui};
use crate::theme::Theme;
use crate::tokens::metrics;

/// The stylesheet's own numbers, in the order they appear down the page.
mod rhythm {
    /// `.view-header` to the tab bar: the header's own bottom margin.
    pub const HEADER_TO_TABS: f32 = 14.0;
    /// `.tabbar { padding: 0.25rem; gap: 0.25rem; margin-block: 0 1rem }`
    pub const TABS_PAD: f32 = 4.0;
    pub const TABS_GAP: f32 = 4.0;
    pub const TABS_TO_CARD: f32 = 16.0;
    /// `.card { padding-block: 1rem; padding-inline: 1.125rem }`
    pub const CARD_PAD: i8 = 16;
    pub const CARD_PAD_X: i8 = 18;
    pub const CARD_GAP: f32 = 16.0;
    /// `.label { font-size: 0.8125rem; margin-bottom: 0.375rem }`
    pub const LABEL_TO_BODY: f32 = 6.0;
    pub const BODY_TO_CONTROLS: f32 = 12.0;
    /// `.grid { gap: 0.75rem }`
    pub const GRID_GAP: f32 = 12.0;
    /// The language cards are capped: `maxWidth: "480px"`.
    pub const LANG_GRID_MAX: f32 = 480.0;
    pub const LANG_CARD_PAD: f32 = 12.0;
    pub const MARK: f32 = 36.0;
    /// `.grid-2` above the project's git facts.
    pub const META_TO_GRID: f32 = 8.0;
}

/// The two tabs, in the order the Tauri view lists them.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Tab {
    Config,
    Settings,
}

impl Tab {
    const ORDER: [Tab; 2] = [Tab::Config, Tab::Settings];

    fn label_key(self) -> &'static str {
        match self {
            Tab::Config => "configure.tab.config",
            Tab::Settings => "configure.tab.settings",
        }
    }
}

/// What a control asked the window to do. The screen does not own the window's
/// language, theme or project root, so it hands the request back.
pub enum Change {
    Lang(Lang),
    Theme(Theme),
    /// Open the folder dialog for a new project root.
    PickRoot,
}

pub struct Configure {
    tab: Tab,
    pub change: Option<Change>,
}

impl Default for Configure {
    fn default() -> Self {
        Self {
            // The Tauri view opens on the config editor, so this one does too;
            // that tab is a single honest line until the editor lands.
            tab: Tab::Config,
            change: None,
        }
    }
}

impl Configure {
    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<osler_core::Ctx>) {
        ui.with_layout(column(lang), |ui| {
            header(ui, lang, theme);
            ui.add_space(rhythm::HEADER_TO_TABS);

            let mut picked = None;
            tabbar(ui, lang, theme, self.tab, &mut picked);
            if let Some(tab) = picked {
                self.tab = tab;
            }

            ui.add_space(rhythm::TABS_TO_CARD);
            match self.tab {
                Tab::Config => config_pending(ui, lang, theme),
                Tab::Settings => self.settings_tab(ui, lang, theme, &ctx),
            }
        });
    }

    /// App settings: the three cards this cut builds, in the Tauri order.
    fn settings_tab(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: &osler_core::Ctx) {
        let root = ctx.root();
        let facts = root.as_ref().map(|root| git_facts(root));

        card(ui, lang, theme, |ui| {
            section_label(ui, lang, theme, "settings.section.language");
            body(ui, lang, theme, i18n::t(lang, "settings.language.uiLangDesc"));
            ui.add_space(rhythm::BODY_TO_CONTROLS);
            if let Some(change) = language_grid(ui, lang, theme) {
                self.change = Some(change);
            }
            ui.add_space(rhythm::BODY_TO_CONTROLS);
            note(ui, lang, theme, i18n::t(lang, "settings.language.rtlNote"));
        });

        ui.add_space(rhythm::CARD_GAP);
        card(ui, lang, theme, |ui| {
            section_label(ui, lang, theme, "settings.section.theme");
            ui.add_space(rhythm::LABEL_TO_BODY);
            let mut picked = None;
            row_ui(ui, lang, 36.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                for (theme_option, key) in [
                    (Theme::Dark, "settings.theme.dark"),
                    (Theme::Light, "settings.theme.light"),
                ] {
                    let label = i18n::t(lang, key);
                    let clicked = if theme == theme_option {
                        crate::screens::content::primary_button_for(ui, theme, label)
                    } else {
                        secondary_button_for(ui, theme, label)
                    };
                    if clicked {
                        picked = Some(theme_option);
                    }
                }
            });
            if let Some(theme_option) = picked {
                if theme_option != theme {
                    self.change = Some(Change::Theme(theme_option));
                }
            }
        });

        ui.add_space(rhythm::CARD_GAP);
        card(ui, lang, theme, |ui| {
            section_label(ui, lang, theme, "settings.section.project");
            let mut asked = false;
            // The reference's row is `flex` with the path block at `flex: 1`, so
            // the path holds the start of the line and the button sits at the
            // far end of it.
            let row_height = 36.0;
            let (row_rect, _) = ui.allocate_exact_size(
                Vec2::new(ui.available_width(), row_height),
                Sense::hover(),
            );
            let label = i18n::t(lang, "settings.project.change");
            let button_galley = crate::text::galley(
                ui,
                label.to_string(),
                egui::FontId::proportional(12.0),
                theme.text(),
            );
            let button_width = button_galley.size().x + 20.0;
            let button_height = button_galley.size().y + 10.0;
            let button_rect = Rect::from_min_size(
                pos2(
                    if lang.rtl() {
                        row_rect.left()
                    } else {
                        row_rect.right() - button_width
                    },
                    row_rect.center().y - button_height / 2.0,
                ),
                Vec2::new(button_width, button_height),
            );
            let response = ui.interact(
                button_rect,
                ui.scope_id().with("configure-pick-root"),
                Sense::click(),
            );
            let palette = theme.palette();
            let fill = if response.hovered() {
                palette.surface_3
            } else {
                palette.surface_2
            };
            ui.painter().rect(
                button_rect,
                metrics::RADIUS_SM,
                fill,
                Stroke::new(1.0, palette.border_strong),
                StrokeKind::Inside,
            );
            ui.painter().galley(
                button_rect.center() - button_galley.size() / 2.0,
                button_galley,
                theme.text(),
            );
            if response.clicked() {
                asked = true;
            }

            // The path reads left to right whatever the window's language.
            let text = match &root {
                Some(root) => root.to_string_lossy().to_string(),
                None => "—".to_string(),
            };
            let path = mono(ui, text, 13.0, theme.text());
            let pos = if lang.rtl() {
                pos2(row_rect.right() - path.size().x, row_rect.center().y - path.size().y / 2.0)
            } else {
                pos2(row_rect.left(), row_rect.center().y - path.size().y / 2.0)
            };
            ui.painter().galley(pos, path, theme.text());
            if asked {
                self.change = Some(Change::PickRoot);
            }

            if let Some((remote, branch)) = facts {
                ui.add_space(rhythm::META_TO_GRID);
                meta_grid(ui, lang, theme, &remote, &branch);
            }
        });
    }
}

fn header(ui: &mut egui::Ui, lang: Lang, theme: Theme) {
    ui.add(Label::new(i18n::t(lang, "configure.title")).font(TextRole::Title));
    ui.add_space(6.0);
    ui.add(
        Label::new(i18n::t(lang, "configure.subtitle"))
            .font(TextRole::Subheadline)
            .color(theme.muted()),
    );
}

/// `.tabbar` plus its items: a rounded strip on --surface-2, each item 8/14
/// padding at 13px, the active one filled with the primary colour.
fn tabbar(ui: &mut egui::Ui, lang: Lang, theme: Theme, active: Tab, picked: &mut Option<Tab>) {
    let palette = theme.palette();
    let font = egui::FontId::proportional(13.0);
    let items: Vec<(&'static str, f32)> = Tab::ORDER
        .iter()
        .map(|tab| {
            let galley = crate::text::galley(
                ui,
                i18n::t(lang, tab.label_key()).to_string(),
                font.clone(),
                palette.text,
            );
            (i18n::t(lang, tab.label_key()), galley.size().x + 28.0)
        })
        .collect();
    let item_height = ui
        .painter()
        .layout_no_wrap("ا".to_string(), font.clone(), palette.text)
        .size()
        .y
        + 16.0;
    // `.tabbar` is a block, so the strip spans the content width and the items
    // sit together at the start of the line, the right in Arabic.
    let width = ui.available_width();
    let (bar, _) = ui.allocate_exact_size(
        Vec2::new(width, item_height + rhythm::TABS_PAD * 2.0),
        Sense::hover(),
    );
    ui.painter().rect(
        bar,
        metrics::RADIUS,
        palette.surface_2,
        Stroke::new(1.0, theme.border()),
        StrokeKind::Inside,
    );

    let rtl = lang.rtl();
    let mut x = if rtl {
        bar.right() - rhythm::TABS_PAD
    } else {
        bar.left() + rhythm::TABS_PAD
    };
    for (index, (text, item_width)) in items.iter().enumerate() {
        let rect = Rect::from_min_size(
            pos2(
                if rtl { x - item_width } else { x },
                bar.top() + rhythm::TABS_PAD,
            ),
            Vec2::new(*item_width, item_height),
        );
        let response = ui.interact(rect, ui.scope_id().with(("configure-tab", index)), Sense::click());
        let is_active = Tab::ORDER[index] == active;
        let color = if is_active {
            palette.primary_foreground
        } else if response.hovered() {
            theme.text()
        } else {
            theme.muted()
        };
        if is_active {
            ui.painter().rect(
                rect,
                metrics::RADIUS_SM,
                palette.primary,
                Stroke::new(1.0, palette.primary),
                StrokeKind::Inside,
            );
        } else if response.hovered() {
            ui.painter().rect_filled(rect, metrics::RADIUS_SM, theme.surface());
        }
        let galley = crate::text::galley(ui, (*text).to_string(), font.clone(), color);
        ui.painter()
            .galley(rect.center() - galley.size() / 2.0, galley, color);
        if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
            let ppp = ui.ctx().pixels_per_point();
            eprintln!(
                "OSLER_RECT tab label={:?} px={:.0},{:.0} ppp={ppp}",
                text,
                rect.center().x * ppp,
                rect.center().y * ppp,
            );
        }
        if response.clicked() {
            *picked = Some(Tab::ORDER[index]);
        }
        x = if rtl {
            x - item_width - rhythm::TABS_GAP
        } else {
            x + item_width + rhythm::TABS_GAP
        };
    }
}

/// The config editor's tab, before it exists. One line, no invented controls.
fn config_pending(ui: &mut egui::Ui, lang: Lang, theme: Theme) {
    card(ui, lang, theme, |ui| {
        ui.add(
            Label::new(i18n::t(lang, "configure.configPending"))
                .font(TextRole::Subheadline)
                .color(theme.muted()),
        );
    });
}

/// The language card's two options: `grid grid-2` capped at 480px, each a card
/// with a 36px mark and two lines, the current one outlined in the primary.
fn language_grid(ui: &mut egui::Ui, lang: Lang, theme: Theme) -> Option<Change> {
    let palette = theme.palette();
    let grid_width = ui.available_width().min(rhythm::LANG_GRID_MAX);
    let option_width = (grid_width - rhythm::GRID_GAP) / 2.0;
    let line_one = 14.0;
    let line_two = 12.0;
    let height = (rhythm::MARK.max(line_one + line_two + 6.0)) + rhythm::LANG_CARD_PAD * 2.0;

    let mut picked = None;
    row_ui(ui, lang, height, |ui| {
        ui.spacing_mut().item_spacing.x = rhythm::GRID_GAP;
        for (option, key, mark) in [
            (Lang::En, "settings.language.enName", "EN"),
            (Lang::Ar, "settings.language.arName", "ع"),
        ] {
            let active = lang == option;
            let (rect, response) =
                ui.allocate_exact_size(Vec2::new(option_width, height), Sense::click());
            let fill = if active { palette.primary_dim } else { theme.surface() };
            let stroke = if active {
                Stroke::new(2.0, palette.primary)
            } else {
                Stroke::new(1.0, theme.border())
            };
            ui.painter()
                .rect(rect, metrics::RADIUS_LG, fill, stroke, StrokeKind::Inside);

            let pad = rhythm::LANG_CARD_PAD;
            let mark_rect = Rect::from_min_size(
                pos2(
                    if lang.rtl() {
                        rect.right() - pad - rhythm::MARK
                    } else {
                        rect.left() + pad
                    },
                    rect.center().y - rhythm::MARK / 2.0,
                ),
                Vec2::splat(rhythm::MARK),
            );
            let mark_fill = if active { palette.primary } else { palette.surface_2 };
            let mark_color = if active {
                palette.primary_foreground
            } else {
                theme.muted()
            };
            ui.painter().rect(
                mark_rect,
                metrics::RADIUS,
                mark_fill,
                Stroke::new(1.0, palette.primary.gamma_multiply(0.3)),
                StrokeKind::Inside,
            );
            let glyph = crate::text::galley(
                ui,
                mark.to_string(),
                egui::FontId::proportional(14.0),
                mark_color,
            );
            ui.painter()
                .galley(mark_rect.center() - glyph.size() / 2.0, glyph, mark_color);

            // The two lines start where the row starts, past the mark.
            let text_left = if lang.rtl() {
                rect.left() + pad
            } else {
                rect.left() + pad + rhythm::MARK + 12.0
            };
            let text_width = if lang.rtl() {
                rect.width() - pad * 2.0 - rhythm::MARK - 12.0
            } else {
                rect.width() - pad * 2.0 - rhythm::MARK - 12.0
            };
            let name = crate::text::galley(
                ui,
                i18n::t(lang, key).to_string(),
                egui::FontId::proportional(line_one),
                theme.text(),
            );
            let sub = crate::text::galley(
                ui,
                format!("{} · {}", if option == Lang::Ar { "العربية" } else { "English" },
                    if option == Lang::Ar { "RTL" } else { "LTR" }),
                egui::FontId::proportional(line_two),
                theme.muted(),
            );
            let name_x = if lang.rtl() {
                text_left + text_width - name.size().x
            } else {
                text_left
            };
            let sub_x = if lang.rtl() {
                text_left + text_width - sub.size().x
            } else {
                text_left
            };
            ui.painter().galley(
                pos2(name_x, rect.center().y - name.size().y - 2.0),
                name,
                theme.text(),
            );
            ui.painter().galley(
                pos2(sub_x, rect.center().y + 2.0),
                sub,
                theme.muted(),
            );
            if response.clicked() && !active {
                picked = Some(Change::Lang(option));
            }
        }
    });
    picked
}

/// `.card`: the surface, a hairline border, and the stylesheet's padding.
fn card<R>(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    add: impl FnOnce(&mut egui::Ui) -> R,
) -> R {
    egui::Frame::NONE
        .fill(theme.surface())
        .stroke(Stroke::new(1.0, theme.border()))
        .corner_radius(metrics::RADIUS_LG)
        .inner_margin(egui::Margin::symmetric(rhythm::CARD_PAD_X, rhythm::CARD_PAD))
        .show(ui, |ui| {
            ui.set_width(ui.available_width() - 2.0);
            ui.with_layout(column(lang), add).inner
        })
        .inner
}

/// `.label`: 13px, 600, muted, and the body sits 6px under it.
fn section_label(ui: &mut egui::Ui, lang: Lang, theme: Theme, key: &str) {
    ui.add(
        Label::new(i18n::t(lang, key))
            .font(TextRole::Headline)
            .color(theme.muted()),
    );
    ui.add_space(rhythm::LABEL_TO_BODY);
}

/// Body copy inside a card: 14px, --text.
fn body(ui: &mut egui::Ui, _lang: Lang, theme: Theme, text: &str) {
    ui.add(Label::new(text).text_size(14.0).color(theme.text()));
}

/// The note strip inside the language card: --surface-2, 12px, muted.
fn note(ui: &mut egui::Ui, _lang: Lang, theme: Theme, text: &str) {
    let palette = theme.palette();
    egui::Frame::NONE
        .fill(palette.surface_2)
        .corner_radius(metrics::RADIUS_SM)
        .inner_margin(egui::Margin::symmetric(12, 12))
        .show(ui, |ui| {
            ui.set_width(ui.available_width() - 2.0);
            ui.add(
                Label::new(format!("ℹ {text}"))
                    .text_size(12.0)
                    .color(theme.muted()),
            );
        });
}

/// `.btn` without `btn-primary`: 13px, 8/14 padding, --surface-2, strong border.
fn secondary_button_for(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    let palette = theme.palette();
    let galley = crate::text::galley(
        ui,
        label.to_string(),
        egui::FontId::proportional(13.0),
        theme.text(),
    );
    let size = Vec2::new(galley.size().x + 28.0, galley.size().y + 16.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::click());
    let fill = if response.hovered() {
        palette.surface_3
    } else {
        palette.surface_2
    };
    ui.painter().rect(
        rect,
        metrics::RADIUS,
        fill,
        Stroke::new(1.0, palette.border_strong),
        StrokeKind::Inside,
    );
    ui.painter()
        .galley(rect.center() - galley.size() / 2.0, galley, theme.text());
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        eprintln!(
            "OSLER_RECT secondary button label={label:?} px={:.0},{:.0} size={:.0}x{:.0} ppp={ppp}",
            rect.center().x * ppp,
            rect.center().y * ppp,
            rect.width() * ppp,
            rect.height() * ppp,
        );
    }
    response.clicked()
}

/// The project's git remote and branch, read from the folder itself.
fn git_facts(root: &PathBuf) -> (String, String) {
    let config = std::fs::read_to_string(root.join(".git").join("config")).unwrap_or_default();
    let remote = config
        .lines()
        .map(str::trim)
        .skip_while(|line| !line.starts_with("[remote \"origin\"]"))
        .skip(1)
        .take_while(|line| !line.starts_with('['))
        .find_map(|line| line.strip_prefix("url = ").map(|url| url.trim().to_string()))
        .unwrap_or_default();
    let head = std::fs::read_to_string(root.join(".git").join("HEAD")).unwrap_or_default();
    let branch = head
        .trim()
        .strip_prefix("ref: refs/heads/")
        .unwrap_or_default()
        .to_string();
    (remote, branch)
}

/// `grid grid-2`: the git remote and branch, each a small caption over a
/// monospace value.
fn meta_grid(ui: &mut egui::Ui, lang: Lang, theme: Theme, remote: &str, branch: &str) {
    let width = ui.available_width();
    let column_width = (width - rhythm::GRID_GAP) / 2.0;
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, 34.0), Sense::hover());
    let painter = ui.painter();
    for (index, (key, value)) in [
        ("settings.project.gitRemote", remote),
        ("settings.project.gitBranch", branch),
    ]
    .iter()
    .enumerate()
    {
        let left = if lang.rtl() {
            rect.right() - index as f32 * (column_width + rhythm::GRID_GAP) - column_width
        } else {
            rect.left() + index as f32 * (column_width + rhythm::GRID_GAP)
        };
        let caption = crate::text::galley(
            ui,
            i18n::t(lang, key).to_string(),
            egui::FontId::proportional(11.0),
            theme.dim(),
        );
        let shown = if value.is_empty() { "—".to_string() } else { value.to_string() };
        let text = mono(ui, shown, 13.0, theme.text());
        let x = if lang.rtl() {
            left + column_width - caption.size().x
        } else {
            left
        };
        let text_x = if lang.rtl() {
            left + column_width - text.size().x
        } else {
            left
        };
        painter.galley(pos2(x, rect.top()), caption, theme.dim());
        painter.galley(pos2(text_x, rect.top() + 16.0), text, theme.text());
    }
    let _ = row(lang);
}

fn mono(ui: &egui::Ui, text: String, size: f32, color: egui::Color32) -> Arc<egui::Galley> {
    crate::text::galley(ui, text, egui::FontId::monospace(size), color)
}
