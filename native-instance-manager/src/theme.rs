// theme.rs — the two themes the Tauri window has.
//
// The app's own dark theme is a deep slate with a blue accent; light is the
// same layout on paper. These are egui visuals, so every widget in the window
// follows them without each screen knowing about a theme.

use egui::Color32;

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

    /// The colour the window is painted in, behind every panel.
    pub fn background(self) -> Color32 {
        match self {
            Theme::Dark => Color32::from_rgb(0x0f, 0x17, 0x2a),
            Theme::Light => Color32::from_rgb(0xf6, 0xf7, 0xf9),
        }
    }

    /// The colour of the bars: title bar, sidebar, cards.
    pub fn surface(self) -> Color32 {
        match self {
            Theme::Dark => Color32::from_rgb(0x16, 0x1f, 0x33),
            Theme::Light => Color32::from_rgb(0xff, 0xff, 0xff),
        }
    }

    pub fn border(self) -> Color32 {
        match self {
            Theme::Dark => Color32::from_rgb(0x25, 0x30, 0x46),
            Theme::Light => Color32::from_rgb(0xe3, 0xe6, 0xeb),
        }
    }

    pub fn text(self) -> Color32 {
        match self {
            Theme::Dark => Color32::from_rgb(0xe6, 0xea, 0xf1),
            Theme::Light => Color32::from_rgb(0x14, 0x1a, 0x24),
        }
    }

    pub fn muted(self) -> Color32 {
        match self {
            Theme::Dark => Color32::from_rgb(0x93, 0xa1, 0xb8),
            Theme::Light => Color32::from_rgb(0x5b, 0x64, 0x74),
        }
    }

    pub fn accent(self) -> Color32 {
        match self {
            Theme::Dark => Color32::from_rgb(0x60, 0xa5, 0xfa),
            Theme::Light => Color32::from_rgb(0x25, 0x63, 0xeb),
        }
    }

    pub fn success(self) -> Color32 {
        Color32::from_rgb(0x22, 0xc5, 0x5e)
    }

    pub fn danger(self) -> Color32 {
        Color32::from_rgb(0xef, 0x44, 0x44)
    }

    /// Apply this theme to egui's widgets.
    pub fn apply(self, ctx: &egui::Context) {
        let mut visuals = match self {
            Theme::Dark => egui::Visuals::dark(),
            Theme::Light => egui::Visuals::light(),
        };
        visuals.panel_fill = self.background();
        visuals.window_fill = self.surface();
        visuals.extreme_bg_color = match self {
            Theme::Dark => Color32::from_rgb(0x0b, 0x11, 0x1f),
            Theme::Light => Color32::from_rgb(0xee, 0xf1, 0xf5),
        };
        visuals.widgets.noninteractive.bg_stroke.color = self.border();
        visuals.selection.bg_fill = self.accent().gamma_multiply(0.35);
        visuals.override_text_color = Some(self.text());
        ctx.set_visuals(visuals);
    }
}
