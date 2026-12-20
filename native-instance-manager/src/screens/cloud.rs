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
use std::sync::{mpsc, Arc};

use egui::{Sense, Vec2};
use fastframe_ui::{Label, TextRole};
use serde_json::Value;

use crate::i18n::{self, Lang};
use crate::screens::{column, row_ui};
use crate::theme::Theme;
use crate::tokens::metrics;
use osler_core::d1_guard::{Outcome, Refusal, Rehearsal, Review};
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
enum D1Flow {
    #[default]
    Idle,
    Reviewing(mpsc::Receiver<Result<Review, Refusal>>),
    Ready(Review),
    ReviewRefused(Refusal),
    Applying(String, mpsc::Receiver<Outcome>),
    Finished(String, Outcome),
}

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
    /// The log capture: it listens for ten seconds, so it runs on its own thread
    /// and the window keeps drawing while it waits.
    logs: LogsCapture,
    /// What saving the Worker address said, under the button that saved it.
    worker_msg: String,
    /// What a role change said, under the administrators card.
    role_msg: String,
    /// What a secrets write or delete said, and which card it belongs under.
    secret_msg: String,
    secret_card: String,
    /// The secrets write/delete runs on its own thread: wrangler is slow.
    secrets: Pending<(bool, Result<Vec<String>, osler_core::secrets::BatchError>)>,
    /// The role change runs on its own thread for the same reason.
    roles: Pending,
    /// What the origin save and its redeploy said. A second slot, because the
    /// rule this window keeps is that an answer sits under the button that was
    /// pressed, and these are two different buttons in one card.
    origin_msg: String,
    /// What the worker-url and site-url fields hold, per card.
    worker_url: String,
    email_origin: String,
    email_check: Option<Result<(), osler_core::email_relay::PreflightError>>,
    site_url: String,
    google_id: String,
    google_secret: String,
    turnstile_site: String,
    turnstile_secret: String,
    d1_name: String,
    d1_flow: D1Flow,
    admin_username: String,
    /// Which role the administrators card will set: an index into the Worker's
    /// role list (`osler_core::roles_generated::ROLES`), not a role id copied
    /// into this file. Starts at the first role, which is the lowest privilege.
    role_pick: usize,
}

impl Cloud {
    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<Ctx>) {
        let root = ctx.root();
        if root != self.root {
            self.root = root.clone();
            self.email_check = None;
            if !matches!(self.d1_flow, D1Flow::Applying(..) | D1Flow::Finished(..)) {
                self.d1_flow = D1Flow::Idle;
            }
            self.config = root
                .as_ref()
                .and_then(|root| std::fs::read_to_string(config_path(root)).ok())
                .and_then(|text| serde_json::from_str::<Value>(&text).ok());
            self.seed();
        }
        // A capture that finished since the last frame lands here, so the card
        // below draws its answer without the owner pressing anything again. The
        // repaint is asked for here rather than in the card: a card that is
        // scrolled out of view is not drawn, and then nothing would wake the
        // window to collect the answer.
        if self.logs.running || self.secrets.running || self.roles.running {
            ui.ctx()
                .request_repaint_after(std::time::Duration::from_millis(250));
        }
        self.logs.poll(lang);
        self.poll_d1();
        self.poll_secrets(lang);
        self.poll_roles(lang);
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
            ui.add(
                Label::new(plain.clone())
                    .font(TextRole::Title3)
                    .color(theme.text()),
            );
            ui.add_space(2.0);
            ui.add(
                Label::new(title.clone())
                    .text_size(12.0)
                    .color(theme.dim()),
            );
            ui.add_space(6.0);
            ui.add(
                Label::new(desc.clone())
                    .text_size(13.0)
                    .color(theme.muted()),
            );
            ui.add_space(rhythm::FIELD_GAP);
            match name {
                "health" => {
                    text_field_with_hint(
                        ui,
                        lang,
                        theme,
                        "services.health.workerUrl",
                        &mut self.worker_url,
                        Some("https://your-worker.workers.dev"),
                    );
                    // The page's hint under the field, in its own words.
                    ui.add_space(6.0);
                    ui.add(
                        Label::new(i18n::t(lang, "services.health.workerUrlHelp"))
                            .text_size(11.5)
                            .color(theme.muted()),
                    );
                    ui.add_space(rhythm::FIELD_GAP);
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
                    text_field_with_hint(
                        ui,
                        lang,
                        theme,
                        "services.worker.apiUrl",
                        &mut self.worker_url,
                        Some("https://your-worker.workers.dev"),
                    );
                    if secondary_button(ui, theme, i18n::t(lang, "services.worker.save")) {
                        pressed = Some("write_config");
                    }
                    if !self.worker_msg.is_empty() {
                        ui.add_space(8.0);
                        ui.add(
                            Label::new(self.worker_msg.clone())
                                .text_size(12.5)
                                .color(theme.text()),
                        );
                    }
                    ui.add_space(8.0);
                    let names = self.resource_names();
                    note_box(ui, lang, theme, &names, theme.palette().surface_2, theme.muted());
                    ui.add_space(8.0);
                    text_field(ui, lang, theme, "services.worker.origin", &mut self.site_url);
                    if primary_button(ui, theme, i18n::t(lang, "services.worker.redeploy")) {
                        pressed = Some("update_worker_origin + deploy_worker_cli");
                    }
                    if !self.origin_msg.is_empty() {
                        ui.add_space(8.0);
                        ui.add(
                            Label::new(self.origin_msg.clone())
                                .text_size(12.5)
                                .color(theme.text()),
                        );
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
                    self.secret_answer(ui, lang, theme, "google");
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
                    self.secret_answer(ui, lang, theme, "turnstile");
                }
                "database" => self.d1_card(ui, lang, theme),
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
                    // One row of roles, from the Worker's own list. The old card
                    // had two buttons, promote and demote, which meant the window
                    // could only ever write two of the three roles the Worker
                    // recognises - `content_admin` was unreachable from here.
                    row_ui(ui, lang, 34.0, |ui| {
                        ui.spacing_mut().item_spacing.x = 8.0;
                        for (index, role) in osler_core::roles_generated::ROLES.iter().enumerate() {
                            let label = role_label(lang, role);
                            let picked = self.role_pick == index;
                            let clicked = if picked {
                                primary_button(ui, theme, &label)
                            } else {
                                secondary_button(ui, theme, &label)
                            };
                            if clicked {
                                self.role_pick = index;
                            }
                        }
                    });
                    let picked = osler_core::roles_generated::ROLES
                        .get(self.role_pick)
                        .copied()
                        .unwrap_or(osler_core::roles_generated::ROLES[0]);
                    let apply = format!(
                        "{}: {}",
                        i18n::t(lang, "services.admins.apply"),
                        role_label(lang, picked)
                    );
                    if primary_button(ui, theme, &apply) {
                        pressed = Some("setup_set_role");
                    }
                    if self.roles.running {
                        ui.add(
                            Label::new(i18n::t(lang, "services.admins.working"))
                                .text_size(12.0)
                                .color(theme.muted()),
                        );
                    }
                    if !self.role_msg.is_empty() {
                        ui.add_space(8.0);
                        ui.add(
                            Label::new(self.role_msg.clone())
                                .text_size(12.5)
                                .color(theme.text()),
                        );
                    }
                }
                "logs" => {
                    if self.logs.running {
                        ui.add(
                            Label::new(i18n::t(lang, "services.logs.reading"))
                                .text_size(12.0)
                                .color(theme.muted()),
                        );
                    } else if primary_button(ui, theme, i18n::t(lang, "services.logs.show")) {
                        pressed = Some("worker_logs_capture");
                    }
                    if !self.logs.message.is_empty() {
                        ui.add_space(8.0);
                        ui.add(
                            Label::new(self.logs.message.clone())
                                .text_size(12.5)
                                .color(theme.text()),
                        );
                    }
                    // The lines themselves, each as one left-to-right run: a
                    // log line is a token stream, not a sentence, and an Arabic
                    // line would reorder it.
                    for (level, text) in self.logs.entries.iter().take(40) {
                        ui.add_space(3.0);
                        crate::text::label_ltr(
                            ui,
                            format!("[{level}] {text}"),
                            11.5,
                            theme.muted(),
                        );
                    }
                }
                "email" => {
                    let old_origin = self.email_origin.clone();
                    text_field(ui, lang, theme, "services.email.origin", &mut self.email_origin);
                    if old_origin != self.email_origin {
                        self.email_check = None;
                    }
                    if primary_button(ui, theme, i18n::t(lang, "services.email.check")) {
                        self.note = None;
                        self.email_check = self.root.as_ref().map(|root| {
                            osler_core::email_relay::preflight(root, &self.email_origin)
                        });
                    }
                    use osler_core::email_relay::PreflightError as E;
                    let key = match self.email_check.as_ref() {
                        None => "services.email.previewOnly",
                        Some(Ok(())) => "services.email.checkPassed",
                        Some(Err(E::BadOrigin)) => "services.email.badOrigin",
                        Some(Err(E::MissingRelay)) => "services.email.noRelay",
                        Some(Err(E::MissingMain)) => "services.email.noMain",
                    };
                    ui.add_space(8.0);
                    ui.add(Label::new(i18n::t(lang, key)).text_size(12.5).color(theme.text()));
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
            } else if command == "setup_set_role" {
                let role = osler_core::roles_generated::ROLES
                    .get(self.role_pick)
                    .copied()
                    .unwrap_or(osler_core::roles_generated::ROLES[0]);
                self.change_role(lang, role);
                ui.ctx()
                    .request_repaint_after(std::time::Duration::from_millis(300));
            } else if command == "setup_write_secrets" || command == "setup_delete_secrets" {
                self.secret_action(lang, name, command == "setup_write_secrets");
                ui.ctx()
                    .request_repaint_after(std::time::Duration::from_millis(300));
            } else if command == "write_config" {
                self.save_worker_url(lang);
            } else if command == "update_worker_origin + deploy_worker_cli" {
                self.save_origin_and_redeploy(lang);
            } else if command == "worker_logs_capture" {
                self.start_logs(lang);
                // The capture ends on another thread. Without this the window
                // has no reason to draw again after the click frame, and the
                // answer would sit in the slot until the next mouse move.
                ui.ctx()
                    .request_repaint_after(std::time::Duration::from_millis(200));
            } else {
                self.note = Some((not_wired(lang, command), (*name).to_string()));
            }
        }
    }

    fn poll_d1(&mut self) {
        match &self.d1_flow {
            D1Flow::Reviewing(receiver) => match receiver.try_recv() {
                Ok(Ok(review)) => self.d1_flow = D1Flow::Ready(review),
                Ok(Err(error)) => self.d1_flow = D1Flow::ReviewRefused(error),
                Err(mpsc::TryRecvError::Disconnected) => self.d1_flow = D1Flow::ReviewRefused(Refusal::UnknownHistory),
                Err(mpsc::TryRecvError::Empty) => {}
            },
            D1Flow::Applying(database, receiver) => match receiver.try_recv() {
                Ok(result) => self.d1_flow = D1Flow::Finished(database.clone(), result),
                // A vanished worker cannot tell us that nothing happened.
                Err(mpsc::TryRecvError::Disconnected) => self.d1_flow = D1Flow::Finished(database.clone(), Outcome::Unconfirmed { bookmark: String::new() }),
                Err(mpsc::TryRecvError::Empty) => {}
            },
            _ => {}
        }
    }

    fn d1_card(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let old_name = self.d1_name.clone();
        let applying = matches!(self.d1_flow, D1Flow::Applying(..));
        ui.add_enabled_ui(!applying, |ui| {
            text_field(ui, lang, theme, "services.database.name", &mut self.d1_name);
        });
        if self.d1_name != old_name && !applying { self.d1_flow = D1Flow::Idle; }
        let can_review = self.root.is_some() && !self.d1_name.trim().is_empty()
            && !matches!(self.d1_flow, D1Flow::Applying(..) | D1Flow::Reviewing(..) | D1Flow::Ready(_));
        if ui.add_enabled_ui(can_review, |ui| secondary_button(ui, theme, i18n::t(lang, "d1Guard.review"))).inner {
            if let Some(root) = self.root.clone() {
                let database = self.d1_name.trim().to_owned();
                let (tx, rx) = mpsc::channel();
                self.d1_flow = D1Flow::Reviewing(rx);
                let redraw = ui.ctx().clone();
                std::thread::spawn(move || {
                    let _ = tx.send(super::guarded_d1::review(&root, &database));
                    redraw.request_repaint();
                });
                ui.ctx().request_repaint();
            }
        }
        ui.add_space(8.0);
        let mut accept = false;
        let mut cancel = false;
        let message = |ui: &mut egui::Ui, key, ink| {
            ui.add(Label::new(i18n::t(lang, key)).text_size(12.0).color(ink));
        };
        match &self.d1_flow {
            D1Flow::Idle => message(ui, "d1Guard.instructions", theme.muted()),
            D1Flow::Reviewing(_) => message(ui, "d1Guard.checking", theme.muted()),
            D1Flow::ReviewRefused(refusal) => {
                message(ui, super::guarded_d1::reason(refusal), theme.warning());
                message(ui, "d1Guard.noDispatch", theme.muted());
            }
            D1Flow::Ready(review) => {
                let db = review.database();
                message(ui, "d1Guard.checkedTarget", theme.text());
                crate::text::label_ltr(ui, format!("{} ({})", db.name, db.binding), 13.0, theme.text());
                crate::text::label_ltr(ui, db.id.clone(), 11.0, theme.muted());
                if let Some(account) = &db.account {
                    message(ui, "d1Guard.account", theme.muted());
                    crate::text::label_ltr(ui, account.clone(), 11.0, theme.muted());
                }
                ui.add_space(8.0);
                if review.pending().next().is_none() {
                    message(ui, "migrations.noPending", theme.text());
                } else {
                    message(ui, "d1Guard.pending", theme.text());
                    for file in review.pending() {
                        crate::text::label_ltr(ui, file, 11.0, theme.muted());
                    }
                    ui.add_space(8.0);
                    let rehearsal = match review.rehearsal() {
                        Rehearsal::Recent => "d1Guard.rehearsalRecent",
                        Rehearsal::Old => "d1Guard.rehearsalOld",
                        Rehearsal::Missing => "d1Guard.rehearsalMissing",
                        Rehearsal::UnsuccessfulOrUnknown => "d1Guard.rehearsalUnknown",
                    };
                    message(ui, rehearsal, theme.muted());
                    message(ui, "d1Guard.warning", theme.warning());
                    message(ui, "d1Guard.bookmarkWarning", theme.warning());
                    ui.add_space(8.0);
                }
                row_ui(ui, lang, 34.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    if review.pending().next().is_some() {
                        accept = primary_button(ui, theme, i18n::t(lang, "d1Guard.confirm"));
                    }
                    cancel = secondary_button(ui, theme, i18n::t(lang, "common.cancel"));
                });
            }
            D1Flow::Applying(database, _) => {
                message(ui, "d1Guard.applying", theme.muted());
                crate::text::label_ltr(ui, database.clone(), 12.0, theme.text());
            }
            D1Flow::Finished(database, outcome) => {
                crate::text::label_ltr(ui, database.clone(), 12.0, theme.text());
                let bookmark = match outcome {
                    Outcome::Refused(error) => {
                        message(ui, super::guarded_d1::reason(error), theme.warning());
                        message(ui, "d1Guard.noDispatch", theme.muted());
                        None
                    }
                    Outcome::Verified { bookmark } => {
                        message(ui, "d1Guard.verified", theme.text());
                        Some(bookmark.as_str())
                    }
                    Outcome::Unconfirmed { bookmark } => {
                        message(ui, "d1Guard.unconfirmed", theme.warning());
                        Some(bookmark.as_str()).filter(|mark| !mark.is_empty())
                    }
                };
                if let Some(bookmark) = bookmark {
                    message(ui, "d1Guard.bookmarkSaved", theme.muted());
                    crate::text::label_ltr(ui, bookmark, 11.0, theme.muted());
                }
            }
        }
        if cancel { self.d1_flow = D1Flow::Idle; }
        if accept {
            if let D1Flow::Ready(review) = std::mem::take(&mut self.d1_flow) {
                if self.root.as_ref().and_then(|p| p.canonicalize().ok()).as_deref() != Some(review.root())
                    || self.d1_name.trim() != review.database().name {
                    self.d1_flow = D1Flow::ReviewRefused(Refusal::Changed);
                    return;
                }
                let database = review.database().name.clone();
                let (tx, rx) = mpsc::channel();
                self.d1_flow = D1Flow::Applying(database, rx);
                let redraw = ui.ctx().clone();
                std::thread::spawn(move || {
                    let _ = tx.send(osler_core::d1_guard::apply_confirmed(review));
                    redraw.request_repaint();
                });
                ui.ctx().request_repaint();
            }
        }
    }

    /// Save the Worker address into the project's own config.
    ///
    /// One field, one file, and nothing else in it changes: the core replaces
    /// that value in place, so the key order and the rest of the file survive.
    /// A local write - it reaches Cloudflare for nothing.
    fn save_worker_url(&mut self, lang: Lang) {
        self.note = None;
        self.worker_msg.clear();
        let Some(root) = self.root.clone() else {
            self.worker_msg = i18n::t(lang, "services.worker.noProject").to_string();
            return;
        };
        match osler_core::config_edit::set_cloud_api_url(&root, &self.worker_url) {
            Ok(_) => {
                self.worker_msg = i18n::t(lang, "services.worker.saved").to_string();
                // Re-read the file so the card shows what was written, not what
                // was typed.
                self.config = std::fs::read_to_string(config_path(&root))
                    .ok()
                    .and_then(|text| serde_json::from_str::<Value>(&text).ok());
                self.seed();
            }
            Err(why) => {
                use osler_core::config_edit::ConfigError as C;
                let sentence = match &why {
                    C::Missing => i18n::t(lang, "services.worker.noConfig").to_string(),
                    C::NoCloudSection => i18n::t(lang, "services.worker.noCloud").to_string(),
                    C::NoValue => i18n::t(lang, "services.worker.noValue").to_string(),
                    other => i18n::t(lang, "services.worker.saveFailed")
                        .replace("{why}", &other.english()),
                };
                self.worker_msg = sentence;
            }
        }
    }

    /// Set a registered user's role. One `UPDATE` against the instance's
    /// database, so it runs on its own thread and the username is checked in the
    /// core before wrangler is started.
    fn change_role(&mut self, lang: Lang, role: &'static str) {
        self.note = None;
        self.role_msg.clear();
        let Some(root) = self.root.clone() else {
            self.role_msg = i18n::t(lang, "services.worker.noProject").to_string();
            return;
        };
        let username = self.admin_username.trim().to_string();
        if !osler_core::roles::valid_username(&username) {
            // The rule is the instance's own, so the refusal is the same one the
            // core would give - said here without starting wrangler.
            self.role_msg = i18n::t(lang, "services.admins.badName").to_string();
            return;
        }
        let database = self.d1_name.trim().to_string();
        self.roles.start(move || {
            osler_core::roles::set_role(&root, &database, &username, role)
                .map(|updated| {
                    serde_json::json!({ "username": updated.username, "role": updated.role })
                })
                .map_err(|e| e.english())
        });
    }

    fn poll_roles(&mut self, lang: Lang) {
        let Some(answer) = self.roles.take() else {
            return;
        };
        self.role_msg = match answer {
            Ok(value) => {
                let username = value
                    .get("username")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let role = value.get("role").and_then(Value::as_str).unwrap_or("");
                i18n::t_args(
                    lang,
                    "services.admins.changed",
                    &[("user", &username), ("role", &role_label(lang, role))],
                )
            }
            Err(why) => {
                let shown = if why.contains("No registered user named") {
                    i18n::t(lang, "services.admins.noUser").to_string()
                } else if why.contains("Worker directory not found") {
                    i18n::t(lang, "services.worker.noWorkerDir").to_string()
                } else if why.contains("Invalid D1 database name") {
                    i18n::t(lang, "services.database.badName").to_string()
                } else {
                    why
                };
                i18n::t(lang, "services.admins.failed").replace("{why}", &shown)
            }
        };
    }

    /// The answer under a secrets card, if it belongs to that card.
    fn secret_answer(&self, ui: &mut egui::Ui, lang: Lang, theme: Theme, card: &str) {
        if self.secret_card != card || self.secret_msg.is_empty() {
            return;
        }
        ui.add_space(8.0);
        ui.add(
            Label::new(self.secret_msg.clone())
                .text_size(12.5)
                .color(theme.text()),
        );
    }

    /// Write or delete the secrets of one card. Both reach Cloudflare, so both
    /// run on their own thread, and both refuse an empty field before wrangler is
    /// started.
    fn secret_action(&mut self, lang: Lang, card: &str, write: bool) {
        if self.secrets.running {
            return;
        }
        self.note = None;
        self.secret_msg.clear();
        self.secret_card = card.to_string();
        let Some(root) = self.root.clone() else {
            self.secret_msg = i18n::t(lang, "services.worker.noProject").to_string();
            return;
        };
        let (pairs, names): (Vec<(String, String)>, Vec<String>) = match card {
            "google" => (
                vec![
                    ("GOOGLE_CLIENT_ID".to_string(), self.google_id.trim().to_string()),
                    (
                        "GOOGLE_CLIENT_SECRET".to_string(),
                        self.google_secret.trim().to_string(),
                    ),
                ],
                vec![
                    "GOOGLE_CLIENT_ID".to_string(),
                    "GOOGLE_CLIENT_SECRET".to_string(),
                ],
            ),
            "turnstile" => (
                vec![(
                    "TURNSTILE_SECRET_KEY".to_string(),
                    self.turnstile_secret.trim().to_string(),
                )],
                vec!["TURNSTILE_SECRET_KEY".to_string()],
            ),
            _ => return,
        };
        if write {
            // A field with nothing in it would make wrangler prompt, and the
            // prompt would go nowhere: say so here instead.
            if let Some((name, _)) = pairs.iter().find(|(_, value)| value.is_empty()) {
                self.secret_msg = i18n::t(lang, "services.secrets.empty").replace("{name}", name);
                return;
            }
            self.google_secret.clear();
            self.turnstile_secret.clear();
            self.secrets.start(move || (true, osler_core::secrets::put_batch(&root, &pairs)));
        } else {
            self.secrets.start(move || (false, osler_core::secrets::delete_batch(&root, &names)));
        }
        self.secret_msg = i18n::t(lang, "services.secrets.working").to_string();
    }

    fn poll_secrets(&mut self, lang: Lang) {
        let Some((write, answer)) = self.secrets.take() else { return };
        let what = match self.secret_card.as_str() {
            "google" => i18n::t(lang, "services.google.name"),
            _ => i18n::t(lang, "services.turnstile.name"),
        };
        self.secret_msg = match answer {
            Ok(_) if write => i18n::t(lang, "services.secrets.saved").replace("{what}", what),
            Ok(_) => i18n::t(lang, "services.secrets.disabled").replace("{what}", what),
            Err(error) => secret_failure(lang, &error),
        };
    }

    /// Write the app's origin into the Worker's vars, then redeploy the Worker
    /// so it takes effect. The reference chains the same two commands.
    ///
    /// The write is local and is done first: if it is refused, nothing is
    /// deployed. The redeploy is the project's own `npm run deploy:worker`, on
    /// its own thread, and the Deploy tab's status card shows it running.
    fn save_origin_and_redeploy(&mut self, lang: Lang) {
        self.note = None;
        self.origin_msg.clear();
        let Some(root) = self.root.clone() else {
            self.origin_msg = i18n::t(lang, "services.worker.noProject").to_string();
            return;
        };
        match osler_core::worker_origin::update_worker_origin(&root, &self.site_url) {
            Ok(report) => {
                let written = if report.changed {
                    i18n::t(lang, "services.worker.originSaved")
                } else {
                    i18n::t(lang, "services.worker.originUnchanged")
                }
                .replace("{origin}", &report.origin);
                match osler_core::deploy::start_script_deploy("cloudflare_worker_cli", &root) {
                    Ok(_) => {
                        self.origin_msg = format!(
                            "{} {}",
                            written,
                            i18n::t(lang, "services.worker.redeploying")
                        );
                    }
                    Err(why) => {
                        let shown = if why.contains("No project found") {
                            i18n::t(lang, "services.worker.noProject").to_string()
                        } else {
                            why
                        };
                        self.origin_msg =
                            i18n::t(lang, "services.worker.redeployFailed").replace("{why}", &shown);
                    }
                }
            }
            Err(why) => {
                use osler_core::worker_origin::OriginError as O;
                let sentence = match &why {
                    O::NoWorkerDir(_) => i18n::t(lang, "services.worker.noWorkerDir").to_string(),
                    O::Suspicious(_) => i18n::t(lang, "services.worker.badOrigin").to_string(),
                    other => i18n::t(lang, "services.worker.saveFailed")
                        .replace("{why}", &other.english()),
                };
                self.origin_msg = sentence;
            }
        }
    }

    /// Listen to the Worker for ten seconds. A read, but a slow one: it runs on
    /// its own thread and the card shows the answer when it lands.
    fn start_logs(&mut self, lang: Lang) {
        self.note = None;
        let Some(root) = self.root.clone() else {
            self.logs.message = i18n::t(lang, "services.logs.noProject").to_string();
            return;
        };
        self.logs.start(root, lang);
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
        self.email_origin = self.site_url.clone();
        self.email_check = None;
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

/// How many lines arrived, in a sentence the window's language agrees with.
///
/// Arabic counts by form, not by number: one line is «سطر واحد», two are
/// «سطران», three to ten are «سطور», and eleven and up take the singular again
/// with the accusative ending. Dropping a number into one sentence gets it
/// wrong for all but one of those.
fn lines_sentence(lang: Lang, count: usize, seconds: u64) -> String {
    let n = count.to_string();
    let s = seconds.to_string();
    match lang {
        Lang::En => {
            let key = match count {
                0 => "services.logs.lines.zero",
                1 => "services.logs.lines.one",
                _ => "services.logs.lines",
            };
            i18n::t(lang, key).replace("{n}", &n).replace("{s}", &s)
        }
        Lang::Ar => {
            let key = match count {
                0 => "services.logs.lines.zero",
                1 => "services.logs.lines.one",
                2 => "services.logs.lines.two",
                3..=10 => "services.logs.lines.few",
                _ => "services.logs.lines.many",
            };
            i18n::t(Lang::Ar, key).replace("{n}", &n).replace("{s}", &s)
        }
    }
}

fn secret_failure(lang: Lang, error: &osler_core::secrets::BatchError) -> String {
    use osler_core::secrets::{BatchError as B, SecretsError as E};
    match error {
        B::Refused(why) => {
            let reason = match why {
                E::NoWorkerDir(_) => i18n::t(lang, "services.worker.noWorkerDir").to_string(),
                E::EmptyValue(name) => i18n::t(lang, "services.secrets.empty").replace("{name}", name),
                other => other.english(),
            };
            i18n::t(lang, "services.secrets.refused").replace("{why}", &reason)
        }
        B::Unconfirmed { completed, name } if completed.is_empty() =>
            i18n::t(lang, "services.secrets.uncertain").replace("{name}", name),
        B::Unconfirmed { completed, name } =>
            i18n::t(lang, "services.secrets.partial").replace("{done}", &completed.join(", ")).replace("{name}", name),
    }
}

/// One blocking core call, started from a button and collected on a later
/// frame. Callers keep their result type until the UI can phrase it.
struct Pending<T = Result<Value, String>> {
    running: bool,
    slot: Option<Arc<std::sync::Mutex<Option<T>>>>,
}

impl<T> Default for Pending<T> {
    fn default() -> Self { Self { running: false, slot: None } }
}

impl<T: Send + 'static> Pending<T> {
    fn start<F>(&mut self, work: F)
    where
        F: FnOnce() -> T + Send + 'static,
    {
        if self.running {
            return;
        }
        self.running = true;
        let slot =
            Arc::new(std::sync::Mutex::new(None));
        self.slot = Some(slot.clone());
        std::thread::spawn(move || {
            let answer = work();
            if let Ok(mut held) = slot.lock() {
                *held = Some(answer);
            }
        });
    }

    fn take(&mut self) -> Option<T> {
        if !self.running {
            return None;
        }
        let slot = self.slot.clone()?;
        let answer = match slot.lock() {
            Ok(mut held) => held.take(),
            Err(_) => None,
        }?;
        self.running = false;
        Some(answer)
    }
}

/// One bounded capture of the Worker's log, on its own thread.
///
/// Ten seconds of listening is longer than a frame, so the window must not wait
/// for it: the thread fills the slot and the card reads it on the next frame.
#[derive(Default)]
struct LogsCapture {
    running: bool,
    message: String,
    entries: Vec<(String, String)>,
    slot: Option<Arc<std::sync::Mutex<Option<Result<Value, String>>>>>,
}

impl LogsCapture {
    fn start(&mut self, root: PathBuf, lang: Lang) {
        if self.running {
            return;
        }
        self.running = true;
        self.entries.clear();
        self.message.clear();
        let slot: Arc<std::sync::Mutex<Option<Result<Value, String>>>> =
            Arc::new(std::sync::Mutex::new(None));
        self.slot = Some(slot.clone());
        std::thread::spawn(move || {
            let answer = osler_core::worker_logs::capture(&root, 10);
            if let Ok(mut held) = slot.lock() {
                *held = Some(answer);
            }
        });
    }

    /// Take the answer if it has landed.
    fn poll(&mut self, lang: Lang) {
        if !self.running {
            return;
        }
        let Some(slot) = self.slot.clone() else {
            return;
        };
        let answer = match slot.lock() {
            Ok(mut held) => held.take(),
            Err(_) => None,
        };
        let Some(answer) = answer else { return };
        self.running = false;
        match answer {
            Ok(value) => {
                let seconds = value.get("seconds").and_then(Value::as_u64).unwrap_or(0);
                self.entries = value
                    .get("entries")
                    .and_then(Value::as_array)
                    .map(|list| {
                        list.iter()
                            .map(|entry| {
                                (
                                    entry
                                        .get("level")
                                        .and_then(Value::as_str)
                                        .unwrap_or("log")
                                        .to_string(),
                                    entry
                                        .get("text")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string(),
                                )
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                // The core's own note is English, because the Tauri window's
                // log is. Here the sentence is ours: a count in the window's
                // language, and the quiet-site line written out rather than
                // passed through.
                let note = value.get("note").and_then(Value::as_str).unwrap_or("");
                self.message = if self.entries.is_empty() {
                    if note.starts_with("Nothing arrived") {
                        i18n::t(lang, "services.logs.quiet")
                            .replace("{n}", &seconds.to_string())
                    } else {
                        i18n::t(lang, "services.logs.failed").replace("{why}", note)
                    }
                } else {
                    lines_sentence(lang, self.entries.len(), seconds)
                };
            }
            Err(why) => {
                self.entries.clear();
                self.message = if why.contains("cloudflare/worker") {
                    i18n::t(lang, "services.logs.noWorker").to_string()
                } else {
                    i18n::t(lang, "services.logs.failed").replace("{why}", &why)
                };
            }
        }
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
            // The width every line in the card wraps at. A label wraps at the
            // width its Ui offers, and inside a scroll area that width is not the
            // card's unless it is set here: a long title was running past the
            // card's edge instead of wrapping.
            let inner = (width - 2.0 * rhythm::CARD_PAD - 2.0).max(220.0);
            ui.set_width(inner);
            ui.set_max_width(inner);
            ui.with_layout(column(lang), |ui| {
                ui.set_max_width(inner);
                add(ui);
            });
        });
}

/// The reference's `.field`: the label, the input, and nothing else. A password
/// field is drawn as dots by egui without any extra work here.
fn text_field(ui: &mut egui::Ui, lang: Lang, theme: Theme, label_key: &str, value: &mut String) {
    text_field_with_hint(ui, lang, theme, label_key, value, None);
}

/// The page's `field(label, value, placeholder, ...)`: the same box, with the
/// placeholder the reference shows before anything is typed.
fn text_field_with_hint(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    label_key: &str,
    value: &mut String,
    hint: Option<&str>,
) {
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
        .inner_margin(egui::Margin::symmetric(12, 6))
        .show(ui, |ui| {
            ui.set_width((width - 26.0).max(200.0));
            let mut edit = egui::TextEdit::singleline(value)
                .password(matches!(label_key, "instance.google.clientSecret" | "services.turnstile.secret"));
            if let Some(hint) = hint {
                edit = edit.hint_text(hint);
            }
            let response = ui.add_sized(
                [(width - 26.0).max(200.0), 18.0],
                edit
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

/// The name of a role, in this window's language.
///
/// The key is built from the role id (`services.admins.role.content_admin`), so
/// a role the window has no sentence for shows its id rather than borrowing
/// another role's name - `i18n::t` returns the key when the table has none,
/// which is the same rule the rest of the window follows.
fn role_label(lang: Lang, role: &str) -> String {
    i18n::t_args(lang, &format!("services.admins.role.{role}"), &[])
}

fn secondary_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    button(ui, theme, label, theme.palette().surface_2, theme.text())
}

fn button(ui: &mut egui::Ui, theme: Theme, label: &str, fill: egui::Color32, ink: egui::Color32) -> bool {
    let enabled = ui.is_enabled();
    let ink = if enabled { ink } else { theme.dim() };
    let galley = crate::text::galley(ui, label.to_string(), egui::FontId::proportional(13.0), ink);
    let size = Vec2::new(galley.size().x + 28.0, galley.size().y + 16.0);
    let sense = if enabled { Sense::click() } else { Sense::hover() };
    let (rect, response) = ui.allocate_exact_size(size, sense);
    let (fill, stroke) = if !enabled {
        (theme.surface(), egui::Stroke::new(1.0, theme.border()))
    } else if response.hovered() {
        (fill.gamma_multiply(1.08), egui::Stroke::NONE)
    } else {
        (fill, egui::Stroke::NONE)
    };
    ui.painter()
        .rect(rect, metrics::RADIUS_SM, fill, stroke, egui::StrokeKind::Inside);
    let pos = rect.center() - galley.size() / 2.0;
    ui.painter().galley(pos, galley, ink);
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        eprintln!(
            "OSLER_RECT cloud-button label={label} px={:.0},{:.0} enabled={enabled} clicked={}",
            rect.center().x,
            rect.center().y,
            response.clicked()
        );
    }
    response.clicked()
}
