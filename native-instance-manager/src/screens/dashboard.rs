// screens/dashboard.rs — the project's front page.
//
// Four numbers about what the project holds, then the two questions the owner
// actually asks: is the site up, and are the credentials that deploy it still
// accepted. Everything here reads. No button on this page changes anything.
//
// The numbers come from the project on disk, through the same walk the Tauri
// window does (`list_files` in `tauri-admin/src/commands.rs`): the files under
// `public/osler-content`, skipping dotfiles and each pack's own manifest, and
// the leaf folders that are the packs. The branch and the remote are git's own
// answer for the same root.
//
// The two checks run in `osler_core::checks`, assembled from the same
// pieces the other screens use, on their own threads: asking the site,
// the Worker, the database and two services is not frame work.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{mpsc, Arc};

use egui::{Sense, Vec2};
use fastframe_ui::{Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::{column, row_ui};
use crate::theme::Theme;
use crate::tokens::metrics;
use osler_core::Ctx;

/// The vertical rhythm, on the same 8pt grid as the other screens.
mod rhythm {
    pub const HEADER_TO_BANNER: f32 = 16.0;
    pub const BANNER_TO_GRID: f32 = 16.0;
    pub const GRID_TO_HEALTH: f32 = 24.0;
    pub const CARD_GAP: f32 = 16.0;
    pub const CARD_PAD: f32 = 20.0;
    pub const TILE_GAP: f32 = 16.0;
    pub const TILE_PAD: f32 = 16.0;
    pub const TILE_HEIGHT: f32 = 92.0;
}

/// What the four tiles say, read once per project root.
#[derive(Clone, Default)]
struct Stats {
    files: u64,
    packs: u64,
    branch: String,
    remote: String,
}

#[derive(Default)]
pub struct Dashboard {
    root: Option<PathBuf>,
    stats: Stats,
    /// `false` when the root has no `public/osler.config.json`: the banner the
    /// reference shows to send someone to the wizard.
    config_exists: bool,
    health: Option<Vec<osler_core::checks::Check>>,
    health_rx: Option<mpsc::Receiver<Vec<osler_core::checks::Check>>>,
    cred: Option<Vec<osler_core::checks::Check>>,
    cred_rx: Option<mpsc::Receiver<Vec<osler_core::checks::Check>>>,
    /// What the page asked for, carried out once it has been drawn.
    pub action: Option<Action>,
}

/// What the page asks the window to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    /// `dashboard.runWizard`: the project has no config, so the wizard is the
    /// next thing to do.
    OpenWizard,
}

impl Dashboard {
    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<Ctx>) {
        // The root can change under the page (Instances → Open, or the picker in
        // the topbar), so the numbers are read again whenever it does.
        let root = ctx.root();
        if root != self.root {
            self.root = root.clone();
            match &root {
                Some(path) => {
                    self.stats = read_stats(path);
                    self.config_exists = path.join("public/osler.config.json").is_file();
                }
                None => {
                    self.stats = Stats::default();
                    self.config_exists = false;
                }
            }
            self.health = None;
            self.health_rx = None;
            self.cred = None;
            self.cred_rx = None;
        }

        // Answers land here, before the cards draw, so a finished check
        // shows without another click. A vanished thread is an unknown,
        // never an all-clear.
        if let Some(rx) = &self.health_rx {
            match rx.try_recv() {
                Ok(checks) => {
                    self.health = Some(checks);
                    self.health_rx = None;
                }
                Err(mpsc::TryRecvError::Disconnected) => self.health_rx = None,
                Err(mpsc::TryRecvError::Empty) => {
                    ui.ctx()
                        .request_repaint_after(std::time::Duration::from_millis(250));
                }
            }
        }
        if let Some(rx) = &self.cred_rx {
            match rx.try_recv() {
                Ok(checks) => {
                    self.cred = Some(checks);
                    self.cred_rx = None;
                }
                Err(mpsc::TryRecvError::Disconnected) => self.cred_rx = None,
                Err(mpsc::TryRecvError::Empty) => {
                    ui.ctx()
                        .request_repaint_after(std::time::Duration::from_millis(250));
                }
            }
        }

        ui.with_layout(column(lang), |ui| {
            self.header(ui, lang, theme);

            let Some(_root) = root else {
                self.empty_state(ui, lang, theme);
                return;
            };

            if !self.config_exists {
                ui.add_space(rhythm::HEADER_TO_BANNER);
                if self.config_banner(ui, lang, theme) {
                    self.action = Some(Action::OpenWizard);
                }
            }

            ui.add_space(if self.config_exists {
                rhythm::HEADER_TO_BANNER
            } else {
                rhythm::BANNER_TO_GRID
            });
            self.stat_grid(ui, lang, theme);

            ui.add_space(rhythm::GRID_TO_HEALTH);
            self.health_card(ui, lang, theme);
            ui.add_space(rhythm::CARD_GAP);
            self.cred_card(ui, lang, theme);
            ui.add_space(rhythm::CARD_GAP);
            self.repo_card(ui, lang, theme, &ctx);
        });
    }

    fn header(&self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        ui.add(Label::new(i18n::t(lang, "dashboard.title")).font(TextRole::Title));
        ui.add_space(6.0);
        ui.add(
            Label::new(i18n::t(lang, "dashboard.subtitle"))
                .font(TextRole::Subheadline)
                .color(theme.muted()),
        );
    }

    /// The reference's empty state: a folder, a sentence and a second sentence,
    /// centred in a dashed box. Nothing to click, because with no project there
    /// is nothing this page can show.
    fn empty_state(&self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        ui.add_space(rhythm::HEADER_TO_BANNER);
        let width = ui.available_width();
        egui::Frame::NONE
            .fill(theme.surface())
            .stroke(egui::Stroke::new(1.0, theme.border()))
            .corner_radius(metrics::RADIUS)
            .inner_margin(egui::Margin::symmetric(24, 40))
            .show(ui, |ui| {
                ui.set_width((width - 50.0).max(200.0));
                ui.with_layout(column(lang), |ui| {
                    let (rect, _) =
                        ui.allocate_exact_size(Vec2::new(ui.available_width(), 40.0), Sense::hover());
                    crate::icons::paint(ui, "folder", rect.center(), 24.0, theme.muted());
                    ui.add_space(10.0);
                    ui.add(
                        Label::new(i18n::t(lang, "dashboard.noProject"))
                            .font(TextRole::Subheadline)
                            .color(theme.text()),
                    );
                    ui.add_space(4.0);
                    ui.add(
                        Label::new(i18n::t(lang, "dashboard.noProjectDesc"))
                            .font(TextRole::Subheadline)
                            .color(theme.muted()),
                    );
                });
            });
    }

    /// `configMissing` is the one banner that appears on this page: a project
    /// with no `osler.config.json` has never been set up, and the wizard is the
    /// thing that sets it up.
    fn config_banner(&self, ui: &mut egui::Ui, lang: Lang, theme: Theme) -> bool {
        let mut clicked = false;
        let width = ui.available_width();
        egui::Frame::NONE
            .fill(theme.primary_dim())
            .stroke(egui::Stroke::new(1.0, theme.primary()))
            .corner_radius(metrics::RADIUS)
            .inner_margin(egui::Margin::symmetric(16, 12))
            .show(ui, |ui| {
                ui.set_width((width - 34.0).max(200.0));
                row_ui(ui, lang, 40.0, |ui| {
                    ui.vertical(|ui| {
                        ui.add(
                            Label::new(i18n::t(lang, "dashboard.configMissing"))
                                .font(TextRole::Subheadline)
                                .color(theme.primary()),
                        );
                        ui.add_space(2.0);
                        ui.add(
                            Label::new(i18n::t(lang, "dashboard.configMissingDesc"))
                                .font(TextRole::Subheadline)
                                .color(theme.muted()),
                        );
                    });
                    ui.add_space(12.0);
                    clicked = primary_button(ui, theme, i18n::t(lang, "dashboard.runWizard"));
                });
            });
        clicked
    }

    fn stat_grid(&self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let gap = rhythm::TILE_GAP;
        let width = ui.available_width();
        let tile = ((width - gap * 3.0) / 4.0).max(120.0);
        let tiles = [
            (
                "dashboard.stat.files",
                self.stats.files.to_string(),
            ),
            (
                "dashboard.stat.packs",
                self.stats.packs.to_string(),
            ),
            (
                "dashboard.stat.branch",
                if self.stats.branch.is_empty() {
                    "—".to_string()
                } else {
                    self.stats.branch.clone()
                },
            ),
            (
                "dashboard.stat.remote",
                if self.stats.remote.is_empty() {
                    "—".to_string()
                } else {
                    self.stats.remote.clone()
                },
            ),
        ];
        const TILE_ICONS: [&str; 4] = ["stat-files", "stat-packs", "stat-branch", "stat-remote"];
        row_ui(ui, lang, rhythm::TILE_HEIGHT, |ui| {
            for (index, (key, value)) in tiles.iter().enumerate() {
                if index > 0 {
                    ui.add_space(gap);
                }
                stat_tile(
                    ui,
                    lang,
                    theme,
                    i18n::t(lang, key),
                    value,
                    tile,
                    TILE_ICONS[index.min(TILE_ICONS.len() - 1)],
                );
            }
        });
    }

    fn health_card(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let checks = self.health.clone();
        let running = self.health_rx.is_some();
        let mut clicked = false;
        card(ui, lang, theme, |ui| {
            ui.add(
                Label::new(i18n::t(lang, "health.title"))
                    .font(TextRole::Subheadline)
                    .color(theme.text()),
            );
            ui.add_space(4.0);
            ui.add(
                Label::new(i18n::t(lang, "health.desc"))
                    .font(TextRole::Subheadline)
                    .color(theme.muted()),
            );
            ui.add_space(10.0);
            let label = if running {
                i18n::t(lang, "health.checking")
            } else {
                i18n::t(lang, "health.check")
            };
            clicked = !running && primary_button(ui, theme, label);
            if let Some(checks) = &checks {
                ui.add_space(10.0);
                for check in checks {
                    let name = i18n::t(
                        lang,
                        match check.id {
                            "site" => "health.check.site",
                            "worker" => "health.check.worker",
                            "database" => "health.check.database",
                            "repository" => "health.check.repository",
                            _ => "health.check.signin",
                        },
                    );
                    let mark = match check.state {
                        osler_core::checks::CheckState::Ok => "✓",
                        osler_core::checks::CheckState::Problem => "✗",
                        osler_core::checks::CheckState::Unknown => "?",
                    };
                    let ink = match check.state {
                        osler_core::checks::CheckState::Ok => theme.success(),
                        osler_core::checks::CheckState::Problem => theme.warning(),
                        osler_core::checks::CheckState::Unknown => theme.muted(),
                    };
                    ui.add(
                        Label::new(format!("{mark} {name}: {}", check.detail))
                            .font(TextRole::Subheadline)
                            .color(ink),
                    );
                }
                ui.add_space(6.0);
                let summary = match checks
                    .iter()
                    .find(|c| c.state != osler_core::checks::CheckState::Ok)
                {
                    None => i18n::t(lang, "health.allGood").to_string(),
                    Some(first) => i18n::t(lang, "health.firstProblem").replace(
                        "{problem}",
                        i18n::t(
                            lang,
                            match first.id {
                                "site" => "health.check.site",
                                "worker" => "health.check.worker",
                                "database" => "health.check.database",
                                "repository" => "health.check.repository",
                                _ => "health.check.signin",
                            },
                        ),
                    ),
                };
                ui.add(
                    Label::new(summary)
                        .font(TextRole::Subheadline)
                        .color(theme.text()),
                );
            }
        });
        if clicked {
            if let Some(root) = self.root.clone() {
                let (tx, rx) = mpsc::channel();
                self.health_rx = Some(rx);
                std::thread::spawn(move || {
                    let _ = tx.send(osler_core::checks::dashboard_health(&root));
                });
                ui.ctx().request_repaint();
            }
        }
    }

    fn cred_card(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let checks = self.cred.clone();
        let running = self.cred_rx.is_some();
        let mut clicked = false;
        card(ui, lang, theme, |ui| {
            ui.add(
                Label::new(i18n::t(lang, "cred.title"))
                    .font(TextRole::Subheadline)
                    .color(theme.text()),
            );
            ui.add_space(4.0);
            ui.add(
                Label::new(i18n::t(lang, "cred.desc"))
                    .font(TextRole::Subheadline)
                    .color(theme.muted()),
            );
            ui.add_space(10.0);
            let label = if running {
                i18n::t(lang, "cred.checking")
            } else {
                i18n::t(lang, "cred.check")
            };
            clicked = !running && secondary_button(ui, theme, label);
            if let Some(checks) = &checks {
                ui.add_space(10.0);
                for check in checks {
                    let name = i18n::t(
                        lang,
                        if check.id == "github" {
                            "cred.github.label"
                        } else {
                            "cred.cloudflare.label"
                        },
                    );
                    let answer = cred_answer(lang, check);
                    let ink = match check.state {
                        osler_core::checks::CheckState::Ok => theme.success(),
                        osler_core::checks::CheckState::Problem => theme.warning(),
                        osler_core::checks::CheckState::Unknown => theme.muted(),
                    };
                    ui.add(
                        Label::new(format!("{name}: {answer}"))
                            .font(TextRole::Subheadline)
                            .color(ink),
                    );
                }
            }
        });
        if clicked {
            if let Some(root) = self.root.clone() {
                let (tx, rx) = mpsc::channel();
                self.cred_rx = Some(rx);
                std::thread::spawn(move || {
                    let _ = tx.send(osler_core::checks::credential_health(&root));
                });
                ui.ctx().request_repaint();
            }
        }
    }

    /// The repository line the reference keeps on every dashboard: one row, the
    /// project's own link on the far end, always visible so nobody has to go
    /// looking for it.
    fn repo_card(&self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: &Arc<osler_core::Ctx>) {
        let mut open = false;
        card(ui, lang, theme, |ui| {
            let width = ui.available_width();
            row_ui(ui, lang, 34.0, |ui| {
                let (icon_rect, _) = ui.allocate_exact_size(Vec2::splat(18.0), Sense::hover());
                crate::icons::paint(ui, "github", icon_rect.center(), 18.0, theme.muted());
                ui.add_space(10.0);
                ui.allocate_ui_with_layout(
                    Vec2::new((width * 0.6).max(160.0), 34.0),
                    column(lang),
                    |ui| {
                        ui.add(
                            Label::new(i18n::t(lang, "dashboard.github"))
                                .text_size(14.0)
                                .color(theme.text()),
                        );
                        ui.add(
                            Label::new(i18n::t(lang, "dashboard.githubDesc"))
                                .text_size(12.0)
                                .color(theme.muted()),
                        );
                    },
                );
                // `.btn.btn-sm` on the far end of the row, in the page's own words.
                let chip = format!("{REPO_URL} ↗");
                let galley = crate::text::galley(
                    ui,
                    chip.clone(),
                    egui::FontId::proportional(12.0),
                    theme.text(),
                );
                let pad = (ui.available_width() - galley.size().x - 22.0).max(0.0);
                ui.add_space(pad);
                if button(ui, theme, &chip, theme.palette().surface_2, theme.text()) {
                    open = true;
                }
            });
        });
        if open {
            let _ = ctx
                .platform()
                .open_url("https://github.com/eyad-elghareeb/osler");
        }
    }
}

/// The repository the reference hard-codes in its dashboard card.
const REPO_URL: &str = "github.com/eyad-elghareeb/osler";

/// One credential line in the window's language. The core hands back the
/// contract words ("missing", "rejected", "unknown", a login, an expiry
/// date); the sentences are the dictionary's, as they always were.
fn cred_answer(lang: Lang, check: &osler_core::checks::Check) -> String {
    use osler_core::checks::CheckState;
    match (check.state, check.detail.as_str()) {
        (CheckState::Problem, "missing") => i18n::t(lang, "cred.missing").to_string(),
        (CheckState::Problem, _) => i18n::t(lang, "cred.rejected").to_string(),
        (CheckState::Unknown, _) => i18n::t(lang, "cred.unknown").to_string(),
        (CheckState::Ok, _) if check.id == "github" => {
            i18n::t(lang, "cred.github.ok").replace("{login}", &check.detail)
        }
        (CheckState::Ok, "") => i18n::t(lang, "cred.cloudflare.ok").to_string(),
        (CheckState::Ok, date) => {
            i18n::t(lang, "cred.cloudflare.okExpires").replace("{date}", date)
        }
    }
}

/// A card at the reference's padding: `1.25rem` inside, 10px corners, one
/// hairline border, and the page's own width so the border cannot run past it.
fn card(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    add: impl FnOnce(&mut egui::Ui),
) {
    let width = ui.available_width();
    let pad = rhythm::CARD_PAD as i8;
    egui::Frame::NONE
        .fill(theme.surface())
        .stroke(egui::Stroke::new(1.0, theme.border()))
        .corner_radius(metrics::RADIUS)
        .inner_margin(egui::Margin::symmetric(pad, pad))
        .show(ui, |ui| {
            ui.set_width((width - 2.0 * rhythm::CARD_PAD - 2.0).max(200.0));
            ui.with_layout(column(lang), |ui| add(ui));
        });
}

/// One stat tile: the label small and muted above, the value large below, which
/// is `stat-tile-label` and `stat-tile-value` in the stylesheet.
fn stat_tile(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    label: &str,
    value: &str,
    width: f32,
    icon: &'static str,
) {
    let (rect, _) = ui.allocate_exact_size(
        Vec2::new(width, rhythm::TILE_HEIGHT),
        Sense::hover(),
    );
    ui.painter().rect(
        rect,
        metrics::RADIUS,
        theme.surface(),
        egui::Stroke::new(1.0, theme.border()),
        egui::StrokeKind::Inside,
    );
    let pad = rhythm::TILE_PAD;
    let inner = egui::Rect::from_min_max(
        rect.min + Vec2::new(pad, pad),
        rect.max - Vec2::new(pad, pad),
    );
    // `.stat-tile-label { text-transform: uppercase; letter-spacing: .04em }`.
    // Arabic has no case, so the label is uppercased only where it has letters
    // that change.
    let label = if lang.rtl() { label.to_string() } else { label.to_uppercase() };
    let galley_label = crate::text::galley(
        ui,
        label,
        egui::FontId::proportional(12.0),
        theme.muted(),
    );
    // `.stat-tile-value { font-size: 1.75rem; font-weight: 700 }`
    let galley_value = crate::text::galley(
        ui,
        value.to_string(),
        egui::FontId::proportional(28.0),
        theme.text(),
    );
    let label_pos = if lang.rtl() {
        egui::pos2(inner.right() - galley_label.size().x, inner.top())
    } else {
        egui::pos2(inner.left(), inner.top())
    };
    let value_pos = if lang.rtl() {
        egui::pos2(
            inner.right() - galley_value.size().x,
            inner.bottom() - galley_value.size().y,
        )
    } else {
        egui::pos2(inner.left(), inner.bottom() - galley_value.size().y)
    };
    ui.painter().galley(label_pos, galley_label, theme.muted());
    ui.painter().galley(value_pos, galley_value, theme.text());
    let mark = 20.0;
    let inset = 12.0;
    let icon_center = egui::pos2(
        if lang.rtl() { rect.left() + inset + mark / 2.0 } else { rect.right() - inset - mark / 2.0 },
        rect.bottom() - inset - mark / 2.0,
    );
    crate::icons::paint(
        ui,
        icon,
        icon_center,
        mark,
        theme.palette().primary.gamma_multiply(0.18),
    );
}

fn primary_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    button(ui, theme, label, theme.primary(), theme.palette().primary_foreground)
}

fn secondary_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    button(
        ui,
        theme,
        label,
        theme.palette().surface_2,
        theme.text(),
    )
}

/// A button whose width follows its label, which is what `.btn` does in the
/// page: padding, not a fixed size.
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
    let hovered = response.hovered();
    let fill = if hovered {
        fill.gamma_multiply(1.08)
    } else {
        fill
    };
    ui.painter().rect(
        rect,
        metrics::RADIUS_SM,
        fill,
        egui::Stroke::NONE,
        egui::StrokeKind::Inside,
    );
    let pos = rect.center() - galley.size() / 2.0;
    ui.painter().galley(pos, galley, ink);
    if response.clicked() {
        response.on_hover_text(label);
        return true;
    }
    response.on_hover_text(label);
    false
}

/// The counts the reference's `list_files` walk produces: every file under
/// `public/osler-content` except dotfiles and each pack's own `manifest.json`,
/// and every leaf folder, which is a pack.
fn read_stats(root: &Path) -> Stats {
    let base = root.join("public/osler-content");
    let (files, packs) = if base.is_dir() {
        walk(&base, 0)
    } else {
        (0, 0)
    };
    Stats {
        files,
        packs,
        branch: git(root, &["rev-parse", "--abbrev-ref", "HEAD"]),
        remote: git(root, &["remote", "get-url", "origin"])
            .rsplit('/')
            .next()
            .unwrap_or_default()
            .trim_end_matches(".git")
            .to_string(),
    }
}

/// (files, packs) in one pass, matching `walk_dir` in the Tauri commands for
/// the file count. A pack is a folder that holds files and no folders, which is
/// what a pack folder under `public/osler-content/<type>/` is. The reference's
/// own `countPacks` counts files instead, because it tests a key `list_files`
/// has never returned; this tile says what the label means.
fn walk(dir: &Path, depth: usize) -> (u64, u64) {
    let mut files = 0;
    let mut packs = 0;
    let mut has_folder = false;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return (0, 0);
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name == "manifest.json" {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            has_folder = true;
            let (child_files, child_packs) = walk(&entry.path(), depth + 1);
            files += child_files;
            packs += child_packs;
        } else if meta.is_file() {
            files += 1;
        }
    }
    if depth > 0 && !has_folder && files > 0 {
        packs += 1;
    }
    (files, packs)
}

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git").arg("-C").arg(root).args(args).output();
    match output {
        Ok(output) if output.status.success() => {
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }
        _ => String::new(),
    }
}
