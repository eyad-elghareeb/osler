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

use std::{io::Write, path::{Path, PathBuf}, sync::Arc};
use osler_core::Platform;

pub(crate) const DESKTOP_VERSION: &str = match option_env!("OSLER_DESKTOP_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

pub(crate) struct TransitionProbe {
    pub settings: Option<serde_json::Value>,
    pub frames: u8,
    marker: PathBuf,
}

impl TransitionProbe {
    fn load(stage: &Path, platform: &platform::NativePlatform) -> Result<Self, String> {
        let stage = stage.canonicalize().map_err(|e| e.to_string())?;
        let marker = stage.join("native-probe.ready");
        if !stage.is_dir() || marker.exists() { return Err("Invalid transition probe stage.".into()); }
        let config = platform.config_dir();
        let staged = stage.join("new-settings.json");
        let settings = if staged.is_file() { settings::load_value(&staged)? } else { settings::load_value(&config.join(settings::FILE))? };
        let registry_path = osler_core::instances::registry_file_in(&config);
        match std::fs::read(&registry_path) {
            Ok(bytes) => { let _: osler_core::instances::Registry = serde_json::from_slice(&bytes).map_err(|_| "Invalid existing instance registry.")?; }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.to_string()),
        }
        Ok(Self { settings: Some(settings), frames: 0, marker })
    }

    pub fn ready(&self) -> std::io::Result<()> {
        let mut file = std::fs::OpenOptions::new().create_new(true).write(true).open(&self.marker)?;
        writeln!(file, "native-ready:{DESKTOP_VERSION}")?;
        file.sync_all()
    }
}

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
    let mut args = std::env::args_os().skip(1);
    let probe = match args.next() {
        Some(flag) if flag == "--transition-probe" => {
            let Some(stage) = args.next().filter(|_| args.next().is_none()) else { std::process::exit(2); };
            match TransitionProbe::load(Path::new(&stage), &platform) {
                Ok(probe) => Some(probe),
                Err(_) => std::process::exit(3),
            }
        }
        _ => None,
    };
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
            Ok(Box::new(app::App::new(cc, ctx, probe)))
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

#[cfg(test)]
mod version_tests {
    use super::DESKTOP_VERSION;

    fn parts(version: &str) -> (u32, u32, u32) {
        let mut it = version.split('.');
        let parse = |s: Option<&str>| s.and_then(|s| s.parse::<u32>().ok());
        match (parse(it.next()), parse(it.next()), parse(it.next()), it.next()) {
            (Some(a), Some(b), Some(c), None) => (a, b, c),
            _ => panic!("{version} is not a plain X.Y.Z version"),
        }
    }

    #[test]
    fn the_window_reports_a_plain_release_version() {
        parts(DESKTOP_VERSION);
    }

    #[test]
    fn the_version_is_newer_than_the_install_it_replaces() {
        // The transition installer refuses a version at or below the v0.5.0 it
        // upgrades, so the app must never report one: the footer, About and the
        // update check all read this one number.
        assert!(parts(DESKTOP_VERSION) > (0, 5, 0), "{DESKTOP_VERSION} is not newer than 0.5.0");
    }
}
