// screens/prereq.rs — what this computer needs before it can build and deploy.
//
// Four probes: Node.js at 20.9 or newer, Git, the Wrangler CLI, and a Cloudflare
// login. They run on a thread of their own because each one spawns a process,
// and the report is shown as the Tauri view shows it: a banner that says whether
// the machine is ready, then a row per tool with its badge, its version and, for
// the tools the app can put on the machine itself, an Install / Fix button.
//
// The Tauri view also installs what is missing on its own, once per session, so
// someone opening this screen does not have to press a button per row. That pass
// is here too, and it runs once: a failed install must not turn into a loop.
//
// The probes themselves are `osler_core::prereq`, the same ones the Tauri window
// calls, so the two apps cannot disagree about what is on the machine.

use std::sync::mpsc::Receiver;
use std::sync::Arc;

use egui::{Sense, Vec2};
use fastframe_ui::{Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::row_ui;
use crate::theme::Theme;
use crate::tokens::metrics;
use osler_core::prereq::{self, PrereqStatus, PrereqsReport};

/// Tools the app can put on the machine on its own. The Cloudflare login is
/// deliberately not here: it needs a person to approve in a browser.
const AUTO_INSTALLABLE: [&str; 3] = ["node", "git", "wrangler"];

/// One thing the installer thread reports back.
enum InstallEvent {
    /// A line of the auto-install panel: the sentence, and whether it is good news.
    Line(String, bool),
    /// The pass is over, and whether anything failed.
    Done { failed: bool },
}

pub struct Prereq {
    report: Option<PrereqsReport>,
    /// What the app can do about each tool on this computer, worked out with
    /// the report so no button is drawn where the install cannot run.
    plans: Vec<prereq::InstallPlan>,
    error: Option<String>,
    check_rx: Option<Receiver<Result<(PrereqsReport, Vec<prereq::InstallPlan>), String>>>,
    install_rx: Option<Receiver<InstallEvent>>,
    /// The auto-install pass runs once per session.
    auto_ran: bool,
    /// Its lines stay on screen after it finishes, which is where the reason a
    /// tool could not be installed lives.
    auto_lines: Vec<(String, bool)>,
    /// A tool being installed from its own row, by name.
    installing: Option<String>,
    /// Whether the run in flight was started by a row's own button rather than
    /// by the automatic pass. The two end with different sentences.
    manual: bool,
    /// A toast for the window: the sentence, and whether it is a failure.
    pub toast: Option<(String, bool)>,
    booted: bool,
}

impl Default for Prereq {
    fn default() -> Self {
        Self {
            report: None,
            plans: Vec::new(),
            error: None,
            check_rx: None,
            install_rx: None,
            auto_ran: false,
            auto_lines: Vec::new(),
            installing: None,
            manual: false,
            toast: None,
            booted: false,
        }
    }
}

impl Prereq {
    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, _ctx: Arc<osler_core::Ctx>) {
        if !self.booted {
            self.booted = true;
            self.start_check();
        }
        self.poll(lang);
        // egui repaints on input only: while a probe or an install is running
        // the screen has to ask for the frame that shows the result.
        if self.check_rx.is_some() || self.install_rx.is_some() {
            ui.ctx().request_repaint_after(std::time::Duration::from_millis(120));
        }

        let rtl = lang.rtl();
        ui.with_layout(crate::screens::column(lang), |ui| {
            let mut refresh = false;
            header(ui, lang, theme, rtl, &mut refresh);
            ui.add_space(20.0);
            if refresh {
                self.start_check();
            }

            // `.card { padding: 1.5rem }` — the report's own card, holding the
            // banner and the rows.
            egui::Frame::NONE
                .fill(theme.surface())
                .stroke(egui::Stroke::new(1.0, theme.border()))
                .corner_radius(metrics::RADIUS_LG)
                .inner_margin(egui::Margin::symmetric(24, 24))
                .show(ui, |ui| {
                    ui.set_width(ui.available_width() - 2.0);
                    ui.with_layout(crate::screens::column(lang), |ui| {
                        self.body(ui, lang, theme);
                    });
                });
        });
    }

    fn body(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let Some(report) = self.report.clone() else {
            if let Some(error) = &self.error {
                ui.add(Label::new(error.clone()).color(theme.danger()));
            } else {
                ui.add(
                    Label::new(i18n::t(lang, "common.loading"))
                        .font(TextRole::Subheadline)
                        .color(theme.muted()),
                );
            }
            return;
        };

        banner(ui, lang, theme, report.all_satisfied);
        ui.add_space(16.0);

        if !self.auto_lines.is_empty() {
            auto_panel(ui, lang, theme, &self.auto_lines);
            ui.add_space(12.0);
        }

        let mut fix: Option<String> = None;
        let items = report.items.clone();
        for (index, item) in items.iter().enumerate() {
            if index > 0 {
                ui.add_space(12.0);
            }
            let plan = self.plan_for(&item.name).cloned();
            let manual = !item.satisfied && plan.as_ref().is_some_and(|plan| !plan.automatic);
            if item_row(ui, lang, theme, item, manual, self.installing.as_deref()) {
                fix = Some(item.name.clone());
            }
            if manual {
                if let Some(plan) = &plan {
                    manual_step(ui, lang, theme, item, plan);
                }
            }
        }
        if let Some(name) = fix {
            self.start_install(name, lang);
        }
    }

    fn start_check(&mut self) {
        if self.check_rx.is_some() {
            return;
        }
        self.error = None;
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let sent = prereq::check_prerequisites_sync_public().map(|report| {
                let plans = prereq::install_plans(&report.items);
                (report, plans)
            });
            let _ = tx.send(sent);
        });
        self.check_rx = Some(rx);
    }

    /// Install every missing tool the app can install on this computer, then
    /// check again. Once. A tool this computer has to install by hand is named
    /// in the same panel instead of being attempted and failing.
    fn maybe_auto_install(&mut self, lang: Lang) {
        if self.auto_ran {
            return;
        }
        let Some(report) = self.report.clone() else {
            return;
        };
        let mut automatic: Vec<String> = Vec::new();
        let mut by_hand: Vec<String> = Vec::new();
        for item in &report.items {
            if item.satisfied || !item.fixable || !AUTO_INSTALLABLE.contains(&item.name.as_str()) {
                continue;
            }
            match self.plan_for(&item.name) {
                Some(plan) if plan.automatic => automatic.push(item.name.clone()),
                _ => by_hand.push(item.name.clone()),
            }
        }
        if automatic.is_empty() && by_hand.is_empty() {
            return;
        }
        self.auto_ran = true;
        self.manual = false;
        for name in by_hand {
            let label = self
                .report
                .as_ref()
                .and_then(|report| report.items.iter().find(|item| item.name == name))
                .map(|item| label_for(lang, &item.name, &item.label))
                .unwrap_or(name);
            self.auto_lines.push((
                i18n::t_args(lang, "prereq.autoSkipped", &[("name", &label)]).to_string(),
                false,
            ));
        }
        if !automatic.is_empty() {
            self.start_install_many(automatic, lang);
        }
    }

    /// What the app can do about one tool here, from the plan that came with
    /// the report.
    fn plan_for(&self, name: &str) -> Option<&prereq::InstallPlan> {
        self.plans.iter().find(|plan| plan.name == name)
    }

    fn start_install(&mut self, name: String, lang: Lang) {
        if self.install_rx.is_some() {
            return;
        }
        self.installing = Some(name.clone());
        self.manual = true;
        self.start_install_many(vec![name], lang);
    }

    fn start_install_many(&mut self, names: Vec<String>, lang: Lang) {
        let (tx, rx) = std::sync::mpsc::channel();
        let labels: Vec<(String, String)> = {
            let report = self.report.clone();
            names
                .iter()
                .map(|name| {
                    let label = report
                        .as_ref()
                        .and_then(|report| report.items.iter().find(|item| &item.name == name))
                        .map(|item| label_for(lang, &item.name, &item.label))
                        .unwrap_or_else(|| name.clone());
                    (name.clone(), label)
                })
                .collect()
        };
        let lang_copy = lang;
        std::thread::spawn(move || {
            let mut failed = false;
            for (name, label) in labels {
                let starting = if name == "cloudflare_auth" {
                    i18n::t(lang_copy, "prereq.loginStarting").to_string()
                } else {
                    i18n::t_args(lang_copy, "prereq.autoInstalling", &[("name", &label)])
                };
                let _ = tx.send(InstallEvent::Line(starting, false));
                match prereq::install_prerequisite(&name) {
                    Ok(value) => {
                        let message = value
                            .get("message")
                            .and_then(|message| message.as_str())
                            .unwrap_or_default()
                            .to_string();
                        // The core's own sentence is English, and on success
                        // it says nothing the line above it does not; it is a
                        // reason only when something went wrong.
                        let _ = message;
                        let line = if name == "cloudflare_auth" {
                            i18n::t(lang_copy, "prereq.loginDone").to_string()
                        } else {
                            i18n::t_args(lang_copy, "prereq.autoDone", &[("name", &label)])
                        };
                        let _ = tx.send(InstallEvent::Line(line, true));
                    }
                    Err(error) => {
                        failed = true;
                        let _ = tx.send(InstallEvent::Line(
                            i18n::t_args(
                                lang_copy,
                                "prereq.autoFailed",
                                &[("name", &label), ("msg", &error)],
                            ),
                            false,
                        ));
                    }
                }
            }
            let _ = tx.send(InstallEvent::Done { failed });
        });
        self.install_rx = Some(rx);
    }

    fn poll(&mut self, lang: Lang) {
        use std::sync::mpsc::TryRecvError;
        if let Some(rx) = &self.check_rx {
            match rx.try_recv() {
                Ok(Ok((report, plans))) => {
                    self.check_rx = None;
                    self.report = Some(report);
                    self.plans = plans;
                    self.maybe_auto_install(lang);
                }
                Ok(Err(error)) => {
                    self.check_rx = None;
                    self.error = Some(error);
                }
                Err(TryRecvError::Empty) => {}
                Err(TryRecvError::Disconnected) => {
                    self.check_rx = None;
                    self.error = Some(i18n::t(lang, "prereq.checkFailed").to_string());
                }
            }
        }
        if let Some(rx) = &self.install_rx {
            let mut done = None;
            loop {
                match rx.try_recv() {
                    Ok(InstallEvent::Line(text, ok)) => self.auto_lines.push((text, ok)),
                    Ok(InstallEvent::Done { failed }) => {
                        done = Some(failed);
                        break;
                    }
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => {
                        done = Some(true);
                        break;
                    }
                }
            }
            if let Some(failed) = done {
                self.install_rx = None;
                self.installing = None;
                // A row's own button answers with what happened to that tool;
                // the automatic pass answers with what happened to the machine.
                let text = if self.manual {
                    self.auto_lines
                        .last()
                        .map(|(line, _)| line.clone())
                        .unwrap_or_else(|| i18n::t(lang, "common.saved").to_string())
                } else {
                    i18n::t(
                        lang,
                        if failed {
                            "prereq.autoSomeFailed"
                        } else {
                            "prereq.autoFinished"
                        },
                    )
                    .to_string()
                };
                self.toast = Some((text, failed));
                // A finished install changes what the probes will find, so the
                // screen checks again rather than showing the list it had.
                self.start_check();
            }
        }
    }
}


/// The tool's name in the window's language. The probes label themselves in
/// English ("Node.js (Runtime)"), which is the right thing for a log and the
/// wrong thing in an Arabic row, so the screen names them.
pub(crate) fn label_for(lang: Lang, name: &str, fallback: &str) -> String {
    let key = format!("prereq.label.{name}");
    let label = i18n::t(lang, &key);
    if label == key {
        fallback.to_string()
    } else {
        label.to_string()
    }
}

/// The banner: a wash of green when everything is there, of amber when
/// something is missing, with the reference's own two sentences.
fn banner(ui: &mut egui::Ui, lang: Lang, theme: Theme, all_satisfied: bool) {
    let (wash, line, glyph, glyph_color) = if all_satisfied {
        (
            egui::Color32::from_rgba_unmultiplied(34, 197, 94, 26),
            egui::Color32::from_rgba_unmultiplied(34, 197, 94, 77),
            "✓",
            theme.success(),
        )
    } else {
        (
            egui::Color32::from_rgba_unmultiplied(234, 179, 8, 26),
            egui::Color32::from_rgba_unmultiplied(234, 179, 8, 77),
            "!",
            theme.warning(),
        )
    };
    egui::Frame::NONE
        .fill(wash)
        .stroke(egui::Stroke::new(1.0, line))
        .corner_radius(metrics::RADIUS_LG)
        .inner_margin(egui::Margin::symmetric(20, 16))
        .show(ui, |ui| {
            ui.set_width(ui.available_width() - 2.0);
            ui.with_layout(crate::screens::column(lang), |ui| {
                row_ui(ui, lang, 26.0, |ui| {
                    let (mark, _) = ui.allocate_exact_size(Vec2::splat(20.0), Sense::hover());
                    let galley = crate::text::galley(ui, 
                        glyph.to_string(),
                        egui::FontId::proportional(18.0),
                        glyph_color,
                    );
                    ui.painter()
                        .galley(mark.center() - galley.size() / 2.0, galley, glyph_color);
                    ui.add_space(10.0);
                    let (text, _) = ui.allocate_exact_size(
                        Vec2::new(ui.available_width(), 26.0),
                        Sense::hover(),
                    );
                    let galley = crate::text::galley(ui, 
                        i18n::t(
                            lang,
                            if all_satisfied {
                                "prereq.allReady"
                            } else {
                                "prereq.someMissing"
                            },
                        )
                        .to_string(),
                        egui::FontId::new(15.0, egui::FontFamily::Name("inter-semibold".into())),
                        theme.text(),
                    );
                    let x = if lang.rtl() {
                        text.max.x - galley.size().x
                    } else {
                        text.min.x
                    };
                    ui.painter().galley(
                        egui::pos2(x, text.center().y - galley.size().y / 2.0),
                        galley,
                        theme.text(),
                    );
                });
                ui.add_space(2.0);
                ui.add(
                    Label::new(i18n::t(
                        lang,
                        if all_satisfied {
                            "prereq.allReadyDesc"
                        } else {
                            "prereq.someMissingDesc"
                        },
                    ))
                    .font(TextRole::Subheadline)
                    .text_size(13.0)
                    .color(theme.muted()),
                );
            });
        });
}

/// The auto-install pass's own panel: its title, then one line per tool.
fn auto_panel(ui: &mut egui::Ui, lang: Lang, theme: Theme, lines: &[(String, bool)]) {
    egui::Frame::NONE
        .fill(theme.surface())
        .stroke(egui::Stroke::new(1.0, theme.border()))
        .corner_radius(metrics::RADIUS)
        .inner_margin(egui::Margin::symmetric(20, 16))
        .show(ui, |ui| {
            ui.set_width(ui.available_width() - 2.0);
            ui.with_layout(crate::screens::column(lang), |ui| {
                ui.add(
                    Label::new(i18n::t(lang, "prereq.autoTitle"))
                        .font(TextRole::Headline)
                        .text_size(15.0),
                );
                ui.add_space(4.0);
                for (text, ok) in lines {
                    ui.add(
                        Label::new(text.clone())
                            .font(TextRole::Subheadline)
                            .text_size(13.0)
                            .color(if *ok { theme.success() } else { theme.muted() }),
                    );
                }
            });
        });
}

/// One tool: its badge, its name, the sentence that says what was found, the
/// version the probe read, and an Install / Fix button where the app can do it.
/// Returns true when that button was pressed.
fn item_row(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    item: &PrereqStatus,
    manual: bool,
    installing: Option<&str>,
) -> bool {
    let mut pressed = false;
    egui::Frame::NONE
        .fill(theme.surface())
        .stroke(egui::Stroke::new(1.0, theme.border()))
        .corner_radius(metrics::RADIUS)
        .inner_margin(egui::Margin::symmetric(20, 16))
        .show(ui, |ui| {
            ui.set_width(ui.available_width() - 2.0);
            ui.with_layout(crate::screens::column(lang), |ui| {
                row_ui(ui, lang, 34.0, |ui| {
                    // `.badge` at 24px wide: the tick or the cross, washed in
                    // the success or danger colour.
                    let (badge, _) = ui.allocate_exact_size(Vec2::new(24.0, 20.0), Sense::hover());
                    let (wash, ink) = if item.satisfied {
                        (
                            egui::Color32::from_rgba_unmultiplied(34, 197, 94, 31),
                            theme.success(),
                        )
                    } else {
                        (
                            egui::Color32::from_rgba_unmultiplied(239, 68, 68, 31),
                            theme.danger(),
                        )
                    };
                    ui.painter().rect(
                        badge,
                        metrics::RADIUS_SM,
                        wash,
                        egui::Stroke::NONE,
                        egui::StrokeKind::Inside,
                    );
                    let galley = crate::text::galley(ui, 
                        if item.satisfied { "✓" } else { "✗" }.to_string(),
                        egui::FontId::proportional(12.0),
                        ink,
                    );
                    ui.painter()
                        .galley(badge.center() - galley.size() / 2.0, galley, ink);
                    ui.add_space(12.0);

                    // The row's text block, and then, at the far end, the
                    // version and the button.
                    let tail = if !item.satisfied && item.fixable && !manual {
                        20.0 + 8.0 + measure_button(ui, action_label(lang, item))
                    } else {
                        0.0
                    };
                    let pill_text = version_text(lang, item);
                    let version_width = ui
                        .painter()
                        .layout_no_wrap(
                            pill_text.clone(),
                            egui::FontId::monospace(12.0),
                            theme.muted(),
                        )
                        .size()
                        .x;
                    let text_width =
                        (ui.available_width() - tail - version_width - 16.0).max(120.0);
                    let (text, _) =
                        ui.allocate_exact_size(Vec2::new(text_width, 34.0), Sense::hover());
                    let name = crate::text::galley(ui, 
                        label_for(lang, &item.name, &item.label),
                        egui::FontId::new(14.0, egui::FontFamily::Name("inter-semibold".into())),
                        theme.text(),
                    );
                    let detail = crate::text::galley(ui, 
                        detail_for(lang, item, manual),
                        egui::FontId::proportional(12.0),
                        theme.muted(),
                    );
                    let start = if lang.rtl() { text.max.x } else { text.min.x };
                    let name_x = if lang.rtl() {
                        start - name.size().x
                    } else {
                        start
                    };
                    let detail_x = if lang.rtl() {
                        start - detail.size().x
                    } else {
                        start
                    };
                    ui.painter().galley(
                        egui::pos2(name_x, text.top() + 2.0),
                        name,
                        theme.text(),
                    );
                    ui.painter().galley(
                        egui::pos2(detail_x, text.top() + 19.0),
                        detail,
                        theme.muted(),
                    );

                    ui.add_space(8.0);
                    let version_color = if item.satisfied {
                        theme.success()
                    } else {
                        theme.muted()
                    };
                    let (version_rect, _) = ui.allocate_exact_size(
                        Vec2::new(version_width, 34.0),
                        Sense::hover(),
                    );
                    let galley = crate::text::galley(ui, 
                        pill_text.clone(),
                        egui::FontId::monospace(12.0),
                        version_color,
                    );
                    ui.painter().galley(
                        egui::pos2(
                            version_rect.center().x - galley.size().x / 2.0,
                            version_rect.center().y - galley.size().y / 2.0,
                        ),
                        galley,
                        version_color,
                    );

                    if !item.satisfied && item.fixable && !manual {
                        ui.add_space(8.0);
                        let label = if installing == Some(item.name.as_str()) {
                            i18n::t(lang, "common.loading")
                        } else {
                            action_label(lang, item)
                        };
                        if crate::screens::content::primary_button_small_for(ui, theme, label) {
                            pressed = true;
                        }
                    }
                });
            });
        });
    pressed
}

fn measure_button(ui: &egui::Ui, label: &str) -> f32 {
    crate::text::galley(ui, 
            label.to_string(),
            egui::FontId::proportional(12.0),
            egui::Color32::WHITE,
        )
        .size()
        .x
        + 20.0
}

/// `helpers.prereqDetail` in the Tauri view: the sentence under each tool's name
/// says what the probe actually found, not just that it failed.
/// The pill's text. The core hands the login row the English word
/// "Unauthenticated", and that row is Arabic like the rest of the screen; a
/// tool's version is the version, whatever the language.
fn version_text(lang: Lang, item: &PrereqStatus) -> String {
    // The page prints the number the tool reports and nothing else: no leading
    // "v" ("22.24.0", not "v22.24.0"), and no label on the Cloudflare row, which
    // the page leaves bare. A later review comparing the two should not have to
    // work out which of these is drift.
    let _ = lang;
    if item.name == "cloudflare_auth" {
        return String::new();
    }
    plain_version(&item.version)
}

/// The number a tool reports, as the page prints it: no leading "v", and no
/// "git version " preamble, because the page shows the number alone.
pub(crate) fn plain_version(version: &str) -> String {
    let trimmed = version.trim();
    let trimmed = trimmed.strip_prefix("git version ").unwrap_or(trimmed);
    trimmed.trim_start_matches('v').to_string()
}

/// The row's own action. A missing tool is installed; the login row has
/// nothing to install, so its button says what it does: sign in.
fn action_label(lang: Lang, item: &PrereqStatus) -> &'static str {
    if lang.rtl() && item.name == "cloudflare_auth" {
        i18n::t(lang, "prereq.signIn")
    } else {
        i18n::t(lang, "prereq.fix")
    }
}

/// Why the app cannot install this tool here, and the exact step that does.
///
/// A row with no button would leave the person guessing, and a button that runs
/// into a permission error halfway is worse than one that was never drawn, so
/// this line carries the sentence and the command instead. The command is
/// painted left to right whatever the screen's language, because it is a token,
/// not a sentence.
fn manual_step(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    item: &PrereqStatus,
    plan: &prereq::InstallPlan,
) {
    let key = match plan.reason {
        Some(reason) => format!("prereq.manual.{}", reason.key()),
        None => String::new(),
    };
    let label = label_for(lang, &item.name, &item.label);
    ui.add_space(6.0);
    // `row_ui` follows the language, so the indent is on the leading edge in
    // Arabic as well as English and the step lines up under the row's text.
    row_ui(ui, lang, 34.0, |ui| {
        ui.add_space(44.0);
        ui.vertical(|ui| {
            if !key.is_empty() {
                ui.add(
                    Label::new(i18n::t_args(lang, &key, &[("name", &label)]))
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
        });
    });
    ui.add_space(6.0);
}

pub(crate) fn detail_for(lang: Lang, item: &PrereqStatus, manual: bool) -> String {
    let version = plain_version(&item.version);
    match item.name.as_str() {
        "node" => {
            if !item.installed {
                i18n::t(lang, "prereq.detail.nodeMissing").to_string()
            } else if item.satisfied {
                i18n::t_args(lang, "prereq.detail.nodeOk", &[("version", &version)])
            } else {
                i18n::t_args(lang, "prereq.detail.nodeOld", &[("version", &version)])
            }
        }
        "git" => {
            if item.installed {
                i18n::t_args(lang, "prereq.detail.gitOk", &[("version", &version)])
            } else {
                i18n::t(lang, "prereq.detail.gitMissing").to_string()
            }
        }
        "wrangler" => {
            if item.installed {
                i18n::t_args(lang, "prereq.detail.wranglerOk", &[("version", &version)])
            } else if manual {
                // The sentence the app would otherwise be promising a one-click
                // install for. On this computer it is the person's own step.
                i18n::t(lang, "prereq.detail.wranglerMissingManual").to_string()
            } else {
                i18n::t(lang, "prereq.detail.wranglerMissing").to_string()
            }
        }
        "cloudflare_auth" => i18n::t(
            lang,
            if item.satisfied {
                "prereq.detail.cfOk"
            } else if manual {
                "prereq.detail.cfMissingManual"
            } else {
                "prereq.detail.cfMissing"
            },
        )
        .to_string(),
        _ => item.details.clone(),
    }
}

/// `.view-header` with its action at the far end: the title and its sentence on
/// one side, Refresh on the other.
fn header(ui: &mut egui::Ui, lang: Lang, theme: Theme, rtl: bool, refresh: &mut bool) {
    let label = i18n::t(lang, "common.refresh");
    let button_width = measure_button(ui, label);
    row_ui(ui, lang, 30.0, |ui| {
        ui.add_space(2.0);
        let width = (ui.available_width() - button_width - 12.0).max(120.0);
        let (text_rect, _) = ui.allocate_exact_size(Vec2::new(width, 30.0), Sense::hover());
        let galley = crate::text::galley(ui, 
            i18n::t(lang, "prereq.title").to_string(),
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
        ui.add_space(12.0);
        if crate::screens::content::button_for(ui, theme, label) {
            *refresh = true;
        }
    });
    ui.add_space(4.0);
    let (line, _) = ui.allocate_exact_size(Vec2::new(ui.available_width(), 20.0), Sense::hover());
    let galley = crate::text::galley(ui, 
        i18n::t(lang, "prereq.subtitle").to_string(),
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
