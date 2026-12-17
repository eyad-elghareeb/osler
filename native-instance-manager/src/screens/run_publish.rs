// screens/run_publish.rs — Run & Publish: build, git, GitHub, deploy.
//
// The reference puts four views behind one tab bar and keeps them apart only by
// which function renders. This is the same shape: one screen, four tabs, and
// each tab is the view that used to be its own sidebar entry.
//
// What is real here: the git tab reads the project's own .git (remote, branch
// and `git status --porcelain`), the GitHub tab reads whether a token is in the
// project's config, and the build tab's preview address opens in the browser.
// Everything that would build, commit, push, sign in or deploy answers with the
// name of the Tauri command that owns it, because every one of those lives in
// the Tauri backend and none is in `osler-core` yet. NOT-WIRED.md is that list.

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

pub struct RunPublish {
    tab: Tab,
    root: Option<PathBuf>,
    /// Read once per project from .git: the origin URL and the checked-out branch.
    remote: String,
    branch: String,
    /// `git status --porcelain` rows: (status, path).
    entries: Vec<(String, String)>,
    /// Whether a GitHub token is in the project's config. Never the token.
    token_set: bool,
    /// The Cloudflare fields the config holds, and whether a token is saved.
    deploy_token_set: bool,
    account_id: String,
    project_name: String,
    worker_name: String,
    commit_msg: String,
    preview_url: String,
    /// The last command a button named, and the sentence that goes with it.
    note: Option<(String, String)>,
}

impl Default for RunPublish {
    fn default() -> Self {
        Self {
            tab: Tab::Build,
            root: None,
            remote: String::new(),
            branch: String::new(),
            entries: Vec::new(),
            token_set: false,
            deploy_token_set: false,
            account_id: String::new(),
            project_name: String::new(),
            worker_name: String::new(),
            commit_msg: String::new(),
            preview_url: "http://localhost:3000".to_string(),
            note: None,
        }
    }
}

impl RunPublish {
    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<Ctx>) {
        let root = ctx.root();
        if root != self.root {
            self.root = root.clone();
            self.reload();
        }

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

            if let Some((command, sentence)) = self.note.clone() {
                ui.add_space(12.0);
                note_box(ui, lang, theme, &sentence, theme.palette().surface_2, theme.muted());
                ui.add_space(6.0);
                ui.add(
                    Label::new(format!("{command}"))
                        .text_size(11.0)
                        .color(theme.muted()),
                );
            }
        });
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
        let (remote, branch) = git_facts(&root);
        self.remote = remote;
        self.branch = branch;
        self.entries = git_status_entries(&root);

        let config = std::fs::read_to_string(root.join("public").join("osler.config.json"))
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok());
        // The token is not a config key: both windows read it from the store
        // osler-core owns (github::read_stored_token), which is why asking the
        // config file for `github_token` would always answer "none saved" while
        // the Tauri app was signed in. Only whether one exists is ever reported.
        self.token_set = osler_core::github::read_stored_token(self.root.as_deref()).is_some();
        if let Some(config) = config.as_ref() {
            let deploy = config.get("deploy").cloned().unwrap_or(Value::Null);
            let cf = deploy.get("cloudflare_pages").cloned().unwrap_or(Value::Null);
            let api = cf.get("api_token").and_then(|v| v.as_str()).unwrap_or("");
            self.deploy_token_set = !api.trim().is_empty();
            if self.account_id.is_empty() {
                self.account_id = text_of(&cf, "account_id");
            }
            if self.project_name.is_empty() {
                self.project_name = text_of(&cf, "project_name");
            }
            if self.worker_name.is_empty() {
                self.worker_name = text_of(&cf, "worker_name");
            }
        }
    }

    fn build_tab(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: &Arc<Ctx>) {
        let mut pressed: Option<&'static str> = None;
        card(ui, lang, theme, |ui| {
            row_ui(ui, lang, 34.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                if primary_button(ui, theme, i18n::t(lang, "build.runBuild")) {
                    pressed = Some("run_build");
                }
                if secondary_button(ui, theme, i18n::t(lang, "build.runStart")) {
                    pressed = Some("run_start");
                }
                if secondary_button(ui, theme, i18n::t(lang, "build.stop")) {
                    pressed = Some("stop_runner");
                }
                if secondary_button(ui, theme, i18n::t(lang, "build.clear")) {
                    pressed = Some("runner_status");
                }
            });
            ui.add_space(10.0);
            ui.add(
                Label::new(i18n::t(lang, "build.note"))
                    .text_size(12.0)
                    .color(theme.muted()),
            );
        });
        ui.add_space(rhythm::CARD_GAP);

        // The preview address, and the one action on this page that really runs.
        card(ui, lang, theme, |ui| {
            text_field(
                ui,
                lang,
                theme,
                "build.previewUrl",
                &mut self.preview_url,
            );
            let mut open = false;
            row_ui(ui, lang, 34.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                if secondary_button(ui, theme, i18n::t(lang, "build.openInBrowser")) {
                    open = true;
                }
            });
            ui.add_space(8.0);
            ui.add(
                Label::new(i18n::t(lang, "build.previewNote"))
                    .text_size(12.0)
                    .color(theme.muted()),
            );
            if open {
                let url = self.preview_url.trim().to_string();
                if !url.is_empty() {
                    let _ = ctx.platform().open_url(&url);
                }
            }
        });
        ui.add_space(rhythm::CARD_GAP);

        // The console: empty until a run exists, and it says so in words.
        card(ui, lang, theme, |ui| {
            // One label per line: a fastframe label takes the width it is given,
            // so two of them in one row leave the first wrapped to a column of
            // single letters in Arabic, which is how this looked first.
            ui.add(
                Label::new(i18n::t(lang, "build.tabLogs"))
                    .text_size(12.0)
                    .color(theme.text()),
            );
            ui.add_space(2.0);
            ui.add(
                Label::new(i18n::t(lang, "build.status.idle"))
                    .text_size(11.0)
                    .color(theme.muted()),
            );
            ui.add_space(8.0);
            egui::Frame::NONE
                .fill(theme.palette().surface_2)
                .corner_radius(metrics::RADIUS_SM)
                .inner_margin(egui::Margin::symmetric(12, 10))
                .show(ui, |ui| {
                    ui.set_width((ui.available_width() - 26.0).max(200.0));
                    ui.add(
                        Label::new(i18n::t(lang, "build.empty"))
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                });
        });

        if let Some(command) = pressed {
            self.note = Some((command.to_string(), needs_sentence(lang)));
        }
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
            let summary = if entries.is_empty() {
                i18n::t(lang, "git.status.clean").to_string()
            } else {
                i18n::t(lang, "git.status.dirty").replace("{n}", &entries.len().to_string())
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

        if refresh {
            self.reload();
        }
        if let Some(command) = pressed {
            self.note = Some((command.to_string(), needs_sentence(lang)));
        }
    }

    fn github_tab(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let mut pressed: Option<&'static str> = None;
        let account = i18n::t(
            lang,
            if self.token_set {
                "github.tokenSet"
            } else {
                "github.tokenMissing"
            },
        )
        .to_string();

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

        card(ui, lang, theme, |ui| {
            row_ui(ui, lang, 34.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                if secondary_button(ui, theme, i18n::t(lang, "github.createPr")) {
                    pressed = Some("gh_create_pr");
                }
            });
        });

        if let Some(command) = pressed {
            self.note = Some((command.to_string(), needs_sentence(lang)));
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
                if primary_button(ui, theme, i18n::t(lang, "deploy.save")) {
                    pressed = Some("set_deploy_config");
                }
                if secondary_button(ui, theme, i18n::t(lang, "deploy.test")) {
                    pressed = Some("test_deploy_connection");
                }
            });
            ui.add_space(10.0);
            row_ui(ui, lang, 34.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                if secondary_button(ui, theme, i18n::t(lang, "deploy.pages")) {
                    pressed = Some("deploy_pages_cli");
                }
                if secondary_button(ui, theme, i18n::t(lang, "deploy.workerBtn")) {
                    pressed = Some("deploy_worker_cli");
                }
                if secondary_button(ui, theme, i18n::t(lang, "deploy.full")) {
                    pressed = Some("deploy_cloudflare_full_stack");
                }
            });
            ui.add_space(8.0);
            ui.add(
                Label::new(i18n::t(lang, "deploy.secretNote"))
                    .text_size(11.0)
                    .color(theme.muted()),
            );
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
        });

        if let Some(command) = pressed {
            self.note = Some((command.to_string(), needs_sentence(lang)));
        }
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

/// The origin URL and the checked-out branch, straight out of .git. The same
/// two facts diagnostics.rs reads, so the two screens cannot disagree.
fn git_facts(root: &Path) -> (String, String) {
    let config = std::fs::read_to_string(root.join(".git").join("config")).unwrap_or_default();
    let remote = config
        .lines()
        .skip_while(|line| !line.starts_with("[remote \"origin\"]"))
        .find_map(|line| {
            let line = line.trim();
            line.strip_prefix("url = ").map(|url| url.to_string())
        })
        .unwrap_or_default();
    let head = std::fs::read_to_string(root.join(".git").join("HEAD")).unwrap_or_default();
    let branch = head
        .trim()
        .strip_prefix("ref: refs/heads/")
        .unwrap_or("")
        .to_string();
    (remote, branch)
}

/// `git status --porcelain`, as (status, path) pairs. Git is a prerequisite of
/// this app, so a missing git is an empty list rather than an error card.
fn git_status_entries(root: &Path) -> Vec<(String, String)> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .arg("status")
        .arg("--porcelain")
        .output();
    let Ok(out) = out else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| {
            if line.len() < 4 {
                return None;
            }
            let status = line[..2].trim().to_string();
            let path = line[3..].to_string();
            Some((status, path))
        })
        .collect()
}

fn fact_row(ui: &mut egui::Ui, lang: Lang, theme: Theme, label_key: &str, value: &str) {
    row_ui(ui, lang, 20.0, |ui| {
        ui.spacing_mut().item_spacing.x = 8.0;
        ui.add(
            Label::new(i18n::t(lang, label_key))
                .text_size(12.0)
                .color(theme.muted()),
        );
        ui.add(Label::new(value.to_string()).text_size(12.0).color(theme.text()));
    });
    ui.add_space(4.0);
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
    use super::*;

    #[test]
    fn porcelain_rows_split_into_status_and_path() {
        // The shapes git actually writes: a modified file, an untracked one, a
        // rename, and a deleted one.
        let sample = " M src/app.rs\n?? new.txt\nR  old.rs -> new.rs\n D gone.rs\n";
        let rows: Vec<(String, String)> = sample
            .lines()
            .filter_map(|line| {
                if line.len() < 4 {
                    return None;
                }
                Some((line[..2].trim().to_string(), line[3..].to_string()))
            })
            .collect();
        assert_eq!(rows[0], ("M".to_string(), "src/app.rs".to_string()));
        assert_eq!(rows[1], ("??".to_string(), "new.txt".to_string()));
        assert_eq!(rows[2], ("R".to_string(), "old.rs -> new.rs".to_string()));
        assert_eq!(rows[3], ("D".to_string(), "gone.rs".to_string()));
    }

    #[test]
    fn git_facts_reads_the_origin_and_the_branch_from_the_project() {
        let dir = std::env::temp_dir().join(format!("osler-git-facts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::write(
            dir.join(".git").join("config"),
            "[core]\n\tbare = false\n[remote \"origin\"]\n\turl = https://github.com/eyad-elghareeb/osler.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n",
        )
        .unwrap();
        std::fs::write(
            dir.join(".git").join("HEAD"),
            "ref: refs/heads/native-instance-manager\n",
        )
        .unwrap();
        let (remote, branch) = git_facts(&dir);
        assert_eq!(remote, "https://github.com/eyad-elghareeb/osler.git");
        assert_eq!(branch, "native-instance-manager");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
