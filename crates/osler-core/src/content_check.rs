// content_check.rs — check a file before anything is imported from it.
//
// This writes nothing. It answers one question: if this file were imported, what
// would be created, and what is wrong with it? The answer has to be exact,
// because the next step, which does not exist yet, would write into the site's
// own content folder.
//
// It came from the Tauri app's `content-validate.js` and keeps that file's rules
// and codes exactly, so an answer given here matches the answer the old window
// gave about the same file. Pure: no filesystem, no commands, tested on its own.

use serde_json::Value;

pub const TYPES: [&str; 5] = ["quiz", "flashcards", "library", "bank", "osce"];
const MAX_ITEMS: usize = 2000;
const MAX_PACKS: usize = 200;

/// One reason the file cannot be imported, in the page's own codes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Problem {
    pub code: &'static str,
    pub detail: String,
}

/// One pack the import would create.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pack {
    pub uid: String,
    pub title: String,
    pub kind: String,
    pub items: usize,
    pub path: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Report {
    pub ok: bool,
    pub packs: Vec<Pack>,
    pub problems: Vec<Problem>,
    pub total_packs: usize,
    pub total_items: usize,
}

fn as_packs(payload: &Value) -> Option<Vec<&Value>> {
    match payload {
        Value::Array(items) => Some(items.iter().collect()),
        Value::Object(map) => match map.get("packs") {
            Some(Value::Array(items)) => Some(items.iter().collect()),
            _ => Some(vec![payload]),
        },
        _ => None,
    }
}

/// `^[a-z0-9]+(-[a-z0-9]+)*$`, without a regex crate.
fn uid_shaped(uid: &str) -> bool {
    uid.split('-').all(|part| {
        !part.is_empty()
            && part
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
    })
}

fn text(pack: &Value, key: &str) -> String {
    pack.get(key)
        .and_then(Value::as_str)
        .map(|value| value.trim().to_string())
        .unwrap_or_default()
}

/// Everything the import would create, or every reason it cannot run. Nothing is
/// invented: a field the file does not have is reported, not defaulted.
///
/// `existing` holds the uids the instance already serves, lowercased here.
pub fn validate(payload: &Value, existing: &[String]) -> Report {
    let mut problems: Vec<Problem> = Vec::new();
    let mut packs: Vec<Pack> = Vec::new();
    let known: Vec<String> = existing.iter().map(|uid| uid.to_lowercase()).collect();
    let mut seen: Vec<String> = Vec::new();

    let Some(list) = as_packs(payload) else {
        return Report {
            ok: false,
            packs: Vec::new(),
            problems: vec![Problem { code: "not-a-pack", detail: String::new() }],
            total_packs: 0,
            total_items: 0,
        };
    };
    if list.is_empty() {
        problems.push(Problem { code: "empty-file", detail: String::new() });
    }
    if list.len() > MAX_PACKS {
        problems.push(Problem { code: "too-many-packs", detail: list.len().to_string() });
    }

    for (index, pack) in list.iter().enumerate() {
        let where_ = (index + 1).to_string();
        if !pack.is_object() {
            problems.push(Problem { code: "pack-not-an-object", detail: where_ });
            continue;
        }
        let uid = text(pack, "uid");
        let title = text(pack, "title");
        let kind = text(pack, "type").to_lowercase();

        if uid.is_empty() {
            problems.push(Problem { code: "uid-missing", detail: where_.clone() });
        } else if !uid_shaped(&uid) {
            problems.push(Problem { code: "uid-shape", detail: uid.clone() });
        } else if seen.contains(&uid) {
            problems.push(Problem { code: "uid-twice-in-file", detail: uid.clone() });
        } else if known.contains(&uid) {
            problems.push(Problem { code: "uid-already-on-site", detail: uid.clone() });
        }
        if !uid.is_empty() && !problems.iter().any(|problem| problem.detail == uid) {
            seen.push(uid.clone());
        }

        let named = if uid.is_empty() { where_.clone() } else { uid.clone() };
        if title.is_empty() {
            problems.push(Problem { code: "title-missing", detail: named.clone() });
        }
        if kind.is_empty() {
            problems.push(Problem { code: "type-missing", detail: named.clone() });
        } else if !TYPES.contains(&kind.as_str()) {
            problems.push(Problem { code: "type-unknown", detail: kind.clone() });
        }

        let items = pack.get("items").and_then(Value::as_array);
        match items {
            None => problems.push(Problem { code: "items-missing", detail: named }),
            Some(items) if items.is_empty() => {
                problems.push(Problem { code: "items-empty", detail: named })
            }
            Some(items) if items.len() > MAX_ITEMS => problems.push(Problem {
                code: "items-too-many",
                detail: format!("{uid}:{}", items.len()),
            }),
            Some(_) => {}
        }

        if !uid.is_empty() && !title.is_empty() && TYPES.contains(&kind.as_str()) {
            packs.push(Pack {
                uid: uid.clone(),
                title,
                kind: kind.clone(),
                items: items.map_or(0, Vec::len),
                path: format!("{kind}/{uid}/"),
            });
        }
    }

    let total_packs = packs.len();
    let total_items = packs.iter().map(|pack| pack.items).sum();
    Report {
        ok: problems.is_empty(),
        packs,
        problems,
        total_packs,
        total_items,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn codes(report: &Report) -> Vec<&'static str> {
        report.problems.iter().map(|problem| problem.code).collect()
    }

    fn a_pack() -> Value {
        json!({ "uid": "cardio-01", "title": "Cardiology", "type": "quiz", "items": [1, 2, 3] })
    }

    #[test]
    fn a_good_file_reports_what_it_would_create_and_nothing_else() {
        let report = validate(&json!({ "packs": [a_pack()] }), &[]);
        assert!(report.ok, "{:?}", report.problems);
        assert_eq!(report.total_packs, 1);
        assert_eq!(report.total_items, 3);
        assert_eq!(report.packs[0].path, "quiz/cardio-01/");
    }

    #[test]
    fn a_single_pack_is_a_file_of_one() {
        let report = validate(&a_pack(), &[]);
        assert!(report.ok, "{:?}", report.problems);
        assert_eq!(report.total_packs, 1);
    }

    #[test]
    fn a_file_that_is_not_a_pack_says_so_once() {
        let report = validate(&json!("just a string"), &[]);
        assert!(!report.ok);
        assert_eq!(codes(&report), vec!["not-a-pack"]);
    }

    #[test]
    fn an_empty_file_and_an_overfull_one_are_both_reported() {
        assert_eq!(codes(&validate(&json!({ "packs": [] }), &[])), vec!["empty-file"]);
        let many: Vec<Value> = (0..201).map(|_| a_pack()).collect();
        let report = validate(&json!({ "packs": many }), &[]);
        assert!(report.problems.iter().any(|p| p.code == "too-many-packs"));
    }

    #[test]
    fn every_uid_rule_the_page_has_is_here() {
        let missing = validate(&json!({ "packs": [{ "title": "T", "type": "quiz", "items": [1] }] }), &[]);
        assert!(codes(&missing).contains(&"uid-missing"));

        let shape = validate(&json!({ "packs": [{ "uid": "Bad UID", "title": "T", "type": "quiz", "items": [1] }] }), &[]);
        assert!(codes(&shape).contains(&"uid-shape"));

        let twice = validate(&json!({ "packs": [a_pack(), a_pack()] }), &[]);
        assert!(codes(&twice).contains(&"uid-twice-in-file"));

        let on_site = validate(&a_pack(), &["cardio-01".to_string()]);
        assert!(codes(&on_site).contains(&"uid-already-on-site"));
    }

    #[test]
    fn the_title_the_type_and_the_items_are_each_checked() {
        let no_title = validate(&json!({ "packs": [{ "uid": "a-1", "type": "quiz", "items": [1] }] }), &[]);
        assert!(codes(&no_title).contains(&"title-missing"));

        let no_type = validate(&json!({ "packs": [{ "uid": "a-1", "title": "T", "items": [1] }] }), &[]);
        assert!(codes(&no_type).contains(&"type-missing"));

        let unknown = validate(&json!({ "packs": [{ "uid": "a-1", "title": "T", "type": "podcast", "items": [1] }] }), &[]);
        assert!(codes(&unknown).contains(&"type-unknown"));

        let no_items = validate(&json!({ "packs": [{ "uid": "a-1", "title": "T", "type": "quiz" }] }), &[]);
        assert!(codes(&no_items).contains(&"items-missing"));

        let empty = validate(&json!({ "packs": [{ "uid": "a-1", "title": "T", "type": "quiz", "items": [] }] }), &[]);
        assert!(codes(&empty).contains(&"items-empty"));
    }

    #[test]
    fn a_pack_that_could_not_be_created_is_not_counted_as_one_that_would() {
        // A valid uid and title, but an unknown type: nothing would be created,
        // so the totals must stay at zero.
        let report = validate(
            &json!({ "packs": [{ "uid": "a-1", "title": "T", "type": "podcast", "items": [1] }] }),
            &[],
        );
        assert_eq!(report.total_packs, 0);
        assert_eq!(report.total_items, 0);
    }
}
