//! Denominator guard for the black-box parity framework
//! (`parity/README.md`). CI has no ROM, so it cannot run the
//! oracle; this test keeps the measured denominator honest:
//! the sequence set may only grow, every round/topic stays
//! covered, ids stay unique, and `parity/ratchet.json` stays
//! consistent with the set it ratchets.

use std::collections::BTreeSet;

const SEQUENCES: &str = include_str!("../parity/sequences.tsv");
const RATCHET: &str = include_str!("../parity/ratchet.json");

const REQUIRED_TOPICS: &[&str] = &[
    // Round 1 residuals.
    "eqn-solution", "ineq-solution", "matrix-ops", "vector-ops",
    "template-exit", "sto-rcl", "glyph-layout", "ac-break",
    // Round 2 sweep.
    "modes", "editor", "navigation", "errors", "cursor", "blink",
    "render", "results", "setup",
    // Round 4 settled-diff closure.
    "settled",
    // Round 5 heavy torture tests.
    "heavy",
    // Round 6 button/combo probe fixes.
    "button-combos",
    // Round 7 remaining-diff fixes.
    "round7",
    // Round 8 lane A remaining-diff fixes.
    "round8-laneA",
    // Round 8 lane B CMPLX/polar/unary fixes.
    "cmplx-unary",
    // Round 8 lane C fixes.
    "round8-lane-c",
    // Round 9 lane A render-face fixes.
    "round9-laneA",
    // Round 8 lane B render residuals.
    "round8-laneB-render",
    // Round 9 lane C render faces.
    "round9-lane-c",
    // Round 10 render faces.
    "round10-render",
    // Round 11 Abs template width.
    "round11-abs-width",
    // Round 12 MODE 0 QR check + annunciator bits.
    "round12-qr-annunciator",
];

fn ratchet_number(key: &str) -> usize {
    let needle = format!("\"{key}\"");
    let at = RATCHET.find(&needle).unwrap_or_else(|| panic!("ratchet missing {key}"));
    RATCHET[at + needle.len()..]
        .chars()
        .skip_while(|c| !c.is_ascii_digit())
        .take_while(|c| c.is_ascii_digit())
        .collect::<String>()
        .parse()
        .unwrap_or_else(|_| panic!("ratchet {key} is not a number"))
}

#[test]
fn parity_denominator_is_intact() {
    let mut ids = BTreeSet::new();
    let mut rounds = BTreeSet::new();
    let mut topics = BTreeSet::new();
    let mut total = 0usize;
    for line in SEQUENCES.lines().filter(|l| !l.is_empty() && !l.starts_with('#')) {
        let fields: Vec<&str> = line.split('\t').collect();
        assert_eq!(fields.len(), 5, "malformed sequence line: {line}");
        let (round, topic, id, keys) = (fields[0], fields[1], fields[2], fields[3]);
        assert!(matches!(round, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "10" | "11" | "12"), "bad round in {line}");
        assert!(!keys.trim().is_empty(), "empty keys in {line}");
        assert!(ids.insert(id.to_string()), "duplicate sequence id {id}");
        rounds.insert(round.to_string());
        topics.insert(topic.to_string());
        total += 1;
    }
    assert_eq!(rounds.len(), 12, "rounds 1-12 must all be present");
    for topic in REQUIRED_TOPICS {
        assert!(topics.contains(*topic), "topic {topic} lost from the denominator");
    }
    let min_total = ratchet_number("minTotal");
    assert!(
        total >= min_total,
        "denominator shrank: {total} sequences < ratchet minTotal {min_total}"
    );
    // The ratchet itself must stay meaningful: exact floor below
    // the denominator, settled-diff ceiling above zero is allowed
    // only while residuals are documented in PARITY.md.
    assert!(ratchet_number("minExact") <= total);
    assert!(ratchet_number("maxSettledDiffs") < total);
}
