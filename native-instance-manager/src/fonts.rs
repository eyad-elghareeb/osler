// fonts.rs — the faces the stylesheet asks for, shipped with the window.
//
// `styles.css` names `"Geist", "Cairo", system-ui` and ships no `@font-face`,
// so the Tauri window draws with whatever the machine has: on Windows that is
// Segoe UI, and the design it was written for is never seen. We bundle the two
// faces instead, and the comparison harness points the browser at the same
// files, so both windows draw the same shapes.
//
// Both are variable fonts: one file each, registered at the weights the
// stylesheet uses. SIL Open Font License 1.1, with the licence beside the file.

use std::sync::Arc;

use egui::epaint::text::VariationCoords;
use egui::{FontData, FontDefinitions, FontFamily};

/// Geist, Vercel's, the stylesheet's Latin face.
pub const GEIST: &[u8] = include_bytes!("../fonts/Geist-Variable.ttf");
/// Cairo, the stylesheet's Arabic face.
pub const CAIRO: &[u8] = include_bytes!("../fonts/Cairo-Variable.ttf");
/// Geist Mono, for `--font-mono`: the version line and code.
pub const GEIST_MONO: &[u8] = include_bytes!("../fonts/GeistMono-Variable.ttf");
/// Noto Emoji, for the emoji the reference puts in front of a few headings.
/// Neither Geist nor Cairo draws one, and a missing glyph paints as an empty
/// box, which is worse than the emoji being absent.
pub const NOTO_EMOJI: &[u8] = include_bytes!("../fonts/NotoEmoji-Regular.ttf");
/// egui's own emoji face, for the pictographs Noto Emoji leaves out.
pub const EMOJI_ICON: &[u8] = include_bytes!("../fonts/emoji-icon-font.ttf");

/// A variable face at one weight.
fn face(bytes: &'static [u8], weight: f32) -> Arc<FontData> {
    let mut data = FontData::from_static(bytes);
    data.tweak.coords = VariationCoords::new([(b"wght", weight)]);
    Arc::new(data)
}

/// The window's fonts: Geist for Latin, Cairo behind it for Arabic, in the
/// families fastframe's weights name, then whatever the system supplies.
pub fn definitions() -> FontDefinitions {
    // The emoji faces ride along in every family, right after the interface
    // faces and ahead of the system ones, which is what `companion` is for.
    let mut setup = fastframe_fonts::FontSetup::default()
        .companion("noto-emoji", Arc::new(FontData::from_static(NOTO_EMOJI)))
        .companion("emoji-icon", Arc::new(FontData::from_static(EMOJI_ICON)));
    let mut fonts = setup.definitions();

    for (key, weight) in [
        ("geist", 400.0),
        ("geist-medium", 500.0),
        ("geist-semibold", 600.0),
        ("geist-bold", 700.0),
    ] {
        fonts.font_data.insert(key.to_owned(), face(GEIST, weight));
    }
    for (key, weight) in [
        ("cairo", 400.0),
        ("cairo-semibold", 600.0),
        ("cairo-bold", 700.0),
    ] {
        fonts.font_data.insert(key.to_owned(), face(CAIRO, weight));
    }
    fonts
        .font_data
        .insert("geist-mono".to_owned(), face(GEIST_MONO, 400.0));

    let fallbacks = |fonts: &FontDefinitions, family: &FontFamily| -> Vec<String> {
        fonts.families.get(family).cloned().unwrap_or_default()
    };

    // Regular: Geist, then Cairo, then the face fastframe found and its
    // installed fallbacks.
    let proportional = FontFamily::Proportional;
    let mut list = vec!["geist".to_owned(), "cairo".to_owned()];
    list.extend(fallbacks(&fonts, &proportional));
    fonts.families.insert(proportional, list);

    // The named weight families fastframe's `Weight::family` asks for.
    for (name, latin, arabic) in [
        ("inter-medium", "geist-medium", "cairo-semibold"),
        ("inter-semibold", "geist-semibold", "cairo-semibold"),
        ("inter-bold", "geist-bold", "cairo-bold"),
    ] {
        let family = FontFamily::Name(name.into());
        let mut list = vec![latin.to_owned(), arabic.to_owned()];
        list.extend(fallbacks(&fonts, &family));
        fonts.families.insert(family, list);
    }

    let monospace = FontFamily::Monospace;
    let mut list = vec!["geist-mono".to_owned(), "cairo".to_owned()];
    list.extend(fallbacks(&fonts, &monospace));
    fonts.families.insert(monospace, list);

    fonts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bundled_files_are_fonts() {
        for (name, bytes) in [
            ("Geist", GEIST),
            ("Cairo", CAIRO),
            ("Geist Mono", GEIST_MONO),
        ] {
            assert!(
                bytes.len() > 50_000,
                "{name} is {} bytes, too small for a face",
                bytes.len()
            );
            assert_eq!(
                &bytes[..4],
                b"\x00\x01\x00\x00",
                "{name} is not a TrueType file"
            );
        }
    }

    /// Every family leads with the bundled faces, so no system face can draw
    /// the Latin or the Arabic the design asks for.
    #[test]
    fn the_bundled_faces_lead_every_family() {
        let fonts = definitions();
        for (family, lead) in [
            (FontFamily::Proportional, "geist"),
            (FontFamily::Name("inter-medium".into()), "geist-medium"),
            (FontFamily::Name("inter-semibold".into()), "geist-semibold"),
            (FontFamily::Name("inter-bold".into()), "geist-bold"),
            (FontFamily::Monospace, "geist-mono"),
        ] {
            let list = fonts.families.get(&family).expect("family is registered");
            assert_eq!(list.first().map(String::as_str), Some(lead));
            assert!(
                list.iter().any(|name| name.starts_with("cairo")),
                "{family:?} has no Arabic face behind its Latin one"
            );
        }
    }
}
