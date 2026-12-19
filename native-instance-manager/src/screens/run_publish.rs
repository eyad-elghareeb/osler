// screens/run_publish.rs — Run & Publish: build, git, GitHub, deploy.
//
// The reference puts four views behind one tab bar and keeps them apart only by
// which function renders. This is the same shape: one screen, four tabs, and
// each tab is the view that used to be its own sidebar entry.
//
// What is real here: the git tab reads the project's own .git (remote, branch
// and `git status --porcelain`), the GitHub tab reads whether a token is in the
// project's config, and the build tab's preview address opens in the browser.
// The build tab really builds, starts and stops the project through the runner
// in osler-core, which is the same one the Tauri app calls. Everything that
// would commit, push, sign in or deploy answers with the name of the Tauri
// command that owns it, because those still live in the Tauri backend.
// NOT-WIRED.md is that list.

use std::path::PathBuf;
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
    pub const HEADER_TO_TABS: f32 = 18.0;
    pub const TABS_TO_CARD: f32 = 16.0;
    pub const CARD_GAP: f32 = 14.0;
    pub const CARD_PAD: f32 = 20.0;
    pub const FIELD_GAP: f32 = 12.0;
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tab {
    Build,
    Git,
    Github,
    Deploy,
}

impl Tab {
    const ORDER: [Tab; 4] = [Tab::Build, Tab::Git, Tab::Github, Tab::Deploy];

    fn label(self) -> &'static str {
        match self {
            Tab::Build => "runPublish.tab.build",
            Tab::Git => "runPublish.tab.git",
            Tab::Github => "runPublish.tab.github",
            Tab::Deploy => "runPublish.tab.deploy",
        }
    }
}

/// The page's Logs and Preview tabs inside the Build tab.
#[derive(Clone, Copy, PartialEq, Eq)]
enum BuildPanel {
    Logs,
    Preview,
}

pub struct RunPublish {
    tab: Tab,
    /// Which of the Build tab's two panels is in front.
    build_panel: BuildPanel,
    root: Option<PathBuf>,
    /// Read once per project from .git: the origin URL and the checked-out branch.
    remote: String,
    branch: String,
    /// `git status --porcelain` rows: (status, path).
    entries: Vec<(String, String)>,
    /// Whether a GitHub token exists, and the account it belongs to when the
    /// stored token recorded one. Never the token itself.
    token_set: bool,
    github_login: String,
    github_scopes: Vec<String>,
    /// The Cloudflare fields the config holds, and whether a token is saved.
    deploy_token_set: bool,
    account_id: String,
    project_name: String,
    worker_name: String,
    commit_msg: String,
    preview_url: String,
    /// The last command a button named, and the sentence that goes with it,
    /// painted inside the tab that was clicked rather than at the foot of the
    /// screen, where a taller window would leave it out of sight.
    note: Option<(String, String)>,
    note_tab: Option<Tab>,
    /// The shared runner, read each frame: a run started here or in the Tauri
    /// app fills the same slot, so both windows show the same build.
    runner_kind: String,
    runner_running: bool,
    runner_exit: Option<i32>,
    runner_stopped: bool,
    runner_lines: Vec<String>,
    runner_error: String,
    /// The repositories the GitHub tab last loaded, and why it could not when
    /// it could not. Read once per press, never polled.
    repos: Vec<(String, bool, String, String)>,
    repos_error: String,
    repos_asked: bool,
    /// What the last git action said when it failed. Git's own words, because
    /// "fatal: not a git repository" is the answer the owner needs.
    git_error: String,
    /// The pull requests the GitHub tab last loaded: number, title, state, who
    /// opened it, and the branch pair it would merge.
    prs: Vec<(String, String, String, String, String)>,
    prs_error: String,
    prs_asked: bool,
    /// The pull request form: a title and the two ends of the merge.
    pr_title: String,
    pr_head: String,
    pr_base: String,
    /// What the form said when the create failed or succeeded. Kept apart from
    /// `prs_error` so a complaint about the form appears under the button that
    /// caused it, not in the list card below.
    pr_form_error: String,
    /// What the Cloudflare connection test said, in the window's language.
    deploy_test: String,
    /// What one of the two npm-script deploys said. Its own slot, because its
    /// answer belongs under the card that holds those buttons.
    script_msg: String,
    /// A URL the last action produced, painted as its own left-to-right run: a
    /// link is a token, not a word in a sentence, and an Arabic sentence would
    /// reorder it.
    deploy_link: String,
    /// The shared deploy slot, read when the status button is pressed or a
    /// deploy is running: the same slot the Tauri app fills.
    deploy_snapshot: Option<(String, bool, bool, String, String, Vec<String>)>,
    deploy_asked: bool,
    deploy_review: Option<osler_core::deploy::PagesReview>,
    provider_job: Option<(std::path::PathBuf, std::sync::mpsc::Receiver<Result<String, String>>)>,
}

impl Default for RunPublish {
    fn default() -> Self {
        Self {
            tab: Tab::Build,
            build_panel: BuildPanel::Logs,
            root: None,
            remote: String::new(),
            branch: String::new(),
            entries: Vec::new(),
            token_set: false,
            github_login: String::new(),
            github_scopes: Vec::new(),
            deploy_token_set: false,
            account_id: String::new(),
            project_name: String::new(),
            worker_name: String::new(),
            commit_msg: String::new(),
            preview_url: "http://localhost:3000".to_string(),
            note: None,
            note_tab: None,
            runner_kind: String::new(),
            runner_running: false,
            runner_exit: None,
            runner_stopped: false,
            runner_lines: Vec::new(),
            runner_error: String::new(),
            repos: Vec::new(),
            repos_error: String::new(),
            repos_asked: false,
            git_error: String::new(),
            prs: Vec::new(),
            prs_error: String::new(),
            prs_asked: false,
            pr_title: String::new(),
            pr_head: String::new(),
            pr_base: String::new(),
            pr_form_error: String::new(),
            deploy_test: String::new(),
            script_msg: String::new(),
            deploy_link: String::new(),
            deploy_snapshot: None,
            deploy_asked: false,
            deploy_review: None,
            provider_job: None,
        }
    }
}

impl RunPublish {
    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<Ctx>) {
        self.change_root(ctx.root());
        self.poll_provider_job(lang);

        ui.with_layout(column(lang), |ui| {
            ui.add(Label::new(i18n::t(lang, "runPublish.title")).font(TextRole::Title));
            ui.add_space(6.0);
            ui.add(
                Label::new(i18n::t(lang, "runPublish.subtitle"))
                    .font(TextRole::Subheadline)
                    .color(theme.muted()),
            );
            ui.add_space(rhythm::HEADER_TO_TABS);

            row_ui(ui, lang, 30.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                for tab in Tab::ORDER {
                    let active = tab == self.tab;
                    if tab_button(ui, theme, i18n::t(lang, tab.label()), active) {
                        self.tab = tab;
                        self.note = None;
                    }
                }
            });
            ui.add_space(rhythm::TABS_TO_CARD);

            match self.tab {
                Tab::Build => self.build_tab(ui, lang, theme, &ctx),
                Tab::Git => self.git_tab(ui, lang, theme),
                Tab::Github => self.github_tab(ui, lang, theme),
                Tab::Deploy => self.deploy_tab(ui, lang, theme),
            }


        });
    }

    fn change_root(&mut self, root: Option<std::path::PathBuf>) {
        if root == self.root { return; }
        self.root = root;
        self.account_id.clear();
        self.project_name.clear();
        self.worker_name.clear();
        self.deploy_review = None;
        self.deploy_test.clear();
        self.deploy_link.clear();
        self.script_msg.clear();
        self.deploy_snapshot = None;
        self.deploy_asked = false;
        self.reload();
    }

    /// Read what the project itself says: the origin, the branch, the working
    /// tree, and which credentials its config holds. Called on project change
    /// and by the git tab's refresh.
    fn reload(&mut self) {
        self.remote.clear();
        self.branch.clear();
        self.entries.clear();
        self.token_set = false;
        self.deploy_token_set = false;
        let Some(root) = self.root.clone() else {
            return;
        };
        // One implementation, shared with the Tauri window: osler-core owns the
        // git reads now, so the two apps cannot disagree about what changed.
        self.remote = osler_core::git::remote(&root).unwrap_or_default();
        self.branch = osler_core::git::branch(&root).unwrap_or_default();
        self.entries = osler_core::git::status(&root)
            .map(|rows| {
                rows.into_iter()
                    .map(|e| (e.status, e.path))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        // The token is not a config key: both windows read it from the store
        // osler-core owns (github::read_stored_token), which is why asking the
        // config file for `github_token` would always answer "none saved" while
        // the Tauri app was signed in. Only whether one exists is ever reported.
        match osler_core::github::read_stored_token(self.root.as_deref()) {
            Some(stored) => {
                self.token_set = !stored.token.trim().is_empty();
                self.github_login = stored.login.clone();
                self.github_scopes = stored.scopes.clone();
            }
            None => {
                self.token_set = false;
                self.github_login.clear();
                self.github_scopes.clear();
            }
        }
        if let Ok(settings) = osler_core::deploy::read_config_checked(&root) {
            let fields = osler_core::deploy::display_fields(&root, &settings);
            self.deploy_token_set = fields["token_set"].as_bool().unwrap_or(false);
            if self.account_id.is_empty() { self.account_id = text_of(&fields, "account_id"); }
            if self.project_name.is_empty() { self.project_name = text_of(&fields, "project_name"); }
            if self.worker_name.is_empty() { self.worker_name = text_of(&fields, "worker_name"); }
        }
    }

    /// The answer to the last click, painted under the buttons of the tab that
    /// was clicked. The command name stays under it while the command is not
    /// moved yet, so the owner can see exactly what is left; it disappears with
    /// the note once the button does the real thing.
    fn paint_note(&self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        self.paint_note_for(ui, lang, theme, &[]);
    }

    /// The same, but only when the note belongs to one of these commands, so a
    /// card can answer directly under the buttons it owns.
    fn paint_note_for(
        &self,
        ui: &mut egui::Ui,
        lang: Lang,
        theme: Theme,
        commands: &[&str],
    ) {
        if self.note_tab != Some(self.tab) {
            return;
        }
        if !commands.is_empty()
            && !self
                .note
                .as_ref()
                .map(|(command, _)| commands.contains(&command.as_str()))
                .unwrap_or(false)
        {
            return;
        }
        let Some((command, sentence)) = self.note.clone() else {
            return;
        };
        ui.add_space(12.0);
        note_box(ui, lang, theme, &sentence, theme.palette().surface_2, theme.muted());
        ui.add_space(6.0);
        ui.add(
            Label::new(command)
                .text_size(11.0)
                .color(theme.muted()),
        );
    }

    fn build_tab(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: &Arc<Ctx>) {
        let mut pressed: Option<&'static str> = None;
        self.poll_runner(lang);

        // The page draws this tab as one column: its own heading, one action
        // row with the address on the right, the note, then Logs and Preview
        // over a single panel. No cards in between.
        ui.add(
            Label::new(i18n::t(lang, "build.title"))
                .font(TextRole::Title2)
                .text_size(24.0),
        );
        ui.add_space(2.0);
        ui.add(
            Label::new(i18n::t(lang, "build.subtitle"))
                .text_size(13.0)
                .color(theme.muted()),
        );
        ui.add_space(14.0);

        row_ui(ui, lang, 32.0, |ui| {
            ui.spacing_mut().item_spacing.x = 8.0;
            if primary_button(ui, theme, i18n::t(lang, "build.runBuild")) {
                pressed = Some("run_build");
            }
            if secondary_button(ui, theme, i18n::t(lang, "build.runStart")) {
                pressed = Some("run_start");
            }
            if danger_button(ui, theme, i18n::t(lang, "build.stop")) {
                pressed = Some("stop_runner");
            }
            // The address sits at the far end of the row, as the page has it,
            // and Clear logs after it.
            let clear = i18n::t(lang, "build.clear");
            let galley = crate::text::galley(
                ui,
                clear.to_string(),
                egui::FontId::proportional(13.0),
                theme.text(),
            );
            let field_width = 200.0;
            let spare = (ui.available_width() - field_width - galley.size().x - 40.0).max(0.0);
            ui.add_space(spare);
            egui::Frame::NONE
                .fill(theme.surface())
                .stroke(egui::Stroke::new(1.0, theme.border()))
                .corner_radius(metrics::RADIUS_SM)
                .inner_margin(egui::Margin::symmetric(8, 4))
                .show(ui, |ui| {
                    ui.add_sized(
                        [field_width - 16.0, 18.0],
                        egui::TextEdit::singleline(&mut self.preview_url)
                            .hint_text("http://localhost:3000")
                            .frame(egui::Frame::NONE)
                            .text_color(theme.text())
                            .font(egui::FontId::proportional(13.0)),
                    );
                });
            ui.add_space(8.0);
            if ghost_button(ui, theme, clear) {
                pressed = Some("clear");
            }
        });
        ui.add_space(8.0);
        ui.add(
            Label::new(i18n::t(lang, "build.note"))
                .text_size(12.0)
                .color(theme.muted()),
        );
        ui.add_space(10.0);

        // Logs | Preview, with the page's underline under the one in front.
        row_ui(ui, lang, 30.0, |ui| {
            ui.spacing_mut().item_spacing.x = 4.0;
            if underline_tab(ui, lang, theme, i18n::t(lang, "build.tabLogs"), self.build_panel == BuildPanel::Logs) {
                self.build_panel = BuildPanel::Logs;
            }
            if underline_tab(ui, lang, theme, i18n::t(lang, "build.tabPreview"), self.build_panel == BuildPanel::Preview) {
                self.build_panel = BuildPanel::Preview;
            }
        });
        ui.add_space(8.0);

        match self.build_panel {
            BuildPanel::Logs => {
                egui::Frame::NONE
                    .fill(theme.palette().surface_2)
                    .corner_radius(metrics::RADIUS_SM)
                    .inner_margin(egui::Margin::symmetric(12, 10))
                    .show(ui, |ui| {
                        ui.set_width((ui.available_width() - 26.0).max(200.0));
                        ui.set_min_height((ui.available_height() - 20.0).max(220.0));
                        if self.runner_lines.is_empty() {
                            ui.add(
                                Label::new(i18n::t(lang, "build.empty"))
                                    .text_size(12.0)
                                    .color(theme.muted()),
                            );
                        } else {
                            // Log lines are Latin program output: each painted as one
                            // left-to-right run, never through the sentence bidi pass,
                            // or an underscore in a path splits the line.
                            for line in self.runner_lines.iter().rev().take(60).rev() {
                                crate::text::label_ltr(ui, line.clone(), 11.5, theme.muted());
                            }
                        }
                    });
            }
            BuildPanel::Preview => {
                // The old app draws the running site inside this panel because
                // it is itself a webview. This window is not, so the panel says
                // what it is and hands the address to the browser. Recorded in
                // STATE.md as a capability the replacement does not have.
                egui::Frame::NONE
                    .fill(theme.palette().surface_2)
                    .corner_radius(metrics::RADIUS_SM)
                    .inner_margin(egui::Margin::symmetric(12, 12))
                    .show(ui, |ui| {
                        ui.set_width((ui.available_width() - 26.0).max(200.0));
                        ui.set_min_height((ui.available_height() - 24.0).max(220.0));
                        ui.add(
                            Label::new(i18n::t(lang, "build.previewNoFrame"))
                                .text_size(12.0)
                                .color(theme.muted()),
                        );
                        ui.add_space(10.0);
                        if secondary_button(ui, theme, i18n::t(lang, "build.openInBrowser")) {
                            let url = self.preview_url.trim().to_string();
                            if !url.is_empty() {
                                let _ = ctx.platform().open_url(&url);
                            }
                        }
                    });
            }
        }

        if let Some(command) = pressed {
            match command {
                "run_build" => self.start_run("build", lang),
                "run_start" => self.start_run("start", lang),
                "stop_runner" => {
                    osler_core::runner::stop();
                    self.note = None;
                }
                // The last control clears the log, it is not a command.
                _ => self.runner_lines.clear(),
            }
        }
        // A running build writes lines from another thread; without this the
        // window would sit on the frame it last painted.
        if self.runner_running {
            ui.ctx()
                .request_repaint_after(std::time::Duration::from_millis(500));
        }
        self.paint_note(ui, lang, theme);
    }

    /// Read the shared runner into the fields the console paints.
    ///
    /// The core writes its exit line in English because the Tauri app's log is
    /// English; here that line is a sentence we wrote, so it is painted in the
    /// window's language and matches the status line above the log.
    fn poll_runner(&mut self, lang: Lang) {
        let s = osler_core::runner::status();
        self.runner_kind = s.kind;
        self.runner_running = s.running;
        self.runner_exit = s.exit_code;
        self.runner_stopped = s.stop_requested;
        let stopped = s.stop_requested;
        let code = s.exit_code;
        self.runner_lines = s
            .logs
            .into_iter()
            .map(|l| {
                if l.stream == "exit" {
                    if stopped {
                        return i18n::t(lang, "build.status.stopped").to_string();
                    }
                    if let Some(code) = code {
                        return i18n::t(lang, "build.status.exited")
                            .replace("{n}", &code.to_string());
                    }
                    return l.text;
                }
                if l.stream == "stderr" {
                    format!("! {}", l.text)
                } else {
                    l.text
                }
            })
            .collect();
    }

    fn start_run(&mut self, kind: &str, lang: Lang) {
        self.note = None;
        let Some(root) = self.root.clone() else {
            self.runner_error = i18n::t(lang, "build.noProject").to_string();
            return;
        };
        match osler_core::runner::spawn(kind, &root) {
            Ok(()) => self.runner_error.clear(),
            Err(e) => self.runner_error = e,
        }
        self.poll_runner(lang);
    }

    /// What the console says above the log: one sentence, chosen by the state of
    /// the run rather than assembled from parts.
    fn runner_status_text(&self, lang: Lang) -> String {
        if !self.runner_error.is_empty() {
            return i18n::t(lang, "build.status.failed").replace("{e}", &self.runner_error);
        }
        if self.runner_running {
            let kind = match self.runner_kind.as_str() {
                "start" => i18n::t(lang, "build.kind.start"),
                _ => i18n::t(lang, "build.kind.build"),
            };
            return i18n::t(lang, "build.status.running").replace("{k}", kind);
        }
        if self.runner_stopped {
            return i18n::t(lang, "build.status.stopped").to_string();
        }
        if let Some(code) = self.runner_exit {
            return i18n::t(lang, "build.status.exited").replace("{n}", &code.to_string());
        }
        i18n::t(lang, "build.status.idle").to_string()
    }

    fn git_tab(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let mut pressed: Option<&'static str> = None;
        let mut refresh = false;
        let remote = if self.remote.is_empty() {
            i18n::t(lang, "git.remoteNotSet").to_string()
        } else {
            self.remote.clone()
        };
        let branch = if self.branch.is_empty() {
            i18n::t(lang, "git.branchNotSet").to_string()
        } else {
            self.branch.clone()
        };
        let entries = self.entries.clone();

        card(ui, lang, theme, |ui| {
            fact_row(ui, lang, theme, "git.remote", &remote);
            fact_row(ui, lang, theme, "git.branch", &branch);
            // Arabic counts 1, 2 and 3-10 differently, so the three forms are
            // separate strings rather than a number dropped into one sentence.
            let summary = match entries.len() {
                0 => i18n::t(lang, "git.status.clean").to_string(),
                1 => i18n::t(lang, "git.status.one").to_string(),
                2 => i18n::t(lang, "git.status.two").to_string(),
                n => i18n::t(lang, "git.status.dirty").replace("{n}", &n.to_string()),
            };
            ui.add_space(4.0);
            ui.add(
                Label::new(summary)
                    .text_size(12.0)
                    .color(theme.text()),
            );
            ui.add_space(4.0);
            ui.add(
                Label::new(i18n::t(lang, "git.readFromDisk"))
                    .text_size(11.0)
                    .color(theme.muted()),
            );
            ui.add_space(10.0);
            row_ui(ui, lang, 34.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                if secondary_button(ui, theme, i18n::t(lang, "git.refresh")) {
                    refresh = true;
                }
                if secondary_button(ui, theme, i18n::t(lang, "git.stageAll")) {
                    pressed = Some("git_add");
                }
            });
        });
        ui.add_space(rhythm::CARD_GAP);

        card(ui, lang, theme, |ui| {
            if entries.is_empty() {
                ui.add(
                    Label::new(i18n::t(lang, "git.empty"))
                        .text_size(12.0)
                        .color(theme.muted()),
                );
            } else {
                ui.add(
                    Label::new(i18n::t(lang, "git.colWhatChanged"))
                        .text_size(11.0)
                        .color(theme.muted()),
                );
                ui.add_space(6.0);
                for (status, path) in entries.iter().take(14) {
                    row_ui(ui, lang, 22.0, |ui| {
                        ui.spacing_mut().item_spacing.x = 10.0;
                        ui.add(
                            Label::new(status.clone())
                                .text_size(11.0)
                                .color(theme.muted()),
                        );
                        ui.add(
                            Label::new(path.clone())
                                .text_size(12.0)
                                .color(theme.text()),
                        );
                    });
                }
                if entries.len() > 14 {
                    ui.add_space(4.0);
                    ui.add(
                        Label::new(format!("+{}", entries.len() - 14))
                            .text_size(11.0)
                            .color(theme.muted()),
                    );
                }
            }
        });
        ui.add_space(rhythm::CARD_GAP);

        card(ui, lang, theme, |ui| {
            text_field(
                ui,
                lang,
                theme,
                "git.commitPlaceholder",
                &mut self.commit_msg,
            );
            row_ui(ui, lang, 34.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                if primary_button(ui, theme, i18n::t(lang, "git.commit")) {
                    pressed = Some("git_commit");
                }
                if secondary_button(ui, theme, i18n::t(lang, "git.push")) {
                    pressed = Some("git_push");
                }
                if secondary_button(ui, theme, i18n::t(lang, "git.pull")) {
                    pressed = Some("git_pull");
                }
            });
            if entries.is_empty() {
                ui.add_space(8.0);
                ui.add(
                    Label::new(i18n::t(lang, "git.nothingStaged"))
                        .text_size(12.0)
                        .color(theme.muted()),
                );
            }
        });

        if !self.git_error.is_empty() {
            ui.add_space(rhythm::CARD_GAP);
            card(ui, lang, theme, |ui| {
                crate::text::label_ltr(ui, self.git_error.clone(), 12.0, theme.muted());
            });
        }

        if refresh {
            self.reload();
        }
        if let Some(command) = pressed {
            match command {
                "git_add" => self.git_action(lang, "git.fail.add", |root| {
                    osler_core::git::add(root, &["-A".to_string()]).map(|_| ())
                }),
                "git_commit" => {
                    let msg = self.commit_msg.clone();
                    self.git_action(lang, "git.fail.commit", move |root| {
                        osler_core::git::commit(root, &msg).map(|_| ())
                    })
                }
                "git_push" => self.git_action(lang, "git.fail.push", |root| {
                    osler_core::git::push(root).map(|_| ()).map_err(|f| f.detail)
                }),
                "git_pull" => self.git_action(lang, "git.fail.pull", |root| {
                    osler_core::git::pull(root).map(|_| ()).map_err(|f| f.detail)
                }),
                _ => {
                    self.note_tab = Some(self.tab);
                    self.note = Some((command.to_string(), describe_command(command, lang)))
                }
            }
        }
        self.paint_note(ui, lang, theme);
    }

    /// Run one git action against the project, then reload the working tree so
    /// the screen shows what the action did rather than what it hoped.
    fn git_action(
        &mut self,
        lang: Lang,
        failure_key: &str,
        action: impl FnOnce(&std::path::Path) -> Result<(), String>,
    ) {
        self.note = None;
        let Some(root) = self.root.clone() else {
            self.git_error = i18n::t(lang, "build.noProject").to_string();
            return;
        };
        match action(&root) {
            Ok(()) => {
                self.git_error.clear();
                self.reload();
            }
            // The wrapper sentence is ours, in the window's language; git's own
            // words stay as they came, in the brackets.
            Err(detail) => {
                self.git_error = i18n::t(lang, failure_key).replace("{detail}", &detail)
            }
        }
    }

    fn github_tab(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let mut pressed: Option<&'static str> = None;
        // The stored token records the account it belongs to, so the tab can say
        // who is signed in instead of only that something is saved.
        let account = if self.token_set && !self.github_login.is_empty() {
            i18n::t(lang, "github.signedInAs").replace("{login}", &self.github_login)
        } else if self.token_set {
            i18n::t(lang, "github.tokenSet").to_string()
        } else {
            i18n::t(lang, "github.tokenMissing").to_string()
        };
        let scopes = if self.token_set && !self.github_scopes.is_empty() {
            Some(i18n::t(lang, "github.scopes").replace("{scopes}", &self.github_scopes.join(", ")))
        } else {
            None
        };

        card(ui, lang, theme, |ui| {
            ui.add(
                Label::new(i18n::t(lang, "github.account"))
                    .font(TextRole::Subheadline)
                    .color(theme.text()),
            );
            ui.add_space(6.0);
            ui.add(
                Label::new(account.clone())
                    .text_size(12.0)
                    .color(theme.muted()),
            );
            if let Some(scopes) = scopes.clone() {
                ui.add_space(4.0);
                ui.add(
                    Label::new(scopes)
                        .text_size(11.0)
                        .color(theme.muted()),
                );
            }
            ui.add_space(10.0);
            row_ui(ui, lang, 34.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                if primary_button(ui, theme, i18n::t(lang, "github.signIn")) {
                    pressed = Some("gh_sign_in");
                }
                if secondary_button(ui, theme, i18n::t(lang, "github.signOut")) {
                    pressed = Some("gh_sign_out");
                }
                if secondary_button(ui, theme, i18n::t(lang, "github.repos")) {
                    pressed = Some("gh_list_user_repos");
                }
                if secondary_button(ui, theme, i18n::t(lang, "github.prs")) {
                    pressed = Some("gh_list_prs");
                }
            });
        });
        ui.add_space(rhythm::CARD_GAP);

        // Opening a pull request needs three answers, so the button has a form
        // in front of it rather than sending a request with nothing in it.
        card(ui, lang, theme, |ui| {
            text_field(ui, lang, theme, "github.pr.title", &mut self.pr_title);
            text_field(ui, lang, theme, "github.pr.head", &mut self.pr_head);
            text_field(ui, lang, theme, "github.pr.base", &mut self.pr_base);
            row_ui(ui, lang, 34.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                if secondary_button(ui, theme, i18n::t(lang, "github.createPr")) {
                    pressed = Some("gh_create_pr");
                }
            });
            if !self.pr_form_error.is_empty() {
                ui.add_space(8.0);
                ui.add(
                    Label::new(self.pr_form_error.clone())
                        .text_size(12.0)
                        .color(theme.text()),
                );
            }
            ui.add_space(8.0);
            ui.add(
                Label::new(i18n::t(lang, "github.pr.note"))
                    .text_size(11.0)
                    .color(theme.muted()),
            );
        });

        // The list itself, once it has been asked for: name, visibility and when
        // it last changed. Names are Latin identifiers, so each is painted as
        // one LTR run.
        if self.repos_asked {
            ui.add_space(rhythm::CARD_GAP);
            card(ui, lang, theme, |ui| {
                ui.add(
                    Label::new(i18n::t(lang, "github.repos.title"))
                        .font(TextRole::Subheadline)
                        .color(theme.text()),
                );
                ui.add_space(6.0);
                if !self.repos_error.is_empty() {
                    ui.add(
                        Label::new(self.repos_error.clone())
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                } else if self.repos.is_empty() {
                    ui.add(
                        Label::new(i18n::t(lang, "github.repos.empty"))
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                } else {
                    for (name, private, updated, description) in self.repos.iter().take(30) {
                        // Name and date are both Latin tokens, so they share one
                        // left-to-right run: inside the Arabic sentence the date
                        // came out as 17-12-2026 instead of 2026-12-17.
                        crate::text::label_ltr(
                            ui,
                            format!("{name}  ·  {updated}"),
                            13.0,
                            theme.text(),
                        );
                        let visibility = if *private {
                            i18n::t(lang, "github.repos.private")
                        } else {
                            i18n::t(lang, "github.repos.public")
                        };
                        let line = if description.is_empty() {
                            visibility.to_string()
                        } else {
                            format!("{visibility} · {description}")
                        };
                        ui.add(Label::new(line).text_size(11.0).color(theme.muted()));
                        ui.add_space(6.0);
                    }
                }
            });
        }

        // The pull requests, once they have been asked for.
        if self.prs_asked {
            ui.add_space(rhythm::CARD_GAP);
            card(ui, lang, theme, |ui| {
                ui.add(
                    Label::new(i18n::t(lang, "github.prs.title"))
                        .font(TextRole::Subheadline)
                        .color(theme.text()),
                );
                ui.add_space(6.0);
                if !self.prs_error.is_empty() {
                    ui.add(
                        Label::new(self.prs_error.clone())
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                } else if self.prs.is_empty() {
                    ui.add(
                        Label::new(i18n::t(lang, "github.prs.empty"))
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                } else {
                    for (number, title, state, branches, user) in self.prs.iter().take(20) {
                        // "#12 · Update from main" is a token plus a sentence:
                        // the number is painted as one LTR run with the title.
                        crate::text::label_ltr(
                            ui,
                            format!("#{number} · {title}"),
                            13.0,
                            theme.text(),
                        );
                        let line = if user.is_empty() {
                            format!("{state} · {branches}")
                        } else {
                            format!("{state} · {branches} · {user}")
                        };
                        ui.add(Label::new(line).text_size(11.0).color(theme.muted()));
                        ui.add_space(6.0);
                    }
                }
            });
        }

        if let Some(command) = pressed {
            match command {
                "gh_list_user_repos" => self.load_repos(lang),
                "gh_list_prs" => self.load_prs(lang),
                "gh_create_pr" => self.open_pr(lang),
                _ => {
                    self.note_tab = Some(self.tab);
                    self.note = Some((command.to_string(), describe_command(command, lang)))
                }
            }
        }
        self.paint_note(ui, lang, theme);
    }

    /// Read the repository list through the core, which owns the request and the
    /// field mapping. The token comes from the same stored credential the Tauri
    /// app uses, and is never shown.
    fn load_repos(&mut self, lang: Lang) {
        self.note = None;
        self.repos_asked = true;
        self.repos.clear();
        let stored = osler_core::github::read_stored_token(self.root.as_deref());
        let Some(stored) = stored.filter(|s| !s.token.trim().is_empty()) else {
            self.repos_error = i18n::t(lang, "github.repos.notSignedIn").to_string();
            return;
        };
        match osler_core::github::list_user_repos(&stored.token, 50) {
            Ok(repos) => {
                self.repos_error.clear();
                self.repos = repos
                    .into_iter()
                    .map(|r| (r.full_name, r.private, short_date(&r.updated_at), r.description))
                    .collect();
            }
            Err(e) => self.repos_error = self.repos_error_text(lang, &e),
        }
    }

    /// Read the pull requests of the repository this project points at. The
    /// repository comes from the remote, which is the only thing the project
    /// itself knows.
    fn load_prs(&mut self, lang: Lang) {
        self.note = None;
        self.prs_asked = true;
        self.prs.clear();
        self.prs_error.clear();
        let remote = match self.root.as_deref() {
            Some(root) => osler_core::git::remote(root).unwrap_or_default(),
            None => String::new(),
        };
        let Some((owner, repo)) = osler_core::github::parse_owner_repo(&remote) else {
            self.prs_error = i18n::t(lang, "github.prs.needsRemote").to_string();
            return;
        };
        let Some(stored) = osler_core::github::read_stored_token(self.root.as_deref())
            .filter(|s| !s.token.trim().is_empty())
        else {
            self.prs_error = i18n::t(lang, "github.repos.notSignedIn").to_string();
            return;
        };
        match osler_core::github::list_pulls(&stored.token, &owner, &repo, "open") {
            Ok(pulls) => {
                self.prs = pulls
                    .into_iter()
                    .map(|p| {
                        let state = if p.draft {
                            i18n::t(lang, "github.prs.draft").to_string()
                        } else if p.state == "closed" {
                            i18n::t(lang, "github.prs.closed").to_string()
                        } else {
                            i18n::t(lang, "github.prs.open").to_string()
                        };
                        let number = match p.number.as_i64() {
                            Some(n) => n.to_string(),
                            None => "?".to_string(),
                        };
                        (
                            number,
                            p.title,
                            state,
                            format!("{} ← {}", p.base, p.head),
                            p.user,
                        )
                    })
                    .collect();
            }
            Err(e) => self.prs_error = self.repos_error_text(lang, &e),
        }
    }

    /// Open a pull request on the repository this project points at, then
    /// reload the list so the new one is on the screen it was created from.
    fn open_pr(&mut self, lang: Lang) {
        self.note = None;
        let remote = match self.root.as_deref() {
            Some(root) => osler_core::git::remote(root).unwrap_or_default(),
            None => String::new(),
        };
        let Some((owner, repo)) = osler_core::github::parse_owner_repo(&remote) else {
            self.pr_form_error = i18n::t(lang, "github.prs.needsRemote").to_string();
            return;
        };
        let Some(stored) = osler_core::github::read_stored_token(self.root.as_deref())
            .filter(|s| !s.token.trim().is_empty())
        else {
            self.pr_form_error = i18n::t(lang, "github.repos.notSignedIn").to_string();
            return;
        };
        // The branch the project is on is the likely target, so it fills the
        // field when the owner has not typed one.
        let base = if self.pr_base.trim().is_empty() {
            self.branch.clone()
        } else {
            self.pr_base.trim().to_string()
        };
        match osler_core::github::create_pull(
            &stored.token,
            &owner,
            &repo,
            &self.pr_title,
            &self.pr_head,
            &base,
            None,
        ) {
            Ok(created) => {
                let number = created
                    .number
                    .as_i64()
                    .map(|n| n.to_string())
                    .unwrap_or_else(|| "?".to_string());
                self.pr_form_error = i18n::t(lang, "github.pr.created")
                    .replace("{n}", &number)
                    .replace("{title}", &created.title);
                self.pr_title.clear();
                self.pr_head.clear();
                self.prs_asked = true;
                self.load_prs(lang);
            }
            Err(e) => self.pr_form_error = self.repos_error_text(lang, &e),
        }
    }

    /// The refusal sentence in the window's language. The status stays in the
    /// brackets because it is the provider's, not ours.
    fn repos_error_text(&self, lang: Lang, e: &osler_core::github::ReposError) -> String {
        use osler_core::github::ReposError as R;
        match e {
            R::Unauthorized => i18n::t(lang, "github.repos.err.401").to_string(),
            R::Forbidden => i18n::t(lang, "github.repos.err.403").to_string(),
            R::NotFound => i18n::t(lang, "github.repos.err.404").to_string(),
            R::Status(code) => i18n::t(lang, "github.repos.err.other")
                .replace("{code}", &code.to_string()),
            R::Unreachable => i18n::t(lang, "github.repos.err.unreachable").to_string(),
            R::NotJson => i18n::t(lang, "github.repos.err.notJson").to_string(),
            R::NotAList => i18n::t(lang, "github.repos.err.notList").to_string(),
            R::NotAPullList => i18n::t(lang, "github.prs.err.notList").to_string(),
            R::MissingTitle => i18n::t(lang, "github.pr.err.title").to_string(),
            R::MissingBranches => i18n::t(lang, "github.pr.err.branches").to_string(),
            // The core writes this one itself, and it is about the caller's own
            // input rather than about GitHub, so it is shown as it came.
            R::Invalid(why) => why.clone(),
        }
    }

    fn deploy_tab(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let mut pressed: Option<&'static str> = None;
        let token_line = i18n::t(
            lang,
            if self.deploy_token_set {
                "deploy.tokenSet"
            } else {
                "deploy.tokenMissing"
            },
        )
        .to_string();

        card(ui, lang, theme, |ui| {
            ui.add(
                Label::new(i18n::t(lang, "deploy.cloudflare"))
                    .font(TextRole::Subheadline)
                    .color(theme.text()),
            );
            ui.add_space(6.0);
            ui.add(
                Label::new(token_line.clone())
                    .text_size(12.0)
                    .color(theme.muted()),
            );
            ui.add_space(10.0);
            text_field(ui, lang, theme, "deploy.account", &mut self.account_id);
            text_field(ui, lang, theme, "deploy.project", &mut self.project_name);
            text_field(ui, lang, theme, "deploy.worker", &mut self.worker_name);
            row_ui(ui, lang, 34.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                // Save and Test are plain buttons and Deploy is the primary
                // one, which is the reference's row: two primary buttons side
                // by side would read as two equal actions.
                if secondary_button(ui, theme, i18n::t(lang, "deploy.save")) {
                    pressed = Some("set_deploy_config");
                }
                if secondary_button(ui, theme, i18n::t(lang, "deploy.test")) {
                    pressed = Some("test_deploy_connection");
                }
                // The reference's third button in this row: the provider deploy,
                // which pushes the branch, then Pages, then the Worker.
                if self.provider_job.is_none() && primary_button(ui, theme, i18n::t(lang, "deploy.deployNow")) {
                    pressed = Some("review_deploy");
                }
            });
            ui.add_space(8.0);
            ui.add(
                Label::new(i18n::t(lang, "deploy.secretNote"))
                    .text_size(11.0)
                    .color(theme.muted()),
            );
            if let Some(review) = &self.deploy_review {
                ui.add_space(8.0);
                ui.add(Label::new(i18n::t(lang, "deploy.reviewTarget")).text_size(12.0).color(theme.text()));
                crate::text::label_ltr(ui, review.root.display().to_string(), 12.0, theme.text());
                crate::text::label_ltr(ui, format!("{} / {} / {}", review.account, review.project, review.branch), 12.0, theme.text());
                crate::text::label_ltr(ui, review.origin.clone(), 12.0, theme.muted());
                crate::text::label_ltr(ui, review.revision.clone(), 12.0, theme.muted());
                if let Some(worker) = &review.worker {
                    crate::text::label_ltr(ui, worker.display().to_string(), 12.0, theme.muted());
                }
                row_ui(ui, lang, 34.0, |ui| {
                    if primary_button(ui, theme, i18n::t(lang, "deploy.confirmTarget")) {
                        pressed = Some("deploy_now");
                    }
                    if secondary_button(ui, theme, i18n::t(lang, "common.cancel")) {
                        pressed = Some("cancel_deploy_review");
                    }
                });
            }
            // What the connection test or the deployment said, in this card.
            if !self.deploy_test.is_empty() {
                ui.add_space(8.0);
                ui.add(
                    Label::new(self.deploy_test.clone())
                        .text_size(12.0)
                        .color(theme.text()),
                );
            }
            if !self.deploy_link.is_empty() {
                ui.add_space(2.0);
                crate::text::label_ltr(ui, self.deploy_link.clone(), 12.0, theme.text());
            }
            // The answer to this card's buttons, under this card.
            self.paint_note_for(
                ui,
                lang,
                theme,
                &[
                    "set_deploy_config",
                    "test_deploy_connection",
                    "deploy_now",
                ],
            );
        });
        ui.add_space(rhythm::CARD_GAP);

        // The project's own npm scripts. They run npm and wrangler on this
        // machine, which is why the reference keeps them in their own card with
        // the reason on it: they skip the dry run and the preflight.
        card(ui, lang, theme, |ui| {
            ui.add(
                Label::new(i18n::t(lang, "deploy.localCli"))
                    .font(TextRole::Subheadline)
                    .color(theme.text()),
            );
            ui.add_space(6.0);
            ui.add(
                Label::new(i18n::t(lang, "deploy.localCliNote"))
                    .text_size(12.0)
                    .color(theme.muted()),
            );
            ui.add_space(10.0);
            row_ui(ui, lang, 34.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                if secondary_button(ui, theme, i18n::t(lang, "deploy.pagesBtn")) {
                    pressed = Some("deploy_pages_cli");
                }
                if secondary_button(ui, theme, i18n::t(lang, "deploy.workerBtn")) {
                    pressed = Some("deploy_worker_cli");
                }
            });
            if !self.script_msg.is_empty() {
                ui.add_space(8.0);
                ui.add(
                    Label::new(self.script_msg.clone())
                        .text_size(12.0)
                        .color(theme.text()),
                );
            }
            self.paint_note_for(ui, lang, theme, &["deploy_pages_cli", "deploy_worker_cli"]);
        });
        ui.add_space(rhythm::CARD_GAP);

        card(ui, lang, theme, |ui| {
            row_ui(ui, lang, 34.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                if secondary_button(ui, theme, i18n::t(lang, "deploy.dispatch")) {
                    pressed = Some("gh_dispatch_deploy");
                }
                if secondary_button(ui, theme, i18n::t(lang, "deploy.status")) {
                    pressed = Some("deploy_status");
                }
                if secondary_button(ui, theme, i18n::t(lang, "deploy.stop")) {
                    pressed = Some("stop_runner");
                }
            });
            self.paint_note_for(
                ui,
                lang,
                theme,
                &["gh_dispatch_deploy", "deploy_status", "stop_runner"],
            );
        });

        // What the shared deploy slot says, once it has been asked for. A
        // deploy started in either window shows here, because it is one slot.
        if self.deploy_asked {
            ui.add_space(rhythm::CARD_GAP);
            card(ui, lang, theme, |ui| {
                ui.add(
                    Label::new(i18n::t(lang, "deploy.status.title"))
                        .font(TextRole::Subheadline)
                        .color(theme.text()),
                );
                ui.add_space(6.0);
                let Some((provider, running, success, url, error, lines)) =
                    self.deploy_snapshot.clone()
                else {
                    ui.add(
                        Label::new(i18n::t(lang, "deploy.status.idle"))
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                    return;
                };
                let state = if provider.is_empty() {
                    i18n::t(lang, "deploy.status.idle").to_string()
                } else if running {
                    i18n::t(lang, "deploy.status.running").replace("{provider}", &provider)
                } else if !error.is_empty() {
                    i18n::t(lang, "deploy.status.failed")
                        .replace("{provider}", &provider)
                        .replace("{error}", &error)
                } else if success {
                    i18n::t(lang, "deploy.status.ok")
                        .replace("{provider}", &provider)
                        .replace("{url}", &url)
                } else {
                    i18n::t(lang, "deploy.status.stopped").replace("{provider}", &provider)
                };
                ui.add(Label::new(state).text_size(12.0).color(theme.text()));
                if !lines.is_empty() {
                    ui.add_space(8.0);
                    egui::Frame::NONE
                        .fill(theme.palette().surface_2)
                        .corner_radius(metrics::RADIUS_SM)
                        .inner_margin(egui::Margin::symmetric(12, 10))
                        .show(ui, |ui| {
                            ui.set_width((ui.available_width() - 26.0).max(200.0));
                            for line in lines.iter().rev().take(40).rev() {
                                crate::text::label_ltr(ui, line.clone(), 11.5, theme.muted());
                            }
                        });
                }
            });
        }

        if self
            .deploy_snapshot
            .as_ref()
            .map(|(_, running, ..)| *running)
            .unwrap_or(false)
        {
            ui.ctx()
                .request_repaint_after(std::time::Duration::from_millis(800));
            self.read_deploy_status();
        }
        if let Some(command) = pressed {
            match command {
                "test_deploy_connection" => self.test_cloudflare(lang),
                "set_deploy_config" => self.save_deploy_settings(lang),
                "deploy_status" => self.read_deploy_status(),
                "review_deploy" => self.review_deploy(lang),
                "cancel_deploy_review" => self.deploy_review = None,
                "deploy_now" => self.deploy_now(lang, ui.ctx().clone()),
                "deploy_pages_cli" => {
                    self.deploy_script(lang, "cloudflare_pages_cli", "deploy.pagesScript.started")
                }
                "deploy_worker_cli" => {
                    self.deploy_script(lang, "cloudflare_worker_cli", "deploy.workerScript.started")
                }
                "gh_dispatch_deploy" => self.dispatch_deploy(lang),
                "stop_runner" => {
                    osler_core::deploy::cancel();
                    self.read_deploy_status();
                }
                _ => {
                    self.note_tab = Some(self.tab);
                    self.note = Some((command.to_string(), describe_command(command, lang)))
                }
            }
        }
    }

    fn dispatch_deploy(&mut self, lang: Lang) {
        self.note = None;
        self.deploy_test.clear();
        self.deploy_link.clear();
        let Some(root) = self.root.clone() else {
            self.deploy_test = i18n::t(lang, "build.noProject").to_string();
            return;
        };
        let remote = osler_core::git::remote(&root).unwrap_or_default();
        let Some((owner, repo)) = osler_core::github::parse_owner_repo(&remote) else {
            self.deploy_test = i18n::t(lang, "github.prs.needsRemote").to_string();
            return;
        };
        let Some(stored) = osler_core::github::read_stored_token(self.root.as_deref())
            .filter(|s| !s.token.trim().is_empty())
        else {
            self.deploy_test = i18n::t(lang, "github.repos.notSignedIn").to_string();
            return;
        };
        let branch = if self.branch.is_empty() {
            "main".to_string()
        } else {
            self.branch.clone()
        };
        match osler_core::github::dispatch_deploy(
            &stored.token,
            &owner,
            &repo,
            &branch,
            true,
        ) {
            Ok(_) => {
                self.deploy_test = i18n::t(lang, "deploy.dispatch.started")
                    .replace("{repo}", &format!("{owner}/{repo}"))
                    .replace("{branch}", &branch);
            }
            Err(e) => {
                self.deploy_test = i18n::t(lang, "deploy.dispatch.failed")
                    .replace("{why}", &self.dispatch_error_text(lang, &e))
            }
        }
    }

    /// Why a workflow dispatch was refused, in the window's language. The
    /// status stays in the brackets because it is GitHub's.
    fn dispatch_error_text(
        &self,
        lang: Lang,
        e: &osler_core::github::DispatchError,
    ) -> String {
        if let Some(why) = &e.invalid {
            return why.clone();
        }
        match e.status {
            Some(401) | Some(403) | Some(404) => i18n::t(lang, "deploy.dispatch.err.auth")
                .replace("{repo}", &e.repo),
            Some(code) => i18n::t(lang, "deploy.dispatch.err.other")
                .replace("{repo}", &e.repo)
                .replace("{code}", &code.to_string()),
            None => i18n::t(lang, "deploy.dispatch.err.unreachable").to_string(),
        }
    }

    fn cloudflare_fields(root: &std::path::Path) -> Result<Value, String> {
        Ok(osler_core::deploy::read_config_checked(root)?
            .pointer("/deploy/cloudflare_pages")
            .cloned()
            .unwrap_or(Value::Null))
    }

    /// Save the Cloudflare fields into the sealed settings file. The token is
    /// not part of this form and is carried over untouched: it never passes
    /// through the window, and never through a file in the published tree.
    fn save_deploy_settings(&mut self, lang: Lang) {
        self.note = None;
        self.deploy_test.clear();
        let Some(root) = self.root.clone() else {
            self.deploy_test = i18n::t(lang, "build.noProject").to_string();
            return;
        };
        self.deploy_review = None;
        let mut cfg = match osler_core::deploy::read_config_checked(&root) {
            Ok(cfg) => cfg,
            Err(error) => {
                self.deploy_test = i18n::t(lang, "deploy.saveFailed").replace("{why}", &error);
                return;
            }
        };
        let mut block = cfg
            .get("deploy")
            .and_then(|d| d.get("cloudflare_pages"))
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));
        if !block.is_object() {
            block = serde_json::json!({});
        }
        block["account_id"] = serde_json::json!(self.account_id.trim());
        block["project_name"] = serde_json::json!(self.project_name.trim());
        block["worker_name"] = serde_json::json!(self.worker_name.trim());
        cfg["deploy"] = serde_json::json!({ "cloudflare_pages": block });
        match osler_core::deploy::write_config(&root, &cfg) {
            Ok(()) => {
                self.deploy_test = i18n::t(lang, "deploy.saved").to_string();
                self.reload();
            }
            Err(e) => {
                self.deploy_test = i18n::t(lang, "deploy.saveFailed").replace("{why}", &e)
            }
        }
    }

    fn review_deploy(&mut self, lang: Lang) {
        self.deploy_review = None;
        self.deploy_test.clear();
        let Some(root) = &self.root else {
            self.deploy_test = i18n::t(lang, "build.noProject").to_string();
            return;
        };
        let reviewed = Self::cloudflare_fields(root).and_then(|cf| {
            let cfg = serde_json::json!({ "deploy": { "cloudflare_pages": cf } });
            osler_core::deploy::review_pages("cloudflare_pages", root, &cfg)
        });
        match reviewed {
            Ok(review) if self.form_matches(&review) => self.deploy_review = Some(review),
            Ok(_) => self.deploy_test = i18n::t(lang, "deploy.saveBeforeReview").to_string(),
            Err(error) => self.deploy_test = i18n::t(lang, "deploy.full.failed").replace("{why}", &error),
        }
    }

    fn form_matches(&self, review: &osler_core::deploy::PagesReview) -> bool {
        self.account_id.trim() == review.account && self.project_name.trim() == review.project
    }

    /// Run outside the frame thread, with the reviewed root frozen. Results
    /// for a previous root are not shown as results for a newly opened one.
    fn deploy_now(&mut self, lang: Lang, egui: egui::Context) {
        self.note = None;
        self.deploy_test.clear();
        self.deploy_link.clear();
        let (Some(expected), Some(root)) = (self.deploy_review.take(), self.root.clone()) else { return; };
        if !self.form_matches(&expected) || root.canonicalize().ok().as_ref() != Some(&expected.root) {
            self.deploy_test = i18n::t(lang, "deploy.saveBeforeReview").to_string();
            return;
        }
        {
            let mut slot = osler_core::deploy::lock();
            if self.provider_job.is_some() || slot.running {
                self.deploy_test = i18n::t(lang, "deploy.alreadyRunning").to_string();
                return;
            }
            slot.reset("cloudflare_pages");
        }
        let (tx, rx) = std::sync::mpsc::channel();
        self.provider_job = Some((root.clone(), rx));
        std::thread::spawn(move || {
            let result = Self::cloudflare_fields(&root).and_then(|cf| {
                let cfg = serde_json::json!({ "deploy": { "cloudflare_pages": cf } });
                osler_core::deploy::run_reviewed(expected, &cfg)
            });
            osler_core::deploy::lock().finish(result.clone());
            let _ = tx.send(result);
            egui.request_repaint();
        });
        self.read_deploy_status();
    }

    fn poll_provider_job(&mut self, lang: Lang) {
        let Some((root, rx)) = &self.provider_job else { return; };
        let Ok(result) = rx.try_recv() else { return; };
        let same_root = self.root.as_ref() == Some(root);
        self.provider_job = None;
        if !same_root { return; }
        match result {
            Ok(url) => {
                self.deploy_test = i18n::t(lang, "deploy.full.started").to_string();
                self.deploy_link = url;
            }
            Err(error) => self.deploy_test = i18n::t(lang, "deploy.full.failed").replace("{why}", &error),
        }
        self.read_deploy_status();
    }

    /// One of the two deploys that run the project's own npm scripts. The
    /// script name is the core's, chosen by provider, never text from a screen;
    /// what this adds is the answer in this window's language.
    fn deploy_script(&mut self, lang: Lang, provider: &'static str, started_key: &str) {
        self.note = None;
        self.script_msg.clear();
        let Some(root) = self.root.clone() else {
            self.script_msg = i18n::t(lang, "build.noProject").to_string();
            return;
        };
        match osler_core::deploy::start_script_deploy(provider, &root) {
            Ok(_) => {
                self.script_msg = i18n::t(lang, started_key).to_string();
                self.read_deploy_status();
            }
            Err(why) => {
                // The one refusal the core writes about this machine rather than
                // about Cloudflare, so it has its own sentence here.
                let shown = if why.contains("No project found") {
                    i18n::t(lang, "build.noProject").to_string()
                } else {
                    why
                };
                self.script_msg = i18n::t(lang, "deploy.script.failed").replace("{why}", &shown);
            }
        }
    }

    /// Read the shared deploy slot: what a deploy in either window is doing,
    /// what it said, and how it ended.
    fn read_deploy_status(&mut self) {
        self.note = None;
        let s = osler_core::deploy::status();
        self.deploy_asked = true;
        self.deploy_snapshot = Some((
            s.provider,
            s.running,
            s.success,
            s.result_url,
            s.error,
            s.logs.into_iter().map(|l| l.text).collect(),
        ));
    }

    /// Ask Cloudflare whether the saved token can see the Pages project. A read:
    /// it creates nothing, so it is safe to press.
    fn test_cloudflare(&mut self, lang: Lang) {
        self.note = None;
        self.deploy_test.clear();
        let Some(root) = self.root.clone() else {
            self.deploy_test = i18n::t(lang, "build.noProject").to_string();
            return;
        };
        let cf = match Self::cloudflare_fields(&root) {
            Ok(cf) => cf,
            Err(error) => {
                self.deploy_test = i18n::t(lang, "deploy.test.failed").replace("{why}", &error);
                return;
            }
        };
        let token = text_of(&cf, "api_token");
        let account = if self.account_id.trim().is_empty() {
            text_of(&cf, "account_id")
        } else {
            self.account_id.trim().to_string()
        };
        let project = if self.project_name.trim().is_empty() {
            text_of(&cf, "project_name")
        } else {
            self.project_name.trim().to_string()
        };
        match osler_core::deploy::test_pages_connection(&token, &account, &project) {
            Ok(found) => {
                self.deploy_test = i18n::t(lang, "deploy.test.ok")
                    .replace("{project}", &found.name)
                    .replace("{subdomain}", &found.subdomain)
            }
            Err(e) => {
                self.deploy_test = i18n::t(lang, "deploy.test.failed")
                    .replace("{why}", &self.deploy_error_text(lang, &e))
            }
        }
    }

    /// The refusal sentence in the window's language.
    fn deploy_error_text(&self, lang: Lang, e: &osler_core::deploy::DeployError) -> String {
        use osler_core::deploy::DeployError as D;
        match e {
            D::MissingField(name) => i18n::t(lang, "deploy.err.missing").replace("{field}", name),
            D::Unauthorized => i18n::t(lang, "deploy.err.401").to_string(),
            D::Forbidden => i18n::t(lang, "deploy.err.403").to_string(),
            D::NotFound => i18n::t(lang, "deploy.err.404").to_string(),
            D::Status(code) => {
                i18n::t(lang, "deploy.err.other").replace("{code}", &code.to_string())
            }
            D::Unreachable => i18n::t(lang, "deploy.err.unreachable").to_string(),
            D::NotJson => i18n::t(lang, "deploy.err.notJson").to_string(),
            // Cloudflare's own refusal body, which names what it disliked.
            D::Refused(what) => what.clone(),
        }
    }
}

/// GitHub's `updated_at` is an ISO timestamp; the list shows the day, because
/// the hour a repository was pushed to is noise at this size.
fn short_date(iso: &str) -> String {
    iso.split('T').next().unwrap_or(iso).to_string()
}

/// What an unwired button will do, then that it does not do it yet.
///
/// A button that answers with nothing is the failure this window exists to
/// remove, so each one names its own action rather than sharing a single
/// sentence that would read the same for six different buttons.
fn describe_command(command: &str, lang: Lang) -> String {
    let what = match command {
        "deploy_pages_cli" => Some("wired.pages"),
        "deploy_worker_cli" => Some("wired.worker"),
        "deploy_cloudflare_full_stack" => Some("wired.full"),
        "gh_dispatch_deploy" => Some("wired.dispatch"),
        "deploy_status" => Some("wired.deployStatus"),
        "stop_runner" => Some("wired.deployStop"),
        "set_deploy_config" => Some("wired.saveDeploy"),
        "gh_sign_in" => Some("wired.signIn"),
        "gh_sign_out" => Some("wired.signOut"),
        _ => None,
    };
    match what {
        Some(key) => format!(
            "{} {}",
            i18n::t(lang, key),
            i18n::t(lang, "runPublish.needs")
        ),
        None => needs_sentence(lang),
    }
}

fn needs_sentence(lang: Lang) -> String {
    i18n::t(lang, "runPublish.needs").to_string()
}

fn text_of(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

/// The label above its value, not beside it. A fastframe label takes the width
/// it is given, so a long remote URL beside a label wrapped one character per
/// line and rendered as a vertical column of letters, which is how this looked
/// first. Two lines, and the URL stays readable.
fn fact_row(ui: &mut egui::Ui, lang: Lang, theme: Theme, label_key: &str, value: &str) {
    ui.add(
        Label::new(i18n::t(lang, label_key))
            .text_size(11.0)
            .color(theme.muted()),
    );
    ui.add_space(2.0);
    ui.add(Label::new(value.to_string()).text_size(13.0).color(theme.text()));
    ui.add_space(6.0);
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
            ui.add_sized(
                [(width - 26.0).max(200.0), 18.0],
                egui::TextEdit::singleline(value)
                    .frame(egui::Frame::NONE)
                    .text_color(theme.text())
                    .font(egui::FontId::proportional(13.0)),
            );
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

fn tab_button(ui: &mut egui::Ui, theme: Theme, label: &str, active: bool) -> bool {
    let ink = if active {
        theme.palette().primary_foreground
    } else {
        theme.text()
    };
    let fill = if active {
        theme.primary()
    } else {
        theme.palette().surface_2
    };
    button(ui, theme, label, fill, ink)
}

fn primary_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    button(ui, theme, label, theme.primary(), theme.palette().primary_foreground)
}

fn secondary_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    button(ui, theme, label, theme.palette().surface_2, theme.text())
}

/// `.btn-danger`: Stop, in the page's own red. Shared: Migrations' Apply is the
/// same red when a plan is waiting.
pub(crate) fn danger_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    button(ui, theme, label, theme.danger(), theme.palette().primary_foreground)
}

/// `.btn-ghost`: no fill, no border, just its words.
fn ghost_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    let galley = crate::text::galley(
        ui,
        label.to_string(),
        egui::FontId::proportional(13.0),
        theme.muted(),
    );
    let size = Vec2::new(galley.size().x + 20.0, galley.size().y + 14.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::click());
    let ink = if response.hovered() { theme.text() } else { theme.muted() };
    ui.painter().galley(
        rect.center() - galley.size() / 2.0,
        crate::text::galley(ui, label.to_string(), egui::FontId::proportional(13.0), ink),
        ink,
    );
    response.clicked()
}

/// The page's Logs and Preview tabs: words with a two-pixel underline under
/// the one in front.
fn underline_tab(ui: &mut egui::Ui, lang: Lang, theme: Theme, label: &str, active: bool) -> bool {
    let ink = if active { theme.primary() } else { theme.muted() };
    let galley = crate::text::galley(ui, label.to_string(), egui::FontId::proportional(13.0), ink);
    let size = Vec2::new(galley.size().x + 32.0, galley.size().y + 16.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::click());
    ui.painter().galley(rect.center() - galley.size() / 2.0, galley, ink);
    if active {
        let y = rect.bottom() - 1.0;
        ui.painter().hline(rect.x_range(), y, egui::Stroke::new(2.0, theme.primary()));
    }
    let _ = lang;
    response.clicked()
}

fn button(
    ui: &mut egui::Ui,
    theme: Theme,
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
    ui.painter()
        .rect(rect, metrics::RADIUS_SM, fill, egui::Stroke::NONE, egui::StrokeKind::Inside);
    let pos = rect.center() - galley.size() / 2.0;
    ui.painter().galley(pos, galley, ink);
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        eprintln!(
            "OSLER_RECT runpublish-button label={label} px={:.0},{:.0} clicked={}",
            rect.center().x,
            rect.center().y,
            response.clicked()
        );
    }
    response.clicked()
}

#[cfg(test)]
mod tests {
    // The git reads this screen shows are tested where they live now:
    // crates/osler-core/src/git.rs, against real repositories.
}

#[cfg(test)]
mod security_tests {
    use super::*;

    #[test]
    fn changing_the_selected_folder_clears_the_previous_deploy_form() {
        let mut view = RunPublish::default();
        view.root = Some(std::path::PathBuf::from("first-fixture"));
        view.account_id = "first-account".to_owned();
        view.project_name = "first-project".to_owned();
        view.worker_name = "first-worker".to_owned();
        view.deploy_link = "first-finished-deploy".to_owned();
        view.change_root(None);
        assert!(view.account_id.is_empty() && view.project_name.is_empty() && view.worker_name.is_empty());
        assert!(view.deploy_link.is_empty() && view.deploy_review.is_none());
    }
}
