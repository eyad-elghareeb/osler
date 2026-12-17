// screens/migrations.rs — Database migrations, with a backup in front of them.
//
// The reference gives every database the Worker declares its own card: what is
// still pending, when it was last backed up, and one button that applies. The
// apply button stays unavailable until a usable backup exists, because a
// migration that goes wrong cannot be fixed by deploying again.
//
// What is real here is the shape of the project itself: the databases come out
// of cloudflare/worker/wrangler.toml, and the migration files are counted from
// the directories it names. Nothing is asked of Cloudflare, because every one of
// those commands (d1_targets, d1_migration_status, d1_backup, d1_apply_migrations,
// d1_restore, d1_restore_proof, r2_backup_*) lives in the Tauri backend and none
// is in osler-core yet. NOT-WIRED.md is that list.

use std::path::{Path, PathBuf};
use std::sync::Arc;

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

pub struct Migrations {
    root: Option<PathBuf>,
    databases: Vec<Database>,
    bucket: String,
    /// The last command a button named, and the sentence that goes with it.
    note: Option<String>,
}

impl Default for Migrations {
    fn default() -> Self {
        Self {
            root: None,
            databases: Vec::new(),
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
            self.databases = root
                .as_ref()
                .map(|root| databases_in(root))
                .unwrap_or_default();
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
            for db in databases.iter() {
                card(ui, lang, theme, |ui| {
                    ui.add(
                        Label::new(format!("{} · {}", db.name, db.binding))
                            .font(TextRole::Subheadline)
                            .color(theme.text()),
                    );
                    ui.add_space(4.0);
                    let files = if db.files.is_empty() {
                        i18n::t(lang, "migrations.notChecked").to_string()
                    } else {
                        let newest: Vec<&str> = db
                            .files
                            .iter()
                            .rev()
                            .take(2)
                            .map(|f| f.as_str())
                            .collect();
                        format!("{} · {}", db.files.len(), newest.join(" · "))
                    };
                    ui.add(
                        Label::new(format!("{}: {}", db.dir, files))
                            .text_size(12.0)
                            .color(theme.muted()),
                    );
                    ui.add_space(10.0);
                    row_ui(ui, lang, 34.0, |ui| {
                        ui.spacing_mut().item_spacing.x = 8.0;
                        if secondary_button(ui, theme, i18n::t(lang, "migrations.check")) {
                            pressed = Some("d1_migration_status");
                        }
                        if secondary_button(ui, theme, i18n::t(lang, "migrations.backup")) {
                            pressed = Some("d1_backup");
                        }
                        if primary_button(ui, theme, i18n::t(lang, "migrations.apply")) {
                            pressed = Some("d1_apply_migrations");
                        }
                    });
                    ui.add_space(8.0);
                    ui.add(
                        Label::new(i18n::t(lang, "migrations.applyHint"))
                            .text_size(11.0)
                            .color(theme.muted()),
                    );
                });
                ui.add_space(rhythm::CARD_GAP);
            }

            // Going back to an earlier point.
            card(ui, lang, theme, |ui| {
                ui.add(
                    Label::new(i18n::t(lang, "migrations.putBackTitle"))
                        .font(TextRole::Subheadline)
                        .color(theme.text()),
                );
                ui.add_space(6.0);
                ui.add(
                    Label::new(i18n::t(lang, "migrations.putBackDesc"))
                        .text_size(12.0)
                        .color(theme.muted()),
                );
                ui.add_space(10.0);
                row_ui(ui, lang, 34.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    if secondary_button(ui, theme, i18n::t(lang, "migrations.putBack")) {
                        pressed = Some("d1_undo_points");
                    }
                    if secondary_button(ui, theme, i18n::t(lang, "migrations.bookmark")) {
                        pressed = Some("d1_bookmark");
                    }
                });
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

            // The proof: a restore is only offered once it has been shown to work.
            card(ui, lang, theme, |ui| {
                ui.add(
                    Label::new(i18n::t(lang, "migrations.proofNeeded"))
                        .text_size(12.0)
                        .color(theme.text()),
                );
                ui.add_space(10.0);
                row_ui(ui, lang, 34.0, |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    if secondary_button(ui, theme, i18n::t(lang, "migrations.proofButton")) {
                        pressed = Some("d1_restore_proof");
                    }
                    if secondary_button(ui, theme, i18n::t(lang, "migrations.proofAsk")) {
                        pressed = Some("d1_rehearse_restore");
                    }
                });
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

/// The databases the Worker declares, in the order the file lists them, each
/// with the migration files its directory holds. A commented-out block is a
/// database this project does not have, so it is skipped.
pub fn databases_in(root: &Path) -> Vec<Database> {
    let path = root
        .join("cloudflare")
        .join("worker")
        .join("wrangler.toml");
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    let mut out: Vec<Database> = Vec::new();
    let mut in_block = false;
    let mut current: Option<Database> = None;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('#') {
            continue;
        }
        if line.starts_with("[[") {
            if let Some(db) = current.take() {
                if !db.name.is_empty() {
                    out.push(db);
                }
            }
            in_block = line.starts_with("[[d1_databases]]");
            if in_block {
                current = Some(Database {
                    binding: String::new(),
                    name: String::new(),
                    dir: "migrations".to_string(),
                    files: Vec::new(),
                });
            }
            continue;
        }
        if !in_block {
            continue;
        }
        let Some(db) = current.as_mut() else {
            continue;
        };
        if let Some((key, value)) = line.split_once('=') {
            let key = key.trim();
            let value = value.trim().trim_matches('"').to_string();
            match key {
                "binding" => db.binding = value,
                "database_name" => db.name = value,
                "migrations_dir" => db.dir = value,
                _ => {}
            }
        }
    }
    if let Some(db) = current.take() {
        if !db.name.is_empty() {
            out.push(db);
        }
    }

    // The files, read from the project rather than asked of Cloudflare.
    for db in out.iter_mut() {
        let dir = root
            .join("cloudflare")
            .join("worker")
            .join(&db.dir);
        if let Ok(entries) = std::fs::read_dir(&dir) {
            let mut names: Vec<String> = entries
                .flatten()
                .filter_map(|e| {
                    let name = e.file_name().to_string_lossy().to_string();
                    name.ends_with(".sql").then_some(name)
                })
                .collect();
            names.sort();
            db.files = names;
        }
    }
    out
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

fn primary_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    button(ui, theme, label, theme.primary(), theme.palette().primary_foreground)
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
    let galley = crate::text::galley(ui, label.to_string(), egui::FontId::proportional(13.0), ink);
    let size = Vec2::new(galley.size().x + 28.0, galley.size().y + 16.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::click());
    let fill = if response.hovered() {
        fill.gamma_multiply(1.08)
    } else {
        fill
    };
    ui.painter()
        .rect(rect, metrics::RADIUS_SM, fill, egui::Stroke::NONE, egui::StrokeKind::Inside);
    let pos = rect.center() - galley.size() / 2.0;
    ui.painter().galley(pos, galley, ink);
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        eprintln!(
            "OSLER_RECT migrations-button label={label} px={:.0},{:.0} clicked={}",
            rect.center().x,
            rect.center().y,
            response.clicked()
        );
    }
    response.clicked()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(text: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "osler-migrations-{}-{}",
            std::process::id(),
            text.len()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("cloudflare").join("worker").join("migrations")).unwrap();
        std::fs::create_dir_all(
            dir.join("cloudflare")
                .join("worker")
                .join("migrations-exams"),
        )
        .unwrap();
        std::fs::write(dir.join("cloudflare").join("worker").join("wrangler.toml"), text).unwrap();
        std::fs::write(
            dir.join("cloudflare")
                .join("worker")
                .join("migrations")
                .join("0001_first.sql"),
            "--",
        )
        .unwrap();
        std::fs::write(
            dir.join("cloudflare")
                .join("worker")
                .join("migrations")
                .join("0002_second.sql"),
            "--",
        )
        .unwrap();
        dir
    }

    #[test]
    fn reads_bindings_names_and_directories_in_order() {
        let dir = project(
            "name = \"osler-cloud\"\n\n[[d1_databases]]\nbinding = \"DB\"\ndatabase_name = \"osler-cloud\"\n\n[[d1_databases]]\nbinding = \"EXAMS_DB\"\ndatabase_name = \"osler-exams\"\nmigrations_dir = \"migrations-exams\"\n",
        );
        let dbs = databases_in(&dir);
        assert_eq!(dbs.len(), 2);
        assert_eq!(dbs[0].binding, "DB");
        assert_eq!(dbs[0].name, "osler-cloud");
        assert_eq!(dbs[0].dir, "migrations");
        assert_eq!(dbs[0].files, vec!["0001_first.sql", "0002_second.sql"]);
        assert_eq!(dbs[1].binding, "EXAMS_DB");
        assert_eq!(dbs[1].dir, "migrations-exams");
        assert!(dbs[1].files.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_commented_block_is_not_a_database() {
        let dir = project(
            "[[d1_databases]]\nbinding = \"DB\"\ndatabase_name = \"osler-cloud\"\n\n# [[d1_databases]]\n# binding = \"DB_SYNC_1\"\n# database_name = \"osler-sync-1\"\n",
        );
        let dbs = databases_in(&dir);
        assert_eq!(dbs.len(), 1);
        assert_eq!(dbs[0].name, "osler-cloud");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_project_without_a_worker_has_no_databases() {
        let dir = std::env::temp_dir().join(format!("osler-migrations-empty-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert!(databases_in(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
