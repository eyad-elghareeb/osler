//! Differential black-box corpus: manual-style examples as
//! key-sequence golden tests.
//!
//! Each case is a sequence of physical keys (the codes the host
//! sends) pressed on a fresh calculator, plus the display text the
//! manual example should leave on screen. Only the public `Calc`
//! API is used — no internals, no firmware, no decompilation.
//! Expected values are the textbook/manual results, formatted the
//! way the device formats them (exact form in MathIO, 10 significant
//! digits otherwise).
//!
//! Key tokens are space-separated. `S:x` is SHIFT+x, `A:x` is
//! ALPHA+x. Digits and `+ - * / ( ) = .` are themselves; `*`/`/` are
//! the ×/÷ keys, `frac` is the fraction template key, `NEG` is (-).

use fx991es_cleanroom::Calc;

fn key(token: &str) -> Vec<u32> {
    // SHIFT = 7, ALPHA = 23 prefix the physical key code.
    if let Some(rest) = token.strip_prefix("S:") {
        let mut v = vec![7];
        v.extend(key(rest));
        return v;
    }
    if let Some(rest) = token.strip_prefix("A:") {
        let mut v = vec![23];
        v.extend(key(rest));
        return v;
    }
    let code = match token {
        "0" => 100, "1" => 0, "2" => 16, "3" => 32, "4" => 1,
        "5" => 17, "6" => 33, "7" => 2, "8" => 18, "9" => 34,
        "=" => 96, "+" => 48, "-" => 64, "*" => 49, "/" => 65,
        "." => 99, "(" => 35, ")" => 51, "," => 51, // comma is S:)
        "NEG" => 4, "EXP" => 98, "Ans" => 97, "SD" => 67,
        "M+" => 83, "ENG" => 19, "CALC" => 6, "int" => 22,
        "frac" => 5, "sqrt" => 21, "sq" => 37, "pow" => 53,
        "log" => 69, "ln" => 85, "deg" => 20, "hyp" => 36,
        "sin" => 52, "cos" => 68, "tan" => 84, "xinv" => 70,
        "logbase" => 86, "AC" => 66, "DEL" => 50, "MODE" => 71,
        "left" => 38, "right" => 55, "up" => 39, "down" => 54,
        "RCL" => 3, "ON" => 255,
        // ALPHA letters sit on these keys; in BASE-N HEX they are A-F.
        "A" | "hexA" => 4, "B" | "hexB" => 20, "C" | "hexC" => 36,
        "D" | "hexD" => 52, "E" | "hexE" => 68, "F" | "hexF" => 84,
        "X" => 35, "Y" => 51, "e" => 98,
        other => panic!("unknown key token {other}"),
    };
    vec![code]
}

fn run(keys: &str) -> String {
    let mut calc = Calc::new();
    for token in keys.split_whitespace() {
        for code in key(token) {
            calc.press(code);
        }
    }
    calc.result_text()
}

/// (name, key sequence, expected display)
const CASES: &[(&str, &str, &str)] = &[
    // ── Arithmetic and priority ────────────────────────────────
    ("add", "1 + 2 =", "3"),
    ("mixed ops", "2 + 3 * 4 =", "14"),
    ("parens", "( 2 + 3 ) * 4 =", "20"),
    ("implicit mul", "2 ( 3 + 4 ) =", "14"),
    ("implicit tighter than div", "6 / 2 ( 1 + 2 ) =", "1"),
    ("implicit paren pairs", "( 2 + 3 ) ( 4 + 5 ) =", "45"),
    ("neg square", "NEG 2 sq =", "-4"),
    ("paren neg square", "( NEG 2 ) sq =", "4"),
    ("power right assoc", "2 pow 3 pow 2 =", "512"),
    ("sub left assoc", "1 0 - 4 - 3 =", "3"),
    ("div left assoc", "1 0 0 / 1 0 / 2 =", "5"),
    ("decimal add exact", "0 . 1 + 0 . 2 =", "3/10"),
    ("decimal approx", "0 . 1 + 0 . 2 S:=", "0.3"),
    ("sci entry", "1 EXP 2 0 =", "1×10^20"),
    ("sci entry neg", "1 . 5 EXP NEG 3 =", "1.5×10^-3"),
    ("sci entry plain", "1 . 5 EXP NEG 2 =", "0.015"),
    ("big integer sci", "9 9 9 9 9 9 9 9 9 9 + 1 =", "1×10^10"),
    ("omitted close paren", "sin 3 0 =", "1/2"),
    ("omitted close sqrt", "sqrt 2 =", "√2"),
    // ── Fractions, exact form, S⇔D, mixed, recurring ──────────
    ("fraction add", "1 frac 2 + 1 frac 3 =", "5/6"),
    ("fraction add decimal", "1 frac 2 + 1 frac 3 = SD SD", "0.8333333333"),
    ("fraction reduce", "6 frac 8 =", "3/4"),
    ("fraction mul", "2 frac 3 * 3 frac 4 =", "1/2"),
    ("improper to mixed", "7 frac 2 = S:SD", "3 1/2"),
    ("mixed input", "1 S:frac 1 frac 2 =", "3/2"),
    ("mixed input add", "1 S:frac 1 frac 2 + 1 S:frac 1 frac 2 =", "3"),
    ("recurring result", "1 frac 7 = SD", "0.‾142857"),
    ("recurring input", "0 . A:sqrt 9 0 =", "10/11"),
    ("recurring input 2", "1 . 2 A:sqrt 3 =", "37/30"),
    ("sd cycle back", "1 frac 3 = SD SD SD", "1/3"),
    ("pi exact", "S:EXP =", "π"),
    ("two pi exact", "2 S:EXP =", "2π"),
    ("pi over two", "S:EXP frac 2 =", "π/2"),
    ("e decimal", "A:e =", "2.718281828"),
    ("one over two pi", "1 frac 2 S:EXP =", "0.1591549431"),
    // ── Powers, roots, logs ────────────────────────────────────
    ("square", "1 2 sq =", "144"),
    ("cube", "3 S:sq =", "27"),
    ("power", "2 pow 1 0 =", "1024"),
    ("neg exponent", "2 pow NEG 2 =", "1/4"),
    ("reciprocal", "5 xinv =", "1/5"),
    ("sqrt exact surd", "sqrt 1 2 ) =", "2√3"),
    ("sqrt decimal", "sqrt 1 2 ) = SD", "3.464101615"),
    ("sqrt product", "sqrt 2 ) * sqrt 3 ) =", "√6"),
    ("sqrt sum", "sqrt 2 ) + sqrt 3 ) =", "√2+√3"),
    ("sqrt squared", "sqrt 2 ) sq =", "2"),
    ("cbrt", "S:sqrt 2 7 ) =", "3"),
    ("cbrt negative", "S:sqrt NEG 8 ) =", "-2"),
    ("nth root", "3 S:pow 2 7 =", "3"),
    ("nth root 5th", "5 S:pow 3 2 =", "2"),
    ("log 100", "log 1 0 0 ) =", "2"),
    ("log 1000", "log 1 0 0 0 ) =", "3"),
    ("log base 2", "logbase 2 right 8 =", "3"),
    ("log base 3", "logbase 3 right 8 1 =", "4"),
    ("ln e", "ln A:e ) =", "1"),
    ("10 to power", "S:log 2 =", "100"),
    ("e to power", "S:ln 1 =", "2.718281828"),
    ("half power surd", "2 pow 0 . 5 =", "√2"),
    // ── Trig, hyperbolic, angle units, DMS/DRG ────────────────
    ("sin30", "sin 3 0 ) =", "1/2"),
    ("cos60", "cos 6 0 ) =", "1/2"),
    ("tan45", "tan 4 5 ) =", "1"),
    ("sin15 exact", "sin 1 5 ) =", "(-√2+√6)/4"),
    ("sin90", "sin 9 0 ) =", "1"),
    ("asin half", "S:sin 0 . 5 ) =", "30"),
    ("acos half", "S:cos 0 . 5 ) =", "60"),
    ("atan one", "S:tan 1 ) =", "45"),
    ("sin squared", "( sin 3 0 ) ) sq =", "1/4"),
    ("sinh 1", "hyp sin 1 ) =", "1.175201194"),
    ("asinh 0", "hyp S:sin 0 ) =", "0"),
    ("rad sin pi/2", "S:MODE 4 sin S:EXP frac 2 ) =", "1"),
    ("gra sin 100", "S:MODE 5 sin 1 0 0 ) =", "1"),
    ("dms input", "2 deg 3 0 deg =", "5/2"),
    ("dms seconds", "1 deg 3 0 deg 0 deg =", "3/2"),
    ("dms in rad sin", "S:MODE 4 sin 3 0 deg ) =", "0.5"),
    ("drg deg in rad", "S:MODE 4 sin 3 0 S:Ans 1 ) =", "0.5"),
    ("drg rad in deg", "sin S:EXP frac 2 S:Ans 2 ) =", "1"),
    ("dms convert result", "2 . 5 = deg", "2°30'0\""),
    // ── Percent, factorial, combinatorics, Pol/Rec, Abs ───────
    ("percent", "5 0 S:( =", "1/2"),
    ("percent of", "1 5 0 * 2 0 S:( =", "30"),
    ("discount", "2 0 0 - 2 0 0 * 1 0 S:( =", "180"),
    ("factorial", "5 S:xinv =", "120"),
    ("zero factorial", "0 S:xinv =", "1"),
    ("factorial ratio", "5 S:xinv / 3 S:xinv =", "20"),
    ("nCr", "1 0 S:/ 3 =", "120"),
    ("nPr", "1 0 S:* 3 =", "720"),
    ("abs neg", "S:hyp NEG 3 ) =", "3"),
    // Pol/Rec keep the r/θ (x/y) pair in the complex display.
    ("pol 1 1", "S:+ 1 S:) 1 ) =", "1.414213562+45i"),
    ("rec 2 30", "S:- 2 S:) 3 0 ) =", "1.732050808+i"),
    ("rnd fix2", "S:MODE 6 2 S:0 1 . 2 3 4 ) =", "1.23"),
    // ── Ans, memory, history, editing, CALC/SOLVE ─────────────
    ("ans continue", "1 + 2 = * 3 =", "9"),
    ("ans key", "3 = AC Ans + 1 =", "4"),
    ("preans", "1 + 2 = 4 + 4 = A:Ans =", "3"),
    ("sto recall A", "5 = S:RCL A AC A:A + 1 =", "6"),
    ("m plus recall", "5 = M+ AC RCL M+ =", "5"),
    ("m minus", "1 0 = M+ 3 = S:M+ AC RCL M+ =", "7"),
    ("history recall", "1 + 1 = 2 + 2 = up up =", "2"),
    ("del edit", "1 2 DEL 3 =", "13"),
    ("cursor insert", "1 3 left 2 =", "123"),
    ("ac clears expr", "9 * 9 AC 2 + 2 =", "4"),
    ("on clears", "1 + 2 ON 4 + 4 =", "8"),
    ("calc", "A:X sq + 1 CALC 3 =", "10"),
    ("solve quadratic", "A:X sq - 4 A:CALC 0 S:CALC 1 =", "2\nL-R=0"),
    ("solve linear", "A:X + 2 A:CALC 5 S:CALC 0 =", "3\nL-R=0"),
    // ── Calculus templates ─────────────────────────────────────
    ("integral x2", "int A:X sq S:) 0 S:) 1 ) =", "0.3333333333"),
    ("integral x", "int A:X S:) 0 S:) 2 ) =", "2"),
    ("sum 1..100", "S:logbase A:X S:) 1 S:) 1 0 0 ) =", "5050"),
    ("sum squares", "S:logbase A:X sq S:) 1 S:) 1 0 ) =", "385"),
    ("derivative x2 at 3", "S:int A:X sq S:) 3 ) =", "6"),
    ("derivative x3 at 2", "S:int A:X S:sq S:) 2 ) =", "12"),
    // ── Setup: Fix/Sci/Norm/ENG/LineIO ─────────────────────────
    ("fix2", "S:MODE 6 2 1 frac 3 =", "0.33"),
    ("fix0", "S:MODE 6 0 1 frac 3 =", "0"),
    ("sci2", "S:MODE 7 2 1 2 3 4 5 =", "1.23×10^4"),
    ("norm2 small", "S:MODE 8 2 0 . 0 0 1 =", "0.001"),
    ("norm1 small", "0 . 0 0 1 =", "1×10^-3"),
    ("eng", "1 2 3 4 5 = ENG", "12.345×10^3"),
    ("eng twice", "1 2 3 4 5 = ENG ENG", "12345×10^0"),
    ("eng shift", "1 2 3 4 5 = S:ENG", "0.012345×10^6"),
    ("eng small", "0 . 0 0 1 2 3 = ENG", "1.23×10^-3"),
    ("lineio decimal", "S:MODE 2 1 frac 2 =", "0.5"),
    // ── CMPLX ──────────────────────────────────────────────────
    ("cmplx i squared", "MODE 2 ENG * ENG =", "-1"),
    ("cmplx product", "MODE 2 ( 1 + 2 ENG ) ( 3 + 4 ENG ) =", "-5+10i"),
    ("cmplx sum", "MODE 2 ( 2 + 3 ENG ) + ( 4 - 5 ENG ) =", "6-2i"),
    ("cmplx reciprocal i", "MODE 2 1 / ENG =", "-i"),
    ("cmplx square", "MODE 2 ( 1 + ENG ) sq =", "2i"),
    ("cmplx sqrt neg", "MODE 2 sqrt NEG 1 ) =", "i"),
    ("cmplx polar", "MODE 2 2 S:ENG 3 0 =", "√3+i"),
    ("cmplx abs", "MODE 2 S:hyp 3 + 4 ENG ) =", "5"),
    // ── BASE-N ─────────────────────────────────────────────────
    ("hex add", "MODE 4 2 hexF hexF + 1 =", "100"),
    ("bin add", "MODE 4 4 1 0 1 + 1 =", "110"),
    ("oct add", "MODE 4 3 1 0 + 1 0 =", "20"),
    ("hex and", "MODE 4 2 hexF hexF logbase 1 0 hexF =", "F"),
    ("hex or", "MODE 4 2 hexF 0 logbase 2 0 hexF =", "FF"),
    ("dec not", "MODE 4 1 logbase 5 0 ) =", "-1"),
    ("dec neg", "MODE 4 1 logbase 6 1 ) =", "-1"),
    ("bin digit rejected", "MODE 4 4 1 2 1 =", "11"),
    ("hex prefix in dec", "MODE 4 1 logbase 8 hexF hexF + 1 =", "256"),
    ("dec prefix in bin", "MODE 4 4 logbase 7 1 0 + 1 =", "1011"),
    ("bin prefix in dec", "MODE 4 1 logbase 9 1 0 1 0 =", "10"),
    // ── STAT / EQN / TABLE / MATRIX / VECTOR / INEQ / DIST ────
    ("stat mean", "MODE 3 1 1 0 = 2 0 = = AC S:1 4 2 =", "15"),
    ("stat sigma", "MODE 3 1 1 0 = 2 0 = = AC S:1 4 3 =", "5"),
    ("stat reg A", "MODE 3 2 1 = 3 = 2 = 5 = = AC S:1 5 1 =", "1"),
    ("stat reg B", "MODE 3 2 1 = 3 = 2 = 5 = = AC S:1 5 2 =", "2"),
    ("eqn quadratic", "MODE 5 3 1 = NEG 3 = 2 =", "X1=2\nX2=1"),
    ("eqn linear", "MODE 5 1 1 = 1 = 3 = 1 = NEG 1 = 1 =", "X=2\nY=1"),
    ("table x2", "MODE 7 A:X sq = 1 = 3 = 1 =", "1  1\n2  4\n3  9"),
    ("matrix entry", "MODE 6 1 5 2 = 1 = 1 = 1 =", "[2 1; 1 1]"),
    ("matrix product",
     "MODE 6 1 5 2 = 1 = 1 = 1 = S:4 2 2 5 2 = 1 = 1 = 2 = AC S:4 3 * S:4 4 =",
     "[5 4; 3 3]"),
    ("vector entry", "MODE 8 1 2 1 = 2 =", "(1, 2)"),
    ("vector dot",
     "MODE 8 1 2 1 = 2 = S:5 2 2 2 3 = 4 = AC S:5 3 S:5 7 S:5 4 =",
     "11"),
    // Grid editor: = wraps to the first cell, arrows move the
    // cursor, DEL edits the typed cell then clears it, AC exits.
    ("matrix editor overwrite first cell",
     "MODE 6 1 5 2 = 1 = 1 = 1 = left 9 = AC", "[9 1; 1 1]"),
    ("matrix editor arrow commits",
     "MODE 6 2 1 5 right down 6 = AC", "[5 0 0; 0 6 0; 0 0 0]"),
    ("matrix editor del clears cell",
     "MODE 6 1 5 2 = 1 = 1 = 1 = DEL AC", "[0 1; 1 1]"),
    ("matrix data reedit",
     "MODE 6 1 5 2 = 1 = 1 = 1 = AC S:4 2 1 right down 5 = AC",
     "[2 1; 1 5]"),
    ("matrix det", "MODE 6 1 5 NEG 1 = 2 = NEG 3 = 4 = AC S:4 7 ) =", "2"),
    ("matrix trn",
     "MODE 6 1 5 NEG 1 = 2 = NEG 3 = 4 = AC S:4 8 ) =", "[-1 -3; 2 4]"),
    ("matrix abs elementwise",
     "MODE 6 1 5 NEG 1 = 2 = NEG 3 = 4 = AC S:hyp ) =", "[1 2; 3 4]"),
    ("matrix inverse",
     "MODE 6 1 5 NEG 1 = 2 = NEG 3 = 4 = AC S:4 3 xinv =",
     "[2 -1; 1.5 -0.5]"),
    ("matrix ans recall",
     "MODE 6 1 5 2 = 1 = 1 = 1 = AC S:4 3 * S:4 3 = AC S:4 6 =",
     "[5 3; 3 2]"),
    ("vector editor del typed cell",
     "MODE 8 1 2 1 2 DEL = 2 = AC", "(1, 2)"),
    ("vector cross",
     "MODE 8 1 2 1 = 2 = S:5 2 2 2 3 = 4 = AC S:5 3 * S:5 4 =",
     "(0, 0, -2)"),
    ("vector abs",
     "MODE 8 1 1 1 = 2 = 2 = AC S:hyp ) =", "3"),
    ("vector angle right",
     "MODE 8 1 2 1 = 0 = S:5 2 2 2 0 = 1 = AC AC S:5 8 S:5 3 S:) S:5 4 ) =",
     "90"),
    ("matrix 3x1 transpose",
     "MODE 6 1 3 1 = 2 = 3 = AC S:4 8 ) =", "[1 2 3]"),
    ("vector angle rad",
     "S:MODE 4 MODE 8 1 2 1 = 0 = S:5 2 2 2 0 = 1 = AC AC S:5 8 S:5 3 S:) S:5 4 ) =",
     "1.570796327"),
    ("vector ans recall",
     "MODE 8 1 2 1 = 2 = S:5 2 2 2 3 = 4 = AC S:5 3 + S:5 4 = AC S:5 6 =",
     "(4, 6)"),
    ("ineq quad gt", "MODE down 1 1 1 1 = NEG 3 = 2 =", "x<1\nx>2"),
    ("ineq quad le", "MODE down 1 1 4 1 = NEG 3 = 2 =", "1≤x≤2"),
    ("dist binomial pd", "MODE down 2 4 3 = 1 0 = 0 . 5 =", "0.1171875"),
    ("dist poisson pd", "MODE down 2 6 2 = 3 =", "0.2240418077"),
    ("dist normal pd", "MODE down 2 1 0 = 1 = 0 =", "0.3989422804"),
    ("verify true", "MODE 9 1 + 2 A:CALC 3 =", "True"),
    ("verify false", "MODE 9 1 + 2 A:CALC 4 =", "False"),
    // ── CONST / CONV / FACT ────────────────────────────────────
    ("const c", "S:7 2 8 =", "299792458"),
    ("const g", "S:7 3 5 =", "9.80665"),
    ("const atm", "S:7 4 0 =", "101325"),
    ("conv inch cm", "1 S:8 0 1 =", "2.54"),
    ("conv cm inch", "1 0 0 S:8 0 2 =", "39.37007874"),
    ("conv f to c", "3 2 S:8 3 7 =", "0"),
    ("conv c to f", "1 0 0 S:8 3 8 =", "212"),
    ("fact 360", "3 6 0 = S:deg", "2³×3²×5"),
    ("fact 1014", "1 0 1 4 = S:deg", "2×3×13²"),
    // ── Errors ─────────────────────────────────────────────────
    ("err div zero", "1 / 0 =", "Math ERROR"),
    ("err sqrt neg comp", "sqrt NEG 1 ) =", "Math ERROR"),
    ("err log zero", "log 0 ) =", "Math ERROR"),
    ("err asin domain", "S:sin 2 ) =", "Math ERROR"),
    ("err nCr range", "5 S:/ 7 =", "Math ERROR"),
    ("err factorial 70", "7 0 S:xinv =", "Math ERROR"),
    ("err tan 90", "tan 9 0 ) =", "Math ERROR"),
    ("err zero pow zero", "0 pow 0 =", "Math ERROR"),
    ("err neg fractional pow", "( NEG 2 ) pow 0 . 5 =", "Math ERROR"),
    ("err syntax dots", "1 . 2 . 3 =", "Syntax ERROR"),
    ("err recovery", "1 / 0 = AC 2 + 2 =", "4"),
];

#[test]
fn manual_corpus() {
    assert!(CASES.len() >= 100, "corpus shrank to {}", CASES.len());
    let mut failures = Vec::new();
    for (name, keys, expected) in CASES {
        let got = run(keys);
        if got != *expected {
            failures.push(format!("{name}: [{keys}] expected {expected:?}, got {got:?}"));
        }
    }
    println!(
        "manual corpus: {}/{} passed ({:.1}%)",
        CASES.len() - failures.len(),
        CASES.len(),
        100.0 * (CASES.len() - failures.len()) as f64 / CASES.len() as f64
    );
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}

#[test]
fn random_key_stays_in_range() {
    // Ran# has no golden value; the manual contract is [0, 1).
    for _ in 0..20 {
        let text = run("S:. =");
        let value: f64 = text.parse().unwrap_or_else(|_| panic!("Ran# gave {text:?}"));
        assert!((0.0..1.0).contains(&value), "Ran# gave {value}");
    }
}
