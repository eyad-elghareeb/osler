// screens/admin.rs — the instance's admin console, opened in the browser.
//
// The console is the platform's control surface: content studio, review queue,
// users, tickets, analytics and audit. It is served by the instance, not by this
// app, so this screen does one thing: it takes the instance's web address and
// opens it, or opens one section of it directly. Nothing here reads or writes
// the instance, and nothing here holds a password or a session.
//
// The address is remembered per machine, not per repository: it is a fact about
// this installation, which is what the Tauri view keeps in localStorage. Here it
// is a small JSON file in the app's config folder, beside the instance list.
//
// What is not here yet: nothing. The Tauri view opens the console in a second
// webview; the browser is the same thing without the second window, and the
// separation the Tauri window gets from capabilities is a property of the
// browser by default.

use std::sync::Arc;

use egui::{Sense, Vec2};
use fastframe_ui::{Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::row_ui;
use crate::theme::Theme;
use crate::tokens::metrics;

/// `.view-header` to the first card, and the gap between the two cards.
mod rhythm {
    pub const HEADER_TO_CARD: f32 = 20.0;
    pub const CARD_GAP: f32 = 16.0;
    pub const CARD_PAD: i8 = 20; // the admin view's cards are `padding: 1.25rem`
    pub const FIELD_TO_BUTTON: f32 = 12.0; // `.btn { margin-top: 0.75rem }`
    pub const BUTTON_TO_NOTE: f32 = 12.0;
}

/// The sections the console serves, in the order the Tauri view lists them.
const LINKS: [(&str, &str); 7] = [
    ("/admin/content", "admin.link.content"),
    ("/admin/review", "admin.link.review"),
    ("/admin/users", "admin.link.users"),
    ("/admin/tickets", "admin.link.tickets"),
    ("/admin/analytics", "admin.link.analytics"),
    ("/admin/audit", "admin.link.audit"),
    ("/admin/settings", "admin.link.settings"),
];

/// Where the remembered address lives, inside the app's config folder.
const REMEMBERED: &str = "admin-console.json";

pub struct Admin {
    base: String,
    loaded: bool,
    /// A toast for the window to show: the sentence, and whether it is a
    /// failure. The window owns the toast layer, so the screen hands it over.
    pub toast: Option<(String, bool)>,
}

impl Default for Admin {
    fn default() -> Self {
        Self {
            base: String::new(),
            loaded: false,
            toast: None,
        }
    }
}

impl Admin {
    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<osler_core::Ctx>) {
        if !self.loaded {
            self.base = initial_base(&ctx);
            self.loaded = true;
        }
        let rtl = lang.rtl();
        ui.with_layout(crate::screens::column(lang), |ui| {
            header(ui, lang, theme, rtl);
            ui.add_space(rhythm::HEADER_TO_CARD);

            if ctx.root().is_none() {
                empty_state(ui, lang, theme);
                return;
            }

            let mut open_console = false;
            let mut open_section: Option<&'static str> = None;

            card(ui, lang, theme, |ui| {
                ui.add(Label::new(i18n::t(lang, "admin.urlLabel")).font(TextRole::Headline));
                ui.add_space(6.0);
                // `.input`: 8/12 padding on --surface-2, strong border, 13px.
                let width = ui.available_width();
                egui::Frame::NONE
                    .fill(theme.palette().surface_2)
                    .stroke(egui::Stroke::new(1.0, theme.palette().border_strong))
                    .corner_radius(metrics::RADIUS)
                    .inner_margin(egui::Margin::symmetric(12, 6))
                    .show(ui, |ui| {
                        ui.add_sized(
                            [width - 26.0, 20.0],
                            egui::TextEdit::singleline(&mut self.base)
                                .hint_text("https://my-school.pages.dev")
                                .frame(egui::Frame::NONE)
                                .text_color(theme.text())
                                .font(egui::FontId::proportional(13.0)),
                        );
                    });
                ui.add_space(4.0);
                // `.hint`: 11px, --text-dim.
                ui.add(
                    Label::new(i18n::t(lang, "admin.urlHint"))
                        .font(TextRole::Subheadline)
                        .text_size(11.0)
                        .color(theme.dim()),
                );
                ui.add_space(rhythm::FIELD_TO_BUTTON);
                if crate::screens::content::primary_button_for(
                    ui,
                    theme,
                    i18n::t(lang, "admin.open"),
                ) {
                    open_console = true;
                }
                ui.add_space(rhythm::BUTTON_TO_NOTE);
                ui.add(
                    Label::new(i18n::t(lang, "admin.signIn"))
                        .font(TextRole::Subheadline)
                        .text_size(12.0)
                        .color(theme.muted()),
                );
            });

            ui.add_space(rhythm::CARD_GAP);

            card(ui, lang, theme, |ui| {
                ui.add(Label::new(i18n::t(lang, "admin.links")).font(TextRole::Headline));
                ui.add_space(8.0);
                // `flex-wrap: wrap`, with a 0.5rem gap, in the language's
                // direction: the first section sits at the start of the line.
                let mut lines: Vec<Vec<usize>> = vec![Vec::new()];
                let mut used = 0.0_f32;
                let avail = ui.available_width();
                for (index, (_, key)) in LINKS.iter().enumerate() {
                    let galley = crate::text::galley(ui, 
                        i18n::t(lang, key).to_string(),
                        egui::FontId::proportional(12.0),
                        theme.text(),
                    );
                    let width = galley.size().x + 20.0;
                    let last = lines.last_mut().expect("one line to start with");
                    if !last.is_empty() && used + width > avail {
                        lines.push(vec![index]);
                        used = width + 8.0;
                    } else {
                        used += width + 8.0;
                        last.push(index);
                    }
                }
                for line in lines {
                    row_ui(ui, lang, 26.0, |ui| {
                        for index in line {
                            let (path, key) = LINKS[index];
                            if crate::screens::content::button_for(ui, theme, i18n::t(lang, key)) {
                                open_section = Some(path);
                            }
                            ui.add_space(8.0);
                        }
                    });
                }
            });

            if let Some(path) = open_section {
                self.open(&ctx, lang, Some(path));
            } else if open_console {
                self.open(&ctx, lang, None);
            }
        });
    }

    /// Open the console, or one section of it, at whatever address the field
    /// holds. An empty field is the one thing the Tauri view refuses too, and
    /// it says why rather than doing nothing.
    fn open(&mut self, ctx: &osler_core::Ctx, lang: Lang, path: Option<&str>) {
        let base = self.base.trim().to_string();
        if base.is_empty() {
            self.toast = Some((i18n::t(lang, "admin.missingUrl").to_string(), true));
            return;
        }
        let url = match path {
            Some(path) => format!("{}{}", base.trim_end_matches('/'), path),
            None => base.clone(),
        };
        match ctx.platform().open_url(&url) {
            Ok(()) => {
                remember(ctx, &base);
                self.toast = Some((i18n::t(lang, "admin.opened").to_string(), false));
            }
            Err(error) => {
                self.toast = Some((
                    i18n::t_args(lang, "admin.openFailed", &[("msg", &error)]),
                    true,
                ));
            }
        }
    }
}

/// `site.url` from the instance's own config is the address it was generated
/// with. An instance that has not published a custom domain has none, so an
/// empty value falls back to the address typed on this machine last time.
fn initial_base(ctx: &osler_core::Ctx) -> String {
    if let Some(saved) = stored(ctx).or_else(|| crate::settings::remembered_text(ctx, "adminConsoleBase")) {
        return saved;
    }
    if let Some(root) = ctx.root() {
        let config = root.join("public").join("osler.config.json");
        if let Ok(text) = std::fs::read_to_string(&config) {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(url) = value
                    .get("site")
                    .and_then(|site| site.get("url"))
                    .and_then(|url| url.as_str())
                {
                    let url = url.trim();
                    if !url.is_empty() {
                        return url.to_string();
                    }
                }
            }
        }
    }
    String::new()
}

fn stored(ctx: &osler_core::Ctx) -> Option<String> {
    let path = ctx.platform().config_dir().join(REMEMBERED);
    let text = std::fs::read_to_string(path).ok()?;
    let value = serde_json::from_str::<serde_json::Value>(&text).ok()?;
    value
        .get("base")
        .and_then(|base| base.as_str())
        .map(str::to_string)
}

/// Keep the address on this machine. A failure to write it costs a retyped
/// address next time, which is not worth a toast over the console opening.
fn remember(ctx: &osler_core::Ctx, base: &str) {
    let dir = ctx.platform().config_dir();
    let _ = std::fs::create_dir_all(&dir);
    let body = serde_json::json!({ "base": base }).to_string();
    let _ = std::fs::write(dir.join(REMEMBERED), body);
}

fn card<R>(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    add: impl FnOnce(&mut egui::Ui) -> R,
) -> R {
    egui::Frame::NONE
        .fill(theme.surface())
        .stroke(egui::Stroke::new(1.0, theme.border()))
        .corner_radius(metrics::RADIUS_LG)
        .inner_margin(egui::Margin::symmetric(
            rhythm::CARD_PAD,
            rhythm::CARD_PAD,
        ))
        .show(ui, |ui| {
            ui.set_width(ui.available_width() - 2.0);
            ui.with_layout(crate::screens::column(lang), add).inner
        })
        .inner
}

/// `.empty-state`: centred, 3rem of air above and below, a 1rem/600 title and
/// 0.8125rem of explanation under it.
fn empty_state(ui: &mut egui::Ui, lang: Lang, theme: Theme) {
    ui.add_space(48.0);
    ui.vertical_centered(|ui| {
        ui.set_max_width(420.0);
        ui.add(Label::new(i18n::t(lang, "admin.noProject")).font(TextRole::Headline));
        ui.add_space(4.0);
        ui.add(
            Label::new(i18n::t(lang, "project.pickHelp"))
                .font(TextRole::Subheadline)
                .color(theme.muted()),
        );
    });
    ui.add_space(48.0);
}

/// `.view-header`: the screen's icon, its title at 24px bold, and the one
/// sentence under it.
fn header(ui: &mut egui::Ui, lang: Lang, theme: Theme, rtl: bool) {
    row_ui(ui, lang, 30.0, |ui| {
        let (icon_rect, _) = ui.allocate_exact_size(Vec2::splat(20.0), Sense::hover());
        crate::icons::paint(ui, "admin", icon_rect.center(), 20.0, theme.text());
        ui.add_space(2.0);
        let (text_rect, _) =
            ui.allocate_exact_size(Vec2::new(ui.available_width(), 30.0), Sense::hover());
        let galley = crate::text::galley(ui, 
            i18n::t(lang, "admin.title").to_string(),
            egui::FontId::new(23.0, egui::FontFamily::Proportional),
            theme.text(),
        );
        let x = if rtl {
            text_rect.max.x - galley.size().x
        } else {
            text_rect.min.x
        };
        ui.painter().galley(
            egui::pos2(x, text_rect.center().y - galley.size().y / 2.0),
            galley,
            theme.text(),
        );
    });
    ui.add_space(4.0);
    let (line, _) = ui.allocate_exact_size(Vec2::new(ui.available_width(), 20.0), Sense::hover());
    let galley = crate::text::galley(ui, 
        i18n::t(lang, "admin.subtitle").to_string(),
        egui::FontId::new(metrics::BODY_SIZE, egui::FontFamily::Proportional),
        theme.muted(),
    );
    let x = if rtl {
        line.max.x - galley.size().x
    } else {
        line.min.x
    };
    ui.painter().galley(
        egui::pos2(x, line.center().y - galley.size().y / 2.0),
        galley,
        theme.muted(),
    );
}
