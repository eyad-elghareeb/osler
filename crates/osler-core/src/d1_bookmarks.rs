//! Shared D1 bookmark history. The reader never contacts Cloudflare.

use std::path::{Path, PathBuf};

/// A D1 Time Travel bookmark the app recorded before touching a database.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct BookmarkRecord {
    pub database: String,
    pub bookmark: String,
    pub at: u64,
    /// What the app was about to do when it took this point, as a short code
    /// (`apply`, `restore`, `manual`, `workflow`) that the view translates.
    /// A code rather than a sentence, because a sentence written here would be
    /// English in an Arabic window. Older records have none, and a missing
    /// label is never a reason to hide an undo point.
    #[serde(default)]
    pub label: String,
}

/// Whether a string is shaped like a D1 Time Travel bookmark.
///
/// A bookmark that reaches the app from somewhere other than wrangler's own
/// output (a workflow that publishes it, a person pasting it) is checked for
/// shape first: hex groups joined by dashes. Anything else is refused rather
/// than written into the undo list and offered as a restore target.
pub fn looks_like_bookmark(text: &str) -> bool {
    let value = text.trim();
    if value.len() < 16 || value.len() > 80 {
        return false;
    }
    let mut dashes = 0;
    for ch in value.chars() {
        if ch == '-' {
            dashes += 1;
        } else if !ch.is_ascii_hexdigit() {
            return false;
        }
    }
    dashes >= 2
}

pub fn bookmark_file(root: &Path) -> PathBuf {
    root.join(".osler-admin").join("d1-bookmarks.json")
}

/// The undo points to offer, newest first. One row per (database, bookmark):
/// the same point can be written twice when a workflow publishes it and the app
/// records it, and offering it twice would be offering one undo as two.
pub fn undo_points(text: &str, limit: usize) -> Vec<BookmarkRecord> {
    ranked(serde_json::from_str(text).unwrap_or_default(), limit)
}

fn ranked(records: Vec<BookmarkRecord>, limit: usize) -> Vec<BookmarkRecord> {
    let mut list: Vec<BookmarkRecord> = Vec::new();
    for record in records {
        if !looks_like_bookmark(&record.bookmark) {
            continue;
        }
        if list
            .iter()
            .any(|r| r.database == record.database && r.bookmark == record.bookmark)
        {
            continue;
        }
        list.push(record);
    }
    list.sort_by(|a, b| b.at.cmp(&a.at));
    list.truncate(limit.max(1));
    list
}

/// Read existing undo points without modifying the file. No history is a
/// valid starting state; malformed or unreadable history is not an empty list.
pub fn read_undo_points(root: &Path, limit: usize) -> std::io::Result<Vec<BookmarkRecord>> {
    let text = match std::fs::read_to_string(bookmark_file(root)) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    serde_json::from_str(&text)
        .map(|rows| ranked(rows, limit))
        .map_err(std::io::Error::other)
}

/// Format an epoch second as a readable local-agnostic date. The old
/// `format!("Backup @ {}s", secs)` rendered as a raw number in the backups list.
pub fn format_epoch(secs: u64) -> String {
    if secs == 0 {
        return "Unknown".into();
    }
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let (hour, minute) = (rem / 3_600, (rem % 3_600) / 60);
    // Civil-from-days (Howard Hinnant's algorithm) — no date dependency needed.
    let z = days as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02} {:02}:{:02} UTC", y, m, d, hour, minute)
}

#[cfg(test)]
mod undo_point_tests {
    use super::{undo_points, BookmarkRecord};

    const A: &str = "0000000a-00000000-0000-0000-000000000001";
    const B: &str = "0000000b-00000000-0000-0000-000000000002";

    fn record(database: &str, bookmark: &str, at: u64, label: &str) -> BookmarkRecord {
        BookmarkRecord {
            database: database.to_string(),
            bookmark: bookmark.to_string(),
            at,
            label: label.to_string(),
        }
    }

    #[test]
    fn the_newest_undo_point_comes_first_across_databases() {
        let list = vec![
            record("osler-cloud", A, 100, "apply"),
            record("osler-exams", B, 300, "restore"),
        ];
        let text = serde_json::to_string(&list).unwrap();
        let points = undo_points(&text, 20);
        assert_eq!(points[0].database, "osler-exams");
        assert_eq!(points[1].database, "osler-cloud");
        assert_eq!(points[1].label, "apply");
    }

    #[test]
    fn one_point_is_offered_once_even_when_it_was_recorded_twice() {
        let list = vec![
            record("osler-cloud", A, 100, "apply"),
            record("osler-cloud", A, 100, "apply"),
            // The same bookmark for another database is a different undo.
            record("osler-exams", A, 100, "apply"),
        ];
        let points = undo_points(&serde_json::to_string(&list).unwrap(), 20);
        assert_eq!(points.len(), 2);
    }

    #[test]
    fn an_old_record_without_a_label_is_still_offered() {
        let text = r#"[{"database":"osler-cloud","bookmark":"0000000a-00000000-0000-0000-000000000001","at":5}]"#;
        let points = undo_points(text, 20);
        assert_eq!(points.len(), 1);
        assert_eq!(points[0].label, "");
    }

    #[test]
    fn something_that_is_not_a_bookmark_is_never_an_undo_point() {
        let list = vec![
            record("osler-cloud", "not-a-bookmark", 10, "junk"),
            record("osler-cloud", A, 9, "apply"),
        ];
        let points = undo_points(&serde_json::to_string(&list).unwrap(), 20);
        assert_eq!(points.len(), 1);
        assert_eq!(points[0].bookmark, A);
    }

    #[test]
    fn the_list_stops_at_the_limit_and_never_returns_nothing_for_zero() {
        let list: Vec<BookmarkRecord> = (0..5)
            .map(|i| {
                record(
                    "osler-cloud",
                    &format!("0000000a-00000000-0000-0000-00000000000{}", i),
                    i,
                    "x",
                )
            })
            .collect();
        let text = serde_json::to_string(&list).unwrap();
        assert_eq!(undo_points(&text, 3).len(), 3);
        assert_eq!(undo_points(&text, 0).len(), 1);
        assert_eq!(undo_points("", 5).len(), 0);
    }

    #[test]
    fn reads_history_without_changes_and_reports_an_unreadable_result() {
        let root = std::env::temp_dir().join(format!("osler-undo-read-{}", std::process::id()));
        let path = super::bookmark_file(&root);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        assert!(super::read_undo_points(&root, 5).unwrap().is_empty());
        std::fs::write(&path, "broken JSON").unwrap();
        assert!(super::read_undo_points(&root, 5).is_err());
        let fixture =
            serde_json::to_string(&[record("school-db", A, 1723870000, "workflow")]).unwrap();
        std::fs::write(&path, &fixture).unwrap();
        let rows = super::read_undo_points(&root, 5).unwrap();
        assert_eq!(rows[0].database, "school-db");
        assert_eq!(std::fs::read_to_string(path).unwrap(), fixture);
        std::fs::remove_dir_all(root).unwrap();
    }
}
