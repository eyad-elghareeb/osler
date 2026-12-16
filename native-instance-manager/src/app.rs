// app.rs — the window: title bar, sidebar, the routed screen, and toasts.
//
// This is the native twin of `tauri-admin/frontend/instance-manager.html` plus
// `main.js`: a custom title bar with the brand, the project pill, the language
// and theme toggles and the window controls; a sidebar of the ten routes; one
// screen at a time; toasts in the corner.
//
// The three regions are laid out from explicit rectangles rather than with
// egui's panels. That is deliberate: panels nested inside a `Ui` gave the
// content region the wrong width once the sidebar moved to the right edge, and
// every label in it collapsed to a one-character column. A rectangle computed
// here is the same arithmetic in both directions, so there is nothing to get
// wrong when the window flips.

use std::sync::Arc;

use egui::{Align, Layout, Rect, UiBuilder, Vec2};
use fastframe_ui::{Button, Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::{self, instances::Instances, Route};
use crate::theme::Theme;

const TITLE_BAR_HEIGHT: f32 = 54.0;
const SIDEBAR_WIDTH: f32 = 232.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
// `Info` and `Success` are the two the screens toast once they can act; the
// only toast today is a failure, so they are constructed nowhere yet.
#[allow(dead_code)]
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
            route: Route::Instances,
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

    /// A toast, in the window's language where the caller has a key and in the
    /// words it was given where it does not (a backend sentence, which the
    /// Tauri window also shows as it arrives).
    fn toast(&mut self, now: f64, text: String, kind: ToastKind) {
        self.toasts.push(Toast {
            text,
            kind,
            until: now + 4.0,
        });
    }

    fn title_bar(&mut self, ui: &mut egui::Ui, rect: Rect) {
        let theme = self.theme;
        let lang = self.lang;
        let rtl = lang.rtl();
        let mut toggle_lang = false;
        let mut toggle_theme = false;
        let mut window_cmd: Option<egui::ViewportCommand> = None;
        let root = self.ctx.root();

        ui.painter().rect_filled(rect, 0.0, theme.surface());
        ui.painter().hline(
            rect.x_range(),
            rect.max.y - 0.5,
            egui::Stroke::new(1.0, theme.border()),
        );

        // Dragging the window by its bar. The interaction covers the whole bar,
        // and a button drawn on top still receives its own clicks first.
        let bar = ui.interact(rect, ui.scope_id().with("drag"), egui::Sense::drag());
        if bar.drag_started() {
            ui.ctx().send_viewport_cmd(egui::ViewportCommand::StartDrag);
        }

        // The bar holds two groups: the brand and the project at the start of
        // the line, the window controls at the end of it. Each group gets its
        // own rectangle, so neither can be squeezed by the other's text.
        let inner = rect.shrink2(Vec2::new(14.0, 6.0));
        let controls_width = 210.0_f32.min(inner.width() * 0.5);
        let (leading, controls) = if rtl {
            (
                Rect::from_min_max(
                    egui::pos2(inner.min.x + controls_width, inner.min.y),
                    inner.max,
                ),
                Rect::from_min_max(
                    inner.min,
                    egui::pos2(inner.min.x + controls_width, inner.max.y),
                ),
            )
        } else {
            (
                Rect::from_min_max(
                    inner.min,
                    egui::pos2(inner.max.x - controls_width, inner.max.y),
                ),
                Rect::from_min_max(
                    egui::pos2(inner.max.x - controls_width, inner.min.y),
                    inner.max,
                ),
            )
        };

        ui.scope_builder(UiBuilder::new().max_rect(leading), |ui| {
            screens::row_ui(ui, lang, leading.height(), |ui| {
                // The brand, then what the window is for, in two labels: the
                // first one takes the start of the line, which is the right edge
                // in Arabic. In one label the two would be ordered by the text's
                // own direction instead, and the Arabic tagline would come out
                // on the right of the brand.
                ui.add(
                    Label::new("Osler Instance Manager")
                        .font(TextRole::Headline)
                        .align(Align::Min),
                );
                ui.add_space(10.0);
                ui.add(
                    Label::new(i18n::t(lang, "app.mode.instanceManagerSub"))
                        .color(theme.muted())
                        .align(Align::Min),
                );
                ui.add_space(18.0);
                // The project pill. Picking a folder arrives with the generator
                // screen, so it shows the open project and stays disabled
                // rather than pretending to work.
                let pill = match &root {
                    Some(path) => path
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| path.to_string_lossy().to_string()),
                    None => i18n::t(lang, "project.notPicked").to_string(),
                };
                ui.add_enabled(false, Button::new(pill).small());
            });
        });

        // The controls run from the outer edge of the window inwards, close
        // first. Which edge is the outer one follows the language, so the order
        // the widgets are written in follows it too.
        ui.scope_builder(UiBuilder::new().max_rect(controls), |ui| {
            ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                let toggle =
                    |ui: &mut egui::Ui, lang_toggle: &mut bool, theme_toggle: &mut bool| {
                        if ui.add(Button::ghost(lang.toggle_label()).small()).clicked() {
                            *lang_toggle = true;
                        }
                        if ui
                            .add(Button::ghost(if theme.is_dark() { "☀" } else { "☾" }).small())
                            .clicked()
                        {
                            *theme_toggle = true;
                        }
                        ui.add_space(8.0);
                    };
                let buttons = |ui: &mut egui::Ui, cmd: &mut Option<egui::ViewportCommand>| {
                    if ui
                        .add(Button::ghost("✕").small())
                        .on_hover_text(i18n::t(lang, "settings.section.about"))
                        .clicked()
                    {
                        *cmd = Some(egui::ViewportCommand::Close);
                    }
                    if ui.add(Button::ghost("▢").small()).clicked() {
                        let maximized = ui.ctx().input(|i| i.viewport().maximized.unwrap_or(false));
                        *cmd = Some(egui::ViewportCommand::Maximized(!maximized));
                    }
                    if ui.add(Button::ghost("—").small()).clicked() {
                        *cmd = Some(egui::ViewportCommand::Minimized(true));
                    }
                };
                if rtl {
                    // Close at the far left, then the other two, then the
                    // toggles towards the brand.
                    buttons(ui, &mut window_cmd);
                    toggle(ui, &mut toggle_lang, &mut toggle_theme);
                } else {
                    toggle(ui, &mut toggle_lang, &mut toggle_theme);
                    if ui.add(Button::ghost("—").small()).clicked() {
                        window_cmd = Some(egui::ViewportCommand::Minimized(true));
                    }
                    if ui.add(Button::ghost("▢").small()).clicked() {
                        let maximized = ui.ctx().input(|i| i.viewport().maximized.unwrap_or(false));
                        window_cmd = Some(egui::ViewportCommand::Maximized(!maximized));
                    }
                    if ui
                        .add(Button::ghost("✕").small())
                        .on_hover_text(i18n::t(lang, "settings.section.about"))
                        .clicked()
                    {
                        window_cmd = Some(egui::ViewportCommand::Close);
                    }
                }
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

    fn sidebar(&mut self, ui: &mut egui::Ui, rect: Rect) -> Option<Route> {
        let theme = self.theme;
        let lang = self.lang;
        let rtl = lang.rtl();
        let route = self.route;
        let mut chosen = None;

        ui.painter().rect_filled(rect, 0.0, theme.surface());
        let edge = if rtl { rect.min.x } else { rect.max.x };
        ui.painter()
            .vline(edge, rect.y_range(), egui::Stroke::new(1.0, theme.border()));

        ui.scope_builder(
            UiBuilder::new().max_rect(rect.shrink2(Vec2::new(10.0, 14.0))),
            |ui| {
                ui.spacing_mut().item_spacing.y = 4.0;
                ui.with_layout(screens::column(lang), |ui| {
                    for item in Route::NAV {
                        let label = i18n::t(lang, item.label_key());
                        let button = Button::ghost(label)
                            .selected(route == item)
                            .min_width(rect.width() - 20.0);
                        if ui.add(button).clicked() {
                            chosen = Some(item);
                        }
                    }
                });

                ui.with_layout(
                    if rtl {
                        Layout::bottom_up(Align::Max)
                    } else {
                        Layout::bottom_up(Align::Min)
                    },
                    |ui| {
                        ui.add(Label::new("v0.1.0").color(theme.muted()));
                    },
                );
            },
        );

        chosen
    }

    fn toasts(&mut self, ui: &mut egui::Ui, now: f64) {
        let theme = self.theme;
        let rtl = self.lang.rtl();
        self.toasts.retain(|toast| toast.until > now);
        if self.toasts.is_empty() {
            return;
        }
        let anchor = if rtl {
            egui::Align2::LEFT_BOTTOM
        } else {
            egui::Align2::RIGHT_BOTTOM
        };
        egui::Area::new(egui::Id::unique("toasts"))
            .anchor(anchor, egui::vec2(18.0, -18.0))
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
                let text = i18n::t_args(self.lang, "toast.error", &[("msg", &error)]);
                self.toast(now, text, ToastKind::Error);
            }
        }

        let theme = self.theme;
        let lang = self.lang;
        let rtl = lang.rtl();
        let now = ui.input(|i| i.time);

        // The three regions, computed once. Nothing here depends on which side
        // the sidebar is on beyond the two comparisons below.
        let full = ui.max_rect();
        ui.painter().rect_filled(full, 0.0, theme.background());

        let bar_rect = Rect::from_min_size(full.min, Vec2::new(full.width(), TITLE_BAR_HEIGHT));
        let body = Rect::from_min_max(
            egui::pos2(full.min.x, bar_rect.max.y),
            egui::pos2(full.max.x, full.max.y),
        );
        let sidebar_width = SIDEBAR_WIDTH.min(body.width() * 0.4);
        let (sidebar_rect, content_rect) = if rtl {
            (
                Rect::from_min_max(egui::pos2(body.max.x - sidebar_width, body.min.y), body.max),
                Rect::from_min_max(body.min, egui::pos2(body.max.x - sidebar_width, body.max.y)),
            )
        } else {
            (
                Rect::from_min_max(body.min, egui::pos2(body.min.x + sidebar_width, body.max.y)),
                Rect::from_min_max(egui::pos2(body.min.x + sidebar_width, body.min.y), body.max),
            )
        };

        self.title_bar(ui, bar_rect);
        if let Some(route) = self.sidebar(ui, sidebar_rect) {
            self.route = route;
            if route == Route::Instances {
                self.instances.load(&self.ctx);
            }
        }

        let route = self.route;
        let ctx = Arc::clone(&self.ctx);
        let instances = &mut self.instances;
        ui.scope_builder(
            UiBuilder::new().max_rect(content_rect.shrink2(Vec2::new(22.0, 10.0))),
            |ui| match route {
                Route::Instances => instances.ui(ui, lang, theme, ctx),
                other => screens::stub(ui, lang, other, theme),
            },
        );

        self.toasts(ui, now);
    }
}
