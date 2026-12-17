// tokens.rs — the look, taken from the Tauri window's stylesheet.
//
// Every colour here is a value from `tauri-admin/frontend/styles.css`, in the
// same order and under the same name, in both themes. Nothing is picked by
// hand and nothing is a nearest-colour guess: the stylesheet writes its palette
// in `oklch()`, which egui has no reader for, so the reader is here.
//
// The numbers are pinned. `tokens-from-chrome.txt` is what a headless Chrome
// canvas made of the same values, and `tests` compares this module against that
// file channel by channel. If the two ever disagree, the stylesheet changed and
// this module has not caught up.

use egui::Color32;

/// One colour in the stylesheet's own terms: lightness, chroma, hue in degrees,
/// and an alpha in 0..=1.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Oklch {
    pub l: f32,
    pub c: f32,
    pub h: f32,
    pub a: f32,
}

impl Oklch {
    pub const fn new(l: f32, c: f32, h: f32) -> Self {
        Self { l, c, h, a: 1.0 }
    }

    pub const fn alpha(self, a: f32) -> Self {
        Self { a, ..self }
    }

    /// The colour as sRGB, by the conversion in CSS Color 4: OKLCH to OKLab,
    /// OKLab to LMS, cube, LMS to linear sRGB, then the sRGB transfer function.
    pub fn to_color32(self) -> Color32 {
        let hue = self.h.to_radians();
        let a = self.c * hue.cos();
        let b = self.c * hue.sin();

        let l_ = self.l + 0.396_337_78 * a + 0.215_803_76 * b;
        let m_ = self.l - 0.105_561_346 * a - 0.063_854_17 * b;
        let s_ = self.l - 0.089_484_18 * a - 1.291_485_5 * b;

        let l = l_ * l_ * l_;
        let m = m_ * m_ * m_;
        let s = s_ * s_ * s_;

        let r = 4.076_741_7 * l - 3.307_711_6 * m + 0.230_969_94 * s;
        let g = -1.268_438 * l + 2.609_757_4 * m - 0.341_319_38 * s;
        let blue = -0.004_196_086_3 * l - 0.703_418_6 * m + 1.707_614_7 * s;

        let encode = |v: f32| {
            let v = v.clamp(0.0, 1.0);
            let v = if v <= 0.003_130_8 {
                12.92 * v
            } else {
                1.055 * v.powf(1.0 / 2.4) - 0.055
            };
            (v * 255.0).round().clamp(0.0, 255.0) as u8
        };
        let alpha = (self.a * 255.0).round().clamp(0.0, 255.0) as u8;
        Color32::from_rgba_unmultiplied(encode(r), encode(g), encode(blue), alpha)
    }
}

/// Two colours mixed in oklch, the way the stylesheet's `color-mix(in oklch, …)`
/// does it: lightness and chroma interpolated, hue along the shorter way round.
pub fn mix(a: Oklch, b: Oklch, a_share: f32) -> Oklch {
    let b_share = 1.0 - a_share;
    let alpha = a.a * a_share + b.a * b_share;
    if alpha <= f32::EPSILON {
        return TRANSPARENT;
    }
    // Premultiplied, as CSS mixes: each side counts in proportion to its own
    // alpha, so mixing a colour with nothing leaves the colour alone and only
    // takes its alpha down.
    let weight = |side: Oklch, share: f32| side.a * share / alpha;
    let wa = weight(a, a_share);
    let wb = weight(b, b_share);
    let mut dh = b.h - a.h;
    if dh > 180.0 {
        dh -= 360.0;
    } else if dh < -180.0 {
        dh += 360.0;
    }
    let mut h = a.h * wa + (a.h + dh) * wb;
    if h < 0.0 {
        h += 360.0;
    } else if h >= 360.0 {
        h -= 360.0;
    }
    Oklch {
        l: a.l * wa + b.l * wb,
        c: a.c * wa + b.c * wb,
        h,
        a: alpha,
    }
}

/// The stylesheet's palette for one theme.
///
/// The whole table is carried, including the entries no screen uses yet: the
/// stylesheet has them, and a screen that needs one should find it here rather
/// than mix its own colour.
#[derive(Debug, Clone, Copy)]
#[allow(dead_code)]
pub struct Palette {
    pub bg: Color32,
    pub surface: Color32,
    pub surface_2: Color32,
    pub surface_3: Color32,
    pub border: Color32,
    pub border_strong: Color32,
    pub text: Color32,
    pub text_muted: Color32,
    pub text_dim: Color32,
    pub primary: Color32,
    pub primary_foreground: Color32,
    pub primary_dim: Color32,
    pub accent: Color32,
    pub accent_dim: Color32,
    pub success: Color32,
    pub success_dim: Color32,
    pub danger: Color32,
    pub danger_dim: Color32,
    pub info: Color32,
    pub info_dim: Color32,
    /// The sidebar is a mix rather than a token: `bg` 70% into `surface`.
    pub sidebar: Color32,
    /// The active nav item's border: `primary` 30% over nothing.
    pub nav_active_border: Color32,
    /// The scrollbar thumb: `primary` 40% over nothing.
    pub scrollbar_thumb: Color32,
}

const TRANSPARENT: Oklch = Oklch {
    l: 0.0,
    c: 0.0,
    h: 0.0,
    a: 0.0,
};

impl Palette {
    /// `:root` in the stylesheet.
    pub fn dark() -> Self {
        let bg = Oklch::new(0.14, 0.018, 260.0);
        let surface = Oklch::new(0.19, 0.022, 260.0);
        let primary = Oklch::new(0.58, 0.14, 245.0);
        let accent = Oklch::new(0.78, 0.16, 80.0);
        let success = Oklch::new(0.7, 0.18, 145.0);
        let danger = Oklch::new(0.68, 0.21, 22.0);
        let info = Oklch::new(0.62, 0.16, 250.0);
        Self {
            bg: bg.to_color32(),
            surface: surface.to_color32(),
            surface_2: Oklch::new(0.24, 0.02, 260.0).to_color32(),
            surface_3: Oklch::new(0.16, 0.018, 260.0).to_color32(),
            border: Oklch::new(1.0, 0.0, 0.0).alpha(0.08).to_color32(),
            border_strong: Oklch::new(1.0, 0.0, 0.0).alpha(0.16).to_color32(),
            text: Oklch::new(0.96, 0.005, 240.0).to_color32(),
            text_muted: Oklch::new(0.7, 0.015, 240.0).to_color32(),
            text_dim: Oklch::new(0.55, 0.012, 240.0).to_color32(),
            primary: primary.to_color32(),
            primary_foreground: Oklch::new(0.99, 0.0, 0.0).to_color32(),
            primary_dim: mix(primary, TRANSPARENT, 0.15).to_color32(),
            accent: accent.to_color32(),
            accent_dim: mix(accent, TRANSPARENT, 0.15).to_color32(),
            success: success.to_color32(),
            success_dim: mix(success, TRANSPARENT, 0.15).to_color32(),
            danger: danger.to_color32(),
            danger_dim: mix(danger, TRANSPARENT, 0.15).to_color32(),
            info: info.to_color32(),
            info_dim: mix(info, TRANSPARENT, 0.15).to_color32(),
            sidebar: mix(bg, surface, 0.7).to_color32(),
            nav_active_border: mix(primary, TRANSPARENT, 0.3).to_color32(),
            scrollbar_thumb: mix(primary, TRANSPARENT, 0.4).to_color32(),
        }
    }

    /// `:root[data-theme="light"]` in the stylesheet. It restates only what it
    /// changes; the rest is the dark palette's own value, which is what CSS
    /// inheritance does too.
    pub fn light() -> Self {
        let dark = Self::dark();
        let primary = Oklch::new(0.38, 0.09, 255.0);
        let accent = Oklch::new(0.55, 0.12, 75.0);
        Self {
            bg: Oklch::new(0.99, 0.005, 240.0).to_color32(),
            surface: Oklch::new(1.0, 0.0, 0.0).to_color32(),
            surface_2: Oklch::new(0.95, 0.01, 240.0).to_color32(),
            surface_3: Oklch::new(0.97, 0.005, 240.0).to_color32(),
            border: Oklch::new(0.9, 0.01, 240.0).to_color32(),
            border_strong: Oklch::new(0.78, 0.01, 240.0).to_color32(),
            text: Oklch::new(0.18, 0.02, 250.0).to_color32(),
            text_muted: Oklch::new(0.5, 0.015, 240.0).to_color32(),
            text_dim: Oklch::new(0.4, 0.012, 240.0).to_color32(),
            primary: primary.to_color32(),
            primary_foreground: Oklch::new(0.99, 0.0, 0.0).to_color32(),
            primary_dim: mix(primary, TRANSPARENT, 0.15).to_color32(),
            accent: accent.to_color32(),
            accent_dim: mix(accent, TRANSPARENT, 0.15).to_color32(),
            sidebar: mix(
                Oklch::new(0.99, 0.005, 240.0),
                Oklch::new(1.0, 0.0, 0.0),
                0.7,
            )
            .to_color32(),
            nav_active_border: mix(primary, TRANSPARENT, 0.3).to_color32(),
            scrollbar_thumb: mix(primary, TRANSPARENT, 0.4).to_color32(),
            ..dark
        }
    }
}

/// The metrics the stylesheet sets, in points, with the rule each one comes
/// from. egui works in points at a scale factor of 1, and the stylesheet's px are
/// the same number there, so these are the CSS values as written.
#[allow(dead_code)]
pub mod metrics {
    /// `--topbar-h: 56px`
    pub const TITLE_BAR_HEIGHT: f32 = 56.0;
    /// `--sidebar-w: 220px`
    pub const SIDEBAR_WIDTH: f32 = 220.0;
    /// `.topbar { gap: 0.75rem }`
    pub const TOPBAR_GAP: f32 = 12.0;
    /// `.topbar-left, .topbar-right { gap: 0.375rem }`
    pub const TOPBAR_GROUP_GAP: f32 = 6.0;
    /// `.brand-mark { width: 32px; height: 32px }`
    pub const BRAND_MARK: f32 = 32.0;
    /// `.brand-name { font-size: 0.875rem }`
    pub const BRAND_NAME_SIZE: f32 = 14.0;
    /// `.brand-tagline { font-size: 0.6875rem }`
    pub const BRAND_TAGLINE_SIZE: f32 = 11.0;
    /// `.project-pill { padding-block: 0.375rem; padding-inline: 0.75rem }`
    pub const PILL_PAD_Y: f32 = 6.0;
    pub const PILL_PAD_X: f32 = 12.0;
    /// `.nav-item { padding-block: 0.5rem; padding-inline: 0.625rem; gap: 0.625rem }`
    pub const NAV_PAD_Y: f32 = 8.0;
    pub const NAV_PAD_X: f32 = 10.0;
    pub const NAV_GAP: f32 = 10.0;
    /// `.nav-item.active::before { width: 3px; inset-inline-start: -0.5rem }`
    pub const NAV_ACTIVE_BAR: f32 = 3.0;
    pub const NAV_ACTIVE_BAR_OFFSET: f32 = 8.0;
    /// `.card { padding-block: 1rem; padding-inline: 1.125rem }`
    pub const CARD_PAD_Y: f32 = 16.0;
    pub const CARD_PAD_X: f32 = 18.0;
    /// `--radius-sm: 6px; --radius: 10px; --radius-lg: 14px; --radius-xl: 18px`
    pub const RADIUS_SM: f32 = 6.0;
    pub const RADIUS: f32 = 10.0;
    pub const RADIUS_LG: f32 = 14.0;
    pub const RADIUS_XL: f32 = 18.0;
    /// `body { font-size: 14px; line-height: 1.5 }`
    pub const BODY_SIZE: f32 = 14.0;
    pub const BODY_LINE_HEIGHT: f32 = 1.5;
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The channel values in `tokens-from-chrome.txt`: what Chrome made of the
    /// same oklch() values. One row per colour, dark then light.
    fn pinned() -> Vec<(String, [u8; 4], [u8; 4])> {
        let text = include_str!("../tokens-from-chrome.txt");
        let mut out = Vec::new();
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let Some((name, rest)) = line.split_once(' ') else {
                continue;
            };
            let mut sides = rest.split_whitespace();
            let (Some(dark), Some(light)) = (sides.next(), sides.next()) else {
                continue;
            };
            let parse = |side: &str| -> [u8; 4] {
                let (_, values) = side.split_once('=').expect("a side is name=r,g,b,a");
                let parts: Vec<u8> = values.split(',').map(|v| v.parse().unwrap()).collect();
                [parts[0], parts[1], parts[2], parts[3]]
            };
            out.push((name.to_string(), parse(dark), parse(light)));
        }
        assert!(
            out.len() >= 15,
            "expected the pinned table, got {}",
            out.len()
        );
        out
    }

    /// egui keeps colours premultiplied; the browser's numbers are not, so
    /// compare what egui would report as its own colour.
    fn channels(color: Color32) -> [u8; 4] {
        color.to_srgba_unmultiplied()
    }

    fn assert_near(what: &str, got: [u8; 4], want: [u8; 4]) {
        for (i, (g, w)) in got.iter().zip(want.iter()).enumerate() {
            assert!(
                g.abs_diff(*w) <= 1,
                "{what} channel {i}: got {got:?}, the browser made {want:?}"
            );
        }
    }

    #[test]
    fn the_palette_is_the_one_the_browser_makes_of_the_stylesheet() {
        let dark = Palette::dark();
        let light = Palette::light();
        for (name, want_dark, want_light) in pinned() {
            let (got_dark, got_light) = match name.as_str() {
                "bg" => (dark.bg, light.bg),
                "surface" => (dark.surface, light.surface),
                "surface2" => (dark.surface_2, light.surface_2),
                "surface3" => (dark.surface_3, light.surface_3),
                "border" => (dark.border, light.border),
                "borderStrong" => (dark.border_strong, light.border_strong),
                "text" => (dark.text, light.text),
                "textMuted" => (dark.text_muted, light.text_muted),
                "textDim" => (dark.text_dim, light.text_dim),
                "primary" => (dark.primary, light.primary),
                "primaryFg" => (dark.primary_foreground, light.primary_foreground),
                "accent" => (dark.accent, light.accent),
                "success" => (dark.success, light.success),
                "danger" => (dark.danger, light.danger),
                "info" => (dark.info, light.info),
                "sidebarDark" => (dark.sidebar, dark.sidebar),
                "navBorderDark" => (dark.nav_active_border, dark.nav_active_border),
                "scrollThumbDark" => (dark.scrollbar_thumb, dark.scrollbar_thumb),
                other => panic!("{other} is pinned but the palette does not cover it"),
            };
            assert_near(&format!("{name} dark"), channels(got_dark), want_dark);
            assert_near(&format!("{name} light"), channels(got_light), want_light);
        }
    }

    /// A theme's alpha-only mixes keep the colour and scale the alpha, which is
    /// what the browser did with `color-mix(in oklch, c 30%, transparent)`.
    #[test]
    fn a_mix_with_nothing_is_the_same_colour_with_less_alpha() {
        let primary = Oklch::new(0.58, 0.14, 245.0);
        let dim = mix(primary, TRANSPARENT, 0.3).to_color32();
        let dim = dim.to_srgba_unmultiplied();
        let full = primary.to_color32().to_srgba_unmultiplied();
        // Within a channel of the full colour: premultiplication rounds, and
        // the browser rounds the same way (its own number is pinned above).
        for i in 0..3 {
            assert!(
                dim[i].abs_diff(full[i]) <= 1,
                "channel {i}: {} against {}",
                dim[i],
                full[i]
            );
        }
        assert!(
            (76..=77).contains(&dim[3]),
            "30% of 255 is 76.5, got {}",
            dim[3]
        );
    }

    /// The stylesheet's numbers, as the constants the window is built from.
    #[test]
    fn the_metrics_are_the_stylesheets() {
        assert_eq!(metrics::TITLE_BAR_HEIGHT, 56.0);
        assert_eq!(metrics::SIDEBAR_WIDTH, 220.0);
        assert_eq!(metrics::RADIUS_LG, 14.0);
        assert_eq!(metrics::CARD_PAD_Y, 16.0);
        assert_eq!(metrics::CARD_PAD_X, 18.0);
        assert_eq!(metrics::NAV_PAD_Y, 8.0);
        assert_eq!(metrics::NAV_PAD_X, 10.0);
        assert_eq!(metrics::NAV_ACTIVE_BAR, 3.0);
        assert_eq!(metrics::BODY_SIZE, 14.0);
        assert_eq!(metrics::BODY_LINE_HEIGHT, 1.5);
    }
}
