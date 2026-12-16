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

use fastframe_ui::{Button, Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::{data_label, row_ui};
use crate::theme::Theme;
use crate::tokens::metrics;
use osler_core::instances::{self, InstanceRow};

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
        ui.add_space(18.0);
        row_ui(ui, lang, 36.0, |ui| {
            // `.view-header h1 { font-size: 1.5rem; font-weight: 700 }` with the
            // subtitle `.subtitle { font-size: 0.8125rem }` beside it, 16px apart
            // (`gap: 1rem`). The title hugs its text; the subtitle takes what is
            // left. A label whose text reads right to left spans the width it is
            // given, so a second one after it would be left with nothing: the
            // wrapping label goes last in every row.
            ui.add(
                Label::new(i18n::t(lang, "instances.title"))
                    .text_size(24.0)
                    .align(egui::Align::Min),
            );
            ui.add_space(16.0);
            ui.add(
                Label::new(i18n::t(lang, "instances.subtitle"))
                    .text_size(13.0)
                    .color(theme.muted()),
            );
        });
        // `.view-header { margin-bottom: 1.25rem }`
        ui.add_space(20.0);

        let mut refresh = false;
        row_ui(ui, lang, 30.0, |ui| {
            if ui
                .add(Button::ghost(i18n::t(lang, "common.refresh")).small())
                .clicked()
            {
                refresh = true;
            }
            ui.add_space(10.0);
            ui.add(
                Label::new(not_built_note(lang))
                    .text_size(13.0)
                    .color(theme.muted()),
            );
        });
        ui.add_space(12.0);

        if let Some(default_root) = self.default_root.clone() {
            ui.add(
                Label::new(i18n::t_args(
                    lang,
                    "instances.defaultRoot",
                    &[("path", &default_root)],
                ))
                .text_size(13.0)
                .color(theme.muted()),
            );
            ui.add_space(8.0);
        }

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
                        ui.add_space(10.0);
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
                    ui.add(Label::new(i18n::t(lang, "firstRun.title")).text_size(14.0));
                    ui.add_space(4.0);
                    ui.add(
                        Label::new(i18n::t(lang, "firstRun.intro"))
                            .text_size(13.0)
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
    egui::Frame::NONE
        .fill(theme.surface())
        .stroke(egui::Stroke::new(1.0, theme.border()))
        .corner_radius(metrics::RADIUS_LG)
        .inner_margin(egui::Margin::symmetric(
            metrics::CARD_PAD_X as i8,
            metrics::CARD_PAD_Y as i8,
        ))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            {
                row_ui(ui, lang, 26.0, |ui| {
                    ui.add(Label::new(&instance.name).text_size(14.0));
                    ui.add_space(8.0);
                    let ready = instance.exists && instance.is_instance;
                    let (text, color) = if ready {
                        ("instances.ready", theme.success())
                    } else {
                        ("instances.broken", theme.danger())
                    };
                    ui.add(Label::new(i18n::t(lang, text)).text_size(13.0).color(color));
                });
                ui.add_space(2.0);
                ui.add(
                    data_label(instance.path.clone(), lang)
                        .text_size(13.0)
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
                        .text_size(13.0)
                        .color(theme.muted()),
                    );
                }
            }
        });
}

/// What this screen cannot do yet, said plainly. Ours, not the app's.
fn not_built_note(lang: Lang) -> &'static str {
    match lang {
        Lang::En => {
            "Read-only for now: adding, forgetting, linking a repository and updating come next."
        }
        Lang::Ar => "للعرض فقط الآن: الإضافة والحذف وربط المستودع والتحديث تأتي بعد ذلك.",
    }
}
