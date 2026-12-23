// app.rs — the window: title bar, sidebar, the routed screen, and toasts.
//
// This is the native twin of `tauri-admin/frontend/instance-manager.html` plus
// `main.js`, and it is drawn to the same measurements: the numbers below come
// from `styles.css` through `tokens::metrics`, and the colours from the same
// stylesheet's palette through `Theme`. Nothing here is a native design choice.
//
// The three regions are laid out from explicit rectangles rather than with
// egui's panels. That is deliberate: panels nested inside a `Ui` gave the
// content region the wrong width once the sidebar moved to the right edge, and
// every label in it collapsed to a one-character column. A rectangle computed
// here is the same arithmetic in both directions.

use std::sync::mpsc::{Receiver, TryRecvError};
use std::sync::Arc;

use egui::{Align, Layout, Rect, Sense, Stroke, UiBuilder, Vec2};
use fastframe_ui::{Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::{self, instances::Instances, Route};
use crate::theme::Theme;
use crate::tokens::metrics;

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
    admin: crate::screens::admin::Admin,
    content: crate::screens::content::Content,
    updater: crate::screens::updater::Updater,
    upgrade: crate::screens::upgrade::Upgrade,
    prereq: crate::screens::prereq::Prereq,
    configure: crate::screens::configure::Configure,
    generator: crate::screens::instance_gen::InstanceGen,
    dashboard: crate::screens::dashboard::Dashboard,
    wizard: crate::screens::wizard::Wizard,
    cloud: crate::screens::cloud::Cloud,
    run_publish: crate::screens::run_publish::RunPublish,
    migrations: crate::screens::migrations::Migrations,
    booted: bool,
    /// The project picker's text while it is open. The window asks for a folder
    /// with `rfd`, the same native dialog the Tauri app gets, and this panel is
    /// the fallback when no desktop portal answers: it takes a path instead.
    picker: Option<String>,
    /// What the picker's path is for: opening a project, or adding a folder that
    /// already holds an instance.
    picker_mode: PickerMode,
    /// The folder dialog runs on its own thread, because `pick_folder` blocks
    /// until the person answers. The result comes back here and is picked up on
    /// the next frame.
    folder_rx: Option<Receiver<Option<std::path::PathBuf>>>,
    transition_probe: Option<crate::TransitionProbe>,
}

/// Which question the picker's answer belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PickerMode {
    /// Open this folder as the project root.
    Root,
    /// Add this folder to the instance list.
    Add,
}

/// The topbar's own padding: `padding-inline: 0.875rem 0`.
const TOPBAR_PAD_START: f32 = 14.0;
/// `.wc-btn { width: 46px }`
const WINDOW_CONTROL_WIDTH: f32 = 46.0;
/// `.icon-btn { width: 36px; height: 36px }`
const ICON_BUTTON: f32 = 36.0;

impl App {
    pub fn new(cc: &eframe::CreationContext<'_>, ctx: Arc<osler_core::Ctx>, transition_probe: Option<crate::TransitionProbe>) -> Self {
        // A render has to be able to ask for either theme without a click;
        // `OSLER_THEME` does for the theme what `OSLER_LANG` does for the
        // language. Anything else keeps the app's own default.
        // A remembered choice comes first, then the environment hook, then the
        // app's own default: a click on Configure survives a restart, and a
        // render can still ask for either theme or language without one.
        let remembered = transition_probe.as_ref().and_then(|probe| probe.settings.as_ref())
            .map(crate::settings::decode).unwrap_or_else(|| crate::settings::load(&ctx));
        if let Some(root) = remembered.project_root.filter(|path| osler_core::instances::is_instance_dir(path)) {
            ctx.set_root(Some(root));
        }
        let theme = match std::env::var("OSLER_THEME").as_deref() {
            Ok("light") => Theme::Light,
            Ok("dark") => Theme::Dark,
            _ => remembered.theme.unwrap_or(Theme::Dark),
        };
        theme.apply(&cc.egui_ctx);
        Self {
            ctx,
            route: Route::Instances,
            picker_mode: PickerMode::Root,
            folder_rx: None,
            transition_probe,
            lang: match std::env::var("OSLER_LANG").as_deref() {
                Ok("ar") => Lang::Ar,
                Ok("en") => Lang::En,
                _ => remembered.lang.unwrap_or(Lang::En),
            },
            theme,
            toasts: Vec::new(),
            instances: Instances::default(),
            admin: crate::screens::admin::Admin::default(),
            content: crate::screens::content::Content::default(),
            updater: crate::screens::updater::Updater::default(),
            upgrade: crate::screens::upgrade::Upgrade::default(),
            prereq: crate::screens::prereq::Prereq::default(),
            configure: crate::screens::configure::Configure::default(),
            generator: crate::screens::instance_gen::InstanceGen::default(),
            dashboard: crate::screens::dashboard::Dashboard::default(),
            wizard: crate::screens::wizard::Wizard::default(),
            cloud: crate::screens::cloud::Cloud::default(),
            run_publish: crate::screens::run_publish::RunPublish::default(),
            migrations: crate::screens::migrations::Migrations::default(),
            booted: false,
            picker: None,
        }
    }

    fn toast(&mut self, now: f64, text: String, kind: ToastKind) {
        self.toasts.push(Toast {
            text,
            kind,
            until: now + 4.0,
        });
    }

    /// Text at the start of `rect`, on one line, vertically centred. `ui.put`
    /// centres a widget in its rectangle, which is what made the sidebar's
    /// labels sit in the middle of their rows; a row laid out in the language's
    /// direction puts the label where the line starts instead.
    fn text_start(&self, ui: &mut egui::Ui, rect: Rect, label: Label<'_>) {
        // The label does the aligning: in Arabic it spans the rectangle and
        // puts its text against the right edge, in English it hugs its text at
        // the left. Laying the row out right to left instead put the label's
        // left edge at the row's start and let the text run out of the window.
        let rtl = self.lang.rtl();
        ui.scope_builder(UiBuilder::new().max_rect(rect), |ui| {
            ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                ui.add(label.align(if rtl { Align::Max } else { Align::Min }));
            });
        });
    }

    /// `.brand`: a 32px mark, then the name over the tagline.
    fn brand(&self, ui: &mut egui::Ui) {
        let theme = self.theme;
        let lang = self.lang;
        let height = metrics::BRAND_MARK;
        let name = "Osler Instance Manager";
        // What the shipped window shows. index.html carries this string in its
        // own markup and nothing translates the brand block, so it is the same
        // in Arabic; i18n.js holds a different English value the page never
        // reaches. Copied from the render, not from the dictionary.
        let tagline = "Generate, Deploy & Manage Instances";

        // The block's own width, so the tagline has the whole of it to sit on
        // one line: a narrower box wraps it, and the stylesheet does not wrap it.
        let width = ui.available_width();
        // The block is centred in the bar: 32px inside 56px leaves 12 above it,
        // which is where the reference's mark and its two lines sit.
        let bar_height = ui.available_height();
        let top_pad = ((bar_height - height) / 2.0).max(0.0);
        let (mut rect, _) = ui.allocate_exact_size(Vec2::new(width, height), Sense::hover());
        rect = rect.translate(Vec2::new(0.0, top_pad));
        // The mark leads the block, so in Arabic it takes the right edge and the
        // text sits to its left.
        let mark = if lang.rtl() {
            Rect::from_min_size(
                egui::pos2(rect.max.x - metrics::BRAND_MARK, rect.min.y),
                Vec2::splat(metrics::BRAND_MARK),
            )
        } else {
            Rect::from_min_size(rect.min, Vec2::splat(metrics::BRAND_MARK))
        };
        ui.painter().rect(
            mark,
            metrics::RADIUS,
            theme.primary_dim(),
            Stroke::new(1.0, theme.palette().nav_active_border),
            egui::StrokeKind::Inside,
        );
        // `.brand-mark svg`: an 18px waveform, `M2 12h4.4l2.5-6 2.5 12 2.5-9
        // 2.5 3H22`, stroked at 2.5 of its 24 units with round ends.
        let scale = 18.0 / 24.0;
        let origin = mark.min + Vec2::splat((metrics::BRAND_MARK - 18.0) / 2.0);
        let at = |x: f32, y: f32| origin + Vec2::new(x * scale, y * scale);
        let points = vec![
            at(2.0, 12.0),
            at(6.4, 12.0),
            at(8.9, 6.0),
            at(11.4, 18.0),
            at(13.9, 9.0),
            at(16.4, 12.0),
            at(22.0, 12.0),
        ];
        let stroke = Stroke::new(2.5 * scale, theme.primary());
        for end in [points[0], points[points.len() - 1]] {
            ui.painter()
                .circle_filled(end, stroke.width / 2.0, stroke.color);
        }
        ui.painter().add(egui::Shape::line(points, stroke));

        // `line-height: 1.15`, name over tagline, both from the start edge.
        let text = if lang.rtl() {
            Rect::from_min_max(
                egui::pos2(rect.min.x, rect.min.y),
                egui::pos2(mark.min.x - metrics::NAV_GAP, rect.max.y),
            )
        } else {
            Rect::from_min_max(
                egui::pos2(mark.max.x + metrics::NAV_GAP, rect.min.y),
                egui::pos2(rect.max.x, rect.max.y),
            )
        };
        let name_h = metrics::BRAND_NAME_SIZE * 1.15;
        self.text_start(
            ui,
            Rect::from_min_size(text.min, Vec2::new(text.width(), name_h)),
            Label::new(name)
                .font(TextRole::Headline)
                .color(theme.text()),
        );
        self.text_start(
            ui,
            Rect::from_min_size(
                egui::pos2(text.min.x, text.min.y + name_h),
                Vec2::new(text.width(), metrics::BRAND_TAGLINE_SIZE * 1.6),
            ),
            Label::new(tagline)
                .font(TextRole::Caption)
                .color(theme.muted()),
        );
        let _ = lang;
    }

    /// `.project-pill`: a pill with the open project's folder name.
    fn project_pill(&self, ui: &mut egui::Ui, rect: Rect) -> bool {
        let theme = self.theme;
        let lang = self.lang;
        let text = match self.ctx.root() {
            Some(path) => path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| path.to_string_lossy().to_string()),
            None => i18n::t(lang, "project.notPicked").to_string(),
        };
        // `.project-pill { padding: 6px 12px; max-width: 320px }` with a 13px
        // folder before the name: as wide as its content, centred in the bar,
        // not stretched across it.
        const ICON: f32 = 13.0;
        const GAP: f32 = 8.0;
        // One line, never wrapped: the pill is capped at 320px and a name longer
        // than that is cut with an ellipsis, which is what the page's `max-width`
        // amounts to.
        let budget = 320.0 - metrics::PILL_PAD_X * 2.0 - ICON - GAP;
        let mut shown = text.clone();
        let mut galley = crate::text::galley(ui, 
            shown.clone(),
            egui::FontId::proportional(13.0),
            theme.text(),
        );
        while galley.size().x > budget && shown.chars().count() > 4 {
            let keep: String = shown.chars().take(shown.chars().count() - 2).collect();
            shown = format!("{}…", keep.trim_end());
            galley = crate::text::galley(ui, 
                shown.clone(),
                egui::FontId::proportional(13.0),
                theme.text(),
            );
        }
        // `.project-pill` is muted grey until a project is open, and
        // `.project-pill.connected` then takes the success wash, the success
        // border at 40% and the full text colour.
        let connected = self.ctx.root().is_some();
        let (fill, border, ink) = if connected {
            (
                theme.palette().success_dim,
                egui::Color32::from_rgba_unmultiplied(34, 197, 94, 102),
                theme.text(),
            )
        } else {
            (
                theme.palette().surface_2,
                theme.palette().border_strong,
                theme.muted(),
            )
        };
        let width = (metrics::PILL_PAD_X * 2.0 + ICON + GAP + galley.size().x).min(320.0);
        let height = 28.0_f32.min(rect.height());
        let pill =
            Rect::from_center_size(rect.center(), Vec2::new(width.min(rect.width()), height));
        ui.painter().rect(
            pill,
            999.0,
            fill,
            Stroke::new(1.0, border),
            egui::StrokeKind::Inside,
        );
        let icon_center = egui::pos2(
            if lang.rtl() {
                pill.max.x - metrics::PILL_PAD_X - ICON / 2.0
            } else {
                pill.min.x + metrics::PILL_PAD_X + ICON / 2.0
            },
            pill.center().y,
        );
        crate::icons::paint(ui, "folder", icon_center, ICON, ink);
        let text_rect = if lang.rtl() {
            Rect::from_min_max(
                egui::pos2(pill.min.x + metrics::PILL_PAD_X, pill.min.y),
                egui::pos2(pill.max.x - metrics::PILL_PAD_X - ICON - GAP, pill.max.y),
            )
        } else {
            Rect::from_min_max(
                egui::pos2(pill.min.x + metrics::PILL_PAD_X + ICON + GAP, pill.min.y),
                egui::pos2(pill.max.x - metrics::PILL_PAD_X, pill.max.y),
            )
        };
        // Painted from a galley that was laid out with no wrapping, so the pill
        // is one line by construction rather than by hoping the label agrees.
        let y = text_rect.center().y - galley.size().y / 2.0;
        let x = if lang.rtl() {
            text_rect.max.x - galley.size().x
        } else {
            text_rect.min.x
        };
        ui.painter().galley(egui::pos2(x, y), galley.clone(), ink);
        ui.interact(pill, ui.scope_id().with("project-pill"), Sense::click())
            .clicked()
    }

    /// `.icon-btn`: 36px square, transparent until hovered.
    fn icon_button(&self, ui: &mut egui::Ui, icon: &'static str, label: Option<&str>) -> bool {
        let theme = self.theme;
        let (rect, response) = ui.allocate_exact_size(Vec2::splat(ICON_BUTTON), Sense::click());
        if response.hovered() {
            ui.painter()
                .rect_filled(rect, metrics::RADIUS, theme.palette().surface_2);
        }
        let color = if response.hovered() {
            theme.text()
        } else {
            theme.muted()
        };
        // `.icon-btn` holds an SVG, and the language button holds its SVG and a
        // label: `.icon-btn { display: inline-flex; gap: 0.375rem }`.
        let inner = ICON_BUTTON - 16.0;
        let label_width = match label {
            Some(text) => ui
                .painter()
                .layout_no_wrap(
                    text.to_string(),
                    egui::FontId::new(12.0, egui::FontFamily::Proportional),
                    color,
                )
                .size()
                .x,
            None => 0.0,
        };
        let gap = if label.is_some() { 6.0 } else { 0.0 };
        let icon_size = (inner - gap - label_width).clamp(4.0, 16.0);
        let total = icon_size + gap + label_width;
        let mut x = rect.center().x - total / 2.0 + icon_size / 2.0;
        crate::icons::paint(ui, icon, egui::pos2(x, rect.center().y), icon_size, color);
        if let Some(text) = label {
            x += icon_size / 2.0 + gap;
            let galley = crate::text::galley(ui, 
                text.to_string(),
                egui::FontId::new(12.0, egui::FontFamily::Proportional),
                color,
            );
            let y = rect.center().y - galley.size().y / 2.0;
            ui.painter().galley(egui::pos2(x, y), galley, color);
        }
        response.clicked()
    }

    /// `.wc-btn`: 46px wide and the full height of the bar, transparent until
    /// hovered; the close button turns the danger colour.
    fn window_button(&self, ui: &mut egui::Ui, rect: Rect, glyph: &str, close: bool) -> bool {
        let theme = self.theme;
        let response = ui.interact(rect, ui.scope_id().with(("wc", glyph)), Sense::click());
        if response.hovered() {
            let fill = if close {
                theme.danger()
            } else {
                theme.palette().surface_2
            };
            ui.painter().rect_filled(rect, 0.0, fill);
        }
        let color = if response.hovered() && close {
            theme.palette().primary_foreground
        } else if response.hovered() {
            theme.text()
        } else {
            theme.muted()
        };
        ui.put(
            rect,
            Label::new(glyph)
                .text_size(12.0)
                .color(color)
                .align(Align::Center),
        );
        response.clicked()
    }

    /// Ask for a folder with the desktop's own dialog, off the UI thread.
    fn ask_for_folder(&mut self, mode: PickerMode) {
        let (tx, rx) = std::sync::mpsc::channel();
        let title = i18n::t(self.lang, "project.pickTitle").to_string();
        std::thread::spawn(move || {
            let picked = rfd::FileDialog::new().set_title(title).pick_folder();
            let _ = tx.send(picked);
        });
        self.picker_mode = mode;
        self.folder_rx = Some(rx);
    }

    /// Pick up the dialog's answer. No answer means the person cancelled, which
    /// changes nothing; a folder is applied the way the Tauri window applies it.
    fn poll_folder_dialog(&mut self) {
        let Some(rx) = &self.folder_rx else { return };
        match rx.try_recv() {
            Ok(Some(path)) => {
                self.folder_rx = None;
                self.apply_folder(path);
            }
            Ok(None) => self.folder_rx = None,
            Err(TryRecvError::Empty) => {}
            Err(TryRecvError::Disconnected) => self.folder_rx = None,
        }
    }

    fn apply_folder(&mut self, path: std::path::PathBuf) {
        match self.picker_mode {
            PickerMode::Root => {
                crate::settings::save_project_root(&self.ctx, &path);
                self.ctx.set_root(Some(path));
                self.instances.load(&self.ctx);
            }
            PickerMode::Add => {
                let text = path.to_string_lossy().to_string();
                match osler_core::instances::add(&self.ctx, &text) {
                    Ok(_) => self.instances.load(&self.ctx),
                    Err(error) => {
                        let now = 0.0;
                        let message =
                            i18n::t_args(self.lang, "toast.error", &[("msg", &error.to_string())]);
                        self.toast(now, message, ToastKind::Error);
                    }
                }
            }
        }
    }

    /// The project picker: a panel over the window that takes a path and sets it
    /// as the project root, which is what the Tauri pill's folder dialog does.
    /// It is ours because this crate has no native file dialog available offline,
    /// and it is drawn last so it sits over everything.
    fn picker_window(&mut self, ui: &mut egui::Ui, full: Rect) {
        let Some(mut text) = self.picker.clone() else {
            return;
        };
        let theme = self.theme;
        let lang = self.lang;
        let rtl = lang.rtl();
        ui.painter().rect_filled(
            full,
            0.0,
            egui::Color32::from_rgba_unmultiplied(0, 0, 0, 160),
        );
        let width = 520.0_f32.min(full.width() - 64.0);
        let panel = Rect::from_center_size(full.center(), Vec2::new(width, 132.0));
        ui.painter().rect(
            panel,
            metrics::RADIUS_LG,
            theme.surface(),
            Stroke::new(1.0, theme.border()),
            egui::StrokeKind::Inside,
        );
        let inner = panel.shrink2(Vec2::new(20.0, 16.0));
        let title = Rect::from_min_size(inner.min, Vec2::new(inner.width(), 20.0));
        ui.scope_builder(UiBuilder::new().max_rect(title), |ui| {
            ui.add(
                Label::new(i18n::t(
                    lang,
                    if self.picker_mode == PickerMode::Add {
                        "instances.addFolder"
                    } else {
                        "project.pick"
                    },
                ))
                    .text_size(15.0)
                    .color(theme.text()),
            );
        });
        let field = Rect::from_min_size(
            egui::pos2(inner.min.x, title.max.y + 10.0),
            Vec2::new(inner.width(), 30.0),
        );
        ui.scope_builder(UiBuilder::new().max_rect(field), |ui| {
            egui::Frame::NONE
                .fill(theme.palette().surface_2)
                .stroke(Stroke::new(1.0, theme.palette().border_strong))
                .corner_radius(metrics::RADIUS)
                .inner_margin(egui::Margin::symmetric(12, 6))
                .show(ui, |ui| {
                    ui.add_sized(
                        [inner.width() - 26.0, 18.0],
                        egui::TextEdit::singleline(&mut text)
                            .frame(egui::Frame::NONE)
                            .text_color(theme.text())
                            .font(egui::FontId::proportional(13.0)),
                    );
                });
        });
        // Explicit rects, mirrored for RTL: a layout put the second button
        // outside the panel once the language flipped.
        let bh = 28.0;
        let open_w = 84.0;
        let cancel_w = 76.0;
        let y = field.max.y + 12.0;
        let (open_rect, cancel_rect) = if rtl {
            (
                Rect::from_min_size(egui::pos2(inner.min.x, y), Vec2::new(open_w, bh)),
                Rect::from_min_size(
                    egui::pos2(inner.min.x + open_w + 8.0, y),
                    Vec2::new(cancel_w, bh),
                ),
            )
        } else {
            (
                Rect::from_min_size(
                    egui::pos2(inner.max.x - open_w, y),
                    Vec2::new(open_w, bh),
                ),
                Rect::from_min_size(
                    egui::pos2(inner.max.x - open_w - 8.0 - cancel_w, y),
                    Vec2::new(cancel_w, bh),
                ),
            )
        };
        let mut open = false;
        let mut cancel = false;
        ui.painter().rect(
            open_rect,
            metrics::RADIUS,
            theme.palette().surface_2,
            Stroke::new(1.0, theme.palette().border_strong),
            egui::StrokeKind::Inside,
        );
        ui.scope_builder(
            UiBuilder::new().max_rect(open_rect).layout(egui::Layout::centered_and_justified(
                egui::Direction::LeftToRight,
            )),
            |ui| {
                if ui
                    .add(Label::new(i18n::t(
                        lang,
                        if self.picker_mode == PickerMode::Add {
                            "common.add"
                        } else {
                            "common.open"
                        },
                    ))
                    .text_size(12.0))
                    .interact(Sense::click())
                    .clicked()
                {
                    open = true;
                }
            },
        );
        ui.scope_builder(
            UiBuilder::new().max_rect(cancel_rect).layout(egui::Layout::centered_and_justified(
                egui::Direction::LeftToRight,
            )),
            |ui| {
                if ui
                    .add(Label::new(i18n::t(lang, "common.cancel")).text_size(12.0))
                    .interact(Sense::click())
                    .clicked()
                {
                    cancel = true;
                }
            },
        );
        if open {
            self.picker = None;
            self.apply_folder(std::path::PathBuf::from(text.clone()));
        } else if cancel {
            self.picker = None;
        } else {
            self.picker = Some(text);
        }
    }

    fn title_bar(&mut self, ui: &mut egui::Ui, rect: Rect) {
        let theme = self.theme;
        let lang = self.lang;
        let rtl = lang.rtl();
        let mut toggle_lang = false;
        let mut toggle_theme = false;
        let mut window_cmd: Option<egui::ViewportCommand> = None;

        ui.painter().rect_filled(rect, 0.0, theme.background());
        ui.painter().hline(
            rect.x_range(),
            rect.max.y - 0.5,
            Stroke::new(1.0, theme.border()),
        );

        let bar = ui.interact(rect, ui.scope_id().with("drag"), Sense::drag());
        if bar.drag_started() {
            ui.ctx().send_viewport_cmd(egui::ViewportCommand::StartDrag);
        }

        // The bar holds three groups, as the stylesheet does: the brand and the
        // project at the start, the toggles beside them, and the window controls
        // at the end, flush to the edge with no padding of their own.
        let controls_width = WINDOW_CONTROL_WIDTH * 3.0;
        let toggles_width = ICON_BUTTON * 2.0 + metrics::TOPBAR_GROUP_GAP;
        let (start_rect, controls_rect, toggles_rect) = if rtl {
            (
                Rect::from_min_max(
                    egui::pos2(rect.min.x + controls_width + toggles_width, rect.min.y),
                    egui::pos2(rect.max.x - TOPBAR_PAD_START, rect.max.y),
                ),
                Rect::from_min_max(
                    egui::pos2(rect.min.x, rect.min.y),
                    egui::pos2(rect.min.x + controls_width, rect.max.y),
                ),
                Rect::from_min_max(
                    egui::pos2(rect.min.x + controls_width, rect.min.y),
                    egui::pos2(rect.min.x + controls_width + toggles_width, rect.max.y),
                ),
            )
        } else {
            (
                Rect::from_min_max(
                    egui::pos2(rect.min.x + TOPBAR_PAD_START, rect.min.y),
                    egui::pos2(rect.max.x - controls_width - toggles_width, rect.max.y),
                ),
                Rect::from_min_max(
                    egui::pos2(rect.max.x - controls_width, rect.min.y),
                    rect.max,
                ),
                Rect::from_min_max(
                    egui::pos2(rect.max.x - controls_width - toggles_width, rect.min.y),
                    egui::pos2(rect.max.x - controls_width, rect.max.y),
                ),
            )
        };

        // Start group: the brand at the start edge, and the project pill
        // centred in what is left of the bar, which is where `.topbar-center`
        // puts it.
        let brand_width = 340.0_f32.min(start_rect.width());
        let (brand_rect, pill_area) = if rtl {
            (
                Rect::from_min_max(
                    egui::pos2(start_rect.max.x - brand_width, start_rect.min.y),
                    start_rect.max,
                ),
                Rect::from_min_max(
                    start_rect.min,
                    egui::pos2(start_rect.max.x - brand_width, start_rect.max.y),
                ),
            )
        } else {
            (
                Rect::from_min_max(
                    start_rect.min,
                    egui::pos2(start_rect.min.x + brand_width, start_rect.max.y),
                ),
                Rect::from_min_max(
                    egui::pos2(start_rect.min.x + brand_width, start_rect.min.y),
                    start_rect.max,
                ),
            )
        };
        ui.scope_builder(UiBuilder::new().max_rect(brand_rect), |ui| self.brand(ui));
        let pill_width = 320.0_f32.min(pill_area.width());
        if pill_width > 0.0 {
            // Where the reference puts it, measured: its pill spans 650..823 in
            // a 1440 bar, a centre of 736, which is 16px right of the window's
            // own centre line. That offset is the page's flex arithmetic - the
            // brand on one side and the toggles plus window controls on the
            // other are not the same width - so it is copied as the measured
            // number rather than re-derived from a layout we do not share.
            let pill_rect = Rect::from_center_size(
                egui::pos2(rect.center().x + 16.0, pill_area.center().y),
                Vec2::new(pill_width, metrics::PILL_PAD_Y * 2.0 + 19.0),
            );
            if self.project_pill(ui, pill_rect) {
                self.ask_for_folder(PickerMode::Root);
            }
        }

        // Toggles: the language and the theme, as icon buttons.
        ui.scope_builder(UiBuilder::new().max_rect(toggles_rect), |ui| {
            ui.with_layout(
                if rtl {
                    Layout::right_to_left(Align::Center)
                } else {
                    Layout::left_to_right(Align::Center)
                },
                |ui| {
                    if self.icon_button(ui, "globe", Some(lang.toggle_label())) {
                        toggle_lang = true;
                    }
                    if self.icon_button(ui, if theme.is_dark() { "sun" } else { "moon" }, None) {
                        toggle_theme = true;
                    }
                },
            );
        });

        // Window controls, from the outer edge inwards: close first.
        ui.scope_builder(UiBuilder::new().max_rect(controls_rect), |ui| {
            ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                let mut slot = |ui: &mut egui::Ui, _glyph: &str| {
                    let (rect, _) = ui.allocate_exact_size(
                        Vec2::new(WINDOW_CONTROL_WIDTH, controls_rect.height()),
                        Sense::hover(),
                    );
                    rect
                };
                let close_first =
                    |ui: &mut egui::Ui,
                     cmd: &mut Option<egui::ViewportCommand>,
                     slot: &mut dyn FnMut(&mut egui::Ui, &str) -> Rect| {
                        let rect = slot(ui, "✕");
                        if self.window_button(ui, rect, "✕", true) {
                            *cmd = Some(egui::ViewportCommand::Close);
                        }
                    };
                let maximize =
                    |ui: &mut egui::Ui,
                     cmd: &mut Option<egui::ViewportCommand>,
                     slot: &mut dyn FnMut(&mut egui::Ui, &str) -> Rect| {
                        let rect = slot(ui, "▢");
                        if self.window_button(ui, rect, "▢", false) {
                            let maximized =
                                ui.ctx().input(|i| i.viewport().maximized.unwrap_or(false));
                            *cmd = Some(egui::ViewportCommand::Maximized(!maximized));
                        }
                    };
                let minimize =
                    |ui: &mut egui::Ui,
                     cmd: &mut Option<egui::ViewportCommand>,
                     slot: &mut dyn FnMut(&mut egui::Ui, &str) -> Rect| {
                        let rect = slot(ui, "—");
                        if self.window_button(ui, rect, "—", false) {
                            *cmd = Some(egui::ViewportCommand::Minimized(true));
                        }
                    };
                if rtl {
                    close_first(ui, &mut window_cmd, &mut slot);
                    maximize(ui, &mut window_cmd, &mut slot);
                    minimize(ui, &mut window_cmd, &mut slot);
                } else {
                    minimize(ui, &mut window_cmd, &mut slot);
                    maximize(ui, &mut window_cmd, &mut slot);
                    close_first(ui, &mut window_cmd, &mut slot);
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

    /// `.nav-item`, with the active state the stylesheet draws: primary text on
    /// the primary's own 15% wash, a 30% primary border, and a 3px bar just
    /// outside the start edge.
    fn nav_item(
        &self,
        ui: &mut egui::Ui,
        rect: Rect,
        icon: &'static str,
        label: &str,
        active: bool,
    ) -> bool {
        let theme = self.theme;
        let rtl = self.lang.rtl();
        /// `.nav-item svg { width: 16px; height: 16px }`
        const ICON: f32 = 16.0;
        // `.icon-btn { width: 36px; padding-inline: 0.5rem; gap: 0.375rem }`: 36
        // minus the two 8px paddings leaves 20px for the icon, the gap and the
        // label, and the page's SVG shrinks to fit rather than overflowing. That
        // is why the reference's globe reads as a dot beside the "ع": the squeeze
        // is the page's, and it is copied rather than corrected.
        let response = ui.interact(rect, ui.scope_id().with(("nav", label)), Sense::click());
        // The press is felt on pointer-down, not on release: the row takes the
        // hover fill the moment the button goes down.
        let hovered = response.hovered() || response.is_pointer_button_down_on();

        let (fill, stroke, color) = if active {
            (
                theme.primary_dim(),
                theme.palette().nav_active_border,
                theme.primary(),
            )
        } else if hovered {
            (
                theme.palette().surface_2,
                egui::Color32::TRANSPARENT,
                theme.text(),
            )
        } else {
            (
                egui::Color32::TRANSPARENT,
                egui::Color32::TRANSPARENT,
                theme.muted(),
            )
        };
        ui.painter().rect(
            rect,
            metrics::RADIUS,
            fill,
            Stroke::new(1.0, stroke),
            egui::StrokeKind::Inside,
        );
        if active {
            let x = if rtl {
                rect.max.x + metrics::NAV_ACTIVE_BAR_OFFSET - metrics::NAV_ACTIVE_BAR
            } else {
                rect.min.x - metrics::NAV_ACTIVE_BAR_OFFSET
            };
            let bar = Rect::from_min_size(
                egui::pos2(x, rect.center().y - 8.0),
                Vec2::new(metrics::NAV_ACTIVE_BAR, 16.0),
            );
            let radius = if rtl {
                egui::CornerRadius {
                    nw: 2,
                    ne: 0,
                    sw: 2,
                    se: 0,
                }
            } else {
                egui::CornerRadius {
                    nw: 0,
                    ne: 2,
                    sw: 0,
                    se: 2,
                }
            };
            ui.painter().rect_filled(bar, radius, theme.primary());
        }

        // The icon leads the row: `.nav-item { display: flex; gap: 0.625rem }`.
        let icon_center = egui::pos2(
            if rtl {
                rect.max.x - metrics::NAV_PAD_X - ICON / 2.0
            } else {
                rect.min.x + metrics::NAV_PAD_X + ICON / 2.0
            },
            rect.center().y,
        );
        crate::icons::paint(ui, icon, icon_center, ICON, color);

        // The label sits at the start of the row whether or not the item is
        // active: a state that moved the text would make the list jitter. It
        // starts after the icon and the row's gap.
        let lead = metrics::NAV_PAD_X + ICON + metrics::NAV_GAP;
        let label_rect = if rtl {
            Rect::from_min_max(
                egui::pos2(rect.min.x + metrics::NAV_PAD_X, rect.min.y + metrics::NAV_PAD_Y),
                egui::pos2(rect.max.x - lead, rect.max.y - metrics::NAV_PAD_Y),
            )
        } else {
            Rect::from_min_max(
                egui::pos2(rect.min.x + lead, rect.min.y + metrics::NAV_PAD_Y),
                egui::pos2(rect.max.x - metrics::NAV_PAD_X, rect.max.y - metrics::NAV_PAD_Y),
            )
        };
        self.text_start(
            ui,
            label_rect,
            Label::new(label).font(TextRole::Callout).color(color),
        );
        response.clicked()
    }

    /// `.osler-grid-bg`, copied rather than interpreted: 32px cells, 1px lines,
    /// `background-position: -1px -1px` so the first line lands at 31 and then
    /// every 32 (the reference's lines sit at x=223, 255, 287). Painted under the
    /// topbar and the sidebar, which have opaque backgrounds of their own, so it
    /// shows exactly where the page shows it.
    fn grid(&self, ui: &egui::Ui, rect: Rect) {
        const CELL: f32 = 32.0;
        const OFFSET: f32 = 31.0;
        let stroke = Stroke::new(1.0, self.theme.grid_line());
        let painter = ui.painter().with_clip_rect(rect);
        let mut x = rect.min.x + OFFSET;
        while x < rect.max.x {
            painter.vline(x, rect.y_range(), stroke);
            x += CELL;
        }
        let mut y = rect.min.y + OFFSET;
        while y < rect.max.y {
            painter.hline(rect.x_range(), y, stroke);
            y += CELL;
        }
    }

    fn sidebar(&mut self, ui: &mut egui::Ui, rect: Rect) -> Option<Route> {
        let theme = self.theme;
        let lang = self.lang;
        let rtl = lang.rtl();
        let route = self.route;
        let mut chosen = None;

        ui.painter().rect_filled(rect, 0.0, theme.sidebar());
        let edge = if rtl { rect.min.x } else { rect.max.x };
        ui.painter()
            .vline(edge, rect.y_range(), Stroke::new(1.0, theme.border()));

        // `.sidebar { padding-block: 0.75rem; padding-inline: 0.5rem; gap: 0.25rem }`
        let inner = rect.shrink2(Vec2::new(8.0, 12.0));
        let footer_h = 92.0;
        let nav_rect =
            Rect::from_min_max(inner.min, egui::pos2(inner.max.x, inner.max.y - footer_h));
        let footer_rect =
            Rect::from_min_max(egui::pos2(inner.min.x, inner.max.y - footer_h), inner.max);

        // Rows are placed from explicit rectangles, like every other region in
        // this window: a `.nav-item` is 38px tall with the `.nav` gap of 2px
        // between them, which is the pitch the reference render measures (row
        // tops 82, 122, 161, 199 ...). Letting a vertical layout place them gave
        // 32px, six short of the row it had just allocated.
        const ROW: f32 = 38.0;
        const GAP: f32 = 2.0;
        let mut y = nav_rect.min.y;
        for item in Route::NAV {
            let row = Rect::from_min_size(
                egui::pos2(nav_rect.min.x, y),
                Vec2::new(nav_rect.width(), ROW),
            );
            if self.nav_item(
                ui,
                row,
                item.icon_name(),
                i18n::t(lang, item.label_key()),
                route == item,
            ) {
                chosen = Some(item);
            }
            y += ROW + GAP;
        }

        // `.sidebar-footer`: a hairline, the link to the repository, then the
        // version in the mono face. The page's footer is 92px tall with its
        // padding, which is what the reference render measures: hairline at 817,
        // the link on 822, the version on 850.
        ui.painter().hline(
            footer_rect.x_range(),
            footer_rect.min.y + 23.0,
            Stroke::new(1.0, theme.border()),
        );
        let link = Rect::from_min_size(
            egui::pos2(footer_rect.min.x + 4.0, footer_rect.min.y + 37.0),
            Vec2::new(footer_rect.width() - 8.0, 20.0),
        );
        let link_hit = ui.interact(link, ui.id().with("sidebar-github"), egui::Sense::click());
        let ink = if link_hit.hovered() { theme.text() } else { theme.muted() };
        let icon_x = if rtl { link.max.x - 7.0 } else { link.min.x + 7.0 };
        crate::icons::paint(ui, "github", egui::pos2(icon_x, link.center().y), 14.0, ink);
        // The page sets both of these at 0.6875rem, which is 11px: below the
        // smallest role the window has, so they are painted at their own size.
        let (anchor, align) = if rtl {
            (link.max.x - 18.0, egui::Align2::RIGHT_CENTER)
        } else {
            (link.min.x + 18.0, egui::Align2::LEFT_CENTER)
        };
        ui.painter().text(
            egui::pos2(anchor, link.center().y),
            align,
            "GitHub",
            egui::FontId::proportional(11.0),
            ink,
        );
        if link_hit.clicked() {
            let _ = self
                .ctx
                .platform()
                .open_url("https://github.com/eyad-elghareeb/osler");
        }
        // `--font-mono`, and a version is a Latin token, so it is painted with
        // its own direction rather than run through the sentence pass.
        let (version_anchor, version_align) = if rtl {
            (footer_rect.max.x - 4.0, egui::Align2::RIGHT_TOP)
        } else {
            (footer_rect.min.x + 4.0, egui::Align2::LEFT_TOP)
        };
        ui.painter().text(
            egui::pos2(version_anchor, footer_rect.min.y + 67.0),
            version_align,
            format!("v{}", crate::DESKTOP_VERSION),
            egui::FontId::monospace(11.0),
            theme.dim(),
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
                        .stroke(Stroke::new(1.0, color))
                        .corner_radius(metrics::RADIUS)
                        .inner_margin(egui::Margin::symmetric(12, 8))
                        .show(ui, |ui| {
                            // A toast is as wide as its sentence, not as wide as
                            // the window: a label in a right-to-left column
                            // spans whatever width it is handed, which stretched
                            // the pill across the bottom of the screen. The box
                            // is the sentence's own size, and the sentence is
                            // drawn at the size it was measured at.
                            let galley = ui.painter().layout(
                                toast.text.clone(),
                                egui::FontId::proportional(12.0),
                                color,
                                440.0,
                            );
                            let size = galley.size();
                            let (rect, _) = ui.allocate_exact_size(
                                Vec2::new(size.x + 1.0, size.y),
                                Sense::hover(),
                            );
                            ui.scope_builder(UiBuilder::new().max_rect(rect), |ui| {
                                ui.add(
                                    Label::new(&toast.text)
                                        .text_size(12.0)
                                        .color(color),
                                );
                            });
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
            // A render has to be able to open the same project the reference
            // render is given, or the two windows show different pills. Same
            // shape as OSLER_LANG and OSLER_THEME: an environment hook, not a
            // setting the app reads on its own.
            if self.transition_probe.is_none() {
                if let Ok(root) = std::env::var("OSLER_ROOT") {
                    self.ctx.set_root(Some(std::path::PathBuf::from(root)));
                }
            }
            self.instances.load(&self.ctx);
            // Same shape as OSLER_ROOT: a render hook so a screenshot can show
            // the picker without a click.
            if let Ok(path) = std::env::var("OSLER_PICKER") {
                self.picker = Some(path);
            }
            // Also a render hook: the disclosure is a click away, and a
            // screenshot of the row it opens should not need one.
            if std::env::var("OSLER_ADVANCED").is_ok() {
                self.instances.advanced_open = true;
            }
            // And the same for the update plan, which needs a GitHub round trip
            // before it can be drawn.
            // A render hook: which screen the window opens on, so a screenshot
            // of a screen does not need a click on the sidebar.
            if let Ok(route) = std::env::var("OSLER_ROUTE") {
                self.route = match route.as_str() {
                    "content" => Route::Content,
                    "dashboard" => Route::Dashboard,
                    "wizard" => Route::Wizard,
                    "instance-updater" => Route::InstanceUpdater,
                    "upgrade" => Route::Upgrade,
                    "admin" => Route::Admin,
                    "instance" => Route::Instance,
                    "configure" => Route::Configure,
                    "cloud-services" => Route::CloudServices,
                    "run-publish" => Route::RunPublish,
                    "migrations" => Route::Migrations,
                    "prereq" => Route::Prereq,
                    _ => Route::Instances,
                };
            }
            // A render hook: which wizard step the window opens on, so a
            // screenshot of a later step does not need clicks through the
            // guided path. OSLER_WIZARD_ADVANCED opens the folded fields.
            if let Ok(step) = std::env::var("OSLER_WIZARD_STEP") {
                if let Ok(step) = step.parse::<usize>() {
                    self.route = Route::Wizard;
                    self.wizard
                        .open_at(step, std::env::var("OSLER_WIZARD_ADVANCED").is_ok());
                }
            }
            if std::env::var("OSLER_UPDATER_CHECK").is_ok() {
                self.route = Route::InstanceUpdater;
                if let Some(root) = self.ctx.root() {
                    self.updater.set_target(root.to_string_lossy().to_string());
                }
                self.updater.check_now(&self.ctx, self.lang);
            }
            if std::env::var("OSLER_PLAN").is_ok() {
                self.instances.start_plan(&self.ctx, self.lang);
            }
            if let Some(error) = self.instances.error.clone() {
                let now = ui.input(|i| i.time);
                let text = i18n::t_args(self.lang, "toast.error", &[("msg", &error)]);
                self.toast(now, text, ToastKind::Error);
            }
        }

        self.poll_folder_dialog();

        let theme = self.theme;
        let lang = self.lang;
        let rtl = lang.rtl();
        let now = ui.input(|i| i.time);

        let full = ui.max_rect();
        ui.painter().rect_filled(full, 0.0, theme.background());
        self.grid(ui, full);

        let bar_rect =
            Rect::from_min_size(full.min, Vec2::new(full.width(), metrics::TITLE_BAR_HEIGHT));
        let body = Rect::from_min_max(
            egui::pos2(full.min.x, bar_rect.max.y),
            egui::pos2(full.max.x, full.max.y),
        );
        let sidebar_width = metrics::SIDEBAR_WIDTH.min(body.width() * 0.4);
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
            } else if route == Route::Migrations {
                self.migrations.refresh_local_backups(&self.ctx);
            }
        }

        // `.view { padding-block: 1.5rem; padding-inline: 1.75rem }`
        let route = self.route;
        let ctx = Arc::clone(&self.ctx);
        let instances = &mut self.instances;
        let admin = &mut self.admin;
        let content = &mut self.content;
        let updater = &mut self.updater;
        let prereq = &mut self.prereq;
        let configure = &mut self.configure;
        let generator = &mut self.generator;
        let dashboard = &mut self.dashboard;
        let wizard = &mut self.wizard;
        let cloud = &mut self.cloud;
        let run_publish = &mut self.run_publish;
        let migrations = &mut self.migrations;
        ui.scope_builder(
            UiBuilder::new().max_rect(content_rect.shrink2(Vec2::new(28.0, 24.0))),
            |ui| match route {
                Route::Instances => instances.ui(ui, lang, theme, ctx),
                Route::Admin => admin.ui(ui, lang, theme, ctx),
                Route::Content => content.ui(ui, lang, theme, ctx),
                Route::InstanceUpdater => updater.ui(ui, lang, theme, ctx),
                Route::Upgrade => self.upgrade.ui(ui, lang, theme, ctx),
                Route::Prereq => prereq.ui(ui, lang, theme, ctx),
                Route::Configure => {
                    configure.ui(ui, lang, theme, ctx);
                    if configure.take_open_wizard() {
                        self.route = Route::Wizard;
                    }
                }
                Route::Instance => generator.ui(ui, lang, theme, ctx),
                Route::Dashboard => dashboard.ui(ui, lang, theme, ctx),
                Route::Wizard => wizard.ui(ui, lang, theme, ctx),
                Route::CloudServices => cloud.ui(ui, lang, theme, ctx),
                Route::RunPublish => run_publish.ui(ui, lang, theme, ctx),
                Route::Migrations => migrations.ui(ui, lang, theme, ctx),
                other => screens::stub(ui, lang, other, theme),
            },
        );

        // Configure owns no window state: a click there hands back the choice
        // it would make, and the window makes it and remembers it.
        if let Some(change) = self.configure.change.take() {
            match change {
                crate::screens::configure::Change::Lang(lang) => {
                    self.lang = lang;
                    crate::settings::save_lang(&self.ctx, lang);
                }
                crate::screens::configure::Change::Theme(theme) => {
                    self.theme = theme;
                    theme.apply(ui.ctx());
                    crate::settings::save_theme(&self.ctx, theme);
                }
                crate::screens::configure::Change::PickRoot => {
                    self.ask_for_folder(PickerMode::Root);
                }
            }
        }

        // The admin screen opens the console in the browser and hands back the
        // sentence that goes with it; the toast layer is the window's.
        let screen_toast = self
            .admin
            .toast
            .take()
            .or_else(|| self.prereq.toast.take())
            .or_else(|| self.configure.toast.take());
        if let Some((text, is_error)) = screen_toast {
            self.toast(
                now,
                text,
                if is_error {
                    ToastKind::Error
                } else {
                    ToastKind::Success
                },
            );
        }

        // The toolbar's actions come back here because two of the three leave
        // the screen: a folder dialog, and the instance generator.
        if let Some(action) = self.instances.action.take() {
            match action {
                screens::instances::ListAction::AddFolder => self.ask_for_folder(PickerMode::Add),
                screens::instances::ListAction::NewInstance => self.route = Route::Instance,
                // The Tauri app redirects a legacy `navigate("git")` to Run &
                // Publish, and that is where the GitHub connection lives.
                screens::instances::ListAction::OpenGithub => self.route = Route::RunPublish,
                screens::instances::ListAction::OpenDashboard => self.route = Route::Dashboard,
            }
        }

        // The dashboard's one banner: a project with no config file has never
        // been set up, so the wizard is where the click goes.
        if let Some(action) = self.dashboard.action.take() {
            match action {
                screens::dashboard::Action::OpenWizard => self.route = Route::Wizard,
            }
        }

        // «تبديل المشروع» in the wizard's ready card: the admin window moves to
        // the project the wizard just described, which is what the Tauri
        // view's switchProject does.
        if self.generator.switch_project {
            self.generator.switch_project = false;
            let target = self.generator.target_dir().to_string();
            if !target.is_empty() {
                let root = std::path::PathBuf::from(target);
                crate::settings::save_project_root(&self.ctx, &root);
                self.ctx.set_root(Some(root));
            }
            self.route = Route::Dashboard;
        }

        self.picker_window(ui, full);
        self.toasts(ui, now);
        if let Some(probe) = self.transition_probe.as_mut() {
            probe.frames += 1;
            if probe.frames >= 2 {
                // A second frame confirms the renderer and actual main screen
                // started. The supervising installer still checks process exit.
                let _ = probe.ready();
                ui.ctx().send_viewport_cmd(egui::ViewportCommand::Close);
            } else {
                ui.ctx().request_repaint();
            }
        }
    }
}
