// app.rs — the window: title bar, sidebar, the routed screen, and toasts.
//
// This is the native twin of `tauri-admin/frontend/instance-manager.html` plus
// `main.js`: a custom title bar with the brand, the project pill, the language
// and theme toggles and the window controls; a sidebar of the ten routes; one
// screen at a time; toasts in the corner.
//
// Two of the Tauri shell's rules are kept because they are what makes the
// window feel the same:
//   • the title bar is a drag region, since the window has no OS decorations;
//   • every screen renders into its own frame, so a screen that fails to load
//     cannot leave half of itself on top of the next one. (The Tauri app needed
//     a generation counter for that; here the router is synchronous, so there
//     is nothing to race.)

use std::sync::Arc;

use fastframe_ui::{Button, Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::{self, instances::Instances, Route};
use crate::theme::Theme;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToastKind {
    Info,
    Success,
    Error,
}

pub struct Toast {
    pub text: String,
    pub kind: ToastKind,
    /// Seconds since the app started, after which the toast is gone.
    pub until: f64,
}

pub struct App {
    ctx: Arc<osler_core::Ctx>,
    route: Route,
    lang: Lang,
    theme: Theme,
    toasts: Vec<Toast>,
    instances: Instances,
    booted: bool,
}

impl App {
    pub fn new(cc: &eframe::CreationContext<'_>, ctx: Arc<osler_core::Ctx>) -> Self {
        let theme = Theme::Dark;
        theme.apply(&cc.egui_ctx);
        Self {
            ctx,
            // The Tauri window always lands on the generator when it is opened
            // as the Instance Manager. The list is the first screen here
            // because it is the one that exists.
            route: Route::Instances,
            // A saved preference arrives with the settings screen; until then
            // an environment variable is enough to look at the Arabic window.
            lang: match std::env::var("OSLER_LANG").as_deref() {
                Ok("ar") => Lang::Ar,
                _ => Lang::En,
            },
            theme,
            toasts: Vec::new(),
            instances: Instances::default(),
            booted: false,
        }
    }

    fn toast(&mut self, now: f64, text: String, kind: ToastKind) {
        self.toasts.push(Toast {
            text,
            kind,
            until: now + 4.0,
        });
    }

    fn title_bar(&mut self, ui: &mut egui::Ui) {
        let theme = self.theme;
        let lang = self.lang;
        let mut toggle_lang = false;
        let mut toggle_theme = false;
        let mut window_cmd: Option<egui::ViewportCommand> = None;
        let root = self.ctx.root();

        egui::Panel::top("title-bar")
            .exact_size(52.0)
            .frame(
                egui::Frame::NONE
                    .fill(theme.surface())
                    .stroke(egui::Stroke::new(1.0, theme.border()))
                    .inner_margin(egui::Margin::symmetric(14, 8)),
            )
            .show(ui, |ui| {
                // Dragging the window by its bar. The response covers the whole
                // bar, so a click on a button still reaches the button first.
                let bar = ui.interact(
                    ui.max_rect(),
                    ui.id().with("title-bar-drag"),
                    egui::Sense::drag(),
                );
                if bar.drag_started() {
                    ui.ctx().send_viewport_cmd(egui::ViewportCommand::StartDrag);
                }

                ui.horizontal(|ui| {
                    ui.vertical(|ui| {
                        ui.add(Label::new("Osler Instance Manager").font(TextRole::Headline));
                        ui.add(
                            Label::new(i18n::t(lang, "app.mode.instanceManagerSub"))
                                .color(theme.muted()),
                        );
                    });

                    ui.add_space(16.0);

                    // The project pill. Picking a folder arrives with the
                    // generator screen, so it shows the open project and stays
                    // disabled rather than pretending.
                    let pill = match &root {
                        Some(path) => path
                            .file_name()
                            .map(|n| n.to_string_lossy().to_string())
                            .unwrap_or_else(|| path.to_string_lossy().to_string()),
                        None => i18n::t(lang, "project.notPicked").to_string(),
                    };
                    ui.add_enabled(false, Button::new(pill).small());

                    // Everything right-aligned: language, theme, window buttons.
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        if ui
                            .add(Button::ghost("✕").small())
                            .on_hover_text("Close")
                            .clicked()
                        {
                            window_cmd = Some(egui::ViewportCommand::Close);
                        }
                        if ui
                            .add(Button::ghost("▢").small())
                            .on_hover_text("Maximize")
                            .clicked()
                        {
                            let maximized = ui.ctx().input(|i| i.viewport().maximized.unwrap_or(false));
                            window_cmd = Some(egui::ViewportCommand::Maximized(!maximized));
                        }
                        if ui
                            .add(Button::ghost("—").small())
                            .on_hover_text("Minimize")
                            .clicked()
                        {
                            window_cmd = Some(egui::ViewportCommand::Minimized(true));
                        }
                        ui.add_space(6.0);
                        if ui
                            .add(Button::ghost(if theme.is_dark() { "☀" } else { "☾" }).small())
                            .on_hover_text(i18n::t(lang, "settings.theme.dark"))
                            .clicked()
                        {
                            toggle_theme = true;
                        }
                        if ui
                            .add(Button::ghost(lang.toggle_label()).small())
                            .clicked()
                        {
                            toggle_lang = true;
                        }
                    });
                });
            });

        if toggle_theme {
            self.theme = self.theme.toggle();
            self.theme.apply(ui.ctx());
        }
        if toggle_lang {
            self.lang = self.lang.toggle();
        }
        if let Some(cmd) = window_cmd {
            ui.ctx().send_viewport_cmd(cmd);
        }
    }

    fn sidebar(&mut self, ui: &mut egui::Ui) {
        let theme = self.theme;
        let lang = self.lang;
        let route = self.route;
        let mut chosen: Option<Route> = None;

        // In Arabic the sidebar moves to the right edge, as the Tauri window
        // mirrors it with `dir="rtl"`.
        let panel = if lang.rtl() {
            egui::Panel::right("sidebar")
        } else {
            egui::Panel::left("sidebar")
        };

        panel
            .exact_size(232.0)
            .resizable(false)
            .frame(
                egui::Frame::NONE
                    .fill(theme.surface())
                    .stroke(egui::Stroke::new(1.0, theme.border()))
                    .inner_margin(egui::Margin::symmetric(10, 14)),
            )
            .show(ui, |ui| {
                ui.spacing_mut().item_spacing.y = 4.0;
                for item in Route::NAV {
                    let label = i18n::t(lang, item.label_key());
                    if ui
                        .add(
                            Button::ghost(label)
                                .selected(route == item)
                                .min_width(200.0),
                        )
                        .clicked()
                    {
                        chosen = Some(item);
                    }
                }

                ui.with_layout(egui::Layout::bottom_up(egui::Align::LEFT), |ui| {
                    ui.add(Label::new("v0.1.0").color(theme.muted()));
                });
            });

        if let Some(route) = chosen {
            self.route = route;
            if route == Route::Instances {
                self.instances.load(&self.ctx);
            }
        }
    }

    fn toasts(&mut self, ui: &mut egui::Ui, now: f64) {
        let theme = self.theme;
        self.toasts.retain(|toast| toast.until > now);
        if self.toasts.is_empty() {
            return;
        }
        egui::Area::new(egui::Id::new("toasts"))
            .anchor(egui::Align2::RIGHT_BOTTOM, egui::vec2(-18.0, -18.0))
            .order(egui::Order::Foreground)
            .show(ui.ctx(), |ui| {
                for toast in &self.toasts {
                    let color = match toast.kind {
                        ToastKind::Info => theme.text(),
                        ToastKind::Success => theme.success(),
                        ToastKind::Error => theme.danger(),
                    };
                    egui::Frame::NONE
                        .fill(theme.surface())
                        .stroke(egui::Stroke::new(1.0, color))
                        .corner_radius(8.0)
                        .inner_margin(egui::Margin::symmetric(12, 8))
                        .show(ui, |ui| {
                            ui.add(Label::new(&toast.text).color(color));
                        });
                    ui.add_space(6.0);
                }
            });
    }
}

impl eframe::App for App {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        if !self.booted {
            self.booted = true;
            self.instances.load(&self.ctx);
            if let Some(error) = self.instances.error.clone() {
                let now = ui.input(|i| i.time);
                self.toast(now, error, ToastKind::Error);
            }
        }

        let theme = self.theme;
        let lang = self.lang;
        let now = ui.input(|i| i.time);

        // The window's own background, behind every panel.
        let rect = ui.max_rect();
        ui.painter().rect_filled(rect, 0.0, theme.background());

        self.title_bar(ui);
        self.sidebar(ui);

        let route = self.route;
        let ctx = Arc::clone(&self.ctx);
        let instances = &mut self.instances;
        egui::CentralPanel::default()
            .frame(
                egui::Frame::NONE
                    .fill(theme.background())
                    .inner_margin(egui::Margin::symmetric(22, 8)),
            )
            .show_inside(ui, |ui| match route {
                Route::Instances => instances.ui(ui, lang, theme, ctx),
                other => screens::stub(ui, lang, other, theme),
            });

        self.toasts(ui, now);
    }
}
