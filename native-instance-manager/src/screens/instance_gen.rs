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
use crate::screens::configure::{card, cell_label, input_box, secondary_button_for, select};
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

/// The tools the app can put on the machine itself. The Cloudflare login is
/// deliberately not here: it needs a person to approve in a browser.
const AUTO_INSTALLABLE: [&str; 3] = ["node", "git", "wrangler"];

/// The theme presets the reference offers in step 2.
const THEME_PRESETS: [(&str, &str); 2] = [("dark", "Dark"), ("light", "Light")];

/// What the Cloudflare row can start: a sign-in, or a free account in the
/// browser. Both are the page's own two buttons.
#[derive(Clone, PartialEq, Eq)]
enum PrereqAction {
    Login,
    SignUp,
    /// Install one tool from its own row.
    Install(String),
    /// Open a tool's download page.
    Download(String),
}

pub struct InstanceGen {
    step: u8,
    target_dir: String,
    /// The switch-project button in the ready card: the window moves its root
    /// to the folder the wizard described and opens the dashboard on it. Set
    /// here and carried out by the window, because a screen does not own the
    /// route.
    pub switch_project: bool,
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
    /// Step 3's technical names, filled from the site name the way the
    /// reference's autofillCloudNames fills them.
    project_name: String,
    worker_name: String,
    d1_name: String,
    r2_name: String,
    allowed_origin: String,
    turnstile_key: String,
    google_client_id: String,
    google_client_secret: String,
    /// Which of the reference's collapsed sections are open.
    show_advanced: bool,
    show_google: bool,
    show_r2: bool,
    show_workers: bool,
    /// The R2 readiness check's answer, and the thread still running.
    r2_result: Option<(String, bool)>,
    r2_rx: Option<std::sync::mpsc::Receiver<Result<serde_json::Value, String>>>,
    /// Whether the names have been seeded from the site name this session.
    cloud_seeded: bool,
    /// Step 4's pipeline and the terminal it writes into.
    pipeline: crate::pipeline::Pipeline,
    log: Vec<String>,
    /// Step 5's own fields: the Turnstile secret and the first admin account.
    turnstile_secret: String,
    admin_username: String,
    admin_display_name: String,
    admin_email: String,
    admin_password: String,
    /// The language the last frame drew in, for the runner's own sentences.
    lang_hint: Lang,
    /// The stage runner: `None` while nothing runs, and the sentence the stage
    /// stopped on once it has.
    run_rx: Option<std::sync::mpsc::Receiver<(crate::pipeline::Stage, Result<(), String>)>>,
    /// The prerequisite probe's answer for step 1, and the thread still running.
    prereq: Option<osler_core::prereq::PrereqsReport>,
    /// What the app can do about each tool on this computer. Worked out with
    /// the report, so a row only carries a button the install can honour.
    prereq_plans: Vec<osler_core::prereq::InstallPlan>,
    prereq_rx: Option<
        std::sync::mpsc::Receiver<
            Result<(osler_core::prereq::PrereqsReport, Vec<osler_core::prereq::InstallPlan>), String>,
        >,
    >,
    prereq_error: Option<String>,
    /// The "install everything" pass: one line per tool, and whether it is good news.
    install_rx: Option<std::sync::mpsc::Receiver<(String, bool)>>,
    install_lines: Vec<(String, bool)>,
    open_select: Option<String>,
    /// Step 5's answers, one slot per button so each sits under its own.
    ready_health_msg: String,
    ready_google_msg: String,
    ready_turnstile_msg: String,
    ready_redeploy_msg: String,
    /// The ready step's thread: (which button, what it answered).
    ready_rx: Option<std::sync::mpsc::Receiver<(&'static str, Result<String, String>)>>,
}

impl Default for InstanceGen {
    fn default() -> Self {
        Self {
            step: 1,
            target_dir: String::new(),
            switch_project: false,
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
            project_name: "osler".to_string(),
            worker_name: "osler-cloud".to_string(),
            d1_name: "osler-cloud".to_string(),
            r2_name: "osler-content".to_string(),
            allowed_origin: "http://localhost:3000".to_string(),
            turnstile_key: String::new(),
            google_client_id: String::new(),
            google_client_secret: String::new(),
            show_advanced: false,
            show_google: false,
            show_r2: false,
            show_workers: false,
            r2_result: None,
            r2_rx: None,
            cloud_seeded: false,
            pipeline: crate::pipeline::Pipeline::default(),
            log: Vec::new(),
            run_rx: None,
            lang_hint: Lang::En,
            turnstile_secret: String::new(),
            admin_username: String::new(),
            admin_display_name: String::new(),
            admin_email: String::new(),
            admin_password: String::new(),
            prereq: None,
            prereq_plans: Vec::new(),
            prereq_rx: None,
            prereq_error: None,
            install_rx: None,
            install_lines: Vec::new(),
            open_select: None,
            ready_health_msg: String::new(),
            ready_google_msg: String::new(),
            ready_turnstile_msg: String::new(),
            ready_redeploy_msg: String::new(),
            ready_rx: None,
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
    /// Step 5, the ready screen: what was built, where it is, and the finishing
    /// actions. The health check, the Google and Turnstile secrets and the
    /// two republishes run through osler-core against the folder this wizard
    /// described. Creating the first administrator is the one control still
    /// drawn unavailable: nothing in osler-core can mint that account yet,
    /// and the pipeline that would have deployed the instance is the other
    /// half of that gap (see start_run).
    fn ready_step(
        &mut self,
        ui: &mut egui::Ui,
        lang: Lang,
        theme: Theme,
        ctx: &Arc<osler_core::Ctx>,
    ) {
        self.poll_ready(lang, ui);
        let mut check_health = false;
        let mut save_google = false;
        let mut save_turnstile = false;
        let mut redeploy_pages = false;
        let mut redeploy_worker = false;
        card(ui, lang, theme, |ui| {
            ui.with_layout(column(lang), |ui| {
                ui.add(
                    Label::new(format!("🎉 {}", i18n::t(lang, "instance.ready.title")))
                        .font(TextRole::Headline)
                        .color(theme.success()),
                );
                ui.add_space(4.0);
                ui.add(
                    Label::new(i18n::t(lang, "instance.ready.desc"))
                        .text_size(13.0)
                        .color(theme.muted()),
                );
                ui.add_space(14.0);

                // Where it went, and what it will answer on.
                let dir = self.target_dir.clone();
                let pages = format!("https://{}.pages.dev", self.project_name);
                let worker = format!("https://{}.workers.dev", self.worker_name);
                egui::Frame::NONE
                    .fill(theme.background())
                    .corner_radius(metrics::RADIUS_SM)
                    .inner_margin(egui::Margin::symmetric(14, 12))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width() - 2.0);
                        ui.with_layout(column(lang), |ui| {
                            for line in [
                                if dir.is_empty() {
                                    "📁 —".to_string()
                                } else {
                                    format!("📁 {dir}")
                                },
                                format!("🌐 Pages Project: {pages}"),
                                format!("⚡ Worker: {worker}"),
                            ] {
                                ui.add(
                                    Label::new(line).text_size(12.5).color(theme.text()),
                                );
                            }
                        });
                    });

                // Finish setup: the four things that need a deployed instance.
                ui.add_space(14.0);
                egui::Frame::NONE
                    .fill(theme.background())
                    .stroke(Stroke::new(1.0, theme.border()))
                    .corner_radius(metrics::RADIUS_SM)
                    .inner_margin(egui::Margin::symmetric(14, 12))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width() - 2.0);
                        ui.with_layout(column(lang), |ui| {
                            ui.add(
                                // The reference puts a compass here. Neither bundled emoji face has
                // one, so it would paint as a box on a machine without a system
                // emoji font; the heading reads without it.
                Label::new(i18n::t(lang, "instance.setup.title"))
                                    .text_size(14.0)
                                    .color(theme.text()),
                            );
                            ui.add_space(8.0);

                            // 1. Backend health.
                            row_ui(ui, lang, 32.0, |ui| {
                                ui.spacing_mut().item_spacing.x = 10.0;
                                if secondary_button_for(
                                    ui,
                                    theme,
                                    i18n::t(lang, "instance.setup.checkHealth"),
                                ) {
                                    check_health = true;
                                }
                                if !self.ready_health_msg.is_empty() {
                                    ui.add(
                                        Label::new(self.ready_health_msg.clone())
                                            .text_size(11.5)
                                            .color(theme.text()),
                                    );
                                }
                            });

                            // 2. Google secrets.
                            ui.add_space(10.0);
                            ui.add(
                                Label::new(format!("🔐 {}", i18n::t(lang, "instance.google.title")))
                                    .text_size(13.0)
                                    .color(theme.text()),
                            );
                            ui.add(
                                Label::new(i18n::t(lang, "instance.google.hint"))
                                    .text_size(11.5)
                                    .color(theme.muted()),
                            );
                            // The reference shows the exact callback here once
                            // the Worker's address is known, which it is by now.
                            let callback = format!(
                                "https://{}.workers.dev/v1/auth/google/callback",
                                self.worker_name
                            );
                            ui.add_space(6.0);
                            ui.add(
                                Label::new(i18n::t(lang, "instance.google.callbackPrefix"))
                                    .text_size(11.0)
                                    .color(theme.muted()),
                            );
                            egui::Frame::NONE
                                .fill(theme.surface())
                                .corner_radius(metrics::RADIUS_SM)
                                .inner_margin(egui::Margin::symmetric(10, 8))
                                .show(ui, |ui| {
                                    ui.set_width(ui.available_width() - 2.0);
                                    ui.add(
                                        Label::new(callback.as_str())
                                            .text_size(11.5)
                                            .color(theme.text()),
                                    );
                                });
                            ui.add_space(4.0);
                            ui.add(
                                Label::new(i18n::t(lang, "instance.google.callbackWarning"))
                                    .text_size(11.0)
                                    .color(theme.warning()),
                            );
                            ui.add_space(6.0);
                            let cell = (ui.available_width() - 12.0) / 2.0;
                            let mut id = std::mem::take(&mut self.google_client_id);
                            let mut secret = std::mem::take(&mut self.google_client_secret);
                            cloud_field_pair(
                                ui,
                                lang,
                                theme,
                                cell,
                                ("instance.google.clientId", &mut id),
                                ("instance.google.clientSecret", &mut secret),
                            );
                            self.google_client_id = id;
                            self.google_client_secret = secret;
                            ui.add_space(6.0);
                            row_ui(ui, lang, 32.0, |ui| {
                                ui.spacing_mut().item_spacing.x = 10.0;
                                if secondary_button_for(
                                    ui,
                                    theme,
                                    i18n::t(lang, "instance.google.save"),
                                ) {
                                    save_google = true;
                                }
                                if !self.ready_google_msg.is_empty() {
                                    ui.add(
                                        Label::new(self.ready_google_msg.clone())
                                            .text_size(11.5)
                                            .color(theme.text()),
                                    );
                                }
                            });

                            // 3. Turnstile secret.
                            ui.add_space(10.0);
                            ui.add(
                                Label::new(format!(
                                    "🛡️ {}",
                                    i18n::t(lang, "instance.turnstile.title")
                                ))
                                .text_size(13.0)
                                .color(theme.text()),
                            );
                            ui.add(
                                Label::new(i18n::t(lang, "instance.turnstile.hint"))
                                    .text_size(11.5)
                                    .color(theme.muted()),
                            );
                            ui.add_space(6.0);
                            let mut ts = std::mem::take(&mut self.turnstile_secret);
                            cloud_field_pair(
                                ui,
                                lang,
                                theme,
                                cell,
                                ("instance.turnstile.secret", &mut ts),
                                ("", &mut String::new()),
                            );
                            self.turnstile_secret = ts;
                            ui.add_space(6.0);
                            row_ui(ui, lang, 32.0, |ui| {
                                ui.spacing_mut().item_spacing.x = 10.0;
                                if secondary_button_for(
                                    ui,
                                    theme,
                                    i18n::t(lang, "instance.turnstile.save"),
                                ) {
                                    save_turnstile = true;
                                }
                                if !self.ready_turnstile_msg.is_empty() {
                                    ui.add(
                                        Label::new(self.ready_turnstile_msg.clone())
                                            .text_size(11.5)
                                            .color(theme.text()),
                                    );
                                }
                            });

                            // 4. The first administrator.
                            ui.add_space(10.0);
                            ui.add(
                                Label::new(format!("👤 {}", i18n::t(lang, "instance.admin.title")))
                                    .text_size(13.0)
                                    .color(theme.text()),
                            );
                            ui.add(
                                Label::new(i18n::t(lang, "instance.admin.hint"))
                                    .text_size(11.5)
                                    .color(theme.muted()),
                            );
                            ui.add_space(6.0);
                            let mut user = std::mem::take(&mut self.admin_username);
                            let mut name = std::mem::take(&mut self.admin_display_name);
                            cloud_field_pair(
                                ui,
                                lang,
                                theme,
                                cell,
                                ("instance.admin.username", &mut user),
                                ("instance.admin.displayName", &mut name),
                            );
                            self.admin_username = user;
                            self.admin_display_name = name;
                            ui.add_space(6.0);
                            let mut email = std::mem::take(&mut self.admin_email);
                            let mut password = std::mem::take(&mut self.admin_password);
                            cloud_field_pair(
                                ui,
                                lang,
                                theme,
                                cell,
                                ("instance.admin.email", &mut email),
                                ("instance.admin.password", &mut password),
                            );
                            self.admin_email = email;
                            self.admin_password = password;
                            ui.add_space(6.0);
                            ui.add(
                                Label::new(i18n::t(lang, "instance.admin.passwordRule"))
                                    .text_size(11.0)
                                    .color(theme.dim()),
                            );
                            ui.add_space(6.0);
                            row_ui(ui, lang, 32.0, |ui| {
                                ui.spacing_mut().item_spacing.x = 10.0;
                                unavailable_button(
                                    ui,
                                    theme,
                                    i18n::t(lang, "instance.admin.create"),
                                );
                                ui.add(
                                    Label::new(i18n::t(lang, "instance.pipeline.blocked"))
                                        .text_size(11.5)
                                        .color(theme.dim()),
                                );
                            });
                        });
                    });

                // The actions that leave the wizard.
                ui.add_space(14.0);
                ui.add(
                    Label::new(i18n::t(lang, "instance.quickActions"))
                        .text_size(12.5)
                        .color(theme.muted()),
                );
                ui.add_space(8.0);
                let mut open_site = false;
                let mut open_dir = false;
                let mut switch_project = false;
                row_ui(ui, lang, 34.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    if crate::screens::content::primary_button_for(
                        ui,
                        theme,
                        i18n::t(lang, "instance.openSite"),
                    ) {
                        open_site = true;
                    }
                    if secondary_button_for(ui, theme, i18n::t(lang, "instance.redeploy.pages")) {
                        redeploy_pages = true;
                    }
                    if secondary_button_for(ui, theme, i18n::t(lang, "instance.redeploy.worker")) {
                        redeploy_worker = true;
                    }
                    if secondary_button_for(
                        ui,
                        theme,
                        i18n::t(lang, "instance.result.openDir"),
                    ) {
                        open_dir = true;
                    }
                    if secondary_button_for(
                        ui,
                        theme,
                        i18n::t(lang, "instance.result.switchProject"),
                    ) {
                        switch_project = true;
                    }
                });
                if switch_project {
                    self.switch_project = true;
                }
                if !self.ready_redeploy_msg.is_empty() {
                    ui.add_space(6.0);
                    ui.add(
                        Label::new(self.ready_redeploy_msg.clone())
                            .text_size(11.5)
                            .color(theme.text()),
                    );
                }
                if open_site {
                    let url = if self.allowed_origin.is_empty() {
                        format!("https://{}.pages.dev", self.project_name)
                    } else {
                        self.allowed_origin.clone()
                    };
                    let _ = ctx.platform().open_url(&url);
                }
                if open_dir && !self.target_dir.is_empty() {
                    let _ = ctx.platform().open_path(std::path::Path::new(&self.target_dir), osler_core::OpenMode::Open);
                }
            });
        });
        if check_health {
            self.ready_health(lang, ui);
        }
        if save_google {
            self.ready_save_google(lang, ui);
        }
        if save_turnstile {
            self.ready_save_turnstile(lang, ui);
        }
        if redeploy_pages {
            self.ready_redeploy(lang, "cloudflare_pages_cli", "instance.redeploy.pagesStarted");
        }
        if redeploy_worker {
            self.ready_redeploy(lang, "cloudflare_worker_cli", "instance.redeploy.workerStarted");
        }
    }

    /// Collect the ready step's thread answer into its button's slot.
    fn poll_ready(&mut self, lang: Lang, ui: &mut egui::Ui) {
        let Some(rx) = &self.ready_rx else { return };
        match rx.try_recv() {
            Ok((which, answer)) => {
                self.ready_rx = None;
                let text = match (which, answer) {
                    ("health", Ok(_)) => i18n::t(lang, "instance.setup.healthy").to_string(),
                    ("google", Ok(_)) => i18n::t(lang, "instance.setup.googleDone").to_string(),
                    ("turnstile", Ok(_)) => i18n::t(lang, "instance.turnstile.done").to_string(),
                    (_, Err(why)) => why,
                    (_, Ok(detail)) => detail,
                };
                match which {
                    "health" => self.ready_health_msg = text,
                    "google" => self.ready_google_msg = text,
                    _ => self.ready_turnstile_msg = text,
                }
            }
            Err(std::sync::mpsc::TryRecvError::Disconnected) => self.ready_rx = None,
            Err(std::sync::mpsc::TryRecvError::Empty) => {
                ui.ctx()
                    .request_repaint_after(std::time::Duration::from_millis(250));
            }
        }
    }

    fn ready_health(&mut self, lang: Lang, ui: &mut egui::Ui) {
        if self.ready_rx.is_some() {
            return;
        }
        let worker = format!("https://{}.workers.dev", self.worker_name);
        let (tx, rx) = std::sync::mpsc::channel();
        self.ready_rx = Some(rx);
        self.ready_health_msg = i18n::t(lang, "health.checking").to_string();
        std::thread::spawn(move || {
            let answer = match osler_core::health::check_worker_health(&worker) {
                Ok(report) if report.ok => Ok(String::new()),
                Ok(report) => Err(format!("{} ({})", worker, report.status)),
                Err(err) => Err(err.english()),
            };
            let _ = tx.send(("health", answer));
        });
        ui.ctx().request_repaint();
    }

    fn ready_save_google(&mut self, lang: Lang, ui: &mut egui::Ui) {
        if self.ready_rx.is_some() {
            return;
        }
        let id = self.google_client_id.trim().to_string();
        let secret = std::mem::take(&mut self.google_client_secret)
            .trim()
            .to_string();
        if id.is_empty() || secret.is_empty() {
            self.ready_google_msg = i18n::t(lang, "instance.google.missing").to_string();
            return;
        }
        let root = std::path::PathBuf::from(self.target_dir.trim());
        let (tx, rx) = std::sync::mpsc::channel();
        self.ready_rx = Some(rx);
        self.ready_google_msg = i18n::t(lang, "services.secrets.working").to_string();
        std::thread::spawn(move || {
            let pairs = vec![
                ("GOOGLE_CLIENT_ID".to_string(), id),
                ("GOOGLE_CLIENT_SECRET".to_string(), secret),
            ];
            let answer = osler_core::secrets::put_batch(&root, &pairs)
                .map(|_| String::new())
                .map_err(|err| err.english());
            let _ = tx.send(("google", answer));
        });
        ui.ctx().request_repaint();
    }

    fn ready_save_turnstile(&mut self, lang: Lang, ui: &mut egui::Ui) {
        if self.ready_rx.is_some() {
            return;
        }
        let secret = std::mem::take(&mut self.turnstile_secret)
            .trim()
            .to_string();
        if secret.is_empty() {
            self.ready_turnstile_msg = i18n::t(lang, "instance.turnstile.missing").to_string();
            return;
        }
        let root = std::path::PathBuf::from(self.target_dir.trim());
        let (tx, rx) = std::sync::mpsc::channel();
        self.ready_rx = Some(rx);
        self.ready_turnstile_msg = i18n::t(lang, "services.secrets.working").to_string();
        std::thread::spawn(move || {
            let pairs = vec![("TURNSTILE_SECRET_KEY".to_string(), secret)];
            let answer = osler_core::secrets::put_batch(&root, &pairs)
                .map(|_| String::new())
                .map_err(|err| err.english());
            let _ = tx.send(("turnstile", answer));
        });
        ui.ctx().request_repaint();
    }

    fn ready_redeploy(&mut self, lang: Lang, provider: &'static str, started_key: &'static str) {
        let root = std::path::PathBuf::from(self.target_dir.trim());
        self.ready_redeploy_msg =
            match osler_core::deploy::start_script_deploy(provider, &root) {
                Ok(_) => i18n::t(lang, started_key).to_string(),
                Err(why) => i18n::t(lang, "deploy.script.failed").replace("{why}", &why),
            };
    }

    /// The folder the wizard is set to build into, which is what the
    /// switch-project button moves the admin window onto.
    pub fn target_dir(&self) -> &str {
        &self.target_dir
    }

    /// Start the pipeline. The stages themselves live in the Tauri app today,
    /// so the runner walks them in order and stops at the first one it cannot
    /// run, with the reason it could not. That is a real failure of this
    /// machine, not a painted one: nothing here deploys or creates anything.
    fn start_run(&mut self) {
        if self.run_rx.is_some() {
            return;
        }
        self.pipeline.start();
        self.log.clear();
        let stage = crate::pipeline::Stage::ALL[0];
        self.pipeline.begin(stage);
        let key = stage.key();
        self.log.push(i18n::t(self.lang_hint, key).to_string());
        let (tx, rx) = std::sync::mpsc::channel();
        let lang = self.lang_hint;
        std::thread::spawn(move || {
            // The scaffold command, like the four after it, is a Tauri command
            // today: osler_core has no generator and no deploy.
            let reason = i18n::t(lang, "instance.pipeline.blocked").to_string();
            let _ = tx.send((stage, Err(reason)));
        });
        self.run_rx = Some(rx);
    }

    fn poll_run(&mut self) {
        let Some(rx) = &self.run_rx else { return };
        match rx.try_recv() {
            Ok((stage, Ok(()))) => {
                self.run_rx = None;
                self.pipeline.finish(stage);
            }
            Ok((stage, Err(reason))) => {
                self.run_rx = None;
                self.pipeline.fail(stage, reason.clone());
                self.log.push(reason);
            }
            Err(std::sync::mpsc::TryRecvError::Empty) => {}
            Err(std::sync::mpsc::TryRecvError::Disconnected) => self.run_rx = None,
        }
    }

    /// Step 4, the deploy pipeline. The card, its description and the terminal
    /// it writes into are here; the pipeline itself is not, so the card carries
    /// no Finish button yet. The reference disables that button until the
    /// pipeline has succeeded, so drawing it now would be a button that can
    /// never be pressed.
    fn deploy_step(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        card(ui, lang, theme, |ui| {
            ui.with_layout(column(lang), |ui| {
                ui.add(Label::new(i18n::t(lang, "instance.pipeline.title")).font(TextRole::Headline));
                ui.add_space(4.0);
                ui.add(
                    Label::new(i18n::t(lang, "instance.pipeline.desc"))
                        .text_size(13.0)
                        .color(theme.muted()),
                );
                ui.add_space(14.0);
                // One row per stage: its glyph, its name, and what it is doing.
                for stage in crate::pipeline::Stage::ALL {
                    let status = self.pipeline.status(stage);
                    let (glyph, color) = match status {
                        crate::pipeline::Status::Pending => ("○", theme.dim()),
                        crate::pipeline::Status::Running => ("●", theme.accent()),
                        crate::pipeline::Status::Done => ("✓", theme.success()),
                        crate::pipeline::Status::Failed => ("✗", theme.danger()),
                    };
                    row_ui(ui, lang, 26.0, |ui| {
                        ui.spacing_mut().item_spacing.x = 8.0;
                        ui.allocate_ui_with_layout(
                            Vec2::new(16.0, 26.0),
                            column(lang),
                            |ui| {
                                ui.set_min_width(16.0);
                                ui.add(Label::new(glyph).text_size(12.5).color(color));
                            },
                        );
                        ui.add(
                            Label::new(i18n::t(lang, stage.key()))
                                .text_size(12.5)
                                .color(if status == crate::pipeline::Status::Pending {
                                    theme.muted()
                                } else {
                                    theme.text()
                                }),
                        );
                    });
                }
                if let Some(line) = self.pipeline.failure() {
                    ui.add_space(4.0);
                    ui.add(
                        Label::new(line)
                            .text_size(12.0)
                            .color(theme.danger()),
                    );
                }
                ui.add_space(14.0);
                // `.terminal`: #0d1117 on #c9d1d9, mono, its own scroll box.
                egui::Frame::NONE
                    .fill(egui::Color32::from_rgb(0x0d, 0x11, 0x17))
                    .corner_radius(metrics::RADIUS_SM)
                    .inner_margin(egui::Margin::symmetric(14, 12))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width() - 2.0);
                        let lines: Vec<String> = if self.log.is_empty() {
                            vec![i18n::t(lang, "instance.pipeline.idle").to_string()]
                        } else {
                            self.log.clone()
                        };
                        egui::ScrollArea::vertical()
                            .max_height(280.0)
                            .auto_shrink([false, false])
                            .show(ui, |ui| {
                                for line in lines {
                                    ui.add(
                                        Label::new(line)
                                            .text_size(12.0)
                                            .color(egui::Color32::from_rgb(0xc9, 0xd1, 0xd9)),
                                    );
                                }
                            });
                    });
                ui.add_space(14.0);
                let mut back = false;
                let mut start = false;
                let mut edit = false;
                let idle = self.pipeline.state() == crate::pipeline::State::Idle;
                let can_finish = self.pipeline.can_finish(true);
                row_ui(ui, lang, 36.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    if secondary_button_for(ui, theme, i18n::t(lang, "common.prev")) {
                        back = true;
                    }
                    if self.pipeline.can_retry()
                        && secondary_button_for(ui, theme, i18n::t(lang, "instance.retryDeploy"))
                    {
                        start = true;
                    }
                    if self.pipeline.can_retry()
                        && secondary_button_for(ui, theme, i18n::t(lang, "instance.editSetup"))
                    {
                        edit = true;
                    }
                    if idle && crate::screens::content::primary_button_for(
                        ui,
                        theme,
                        i18n::t(lang, "instance.startDeploy"),
                    ) {
                        start = true;
                    }
                    if can_finish
                        && crate::screens::content::primary_button_for(
                            ui,
                            theme,
                            i18n::t(lang, "instance.viewActions"),
                        )
                    {
                        self.step = 5;
                    }
                });
                if start {
                    self.start_run();
                }
                if edit {
                    self.step = 3;
                }
                if back {
                    self.step = 3;
                }
            });
        });
    }

    /// Ask Cloudflare whether R2 is switched on for this account. Read-only,
    /// and it needs the same login the deploy does.
    fn start_r2_check(&mut self) {
        if self.r2_rx.is_some() {
            return;
        }
        self.r2_result = None;
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(osler_core::prereq::check_r2_access());
        });
        self.r2_rx = Some(rx);
    }

    fn poll_r2(&mut self) {
        let Some(rx) = &self.r2_rx else { return };
        match rx.try_recv() {
            Ok(Ok(value)) => {
                self.r2_rx = None;
                let ok = value
                    .get("ok")
                    .and_then(|v| v.as_bool())
                    .or_else(|| value.get("ready").and_then(|v| v.as_bool()))
                    .unwrap_or(false);
                let message = value
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                self.r2_result = Some((message, ok));
            }
            Ok(Err(error)) => {
                self.r2_rx = None;
                self.r2_result = Some((error, false));
            }
            Err(std::sync::mpsc::TryRecvError::Empty) => {}
            Err(std::sync::mpsc::TryRecvError::Disconnected) => self.r2_rx = None,
        }
    }

    /// The reference's autofillCloudNames: the technical names follow the site
    /// name, but only while they still hold their generic defaults, so a name
    /// typed by hand is never overwritten.
    fn autofill_cloud_names(&mut self) {
        let slug = slugify(&self.site_name);
        if self.project_name == "osler" {
            self.project_name = slug.clone();
        }
        if self.worker_name == "osler-cloud" {
            self.worker_name = format!("{slug}-cloud");
        }
        if self.d1_name == "osler-cloud" {
            self.d1_name = format!("{slug}-db");
        }
        if self.r2_name == "osler-content" {
            self.r2_name = format!("{slug}-content");
        }
        if self.allowed_origin == "http://localhost:3000" {
            self.allowed_origin = format!("https://{slug}.pages.dev");
        }
    }

    /// Step 3, the Cloudflare stack: the five technical names the deploy will
    /// create, then the R2 hosting note. The R2 and Workers panels, the
    /// advanced settings and the Google card are not built yet.
    fn cloud_step(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: &Arc<osler_core::Ctx>) {
        if !self.cloud_seeded {
            self.cloud_seeded = true;
            self.autofill_cloud_names();
        }
        card(ui, lang, theme, |ui| {
            ui.with_layout(column(lang), |ui| {
                ui.add(Label::new(i18n::t(lang, "instance.cloud.title")).font(TextRole::Headline));
                ui.add_space(4.0);
                ui.add(
                    Label::new(i18n::t(lang, "instance.cloud.namesAuto"))
                        .text_size(12.5)
                        .color(theme.muted()),
                );
                ui.add_space(14.0);

                let gap = 12.0;
                let cell = (ui.available_width() - gap) / 2.0;
                let mut project = std::mem::take(&mut self.project_name);
                let mut worker = std::mem::take(&mut self.worker_name);
                cloud_field_pair(
                    ui,
                    lang,
                    theme,
                    cell,
                    ("instance.cloud.projectName", &mut project),
                    ("instance.cloud.workerName", &mut worker),
                );
                self.project_name = project;
                self.worker_name = worker;
                ui.add_space(10.0);
                let mut d1 = std::mem::take(&mut self.d1_name);
                let mut r2 = std::mem::take(&mut self.r2_name);
                cloud_field_pair(
                    ui,
                    lang,
                    theme,
                    cell,
                    ("instance.cloud.d1Name", &mut d1),
                    ("instance.cloud.r2Name", &mut r2),
                );
                self.d1_name = d1;
                self.r2_name = r2;
                ui.add_space(14.0);
                egui::Frame::NONE
                    .fill(theme.accent().gamma_multiply(0.10))
                    .stroke(Stroke::new(1.0, theme.accent().gamma_multiply(0.30)))
                    .corner_radius(metrics::RADIUS_SM)
                    .inner_margin(egui::Margin::symmetric(14, 10))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width() - 2.0);
                        ui.add(
                            Label::new(i18n::t(lang, "instance.cloud.r2HostingNote"))
                                .text_size(12.5)
                                .color(theme.text()),
                        );
                    });

                // The reference's two collapsed sections, each behind a ▸/▾
                // button: advanced settings, then Google sign-in.
                ui.add_space(14.0);
                let advanced_label = format!(
                    "{} {}",
                    if self.show_advanced { "▾" } else { "▸" },
                    i18n::t(lang, "instance.cloud.advanced")
                );
                if secondary_button_for(ui, theme, &advanced_label) {
                    self.show_advanced = !self.show_advanced;
                }
                if self.show_advanced {
                    ui.add_space(10.0);
                    let mut origin = std::mem::take(&mut self.allowed_origin);
                    let mut turnstile = std::mem::take(&mut self.turnstile_key);
                    cloud_field_pair(
                        ui,
                        lang,
                        theme,
                        cell,
                        ("instance.cloud.allowedOrigin", &mut origin),
                        ("instance.cloud.turnstileKey", &mut turnstile),
                    );
                    self.allowed_origin = origin;
                    self.turnstile_key = turnstile;
                    ui.add_space(6.0);
                    ui.add(
                        Label::new(i18n::t(lang, "instance.ts.hint"))
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                    for step in 1..=3 {
                        let key = format!("instance.ts.step{step}");
                        ui.add(
                            Label::new(i18n::t(lang, &key))
                                .text_size(11.5)
                                .color(theme.dim()),
                        );
                    }
                }

                ui.add_space(10.0);
                let r2_label = format!(
                    "{} {}",
                    if self.show_r2 { "▾" } else { "▸" },
                    i18n::t(lang, "instance.r2.title")
                );
                if secondary_button_for(ui, theme, &r2_label) {
                    self.show_r2 = !self.show_r2;
                }
                if self.show_r2 {
                    ui.add_space(10.0);
                    let mut open_dash = false;
                    let mut verify = false;
                    egui::Frame::NONE
                        .fill(theme.background())
                        .stroke(Stroke::new(1.0, theme.border()))
                        .corner_radius(metrics::RADIUS_SM)
                        .inner_margin(egui::Margin::symmetric(14, 12))
                        .show(ui, |ui| {
                            ui.set_width(ui.available_width() - 2.0);
                            ui.add(
                                Label::new(i18n::t(lang, "instance.r2.intro"))
                                    .text_size(12.0)
                                    .color(theme.muted()),
                            );
                            ui.add_space(8.0);
                            for step in 1..=4 {
                                let key = format!("instance.r2.step{step}");
                                ui.add(
                                    Label::new(format!("{step}. {}", i18n::t(lang, &key)))
                                        .text_size(11.5)
                                        .color(theme.dim()),
                                );
                            }
                            ui.add_space(10.0);
                            row_ui(ui, lang, 32.0, |ui| {
                                ui.spacing_mut().item_spacing.x = 8.0;
                                if secondary_button_for(
                                    ui,
                                    theme,
                                    i18n::t(lang, "instance.r2.openDash"),
                                ) {
                                    open_dash = true;
                                }
                                if secondary_button_for(
                                    ui,
                                    theme,
                                    i18n::t(lang, "instance.r2.verify"),
                                ) {
                                    verify = true;
                                }
                            });
                            if let Some((line, ok)) = &self.r2_result {
                                ui.add_space(6.0);
                                ui.add(
                                    Label::new(line.as_str())
                                        .text_size(12.0)
                                        .color(if *ok { theme.success() } else { theme.danger() }),
                                );
                            }
                        });
                    if open_dash {
                        let _ = ctx.platform().open_url("https://dash.cloudflare.com/");
                    }
                    if verify {
                        self.start_r2_check();
                    }
                }

                ui.add_space(10.0);
                let workers_label = format!(
                    "{} {}",
                    if self.show_workers { "▾" } else { "▸" },
                    i18n::t(lang, "instance.workers.title")
                );
                if secondary_button_for(ui, theme, &workers_label) {
                    self.show_workers = !self.show_workers;
                }
                if self.show_workers {
                    ui.add_space(10.0);
                    let mut open_dash = false;
                    egui::Frame::NONE
                        .fill(theme.background())
                        .stroke(Stroke::new(1.0, theme.border()))
                        .corner_radius(metrics::RADIUS_SM)
                        .inner_margin(egui::Margin::symmetric(14, 12))
                        .show(ui, |ui| {
                            ui.set_width(ui.available_width() - 2.0);
                            ui.add(
                                Label::new(i18n::t(lang, "instance.workers.intro"))
                                    .text_size(12.0)
                                    .color(theme.muted()),
                            );
                            ui.add_space(8.0);
                            for step in 1..=3 {
                                let key = format!("instance.workers.step{step}");
                                ui.add(
                                    Label::new(format!("{step}. {}", i18n::t(lang, &key)))
                                        .text_size(11.5)
                                        .color(theme.dim()),
                                );
                            }
                            ui.add_space(10.0);
                            if secondary_button_for(
                                ui,
                                theme,
                                i18n::t(lang, "instance.workers.openDash"),
                            ) {
                                open_dash = true;
                            }
                        });
                    if open_dash {
                        let _ = ctx.platform().open_url("https://dash.cloudflare.com/");
                    }
                }

                ui.add_space(10.0);
                let google_label = format!(
                    "{} {} · {}",
                    if self.show_google { "▾" } else { "▸" },
                    i18n::t(lang, "instance.google.title"),
                    i18n::t(lang, "instance.optional")
                );
                if secondary_button_for(ui, theme, &google_label) {
                    self.show_google = !self.show_google;
                }
                if self.show_google {
                    ui.add_space(10.0);
                    egui::Frame::NONE
                        .fill(theme.background())
                        .stroke(Stroke::new(1.0, theme.border()))
                        .corner_radius(metrics::RADIUS_SM)
                        .inner_margin(egui::Margin::symmetric(14, 12))
                        .show(ui, |ui| {
                            ui.set_width(ui.available_width() - 2.0);
                            ui.add(
                                Label::new(i18n::t(lang, "instance.google.hint"))
                                    .text_size(12.0)
                                    .color(theme.muted()),
                            );
                            ui.add_space(10.0);
                            // The reference's own setup guide: a title, the
                            // advice to wait, four steps, and the console.
                            let mut open_console = false;
                            egui::Frame::NONE
                                .fill(theme.surface())
                                .stroke(Stroke::new(1.0, theme.border()))
                                .corner_radius(metrics::RADIUS_SM)
                                .inner_margin(egui::Margin::symmetric(12, 10))
                                .show(ui, |ui| {
                                    ui.set_width(ui.available_width() - 2.0);
                                    ui.add(
                                        Label::new(i18n::t(lang, "instance.google.setupTitle"))
                                            .text_size(13.0)
                                            .color(theme.text()),
                                    );
                                    ui.add_space(4.0);
                                    ui.add(
                                        Label::new(i18n::t(lang, "instance.google.setupIntro"))
                                            .text_size(11.5)
                                            .color(theme.muted()),
                                    );
                                    ui.add_space(6.0);
                                    for step in 1..=4 {
                                        let key = format!("instance.google.setupStep{step}");
                                        ui.add(
                                            Label::new(format!(
                                                "{step}. {}",
                                                i18n::t(lang, &key)
                                            ))
                                            .text_size(11.5)
                                            .color(theme.dim()),
                                        );
                                    }
                                    ui.add_space(8.0);
                                    if secondary_button_for(
                                        ui,
                                        theme,
                                        i18n::t(lang, "instance.google.openConsole"),
                                    ) {
                                        open_console = true;
                                    }
                                });
                            if open_console {
                                let _ = ctx.platform().open_url(
                                    "https://console.cloud.google.com/apis/credentials",
                                );
                            }
                            ui.add_space(10.0);
                            let mut id = std::mem::take(&mut self.google_client_id);
                            let mut secret = std::mem::take(&mut self.google_client_secret);
                            cloud_field_pair(
                                ui,
                                lang,
                                theme,
                                cell,
                                ("instance.google.clientId", &mut id),
                                ("instance.google.clientSecret", &mut secret),
                            );
                            self.google_client_id = id;
                            self.google_client_secret = secret;
                            ui.add_space(6.0);
                            ui.add(
                                Label::new(i18n::t(lang, "instance.google.postDeployNote"))
                                    .text_size(11.5)
                                    .color(theme.dim()),
                            );
                        });
                }

                ui.add_space(16.0);
                let mut back = false;
                let mut next = false;
                row_ui(ui, lang, 36.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    if secondary_button_for(ui, theme, i18n::t(lang, "common.prev")) {
                        back = true;
                    }
                    if crate::screens::content::primary_button_for(
                        ui,
                        theme,
                        i18n::t(lang, "common.next"),
                    ) {
                        next = true;
                    }
                });
                if back {
                    self.step = 2;
                }
                if next {
                    self.step = 4;
                }
            });
        });
    }

    /// Run the four probes off the UI thread: each one spawns a process.
    fn start_prereq_check(&mut self) {
        if self.prereq_rx.is_some() {
            return;
        }
        if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
            eprintln!("OSLER_DEBUG prereq-check-start");
        }
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let sent = osler_core::prereq::check_prerequisites_sync_public().map(|report| {
                let plans = osler_core::prereq::install_plans(&report.items);
                (report, plans)
            });
            let _ = tx.send(sent);
        });
        self.prereq_rx = Some(rx);
    }

    fn poll_prereq(&mut self) {
        if let Some(rx) = &self.prereq_rx {
            match rx.try_recv() {
                Ok(Ok((report, plans))) => {
                    self.prereq_rx = None;
                    self.prereq_error = None;
                    self.prereq = Some(report);
                    self.prereq_plans = plans;
                }
                Ok(Err(error)) => {
                    self.prereq_rx = None;
                    self.prereq_error = Some(error);
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => {}
                Err(std::sync::mpsc::TryRecvError::Disconnected) => self.prereq_rx = None,
            }
        }
        if let Some(rx) = &self.install_rx {
            match rx.try_recv() {
                Ok(line) => self.install_lines.push(line),
                Err(std::sync::mpsc::TryRecvError::Empty) => {}
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    self.install_rx = None;
                    self.start_prereq_check();
                }
            }
        }
    }

    /// Put every missing tool on the machine in one pass, in dependency order,
    /// then check again. The Cloudflare login is not here: it needs a person.
    ///
    /// A tool this computer has to install by hand is listed with its row's own
    /// step instead of being attempted: one pass that stops at the first
    /// unsupported item would leave the rest of the list undone.
    fn install_all(&mut self, lang: Lang) {
        if self.install_rx.is_some() {
            return;
        }
        let mut wanted: Vec<String> = Vec::new();
        let mut skipped: Vec<(String, String)> = Vec::new();
        if let Some(report) = &self.prereq {
            for item in &report.items {
                if item.satisfied || !AUTO_INSTALLABLE.contains(&item.name.as_str()) {
                    continue;
                }
                let automatic = self
                    .prereq_plans
                    .iter()
                    .find(|plan| plan.name == item.name)
                    .is_some_and(|plan| plan.automatic);
                let label = crate::screens::prereq::label_for(lang, &item.name, &item.label);
                if automatic {
                    wanted.push(item.name.clone());
                } else {
                    skipped.push((item.name.clone(), label));
                }
            }
        }
        self.install_lines.clear();
        for (_, label) in &skipped {
            // Information, not a failure: the row it points at carries the
            // step, so this line is muted rather than red.
            self.install_lines.push((
                i18n::t_args(lang, "prereq.autoSkipped", &[("name", label)]).to_string(),
                true,
            ));
        }
        if wanted.is_empty() {
            return;
        }
        let wanted: Vec<(String, String)> = wanted
            .into_iter()
            .map(|name| {
                let label = self
                    .prereq
                    .as_ref()
                    .and_then(|report| report.items.iter().find(|item| item.name == name))
                    .map(|item| crate::screens::prereq::label_for(lang, &item.name, &item.label))
                    .unwrap_or_else(|| name.clone());
                (name, label)
            })
            .collect();
        self.start_install(wanted, lang);
    }

    /// Install one tool from its own row. The row only draws this button where
    /// the plan says the app can do it here.
    fn install_one(&mut self, name: String, lang: Lang) {
        if self.install_rx.is_some() {
            return;
        }
        let label = self
            .prereq
            .as_ref()
            .and_then(|report| report.items.iter().find(|item| item.name == name))
            .map(|item| crate::screens::prereq::label_for(lang, &item.name, &item.label))
            .unwrap_or_else(|| name.clone());
        self.install_lines.clear();
        self.start_install(vec![(name, label)], lang);
    }

    /// The install pass itself, off the UI thread, one line per tool.
    fn start_install(&mut self, wanted: Vec<(String, String)>, lang: Lang) {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for (name, label) in wanted {
                let _ = tx.send((
                    i18n::t_args(lang, "prereq.autoInstalling", &[("name", &label)]).to_string(),
                    true,
                ));
                match osler_core::prereq::install_prerequisite(&name) {
                    Ok(value) => {
                        let message = value
                            .get("message")
                            .and_then(|m| m.as_str())
                            .unwrap_or_default()
                            .to_string();
                        let _ = tx.send((
                            i18n::t_args(lang, "prereq.autoDone", &[("name", &label)]).to_string(),
                            true,
                        ));
                        if !message.is_empty() {
                            let _ = tx.send((message, true));
                        }
                    }
                    Err(error) => {
                        let _ = tx.send((
                            i18n::t_args(lang, "toast.error", &[("msg", &error)]).to_string(),
                            false,
                        ));
                    }
                }
            }
        });
        self.install_rx = Some(rx);
    }

    /// Start the Cloudflare sign-in. It is the same call the page's Log in
    /// button makes (`install_prerequisite` with the account tool), run off the
    /// UI thread because it opens a browser and waits for a person.
    fn start_login(&mut self, lang: Lang) {
        if self.install_rx.is_some() {
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let label = i18n::t(lang, "instance.prereqs.why.cf").to_string();
        std::thread::spawn(move || {
            let _ = tx.send((
                i18n::t_args(lang, "prereq.autoInstalling", &[("name", &label)]).to_string(),
                true,
            ));
            match osler_core::prereq::install_prerequisite("cloudflare_auth") {
                Ok(value) => {
                    let message = value
                        .get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or_default()
                        .to_string();
                    let _ = tx.send((
                        i18n::t_args(lang, "prereq.autoDone", &[("name", &label)]).to_string(),
                        true,
                    ));
                    if !message.is_empty() {
                        let _ = tx.send((message, true));
                    }
                }
                Err(error) => {
                    let _ = tx.send((
                        i18n::t_args(lang, "toast.error", &[("msg", &error)]).to_string(),
                        false,
                    ));
                }
            }
        });
        self.install_rx = Some(rx);
    }

    /// Step 1: the four tools this computer needs, each with its own badge, the
    /// reference's one-line reason, and its version. Missing tools do not stop
    /// the person: the banner says publishing waits, and Next still goes on.
    fn prereq_step(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: &Arc<osler_core::Ctx>) {
        if self.prereq.is_none() && self.prereq_rx.is_none() && self.prereq_error.is_none() {
            self.start_prereq_check();
        }
        card(ui, lang, theme, |ui| {
            ui.with_layout(column(lang), |ui| {
                ui.add(
                    Label::new(i18n::t(lang, "instance.prereqs.title")).font(TextRole::Headline),
                );
                ui.add_space(4.0);
                for key in ["instance.prereqs.desc", "instance.prereqs.intro"] {
                    ui.add(
                        Label::new(i18n::t(lang, key))
                            .text_size(13.0)
                            .color(theme.muted()),
                    );
                    ui.add_space(4.0);
                }
                ui.add_space(12.0);

                let blocking = self
                    .prereq
                    .as_ref()
                    .map(|report| {
                        report.items.iter().any(|item| {
                            !item.satisfied
                                && ["node", "wrangler", "cloudflare_auth"]
                                    .contains(&item.name.as_str())
                        })
                    })
                    .unwrap_or(false);
                if blocking {
                    egui::Frame::NONE
                        .fill(theme.warning().gamma_multiply(0.12))
                        .stroke(Stroke::new(1.0, theme.warning().gamma_multiply(0.35)))
                        .corner_radius(metrics::RADIUS_SM)
                        .inner_margin(egui::Margin::symmetric(14, 10))
                        .show(ui, |ui| {
                            ui.set_width(ui.available_width() - 2.0);
                            ui.add(
                                Label::new(i18n::t(lang, "instance.prereqs.warnMissing"))
                                    .text_size(13.0)
                                    .color(theme.text()),
                            );
                        });
                    ui.add_space(12.0);
                }

                let mut cloudflare_action: Option<PrereqAction> = None;
                match (&self.prereq, &self.prereq_error) {
                    (_, Some(error)) => {
                        let message = i18n::t_args(
                            lang,
                            "toast.error",
                            &[("msg", error.as_str())],
                        )
                        .to_string();
                        ui.add(Label::new(message).text_size(13.0).color(theme.danger()));
                    }
                    (None, None) => {
                        ui.add(
                            Label::new(i18n::t(lang, "common.loading"))
                                .text_size(13.0)
                                .color(theme.muted()),
                        );
                    }
                    (Some(report), None) => {
                        let items = report.items.clone();
                        for item in items {
                            if let Some(pressed) = self.prereq_row(ui, lang, theme, &item) {
                                cloudflare_action = Some(pressed);
                            }
                            ui.add_space(8.0);
                        }
                    }
                }

                for (line, ok) in &self.install_lines {
                    ui.add(
                        Label::new(line.as_str())
                            .text_size(12.0)
                            .color(if *ok { theme.muted() } else { theme.danger() }),
                    );
                }

                ui.add_space(14.0);
                let mut recheck = false;
                let mut install = false;
                let mut next = false;
                // Three cells, so the row reads left / middle / right whatever
                // the labels measure in either language, and the forward button
                // cannot be pushed off the card.
                let avail = ui.available_width();
                let recheck_label = i18n::t(lang, "instance.prereqs.recheck");
                let install_label = i18n::t(lang, "instance.prereqs.installAll");
                let forward = i18n::t(lang, "common.next");
                row_ui(ui, lang, 36.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 0.0;
                    let left = egui::Layout::left_to_right(egui::Align::Center);
                    let middle = egui::Layout::centered_and_justified(egui::Direction::LeftToRight);
                    let right = egui::Layout::right_to_left(egui::Align::Center);
                    ui.allocate_ui_with_layout(Vec2::new(avail * 0.33, 36.0), left, |ui| {
                        if secondary_button_for(ui, theme, recheck_label) {
                            recheck = true;
                        }
                    });
                    ui.allocate_ui_with_layout(Vec2::new(avail * 0.34, 36.0), middle, |ui| {
                        if secondary_button_for(ui, theme, install_label) {
                            install = true;
                        }
                    });
                    ui.allocate_ui_with_layout(Vec2::new(avail * 0.33 - 4.0, 36.0), right, |ui| {
                        if crate::screens::content::primary_button_for(ui, theme, forward) {
                            next = true;
                        }
                    });
                });
                if let Some(action) = cloudflare_action {
                    match action {
                        PrereqAction::Login => self.start_login(lang),
                        PrereqAction::SignUp => {
                            let _ = ctx.platform().open_url("https://dash.cloudflare.com/sign-up");
                        }
                        PrereqAction::Install(name) => self.install_one(name, lang),
                        PrereqAction::Download(url) => {
                            let _ = ctx.platform().open_url(&url);
                        }
                    }
                }
                if recheck {
                    self.start_prereq_check();
                }
                if install {
                    self.install_all(lang);
                }
                if next {
                    self.step = 2;
                    self.error = None;
                }
            });
        });
    }

    /// One prerequisite row: the badge, the tool's name, the reference's reason
    /// for it, the detail the probe found, and the version on the far side.
    fn prereq_row(
        &self,
        ui: &mut egui::Ui,
        lang: Lang,
        theme: Theme,
        item: &osler_core::prereq::PrereqStatus,
    ) -> Option<PrereqAction> {
        let mut action = None;
        let name = item.name.as_str();
        let label = crate::screens::prereq::label_for(lang, name, &item.label);
        let satisfied = item.satisfied;
        let plan = self.prereq_plans.iter().find(|plan| plan.name == name);
        // A tool this computer cannot install itself gets the step instead of a
        // button: the click would only reach a permission error halfway.
        let manual = !satisfied && plan.is_some_and(|plan| !plan.automatic);
        let details = crate::screens::prereq::detail_for(lang, item, manual);
        let row_h = if manual { 88.0 } else { 58.0 };
        // Same number the page prints: no leading "v", no "git version ".
        let version = crate::screens::prereq::plain_version(&item.version);
        let version = version.as_str();
        egui::Frame::NONE
            .fill(theme.background())
            .corner_radius(metrics::RADIUS_SM)
            .inner_margin(egui::Margin::symmetric(14, 10))
            .show(ui, |ui| {
                ui.set_width(ui.available_width() - 2.0);
                let width = ui.available_width();
                let actions = if !satisfied {
                    match (name, manual) {
                        ("cloudflare_auth", true) => 170.0,
                        ("cloudflare_auth", false) => 240.0,
                        (_, true) => 130.0,
                        (_, false) => 240.0,
                    }
                } else {
                    0.0
                };
                let text_width = (width - 150.0 - actions).max(120.0);
                row_ui(ui, lang, row_h, |ui| {
                    ui.spacing_mut().item_spacing.x = 10.0;
                    ui.allocate_ui_with_layout(
                        Vec2::new(22.0, row_h),
                        column(lang),
                        |ui| {
                            ui.set_min_width(22.0);
                            ui.add_space(if manual { 33.0 } else { 18.0 });
                            ui.add(
                                Label::new(if satisfied { "✓" } else { "✗" })
                                    .text_size(13.0)
                                    .color(if satisfied {
                                        theme.success()
                                    } else {
                                        theme.danger()
                                    }),
                            );
                        },
                    );
                    ui.allocate_ui_with_layout(
                        Vec2::new(text_width, row_h),
                        column(lang),
                        |ui| {
                            ui.set_min_width(text_width);
                            ui.add_space(4.0);
                            ui.add(Label::new(label.clone()).text_size(13.5).color(theme.text()));
                            ui.add(Label::new(details).text_size(12.0).color(theme.muted()));
                            let why = match name {
                                "node" => Some("instance.prereqs.why.node"),
                                "git" => Some("instance.prereqs.why.git"),
                                // "Installed automatically - click Fix" would
                                // contradict the manual step printed right
                                // under it on a computer that cannot do that.
                                "wrangler" if manual => Some("instance.prereqs.why.wranglerManual"),
                                "wrangler" => Some("instance.prereqs.why.wrangler"),
                                "cloudflare_auth" => Some("instance.prereqs.why.cf"),
                                _ => None,
                            };
                            if let Some(key) = why {
                                ui.add(
                                    Label::new(i18n::t(lang, key))
                                        .text_size(11.5)
                                        .color(theme.dim()),
                                );
                            }
                            if manual {
                                if let Some(plan) = plan {
                                    if let Some(reason) = plan.reason {
                                        ui.add(
                                            Label::new(i18n::t_args(
                                                lang,
                                                &format!("prereq.manual.{}", reason.key()),
                                                &[("name", &label)],
                                            ))
                                            .text_size(11.5)
                                            .color(theme.muted()),
                                        );
                                    }
                                    if !plan.command.is_empty() {
                                        let line = if plan.url.is_empty() {
                                            plan.command.clone()
                                        } else {
                                            format!("{}    {}", plan.command, plan.url)
                                        };
                                        crate::text::label_ltr(ui, line, 11.5, theme.dim());
                                    }
                                }
                            }
                        },
                    );
                    if !version.is_empty() && name != "cloudflare_auth" {
                        ui.allocate_ui_with_layout(
                            Vec2::new(100.0, row_h),
                            column(lang),
                            |ui| {
                                ui.set_min_width(100.0);
                                ui.add_space(if manual { 35.0 } else { 20.0 });
                                ui.add(
                                    Label::new(version).text_size(11.5).color(theme.muted()),
                                );
                            },
                        );
                    }
                    // The page gives the Cloudflare row two ways out: sign in
                    // (which starts the login) and a free account in the
                    // browser. Both are here rather than only the first, and the
                    // login only where Wrangler is there to run it.
                    if name == "cloudflare_auth" && !satisfied {
                        ui.allocate_ui_with_layout(
                            Vec2::new(actions, row_h),
                            column(lang),
                            |ui| {
                                ui.set_min_width(actions);
                                ui.add_space(if manual { 33.0 } else { 14.0 });
                                row_ui(ui, lang, 30.0, |ui| {
                                    ui.spacing_mut().item_spacing.x = 8.0;
                                    if !manual
                                        && crate::screens::content::primary_button_for(
                                            ui,
                                            theme,
                                            i18n::t(lang, "instance.prereqs.login"),
                                        )
                                    {
                                        action = Some(PrereqAction::Login);
                                    }
                                    if secondary_button_for(
                                        ui,
                                        theme,
                                        i18n::t(lang, "instance.prereqs.createAccount"),
                                    ) {
                                        action = Some(PrereqAction::SignUp);
                                    }
                                });
                            },
                        );
                    } else if !satisfied {
                        // The page's own pair for a tool: install it here, or
                        // take the download. Where the app cannot install it on
                        // this computer, the download is the whole row.
                        ui.allocate_ui_with_layout(
                            Vec2::new(actions, row_h),
                            column(lang),
                            |ui| {
                                ui.set_min_width(actions);
                                ui.add_space(if manual { 33.0 } else { 14.0 });
                                row_ui(ui, lang, 30.0, |ui| {
                                    ui.spacing_mut().item_spacing.x = 8.0;
                                    if !manual
                                        && crate::screens::content::primary_button_for(
                                            ui,
                                            theme,
                                            i18n::t(lang, "instance.prereqs.autoInstall"),
                                        )
                                    {
                                        action = Some(PrereqAction::Install(name.to_string()));
                                    }
                                    let url = plan.map(|plan| plan.url.clone()).unwrap_or_default();
                                    if !url.is_empty()
                                        && secondary_button_for(
                                            ui,
                                            theme,
                                            i18n::t(lang, "instance.prereqs.download"),
                                        )
                                    {
                                        action = Some(PrereqAction::Download(url));
                                    }
                                });
                            },
                        );
                    }
                });
            });
        action
    }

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

    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<osler_core::Ctx>) {
        self.lang_hint = lang;
        self.poll_dir();
        self.poll_prereq();
        self.poll_run();
        self.poll_r2();
        if self.r2_rx.is_some() {
            ui.ctx().request_repaint_after(std::time::Duration::from_millis(200));
        }
        if self.dir_rx.is_some()
            || self.prereq_rx.is_some()
            || self.install_rx.is_some()
            || self.run_rx.is_some()
        {
            ui.ctx().request_repaint_after(std::time::Duration::from_millis(120));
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
                        1 => self.prereq_step(ui, lang, theme, &ctx),
                        2 => self.identity_step(ui, lang, theme),
                        3 => self.cloud_step(ui, lang, theme, &ctx),
                        4 => self.deploy_step(ui, lang, theme),
                        5 => self.ready_step(ui, lang, theme, &ctx),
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


/// One row of two labelled fields, the way step 3's names grid is laid out.
fn cloud_field_pair(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    cell: f32,
    left: (&str, &mut String),
    right: (&str, &mut String),
) {
    let (left_key, left_value) = left;
    let (right_key, right_value) = right;
    // A lone field takes the whole row: the reference gives the allowed origin
    // the width the other names share.
    let width = if right_key.is_empty() {
        ui.available_width()
    } else {
        cell
    };
    row_ui(ui, lang, 58.0, |ui| {
        ui.spacing_mut().item_spacing.x = 12.0;
        let mut cells: Vec<(&str, &mut String)> = vec![(left_key, left_value)];
        if !right_key.is_empty() {
            cells.push((right_key, right_value));
        }
        for (key, value) in cells {
            ui.allocate_ui_with_layout(
                Vec2::new(width, 58.0),
                column(lang),
                |ui| {
                    ui.set_min_width(width);
                    ui.add_space(2.0);
                    ui.add(
                        Label::new(i18n::t(lang, key))
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                    ui.add_space(4.0);
                    input_box(ui, theme, value, width);
                },
            );
        }
    });
}


/// A button the window cannot offer yet: it looks like the others but cannot be
/// pressed, because the command behind it is not in this window's reach.
fn unavailable_button(ui: &mut egui::Ui, theme: Theme, label: &str) {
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
        theme.surface(),
        Stroke::new(1.0, theme.border()),
        StrokeKind::Inside,
    );
    ui.painter().galley(
        rect.center() - galley.size() / 2.0,
        galley,
        theme.dim(),
    );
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
