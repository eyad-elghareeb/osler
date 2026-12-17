// screens/cloud.rs — Cloud services: the deployed instance's control room.
//
// Four groups in the reference's order, each with the plain heading and the
// technical one under it: alive (health, logs), where (Worker, database, exams),
// who (Google sign-in, Turnstile, administrators), email.
//
// Every value on this page that the config holds is read from the project's own
// `public/osler.config.json`, so the page says what the instance says. Every
// button that would reach Cloudflare or the Worker answers with the command it
// needs, because all eighteen of those commands live in the Tauri backend and
// none of them is in `osler-core` yet. That list is NOT-WIRED.md; this screen is
// where most of it is on screen.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use egui::{Sense, Vec2};
use fastframe_ui::{Label, TextRole};
use serde_json::Value;

use crate::i18n::{self, Lang};
use crate::screens::{column, row_ui};
use crate::theme::Theme;
use crate::tokens::metrics;
use osler_core::Ctx;

mod rhythm {
    pub const HEADER_TO_GROUP: f32 = 22.0;
    pub const GROUP_TO_CARD: f32 = 12.0;
    pub const CARD_GAP: f32 = 14.0;
    pub const CARD_PAD: f32 = 20.0;
    pub const FIELD_GAP: f32 = 12.0;
    pub const GROUP_GAP: f32 = 26.0;
}

/// The four groups, in the reference's order, and the cards inside each.
const GROUPS: [(&str, &[&str]); 4] = [
    ("alive", &["health", "logs"]),
    ("where", &["worker", "database", "exams"]),
    ("who", &["google", "turnstile", "admins"]),
    ("email", &["email"]),
];

#[derive(Default)]
pub struct Cloud {
    root: Option<PathBuf>,
    config: Option<Value>,
    /// The line under a card after its button was pressed: the command the
    /// action needs, named as the Tauri command that owns it.
    note: Option<(String, String)>,
    /// What the health check answered, in this window's language. Its own slot
    /// so it sits under the card that asked, not in the "not wired" line.
    health_msg: String,
    /// What the worker-url and site-url fields hold, per card.
    worker_url: String,
    site_url: String,
    google_id: String,
    google_secret: String,
    turnstile_site: String,
    turnstile_secret: String,
    d1_name: String,
    admin_username: String,
}

impl Cloud {
    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<Ctx>) {
        let root = ctx.root();
        if root != self.root {
            self.root = root.clone();
            self.config = root
                .as_ref()
                .and_then(|root| std::fs::read_to_string(config_path(root)).ok())
                .and_then(|text| serde_json::from_str::<Value>(&text).ok());
            self.seed();
        }
        ui.with_layout(column(lang), |ui| {
            ui.add(Label::new(i18n::t(lang, "services.title")).font(TextRole::Title));
            ui.add_space(6.0);
            ui.add(
                Label::new(i18n::t(lang, "services.subtitle"))
                    .font(TextRole::Subheadline)
                    .color(theme.muted()),
            );
            if self.config.is_none() {
                ui.add_space(rhythm::HEADER_TO_GROUP);
                card(ui, lang, theme, |ui| {
                    ui.add(
                        Label::new(i18n::t(lang, "services.noConfig"))
                            .font(TextRole::Subheadline)
                            .color(theme.muted()),
                    );
                });
                return;
            }
            ui.add_space(rhythm::HEADER_TO_GROUP);
            // The page is taller than the window, so it scrolls. The scroll area
            // inherits the screen's direction, which stacks its children
            // sideways in Arabic; each group therefore gets its own column.
            let height = ui.available_height();
            egui::ScrollArea::vertical()
                .auto_shrink([false, false])
                .max_height(height)
                .show(ui, |ui| {
                    ui.with_layout(egui::Layout::top_down(egui::Align::Min), |ui| {
                        for (index, (group, cards)) in GROUPS.iter().enumerate() {
                            if index > 0 {
                                ui.add_space(rhythm::GROUP_GAP);
                            }
                            ui.with_layout(column(lang), |ui| {
                                self.group(ui, lang, theme, group, cards);
                            });
                        }
                    });
                });
        });
    }

    fn group(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, group: &str, cards: &[&str]) {
        ui.add(
            Label::new(i18n::t(lang, &format!("services.group.{group}")))
                .font(TextRole::Headline),
        );
        ui.add_space(2.0);
        ui.add(
            Label::new(i18n::t(lang, &format!("services.group.{group}Technical")))
                .font(TextRole::Subheadline)
                .color(theme.dim()),
        );
        ui.add_space(rhythm::GROUP_TO_CARD);
        for (index, name) in cards.iter().enumerate() {
            if index > 0 {
                ui.add_space(rhythm::CARD_GAP);
            }
            self.card_for(ui, lang, theme, name);
        }
    }

    fn card_for(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, name: &str) {
        let key = |suffix: &str| format!("services.{name}.{suffix}");
        let plain = i18n::t(lang, &key("plain")).to_string();
        let title = i18n::t(lang, &key("title")).to_string();
        let desc = i18n::t(lang, &key("desc")).to_string();
        let mut pressed: Option<&'static str> = None;
        card(ui, lang, theme, |ui| {
            // The reference's three lines, with the reference's own weights: the
            // plain sentence is the card's heading (1rem), the technical name is
            // the small muted line under it (0.75rem), and the description is
            // running text (0.8125rem). Drawn the other way round, the plain
            // sentence read as the first half of the description and the
            // technical name as the heading of a paragraph that was not there.
            ui.add(Label::new(plain.clone()).font(TextRole::Title3).color(theme.text()));
            ui.add_space(2.0);
            ui.add(Label::new(title.clone()).text_size(12.0).color(theme.dim()));
            ui.add_space(6.0);
            ui.add(
                Label::new(desc.clone())
                    .text_size(13.0)
                    .color(theme.muted()),
            );
            ui.add_space(rhythm::FIELD_GAP);
            match name {
                "health" => {
                    text_field(ui, lang, theme, "services.health.workerUrl", &mut self.worker_url);
                    if primary_button(ui, theme, i18n::t(lang, "services.health.check")) {
                        pressed = Some("setup_check_health");
                    }
                    // What the instance answered, under the button that asked.
                    if !self.health_msg.is_empty() {
                        ui.add_space(8.0);
                        ui.add(
                            Label::new(self.health_msg.clone())
                                .text_size(12.5)
                                .color(theme.text()),
                        );
                    }
                }
                "worker" => {
                    text_field(ui, lang, theme, "services.worker.apiUrl", &mut self.worker_url);
                    if secondary_button(ui, theme, i18n::t(lang, "services.worker.save")) {
                        pressed = Some("write_config");
                    }
                    ui.add_space(8.0);
                    let names = self.resource_names();
                    note_box(ui, lang, theme, &names, theme.palette().surface_2, theme.muted());
                    ui.add_space(8.0);
                    text_field(ui, lang, theme, "services.worker.origin", &mut self.site_url);
                    if primary_button(ui, theme, i18n::t(lang, "services.worker.redeploy")) {
                        pressed = Some("update_worker_origin + deploy_worker_cli");
                    }
                }
                "google" => {
                    text_field(ui, lang, theme, "instance.google.clientId", &mut self.google_id);
                    text_field(
                        ui,
                        lang,
                        theme,
                        "instance.google.clientSecret",
                        &mut self.google_secret,
                    );
                    let callback = if self.worker_url.trim().is_empty() {
                        i18n::t(lang, "services.google.callbackPending").to_string()
                    } else {
                        format!(
                            "{}/v1/auth/google/callback",
                            self.worker_url.trim_end_matches('/')
                        )
                    };
                    ui.add(
                        Label::new(i18n::t(lang, "services.google.callback"))
                            .text_size(11.5)
                            .color(theme.muted()),
                    );
                    ui.add_space(3.0);
                    ui.add(
                        crate::screens::data_label(callback, lang)
                            .text_size(12.5)
                            .color(theme.text()),
                    );
                    ui.add_space(8.0);
                    row_ui(ui, lang, 34.0, |ui| {
                        ui.spacing_mut().item_spacing.x = 8.0;
                        if primary_button(ui, theme, i18n::t(lang, "services.google.save")) {
                            pressed = Some("setup_write_secrets");
                        }
                        if secondary_button(ui, theme, i18n::t(lang, "services.google.disable")) {
                            pressed = Some("setup_delete_secrets");
                        }
                    });
                }
                "turnstile" => {
                    text_field(
                        ui,
                        lang,
                        theme,
                        "services.turnstile.siteKey",
                        &mut self.turnstile_site,
                    );
                    text_field(
                        ui,
                        lang,
                        theme,
                        "services.turnstile.secret",
                        &mut self.turnstile_secret,
                    );
                    row_ui(ui, lang, 34.0, |ui| {
                        ui.spacing_mut().item_spacing.x = 8.0;
                        if primary_button(ui, theme, i18n::t(lang, "services.turnstile.save")) {
                            pressed = Some("setup_write_secrets");
                        }
                        if secondary_button(ui, theme, i18n::t(lang, "services.turnstile.disable")) {
                            pressed = Some("setup_delete_secrets");
                        }
                    });
                }
                "database" => {
                    text_field(
                        ui,
                        lang,
                        theme,
                        "services.database.name",
                        &mut self.d1_name,
                    );
                    if secondary_button(ui, theme, i18n::t(lang, "services.database.migrate")) {
                        pressed = Some("setup_apply_d1_migrations");
                    }
                }
                "exams" => {
                    let on = self
                        .config
                        .as_ref()
                        .and_then(|c| c.get("engines"))
                        .and_then(|e| e.get("exam"))
                        .and_then(|e| e.get("enabled"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    ui.add(
                        Label::new(i18n::t(
                            lang,
                            if on {
                                "services.exams.engineOn"
                            } else {
                                "services.exams.engineOff"
                            },
                        ))
                        .font(TextRole::Subheadline)
                        .color(theme.muted()),
                    );
                }
                "admins" => {
                    text_field(
                        ui,
                        lang,
                        theme,
                        "services.admins.usernamePh",
                        &mut self.admin_username,
                    );
                    row_ui(ui, lang, 34.0, |ui| {
                        ui.spacing_mut().item_spacing.x = 8.0;
                        if secondary_button(ui, theme, i18n::t(lang, "services.admins.promote")) {
                            pressed = Some("setup_promote_admin");
                        }
                        if secondary_button(ui, theme, i18n::t(lang, "services.admins.demote")) {
                            pressed = Some("setup_demote_admin");
                        }
                    });
                }
                "logs" => {
                    if primary_button(ui, theme, i18n::t(lang, "services.logs.show")) {
                        pressed = Some("worker_logs_capture");
                    }
                }
                "email" => {
                    text_field(
                        ui,
                        lang,
                        theme,
                        "services.email.origin",
                        &mut self.site_url,
                    );
                    if primary_button(ui, theme, i18n::t(lang, "services.email.deploy")) {
                        pressed = Some("update_worker_origin + deploy_worker_cli");
                    }
                }
                _ => {}
            }
            if let Some((command, card)) = &self.note {
                if card == name {
                    ui.add_space(10.0);
                    ui.add(
                        Label::new(command.clone())
                            .font(TextRole::Subheadline)
                            .color(theme.warning()),
                    );
                }
            }
        });
        if let Some(command) = pressed {
            if command == "setup_check_health" {
                self.check_health(lang);
            } else {
                self.note = Some((not_wired(lang, command), (*name).to_string()));
            }
        }
    }

    /// Ask the deployed Worker whether it is alive. A read: it changes nothing,
    /// so it is safe to press, and the answer is the instance's own.
    fn check_health(&mut self, lang: Lang) {
        self.note = None;
        self.health_msg.clear();
        match osler_core::health::check_worker_health(&self.worker_url) {
            Ok(report) if report.ok => {
                self.health_msg = i18n::t(lang, "services.health.ok").to_string();
            }
            Ok(report) => {
                self.health_msg = i18n::t(lang, "services.health.notOk")
                    .replace("{status}", &report.status.to_string());
            }
            Err(osler_core::health::HealthError::NoAddress) => {
                self.health_msg = i18n::t(lang, "services.health.missing").to_string();
            }
            Err(osler_core::health::HealthError::Unreachable(_)) => {
                self.health_msg = i18n::t(lang, "services.health.unreachable").to_string();
            }
        }
    }

    /// The reference's read-only box: the resource names a deployed instance
    /// carries. They are set at generation and never renamed here.
    fn resource_names(&self) -> String {
        let cloud = self.config.as_ref().and_then(|c| c.get("cloud"));
        let pick = |key: &str| {
            cloud
                .and_then(|c| c.get(key))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("—")
                .to_string()
        };
        format!(
            "Worker: {}\nD1: {}\nR2: {}\nPages: {}",
            pick("workerName"),
            pick("d1Name"),
            pick("r2Name"),
            pick("pagesProject")
        )
    }

    /// The values the config holds, so the page opens on the instance's own
    /// addresses rather than on the reference's placeholders.
    fn seed(&mut self) {
        let Some(config) = &self.config else { return };
        let cloud = config.get("cloud");
        let pick = |section: Option<&Value>, key: &str| {
            section
                .and_then(|s| s.get(key))
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string()
        };
        // "same-origin" is a value the app writes when one Worker serves both the
        // app and the API (see src/lib/osler/same-origin.ts): the app resolves it
        // to the page's own origin at getConfig. This window reads the file, so it
        // shows what that resolves to here rather than the literal word.
        let raw_url = pick(cloud, "apiUrl");
        self.worker_url = if raw_url == "same-origin" {
            let site = pick(config.get("site"), "url");
            if site.is_empty() {
                "same-origin".to_string()
            } else {
                format!("{site} (same origin)")
            }
        } else {
            raw_url
        };
        self.d1_name = pick(cloud, "d1Name");
        self.turnstile_site = pick(cloud, "turnstileSiteKey");
        self.site_url = pick(config.get("site"), "url");
        self.google_id = String::new();
        self.google_secret = String::new();
        self.turnstile_secret = String::new();
    }
}

fn config_path(root: &Path) -> PathBuf {
    root.join("public/osler.config.json")
}

/// What a card's button says when the command behind it is Tauri-side. The
/// command is named so the list in NOT-WIRED.md and the screen cannot drift.
fn not_wired(lang: Lang, command: &str) -> String {
    match lang {
        Lang::En => format!(
            "Not wired here yet: this needs the `{command}` command, which lives in the Tauri backend and has no osler-core equivalent. Nothing was sent, and nothing changed."
        ),
        Lang::Ar => format!(
            "غير موصول هنا بعد: هذا يحتاج الأمر `{command}` الموجود في خلفية Tauri ولا مقابل له في osler-core. لم يُرسل شيء، ولم يتغيّر شيء."
        ),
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

/// The reference's `.field`: the label, the input, and nothing else. A password
/// field is drawn as dots by egui without any extra work here.
fn text_field(ui: &mut egui::Ui, lang: Lang, theme: Theme, label_key: &str, value: &mut String) {
    let width = ui.available_width();
    ui.add(
        Label::new(i18n::t(lang, label_key))
            .text_size(12.0)
            .color(theme.text()),
    );
    ui.add_space(4.0);
    egui::Frame::NONE
        .fill(theme.palette().surface_2)
        .stroke(egui::Stroke::new(1.0, theme.palette().border_strong))
        .corner_radius(metrics::RADIUS_SM)
        .inner_margin(egui::Margin::symmetric(12, 7))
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
                eprintln!(
                    "OSLER_RECT cloud-field key={label_key} px={:.0},{:.0}",
                    response.rect.center().x,
                    response.rect.center().y
                );
            }
        });
    ui.add_space(rhythm::FIELD_GAP);
}

fn note_box(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    text: &str,
    fill: egui::Color32,
    ink: egui::Color32,
) {
    let width = ui.available_width();
    egui::Frame::NONE
        .fill(fill)
        .corner_radius(metrics::RADIUS_SM)
        .inner_margin(egui::Margin::symmetric(12, 10))
        .show(ui, |ui| {
            ui.set_width((width - 26.0).max(200.0));
            ui.with_layout(column(lang), |ui| {
                ui.add(Label::new(text.to_string()).text_size(12.0).color(ink));
            });
        });
}

fn primary_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    button(ui, theme, label, theme.primary(), theme.palette().primary_foreground)
}

fn secondary_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    button(ui, theme, label, theme.palette().surface_2, theme.text())
}

fn button(ui: &mut egui::Ui, theme: Theme, label: &str, fill: egui::Color32, ink: egui::Color32) -> bool {
    let galley = crate::text::galley(ui, label.to_string(), egui::FontId::proportional(13.0), ink);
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
        eprintln!(
            "OSLER_RECT cloud-button label={label} px={:.0},{:.0} clicked={}",
            rect.center().x,
            rect.center().y,
            response.clicked()
        );
    }
    response.clicked()
}
