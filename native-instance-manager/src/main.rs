// main.rs — the native Osler Instance Manager.
//
// The same window the Tauri app opens: a custom title bar, a sidebar of the ten
// screens, and no webview anywhere. What it does is not a reimplementation:
// the work lives in `osler-core`, which the Tauri app also uses, so the two
// cannot drift on the instance registry or the update rules.
//
// Two things must be true before any Arabic text is worth trusting:
//   1. egui is patched to the apps' fork (see Cargo.toml), and
//   2. FASTFRAME_EGUI_BIDI = "1" is set (see .cargo/config.toml).
// With both, fastframe-ui's labels are reordered into visual order. Without
// them, an Arabic sentence renders with its first word on the left.

// A release build on Windows is a GUI app: without this the console subsystem is
// chosen and a black window opens beside the app window, which the Tauri app never
// had. Debug builds keep the console, because the rect debug channel prints to it.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod app;
mod fonts;
mod diagnostics;
mod i18n;
mod pipeline;
mod icons;
mod look;
mod platform;
mod screens;
mod settings;
mod strings;
mod text;
mod theme;
mod tokens;

use std::sync::Arc;

/// `WIDTHxHEIGHT` from `OSLER_WINDOW_SIZE`, or the window's own 1440x900.
fn window_size() -> [f32; 2] {
    let default = [1440.0, 900.0];
    let Ok(value) = std::env::var("OSLER_WINDOW_SIZE") else {
        return default;
    };
    let Some((w, h)) = value.split_once('x') else {
        return default;
    };
    match (w.trim().parse::<f32>(), h.trim().parse::<f32>()) {
        (Ok(w), Ok(h)) if w >= 320.0 && h >= 240.0 => [w, h],
        _ => default,
    }
}

fn main() -> eframe::Result {
    let platform = Arc::new(platform::NativePlatform::new());
    let ctx = Arc::new(osler_core::Ctx::new(
        platform,
        osler_core::events::noop_sink(),
    ));

    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_title("Osler Instance Manager")
            // The window's size, and a way to render a whole page at once: a
            // screen taller than the window scrolls, so a screenshot of it shows
            // only the first cards. `OSLER_WINDOW_SIZE=1400x3200` draws the page
            // in one frame for a render check; the app never sets it.
            .with_inner_size(window_size())
            .with_min_inner_size([960.0, 640.0])
            // The title bar is drawn by this app, as the Tauri window draws its
            // own: same look, and the drag region is ours.
            .with_decorations(false),
        ..Default::default()
    };

    eframe::run_native(
        "Osler Instance Manager",
        options,
        Box::new(move |cc| {
            // The stylesheet's own faces, Geist and Cairo, then the installed
            // fonts for anything they lack.
            let mut fonts = fonts::definitions();
            let rendering = fastframe_text::detect();
            rendering.apply_to(&mut fonts);
            cc.egui_ctx.set_fonts(fonts);
            // The stylesheet's type scale and radii, before anything draws.
            look::install(&cc.egui_ctx);
            cc.egui_ctx
                .all_styles_mut(|style| rendering.apply_to_visuals(&mut style.visuals));
            Ok(Box::new(app::App::new(cc, ctx)))
        }),
    )
}

#[cfg(test)]
mod bidi_probe {
    /// Arabic is only readable when fastframe-ui's reordering is compiled in.
    #[test]
    fn reordering_is_compiled_in() {
        assert!(
            fastframe_ui::bidi::REORDERS,
            "fastframe-ui built without the egui_bidi cfg: Arabic renders in logical order"
        );
    }
}
