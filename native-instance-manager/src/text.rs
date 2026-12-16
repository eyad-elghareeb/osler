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
