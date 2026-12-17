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
