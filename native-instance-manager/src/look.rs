// look.rs — the look fastframe's components draw with, from the stylesheet.
//
// fastframe has its own type scale and radii; the Tauri window has the ones in
// `styles.css`. This module builds a `Look` from the stylesheet's numbers and
// installs it once, so a component that asks fastframe for its body style gets
// 14px on a 21px line, not fastframe's own scale.
//
// The line heights matter beyond looks: a label drawn at a line height shorter
// than the face's ascent and descent paints outside the rectangle it was
// given, which is how a card ends up with its last line on its own border.

use fastframe_ui::{Look, Shape, TypeScale, TypeStyle, Weight};

use crate::tokens::metrics;

/// One step of the scale, as the stylesheet writes it.
fn style(size: f32, weight: Weight, line_height: f32, tracking: f32) -> TypeStyle {
    TypeStyle {
        size,
        weight,
        line_height,
        tracking,
        uppercase: false,
    }
}

/// The type scale the admin window uses, read off `styles.css`:
///
/// - `body { font-size: 14px; line-height: 1.5 }`
/// - `.view-header h1 { font-size: 1.5rem; font-weight: 700; letter-spacing: -0.01em }`
/// - `.view-header .subtitle { font-size: 0.8125rem }`
/// - `.nav-item { font-size: 0.8125rem; font-weight: 500 }`
/// - `.brand-name { font-size: 0.875rem; font-weight: 600 }`, `.brand-text { line-height: 1.15 }`
/// - `.brand-tagline { font-size: 0.6875rem }`
pub fn type_scale() -> TypeScale {
    let base = metrics::BODY_SIZE;
    let line = |size: f32| size * metrics::BODY_LINE_HEIGHT;
    TypeScale {
        large_title: style(30.0, Weight::Bold, line(30.0), -0.3),
        title: style(24.0, Weight::Bold, line(24.0), -0.24),
        title2: style(18.0, Weight::SemiBold, line(18.0), -0.18),
        title3: style(16.0, Weight::SemiBold, line(16.0), -0.16),
        headline: style(base, Weight::SemiBold, line(base), 0.0),
        body: style(base, Weight::Regular, line(base), 0.0),
        callout: style(13.0, Weight::Medium, line(13.0), 0.0),
        subheadline: style(13.0, Weight::Regular, line(13.0), 0.0),
        caption: style(11.0, Weight::Regular, line(11.0), 0.0),
        section: style(11.0, Weight::SemiBold, line(11.0), 0.0),
    }
}

/// The stylesheet's radii on fastframe's shape.
pub fn shape() -> Shape {
    Shape {
        radius: metrics::RADIUS,
        radius_lg: metrics::RADIUS_LG,
        type_scale: type_scale(),
        ..Shape::default()
    }
}

/// Install the look. Called once, before the first frame.
pub fn install(ctx: &egui::Context) {
    // `egui_visuals(false)`: egui's own visuals are set by `Theme::apply`, from
    // the same palette, and the look should not overwrite them.
    fastframe_ui::set_look(ctx, Look::new("Osler", shape()).egui_visuals(false));
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The numbers the stylesheet sets, so a change here is a decision.
    #[test]
    fn the_scale_is_the_stylesheets() {
        let scale = type_scale();
        assert_eq!(scale.body.size, 14.0);
        assert_eq!(scale.body.line_height, 21.0);
        assert_eq!(scale.title.size, 24.0);
        assert_eq!(scale.title.weight, Weight::Bold);
        assert_eq!(scale.callout.size, 13.0);
        assert_eq!(scale.callout.weight, Weight::Medium);
        assert_eq!(scale.headline.size, 14.0);
        assert_eq!(scale.headline.weight, Weight::SemiBold);
        assert_eq!(scale.caption.size, 11.0);
        assert_eq!(scale.subheadline.size, 13.0);
    }

    /// A line is never shorter than the face's own ascent and descent, which is
    /// what keeps a label inside its rectangle.
    #[test]
    fn every_line_is_at_least_a_quarter_taller_than_its_text() {
        let scale = type_scale();
        for role in fastframe_ui::TextRole::ALL {
            let style = scale.get(role);
            assert!(
                style.line_height >= style.size * 1.25,
                "{role:?}: {} line on {} text",
                style.line_height,
                style.size
            );
        }
    }
}
