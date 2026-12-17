// screens/migrations.rs — Database migrations, with a backup in front of them.
//
// The reference gives every database the Worker declares its own card: what is
// still pending, when it was last backed up, and one button that applies. The
// apply button stays unavailable until a usable backup exists, because a
// migration that goes wrong cannot be fixed by deploying again.
//
// Local targets and Wrangler status are shared with Tauri through osler-core.
// Backup, apply and restore are still not wired here; see NOT-WIRED.md.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc};

use osler_core::d1::{MigrationStatus, StatusError};

use egui::{Sense, Vec2};
use fastframe_ui::{Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::{column, row_ui};
use crate::theme::Theme;
use crate::tokens::metrics;
use osler_core::Ctx;

mod rhythm {
    pub const HEADER_TO_CARD: f32 = 20.0;
    pub const CARD_GAP: f32 = 14.0;
    pub const CARD_PAD: f32 = 20.0;
    pub const FIELD_GAP: f32 = 12.0;
}

/// One database the Worker declares, and what the project says about it.
#[derive(Clone, Debug, PartialEq)]
pub struct Database {
    pub binding: String,
    pub name: String,
    pub dir: String,
    /// The migration files in that directory, newest last.
    pub files: Vec<String>,
}

enum Check {
    Waiting(mpsc::Receiver<Result<MigrationStatus, StatusError>>),
    Finished(Result<MigrationStatus, StatusError>),
}

pub struct Migrations {
    root: Option<PathBuf>,
    databases: Vec<Database>,
    checks: HashMap<String, Check>,
    proof: Option<std::io::Result<Option<osler_core::restore_proof::Proof>>>,
    undo: Option<std::io::Result<Vec<osler_core::d1_bookmarks::BookmarkRecord>>>,
    bucket: String,
    /// The last command a button named, and the sentence that goes with it.
    note: Option<String>,
}

impl Default for Migrations {
    fn default() -> Self {
        Self {
            root: None,
            databases: Vec::new(),
            checks: HashMap::new(),
            proof: None,
            undo: None,
            bucket: String::new(),
            note: None,
        }
    }
}

impl Migrations {
    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<Ctx>) {
        let root = ctx.root();
        if root != self.root {
            self.root = root.clone();
            self.checks.clear();
            self.proof = None;
            self.undo = None;
            self.databases = root
                .as_ref()
                .map(|root| databases_in(root))
                .unwrap_or_default();
        }

        for check in self.checks.values_mut() {
            if let Check::Waiting(rx) = check {
                match rx.try_recv() {
                    Ok(result) => *check = Check::Finished(result),
                    Err(mpsc::TryRecvError::Disconnected) => {
                        *check = Check::Finished(Err(StatusError::Command(String::new())));
                    }
                    Err(mpsc::TryRecvError::Empty) => {}
                }
            }
        }

        // The page is taller than the window: the five cards do not fit at once.
        // The scroll area inherits the screen's direction and would stack its
        // children sideways in Arabic, so everything lives in one column inside it.
        egui::ScrollArea::vertical()
            .auto_shrink([false, false])
            .show(ui, |ui| {
        ui.with_layout(column(lang), |ui| {
            ui.add(Label::new(i18n::t(lang, "migrations.title")).font(TextRole::Title));
            ui.add_space(6.0);
            ui.add(
                Label::new(i18n::t(lang, "migrations.subtitle"))
                    .font(TextRole::Subheadline)
                    .color(theme.muted()),
            );
            ui.add_space(10.0);
            note_box(
                ui,
                lang,
                theme,
                i18n::t(lang, "migrations.reassure"),
                theme.palette().surface_2,
                theme.text(),
            );
            ui.add_space(rhythm::HEADER_TO_CARD);

            if self.databases.is_empty() {
                card(ui, lang, theme, |ui| {
                    ui.add(
                        Label::new(i18n::t(lang, "migrations.empty"))
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                });
                ui.add_space(rhythm::CARD_GAP);
            }

            let databases = self.databases.clone();
            let mut pressed: Option<&'static str> = None;
            let mut check_database = None;
            for db in databases.iter() {
                card(ui, lang, theme, |ui| {
                    ui.add(
                        Label::new(format!("{} · {}", db.name, db.binding))
                            .font(TextRole::Subheadline)
                            .color(theme.text()),
                    );
                    ui.add_space(4.0);
                    // The label is Arabic and the file names stay as they are:
                    // they are file names, and translating them would send the
                    // reader looking for a directory that does not exist.
                    let count = i18n::t(lang, "migrations.count")
                        .replace("{n}", &db.files.len().to_string());
                    ui.add(
                        Label::new(count)
                            .text_size(12.0)
                            .color(theme.text()),
                    );
                    ui.add_space(2.0);
                    let detail = if db.files.is_empty() {
                        i18n::t(lang, "migrations.notChecked").to_string()
                    } else {
                        // One file name, not two joined by a separator: two
                        // Latin runs in one right-to-left line are laid out in
                        // reverse, which made the newest file look older than
                        // the one before it.
                        i18n::t(lang, "migrations.newest").to_string()
                    };
                    ui.add(
                        Label::new(detail)
                            .text_size(11.0)
                            .color(theme.muted()),
                    );
                    // The file name is a token, not a sentence: painted as one
                    // left-to-right run so its underscores cannot reorder it.
                    if let Some(newest) = db.files.last() {
                        crate::text::label_ltr(ui, newest.clone(), 11.0, theme.muted());
                    }
                    ui.add_space(10.0);
                    row_ui(ui, lang, 34.0, |ui| {
                        ui.spacing_mut().item_spacing.x = 8.0;
                        let checking = matches!(self.checks.get(&db.name), Some(Check::Waiting(_)));
                        if ui.add_enabled_ui(!checking, |ui| {
                            secondary_button(ui, theme, i18n::t(lang, "migrations.check"))
                        }).inner {
                            check_database = Some(db.name.clone());
                        }
                        ui.add_enabled_ui(false, |ui| {
                            secondary_button(ui, theme, i18n::t(lang, "migrations.backup"));
                            secondary_button(ui, theme, i18n::t(lang, "migrations.apply"));
                        });
                    });
                    if let Some(check) = self.checks.get(&db.name) {
                        ui.add_space(8.0);
                        paint_check(ui, lang, theme, check);
                    }
                    ui.add_space(8.0);
                    ui.add(
                        Label::new(i18n::t(lang, "migrations.applyHint"))
                            .text_size(11.0)
                            .color(theme.muted()),
                    );
                });
                ui.add_space(rhythm::CARD_GAP);
            }

            if let (Some(database), Some(root)) = (check_database, root.as_ref()) {
                let (tx, rx) = mpsc::channel();
                self.checks.insert(database.clone(), Check::Waiting(rx));
                let root = root.clone();
                let redraw = ui.ctx().clone();
                std::thread::spawn(move || {
                    let _ = tx.send(osler_core::d1::migration_status(&root, &database));
                    redraw.request_repaint();
                });
                ui.ctx().request_repaint();
            }

            // Read saved points without asking Cloudflare to create or restore one.
            card(ui, lang, theme, |ui| {
                ui.add(Label::new(i18n::t(lang, "migrations.undoTitle")).font(TextRole::Subheadline).color(theme.text()));
                ui.add_space(6.0);
                ui.add(Label::new(i18n::t(lang, "migrations.undoLocalOnly")).text_size(12.0).color(theme.muted()));
                ui.add_space(10.0);
                row_ui(ui, lang, 34.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    if secondary_button(ui, theme, i18n::t(lang, "migrations.undoRead")) {
                        self.undo = root.as_ref().map(|path| osler_core::d1_bookmarks::read_undo_points(path, 5));
                    }
                    ui.add_enabled_ui(false, |ui| {
                        secondary_button(ui, theme, i18n::t(lang, "migrations.bookmark"));
                    });
                });
                if let Some(result) = self.undo.as_ref() {
                    ui.add_space(8.0);
                    match result {
                        Ok(points) if points.is_empty() => {
                            ui.add(Label::new(i18n::t(lang, "migrations.undoEmpty")).text_size(12.0).color(theme.muted()));
                        }
                        Ok(points) => {
                            for point in points {
                                ui.separator();
                                let when = if point.at == 0 {
                                    i18n::t(lang, "migrations.undoUnknownDate").to_string()
                                } else {
                                    osler_core::d1_bookmarks::format_epoch(point.at)
                                };
                                crate::text::label_ltr(ui, format!("{}  ·  {when}", point.database), 12.0, theme.text());
                                let label = match point.label.as_str() {
                                    "apply" => "migrations.point.apply",
                                    "restore" => "migrations.point.restore",
                                    "manual" => "migrations.point.manual",
                                    "workflow" => "migrations.point.workflow",
                                    _ => "migrations.putBackUnlabelled",
                                };
                                ui.add(Label::new(i18n::t(lang, label)).text_size(11.0).color(theme.muted()));
                                ui.add_enabled_ui(false, |ui| {
                                    secondary_button(ui, theme, i18n::t(lang, "migrations.putBack"));
                                });
                            }
                        }
                        Err(_) => {
                            ui.add(Label::new(i18n::t(lang, "migrations.undoUnreadable")).text_size(12.0).color(theme.warning()));
                        }
                    }
                }
            });
            ui.add_space(rhythm::CARD_GAP);

            // Copies in the cloud.
            card(ui, lang, theme, |ui| {
                ui.add(
                    Label::new(i18n::t(lang, "migrations.cloudTitle"))
                        .font(TextRole::Subheadline)
                        .color(theme.text()),
                );
                ui.add_space(6.0);
                ui.add(
                    Label::new(i18n::t(lang, "migrations.cloudDesc"))
                        .text_size(12.0)
                        .color(theme.muted()),
                );
                ui.add_space(10.0);
                text_field(
                    ui,
                    lang,
                    theme,
                    "migrations.cloudBucketLabel",
                    "migrations.cloudBucketPlaceholder",
                    &mut self.bucket,
                );
                row_ui(ui, lang, 34.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    if secondary_button(ui, theme, i18n::t(lang, "migrations.cloudSave")) {
                        pressed = Some("r2_backup_set_bucket");
                    }
                    if secondary_button(ui, theme, i18n::t(lang, "migrations.cloudUpload")) {
                        pressed = Some("r2_backup_upload");
                    }
                    if secondary_button(ui, theme, i18n::t(lang, "migrations.cloudPrune")) {
                        pressed = Some("r2_backup_prune");
                    }
                });
            });
            ui.add_space(rhythm::CARD_GAP);

            // This preview reads the saved rehearsal only. Running a rehearsal
            // creates a scratch database, which is not available here.
            card(ui, lang, theme, |ui| {
                ui.add(Label::new(i18n::t(lang, "migrations.proofTitle")).font(TextRole::Subheadline));
                ui.add_space(6.0);
                ui.add(Label::new(i18n::t(lang, "migrations.proofLocalOnly")).text_size(12.0).color(theme.muted()));
                ui.add_space(10.0);
                row_ui(ui, lang, 34.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    if secondary_button(ui, theme, i18n::t(lang, "migrations.proofRead")) {
                        self.proof = root.as_ref().map(|path| osler_core::restore_proof::read(path));
                    }
                    ui.add_enabled_ui(false, |ui| {
                        secondary_button(ui, theme, i18n::t(lang, "migrations.proofButton"));
                    });
                });
                if let Some(proof) = &self.proof {
                    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                        .map_or(0, |elapsed| elapsed.as_secs());
                    let key = match proof {
                        Ok(Some(record)) if record.is_fresh(now) => "migrations.proofLocalFresh",
                        Ok(Some(record)) if record.ok && record.at > 0 && record.at <= now => "migrations.proofLocalExpired",
                        Ok(Some(record)) if !record.ok => "migrations.proofLocalFailed",
                        Ok(Some(_)) | Err(_) => "migrations.proofLocalUnreadable",
                        Ok(None) => "migrations.proofLocalMissing",
                    };
                    ui.add_space(8.0);
                    ui.add(Label::new(i18n::t(lang, key)).text_size(12.0).color(theme.text()));
                }
            });

            if let Some(command) = pressed {
                self.note = Some(command.to_string());
            }
            if let Some(command) = self.note.clone() {
                ui.add_space(12.0);
                note_box(
                    ui,
                    lang,
                    theme,
                    i18n::t(lang, "runPublish.needs"),
                    theme.palette().surface_2,
                    theme.muted(),
                );
                ui.add_space(4.0);
                ui.add(
                    Label::new(command)
                        .text_size(11.0)
                        .color(theme.muted()),
                );
            }
        });
            });
    }
}

fn paint_check(ui: &mut egui::Ui, lang: Lang, theme: Theme, check: &Check) {
    let (text, ink) = match check {
        Check::Waiting(_) => (i18n::t(lang, "migrations.checking").to_string(), theme.muted()),
        Check::Finished(Ok(status)) if status.pending.is_empty() =>
            (i18n::t(lang, "migrations.noPending").to_string(), theme.text()),
        Check::Finished(Ok(status)) => (
            i18n::t(lang, "migrations.pendingTotal").replace("{count}", &status.pending.len().to_string()),
            theme.warning(),
        ),
        Check::Finished(Err(error)) => {
            let key = match error {
                StatusError::InvalidName | StatusError::Project(_) | StatusError::NotDeclared => "migrations.targetUnavailable",
                StatusError::Command(_) | StatusError::Failed(_) => "migrations.statusFailed",
                StatusError::Unrecognized => "migrations.statusUnknown",
            };
            (i18n::t(lang, key).to_string(), theme.warning())
        }
    };
    ui.add(Label::new(text).text_size(12.0).color(ink));
    if let Check::Finished(Ok(status)) = check {
        for filename in &status.pending {
            crate::text::label_ltr(ui, filename, 11.0, theme.muted());
        }
    }
}

/// The databases the Worker declares, with their migration files.
///
/// The parsing is osler-core's (crates/osler-core/src/d1.rs) because the Tauri
/// window asks the same question, and two parsers of one wrangler.toml is how
/// the two windows start disagreeing about which databases exist.
pub fn databases_in(root: &Path) -> Vec<Database> {
    let Ok(targets) = osler_core::d1::targets(root) else {
        return Vec::new();
    };
    targets
        .into_iter()
        .map(|t| Database {
            files: osler_core::d1::migration_files(root, &t),
            binding: t.binding,
            name: t.database,
            dir: t.migrations_dir,
        })
        .collect()
}

fn card(ui: &mut egui::Ui, lang: Lang, theme: Theme, add: impl FnOnce(&mut egui::Ui)) {
    let width = ui.available_width();
    let pad = rhythm::CARD_PAD as i8;
    egui::Frame::NONE
        .fill(theme.surface())
        .stroke(egui::Stroke::new(1.0, theme.border()))
        .corner_radius(metrics::RADIUS)
        .inner_margin(egui::Margin::symmetric(pad, pad))
        .show(ui, |ui| {
            ui.set_width((width - 2.0 * rhythm::CARD_PAD - 2.0).max(220.0));
            ui.with_layout(column(lang), |ui| add(ui));
        });
}

fn text_field(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    label_key: &str,
    placeholder_key: &str,
    value: &mut String,
) {
    let width = ui.available_width();
    ui.add(
        Label::new(i18n::t(lang, label_key))
            .text_size(12.0)
            .color(theme.text()),
    );
    ui.add_space(4.0);
    egui::Frame::NONE
        .fill(theme.palette().surface_2)
        .stroke(egui::Stroke::new(1.0, theme.palette().border_strong))
        .corner_radius(metrics::RADIUS_SM)
        .inner_margin(egui::Margin::symmetric(12, 7))
        .show(ui, |ui| {
            ui.set_width((width - 26.0).max(200.0));
            ui.add_sized(
                [(width - 26.0).max(200.0), 18.0],
                egui::TextEdit::singleline(value)
                    .hint_text(i18n::t(lang, placeholder_key))
                    .frame(egui::Frame::NONE)
                    .text_color(theme.text())
                    .font(egui::FontId::proportional(13.0)),
            );
        });
    ui.add_space(rhythm::FIELD_GAP);
}

fn note_box(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    text: &str,
    fill: egui::Color32,
    ink: egui::Color32,
) {
    let width = ui.available_width();
    egui::Frame::NONE
        .fill(fill)
        .corner_radius(metrics::RADIUS_SM)
        .inner_margin(egui::Margin::symmetric(12, 10))
        .show(ui, |ui| {
            ui.set_width((width - 26.0).max(200.0));
            ui.with_layout(column(lang), |ui| {
                ui.add(Label::new(text.to_string()).text_size(12.0).color(ink));
            });
        });
}

fn secondary_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    button(ui, theme, label, theme.palette().surface_2, theme.text())
}

fn button(
    ui: &mut egui::Ui,
    theme: Theme,
    label: &str,
    fill: egui::Color32,
    ink: egui::Color32,
) -> bool {
    let enabled = ui.is_enabled();
    let ink = if enabled { ink } else { theme.dim() };
    let galley = crate::text::galley(ui, label.to_string(), egui::FontId::proportional(13.0), ink);
    let size = Vec2::new(galley.size().x + 28.0, galley.size().y + 16.0);
    let sense = if enabled { Sense::click() } else { Sense::hover() };
    let (rect, response) = ui.allocate_exact_size(size, sense);
    let (fill, stroke) = if !enabled {
        (theme.surface(), egui::Stroke::new(1.0, theme.border()))
    } else if response.hovered() {
        (fill.gamma_multiply(1.08), egui::Stroke::NONE)
    } else {
        (fill, egui::Stroke::NONE)
    };
    ui.painter().rect(rect, metrics::RADIUS_SM, fill, stroke, egui::StrokeKind::Inside);
    let pos = rect.center() - galley.size() / 2.0;
    ui.painter().galley(pos, galley, ink);
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        eprintln!(
            "OSLER_RECT migrations-button label={label} px={:.0},{:.0} enabled={enabled} clicked={}",
            rect.center().x,
            rect.center().y,
            response.clicked()
        );
    }
    response.clicked()
}

#[cfg(test)]
mod tests {
    // The wrangler.toml parsing and the migration-file listing are tested where
    // they live now: crates/osler-core/src/d1.rs, seven tests including the
    // commented-out shards and the two error sentences.
}
