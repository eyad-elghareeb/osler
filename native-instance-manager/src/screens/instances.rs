// screens/instances.rs — every Osler instance this computer has.
//
// Read-only for now, and deliberately so: the list is the first screen because
// it is the one that proves the shared crate works. The rows come from
// `osler_core::instances::list`, which reads the same `instances.json` the Tauri
// app reads, in the same app config folder.
//
// What the Tauri screen has and this one does not yet: adding and forgetting a
// folder, linking a repository, the upstream badge, the local update plan, and
// the GitHub update dispatch. Each of those needs a job runner or a network
// call, and each is a row in PARITY.md waiting its turn. Nothing here pretends:
// the toolbar says what is missing.
//
// Every row is laid out with the direction of the language, not the direction
// of the window's default: in Arabic the first widget of a row sits on the
// right, and text inside a column starts at the right edge.

use std::sync::Arc;

use fastframe_ui::{Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::{data_label, row_ui};
use crate::theme::Theme;
use crate::tokens::metrics;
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
    pub const VIEW_TOP: f32 = 0.0;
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
    pub const HEADER_TO_TOOLBAR: f32 = 32.0;
    /// The caption under the toolbar, then the list: two steps, because the
    /// caption belongs to the list below it, not to the toolbar above it.
    pub const TOOLBAR_TO_CAPTION: f32 = 12.0;
    /// The list opens with its own step inside the scroll area, so the caption
    /// to first card gap is that step plus this one; measured, 8 here lands the
    /// gap on the reference's 55px.
    pub const CAPTION_TO_LIST: f32 = 8.0;
    /// `.card { margin-bottom: 0.75rem }`
    pub const CARD_GAP: f32 = 12.0;
    /// The Instances rows override `.card`'s 16/18 with `padding: 1rem 1.25rem`.
    pub const ROW_PAD_Y: f32 = 16.0;
    pub const ROW_PAD_X: f32 = 20.0;
    /// Inside a row the group is tighter than the blocks outside it.
    pub const NAME_TO_PATH: f32 = 2.0;
}

pub struct Instances {
    pub rows: Vec<InstanceRow>,
    pub default_root: Option<String>,
    pub error: Option<String>,
    pub loaded: bool,
}

impl Default for Instances {
    fn default() -> Self {
        Self {
            rows: Vec::new(),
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
        self.rows = instances::list(ctx);
        self.default_root = directories::BaseDirs::new().map(|dirs| {
            instances::default_root(dirs.home_dir())
                .to_string_lossy()
                .to_string()
        });
        self.error = None;
        self.loaded = true;
    }

    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<osler_core::Ctx>) {
        self.body(ui, lang, theme, ctx);
    }

    fn body(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<osler_core::Ctx>) {
        ui.add_space(rhythm::VIEW_TOP);
        // `.view-header`: the title with the view's own 20px icon before it, and
        // the subtitle on its own line 4px under it (`h1 { margin-block: 0
        // 0.25rem }`), not beside it.
        row_ui(ui, lang, 30.0, |ui| {
            let (icon_rect, _) =
                ui.allocate_exact_size(egui::Vec2::splat(20.0), egui::Sense::hover());
            crate::icons::paint(ui, "title-instances", icon_rect.center(), 20.0, theme.text());
            ui.add_space(8.0);
            ui.add(
                Label::new(i18n::t(lang, "instances.title"))
                    .font(TextRole::Title)
                    .align(egui::Align::Min),
            );
        });
        ui.add_space(rhythm::TITLE_TO_SUBTITLE);
        ui.add(
            Label::new(i18n::t(lang, "instances.subtitle"))
                .font(TextRole::Subheadline)
                .color(theme.muted()),
        );
        ui.add_space(rhythm::HEADER_TO_TOOLBAR);

        // The toolbar row the Tauri screen has: `.btn.btn-sm` buttons, `gap:
        // 0.5rem`, `margin-bottom: 1rem`. Only Refresh is wired; the other three
        // are drawn so the row is the same shape, and do nothing until the
        // screens behind them exist.
        let mut refresh = false;
        row_ui(ui, lang, 30.0, |ui| {
            let _ = action_button(
                ui,
                theme,
                i18n::t(lang, "instances.addFolder"),
                Btn::Primary,
            );
            ui.add_space(8.0);
            let _ = action_button(
                ui,
                theme,
                i18n::t(lang, "instances.newInstance"),
                Btn::Secondary,
            );
            ui.add_space(8.0);
            if action_button(ui, theme, i18n::t(lang, "common.refresh"), Btn::Ghost) {
                refresh = true;
            }
            ui.add_space(8.0);
            let _ = action_button(
                ui,
                theme,
                i18n::t(lang, "instances.updateOnGithub"),
                Btn::Primary,
            );
            // `<details><summary>` sits on this same row in the reference, not
            // under it: its `margin-top: 0.5rem` inside a wrapping flex row only
            // shifts it a little and does not change the row's height.
            ui.add_space(12.0);
            ui.add(
                Label::new(format!("\u{25B8} {}", i18n::t(lang, "instances.advanced")))
                    .font(TextRole::Subheadline)
                    .color(theme.muted()),
            );
        });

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

        egui::ScrollArea::vertical()
            .auto_shrink([false, false])
            .show(ui, |ui| {
                if self.rows.is_empty() {
                    self.first_run_panel(ui, lang, theme);
                } else {
                    for instance in &self.rows {
                        row_card(ui, lang, theme, instance);
                        ui.add_space(rhythm::CARD_GAP);
                    }
                }
            });

        if refresh {
            self.load(&ctx);
        }
    }

    /// The Tauri window's first-run panel: three numbered moves, so an empty
    /// list explains itself instead of looking broken. The actions arrive with
    /// the screens that can carry them out.
    fn first_run_panel(&self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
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
                    for (index, step) in ["new", "add", "git"].iter().enumerate() {
                        let title = format!("firstRun.{step}Title");
                        let body = format!("firstRun.{step}Body");
                        row_ui(ui, lang, 34.0, |ui| {
                            ui.add(
                                Label::new(format!("{}.", index + 1))
                                    .color(theme.accent())
                                    .font(TextRole::Headline),
                            );
                            ui.add_space(6.0);
                            ui.vertical(|ui| {
                                ui.add(Label::new(i18n::t(lang, &title)));
                                ui.add(Label::new(i18n::t(lang, &body)).color(theme.muted()));
                            });
                        });
                        ui.add_space(8.0);
                    }
                    ui.add(Label::new(i18n::t(lang, "firstRun.later")).color(theme.muted()));
                }
            });
    }
}

fn row_card(ui: &mut egui::Ui, lang: Lang, theme: Theme, instance: &InstanceRow) {
    let frame = egui::Frame::NONE
        .fill(theme.surface())
        .stroke(egui::Stroke::new(1.0, theme.border()))
        .corner_radius(metrics::RADIUS_LG)
        .inner_margin(egui::Margin::symmetric(
            rhythm::ROW_PAD_X as i8,
            rhythm::ROW_PAD_Y as i8,
        ));
    let response = frame.show(ui, |ui| {
        ui.set_width(ui.available_width());
        row_ui(ui, lang, 26.0, |ui| {
            ui.add(Label::new(&instance.name).font(TextRole::Headline));
            ui.add_space(8.0);
            let ready = instance.exists && instance.is_instance;
            let (text, color) = if ready {
                ("instances.ready", theme.success())
            } else {
                ("instances.broken", theme.danger())
            };
            ui.add(
                Label::new(i18n::t(lang, text))
                    .font(TextRole::Subheadline)
                    .color(color),
            );
        });
        ui.add_space(rhythm::NAME_TO_PATH);
        ui.add(
            data_label(instance.path.clone(), lang)
                .font(TextRole::Subheadline)
                .color(theme.muted()),
        );
        if instance.repo.is_empty() {
            ui.add(
                Label::new(i18n::t(lang, "instances.repoNone"))
                    .text_size(13.0)
                    .color(theme.muted()),
            );
        } else {
            ui.add(
                Label::new(i18n::t_args(
                    lang,
                    "instances.repoLinked",
                    &[("repo", &instance.repo), ("branch", &instance.branch)],
                ))
                .font(TextRole::Subheadline)
                .color(theme.muted()),
            );
        }
    });
    let _ = &response;
}

/// What this screen cannot do yet, said plainly. Ours, not the app's.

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
            ui.add(Label::new(label).text_size(12.0).color(color));
        });
    let response = ui.interact(
        inner.response.rect,
        ui.scope_id().with(("btn", label)),
        egui::Sense::click(),
    );
    response.clicked()
}
