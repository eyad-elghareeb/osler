// screens/instances.rs — every Osler instance this computer has.
//
// The rows come from `osler_core::instances::list`, which reads the same
// `instances.json` the Tauri app reads, in the same app config folder. Open,
// Add folder, New instance, Remove and the project pill all act.
//
// Local updates are reviewed against one registered folder and one GitHub commit.
// Repository workflow dispatch is a separate operation.
//
// Every row is laid out with the direction of the language, not the direction
// of the window's default: in Arabic the first widget of a row sits on the
// right, and text inside a column starts at the right edge.

use std::sync::Arc;

use fastframe_ui::{Label, TextRole};

use egui::{Sense, UiBuilder, Vec2};

use crate::i18n::{self, Lang};
use crate::screens::{data_label, row_ui};
use crate::theme::Theme;
use crate::tokens::metrics;
use osler_core::core_sync::{self, CoreUpdatePlan, ReviewTarget};
use osler_core::instances::{self, InstanceRow};

/// The vertical rhythm of this screen.
///
/// Spacing is the one dimension that is craft rather than a copy: the blocks,
/// their order and everything that holds text stay the reference's, and the
/// steps between and inside them sit on an 8pt grid instead of the reference's
/// ad-hoc values. Where the stylesheet fixes a step it is quoted.
mod rhythm {
    /// `.view { padding-block: 1.5rem }` — applied by the window, so the screen
    /// itself adds nothing on top.
    pub const VIEW_TOP: f32 = 3.0;
    /// `h1 { margin-block: 0 0.25rem }` is 4px, but a browser's h1 line box is
    /// taller than this renderer's Title line box, so the same 4 leaves the two
    /// lines 7px closer than the reference shows them. The step is set from the
    /// measured ink instead: 12 lands the gap on the reference's 46px and keeps
    /// the pair reading as one group.
    pub const TITLE_TO_SUBTITLE: f32 = 12.0;
    /// `.view-header { margin-bottom: 1.25rem }` is 20px between boxes, which
    /// measured 28px of ink against the reference's 50. 32 puts the block step
    /// where the reference has it and keeps the toolbar a separate block from
    /// the title group rather than part of it.
    pub const HEADER_TO_TOOLBAR: f32 = 30.0;
    /// The caption under the toolbar, then the list: two steps, because the
    /// caption belongs to the list below it, not to the toolbar above it.
    pub const TOOLBAR_TO_CAPTION: f32 = 12.0;
    /// The list opens with its own step inside the scroll area, so the caption
    /// to first card gap is that step plus this one; measured, 8 here lands the
    /// gap on the reference's 55px.
    pub const CAPTION_TO_LIST: f32 = 12.0;
    /// `.card { margin-bottom: 0.75rem }`
    pub const CARD_GAP: f32 = 12.0;
    /// The Instances rows override `.card`'s 16/18 with `padding: 1rem 1.25rem`.
    pub const ROW_PAD_Y: f32 = 16.0;
    pub const ROW_PAD_X: f32 = 20.0;
    /// Inside a row the group is tighter than the blocks outside it.
    pub const NAME_TO_PATH: f32 = 0.0;
    pub const PATH_TO_REPO: f32 = 3.0;
    pub const REPO_TO_ACTIONS: f32 = 2.0;
    pub const SENTENCE_TO_ACTIONS: f32 = 8.0;
}

/// The toolbar's buttons. Two of them leave the screen, so the screen records
/// the click and the window acts on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListAction {
    AddFolder,
    NewInstance,
    /// `navigate("git")`, which the Tauri app redirects to Run & Publish.
    OpenGithub,
    /// A row's Open: the root is set and the dashboard is where the window
    /// goes next, which is what the Tauri window does.
    OpenDashboard,
}

#[derive(Clone, PartialEq, Eq)]
struct UpdateSource {
    path: String,
    repo: String,
    branch: String,
}

#[derive(Clone)]
struct LocalReview {
    source: UpdateSource,
    target: ReviewTarget,
    plan: CoreUpdatePlan,
}

pub struct Instances {
    pub rows: Vec<InstanceRow>,
    /// What the two fields in each row's card hold while it is being edited,
    /// keyed by the instance's path. Seeded from the registry on every load, so
    /// a reload after a save shows what was saved.
    pub edits: std::collections::HashMap<String, Edit>,
    /// A Remove that has been asked about once: the row's button turns into a
    /// confirmation and the second click does it, the way the Tauri window asks
    /// with the name and the path before it forgets an instance.
    pub confirm_remove: Option<String>,
    /// What the toolbar was asked to do this frame. The window handles it,
    /// because adding a folder and starting a new instance both leave this
    /// screen.
    pub action: Option<ListAction>,
    /// `<details open>`: the local update lives behind the disclosure, so the
    /// arrow has to open it.
    pub advanced_open: bool,
    /// A plan from GitHub waiting to be confirmed, with the instance it is for.
    pending_plan: Option<LocalReview>,
    /// The three calls that talk to GitHub run on their own threads, because
    /// this crate is synchronous and the window must keep drawing.
    plan_rx: Option<std::sync::mpsc::Receiver<LocalReview>>,
    apply_rx: Option<
        std::sync::mpsc::Receiver<Result<osler_core::core_sync::ApplyReport, String>>,
    >,
    dispatch_rx: Option<std::sync::mpsc::Receiver<Result<String, String>>>,
    /// One line under the toolbar: what the last run did, or why it could not.
    notice: Option<(String, bool)>,
    /// Update on GitHub asks once before it starts a run, the way Remove does.
    confirm_github: Option<(UpdateSource, ReviewTarget)>,
    /// Which call is in flight, for the line that says so.
    busy: Option<String>,
    /// The language of the last frame, so a finished background call writes its
    /// line in the same one.
    lang: Lang,
    pub default_root: Option<String>,
    pub error: Option<String>,
    pub loaded: bool,
}

/// The two fields of a row's card.
#[derive(Clone, Default)]
pub struct Edit {
    pub repo: String,
    pub branch: String,
}

/// What a row's card asked for, carried out once the row has been drawn.
#[derive(Clone, Copy, PartialEq, Eq)]
enum RowAction {
    Save,
    Open,
    Remove,
}

impl Default for Instances {
    fn default() -> Self {
        Self {
            rows: Vec::new(),
            edits: std::collections::HashMap::new(),
            confirm_remove: None,
            action: None,
            advanced_open: false,
            pending_plan: None,
            plan_rx: None,
            apply_rx: None,
            dispatch_rx: None,
            notice: None,
            confirm_github: None,
            busy: None,
            lang: Lang::En,
            default_root: None,
            error: None,
            loaded: false,
        }
    }
}

impl Instances {
    /// Read the list. Called on boot and from the Refresh button; the Tauri
    /// screen does the same, and its "busy" flag exists for the same reason.
    pub fn load(&mut self, ctx: &osler_core::Ctx) {
        self.error = None;
        self.rows = match instances::list_checked(ctx) {
            Ok(rows) => rows,
            Err(error) => {
                self.error = Some(error.to_string());
                Vec::new()
            }
        };
        self.default_root = directories::BaseDirs::new().map(|dirs| {
            instances::default_root(dirs.home_dir())
                .to_string_lossy()
                .to_string()
        });
        self.loaded = true;
        self.edits = self
            .rows
            .iter()
            .map(|row| {
                let branch = if row.branch.is_empty() {
                    "main".to_string()
                } else {
                    row.branch.clone()
                };
                (
                    row.path.clone(),
                    Edit {
                        repo: row.repo.clone(),
                        branch,
                    },
                )
            })
            .collect();
    }

    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<osler_core::Ctx>) {
        self.body(ui, lang, theme, ctx);
    }

    fn body(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<osler_core::Ctx>) {
        self.lang = lang;
        self.poll_updates(&ctx);
        if self.pending_plan.as_ref().is_some_and(|review| !self.still_linked(&review.source)) {
            self.pending_plan = None;
            self.notice = Some((i18n::t(lang, "updater.targetChanged").into(), true));
        }
        // egui only repaints when something asks it to. A call running on its
        // own thread is exactly that something, so the frame loop keeps going
        // until the answer lands and the screen can show it.
        if self.plan_rx.is_some() || self.apply_rx.is_some() || self.dispatch_rx.is_some() {
            ui.ctx().request_repaint();
        }
        ui.add_space(rhythm::VIEW_TOP);
        // `.view-header`: the title with the view's own 20px icon before it, and
        // the subtitle on its own line 4px under it (`h1 { margin-block: 0
        // 0.25rem }`), not beside it.
        row_ui(ui, lang, 30.0, |ui| {
            let (icon_rect, _) =
                ui.allocate_exact_size(egui::Vec2::splat(20.0), egui::Sense::hover());
            crate::icons::paint(ui, "title-instances", icon_rect.center(), 20.0, theme.text());
            // The page puts one space between the icon and the title, not a gap:
            // measured, its text starts 10px after the icon's ink ends.
            ui.add_space(2.0);
            // `.view-header h1 { font-size: 1.5rem; font-weight: 700;
            // letter-spacing: -0.01em }`, drawn from an explicit font so the size
            // that reaches the pixels is the size declared here.
            let (text_rect, _) =
                ui.allocate_exact_size(Vec2::new(ui.available_width(), 30.0), Sense::hover());
            // One galley for the whole string, so the face's kerning survives:
            // laying it out character by character to apply `letter-spacing`
            // lost the kerning and made the word 12px wider than the reference.
            // The size is 24px in the stylesheet; at 24 this renderer sets the
            // word 4px wider than the browser does, and 23.5 lands it on the
            // reference's ink with the same cap height.
            let galley = crate::text::galley(ui, 
                i18n::t(lang, "instances.title").to_string(),
                heading_font(23.0),
                theme.text(),
            );
            let x = if lang.rtl() {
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
        ui.add_space(rhythm::TITLE_TO_SUBTITLE);
        // `.view-subtitle` has no rule of its own in the stylesheet, so the class
        // inherits the page's `body { font-size: 14px }`. Measured: 14px here is
        // 468.3 wide against the reference's 467, where 13px was 434.
        let (line_rect, _) =
            ui.allocate_exact_size(Vec2::new(ui.available_width(), 20.0), Sense::hover());
        let galley = crate::text::galley(ui, 
            i18n::t(lang, "instances.subtitle").to_string(),
            body_font(14.0),
            theme.muted(),
        );
        let x = if lang.rtl() {
            line_rect.max.x - galley.size().x
        } else {
            line_rect.min.x
        };
        ui.painter().galley(
            egui::pos2(x, line_rect.center().y - galley.size().y / 2.0),
            galley,
            theme.muted(),
        );
        ui.add_space(rhythm::HEADER_TO_TOOLBAR);

        // The toolbar row the Tauri screen has: `.btn.btn-sm` buttons, `gap:
        // 0.5rem`, `margin-bottom: 1rem`. With nothing in the list, Update on
        // GitHub and the disclosure have nothing to act on and are not offered,
        // which is what the Tauri render does too.
        let has_rows = !self.rows.is_empty();
        let mut refresh = false;
        let mut action: Option<ListAction> = None;
        row_ui(ui, lang, 30.0, |ui| {
            if action_button(
                ui,
                theme,
                i18n::t(lang, "instances.addFolder"),
                Btn::Primary,
            ) {
                action = Some(ListAction::AddFolder);
            }
            ui.add_space(8.0);
            if action_button(
                ui,
                theme,
                i18n::t(lang, "instances.newInstance"),
                Btn::Secondary,
            ) {
                action = Some(ListAction::NewInstance);
            }
            ui.add_space(8.0);
            if action_button(ui, theme, i18n::t(lang, "common.refresh"), Btn::Ghost) {
                refresh = true;
            }
            if has_rows {
                ui.add_space(8.0);
                let github_label = if self.confirm_github.is_some() {
                    i18n::t(lang, "common.confirm")
                } else {
                    i18n::t(lang, "instances.updateOnGithub")
                };
                if action_button(ui, theme, github_label, Btn::Primary) {
                    if let Some((source, target)) = self.confirm_github.take() {
                        self.start_dispatch(&ctx, source, target, lang);
                    } else if let Some(source) = self.linked_target() {
                        match ReviewTarget::read(std::path::Path::new(&source.path)) {
                            Ok(target) => {
                                let text = i18n::t(lang, "instances.reviewDispatch").to_string();
                                self.pending_plan = None;
                                self.confirm_github = Some((source, target));
                                self.notice = Some((text, false));
                            }
                            Err(error) => self.notice = Some((error, true)),
                        }
                    } else {
                        self.notice = Some((i18n::t(lang, "instances.updateOnGithubNeedsRepo").into(), true));
                    }
                }
                // `<details><summary>` sits on this same row in the reference,
                // not under it: its `margin-top: 0.5rem` inside a wrapping flex
                // row only shifts it a little and does not change the row's
                // height.
                ui.add_space(8.0);
                let arrow = if self.advanced_open {
                    "\u{25BE}"
                } else {
                    "\u{25B8}"
                };
                let summary = ui.add(
                    Label::new(format!(
                        "{arrow} {}",
                        i18n::t(lang, "instances.advanced")
                    ))
                    .font(TextRole::Subheadline)
                    .color(theme.muted()),
                );
                if summary.interact(Sense::click()).clicked() {
                    self.advanced_open = !self.advanced_open;
                }
            }
        });

        // `<details>` content: the hint line and the button that writes upstream
        // changes straight into the folder. It is behind the disclosure because
        // it writes to this computer, unlike the repository update above it.
        if self.advanced_open {
            ui.add_space(8.0);
            ui.add(
                Label::new(i18n::t(lang, "instances.updateLocalHint"))
                    .font(TextRole::Subheadline)
                    .color(theme.muted()),
            );
            ui.add_space(8.0);
            if action_button(
                ui,
                theme,
                i18n::t(lang, "instances.checkLocalUpdate"),
                Btn::Secondary,
            ) {
                self.start_plan(&ctx, lang);
            }
        }

        if let Some((text, is_error)) = self.notice.clone() {
            ui.add_space(8.0);
            ui.add(
                Label::new(text)
                    .font(TextRole::Subheadline)
                    .color(if is_error { theme.danger() } else { theme.muted() }),
            );
        }

        if let Some((source, target)) = &self.confirm_github {
            let closed = ui.with_layout(crate::screens::column(lang), |ui| {
                crate::text::label_ltr(ui, format!("{} @ {}", source.repo, source.branch), 12.0, theme.text());
                crate::text::label_ltr(ui, target.path().display().to_string(), 12.0, theme.muted());
                action_button(ui, theme, i18n::t(lang, "instances.planClose"), Btn::Ghost)
            }).inner;
            if closed {
                self.confirm_github = None;
                self.notice = None;
            }
        }

        // Display the same target and commit that the apply job receives.
        if let Some(review) = self.pending_plan.clone() {
            let plan = &review.plan;
            ui.add_space(12.0);
            let mut apply = false;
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
                    ui.with_layout(crate::screens::column(lang), |ui| {
                        ui.set_width(ui.available_width() - 2.0);
                        ui.add(Label::new(i18n::t(lang, "instances.planTitle")).font(TextRole::Headline));
                        ui.add_space(4.0);
                        crate::text::label_ltr(ui, review.target.path().display().to_string(), 12.0, theme.text());
                        crate::text::label_ltr(ui, format!("{} @ {}", plan.repo, plan.branch), 12.0, theme.text());
                        crate::text::label_ltr(ui, plan.latest_commit.clone(), 11.0, theme.muted());
                        ui.add_space(8.0);
                        let name = self
                            .rows
                            .iter()
                            .find(|row| row.path == review.source.path)
                            .map(|row| row.name.clone())
                            .unwrap_or_else(|| review.source.path.clone());
                        let state = match osler_core::core_sync::plan_state(plan) {
                            "blocked" => plan.blocker.clone().unwrap_or_default(),
                            "current" => i18n::t(lang, "instances.stateCurrent").to_string(),
                            _ => i18n::t_args(
                                lang,
                                "instances.stateBehind",
                                &[
                                    (
                                        "changed",
                                        &i18n::count(lang, plan.changed_count as u64, "common.noun.file"),
                                    ),
                                    (
                                        "added",
                                        &i18n::count(lang, plan.added_count as u64, "common.noun.file"),
                                    ),
                                ],
                            ),
                        };
                        ui.add(Label::new(name).font(TextRole::Body));
                        ui.add(Label::new(state).color(theme.muted()));
                        ui.add(Label::new(i18n::t(lang, "instances.updateConfirm")).text_size(12.0).color(theme.muted()));
                        ui.add_space(10.0);
                        row_ui(ui, lang, 28.0, |ui| {
                            let apply_label = i18n::t(lang, "instances.updateThese");
                            if plan.can_update && action_button(ui, theme, apply_label, Btn::Primary) {
                                apply = true;
                            }
                            ui.add_space(8.0);
                            if action_button(
                                ui,
                                theme,
                                i18n::t(lang, "instances.planClose"),
                                Btn::Ghost,
                            ) {
                                close = true;
                            }
                        });
                    });
                });
            if apply {
                self.start_apply(&ctx, lang);
            } else if close {
                self.pending_plan = None;
            }
        }

        if let Some(default_root) = self.default_root.clone() {
            ui.add_space(rhythm::TOOLBAR_TO_CAPTION);
            ui.add(
                Label::new(i18n::t_args(
                    lang,
                    "instances.defaultRoot",
                    &[("path", &default_root)],
                ))
                .font(TextRole::Subheadline)
                .color(theme.muted()),
            );
        }

        ui.add_space(rhythm::CAPTION_TO_LIST);

        if let Some(error) = &self.error {
            ui.add(Label::new(error).color(theme.danger()));
            ui.add_space(8.0);
        }

        let card_width = ui.available_width();

        egui::ScrollArea::vertical()
            .auto_shrink([false, false])
            .show(ui, |ui| {
                // The screen's own ui reads right to left in Arabic, and the
                // scroll area inherits that, which stacked the cards sideways
                // off the window. A list is a column in both languages.
                ui.with_layout(egui::Layout::top_down(egui::Align::Min), |ui| {
                if self.rows.is_empty() {
                    if let Some(asked) = self.first_run_panel(ui, lang, theme) {
                        action = Some(asked);
                    }
                } else {
                    let mut asked: Option<(String, RowAction)> = None;
                    let start_x = ui.max_rect().min.x;
                    let first_y = ui.cursor().min.y;
                    let mut y = first_y;
                    for index in 0..self.rows.len() {
                        let (action, height) =
                            self.row_card(ui, lang, theme, index, start_x, y, card_width);
                        if let Some(action) = action {
                            asked = Some((self.rows[index].path.clone(), action));
                        }
                        y += height + rhythm::CARD_GAP;
                    }
                    ui.advance_cursor_after_rect(egui::Rect::from_min_size(
                        egui::pos2(start_x, first_y),
                        Vec2::new(card_width, y - first_y),
                    ));
                    if let Some((path, row_action)) = asked {
                        let mut open_dashboard = false;
                        match row_action {
                            RowAction::Save => {
                                let edit = self.edits.get(&path).cloned().unwrap_or_default();
                                match instances::set_repo(&ctx, &path, &edit.repo, &edit.branch) {
                                    Ok(_) => self.load(&ctx),
                                    Err(error) => self.error = Some(error.to_string()),
                                }
                            }
                            RowAction::Remove => {
                                if self.confirm_remove.as_deref() == Some(path.as_str()) {
                                    if let Err(error) = instances::remove(&ctx, &path) {
                                        self.error = Some(error.to_string());
                                    } else {
                                        self.confirm_remove = None;
                                        self.load(&ctx);
                                    }
                                } else {
                                    self.confirm_remove = Some(path.clone());
                                }
                            }
                            RowAction::Open => {
                                // The Tauri window sets the project root and goes
                                // to the dashboard; the pill in the topbar reads
                                // the same root.
                                ctx.set_root(Some(std::path::PathBuf::from(&path)));
                                self.load(&ctx);
                                open_dashboard = true;
                            }
                        }
                        if open_dashboard {
                            action = Some(ListAction::OpenDashboard);
                        }
                    }
                }
                });
            });

        if refresh {
            self.load(&ctx);
        }
        self.action = action;
    }

    /// The Tauri window's first-run panel: three numbered moves, so an empty
    /// list explains itself instead of looking broken. The actions arrive with
    /// the screens that can carry them out.
    fn first_run_panel(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) -> Option<ListAction> {
        let mut asked = None;
        egui::Frame::NONE
            .fill(theme.surface())
            .stroke(egui::Stroke::new(1.0, theme.border()))
            .corner_radius(metrics::RADIUS_LG)
            .inner_margin(egui::Margin::symmetric(
                metrics::CARD_PAD_X as i8,
                metrics::CARD_PAD_Y as i8,
            ))
            .show(ui, |ui| {
                // The card is as wide as the column, like the app's cards.
                ui.set_width(ui.available_width());
                {
                    ui.add(Label::new(i18n::t(lang, "firstRun.title")).font(TextRole::Headline));
                    ui.add_space(4.0);
                    ui.add(
                        Label::new(i18n::t(lang, "firstRun.intro"))
                            .font(TextRole::Subheadline)
                            .color(theme.muted()),
                    );
                    ui.add_space(12.0);
                    for (index, (step, go)) in [
                        ("new", ListAction::NewInstance),
                        ("add", ListAction::AddFolder),
                        ("git", ListAction::OpenGithub),
                    ]
                    .into_iter()
                    .enumerate()
                    {
                        let title = format!("firstRun.{step}Title");
                        let body = format!("firstRun.{step}Body");
                        let action = format!("firstRun.{step}Action");
                        row_ui(ui, lang, 34.0, |ui| {
                            ui.spacing_mut().item_spacing.x = 0.0;
                            ui.add(
                                Label::new(format!("{}.", index + 1))
                                    .color(theme.accent())
                                    .font(TextRole::Headline),
                            );
                            ui.add_space(6.0);
                            // `flex: 1 1 auto` on the text and the button at the
                            // end of the row. The text column takes the width
                            // the button does not, because a label in an RTL row
                            // claims whatever it is given and would push the
                            // button past the edge of the card.
                            let text_w = (ui.available_width() - 132.0).max(120.0);
                            ui.allocate_ui_with_layout(
                                Vec2::new(text_w, 34.0),
                                egui::Layout::top_down(if lang.rtl() {
                                    egui::Align::Max
                                } else {
                                    egui::Align::Min
                                }),
                                |ui| {
                                    ui.add(Label::new(i18n::t(lang, &title)));
                                    ui.add(
                                        Label::new(i18n::t(lang, &body)).color(theme.muted()),
                                    );
                                },
                            );
                            if action_button(ui, theme, i18n::t(lang, &action), Btn::Secondary) {
                                asked = Some(go);
                            }
                        });
                        ui.add_space(8.0);
                    }
                    ui.add(Label::new(i18n::t(lang, "firstRun.later")).color(theme.muted()));
                }
            });
        asked
    }
}

impl Instances {
    /// One `.card` row: the name and its state chip, the path under it, the
    /// repository and branch fields with Save, the line that says what the
    /// repository means, then Open and Remove. The order, the chip's metrics and
    /// the `.input`/`.btn-sm` metrics are the reference's; the steps between them
    /// are the screen's rhythm.
    fn row_card(
        &mut self,
        ui: &mut egui::Ui,
        lang: Lang,
        theme: Theme,
        index: usize,
        x: f32,
        y: f32,
        width: f32,
    ) -> (Option<RowAction>, f32) {
        let (name, path, ready, repo_linked, repo_saved, branch_saved) = {
            let row = &self.rows[index];
            (
                row.name.clone(),
                row.path.clone(),
                row.exists && row.is_instance,
                !row.repo.is_empty(),
                row.repo.clone(),
                row.branch.clone(),
            )
        };
        let edit = self.edits.entry(path.clone()).or_default();
        let mut action = None;

        let mut height = 0.0;
        let mut drawn = None;
        ui.scope_builder(
            UiBuilder::new().max_rect(egui::Rect::from_min_size(
                egui::pos2(x, y),
                // A few pixels of slack: the frame's own 1px border sits on the
                // rect's edge, and a scope exactly the card's width clips it.
                Vec2::new(width + 4.0, 2000.0),
            )),
            |ui| {
        let frame = egui::Frame::NONE
            .fill(theme.surface())
            .stroke(egui::Stroke::new(1.0, theme.border()))
            .corner_radius(metrics::RADIUS_LG)
            .inner_margin(egui::Margin::symmetric(
                rhythm::ROW_PAD_X as i8,
                rhythm::ROW_PAD_Y as i8,
            ))
            .show(ui, |ui| {
                // The width is the card's OUTER width: set_width sets the content
                // width, and the frame adds its own 20px of padding on each side
                // plus a 1px border, which made every card 42px wider than the
                // content area and pushed its right border past the window.
                ui.set_width(width - rhythm::ROW_PAD_X * 2.0 - 4.0);


                row_ui(ui, lang, 24.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 0.0;
                    label_exact(
                        ui,
                        &name,
                        15.0,
                        theme.text(),
                        egui::FontFamily::Name("inter-semibold".into()),
                    );
                    ui.add_space(8.0);
                    let state = if ready {
                        i18n::t(lang, "instances.ready")
                    } else {
                        i18n::t(lang, "instances.broken")
                    };
                    chip(ui, theme, state, ready);
                });
                ui.add_space(rhythm::NAME_TO_PATH);
                ui.add(
                    data_label(path.clone(), lang)
                        .font(TextRole::Subheadline)
                        .color(theme.muted()),
                );

                ui.add_space(rhythm::PATH_TO_REPO);
                let available = width - rhythm::ROW_PAD_X * 2.0;
                // The row ends flush with the card's inner edge, as it does in
                // the reference, so the repository field takes exactly what the
                // labels, the branch field and Save leave. The widths are
                // measured, not guessed: a guess left Save 32px short.
                const BRANCH_WIDTH: f32 = 74.0;
                // The labels are drawn at 13px by `label_exact`, so the budget
                // measures them at 13 too.
                let label_width = text_width(ui, i18n::t(lang, "instances.repoLabel"), 13.0);
                let branch_label_width =
                    text_width(ui, i18n::t(lang, "instances.repoBranch"), 13.0);
                let save_width = text_width(ui, i18n::t(lang, "instances.repoSave"), 12.0) + 24.0;
                // The labels are drawn by a Label at its own face, which is a
                // little wider than a proportional measurement of the same
                // string; the field absorbs that difference plus the row's
                // spacing so Save ends flush with the card's inner edge.
                // Each  frame adds 12px of inline padding and a 1px border
                // on both sides: 26px the budget must leave for, or the row is
                // 52px wider than the card and the card grows past the window.
                let slack = 200.0;
                let fixed = slack
                    + label_width
                    + 10.0
                    + 10.0
                    + branch_label_width
                    + 10.0
                    + BRANCH_WIDTH
                    + 10.0
                    + save_width;
                row_ui(ui, lang, 34.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 0.0;
                    label_exact(
                        ui,
                        i18n::t(lang, "instances.repoLabel"),
                        13.0,
                        theme.muted(),
                        egui::FontFamily::Proportional,
                    );
                    ui.add_space(10.0);
                    let repo_width = (available - fixed).max(120.0);

                    field(
                        ui,
                        theme,
                        &mut edit.repo,
                        repo_width,
                        i18n::t(lang, "instances.repoPlaceholder"),
                    );
                    ui.add_space(10.0);
                    label_exact(
                        ui,
                        i18n::t(lang, "instances.repoBranch"),
                        13.0,
                        theme.muted(),
                        egui::FontFamily::Proportional,
                    );
                    ui.add_space(10.0);
                    field(ui, theme, &mut edit.branch, BRANCH_WIDTH, "main");
                    ui.add_space(10.0);
                    if action_button(
                        ui,
                        theme,
                        i18n::t(lang, "instances.repoSave"),
                        Btn::Secondary,
                    ) {
                        action = Some(RowAction::Save);
                    }
                });

                // The reference prints this line only when there is something to
                // say; with no repository the row goes straight to its buttons.
                if repo_linked {
                    ui.add_space(rhythm::REPO_TO_ACTIONS);
                    let line = i18n::t_args(
                        lang,
                        "instances.repoLinked",
                        &[("repo", &repo_saved), ("branch", &branch_saved)],
                    );
                    let (rect, _) = ui.allocate_exact_size(
                        Vec2::new(width - rhythm::ROW_PAD_X * 2.0, 16.0),
                        Sense::hover(),
                    );
                    ui.scope_builder(UiBuilder::new().max_rect(rect), |ui| {
                        ui.add(
                            Label::new(line)
                                .text_size(13.0)
                                .color(theme.muted()),
                        );
                    });
                }

                ui.add_space(rhythm::SENTENCE_TO_ACTIONS);
                row_ui(ui, lang, 30.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 0.0;
                    if action_button(ui, theme, i18n::t(lang, "instances.open"), Btn::Secondary) {
                        action = Some(RowAction::Open);
                    }
                    ui.add_space(8.0);
                    let asking = self.confirm_remove.as_deref() == Some(path.as_str());
                    let label = if asking {
                        i18n::t(lang, "instances.removeConfirmShort")
                    } else {
                        i18n::t(lang, "instances.remove")
                    };
                    if action_button(ui, theme, label, Btn::Ghost) {
                        action = Some(RowAction::Remove);
                    }
                });
            });
        height = frame.response.rect.height();



        drawn = action;
        });
        (drawn, height)
    }
}

/// A label that occupies exactly the width of its own text.
///
/// fastframe's label spans the whole width it is given, which is right for a
/// heading and wrong inside a right-to-left row: one label then claimed the row,
/// pushed the fields off it and made the card's frame 2147px wide instead of
/// 1164. Every label inside a row on this screen goes through here.
fn label_exact(
    ui: &mut egui::Ui,
    text: &str,
    size: f32,
    color: egui::Color32,
    weight: egui::FontFamily,
) -> f32 {
    let width = ui
        .painter()
        .layout_no_wrap(text.to_string(), egui::FontId::new(size, weight), color)
        .size()
        .x;
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width + 1.0, size * 1.4), Sense::hover());
    // Drawn by the label, not by a raw galley: a mixed Arabic and Latin string
    // needs the fork's bidi reordering, and a galley of the whole string drops
    // the Arabic run. The box is the text's own width, so it cannot claim the row.
    ui.scope_builder(UiBuilder::new().max_rect(rect), |ui| {
        ui.add(Label::new(text).text_size(size).color(color));
    });
    rect.width()
}

/// The state chip: 11px/600, 2px by 8px, a full radius, and the reference's own
/// 12% washes of the success and danger colours.
fn chip(ui: &mut egui::Ui, theme: Theme, text: &str, ok: bool) {
    let (color, wash) = if ok {
        (
            theme.success(),
            egui::Color32::from_rgba_unmultiplied(34, 197, 94, 31),
        )
    } else {
        (
            theme.danger(),
            egui::Color32::from_rgba_unmultiplied(239, 68, 68, 31),
        )
    };
    // Painted at its own measured size. A frame inside a right-to-left row takes
    // the row's whole width, which drew the chip as a band across the card.
    let galley = crate::text::galley(ui, 
        text.to_string(),
        egui::FontId::new(11.0, egui::FontFamily::Proportional),
        color,
    );
    let size = Vec2::new(galley.size().x + 16.0, galley.size().y + 4.0);
    let (rect, _) = ui.allocate_exact_size(size, Sense::hover());
    ui.painter().rect_filled(rect, 10.0, wash);
    ui.painter().galley(
        egui::pos2(
            rect.center().x - galley.size().x / 2.0,
            rect.center().y - galley.size().y / 2.0,
        ),
        galley,
        color,
    );
}

/// `.input`: 8px by 12px inside, the stylesheet's radius, a `--border-strong`
/// border on `--surface-2`, and a 13px label.
fn field(ui: &mut egui::Ui, theme: Theme, text: &mut String, width: f32, hint: &str) {
    let palette = theme.palette();
    egui::Frame::NONE
        .fill(palette.surface_2)
        .stroke(egui::Stroke::new(1.0, palette.border_strong))
        .corner_radius(metrics::RADIUS)
        .inner_margin(egui::Margin::symmetric(12, 8))
        .show(ui, |ui| {
            ui.add_sized(
                [width, 18.0],
                egui::TextEdit::singleline(text)
                    .frame(egui::Frame::NONE)
                    .hint_text(hint)
                    .text_color(theme.text())
                    .font(egui::FontId::proportional(13.0)),
            );
        });
}

/// `.btn`, `.btn-primary`, `.btn-ghost`, all at `.btn-sm`'s metrics: 5px/10px
/// padding, a 12px label, the stylesheet's radius and a 1px border.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Btn {
    Primary,
    Secondary,
    Ghost,
}

fn action_button(ui: &mut egui::Ui, theme: Theme, label: &str, kind: Btn) -> bool {
    let palette = theme.palette();
    let (fill, border, color) = match kind {
        Btn::Primary => (theme.primary(), theme.primary(), palette.primary_foreground),
        Btn::Secondary => (palette.surface_2, palette.border_strong, theme.text()),
        Btn::Ghost => (
            egui::Color32::TRANSPARENT,
            egui::Color32::TRANSPARENT,
            theme.muted(),
        ),
    };
    let inner = egui::Frame::NONE
        .fill(fill)
        .stroke(egui::Stroke::new(1.0, border))
        .corner_radius(metrics::RADIUS)
        .inner_margin(egui::Margin::symmetric(10, 5))
        .show(ui, |ui| {
            // A fixed width, so the label can never be squeezed into one
            // character per line by a row that ran out of room.
            let width = text_width(ui, label, 12.0) + 2.0;
            ui.add_sized([width, 16.0], Label::new(label).text_size(12.0).color(color));
        });
    let response = ui.interact(
        inner.response.rect,
        ui.scope_id().with(("btn", label)),
        egui::Sense::click(),
    );
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some()
        && [Lang::En, Lang::Ar].iter().any(|lang| label == i18n::t(*lang, "instances.updateThese"))
    {
        let ppp = ui.ctx().pixels_per_point();
        let center = response.rect.center();
        eprintln!("OSLER_RECT instance-apply px={:.0},{:.0}", center.x * ppp, center.y * ppp);
    }
    response.clicked()
}

/// The window's bold face at `size`, which is what `.view-header h1` asks for.
fn heading_font(size: f32) -> egui::FontId {
    egui::FontId::new(size, egui::FontFamily::Name("inter-bold".into()))
}

/// The window's regular face at `size`.
fn body_font(size: f32) -> egui::FontId {
    egui::FontId::new(size, egui::FontFamily::Proportional)
}

/// How wide a piece of text is at `size`, in this window's proportional face.
fn text_width(ui: &egui::Ui, text: &str, size: f32) -> f32 {
    crate::text::galley(ui, 
            text.to_string(),
            egui::FontId::proportional(size),
            egui::Color32::WHITE,
        )
        .size()
        .x
}

impl Instances {
    /// The first instance that has a repository: the same target the toolbar
    /// uses, because that is the one the person just read in the list.
    fn linked_target(&self) -> Option<UpdateSource> {
        Self::linked_target_in(&self.rows)
    }

    fn linked_target_in(rows: &[InstanceRow]) -> Option<UpdateSource> {
        rows.iter().find(|row| !row.repo.is_empty()).map(|row| UpdateSource {
            path: row.path.clone(),
            repo: row.repo.clone(),
            branch: if row.branch.is_empty() { core_sync::DEFAULT_BRANCH.into() } else { row.branch.clone() },
        })
    }

    fn still_linked(&self, source: &UpdateSource) -> bool {
        self.linked_target().as_ref() == Some(source)
    }

    /// Ask GitHub what an update would do. Read-only: nothing is written.
    pub fn start_plan(&mut self, _ctx: &osler_core::Ctx, lang: Lang) {
        if self.plan_rx.is_some() || self.apply_rx.is_some() { return; }
        self.confirm_github = None;
        self.pending_plan = None;
        let Some(source) = self.linked_target() else {
            self.notice = Some((i18n::t(lang, "instances.updateOnGithubNeedsRepo").into(), true));
            return;
        };
        if core_sync::parse_repo(&source.repo).is_err() {
            self.notice = Some((i18n::t(lang, "instances.updateOnGithubNeedsRepo").into(), true));
            return;
        }
        let target = match ReviewTarget::read(std::path::Path::new(&source.path)) {
            Ok(target) => target,
            Err(error) => { self.notice = Some((error, true)); return; }
        };
        let (tx, rx) = std::sync::mpsc::channel();
        self.busy = Some(i18n::t(lang, "common.loading").into());
        self.notice = None;
        std::thread::spawn(move || {
            let plan = core_sync::build_plan(target.path(), &source.repo, &source.branch);
            let _ = tx.send(LocalReview { source, target, plan });
        });
        self.plan_rx = Some(rx);
    }

    fn verify_linked_target(&self, ctx: &osler_core::Ctx, source: &UpdateSource, target: &ReviewTarget) -> bool {
        self.still_linked(source)
            && Self::linked_target_in(&instances::list(ctx)).as_ref() == Some(source)
            && ReviewTarget::read(std::path::Path::new(&source.path)).ok().as_ref() == Some(target)
    }

    /// Write only the displayed plan after the user's button click.
    fn start_apply(&mut self, ctx: &osler_core::Ctx, lang: Lang) {
        if self.apply_rx.is_some() { return; }
        let Some(review) = self.pending_plan.take() else { return; };
        if !self.verify_linked_target(ctx, &review.source, &review.target) || !review.plan.is_bound_to(&review.target) {
            self.notice = Some((i18n::t(lang, "updater.targetChanged").into(), true));
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        self.busy = Some(i18n::t(lang, "common.loading").into());
        self.notice = None;
        std::thread::spawn(move || {
            let mut progress = |_: usize, _: usize, _: &str| {};
            let result = core_sync::apply_plan(review.target.path(), &review.plan, &mut progress);
            let _ = tx.send(result);
        });
        self.apply_rx = Some(rx);
    }

    /// Dispatch only the repository and ref displayed in the separate review.
    fn start_dispatch(&mut self, ctx: &osler_core::Ctx, source: UpdateSource, target: ReviewTarget, lang: Lang) {
        if self.dispatch_rx.is_some() { return; }
        if !self.verify_linked_target(ctx, &source, &target) {
            self.notice = Some((i18n::t(lang, "instances.dispatchTargetChanged").into(), true));
            return;
        }
        let Ok(repo_label) = core_sync::parse_repo(&source.repo) else {
            self.notice = Some((i18n::t(lang, "instances.updateOnGithubNeedsRepo").into(), true));
            return;
        };
        let (tx, rx) = std::sync::mpsc::channel();
        self.busy = Some(i18n::t(lang, "common.loading").into());
        self.notice = None;
        std::thread::spawn(move || {
            let (owner, name) = repo_label.split_once('/').expect("validated by parse_repo");
            let result = osler_core::github::gh_dispatch_update(
                Some(target.path()), owner, name, &source.branch, None, Some(&source.branch),
            );
            let _ = tx.send(result.map(|_| repo_label));
        });
        self.dispatch_rx = Some(rx);
    }

    /// Pick up whatever came back from GitHub this frame.
    fn poll_updates(&mut self, ctx: &osler_core::Ctx) {
        use std::sync::mpsc::TryRecvError;

        if let Some(rx) = &self.plan_rx {
            match rx.try_recv() {
                Ok(review) => {
                    self.plan_rx = None;
                    self.busy = None;
                    if !self.verify_linked_target(ctx, &review.source, &review.target) {
                        self.notice = Some((i18n::t(self.lang, "updater.targetChanged").into(), true));
                    } else if let Some(blocker) = review.plan.blocker.clone() {
                        self.notice = Some((blocker, true));
                    } else if !review.plan.is_bound_to(&review.target) {
                        self.notice = Some((i18n::t(self.lang, "updater.targetChanged").into(), true));
                    } else if !review.plan.can_update {
                        self.notice = Some((format!("{} {}", i18n::t(self.lang, "instances.stateCurrent"), review.plan.latest_message), false));
                    } else {
                        self.pending_plan = Some(review);
                        self.notice = None;
                    }
                }
                Err(TryRecvError::Empty) => {}
                Err(TryRecvError::Disconnected) => {
                    self.plan_rx = None;
                    self.busy = None;
                }
            }
        }

        if let Some(rx) = &self.apply_rx {
            match rx.try_recv() {
                Ok(Ok(report)) => {
                    self.apply_rx = None;
                    self.busy = None;
                    self.pending_plan = None;
                    self.notice = Some((
                        if report.success {
                            format!(
                                "{} ({} updated, {} added)",
                                i18n::t(self.lang_hint(), "instances.updateDone"),
                                report.updated,
                                report.added
                            )
                        } else {
                            format!(
                                "{} {}",
                                report.failed,
                                report.failures.join("; ")
                            )
                        },
                        !report.success,
                    ));
                    self.load(ctx);
                }
                Ok(Err(error)) => {
                    self.apply_rx = None;
                    self.busy = None;
                    self.notice = Some((error, true));
                }
                Err(TryRecvError::Empty) => {}
                Err(TryRecvError::Disconnected) => {
                    self.apply_rx = None;
                    self.busy = None;
                }
            }
        }

        if let Some(rx) = &self.dispatch_rx {
            match rx.try_recv() {
                Ok(Ok(repo)) => {
                    self.dispatch_rx = None;
                    self.busy = None;
                    self.notice = Some((
                        i18n::t_args(
                            self.lang_hint(),
                            "instances.updateOnGithubStarted",
                            &[("repo", &repo)],
                        ),
                        false,
                    ));
                }
                Ok(Err(error)) => {
                    self.dispatch_rx = None;
                    self.busy = None;
                    self.notice = Some((error, true));
                }
                Err(TryRecvError::Empty) => {}
                Err(TryRecvError::Disconnected) => {
                    self.dispatch_rx = None;
                    self.busy = None;
                }
            }
        }
    }

    /// The language the last drawn frame used, so a finished background call
    /// can write its line in the same one.
    fn lang_hint(&self) -> Lang {
        self.lang
    }
}
