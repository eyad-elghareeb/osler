//! Text the app paints itself, in the right order.
//!
//! A galley from `layout_no_wrap` is laid out left to right in logical order,
//! which reads an Arabic sentence backwards: first word on the left. The
//! fork's reordering (`fastframe_ui::bidi::reorder`) moves each row's runs into
//! visual order, and every component label already goes through it. Anything
//! painted from a raw galley has to do the same, or it is the one line on the
//! screen that reads the wrong way round.

use std::sync::Arc;

/// Lay out one line of text and put it in visual order for its language.
pub fn galley(
    ui: &egui::Ui,
    text: impl Into<String>,
    font: egui::FontId,
    color: egui::Color32,
) -> Arc<egui::Galley> {
    fastframe_ui::bidi::reorder(ui.painter().layout_no_wrap(text.into(), font, color))
}

/// Lay out text inside a width, so a sentence wraps instead of running off the
/// edge, and put every row in visual order the same way `galley` does.
pub fn galley_wrapped(
    ui: &egui::Ui,
    text: impl Into<String>,
    font: egui::FontId,
    color: egui::Color32,
    wrap_width: f32,
) -> Arc<egui::Galley> {
    fastframe_ui::bidi::reorder(ui.painter().layout(text.into(), font, color, wrap_width))
}

/// An identifier painted as one left-to-right run.
///
/// `galley` applies the bidi algorithm to the whole string, which is right for a
/// sentence and wrong for a token: underscores are neutral, so
/// `0023_account_deletion_outcome.sql` inside an Arabic line gets broken into
/// pieces at each one and those pieces are laid out in right-to-left order,
/// drawing as `account_deletion_outcome.sql_0023`. A file name, a hash, a bundle
/// id or a worker name has no direction of its own, so it is laid out once, left
/// to right, and placed in the line as a single run.
pub fn galley_ltr(
    ui: &egui::Ui,
    text: impl Into<String>,
    font: egui::FontId,
    color: egui::Color32,
) -> Arc<egui::Galley> {
    ui.painter().layout_no_wrap(text.into(), font, color)
}

/// The same thing as a widget: a label that always reads left to right, whatever
/// the line around it is doing.
pub fn label_ltr(ui: &mut egui::Ui, text: impl Into<String>, size: f32, color: egui::Color32) {
    let galley = galley_ltr(ui, text, egui::FontId::proportional(size), color);
    let (rect, _) = ui.allocate_exact_size(galley.size(), egui::Sense::hover());
    ui.painter().galley(rect.min, galley, color);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A context with the app's own font chain, so the test lays text out with
    /// the faces the window draws with rather than a default that may lack
    /// Arabic.
    fn ctx() -> egui::Context {
        let ctx = egui::Context::default();
        ctx.set_fonts(crate::fonts::definitions());
        ctx
    }

    /// Each drawn row of a wrapped paragraph, as the byte offset in the source
    /// text of the word a reader meets first on that row.
    ///
    /// A row in visual order has its first word on the right, so the offset
    /// comes from the rightmost glyph's cluster. This is what a wrong row order
    /// looks like from the outside: the offsets come back out of sequence, and
    /// no amount of reading one row on its own shows it.
    fn first_word_offsets(ctx: &egui::Context, text: &str, width: f32) -> Vec<usize> {
        let font = egui::FontId::proportional(13.0);
        let galley = fastframe_ui::bidi::reorder(
            ctx.fonts_mut(|fonts| fonts.layout(text.to_owned(), font, egui::Color32::WHITE, width)),
        );
        assert!(galley.rows.len() > 1, "the sample has to wrap to test a wrap");
        // Which edge a row starts on is the paragraph's direction, not a
        // guess: Arabic starts on the right, English on the left.
        let rtl = fastframe_ui::bidi::message_rtl(text);
        galley
            .rows
            .iter()
            .map(|row| {
                let edge = |a: &&egui::epaint::text::Glyph, b: &&egui::epaint::text::Glyph| {
                    if rtl {
                        a.pos.x.partial_cmp(&b.pos.x).unwrap()
                    } else {
                        b.pos.x.partial_cmp(&a.pos.x).unwrap()
                    }
                };
                row.glyphs
                    .iter()
                    .filter(|g| g.pos.x.is_finite())
                    .max_by(edge)
                    .map(|g| g.cluster as usize)
                    .unwrap_or(usize::MAX)
            })
            .collect()
    }

    /// The words a reader meets, row by row, in the order the rows are drawn.
    fn reading_order(text: &str, offsets: &[usize]) -> Vec<String> {
        offsets
            .iter()
            .map(|&at| {
                text[at.min(text.len())..]
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .to_string()
            })
            .collect()
    }

    /// A wrapped Arabic paragraph keeps its sentences in the order it was
    /// written: the rows are drawn top to bottom in reading order, and each
    /// row's first word comes after the row above it in the source.
    #[test]
    fn a_wrapped_arabic_paragraph_is_drawn_in_reading_order() {
        let ctx = ctx();
        let text = "تأكد من إمكانية الوصول إلى الخادم الخلفي قبل تغيير خدماته، ثم اقرأ ما يقوله \
                    الـ Worker عن كل تبعية على حدة حتى تعرف أي واحدة تحتاج إصلاحًا أولًا.";
        let offsets = first_word_offsets(&ctx, text, 240.0);
        for pair in offsets.windows(2) {
            assert!(
                pair[0] < pair[1],
                "rows out of reading order: {:?} in {:?}",
                offsets,
                text
            );
        }
        // The first row starts the paragraph, not the middle of it.
        assert_eq!(offsets[0], 0, "the first drawn row does not start the text");
    }

    /// The same paragraph in English, so the guard covers the other direction.
    #[test]
    fn a_wrapped_latin_paragraph_is_drawn_in_reading_order() {
        let ctx = ctx();
        let text = "Confirm the backend is reachable before changing its services, then read what \
                    the Worker says about each dependency so you know which one to fix first.";
        let offsets = first_word_offsets(&ctx, text, 240.0);
        for pair in offsets.windows(2) {
            assert!(pair[0] < pair[1], "rows out of reading order: {offsets:?}");
        }
        assert_eq!(offsets[0], 0);
        let words = reading_order(text, &offsets);
        assert_eq!(words[0], "Confirm");
    }

    /// And the string the Cloud services screen actually draws, at the width the
    /// card gives it, so the screen's own paragraph is covered rather than a
    /// sample written for the test.
    #[test]
    fn the_cloud_health_description_reads_in_order() {
        let ctx = ctx();
        for lang in [crate::i18n::Lang::En, crate::i18n::Lang::Ar] {
            let text = crate::i18n::t(lang, "services.health.desc");
            let offsets = first_word_offsets(&ctx, text, 220.0);
            for pair in offsets.windows(2) {
                assert!(
                    pair[0] < pair[1],
                    "{lang:?} rows out of reading order: {offsets:?} in {text:?}"
                );
            }
            assert_eq!(offsets[0], 0, "{lang:?} does not start at the first word");
        }
    }
}
