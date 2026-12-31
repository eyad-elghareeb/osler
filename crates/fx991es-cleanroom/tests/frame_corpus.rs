//! Recorded-frame corpus: 264 key sequences with the LCD final frame
//! each produced on a real fx-991ES PLUS (96x31 dots in the 512-byte
//! VRAM layout `Calc::render` returns). Behavioural recordings only.
//!
//! Run with `FRAME_REPORT=1 cargo test --test frame_corpus -- --nocapture`
//! for the per-group exact-match / dot-diff report. The assertions are
//! a ratchet: exact matches may only grow, total dot diff may only
//! shrink. Raise/lower them when a fix lands.

use fx991es_cleanroom::Calc;
use std::collections::BTreeMap;

const CORPUS: &str = include_str!("frame_corpus.txt");

// Ratchet baseline (see PARITY.md). Update with measured numbers.
const MIN_EXACT: usize = 239;
const MAX_TOTAL_DOT_DIFF: u32 = 1_691;

fn b64(s: &str) -> [u8; 512] {
    let val = |c: u8| -> u32 {
        match c {
            b'A'..=b'Z' => (c - b'A') as u32,
            b'a'..=b'z' => (c - b'a' + 26) as u32,
            b'0'..=b'9' => (c - b'0' + 52) as u32,
            b'+' => 62,
            b'/' => 63,
            _ => panic!("bad base64 byte {c}"),
        }
    };
    let bytes = s.as_bytes();
    let mut out = [0u8; 512];
    let mut acc = 0u32;
    let mut nbits = 0;
    let mut i = 0;
    for &c in bytes {
        acc = (acc << 6) | val(c);
        nbits += 6;
        if nbits >= 8 {
            nbits -= 8;
            out[i] = (acc >> nbits) as u8;
            i += 1;
        }
    }
    assert_eq!(i, 512, "frame must decode to 512 bytes");
    out
}

struct Case {
    group: String,
    id: String,
    name: String,
    codes: Vec<u32>,
    frame: [u8; 512],
}

fn cases() -> Vec<Case> {
    CORPUS
        .lines()
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| {
            let mut f = l.split('\t');
            Case {
                group: f.next().unwrap().into(),
                id: f.next().unwrap().into(),
                name: f.next().unwrap().into(),
                codes: f
                    .next()
                    .unwrap()
                    .split(',')
                    .map(|c| c.parse().unwrap())
                    .collect(),
                frame: b64(f.next().unwrap()),
            }
        })
        .collect()
}

/// Dot coordinates of the symmetric difference. VRAM: row 0 is the
/// indicator strip, rows 1..=31 are LCD rows 0..=30, 16 bytes/row,
/// MSB first, 96 dots wide.
fn diff_dots(a: &[u8; 512], b: &[u8; 512]) -> Vec<(usize, usize)> {
    let mut dots = Vec::new();
    for row in 0..32 {
        for x in 0..96 {
            let bit = 0x80u8 >> (x % 8);
            if (a[row * 16 + x / 8] ^ b[row * 16 + x / 8]) & bit != 0 {
                dots.push((x, row));
            }
        }
    }
    dots
}

#[test]
fn frame_corpus_ratchet() {
    let report = std::env::var_os("FRAME_REPORT").is_some();
    let cases = cases();
    assert_eq!(cases.len(), 264);
    // group -> (cases, exact, dot diff sum, blink-only)
    let mut groups: BTreeMap<&str, (usize, usize, u32, usize)> = BTreeMap::new();
    let mut rows = [0u32; 32];
    let mut worst: Vec<(u32, String, String, String)> = Vec::new();
    let mut exact = 0usize;
    let mut total_diff = 0u32;
    for case in &cases {
        let mut calc = Calc::new();
        for &code in &case.codes {
            calc.press(code);
        }
        let got = calc.render();
        let dots = diff_dots(&got, &case.frame);
        let diff = dots.len() as u32;
        for &(_, y) in &dots {
            rows[y] += 1;
        }
        // Blink-phase only: diff confined to a <=2-column cursor box.
        let blink_only = diff > 0 && {
            let (mut lo, mut hi) = (96usize, 0usize);
            for &(x, _) in &dots {
                lo = lo.min(x);
                hi = hi.max(x);
            }
            hi - lo <= 1 && diff <= 18
        };
        let g = groups.entry(&case.group).or_default();
        g.0 += 1;
        g.2 += diff;
        if diff == 0 {
            exact += 1;
            g.1 += 1;
        } else if blink_only {
            g.3 += 1;
        }
        total_diff += diff;
        worst.push((diff, case.id.clone(), case.name.clone(), calc.result_text()));
    }
    if report {
        for (group, (n, ex, diff, blink)) in &groups {
            println!(
                "{group:12} exact {ex:3}/{n:<3} blink-only {blink:3} dot-diff {diff:6} avg {:.1}",
                *diff as f64 / *n as f64
            );
        }
        println!("TOTAL        exact {exact}/{} dot-diff {total_diff}", cases.len());
        println!("diff dots per VRAM row: {rows:?}");
        worst.sort_by(|a, b| b.0.cmp(&a.0));
        for (diff, id, name, text) in worst.iter().take(40) {
            println!("  {diff:5} {id:16} {name}  [result_text={text:?}]");
        }
        if std::env::var("FRAME_REPORT").is_ok_and(|v| v == "2") {
            let mut all = worst.clone();
            all.sort_by(|a, b| a.1.cmp(&b.1));
            for (diff, id, name, text) in &all {
                println!("CASE {diff:5} {id:16} {name}  [result_text={text:?}]");
            }
        }
        // Near misses: smallest nonzero diffs (cheapest exact wins).
        let mut near: Vec<_> = worst.iter().filter(|w| w.0 > 0).collect();
        near.sort_by(|a, b| a.0.cmp(&b.0));
        println!("near misses:");
        for (diff, id, name, text) in near.iter().take(40) {
            println!("  {diff:5} {id:16} {name}  [result_text={text:?}]");
        }
    }
    assert!(
        exact >= MIN_EXACT,
        "exact frame matches regressed: {exact} < {MIN_EXACT}"
    );
    assert!(
        total_diff <= MAX_TOTAL_DOT_DIFF,
        "total dot diff regressed: {total_diff} > {MAX_TOTAL_DOT_DIFF}"
    );
}
