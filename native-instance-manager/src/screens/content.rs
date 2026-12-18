// screens/content.rs — what content this instance holds, and what is wrong.
//
// Read-only, and the screen says so: it walks `public/osler-content`, reads each
// type's manifest and reports the packs, their counts, their tags and the real
// problems. Nothing here writes, and no button on the page can.
//
// The numbers come from `osler_core::content::report`, which is the same report
// the Tauri view shows, so the two apps cannot disagree about what is on a site.
//
// The "check a file before you import it" card is here too: it picks a JSON
// file, runs `osler_core::content_check` over it, and says what an import would
// create and what is wrong with the file. Nothing on that path writes.

use std::sync::{mpsc, Arc};

use egui::{Sense, Vec2};
use fastframe_ui::{Label, TextRole};
use serde_json::Value;

use crate::i18n::{self, Lang};
use crate::screens::row_ui;
use crate::theme::Theme;
use crate::tokens::metrics;
use osler_core::content;
use osler_core::content_check;

/// The vertical rhythm, on the same 8pt grid as the Instances screen.
mod rhythm {
    pub const HEADER_TO_TOOLBAR: f32 = 20.0;
    pub const TOOLBAR_TO_NOTE: f32 = 12.0;
    pub const NOTE_TO_SUMMARY: f32 = 16.0;
    pub const SUMMARY_TO_PROBLEMS: f32 = 12.0;
    pub const PROBLEMS_TO_TYPES: f32 = 20.0;
    pub const TYPE_HEAD_TO_GRID: f32 = 8.0;
    pub const CARD_GAP: f32 = 12.0;
    pub const TYPE_GAP: f32 = 24.0;
}

#[derive(Default)]
pub struct Content {
    report: Option<Value>,
    search: String,
    error: Option<String>,
    loaded: bool,
    /// The file check, on its own thread: reading and validating a file must not
    /// stall the frame loop.
    checking: Option<mpsc::Receiver<CheckOutcome>>,
    check: Option<CheckOutcome>,
    /// A render hook, like `OSLER_CONTENT_CHECK_PATH`'s siblings: run the check
    /// at boot so a screenshot can show its answer without a click.
    booted_check: bool,
}

/// What the file check found, or why it could not say.
pub enum CheckOutcome {
    /// The validator's answer: what the import would create, and every problem.
    Report(content_check::Report),
    /// The file is not JSON at all.
    NotJson,
    /// The picker or the read failed, with the message to show.
    Failed(String),
}

impl Content {
    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<osler_core::Ctx>) {
        if !self.loaded {
            self.load(&ctx, lang);
        }
        let rtl = lang.rtl();
        ui.with_layout(crate::screens::column(lang), |ui| {
            self.header(ui, lang, theme, rtl);
            ui.add_space(rhythm::HEADER_TO_TOOLBAR);
            let mut refresh = false;
            row_ui(ui, lang, 30.0, |ui| {
                // `.input` is 8/12 padding on --surface-2 with a strong border,
                // 13px text; the search box is `flex: 1 1 260px; max-width: 360px`.
                let width = 360.0_f32.min(ui.available_width() - 140.0).max(160.0);
                egui::Frame::NONE
                    .fill(theme.palette().surface_2)
                    .stroke(egui::Stroke::new(1.0, theme.palette().border_strong))
                    .corner_radius(metrics::RADIUS)
                    .inner_margin(egui::Margin::symmetric(12, 6))
                    .show(ui, |ui| {
                        ui.add_sized(
                            [width - 26.0, 18.0],
                            egui::TextEdit::singleline(&mut self.search)
                                .hint_text(i18n::t(lang, "content.searchPlaceholder"))
                                .frame(egui::Frame::NONE)
                                .text_color(theme.text())
                                .font(egui::FontId::proportional(13.0)),
                        );
                    });
                ui.add_space(8.0);
                if button_for(ui, theme, i18n::t(lang, "content.refresh")) {
                    refresh = true;
                }
            });
            if refresh {
                self.load(&ctx, lang);
            }

            ui.add_space(rhythm::TOOLBAR_TO_NOTE);
            // The two words this page uses that nothing else on it explains.
            // `.maxWidth: 46rem` in the page, which is 736px at a 16px root.
            egui::Frame::NONE.show(ui, |ui| {
                ui.set_width(736.0_f32.min(ui.available_width()));
                ui.with_layout(crate::screens::column(lang), |ui| {
                    ui.add(
                        Label::new(i18n::t(lang, "term.uid"))
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                    ui.add_space(4.0);
                    ui.add(
                        Label::new(i18n::t(lang, "term.manifest"))
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                });
            });

            ui.add_space(rhythm::NOTE_TO_SUMMARY);
            self.check_card(ui, lang, theme, &ctx);
            ui.add_space(rhythm::NOTE_TO_SUMMARY);
            let Some(report) = self.report.clone() else {
                if let Some(error) = &self.error {
                    ui.add(Label::new(error.clone()).color(theme.danger()));
                } else {
                    ui.add(
                        Label::new(i18n::t(lang, "content.loading"))
                            .font(TextRole::Subheadline)
                            .color(theme.muted()),
                    );
                }
                return;
            };

            let packs = report.get("packs").and_then(Value::as_u64).unwrap_or(0);
            let items = report.get("items").and_then(Value::as_u64).unwrap_or(0);
            let types = report
                .get("types")
                .and_then(Value::as_array)
                .map(|types| {
                    types
                        .iter()
                        .filter(|t| t.get("present").and_then(Value::as_bool) == Some(true))
                        .count()
                })
                .unwrap_or(0);
            ui.add(
                Label::new(i18n::t_args(
                    lang,
                    "content.summary",
                    // The sentence carries its own nouns ("{packs} packs"), so the
                    // slots take the numbers. Passing a counted noun here produced
                    // "0 packs packs".
                    &[
                        ("packs", &packs.to_string()),
                        ("items", &items.to_string()),
                        ("types", &types.to_string()),
                    ],
                ))
                .font(TextRole::Subheadline)
                .color(theme.muted()),
            );

            ui.add_space(rhythm::SUMMARY_TO_PROBLEMS);
            self.problems(ui, lang, theme, rtl, &report);

            ui.add_space(rhythm::PROBLEMS_TO_TYPES);
            self.types(ui, lang, theme, rtl, &report);
        });
    }

    fn load(&mut self, ctx: &osler_core::Ctx, lang: Lang) {
        self.loaded = true;
        match ctx.root() {
            Some(root) => {
                self.report = Some(content::report(&root));
                self.error = None;
            }
            None => {
                self.report = None;
                self.error = Some(i18n::t(lang, "project.notPicked").to_string());
            }
        }
    }

    /// `.card`: "Check a file before importing anything from it". It reads a
    /// file and says what an import would create; it writes nothing, and there is
    /// no button here that does.
    fn check_card(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: &Arc<osler_core::Ctx>) {
        self.poll_check();
        if !self.booted_check
            && std::env::var_os("OSLER_CONTENT_CHECK_PATH").is_some()
            && self.check.is_none()
            && self.checking.is_none()
        {
            self.booted_check = true;
            self.start_check(ctx, lang);
        }
        let palette = theme.palette();
        let mut pick = false;
        let width = ui.available_width();
        egui::Frame::NONE
            .fill(theme.surface())
            .stroke(egui::Stroke::new(1.0, theme.border()))
            .corner_radius(metrics::RADIUS_LG)
            .inner_margin(egui::Margin::symmetric(20, 20))
            .show(ui, |ui| {
                ui.set_width((width - 42.0).max(220.0));
                ui.with_layout(crate::screens::column(lang), |ui| {
                    ui.add(
                        Label::new(i18n::t(lang, "content.check.title"))
                            .text_size(16.0)
                            .color(theme.text()),
                    );
                    ui.add_space(3.0);
                    ui.add(
                        Label::new(i18n::t(lang, "content.check.technical"))
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                    ui.add_space(10.0);
                    ui.add(
                        Label::new(i18n::t(lang, "content.check.desc"))
                            .text_size(13.0)
                            .color(theme.muted()),
                    );
                    ui.add_space(12.0);
                    if button_for(ui, theme, i18n::t(lang, "content.check.choose")) {
                        pick = true;
                    }
                    if let Some(outcome) = &self.check {
                        ui.add_space(12.0);
                        check_lines(ui, lang, theme, outcome);
                    }
                });
            });
        if pick {
            self.start_check(ctx, lang);
        }
        let _ = palette;
    }

    fn poll_check(&mut self) {
        let Some(rx) = self.checking.take() else { return };
        match rx.try_recv() {
            Ok(outcome) => self.check = Some(outcome),
            Err(mpsc::TryRecvError::Empty) => self.checking = Some(rx),
            Err(mpsc::TryRecvError::Disconnected) => {}
        }
    }

    fn start_check(&mut self, ctx: &Arc<osler_core::Ctx>, lang: Lang) {
        // A render has no dialog to answer, so a path in the environment stands
        // in for the one the person would pick.
        let existing: Vec<String> = self
            .report
            .as_ref()
            .and_then(|report| report.get("types"))
            .and_then(Value::as_array)
            .map(|types| {
                types
                    .iter()
                    .filter_map(|kind| kind.get("packs").and_then(Value::as_array))
                    .flatten()
                    .filter_map(|pack| pack.get("uid").and_then(Value::as_str).map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let (tx, rx) = mpsc::channel();
        self.checking = Some(rx);
        let title = i18n::t(lang, "content.check.choose").to_string();
        let _ = ctx;
        std::thread::spawn(move || {
            let path = match std::env::var_os("OSLER_CONTENT_CHECK_PATH") {
                Some(path) => Some(std::path::PathBuf::from(path)),
                None => rfd::FileDialog::new()
                    .set_title(title)
                    .add_filter("JSON", &["json"])
                    .pick_file(),
            };
            let Some(path) = path else { return };
            let outcome = match std::fs::read_to_string(&path) {
                Ok(text) => match serde_json::from_str::<Value>(&text) {
                    Ok(payload) => CheckOutcome::Report(content_check::validate(&payload, &existing)),
                    Err(_) => CheckOutcome::NotJson,
                },
                Err(error) => CheckOutcome::Failed(error.to_string()),
            };
            let _ = tx.send(outcome);
        });
    }

    fn header(&self, ui: &mut egui::Ui, lang: Lang, theme: Theme, rtl: bool) {
        // `.view-header h1`: 24px bold, drawn from an explicit font so the size
        // that reaches the pixels is the size declared here. Same numbers as the
        // Instances title, because it is the same rule in the stylesheet.
        row_ui(ui, lang, 30.0, |ui| {
            let (icon_rect, _) = ui.allocate_exact_size(Vec2::splat(20.0), Sense::hover());
            crate::icons::paint(ui, "content", icon_rect.center(), 20.0, theme.text());
            ui.add_space(2.0);
            let (text_rect, _) =
                ui.allocate_exact_size(Vec2::new(ui.available_width(), 30.0), Sense::hover());
            let galley = crate::text::galley(ui, 
                i18n::t(lang, "content.title").to_string(),
                egui::FontId::new(23.0, egui::FontFamily::Proportional),
                theme.text(),
            );
            let x = if rtl {
                text_rect.max.x - galley.size().x
            } else {
                text_rect.min.x
            };
            ui.painter().galley(
                egui::pos2(x, text_rect.center().y - galley.size().y / 2.0),
                galley,
                theme.text(),
            );
        });
        ui.add_space(4.0);
        let (line, _) = ui.allocate_exact_size(
            Vec2::new(ui.available_width(), 20.0),
            Sense::hover(),
        );
        let galley = crate::text::galley(ui, 
            i18n::t(lang, "content.subtitle").to_string(),
            egui::FontId::new(metrics::BODY_SIZE, egui::FontFamily::Proportional),
            theme.muted(),
        );
        let x = if rtl {
            line.max.x - galley.size().x
        } else {
            line.min.x
        };
        ui.painter().galley(
            egui::pos2(x, line.center().y - galley.size().y / 2.0),
            galley,
            theme.muted(),
        );
    }

    fn problems(&self, ui: &mut egui::Ui, lang: Lang, theme: Theme, rtl: bool, report: &Value) {
        let problems = report
            .get("problems")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let border = if problems.is_empty() {
            theme.border()
        } else {
            theme.warning()
        };
        egui::Frame::NONE
            .fill(theme.surface())
            .stroke(egui::Stroke::new(1.0, border))
            .corner_radius(metrics::RADIUS)
            .inner_margin(egui::Margin::symmetric(16, 14))
            .show(ui, |ui| {
                ui.set_width(ui.available_width() - 2.0);
                ui.with_layout(crate::screens::column(lang), |ui| {
                    let head = if problems.is_empty() {
                        i18n::t(lang, "content.noProblems").to_string()
                    } else {
                        i18n::t_args(
                            lang,
                            "content.problemCount",
                            &[(
                                "count",
                                &i18n::count(lang, problems.len() as u64, "content.noun.matter"),
                            )],
                        )
                    };
                    ui.add(Label::new(head).font(TextRole::Headline));
                    for problem in &problems {
                        let kind = problem.get("kind").and_then(Value::as_str).unwrap_or("");
                        let key = match kind {
                            "bad-manifest" => "content.problem.badManifest",
                            "missing-pack" => "content.problem.missingPack",
                            "missing-file" => "content.problem.missingFile",
                            "empty-pack" => "content.problem.emptyPack",
                            "duplicate-uid" => "content.problem.duplicateUid",
                            other => other,
                        };
                        ui.add_space(6.0);
                        ui.add(Label::new(i18n::t(lang, key)).font(TextRole::Body));
                        let where_ = problem.get("where").and_then(Value::as_str).unwrap_or("");
                        ui.add(
                            Label::new(where_.to_string())
                                .font(TextRole::Subheadline)
                                .color(theme.muted()),
                        );
                        let detail = problem
                            .get("detail")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .or_else(|| {
                                problem.get("count").and_then(Value::as_u64).map(|count| {
                                    i18n::t_args(
                                        lang,
                                        "content.problem.duplicateDetail",
                                        &[("count", &count.to_string())],
                                    )
                                })
                            })
                            .unwrap_or_default();
                        if !detail.is_empty() {
                            ui.add(
                                Label::new(detail)
                                    .font(TextRole::Subheadline)
                                    .color(theme.muted()),
                            );
                        }
                    }
                });
            });
        let _ = rtl;
    }

    fn types(&self, ui: &mut egui::Ui, lang: Lang, theme: Theme, rtl: bool, report: &Value) {
        let needle = self.search.trim().to_lowercase();
        let column_w = ui.max_rect().width();
        let all = report
            .get("types")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut shown = 0usize;

        for kind in &all {
            let name = kind.get("type").and_then(Value::as_str).unwrap_or("");
            let present = kind.get("present").and_then(Value::as_bool).unwrap_or(false);
            let label = type_label(name);
            if !present {
                if !needle.is_empty() {
                    continue;
                }
                ui.add_space(8.0);
                egui::Frame::NONE
                    .fill(theme.surface())
                    .stroke(egui::Stroke::new(1.0, theme.border()))
                    .corner_radius(metrics::RADIUS)
                    .inner_margin(egui::Margin::symmetric(16, 12))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width() - 2.0);
                        ui.with_layout(crate::screens::column(lang), |ui| {
                            ui.add(Label::new(label).font(TextRole::Headline));
                            ui.add(
                                Label::new(i18n::t(lang, "content.notPresent"))
                                    .font(TextRole::Subheadline)
                                    .color(theme.muted()),
                            );
                        });
                    });
                continue;
            }
            let packs = kind
                .get("packs")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let matching: Vec<Value> = packs
                .iter()
                .filter(|pack| {
                    if needle.is_empty() {
                        return true;
                    }
                    let title = pack.get("title").and_then(Value::as_str).unwrap_or("");
                    let uid = pack.get("uid").and_then(Value::as_str).unwrap_or("");
                    let tags = pack
                        .get("tags")
                        .and_then(Value::as_array)
                        .map(|tags| {
                            tags.iter()
                                .filter_map(Value::as_str)
                                .collect::<Vec<_>>()
                                .join(" ")
                        })
                        .unwrap_or_default();
                    format!("{title} {uid} {tags}").to_lowercase().contains(&needle)
                })
                .cloned()
                .collect();
            if matching.is_empty() && !needle.is_empty() {
                continue;
            }
            shown += matching.len();

            ui.add_space(8.0);
            row_ui(ui, lang, 22.0, |ui| {
                ui.add(Label::new(label).font(TextRole::Headline));
                ui.add_space(8.0);
                ui.add(
                    Label::new(i18n::t_args(
                        lang,
                        "content.typeTotals",
                        // The page passes numbers here too: its sentence supplies
                        // the nouns, so a counted noun would double them.
                        &[
                            ("packs", &packs.len().to_string()),
                            (
                                "items",
                                &kind.get("items").and_then(Value::as_u64).unwrap_or(0).to_string(),
                            ),
                        ],
                    ))
                    .font(TextRole::Subheadline)
                    .color(theme.muted()),
                );
            });
            ui.add_space(rhythm::TYPE_HEAD_TO_GRID);

            // `.grid.grid-2`: two cards to a row, the first at the start edge of
            // the language, which is the right in Arabic. The rects are computed
            // from the column's own width and allocated whole, because a row that
            // is laid out by egui hands the next row a narrower width.
            let card_w = ((column_w - rhythm::CARD_GAP) / 2.0).floor();
            let mut index = 0usize;
            while index < matching.len() {
                let first = &matching[index];
                let second = matching.get(index + 1);
                let h = card_height(first).max(second.map(card_height).unwrap_or(0.0));
                let (row_rect, _) =
                    ui.allocate_exact_size(Vec2::new(column_w, h), Sense::hover());
                let row_top = row_rect.min.y;
                // The card is drawn one gap shorter than the row it occupies, so
                // the gap is always visible even when the row's advance and the
                // card's height disagree by a pixel or two.
                let card_h = h - rhythm::CARD_GAP;
                let (first_x, second_x) = if rtl {
                    (row_rect.max.x - card_w, row_rect.min.x)
                } else {
                    (row_rect.min.x, row_rect.max.x - card_w)
                };
                card(
                    ui,
                    lang,
                    theme,
                    name,
                    first,
                    egui::Rect::from_min_size(
                        egui::pos2(first_x, row_rect.min.y),
                        Vec2::new(card_w, card_h),
                    ),
                );
                if let Some(second) = second {
                    card(
                        ui,
                        lang,
                        theme,
                        name,
                        second,
                        egui::Rect::from_min_size(
                            egui::pos2(second_x, row_rect.min.y),
                            Vec2::new(card_w, card_h),
                        ),
                    );
                }
                // This column advances by the content it laid out rather than
                // by the row it was given, so a row that carries tags ended up
                // shorter than its card and the next row painted over the tag
                // line. Top the cursor up to the row's own height.
                let after = ui.cursor().min.y;
                let want = row_top + h;
                if after < want {
                    ui.add_space(want - after);
                }
                index += 2;
            }
            ui.add_space(rhythm::TYPE_GAP);
        }

        if !needle.is_empty() && shown == 0 {
            ui.add(
                Label::new(i18n::t_args(
                    lang,
                    "content.noMatch",
                    &[("query", self.search.trim())],
                ))
                .font(TextRole::Body)
                .color(theme.muted()),
            );
        }
        let _ = rtl;
    }
}

fn card_height(pack: &Value) -> f32 {
    // Measured from the rendered screen: title, path and count come to 78 from
    // the card's top edge, and 12 of bottom padding makes a card without tags
    // 90 tall. The tag line is 21 tall plus the 2 the other lines get between
    // them, so a card that carries tags is 113. Anything else the card may
    // carry adds the same 23.
    let mut height = 90.0;
    if pack
        .get("tags")
        .and_then(Value::as_array)
        .map(|tags| !tags.is_empty())
        .unwrap_or(false)
    {
        height += 23.0;
    }
    if pack
        .get("missing")
        .and_then(Value::as_array)
        .map(|missing| !missing.is_empty())
        .unwrap_or(false)
    {
        height += 23.0;
    }
    if pack.get("modified").and_then(Value::as_u64).unwrap_or(0) > 0 {
        height += 23.0;
    }
    height
}

fn card(ui: &mut egui::Ui, lang: Lang, theme: Theme, kind: &str, pack: &Value, rect: egui::Rect) {
    ui.painter().rect(
        rect,
        metrics::RADIUS,
        theme.surface(),
        egui::Stroke::new(1.0, theme.border()),
        egui::StrokeKind::Inside,
    );
    let inner = rect.shrink2(Vec2::new(14.0, 12.0));
    ui.scope_builder(egui::UiBuilder::new().max_rect(inner), |ui| {
        ui.with_layout(crate::screens::column(lang), |ui| {
            ui.set_max_width(inner.width());
            ui.spacing_mut().item_spacing.y = 2.0;
            let title = pack
                .get("title")
                .and_then(Value::as_str)
                .filter(|t| !t.is_empty())
                .or_else(|| pack.get("uid").and_then(Value::as_str))
                .unwrap_or("");
            ui.add(
                Label::new(title.to_string())
                    .font(TextRole::Headline)
                    .max_lines(1),
            );
            ui.add(
                Label::new(pack.get("path").and_then(Value::as_str).unwrap_or("").to_string())
                    .font(TextRole::Subheadline)
                    .color(theme.muted())
                    .max_lines(1),
            );
            let count = pack.get("count").and_then(Value::as_u64).unwrap_or(0);
            ui.add(Label::new(count_line(lang, kind, count)).font(TextRole::Body));
            let tags: Vec<&str> = pack
                .get("tags")
                .and_then(Value::as_array)
                .map(|tags| tags.iter().filter_map(Value::as_str).take(8).collect())
                .unwrap_or_default();
            if !tags.is_empty() {
                // One Label, added straight into the card's column: the row
                // layouts and hand-placed galleys both painted the Arabic tags
                // as nothing, while a Label in this column paints them.
                // The tags are Latin terms in manifest order, and a reader of
                // Latin reads them left to right. One first-strong isolate
                // around the whole joined line keeps it that way inside the
                // Arabic paragraph: the isolate is one unit, placed at the
                // card's edge, and its contents stay in source order.
                let text = if lang.rtl() {
                    format!("\u{2068}{}\u{2069}", tags.join(" \u{00B7} "))
                } else {
                    tags.join(" \u{00B7} ")
                };
                ui.add(
                    Label::new(text)
                        .font(TextRole::Body)
                        .color(theme.muted())
                        .max_lines(1),
                );
            }
            let missing = pack
                .get("missing")
                .and_then(Value::as_array)
                .map(|missing| {
                    missing
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            if !missing.is_empty() {
                ui.add(
                    Label::new(i18n::t_args(lang, "content.missing", &[("files", &missing)]))
                        .font(TextRole::Subheadline)
                        .color(theme.warning())
                        .max_lines(1)
                        .align(if lang.rtl() {
                            egui::Align::Max
                        } else {
                            egui::Align::Min
                        }),
                );
            }
        });
    });
}

/// The site's own words for its content types stay as they are: Quiz, Bank,
/// Flashcards, OSCE are the labels he uses for them.
fn type_label(kind: &str) -> String {
    match kind {
        "qbank" => "QBank".to_string(),
        "flashcard" => "Flashcards".to_string(),
        "osce" => "OSCE".to_string(),
        "videos" => "Videos".to_string(),
        "library" => "Library".to_string(),
        other => {
            let mut chars = other.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        }
    }
}

fn count_line(lang: Lang, kind: &str, count: u64) -> String {
    let noun = match kind {
        "qbank" => "content.noun.question",
        "flashcard" => "content.noun.card",
        "osce" => "content.noun.station",
        "videos" => "content.noun.video",
        _ => "content.noun.item",
    };
    i18n::count(lang, count, noun)
}

/// `.btn.btn-sm`: 5/10 padding, 12px, --surface-2 with a strong border.
/// `.btn.btn-primary`: 13px text, 8/14 padding, the primary fill and its
/// foreground, brightening toward white on hover the way the stylesheet's
/// `color-mix(primary 85%, white)` does.
pub(crate) fn primary_button_for(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    let palette = theme.palette();
    let galley = crate::text::galley(ui, 
        label.to_string(),
        egui::FontId::proportional(13.0),
        palette.primary_foreground,
    );
    let size = Vec2::new(galley.size().x + 28.0, galley.size().y + 16.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::click());
    let fill = if response.hovered() {
        lighten(palette.primary, 0.15)
    } else {
        palette.primary
    };
    ui.painter().rect(
        rect,
        metrics::RADIUS,
        fill,
        egui::Stroke::new(1.0, fill),
        egui::StrokeKind::Inside,
    );
    ui.painter().galley(
        rect.center() - galley.size() / 2.0,
        galley,
        palette.primary_foreground,
    );
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        eprintln!(
            "OSLER_RECT primary label={label:?} px={:.0},{:.0} ppp={ppp}",
            rect.center().x * ppp,
            rect.center().y * ppp,
        );
    }
    response.clicked()
}

/// `.btn.btn-sm.btn-primary`: the same fill as the primary button at the row's
/// own size, 12px text with 5/10 padding.
pub(crate) fn primary_button_small_for(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    let palette = theme.palette();
    let galley = crate::text::galley(ui, 
        label.to_string(),
        egui::FontId::proportional(12.0),
        palette.primary_foreground,
    );
    let size = Vec2::new(galley.size().x + 20.0, galley.size().y + 10.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::click());
    let fill = if response.hovered() {
        lighten(palette.primary, 0.15)
    } else {
        palette.primary
    };
    ui.painter().rect(
        rect,
        metrics::RADIUS_SM,
        fill,
        egui::Stroke::new(1.0, fill),
        egui::StrokeKind::Inside,
    );
    ui.painter().galley(
        rect.center() - galley.size() / 2.0,
        galley,
        palette.primary_foreground,
    );
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        let center = rect.center();
        eprintln!(
            "OSLER_RECT button label={label:?} px={:.0},{:.0} ppp={ppp}",
            center.x * ppp,
            center.y * ppp,
        );
    }
    response.clicked()
}

fn lighten(color: egui::Color32, amount: f32) -> egui::Color32 {
    let mix = |channel: u8| (channel as f32 + (255.0 - channel as f32) * amount) as u8;
    egui::Color32::from_rgb(mix(color.r()), mix(color.g()), mix(color.b()))
}

pub(crate) fn button_for(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    let palette = theme.palette();
    let galley = crate::text::galley(ui, 
        label.to_string(),
        egui::FontId::proportional(12.0),
        theme.text(),
    );
    let size = Vec2::new(galley.size().x + 20.0, galley.size().y + 10.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::click());
    let fill = if response.hovered() {
        palette.surface_3
    } else {
        palette.surface_2
    };
    ui.painter().rect(
        rect,
        metrics::RADIUS_SM,
        fill,
        egui::Stroke::new(1.0, palette.border_strong),
        egui::StrokeKind::Inside,
    );
    ui.painter().galley(
        rect.center() - galley.size() / 2.0,
        galley,
        theme.text(),
    );
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        eprintln!(
            "OSLER_RECT secondary label={label:?} px={:.0},{:.0} ppp={ppp}",
            rect.center().x * ppp,
            rect.center().y * ppp,
        );
    }
    response.clicked()
}

/// One line per problem code, in the page's own order of words.
fn check_label(code: &str) -> &'static str {
    match code {
        "not-a-pack" => "content.check.notAPack",
        "empty-file" => "content.check.emptyFile",
        "too-many-packs" => "content.check.tooManyPacks",
        "pack-not-an-object" => "content.check.packNotObject",
        "uid-missing" => "content.check.uidMissing",
        "uid-shape" => "content.check.uidShape",
        "uid-twice-in-file" => "content.check.uidTwice",
        "uid-already-on-site" => "content.check.uidOnSite",
        "title-missing" => "content.check.titleMissing",
        "type-missing" => "content.check.typeMissing",
        "type-unknown" => "content.check.typeUnknown",
        "items-missing" => "content.check.itemsMissing",
        "items-empty" => "content.check.itemsEmpty",
        "items-too-many" => "content.check.itemsTooMany",
        _ => "",
    }
}

fn check_lines(ui: &mut egui::Ui, lang: Lang, theme: Theme, outcome: &CheckOutcome) {
    let palette = theme.palette();
    match outcome {
        CheckOutcome::Failed(message) => {
            ui.add(
                Label::new(i18n::t_args(lang, "content.check.openFailed", &[("msg", message)]))
                    .text_size(13.0)
                    .color(palette.danger),
            );
        }
        CheckOutcome::NotJson => {
            ui.add(
                Label::new(i18n::t(lang, "content.check.notJson"))
                    .text_size(13.0)
                    .color(palette.danger),
            );
        }
        CheckOutcome::Report(report) => {
            let headline = if report.ok {
                i18n::t_args(
                    lang,
                    "content.check.wouldCreate",
                    &[
                        ("packs", &report.total_packs.to_string()),
                        ("items", &report.total_items.to_string()),
                    ],
                )
            } else {
                i18n::t_args(
                    lang,
                    "content.check.cannot",
                    &[("n", &report.problems.len().to_string())],
                )
            };
            ui.add(
                Label::new(headline)
                    .font(TextRole::Subheadline)
                    .color(theme.text()),
            );
            for pack in &report.packs {
                ui.add_space(4.0);
                ui.add(
                    Label::new(format!("{} · {} · {}", pack.path, pack.title, pack.items))
                        .text_size(12.0)
                        .color(theme.muted()),
                );
            }
            for problem in &report.problems {
                ui.add_space(4.0);
                let key = check_label(problem.code);
                let label = if key.is_empty() {
                    problem.code.to_string()
                } else {
                    i18n::t(lang, key).to_string()
                };
                let line = if problem.detail.is_empty() {
                    label
                } else {
                    format!("{label}: {}", problem.detail)
                };
                ui.add(Label::new(line).text_size(12.0).color(palette.danger));
            }
            ui.add_space(8.0);
            ui.add(
                Label::new(i18n::t(lang, "content.check.nothingWritten"))
                    .text_size(12.0)
                    .color(theme.muted()),
            );
        }
    }
}
