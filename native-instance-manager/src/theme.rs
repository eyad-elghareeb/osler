// theme.rs — the two themes, as the stylesheet's own palette.
//
// Nothing here picks a colour: `tokens.rs` holds the stylesheet's values and
// this module hands them to egui, so every widget in the window draws from the
// same table the Tauri window draws from. `apply` also strips the parts of
// egui's default look that would otherwise show through: the panel fills, the
// widget strokes, the selection colour, the rounding.

use std::sync::OnceLock;

use egui::Color32;

use crate::tokens::{metrics, Palette};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Theme {
    Dark,
    Light,
}

impl Theme {
    pub fn toggle(self) -> Self {
        match self {
            Theme::Dark => Theme::Light,
            Theme::Light => Theme::Dark,
        }
    }

    pub fn is_dark(self) -> bool {
        matches!(self, Theme::Dark)
    }

    /// The stylesheet's palette for this theme, built once.
    pub fn palette(self) -> &'static Palette {
        static DARK: OnceLock<Palette> = OnceLock::new();
        static LIGHT: OnceLock<Palette> = OnceLock::new();
        match self {
            Theme::Dark => DARK.get_or_init(Palette::dark),
            Theme::Light => LIGHT.get_or_init(Palette::light),
        }
    }

    /// `.osler-grid-bg`: the content's 32px grid, white at 2.5% in the dark
    /// theme and black at 4% in the light one. The colour is the stylesheet's,
    /// not an approximation: composited over the page background it lands on
    /// the values the reference render measures (11,15,23 over 5,9,17).
    pub fn grid_line(self) -> Color32 {
        if self.is_dark() {
            Color32::from_rgba_unmultiplied(255, 255, 255, 6)
        } else {
            Color32::from_rgba_unmultiplied(0, 0, 0, 10)
        }
    }

    pub fn background(self) -> Color32 {
        self.palette().bg
    }

    pub fn surface(self) -> Color32 {
        self.palette().surface
    }

    /// The sidebar is a mix of the background and the surface, not a token.
    pub fn sidebar(self) -> Color32 {
        self.palette().sidebar
    }

    pub fn border(self) -> Color32 {
        self.palette().border
    }

    pub fn text(self) -> Color32 {
        self.palette().text
    }

    pub fn muted(self) -> Color32 {
        self.palette().text_muted
    }

    pub fn dim(self) -> Color32 {
        self.palette().text_dim
    }

    pub fn accent(self) -> Color32 {
        self.palette().accent
    }

    pub fn primary(self) -> Color32 {
        self.palette().primary
    }

    pub fn primary_dim(self) -> Color32 {
        self.palette().primary_dim
    }

    pub fn success(self) -> Color32 {
        self.palette().success
    }

    /// `var(--warning, #b7791f)`: the stylesheet never defines --warning, so
    /// every use falls back to this amber. The Content screen's problem border
    /// and missing-file lines use it.
    pub fn warning(self) -> Color32 {
        Color32::from_rgb(0xb7, 0x79, 0x1f)
    }

    pub fn danger(self) -> Color32 {
        self.palette().danger
    }

    /// Apply this theme to egui's widgets.
    pub fn apply(self, ctx: &egui::Context) {
        let palette = self.palette();
        let mut visuals = match self {
            Theme::Dark => egui::Visuals::dark(),
            Theme::Light => egui::Visuals::light(),
        };
        visuals.panel_fill = palette.bg;
        visuals.window_fill = palette.surface;
        visuals.faint_bg_color = palette.surface_2;
        visuals.extreme_bg_color = palette.surface_3;
        visuals.override_text_color = Some(palette.text);
        visuals.selection.bg_fill = palette.primary_dim;
        visuals.selection.stroke = egui::Stroke::new(1.0, palette.primary);
        visuals.hyperlink_color = palette.primary;
        visuals.window_stroke = egui::Stroke::new(1.0, palette.border);
        visuals.window_corner_radius = metrics::RADIUS_LG.into();

        // Every widget state, so no default egui fill or outline survives.
        let widget = &mut visuals.widgets;
        for (state, fill, stroke) in [
            (&mut widget.noninteractive, palette.surface, palette.border),
            (&mut widget.inactive, palette.surface_2, palette.border),
            (
                &mut widget.hovered,
                palette.surface_2,
                palette.border_strong,
            ),
            (&mut widget.active, palette.surface_3, palette.border_strong),
            (&mut widget.open, palette.surface_2, palette.border),
        ] {
            state.bg_fill = fill;
            state.weak_bg_fill = fill;
            state.bg_stroke = egui::Stroke::new(1.0, stroke);
            state.fg_stroke = egui::Stroke::new(1.0, palette.text);
            state.corner_radius = metrics::RADIUS.into();
        }
        widget.noninteractive.fg_stroke = egui::Stroke::new(1.0, palette.text_muted);
        ctx.set_visuals(visuals);
    }
}
