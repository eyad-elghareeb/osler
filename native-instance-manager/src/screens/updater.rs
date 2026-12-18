// screens/updater.rs — sync one instance's core code from upstream.
//
// The engine is `osler_core::core_sync`, the same one the Instances screen uses:
// plan first (read-only), show what would change, then apply with a safety copy
// of files that existed before the update. The policy that keeps content, config and secrets
// out of the write set lives in that module and is tested there, not here.
//
// Local-source patches use a separate review and verified recovery ledger.
// Legacy Tauri and GitHub file copies remain inventory-only.

mod local_comparison;

use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use std::sync::Arc;

use egui::{Sense, Vec2};
use fastframe_ui::{Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::row_ui;
use crate::theme::Theme;
use crate::tokens::metrics;
use osler_core::core_sync::{self, ApplyReport, CoreUpdatePlan};
use osler_core::patch_backups::{self, BackupEntry};

mod rhythm {
    pub const HEADER_TO_CARD: f32 = 20.0;
    pub const CARD_GAP: f32 = 16.0;
    pub const LINE: f32 = 18.0;
}

fn read_target(field: &str) -> Option<core_sync::ReviewTarget> {
    core_sync::ReviewTarget::read(Path::new(field.trim())).ok()
}

type BackupResult = Result<Vec<BackupEntry>, String>;

struct BoundPlan {
    target: core_sync::ReviewTarget,
    diff: CoreUpdatePlan,
}

/// The page's Browse opens the system's folder dialog. The window has no
/// dialog plugin and takes no crate for one: a folder picker is a path, the
/// folders under it and a confirm, so it is drawn here.
struct DirChooser {
    path: PathBuf,
    entries: Vec<String>,
    error: Option<String>,
}

impl DirChooser {
    fn open(start: &str) -> Self {
        let mut path = PathBuf::from(start.trim());
        if !path.is_dir() {
            path = std::env::var_os("HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("/"));
        }
        let mut chooser = Self { path, entries: Vec::new(), error: None };
        chooser.reload();
        chooser
    }

    fn reload(&mut self) {
        self.entries.clear();
        self.error = None;
        match std::fs::read_dir(&self.path) {
            Ok(read) => {
                let mut dirs: Vec<String> = read
                    .flatten()
                    .filter(|entry| entry.path().is_dir())
                    .filter_map(|entry| entry.file_name().into_string().ok())
                    .collect();
                dirs.sort_by_key(|name| name.to_lowercase());
                self.entries = dirs;
            }
            Err(error) => self.error = Some(error.to_string()),
        }
    }

    fn up(&mut self) {
        if let Some(parent) = self.path.parent() {
            self.path = parent.to_path_buf();
            self.reload();
        }
    }
}

pub struct Updater {
    target: String,
    repo: String,
    branch: String,
    plan: Option<BoundPlan>,
    plan_rx: Option<Receiver<BoundPlan>>,
    apply_rx: Option<Receiver<(PathBuf, Result<ApplyReport, String>)>>,
    notice: Option<(String, bool)>,
    local: local_comparison::Comparison,
    backups_target: Option<String>,
    backups_after: std::time::Instant,
    backups_rx: Option<Receiver<(String, BackupResult)>>,
    backups: Option<BackupResult>,
    /// The last applied update, kept so the screen can show where the safety
    /// copy went. That path is the whole reason an update is safe to run, so it
    /// stays on screen after the run rather than in a log line.
    last: Option<(PathBuf, ApplyReport)>,
    /// Apply asks once, like Remove on the list does.
    confirm: bool,
    /// The folder chooser Browse opens, when it is open.
    chooser: Option<DirChooser>,
    booted: bool,
    lang: Lang,
}

impl Default for Updater {
    fn default() -> Self {
        Self {
            target: String::new(),
            // The page's own default, so the card opens ready to check.
            repo: core_sync::DEFAULT_REPO.to_owned(),
            branch: core_sync::DEFAULT_BRANCH.to_owned(),
            plan: None,
            plan_rx: None,
            apply_rx: None,
            notice: None,
            local: Default::default(),
            backups_target: None,
            backups_after: std::time::Instant::now(),
            backups_rx: None,
            backups: None,
            last: None,
            confirm: false,
            chooser: None,
            booted: false,
            lang: Lang::En,
        }
    }
}

impl Updater {
    /// Run the read-only plan without a click, so a screenshot can show what the
    /// screen says about an instance. Same shape as OSLER_PLAN on the list.
    pub fn check_now(&mut self, ctx: &osler_core::Ctx, lang: Lang) {
        self.start_plan(ctx, lang);
    }

    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<osler_core::Ctx>) {
        self.lang = lang;
        self.poll(&ctx);
        if self.plan_rx.is_some() || self.apply_rx.is_some() {
            ui.ctx().request_repaint();
        }
        if !self.booted {
            self.booted = true;
            if let Some(root) = ctx.root() {
                self.target = root.to_string_lossy().to_string();
            }
        }
        let rtl = lang.rtl();
        ui.with_layout(crate::screens::column(lang), |ui| {
            ui.add_space(24.0);
            // The page's header here carries no icon, so neither does the window.
            row_ui(ui, lang, 30.0, |ui| {
                let (text_rect, _) =
                    ui.allocate_exact_size(Vec2::new(ui.available_width(), 30.0), Sense::hover());
                let galley = crate::text::galley(ui, 
                    i18n::t(lang, "updater.title").to_string(),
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
            ui.add(
                Label::new(i18n::t(lang, "updater.subtitle"))
                    .font(TextRole::Subheadline)
                    .color(theme.muted()),
            );

            ui.add_space(rhythm::HEADER_TO_CARD);
            // Keep the header visible, but let long reviews and saved copies
            // stay reachable at or below the default window height.
            let height = ui.available_height();
            egui::ScrollArea::vertical()
                .id_salt("updater-view")
                .auto_shrink([false, false])
                .max_height(height)
                .show(ui, |ui| {
                    ui.with_layout(crate::screens::column(lang), |ui| {
                        ui.add_enabled_ui(!self.local.busy(), |ui| self.target_card(ui, lang, theme, &ctx));
                        ui.add_space(rhythm::CARD_GAP);

                        if let Some((text, is_error)) = self.notice.clone() {
                            ui.add(
                                Label::new(text)
                                    .font(TextRole::Subheadline)
                                    .color(if is_error { theme.danger() } else { theme.muted() }),
                            );
                            ui.add_space(rhythm::CARD_GAP);
                        }

                        if let Some((target, report)) = self.last.clone() {
                            self.done_card(ui, lang, theme, &target, &report);
                            ui.add_space(rhythm::CARD_GAP);
                        }
                        ui.add_enabled_ui(!self.local.busy(), |ui| self.plan_card(ui, lang, theme, &ctx));
                        if self.plan.is_some() {
                            ui.add_space(rhythm::CARD_GAP);
                        }
                        // The page's order: the target, what the check found, the
                        // safety copies, then the GitHub update.
                        self.poll_backups(ui.ctx());
                        self.backups_card(ui, lang, theme);
                        ui.add_space(rhythm::CARD_GAP);
                        ui.add_enabled_ui(!self.local.busy(), |ui| {
                            self.github_card(ui, lang, theme, &ctx)
                        });
                        // The page has no local-source card: its own note says
                        // that path only works in a developer checkout and fails
                        // on a shipped installer, and the GitHub card replaced it.
                        // The comparison is still driven by `self.local` for the
                        // check, so nothing that reads it changes.
                    });
                });
        });
        self.chooser_window(ui.ctx(), lang, theme);
    }

    /// The folder chooser: the path it is in, the folders under it, and Open.
    fn chooser_window(&mut self, ctx: &egui::Context, lang: Lang, theme: Theme) {
        let Some(chooser) = self.chooser.as_mut() else { return };
        let mut close = false;
        let mut pick = false;
        let mut go_up = false;
        let mut enter: Option<String> = None;
        egui::Window::new(i18n::t(lang, "updater.selectInstance"))
            .collapsible(false)
            .resizable(false)
            .anchor(egui::Align2::CENTER_CENTER, Vec2::ZERO)
            .default_width(520.0)
            .show(ctx, |ui| {
                crate::text::label_ltr(ui, chooser.path.to_string_lossy().into_owned(), 12.0, theme.muted());
                ui.add_space(6.0);
                if let Some(error) = &chooser.error {
                    ui.add(Label::new(error.clone()).text_size(12.0).color(theme.danger()));
                }
                egui::ScrollArea::vertical().max_height(280.0).show(ui, |ui| {
                    if ui.button("..").clicked() {
                        go_up = true;
                    }
                    for name in &chooser.entries {
                        if ui.selectable_label(false, name.clone()).clicked() {
                            enter = Some(name.clone());
                        }
                    }
                });
                ui.add_space(8.0);
                row_ui(ui, lang, 28.0, |ui| {
                    if crate::screens::content::button_for(ui, theme, i18n::t(lang, "common.confirm")) {
                        pick = true;
                    }
                    ui.add_space(8.0);
                    if crate::screens::content::button_for(ui, theme, i18n::t(lang, "common.cancel")) {
                        close = true;
                    }
                });
            });
        if let Some(chooser) = self.chooser.as_mut() {
            if go_up {
                chooser.up();
            }
            if let Some(name) = enter {
                let next = chooser.path.join(name);
                if next.is_dir() {
                    chooser.path = next;
                    chooser.reload();
                }
            }
            if pick {
                self.target = chooser.path.to_string_lossy().into_owned();
                self.invalidate_plan(lang);
                close = true;
            }
        }
        if close {
            self.chooser = None;
        }
    }

    fn poll_backups(&mut self, ctx: &egui::Context) {
        use std::sync::mpsc::TryRecvError;
        use std::time::{Duration, Instant};
        let target = self.target.trim().to_owned();
        if self.backups_target.as_deref() != Some(target.as_str()) {
            self.backups_target = Some(target.clone());
            self.backups = None;
            self.backups_after = Instant::now() + Duration::from_millis(300);
        }
        if let Some(rx) = &self.backups_rx {
            match rx.try_recv() {
                Ok((origin, result)) => {
                    if origin == target { self.backups = Some(result); }
                    self.backups_rx = None;
                }
                Err(TryRecvError::Empty) => (),
                Err(TryRecvError::Disconnected) => {
                    self.backups_rx = None;
                    self.backups = Some(Err(String::new()));
                }
            }
        }
        if self.backups.is_none() && self.backups_rx.is_none() && !target.is_empty() && self.apply_rx.is_none() {
            let remaining = self.backups_after.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                let (tx, rx) = std::sync::mpsc::channel();
                std::thread::spawn(move || {
                    let result = Path::new(&target).canonicalize().map_err(|_| String::new()).and_then(|root| {
                        if !osler_core::instances::is_instance_dir(&root) { return Err(String::new()); }
                        patch_backups::list(&root, true)
                    });
                    let _ = tx.send((target, result));
                });
                self.backups_rx = Some(rx);
            } else { ctx.request_repaint_after(remaining); }
        }
        if self.backups_rx.is_some() { ctx.request_repaint_after(Duration::from_millis(50)); }
    }

    fn backups_card(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        egui::Frame::NONE.fill(theme.surface())
            .stroke(egui::Stroke::new(1.0, theme.border()))
            .corner_radius(metrics::RADIUS_LG)
            .inner_margin(egui::Margin::symmetric(metrics::CARD_PAD_X as i8, metrics::CARD_PAD_Y as i8))
            .show(ui, |ui| {
                ui.set_width(ui.available_width() - 2.0);
                ui.with_layout(crate::screens::column(lang), |ui| {
                    ui.add(Label::new(i18n::t(lang, "updater.backupsTitle")).text_size(13.0).color(theme.muted()));
                    ui.add_space(8.0);
                    let state = match &self.backups {
                        _ if self.target.trim().is_empty() => "updater.chooseInstance",
                        _ if self.apply_rx.is_some() => "common.loading",
                        None => "common.loading",
                        Some(Err(_)) => "updater.copiesUnavailable",
                        Some(Ok(rows)) if rows.is_empty() => "updater.noBackups",
                        Some(Ok(rows)) => {
                            for entry in rows {
                                let row_width = (ui.available_width() - 24.0).max(0.0);
                                egui::Frame::NONE.fill(theme.palette().surface_2)
                                    .corner_radius(metrics::RADIUS)
                                    .inner_margin(egui::Margin::symmetric(12, 8))
                                    .show(ui, |ui| {
                                        ui.set_width(row_width);
                                        crate::text::label_ltr(ui, entry.id.clone(), 13.0, theme.text());
                                        let key = if entry.id.starts_with("core-") { "updater.coreCopy" } else { "updater.patchCopy" };
                                        let num = i18n::count(lang, entry.file_count as u64, "common.noun.file");
                                        ui.add(Label::new(format!("{} · {}", i18n::t(lang, key), num)).text_size(12.0).color(theme.muted()));
                                        if entry.timestamp == 0 {
                                            ui.add(Label::new(i18n::t(lang, "updater.copyDateUnknown")).text_size(11.0).color(theme.muted()));
                                        } else {
                                            crate::text::label_ltr(ui, entry.formatted_date.clone(), 11.0, theme.muted());
                                        }
                                    });
                                ui.add_space(8.0);
                            }
                            "updater.copiesReadOnly"
                        }
                    };
                    ui.add(Label::new(i18n::t(lang, state)).text_size(13.0).color(theme.muted()));
                });
            });
    }

    /// The page's "Update from GitHub" card: the repository and the branch, one
    /// check, one apply, the sentence about what is never touched, and the
    /// answer under it.
    fn github_card(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: &osler_core::Ctx) {
        let mut check = false;
        let mut apply = false;
        let busy = self.plan_rx.is_some() || self.apply_rx.is_some();
        let can_apply = self
            .plan
            .as_ref()
            .map(|bound| bound.diff.can_update)
            .unwrap_or(false);
        egui::Frame::NONE
            .fill(theme.surface())
            .stroke(egui::Stroke::new(1.0, theme.border()))
            .corner_radius(metrics::RADIUS_LG)
            .inner_margin(egui::Margin::symmetric(
                metrics::CARD_PAD_X as i8,
                metrics::CARD_PAD_Y as i8,
            ))
            .show(ui, |ui| {
                ui.set_width(ui.available_width() - 2.0);
                ui.with_layout(crate::screens::column(lang), |ui| {
                    ui.add(Label::new(i18n::t(lang, "updater.ghTitle")).text_size(13.0).color(theme.muted()));
                    ui.add_space(4.0);
                    ui.add(
                        Label::new(i18n::t(lang, "updater.ghIntro"))
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                    ui.add_space(8.0);
                    let previous = (self.repo.clone(), self.branch.clone());
                    row_ui(ui, lang, 32.0, |ui| {
                        let total = ui.available_width();
                        // The page gives the repository the row minus its two buttons.
                        let repo_width = (total - 250.0).max(200.0);
                        egui::Frame::NONE
                            .fill(theme.palette().surface_2)
                            .stroke(egui::Stroke::new(1.0, theme.palette().border_strong))
                            .corner_radius(metrics::RADIUS)
                            .inner_margin(egui::Margin::symmetric(12, 6))
                            .show(ui, |ui| {
                                ui.add_sized(
                                    [repo_width - 26.0, 20.0],
                                    egui::TextEdit::singleline(&mut self.repo)
                                        .hint_text("owner/repository")
                                        .frame(egui::Frame::NONE)
                                        .text_color(theme.text())
                                        .font(egui::FontId::monospace(13.0)),
                                );
                            });
                        ui.add_space(8.0);
                        check = ui
                            .scope(|ui| crate::screens::content::button_for(ui, theme, i18n::t(lang, "updater.ghCheck")))
                            .inner;
                        ui.add_space(8.0);
                        let label = if self.confirm {
                            i18n::t(lang, "common.confirm")
                        } else {
                            i18n::t(lang, "updater.ghApply")
                        };
                        let hit = ui.add_enabled_ui(can_apply && !busy, |ui| {
                            ui.scope(|ui| crate::screens::content::button_for(ui, theme, label))
                        });
                        // A proof run clicks the real button, so it reads the
                        // rect from here rather than guessing pixels.
                        if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
                            let ppp = ui.ctx().pixels_per_point();
                            let center = hit.response.rect.center();
                            eprintln!(
                                "OSLER_RECT apply px={:.0},{:.0} ppp={}",
                                center.x * ppp,
                                center.y * ppp,
                                ppp
                            );
                        }
                        if hit.inner.inner {
                            if self.confirm {
                                self.confirm = false;
                                apply = true;
                            } else {
                                self.confirm = true;
                                self.notice = Some((i18n::t(lang, "updater.confirmReview").to_string(), false));
                            }
                        }
                    });
                    ui.add_space(8.0);
                    ui.add(
                        Label::new(i18n::t(lang, "updater.ghPreserved"))
                            .text_size(11.0)
                            .color(theme.muted()),
                    );
                    if let Some((text, is_error)) = self.notice.clone() {
                        ui.add_space(6.0);
                        ui.add(
                            Label::new(text)
                                .text_size(12.0)
                                .color(if is_error { theme.danger() } else { theme.muted() }),
                        );
                    }
                    if (self.repo != previous.0 || self.branch != previous.1) && self.plan.is_some() {
                        self.invalidate_plan(lang);
                    }
                });
            });
        if check {
            self.start_plan(ctx, lang);
        }
        if apply {
            self.start_apply(ctx, lang);
        }
    }

    /// What an applied update left behind: the count, the commit, and the folder
    /// holding a copy of every file it touched.
    fn done_card(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, target: &Path, report: &ApplyReport) {
        egui::Frame::NONE
            .fill(theme.surface())
            .stroke(egui::Stroke::new(1.0, theme.border()))
            .corner_radius(metrics::RADIUS_LG)
            .inner_margin(egui::Margin::symmetric(
                metrics::CARD_PAD_X as i8,
                metrics::CARD_PAD_Y as i8,
            ))
            .show(ui, |ui| {
                ui.set_width(ui.available_width() - 2.0);
                ui.with_layout(crate::screens::column(lang), |ui| {
                    let title = if report.success { "updater.doneTitle" } else { "updater.partialTitle" };
                    ui.add(Label::new(i18n::t(lang, title)).font(TextRole::Headline));
                    ui.add(
                        Label::new(format!(
                            "{} · {}",
                            i18n::t_args(
                                lang,
                                "updater.modified",
                                &[("count", &i18n::count(lang, report.updated as u64, "common.noun.file"))],
                            ),
                            i18n::t_args(
                                lang,
                                "updater.added",
                                &[("count", &i18n::count(lang, report.added as u64, "common.noun.file"))],
                            ),
                        ))
                        .font(TextRole::Subheadline)
                        .color(theme.muted()),
                    );
                    ui.add_space(8.0);
                    ui.add(
                        Label::new(i18n::t(lang, "updater.resultTarget"))
                            .font(TextRole::Subheadline)
                            .color(theme.muted()),
                    );
                    ui.add(
                        Label::new(target.display().to_string())
                            .font(TextRole::Subheadline)
                            .color(theme.text()),
                    );
                    ui.add_space(4.0);
                    ui.add(
                        Label::new(i18n::t(lang, "updater.doneBackup"))
                            .font(TextRole::Subheadline)
                            .color(theme.muted()),
                    );
                    ui.add(
                        Label::new(report.backup_dir.clone())
                            .font(TextRole::Subheadline)
                            .color(theme.text()),
                    );
                    ui.add_space(4.0);
                    ui.add(
                        Label::new(i18n::t_args(
                            lang,
                            if report.marker_written { "updater.doneCommit" } else { "updater.reviewCommit" },
                            &[("commit", &report.commit.chars().take(8).collect::<String>())],
                        ))
                        .font(TextRole::Subheadline)
                        .color(theme.muted()),
                    );
                    ui.add(
                        Label::new(i18n::t(lang, "updater.doneUndo"))
                            .font(TextRole::Subheadline)
                            .color(theme.muted()),
                    );
                });
            });
    }

    fn target_card(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: &osler_core::Ctx) {
        egui::Frame::NONE
            .fill(theme.surface())
            .stroke(egui::Stroke::new(1.0, theme.border()))
            .corner_radius(metrics::RADIUS_LG)
            .inner_margin(egui::Margin::symmetric(
                metrics::CARD_PAD_X as i8,
                metrics::CARD_PAD_Y as i8,
            ))
            .show(ui, |ui| {
                ui.set_width(ui.available_width() - 2.0);
                ui.with_layout(crate::screens::column(lang), |ui| {
                    ui.add(
                        Label::new(i18n::t(lang, "updater.targetInstance"))
                            .font(TextRole::Subheadline)
                            .color(theme.muted()),
                    );
                    ui.add_space(6.0);
                    let mut check = false;
                    let previous = (self.target.clone(), self.repo.clone(), self.branch.clone());
                    row_ui(ui, lang, 32.0, |ui| {
                        // The field takes what the two buttons leave.
                        let width = (ui.available_width() - 230.0).max(200.0);
                        egui::Frame::NONE
                            .fill(theme.palette().surface_2)
                            .stroke(egui::Stroke::new(1.0, theme.palette().border_strong))
                            .corner_radius(metrics::RADIUS)
                            .inner_margin(egui::Margin::symmetric(12, 6))
                            .show(ui, |ui| {
                                let field = ui.add_sized(
                                    [width - 26.0, 20.0],
                                    egui::TextEdit::singleline(&mut self.target)
                                        .hint_text("/path/to/osler-instance")
                                        .frame(egui::Frame::NONE)
                                        .text_color(theme.text())
                                        .font(egui::FontId::monospace(13.0)),
                                );
                                debug_rect("target", field.rect);
                            });
                        ui.add_space(8.0);
                        // The page's Browse: a folder chooser drawn here rather
                        // than a dialog plugin, so the window keeps no crate it
                        // cannot prove.
                        let browse = ui.scope(|ui| crate::screens::content::button_for(ui, theme, i18n::t(lang, "instance.browse")));
                        debug_rect("browse", browse.response.rect);
                        if browse.inner {
                            self.chooser = Some(DirChooser::open(&self.target));
                        }
                        ui.add_space(8.0);
                        let hit = ui.scope(|ui| crate::screens::content::button_for(ui, theme, i18n::t(lang, "updater.checkUpdates")));
                        debug_rect("check", hit.response.rect);
                        check = hit.inner;
                    });
                    if (self.target != previous.0 || self.repo != previous.1 || self.branch != previous.2) && self.plan.is_some() {
                        self.invalidate_plan(lang);
                    }
                    if check {
                        self.start_plan(ctx, lang);
                    }
                });
            });
    }

    fn plan_card(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: &osler_core::Ctx) {
        let Some(bound) = self.plan.as_ref() else { return };
        let target = bound.target.path().to_string_lossy().into_owned();
        let plan = bound.diff.clone();
        let mut close = false;
        egui::Frame::NONE
            .fill(theme.surface())
            .stroke(egui::Stroke::new(1.0, theme.border()))
            .corner_radius(metrics::RADIUS_LG)
            .inner_margin(egui::Margin::symmetric(
                metrics::CARD_PAD_X as i8,
                metrics::CARD_PAD_Y as i8,
            ))
            .show(ui, |ui| {
                ui.set_width(ui.available_width() - 2.0);
                ui.with_layout(crate::screens::column(lang), |ui| {
                    ui.add(Label::new(i18n::t(lang, "updater.reviewedTarget")).text_size(12.0).color(theme.muted()));
                    crate::text::label_ltr(ui, target.clone(), 12.0, theme.text());
                    ui.add(Label::new(i18n::t(lang, "updater.reviewedSource")).text_size(12.0).color(theme.muted()));
                    crate::text::label_ltr(ui, format!("{} @ {}", plan.repo, plan.branch), 12.0, theme.text());
                    crate::text::label_ltr(ui, plan.latest_commit.clone(), 11.0, theme.muted());
                    ui.add_space(8.0);
                    let head = if plan.can_update {
                        i18n::t_args(
                            lang,
                            "updater.updatesAvailable",
                            &[(
                                "count",
                                &i18n::count(lang, plan.changed.len() as u64, "common.noun.file"),
                            )],
                        )
                    } else {
                        i18n::t(lang, "updater.upToDate").to_string()
                    };
                    ui.add(Label::new(head).font(TextRole::Headline));
                    ui.add(
                        Label::new(format!(
                            "{} · {}",
                            i18n::t_args(
                                lang,
                                "updater.modified",
                                &[("count", &i18n::count(lang, plan.changed_count as u64, "common.noun.file"))],
                            ),
                            i18n::t_args(
                                lang,
                                "updater.added",
                                &[("count", &i18n::count(lang, plan.added_count as u64, "common.noun.file"))],
                            ),
                        ))
                        .font(TextRole::Subheadline)
                        .color(theme.muted()),
                    );
                    ui.add_space(8.0);
                    // The page's green strip: what the update will not touch.
                    egui::Frame::NONE
                        .fill(theme.success().gamma_multiply(0.12))
                        .stroke(egui::Stroke::new(1.0, theme.success().gamma_multiply(0.35)))
                        .corner_radius(metrics::RADIUS_SM)
                        .inner_margin(egui::Margin::symmetric(12, 8))
                        .show(ui, |ui| {
                            ui.set_width(ui.available_width() - 2.0);
                            ui.add(
                                Label::new(i18n::t(lang, "updater.protectedTitle"))
                                    .font(TextRole::Subheadline)
                                    .color(theme.success()),
                            );
                            ui.add(
                                Label::new(i18n::t(lang, "updater.protectedBody"))
                                    .text_size(11.0)
                                    .color(theme.muted()),
                            );
                        });
                    ui.add_space(8.0);
                    for change in plan.changed.iter().take(12) {
                        let status = if change.status == "added" {
                            i18n::t(lang, "updater.diff.added")
                        } else {
                            i18n::t(lang, "updater.diff.modified")
                        };
                        row_ui(ui, lang, rhythm::LINE, |ui| {
                            ui.add(
                                Label::new(change.path.clone())
                                    .font(TextRole::Subheadline)
                                    .color(theme.text()),
                            );
                            ui.add_space(8.0);
                            ui.add(
                                Label::new(status.to_string())
                                    .font(TextRole::Subheadline)
                                    .color(theme.muted()),
                            );
                        });
                    }
                    if plan.changed.len() > 12 {
                        ui.add(
                            Label::new(format!("+{}", plan.changed.len() - 12))
                                .font(TextRole::Subheadline)
                                .color(theme.muted()),
                        );
                    }
                    ui.add_space(10.0);
                    row_ui(ui, lang, 28.0, |ui| {
                        if crate::screens::content::button_for(
                            ui,
                            theme,
                            i18n::t(lang, "instances.planClose"),
                        ) {
                            close = true;
                        }
                    });
                });
            });
        if close {
            self.plan = None;
            self.confirm = false;
        }
    }

    /// Set the folder the screen points at, for a render that has to open on a
    /// given instance the way OSLER_ROOT opens the window on one.
    pub fn set_target(&mut self, path: String) {
        self.target = path;
    }

    fn invalidate_plan(&mut self, lang: Lang) {
        self.plan = None;
        self.confirm = false;
        self.notice = Some((i18n::t(lang, "updater.targetChanged").to_string(), true));
    }

    fn start_plan(&mut self, ctx: &osler_core::Ctx, lang: Lang) {
        if self.plan_rx.is_some() || self.apply_rx.is_some() { return; }
        self.plan = None;
        self.confirm = false;
        let Some(target) = read_target(&self.target) else {
            self.notice = Some((i18n::t(lang, "updater.chooseInstance").to_string(), true));
            return;
        };
        let (repo, branch) = match self.source(ctx, target.path()) {
            Ok(source) => source,
            Err(error) => { self.notice = Some((error, true)); return; }
        };
        let (tx, rx) = std::sync::mpsc::channel();
        self.notice = Some((i18n::t(lang, "updater.checking").to_string(), false));
        std::thread::spawn(move || {
            let diff = core_sync::build_plan(target.path(), &repo, &branch);
            let _ = tx.send(BoundPlan { target, diff });
        });
        self.plan_rx = Some(rx);
    }

    fn source(&self, ctx: &osler_core::Ctx, target: &Path) -> Result<(String, String), String> {
        let repo = if self.repo.trim().is_empty() {
            let path = target.to_string_lossy();
            osler_core::instances::list(ctx).into_iter()
                .find(|row| osler_core::instances::same_path(&row.path, &path))
                .map(|row| row.repo).filter(|repo| !repo.trim().is_empty())
                .unwrap_or_else(|| core_sync::DEFAULT_REPO.to_owned())
        } else { self.repo.trim().to_owned() };
        let branch = if self.branch.trim().is_empty() { core_sync::DEFAULT_BRANCH } else { self.branch.trim() };
        Ok((core_sync::parse_repo(&repo)?, branch.to_owned()))
    }

    fn still_reviewed(&self, ctx: &osler_core::Ctx, bound: &BoundPlan) -> bool {
        read_target(&self.target).as_ref() == Some(&bound.target)
            && self.source(ctx, bound.target.path()).is_ok_and(|(repo, branch)| repo == bound.diff.repo && branch == bound.diff.branch)
    }

    fn start_apply(&mut self, ctx: &osler_core::Ctx, lang: Lang) {
        if self.apply_rx.is_some() || self.local.busy() { return; }
        let Some(bound) = self.plan.take() else { return; };
        if !self.still_reviewed(ctx, &bound) || !bound.diff.is_bound_to(&bound.target) {
            self.invalidate_plan(lang);
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let changed = i18n::t(lang, "updater.targetChanged").to_string();
        self.notice = Some((i18n::t(lang, "updater.applying").to_string(), false));
        std::thread::spawn(move || {
            let mut progress = |_: usize, _: usize, _: &str| {};
            let result = if core_sync::ReviewTarget::read(bound.target.path()).ok().as_ref() == Some(&bound.target) {
                core_sync::apply_plan(bound.target.path(), &bound.diff, &mut progress)
            } else {
                Err(changed)
            };
            let _ = tx.send((bound.target.path().to_path_buf(), result));
        });
        self.apply_rx = Some(rx);
    }

    fn poll(&mut self, ctx: &osler_core::Ctx) {
        use std::sync::mpsc::TryRecvError;
        if let Some(rx) = &self.plan_rx {
            match rx.try_recv() {
                Ok(plan) => {
                    self.plan_rx = None;
                    // A proof run needs to know what the plan decided, not just
                    // that a button was drawn.
                    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
                        eprintln!(
                            "OSLER_PLAN can_update={} changed={} added={} blocker={:?}",
                            plan.diff.can_update,
                            plan.diff.changed_count,
                            plan.diff.added_count,
                            plan.diff.blocker
                        );
                    }
                    if !self.still_reviewed(ctx, &plan) {
                        self.invalidate_plan(self.lang);
                    } else if let Some(blocker) = plan.diff.blocker.clone() {
                        self.notice = Some((blocker, true));
                        self.plan = None;
                    } else {
                        self.notice = None;
                        self.plan = Some(plan);
                    }
                }
                Err(TryRecvError::Empty) => {}
                Err(TryRecvError::Disconnected) => self.plan_rx = None,
            }
        }
        if let Some(rx) = &self.apply_rx {
            match rx.try_recv() {
                Ok((target, Ok(report))) => {
                    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
                        eprintln!(
                            "OSLER_APPLY success={} updated={} added={} failed={} backup={:?} failures={:?}",
                            report.success, report.updated, report.added, report.failed, report.backup_dir, report.failures
                        );
                    }
                    self.apply_rx = None;
                    self.backups = None;
                    self.backups_rx = None;
                    self.plan = None;
                    self.last = if !report.backup_dir.is_empty() { Some((target, report.clone())) } else { None };
                    // A successful run is reported by the card, which carries
                    // the counts and the backup folder. A line saying the same
                    // thing above it would be the same result twice.
                    self.notice = if report.success {
                        None
                    } else if report.failures.is_empty() {
                        Some((i18n::t(self.lang, "updater.failed").to_string(), true))
                    } else {
                        Some((report.failures.join("; "), true))
                    };
                    let _ = ctx;
                }
                Ok((_, Err(error))) => {
                    self.apply_rx = None;
                    self.notice = Some((error, true));
                }
                Err(TryRecvError::Empty) => {}
                Err(TryRecvError::Disconnected) => self.apply_rx = None,
            }
        }
    }
}

fn source_field(ui: &mut egui::Ui, lang: Lang, theme: Theme, key: &str, value: &mut String, hint: &str) {
    ui.add_space(4.0);
    ui.add(Label::new(i18n::t(lang, key)).text_size(12.0).color(theme.muted()));
    egui::Frame::NONE
        .fill(theme.palette().surface_2)
        .stroke(egui::Stroke::new(1.0, theme.palette().border_strong))
        .corner_radius(metrics::RADIUS)
        .inner_margin(egui::Margin::symmetric(12, 6))
        .show(ui, |ui| {
            let field = ui.add_sized([ui.available_width().max(120.0), 20.0], egui::TextEdit::singleline(value)
                .hint_text(hint).frame(egui::Frame::NONE).text_color(theme.text())
                .font(egui::FontId::monospace(13.0)));
            debug_rect(key, field.rect);
        });
}

fn debug_rect(label: &str, rect: egui::Rect) {
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let point = rect.center();
        eprintln!("OSLER_RECT updater-{label} px={:.0},{:.0}", point.x, point.y);
    }
}

#[cfg(test)]
mod reviewed_target_tests {
    use super::*;

    #[test]
    fn a_review_is_bound_to_one_instance_and_its_config() {
        let scratch = std::env::temp_dir().join(format!("osler-core-update-target-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&scratch);
        let one = scratch.join("school-one");
        let two = scratch.join("school-two");
        for root in [&one, &two] {
            std::fs::create_dir_all(root.join("public")).unwrap();
            std::fs::write(root.join("package.json"), b"{}").unwrap();
            std::fs::write(root.join("public/osler.config.json"), b"{}").unwrap();
        }
        let first = one.to_string_lossy();
        let reviewed = read_target(&first).unwrap();
        assert!(read_target(&first).as_ref() == Some(&reviewed));
        assert!(read_target(&two.to_string_lossy()).as_ref() != Some(&reviewed));
        std::fs::write(one.join("public/osler.config.json"), br#"{"edited":true}"#).unwrap();
        assert!(read_target(&first).as_ref() != Some(&reviewed));
        assert!(read_target(&scratch.to_string_lossy()).is_none());
        std::fs::remove_dir_all(scratch).unwrap();
    }
}
