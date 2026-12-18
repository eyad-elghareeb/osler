// icons.rs — the sidebar's ten icons.
//
// egui has no SVG, so the paths `main.js` declares are rasterised once, at 64px,
// by the same renderer the reference render uses (harness/make-icons.sh) and
// shipped as PNGs. They are drawn white and tinted at paint time, which is what
// `stroke="currentColor"` does in the page.

use std::cell::RefCell;
use std::collections::HashMap;

use egui::{Color32, Context, Rect, TextureHandle, TextureOptions, Vec2};

thread_local! {
    static CACHE: RefCell<HashMap<&'static str, TextureHandle>> = RefCell::new(HashMap::new());
}

fn png(name: &str) -> &'static [u8] {
    match name {
        "admin" => include_bytes!("../icons/admin.png"),
        "instances" => include_bytes!("../icons/instances.png"),
        "instance" => include_bytes!("../icons/instance.png"),
        "instance-updater" => include_bytes!("../icons/instance-updater.png"),
        "upgrade" => include_bytes!("../icons/upgrade.png"),
        "configure" => include_bytes!("../icons/configure.png"),
        "cloud-services" => include_bytes!("../icons/cloud-services.png"),
        "run-publish" => include_bytes!("../icons/run-publish.png"),
        "content" => include_bytes!("../icons/content.png"),
        "migrations" => include_bytes!("../icons/migrations.png"),
        "prereq" => include_bytes!("../icons/prereq.png"),
        // The Instances view's own title icon: svgIcon("M3 7h18M3 12h18M3 17h10", 20).
        "title-instances" => include_bytes!("../icons/title-instances.png"),
        // The project pill's folder, 13px in the page.
        "folder" => include_bytes!("../icons/folder.png"),
        // The topbar toggles: the page draws these as SVG, not as text glyphs.
        "globe" => include_bytes!("../icons/globe.png"),
        "sun" => include_bytes!("../icons/sun.png"),
        "moon" => include_bytes!("../icons/moon.png"),
        // `.stat-tile-icon`, 20px at 18% opacity in the page.
        "stat-files" => include_bytes!("../icons/stat-files.png"),
        "stat-packs" => include_bytes!("../icons/stat-packs.png"),
        "stat-branch" => include_bytes!("../icons/stat-branch.png"),
        "stat-remote" => include_bytes!("../icons/stat-remote.png"),
        // `.sidebar-github`'s mark, 14px in the page.
        "github" => include_bytes!("../icons/github.png"),
        other => panic!("no icon named {other}"),
    }
}

/// One icon, `size` square, centred on `center`, in `color`.
pub fn paint(ui: &egui::Ui, name: &'static str, center: egui::Pos2, size: f32, color: Color32) {
    let texture = texture(ui.ctx(), name);
    let rect = Rect::from_center_size(center, Vec2::splat(size));
    ui.painter().image(
        texture.id(),
        rect,
        Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0)),
        color,
    );
}

fn texture(ctx: &Context, name: &'static str) -> TextureHandle {
    if let Some(handle) = CACHE.with(|cache| cache.borrow().get(name).cloned()) {
        return handle;
    }
    let decoded = image::load_from_memory(png(name))
        .expect("bundled icon decodes")
        .to_rgba8();
    let size = [decoded.width() as usize, decoded.height() as usize];
    let pixels = egui::ColorImage::from_rgba_unmultiplied(size, decoded.as_raw());
    let handle = ctx.load_texture(name, pixels, TextureOptions::LINEAR);
    CACHE.with(|cache| cache.borrow_mut().insert(name, handle.clone()));
    handle
}
