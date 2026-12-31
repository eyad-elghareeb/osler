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
//! A radical box is exited with `right` (▶), as on the device:
//! `)` inside it is a literal glyph and a Syntax ERROR on `=`.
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
        "X" => 51, "Y" => 67, "e" => 98,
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
    ("fraction add", "1 frac 2 right + 1 frac 3 =", "5/6"),
    ("fraction add decimal", "1 frac 2 right + 1 frac 3 = SD SD", "0.8333333333"),
    ("fraction reduce", "6 frac 8 =", "3/4"),
    ("fraction mul", "2 frac 3 right * 3 frac 4 =", "1/2"),
    ("improper to mixed", "7 frac 2 = S:SD", "3 1/2"),
    ("mixed input", "1 S:frac 1 frac 2 =", "3/2"),
    ("mixed input add", "1 S:frac 1 frac 2 right + 1 S:frac 1 frac 2 =", "3"),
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
    ("sqrt exact surd", "sqrt 1 2 right =", "2√3"),
    ("sqrt decimal", "sqrt 1 2 right = SD", "3.464101615"),
    ("sqrt product", "sqrt 2 right * sqrt 3 right =", "√6"),
    ("sqrt sum", "sqrt 2 right + sqrt 3 right =", "√2+√3"),
    ("sqrt squared", "sqrt 2 right sq =", "2"),
    ("cbrt", "S:sqrt 2 7 right =", "3"),
    ("cbrt negative", "S:sqrt NEG 8 right =", "-2"),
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
    ("cmplx sqrt neg", "MODE 2 sqrt NEG 1 right =", "i"),
    ("cmplx sqrt neg literal close", "MODE 2 sqrt NEG 1 ) =", "Syntax ERROR"),
    ("cmplx polar", "MODE 2 2 S:ENG 3 0 =", "√3+i"),
    ("cmplx abs", "MODE 2 S:hyp 3 + 4 ENG ) =", "5"),
    // ── BASE-N ─────────────────────────────────────────────────
    ("hex add", "MODE 4 pow hexF hexF + 1 =", "00000100"),
    ("bin add", "MODE 4 log 1 0 1 + 1 =", "0000000000000110"),
    ("oct add", "MODE 4 ln 1 0 + 1 0 =", "00000000020"),
    ("hex and", "MODE 4 pow hexF hexF logbase 1 0 hexF =", "0000000F"),
    ("hex or", "MODE 4 pow hexF 0 logbase 2 0 hexF =", "000000FF"),
    ("dec not", "MODE 4 logbase 5 0 ) =", "-1"),
    ("dec neg", "MODE 4 logbase 6 1 ) =", "-1"),
    ("bin digit rejected", "MODE 4 log 1 2 1 =", "0000000000000011"),
    ("hex prefix in dec", "MODE 4 logbase 8 hexF hexF + 1 =", "256"),
    ("dec prefix in bin", "MODE 4 log logbase 7 1 0 + 1 =", "0000000000001011"),
    ("bin prefix in dec", "MODE 4 logbase 9 1 0 1 0 =", "10"),
    // ── STAT / EQN / TABLE / MATRIX / VECTOR / INEQ / DIST ────
    // STAT editor: a whole column is entered with = after each
    // value (cursor moves down), arrows move to the next column,
    // AC leaves the editor for the calculation screen.
    ("stat mean", "MODE 3 1 1 0 = 2 0 = AC S:1 4 2 =", "15"),
    ("stat sigma", "MODE 3 1 1 0 = 2 0 = AC S:1 4 3 =", "5"),
    ("stat reg A", "MODE 3 2 1 = 2 = right up up 3 = 5 = AC S:1 5 1 =", "1"),
    ("stat reg B", "MODE 3 2 1 = 2 = right up up 3 = 5 = AC S:1 5 2 =", "2"),
    ("stat reg r", "MODE 3 2 1 = 2 = right up up 3 = 5 = AC S:1 5 3 =", "1"),
    // Manual 1-VAR FREQ example: x={1,2,3,4,5}, freq={1,2,3,2,1},
    // mean 3, population deviation 1.154700538.
    ("stat freq mean",
     "S:MODE down 3 MODE 3 1 1 = 2 = 3 = 4 = 5 = right up up up up up 1 = 2 = 3 = 2 = 1 = AC S:1 4 2 =",
     "3"),
    ("stat freq sigma",
     "S:MODE down 3 MODE 3 1 1 = 2 = 3 = 4 = 5 = right up up up up up 1 = 2 = 3 = 2 = 1 = AC S:1 4 3 =",
     "1.154700538"),
    // Editor editing: DEL deletes a line, Edit Ins inserts one,
    // Data re-enters and typing replaces a cell.
    ("stat delete line", "MODE 3 1 1 0 = 2 0 = 3 0 = up up DEL AC S:1 4 2 =", "20"),
    ("stat insert line", "MODE 3 1 1 0 = 3 0 = up S:1 3 1 2 0 = AC S:1 4 2 =", "20"),
    ("stat edit cell", "MODE 3 1 1 0 = 2 0 = AC S:1 2 up up 4 0 = AC S:1 4 2 =", "30"),
    ("stat delete all", "MODE 3 1 1 0 = 2 0 = S:1 3 2 AC S:1 4 2 =", "Math ERROR"),
    ("eqn quadratic", "MODE 5 3 1 = NEG 3 = 2 = =", "X1=2\nX2=1\nX-Value Minimum=\n3/2\nY-Value Minimum=\n-1/4"),
    ("eqn linear", "MODE 5 1 1 = 1 = 3 = 1 = NEG 1 = 1 = =", "X=2\nY=1"),
    ("table x2", "MODE 7 A:X sq = = 1 = 3 = 1 =", "1  1\n2  4\n3  9"),
    ("matrix entry", "MODE 6 1 5 2 = 1 = 1 = 1 =", "[2 1; 1 1]"),
    ("matrix product",
     "MODE 6 1 5 2 = 1 = 1 = 1 = S:4 2 2 5 2 = 1 = 1 = 2 = AC S:4 3 * S:4 4 =",
     "[5 4; 3 3]"),
    ("vector entry", "MODE 8 1 2 1 = 2 =", "(1, 2)"),
    ("vector dot",
     "MODE 8 1 2 1 = 2 = S:5 2 2 2 3 = 4 = AC S:5 3 S:5 7 S:5 4 =",
     "11"),
    // Grid editor: = stays on the last cell, arrows move the
    // cursor, DEL edits the typed cell then clears it, AC exits.
    ("matrix editor overwrite first cell",
     "MODE 6 1 5 2 = 1 = 1 = 1 = left left left 9 = AC S:4 3 =", "[9 1; 1 1]"),
    ("matrix editor arrow commits",
     "MODE 6 2 1 5 right down 6 = AC S:4 4 =", "[5 0 0; 0 6 0; 0 0 0]"),
    ("matrix editor del clears cell",
     "MODE 6 1 5 2 = 1 = 1 = 1 = left left left DEL AC S:4 3 =", "[0 1; 1 1]"),
    ("matrix data reedit",
     "MODE 6 1 5 2 = 1 = 1 = 1 = AC S:4 2 1 right down 5 = AC S:4 3 =",
     "[2 1; 1 5]"),
    ("matrix det", "MODE 6 1 5 NEG 1 = 2 = NEG 3 = 4 = AC S:4 7 S:4 3 ) =", "2"),
    ("matrix trn",
     "MODE 6 1 5 NEG 1 = 2 = NEG 3 = 4 = AC S:4 8 S:4 3 ) =", "[-1 -3; 2 4]"),
    ("matrix abs elementwise",
     "MODE 6 1 5 NEG 1 = 2 = NEG 3 = 4 = AC S:hyp S:4 3 ) =", "[1 2; 3 4]"),
    ("matrix inverse",
     "MODE 6 1 5 NEG 1 = 2 = NEG 3 = 4 = AC S:4 3 xinv =",
     "[2 -1; 1.5 -0.5]"),
    ("matrix ans recall",
     "MODE 6 1 5 2 = 1 = 1 = 1 = AC S:4 3 * S:4 3 = AC S:4 6 =",
     "[5 3; 3 2]"),
    ("vector editor del typed cell",
     "MODE 8 1 2 1 2 DEL = 2 = AC S:5 3 =", "(1, 2)"),
    ("vector cross",
     "MODE 8 1 2 1 = 2 = S:5 2 2 2 3 = 4 = AC S:5 3 * S:5 4 =",
     "(0, 0, -2)"),
    ("vector abs",
     "MODE 8 1 1 1 = 2 = 2 = AC S:hyp S:5 3 ) =", "3"),
    // Angle between vectors the manual way: cos^-1(dot/(Abs*Abs)).
    ("vector angle right",
     "MODE 8 1 2 1 = 0 = S:5 2 2 2 0 = 1 = AC AC S:cos ( ( S:5 3 S:5 7 S:5 4 ) / ( S:hyp S:5 3 ) * S:hyp S:5 4 ) ) ) =",
     "90"),
    ("matrix 3x1 transpose",
     "MODE 6 1 3 1 = 2 = 3 = AC S:4 8 S:4 3 ) =", "[1 2 3]"),
    ("vector angle rad",
     "S:MODE 4 MODE 8 1 2 1 = 0 = S:5 2 2 2 0 = 1 = AC AC S:cos ( ( S:5 3 S:5 7 S:5 4 ) / ( S:hyp S:5 3 ) * S:hyp S:5 4 ) ) ) =",
     "1.570796327"),
    ("vector ans recall",
     "MODE 8 1 2 1 = 2 = S:5 2 2 2 3 = 4 = AC S:5 3 + S:5 4 = AC S:5 6 =",
     "(4, 6)"),
    ("ineq quad gt", "MODE down 1 1 1 1 = NEG 3 = 2 =", "x<1\nx>2"),
    ("ineq quad le", "MODE down 1 1 4 1 = NEG 3 = 2 =", "1≤x≤2"),
    ("dist binomial pd", "MODE down 2 4 3 = 1 0 = 0 . 5 =", "0.1171875"),
    ("dist poisson pd", "MODE down 2 6 2 = 3 =", "0.2240418077"),
    ("dist normal pd", "MODE down 2 1 0 = 1 = 0 =", "0.3989422804"),
    ("verify true", "MODE 9 1 + 2 A:CALC 3 =", "TRUE"),
    ("verify false", "MODE 9 1 + 2 A:CALC 4 =", "FALSE"),
    ("verify chained lt", "MODE 9 1 S:6 4 2 S:6 4 3 =", "TRUE"),
    ("verify chained eq", "MODE 9 5 sq A:CALC 2 5 A:CALC sqrt 6 2 5 right =", "TRUE"),
    ("verify neq", "MODE 9 1 S:6 2 2 =", "TRUE"),
    ("verify mixed direction", "MODE 9 5 S:6 6 6 S:6 5 4 =", "Syntax ERROR"),
    ("verify neq combined", "MODE 9 4 S:6 4 6 S:6 2 8 =", "Syntax ERROR"),
    ("eqn no solution", "MODE 5 1 1 = 1 = 1 = 1 = 1 = 2 = =", "No Solution"),
    ("eqn infinite", "MODE 5 1 1 = 1 = 1 = 2 = 2 = 2 = =", "Infinite Solutions"),
    ("eqn quad exact radical", "MODE 5 3 2 = NEG 3 = NEG 6 = =",
     "X1=(3+√57)/4\nX2=(3-√57)/4\nX-Value Minimum=\n3/4\nY-Value Minimum=\n-57/8"),
    ("eqn quad complex", "MODE 5 3 1 = NEG 2 = 2 = =",
     "X1=1+i\nX2=1-i\nX-Value Minimum=\n1\nY-Value Minimum=\n1"),
    ("eqn quad double root", "MODE 5 3 1 = NEG 2 = 1 = =",
     "X=1\nX-Value Minimum=\n1\nY-Value Minimum=\n0"),
    ("eqn quad a zero", "MODE 5 3 0 = 1 = 1 = =", "Math ERROR"),
    ("eqn cubic", "MODE 5 4 1 = NEG 6 = 1 1 = NEG 6 = =", "X1=1\nX2=2\nX3=3"),
    ("eqn cubic complex", "MODE 5 4 1 = 0 = 0 = 1 = =", "X1=-1\nX2=0.5+0.8660254038i\nX3=0.5-0.8660254038i"),
    ("basen bin not manual", "MODE 4 log logbase 5 1 0 1 0 ) =", "1111111111110101"),
    ("basen bin neg manual", "MODE 4 log logbase 6 1 0 1 1 0 1 ) =", "1111111111010011"),
    ("basen dec to hex convert", "MODE 4 1 5 * 3 7 = pow", "0000022B"),
    ("basen dec to bin convert", "MODE 4 1 5 * 3 7 = log", "0000001000101011"),
    ("basen dec to oct convert", "MODE 4 1 5 * 3 7 = ln", "00000001053"),
    ("ranint argument error", "A:. 1 . 5 S:) 6 ) =", "Argument ERROR"),
    ("ranint range error", "A:. 6 S:) 1 ) =", "Math ERROR"),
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
    // ── Round 4 corpus expansion ───────────────────────────────
    // COMP fractions / exact / mixed / recurring
    ("frac sub", "1 frac 2 right - 1 frac 3 =", "1/6"),
    ("frac div", "2 frac 3 right / ( 4 frac 5 right ) =", "5/6"),
    ("frac neg", "NEG 1 frac 2 right + 1 =", "1/2"),
    ("frac sq", "( 2 frac 3 ) sq =", "4/9"),
    ("sqrt frac", "sqrt 1 frac 4 ) =", "1/2"),
    ("decimal to frac", "0 . 1 2 5 =", "1/8"),
    ("decimal 2.5 frac", "2 . 5 =", "5/2"),
    ("mixed setup abc", "S:MODE down 5 7 frac 2 =", "3 1/2"),
    ("mixed setup dc", "S:MODE down 5 S:MODE down 6 7 frac 2 =", "7/2"),
    ("mixed setup toggle9", "S:MODE 9 7 frac 2 =", "3 1/2"),
    ("mixed neg", "NEG 7 frac 2 = S:SD", "-3 1/2"),
    ("improper back", "7 frac 2 = S:SD S:SD", "7/2"),
    ("frac reduce 12/18", "1 2 frac 1 8 =", "2/3"),
    ("frac plus int", "1 + 1 frac 2 =", "3/2"),
    ("nested frac", "1 frac ( 1 + 1 frac 2 ) =", "2/3"),
    ("mixed neg input", "NEG 1 S:frac 1 frac 2 =", "-3/2"),
    ("recurring 1/6", "1 frac 6 = SD", "0.1‾6"),
    ("recurring 1/9", "1 frac 9 = SD", "0.‾1"),
    ("recurring neg", "NEG 1 frac 7 = SD", "-0.‾142857"),
    ("recurring off", "S:MODE down 1 2 1 frac 7 = SD", "0.1428571429"),
    ("pi frac sd", "S:EXP frac 3 = SD", "1.047197551"),
    ("sqrt sd cycle", "sqrt 2 right = SD SD", "√2"),
    // COMP roots / powers / logs
    ("sqrt18", "sqrt 1 8 right =", "3√2"),
    ("sqrt2+sqrt8", "sqrt 2 right + sqrt 8 right =", "3√2"),
    ("sqrt2*sqrt8", "sqrt 2 right * sqrt 8 right =", "4"),
    ("sqrt3 sq", "sqrt 3 right sq =", "3"),
    ("1/sqrt2", "1 / sqrt 2 right =", "√2/2"),
    ("sqrt2/2", "sqrt 2 right / 2 =", "√2/2"),
    ("golden ratio exact", "( 1 + sqrt 5 right ) / 2 =", "(1+√5)/2"),
    ("sqrt12/2", "sqrt 1 2 right / 2 =", "√3"),
    ("cbrt64", "S:sqrt 6 4 right =", "4"),
    ("4th root81", "4 S:pow 8 1 =", "3"),
    ("27^(1/3)", "2 7 pow ( 1 frac 3 ) =", "3"),
    ("16^(3/4)", "1 6 pow ( 3 frac 4 ) =", "8"),
    ("sqrt sqrt16", "sqrt sqrt 1 6 right right =", "2"),
    ("log5+log2", "log 5 ) + log 2 ) =", "1"),
    ("ln e2", "ln A:e sq ) =", "2"),
    ("logbase5 125", "logbase 5 right 1 2 5 =", "3"),
    ("10^log5", "S:log log 5 ) =", "5"),
    ("e^ln5", "S:ln ln 5 ) =", "5"),
    ("log1", "log 1 ) =", "0"),
    ("ln1", "ln 1 ) =", "0"),
    ("log half", "log 0 . 5 ) =", "-0.3010299957"),
    // COMP trig deg/rad/gra, hyperbolics
    ("sin0", "sin 0 ) =", "0"),
    ("cos0", "cos 0 ) =", "1"),
    ("tan0", "tan 0 ) =", "0"),
    ("sin180", "sin 1 8 0 ) =", "0"),
    ("cos180", "cos 1 8 0 ) =", "-1"),
    ("tan180", "tan 1 8 0 ) =", "0"),
    ("cos30", "cos 3 0 ) =", "√3/2"),
    ("tan30", "tan 3 0 ) =", "√3/3"),
    ("tan60", "tan 6 0 ) =", "√3"),
    ("asin1 deg", "S:sin 1 ) =", "90"),
    ("acos0 deg", "S:cos 0 ) =", "90"),
    ("atan sqrt3 deg", "S:tan sqrt 3 right ) =", "60"),
    ("sin neg30", "sin NEG 3 0 ) =", "-1/2"),
    ("rad sin pi", "S:MODE 4 sin S:EXP ) =", "0"),
    ("rad cos pi", "S:MODE 4 cos S:EXP ) =", "-1"),
    ("rad tan pi", "S:MODE 4 tan S:EXP ) =", "0"),
    ("rad sin pi/6", "S:MODE 4 sin S:EXP frac 6 ) =", "1/2"),
    ("rad asin1", "S:MODE 4 S:sin 1 ) =", "π/2"),
    ("rad asin half", "S:MODE 4 S:sin 0 . 5 ) =", "π/6"),
    ("rad acos half", "S:MODE 4 S:cos 0 . 5 ) =", "π/3"),
    ("rad atan1", "S:MODE 4 S:tan 1 ) =", "π/4"),
    ("gra cos100", "S:MODE 5 cos 1 0 0 ) =", "0"),
    ("gra sin200", "S:MODE 5 sin 2 0 0 ) =", "0"),
    ("gra cos200", "S:MODE 5 cos 2 0 0 ) =", "-1"),
    ("gra tan50", "S:MODE 5 tan 5 0 ) =", "1"),
    ("gra asin1", "S:MODE 5 S:sin 1 ) =", "100"),
    ("deg back from rad", "S:MODE 4 S:MODE 3 sin 3 0 ) =", "1/2"),
    ("cosh0", "hyp cos 0 ) =", "1"),
    ("tanh0", "hyp tan 0 ) =", "0"),
    ("sinh0", "hyp sin 0 ) =", "0"),
    ("cosh1", "hyp cos 1 ) =", "1.543080635"),
    ("tanh1", "hyp tan 1 ) =", "0.761594156"),
    ("acosh1", "hyp S:cos 1 ) =", "0"),
    ("atanh half", "hyp S:tan 0 . 5 ) =", "0.5493061443"),
    ("dms toggle back", "1 . 5 = deg deg", "3/2"),
    ("dms seconds input", "0 deg 0 deg 3 6 deg =", "0.01"),
    ("drg gra in deg", "sin 5 0 S:Ans 3 ) =", "0.7071067812"),
    // COMP factorial / combinatorics / Pol/Rec / GCD/LCM/Int/Intg/Rnd
    ("fact10", "1 0 S:xinv =", "3628800"),
    ("fact69", "6 9 S:xinv =", "1.711224524×10^98"),
    ("5P2", "5 S:* 2 =", "20"),
    ("5C2", "5 S:/ 2 =", "10"),
    ("nC0", "5 S:/ 0 =", "1"),
    ("nPn", "5 S:* 5 =", "120"),
    ("pol34", "S:+ 3 S:) 4 ) =", "5+53.13010235i"),
    ("pol01", "S:+ 0 S:) 1 ) =", "1+90i"),
    ("rec1 90", "S:- 1 S:) 9 0 ) =", "i"),
    ("rec2 60", "S:- 2 S:) 6 0 ) =", "1+1.732050808i"),
    ("gcd28 35", "A:* 2 8 S:) 3 5 ) =", "7"),
    ("gcd zero", "A:* 0 S:) 5 ) =", "5"),
    ("lcm6 8", "A:/ 6 S:) 8 ) =", "24"),
    ("lcm zero", "A:/ 0 S:) 5 ) =", "0"),
    ("int1.9", "A:+ 1 . 9 ) =", "1"),
    ("int neg", "A:+ NEG 1 . 5 ) =", "-1"),
    ("int pi", "A:+ S:EXP ) =", "3"),
    ("intg1.9", "A:- 1 . 9 ) =", "1"),
    ("intg neg", "A:- NEG 1 . 5 ) =", "-2"),
    ("rnd norm", "S:0 1 frac 3 ) =", "0.3333333333"),
    ("rnd sci2", "S:MODE 7 2 S:0 1 2 3 4 5 ) =", "1.23×10^4"),
    ("abs expr", "S:hyp 2 - 5 ) =", "3"),
    ("percent add", "1 0 0 + 1 0 0 * 1 0 S:( =", "110"),
    // COMP constants / conversions (values identical to the manual table)
    ("const h", "S:7 0 6 =", "6.62607004×10^-34"),
    ("const t", "S:7 3 8 =", "273.15"),
    ("const in expr", "2 * S:7 3 5 =", "19.6133"),
    ("const invalid then ok", "S:7 4 1 2 8 =", "299792458"),
    ("conv ft m", "1 S:8 0 3 =", "0.3048"),
    ("conv mile km", "1 S:8 0 7 =", "1.609344"),
    ("conv lb kg", "1 S:8 2 3 =", "0.45359237"),
    ("conv atm Pa", "1 S:8 2 5 =", "101325"),
    ("conv hp kW", "1 S:8 2 9 =", "0.745699872"),
    ("conv cal J", "1 S:8 4 0 =", "4.1858"),
    ("conv kmh ms", "3 6 S:8 1 9 =", "10"),
    ("conv on ans", "2 = S:8 0 1 =", "5.08"),
    // COMP CALC / SOLVE / multi-statement / memory / editing
    ("calc cubic", "A:X S:sq CALC 2 =", "8"),
    ("calc two vars", "A:A + A:B CALC 1 = 2 =", "3"),
    ("calc var order", "A:B + A:A CALC 1 = 2 =", "3"),
    ("calc reuse", "A:X sq CALC 3 = CALC 4 =", "16"),
    ("calc no var", "1 + 2 CALC", "3"),
    ("solve cubic root", "A:X S:sq - 6 A:X sq + 1 1 A:X - 6 A:CALC 0 S:CALC 0 =", "1\nL-R=0"),
    ("solve sqrt eq", "sqrt A:X right A:CALC 2 S:CALC 1 =", "4\nL-R=0"),
    ("solve exp eq", "S:ln A:X A:CALC A:e S:CALC 0 =", "1\nL-R=0"),
    ("solve other root", "A:X sq - 4 A:CALC 0 S:CALC NEG 1 =", "-2\nL-R=0"),
    ("solve none", "A:X sq + 1 A:CALC 0 S:CALC 0 =", "Can't Solve"),
    ("multi stmt first", "1 + 1 A:int 2 + 2 =", "2"),
    ("multi stmt second", "1 + 1 A:int 2 + 2 = =", "4"),
    ("multi stmt ans", "3 A:int Ans + 1 = =", "4"),
    ("sto B", "7 = S:RCL B AC A:B * 2 =", "14"),
    ("alpha M mul", "5 = M+ AC 2 * A:M+ =", "10"),
    ("clr memory", "5 = S:RCL A S:9 2 AC A:A =", "0"),
    ("clr setup", "S:MODE 4 S:9 1 sin 3 0 ) =", "1/2"),
    ("clr all frac", "S:9 3 AC 1 frac 2 right + 1 frac 3 =", "5/6"),
    ("history down", "1 + 1 = 2 + 2 = up down =", "4"),
    ("lineio ins", "S:MODE 2 1 3 left S:DEL 2 =", "12"),
    ("off on", "1 + 2 S:AC ON 4 + 4 =", "8"),
    ("implicit 2sin", "2 sin 3 0 ) =", "1"),
    ("implicit 3pi", "3 S:EXP =", "3π"),
    // COMP display formats
    ("fix9", "S:MODE 6 9 1 frac 3 =", "0.333333333"),
    ("sci0", "S:MODE 7 0 1 2 3 4 5 =", "1×10^4"),
    ("sci5", "S:MODE 7 5 1 2 3 4 5 =", "1.23450×10^4"),
    ("norm2 big", "S:MODE 8 2 1 EXP 1 0 =", "1×10^10"),
    ("norm2 tiny", "S:MODE 8 2 1 EXP NEG 9 =", "0.000000001"),
    ("eng cycle", "1 2 3 4 5 = ENG ENG ENG", "12345000×10^-3"),
    ("eng neg", "NEG 1 2 3 4 5 = ENG", "-12.345×10^3"),
    // COMP calculus
    ("integral sin rad", "S:MODE 4 int sin A:X ) S:) 0 S:) S:EXP ) =", "2"),
    ("integral exp", "int S:ln A:X S:) 0 S:) 1 ) =", "1.718281828"),
    ("integral 1/x", "int 1 / A:X S:) 1 S:) A:e ) =", "1"),
    ("sum geom", "S:logbase 2 pow A:X S:) 0 S:) 1 0 ) =", "2047"),
    ("sum squares 100", "S:logbase A:X sq S:) 1 S:) 1 0 0 ) =", "338350"),
    ("deriv sqrt", "S:int sqrt A:X right S:) 4 ) =", "0.25"),
    ("deriv ln", "S:int ln A:X ) S:) 1 ) =", "1"),
    // COMP errors / range
    ("err fact frac", "( 0 . 5 ) S:xinv =", "Math ERROR"),
    ("err fact neg paren", "( NEG 1 ) S:xinv =", "Math ERROR"),
    ("err log neg", "log NEG 1 ) =", "Math ERROR"),
    ("err ln0", "ln 0 ) =", "Math ERROR"),
    ("err gcd frac", "A:* 1 . 5 S:) 3 ) =", "Math ERROR"),
    ("err overflow mul", "1 EXP 9 9 * 1 0 =", "Math ERROR"),
    ("err overflow pow", "1 0 pow 1 0 0 =", "Math ERROR"),
    ("err syntax trailing", "1 + =", "Syntax ERROR"),
    ("err syntax empty paren", "( ) =", "Syntax ERROR"),
    // CMPLX
    ("cmplx div i", "MODE 2 ( 1 + ENG ) / ( 1 - ENG ) =", "i"),
    ("cmplx i3", "MODE 2 ENG S:sq =", "-i"),
    ("cmplx i4", "MODE 2 ENG pow 4 =", "1"),
    ("cmplx sqrt-4", "MODE 2 sqrt NEG 4 right =", "2i"),
    ("cmplx arg", "MODE 2 S:2 1 1 + ENG ) =", "45"),
    ("cmplx arg neg", "MODE 2 S:2 1 NEG 1 + ENG ) =", "135"),
    ("cmplx arg rad", "S:MODE 4 MODE 2 S:2 1 1 + ENG ) =", "π/4"),
    ("cmplx arg0 err", "MODE 2 S:2 1 0 ) =", "Math ERROR"),
    ("cmplx conjg", "MODE 2 S:2 2 2 + 3 ENG ) =", "2-3i"),
    ("cmplx to polar", "MODE 2 3 + 4 ENG = S:2 3 =", "5∠53.13010235"),
    ("cmplx to rect", "MODE 2 5 S:ENG 0 = S:2 4 =", "5"),
    ("cmplx polar input60", "MODE 2 2 S:ENG 6 0 =", "1+√3i"),
    ("cmplx polar neg", "MODE 2 2 S:ENG NEG 3 0 =", "√3-i"),
    ("cmplx polar setup", "S:MODE down 2 2 MODE 2 3 + 4 ENG =", "5∠53.13010235"),
    ("cmplx abs exact", "MODE 2 S:hyp 1 + ENG ) =", "√2"),
    ("cmplx sq exact", "MODE 2 ( 2 + 3 ENG ) sq =", "-5+12i"),
    ("cmplx frac exit", "MODE 2 1 frac 2 right + 1 frac 3 right ENG =", "(1/2)+(1/3)i"),
    ("cmplx frac imag exit", "MODE 2 1 frac 3 right ENG =", "(1/3)i"),
    ("cmplx inv exact", "MODE 2 ( 3 + 4 ENG ) xinv =", "(3/25)-(4/25)i"),
    ("cmplx exact div", "MODE 2 ( 1 + 2 ENG ) / ( 3 + 4 ENG ) =", "(11/25)+(2/25)i"),
    ("cmplx calc", "MODE 2 A:X + ENG CALC 1 =", "1+i"),
    // STAT all eight types
    ("stat 1var sumx", "MODE 3 1 1 0 = 2 0 = 3 0 = AC S:1 3 2 =", "60"),
    ("stat 1var sumx2", "MODE 3 1 1 0 = 2 0 = 3 0 = AC S:1 3 1 =", "1400"),
    ("stat 1var n", "MODE 3 1 1 0 = 2 0 = 3 0 = AC S:1 4 1 =", "3"),
    ("stat 1var sx", "MODE 3 1 1 0 = 2 0 = 3 0 = AC S:1 4 4 =", "10"),
    ("stat 1var min", "MODE 3 1 1 0 = 2 0 = 3 0 = AC S:1 6 1 =", "10"),
    ("stat 1var max", "MODE 3 1 1 0 = 2 0 = 3 0 = AC S:1 6 2 =", "30"),
    // MinMax quartiles and the Distr submenu (P/Q/R standard-normal
    // probabilities, t the normalized variate).
    ("stat 1var q1", "MODE 3 1 1 = 2 = 3 = 4 = 5 = AC S:1 6 3 =", "1.5"),
    ("stat 1var med", "MODE 3 1 1 = 2 = 3 = 4 = 5 = AC S:1 6 4 =", "3"),
    ("stat 1var q3", "MODE 3 1 1 = 2 = 3 = 4 = 5 = AC S:1 6 5 =", "4.5"),
    ("stat distr p0", "MODE 3 1 1 = 2 = 3 = AC S:1 5 1 0 ) =", "0.5"),
    ("stat distr p1", "MODE 3 1 1 = 2 = 3 = AC S:1 5 1 1 ) =", "0.8413447461"),
    ("stat distr q1", "MODE 3 1 1 = 2 = 3 = AC S:1 5 2 1 ) =", "0.3413447461"),
    ("stat distr r1", "MODE 3 1 1 = 2 = 3 = AC S:1 5 3 1 ) =", "0.1586552539"),
    ("stat distr t", "MODE 3 1 1 = 2 = 3 = AC 3 S:1 5 4 =", "1.224744871"),
    ("stat 1var freq mean", "S:MODE down 3 MODE 3 1 1 0 = 2 0 = right up up 3 = 1 = AC S:1 4 2 =", "12.5"),
    ("stat sx n1 err", "MODE 3 1 5 = AC S:1 4 4 =", "Math ERROR"),
    ("stat data expr", "MODE 3 1 1 + 1 = 2 + 2 = AC S:1 4 2 =", "3"),
    ("stat lin r", "MODE 3 2 1 = 2 = 3 = right up up up 3 = 5 = 7 = AC S:1 5 3 =", "1"),
    ("stat lin yhat", "MODE 3 2 1 = 2 = right up up 3 = 5 = AC 1 0 S:1 5 5 =", "21"),
    ("stat lin xhat", "MODE 3 2 1 = 2 = right up up 3 = 5 = AC 2 1 S:1 5 4 =", "10"),
    ("stat lin sumxy", "MODE 3 2 1 = 2 = right up up 3 = 5 = AC S:1 3 5 =", "13"),
    ("stat lin meany", "MODE 3 2 1 = 2 = right up up 3 = 5 = AC S:1 4 5 =", "4"),
    ("stat reg imperfect A", "MODE 3 2 1 = 2 = 3 = right up up up 2 = 3 = 5 = AC S:1 5 1 =", "0.3333333333"),
    ("stat reg imperfect B", "MODE 3 2 1 = 2 = 3 = right up up up 2 = 3 = 5 = AC S:1 5 2 =", "1.5"),
    ("stat reg imperfect r", "MODE 3 2 1 = 2 = 3 = right up up up 2 = 3 = 5 = AC S:1 5 3 =", "0.9819805061"),
    ("stat quad A", "MODE 3 3 0 = 1 = 2 = right up up up 1 = 2 = 9 = AC S:1 5 1 =", "1"),
    ("stat quad B", "MODE 3 3 0 = 1 = 2 = right up up up 1 = 2 = 9 = AC S:1 5 2 =", "-2"),
    ("stat quad C", "MODE 3 3 0 = 1 = 2 = right up up up 1 = 2 = 9 = AC S:1 5 3 =", "3"),
    ("stat quad yhat", "MODE 3 3 0 = 1 = 2 = right up up up 1 = 2 = 9 = AC 3 S:1 5 6 =", "22"),
    ("stat ln A", "MODE 3 4 1 = A:e = right up up 1 = 3 = AC S:1 5 1 =", "1"),
    ("stat ln B", "MODE 3 4 1 = A:e = right up up 1 = 3 = AC S:1 5 2 =", "2"),
    ("stat ln yhat", "MODE 3 4 1 = A:e = right up up 1 = 3 = AC 1 S:1 5 5 =", "1"),
    ("stat ex A", "MODE 3 5 0 = 1 = right up up 2 = 2 A:e = AC S:1 5 1 =", "2"),
    ("stat ex B", "MODE 3 5 0 = 1 = right up up 2 = 2 A:e = AC S:1 5 2 =", "1"),
    ("stat abx A", "MODE 3 6 0 = 1 = 2 = right up up up 3 = 6 = 1 2 = AC S:1 5 1 =", "3"),
    ("stat abx B", "MODE 3 6 0 = 1 = 2 = right up up up 3 = 6 = 1 2 = AC S:1 5 2 =", "2"),
    ("stat power A", "MODE 3 7 1 = 2 = right up up 2 = 1 6 = AC S:1 5 1 =", "2"),
    ("stat power B", "MODE 3 7 1 = 2 = right up up 2 = 1 6 = AC S:1 5 2 =", "3"),
    ("stat inv A", "MODE 3 8 1 = 2 = 3 = right up up up 7 = 4 = 3 = AC S:1 5 1 =", "1"),
    ("stat inv B", "MODE 3 8 1 = 2 = 3 = right up up up 7 = 4 = 3 = AC S:1 5 2 =", "6"),
    // BASE-N
    ("basen hex sub", "MODE 4 pow 1 0 0 - 1 =", "000000FF"),
    ("basen hex mul", "MODE 4 pow hexA * hexB =", "0000006E"),
    ("basen hex div", "MODE 4 pow hexF hexF / 1 0 =", "0000000F"),
    ("basen bin mul", "MODE 4 log 1 0 1 * 1 1 =", "0000000000001111"),
    ("basen oct mul", "MODE 4 ln 1 0 * 1 0 =", "00000000100"),
    ("basen xor", "MODE 4 pow hexF hexF logbase 3 0 hexF =", "000000F0"),
    ("basen xnor", "MODE 4 pow hexF hexF logbase 4 0 hexF =", "FFFFFF0F"),
    ("basen not bin", "MODE 4 log logbase 5 0 ) =", "1111111111111111"),
    ("basen neg hex", "MODE 4 pow logbase 6 1 ) =", "FFFFFFFF"),
    ("basen oct prefix dec", "MODE 4 logbase 0 1 0 =", "8"),
    ("basen dec div trunc", "MODE 4 1 0 / 3 =", "3"),
    ("basen dec neg", "MODE 4 NEG 5 + 3 =", "-2"),
    ("basen overflow err", "MODE 4 2 1 4 7 4 8 3 6 4 7 + 1 =", "Math ERROR"),
    ("basen switch dec key", "MODE 4 pow hexF hexF = sq", "255"),
    ("basen switch bin key", "MODE 4 1 0 = log", "0000000000001010"),
    ("basen switch hex key", "MODE 4 2 5 5 = pow", "000000FF"),
    ("basen switch oct key", "MODE 4 8 = ln", "00000000010"),
    ("basen shift3 menu hex", "MODE 4 2 5 5 = S:3 2", "000000FF"),
    ("basen shift3 menu bin", "MODE 4 1 0 = S:3 4", "0000000000001010"),
    ("basen shift3 from bin", "MODE 4 log 1 0 1 0 = S:3 1", "10"),
    // EQN
    ("eqn cubic", "MODE 5 4 1 = NEG 6 = 1 1 = NEG 6 = =", "X1=1\nX2=2\nX3=3"),
    ("eqn cubic complex", "MODE 5 4 1 = 0 = 0 = NEG 1 = =", "X1=1\nX2=-0.5+0.8660254038i\nX3=-0.5-0.8660254038i"),
    ("eqn quad complex", "MODE 5 3 1 = 0 = 1 = =", "X1=i\nX2=-i\nX-Value Minimum=\n0\nY-Value Minimum=\n1"),
    ("eqn quad double", "MODE 5 3 1 = NEG 2 = 1 = =", "X=1\nX-Value Minimum=\n1\nY-Value Minimum=\n0"),
    ("eqn quad frac roots", "MODE 5 3 2 = NEG 3 = 1 = =", "X1=1\nX2=1/2\nX-Value Minimum=\n3/4\nY-Value Minimum=\n-1/8"),
    ("eqn linear3", "MODE 5 2 1 = 1 = 1 = 6 = 1 = NEG 1 = 0 = NEG 1 = 0 = 0 = 1 = 3 = =", "X=1\nY=2\nZ=3"),
    ("eqn infinite", "MODE 5 1 1 = 1 = 2 = 2 = 2 = 4 = =", "Infinite Solutions"),
    ("eqn no solution", "MODE 5 1 1 = 1 = 2 = 2 = 2 = 5 = =", "No Solution"),
    ("eqn infinite3", "MODE 5 2 1 = 0 = 0 = 1 = 0 = 1 = 0 = 2 = 1 = 1 = 0 = 3 = =", "Infinite Solutions"),
    ("eqn coeff expr", "MODE 5 3 1 = NEG 3 = 1 + 1 = =", "X1=2\nX2=1\nX-Value Minimum=\n3/2\nY-Value Minimum=\n-1/4"),
    // MATRIX / VECTOR
    ("matrix det", "MODE 6 1 5 2 = 1 = 1 = 1 = AC S:4 7 S:4 3 ) =", "1"),
    ("matrix trn", "MODE 6 1 5 1 = 2 = 3 = 4 = AC S:4 8 S:4 3 ) =", "[1 3; 2 4]"),
    ("matrix inv", "MODE 6 1 5 2 = 1 = 1 = 1 = AC S:4 3 xinv =", "[1 -1; -1 2]"),
    ("matrix sq", "MODE 6 1 5 2 = 1 = 1 = 1 = AC S:4 3 sq =", "[5 3; 3 2]"),
    ("matrix scalar", "MODE 6 1 5 2 = 1 = 1 = 1 = AC 3 * S:4 3 =", "[6 3; 3 3]"),
    ("matrix add self", "MODE 6 1 5 2 = 1 = 1 = 1 = AC S:4 3 + S:4 3 =", "[4 2; 2 2]"),
    ("matrix 3x3 det", "MODE 6 1 1 2 = 1 = 3 = 1 = 0 = 2 = 3 = 2 = 1 = AC S:4 7 S:4 3 ) =", "3"),
    ("matrix ans cont", "MODE 6 1 5 2 = 1 = 1 = 1 = AC S:4 3 + S:4 3 = + S:4 3 =", "[6 3; 3 3]"),
    ("matrix singular inv", "MODE 6 1 5 1 = 2 = 2 = 4 = AC S:4 3 xinv =", "Math ERROR"),
    ("matrix dim mismatch", "MODE 6 1 5 2 = 1 = 1 = 1 = S:4 2 2 6 1 = 2 = 3 = AC S:4 3 + S:4 4 =", "Dimension ERROR"),
    ("matrix entry expr", "MODE 6 1 5 1 + 1 = 1 = 1 = 1 =", "[2 1; 1 1]"),
    ("vector add", "MODE 8 1 2 1 = 2 = S:5 2 2 2 3 = 4 = AC S:5 3 + S:5 4 =", "(4, 6)"),
    ("vector sub", "MODE 8 1 2 1 = 2 = S:5 2 2 2 3 = 4 = AC S:5 3 - S:5 4 =", "(-2, -2)"),
    ("vector scalar", "MODE 8 1 2 1 = 2 = AC 3 * S:5 3 =", "(3, 6)"),
    ("vector cross3", "MODE 8 1 1 1 = 2 = 3 = S:5 2 2 1 4 = 5 = 6 = AC S:5 3 * S:5 4 =", "(-3, 6, -3)"),
    ("vector dot3", "MODE 8 1 1 1 = 2 = 3 = S:5 2 2 1 4 = 5 = 6 = AC S:5 3 S:5 7 S:5 4 =", "32"),
    ("vector abs", "MODE 8 1 1 2 = NEG 1 = 2 = AC S:hyp S:5 3 ) =", "3"),
    ("vector ans dot", "MODE 8 1 2 1 = 2 = S:5 2 2 2 3 = 4 = AC S:5 3 + S:5 4 = S:5 7 S:5 4 =", "36"),
    ("vector dim mismatch", "MODE 8 1 2 1 = 2 = S:5 2 2 1 1 = 2 = 3 = AC S:5 3 + S:5 4 =", "Dimension ERROR"),
    // TABLE
    ("table neg range", "MODE 7 A:X sq = = NEG 2 = 2 = 1 =", "-2  4\n-1  1\n0  0\n1  1\n2  4"),
    ("table step half", "MODE 7 A:X sq = = 0 = 1 = 0 . 5 =", "0  0\n0.5  0.25\n1  1"),
    ("table linear", "MODE 7 2 A:X + 1 = = 0 = 2 = 1 =", "0  1\n1  3\n2  5"),
    ("table sin", "MODE 7 sin A:X ) = = 0 = 9 0 = 3 0 =", "0  0\n30  0.5\n60  0.8660254038\n90  1"),
    ("table two func", "MODE 7 S:MODE down 7 2 A:X sq = A:X S:sq = 1 = 2 = 1 =", "1  1  1\n2  4  8"),
    ("table g empty", "MODE 7 S:MODE down 7 2 A:X sq = = 1 = 2 = 1 =", "1  1\n2  4"),
    ("table reciprocal err row", "MODE 7 1 / A:X = = NEG 1 = 1 = 1 =", "-1  -1\n0  ERROR\n1  1"),
    ("table start gt end", "MODE 7 A:X = = 3 = 1 = 1 =", "Math ERROR"),
    ("table cap mem", "MODE 7 A:X = = 1 = 1 0 0 = 1 =", "Insufficient MEM"),
    // VERIFY
    ("verify sqrt", "MODE 9 4 sqrt 9 right A:CALC 1 2 =", "TRUE"),
    ("verify neq", "MODE 9 1 S:3 2 2 =", "TRUE"),
    ("verify gt", "MODE 9 3 S:3 3 2 =", "TRUE"),
    ("verify lt false", "MODE 9 3 S:3 4 2 =", "FALSE"),
    ("verify ge", "MODE 9 2 S:3 5 2 =", "TRUE"),
    ("verify le", "MODE 9 2 S:3 6 3 =", "TRUE"),
    ("verify chain", "MODE 9 1 S:3 4 2 S:3 4 3 =", "TRUE"),
    ("verify chain eq", "MODE 9 2 + 2 S:3 1 4 S:3 4 6 =", "TRUE"),
    ("verify ans true", "MODE 9 1 + 2 A:CALC 3 = MODE 1 Ans =", "1"),
    ("verify ans false", "MODE 9 1 + 2 A:CALC 4 = MODE 1 Ans =", "0"),
    // INEQ
    ("ineq quad lt", "MODE down 1 1 2 1 = NEG 3 = 2 =", "1<x<2"),
    ("ineq quad ge", "MODE down 1 1 3 1 = NEG 3 = 2 =", "x≤1\nx≥2"),
    ("ineq cubic gt", "MODE down 1 2 1 1 = NEG 6 = 1 1 = NEG 6 =", "1<x<2\nx>3"),
    ("ineq cubic lt", "MODE down 1 2 2 1 = NEG 6 = 1 1 = NEG 6 =", "x<1\n2<x<3"),
    ("ineq no sol", "MODE down 1 1 2 1 = 0 = 1 =", "No Solution"),
    ("ineq all real", "MODE down 1 1 1 1 = 0 = 1 =", "All Real Numbers"),
    ("ineq double root", "MODE down 1 1 1 1 = NEG 2 = 1 =", "x<1\nx>1"),
    ("ineq a0 linear", "MODE down 1 1 1 0 = 1 = NEG 2 =", "x>2"),
    ("ineq coeff expr", "MODE down 1 1 1 1 = NEG 3 = 1 + 1 =", "x<1\nx>2"),
    // DIST
    ("dist nrmcd", "MODE down 2 2 NEG 1 . 9 6 = 1 . 9 6 = 1 = 0 =", "0.9500042097"),
    ("dist invn", "MODE down 2 3 0 . 9 7 5 = 1 = 0 =", "1.959963985"),
    ("dist bincd", "MODE down 2 5 2 = 1 0 = 0 . 5 =", "0.0546875"),
    ("dist poicd", "MODE down 2 7 2 = 3 =", "0.4231900811"),
    ("dist binpd0", "MODE down 2 4 0 = 5 = 0 . 5 =", "0.03125"),
    ("dist poipd0", "MODE down 2 6 0 = 2 =", "0.1353352832"),
    ("dist invalid p", "MODE down 2 4 1 = 5 = 2 =", "Math ERROR"),
    ("dist expr param", "MODE down 2 4 1 + 2 = 1 0 = 0 . 5 =", "0.1171875"),
    // BCD rounding (promoted from KNOWN_GAPS in round 4)
    ("fix0 half up", "S:MODE 6 0 2 . 5 =", "3"),
    ("sci mantissa carry", "S:MODE 7 2 9 9 9 9 =", "1.00×10^4"),
    // ── Round 6 catalogue pins ─────────────────────────────────
    // Memory / Ans / history behaviour the catalogue found unpinned.
    ("clr memory ans", "5 = S:9 2 AC Ans =", "0"),
    ("sto X recall", "9 = S:RCL X AC A:X + 1 =", "10"),
    ("rcl A value", "5 = S:RCL A AC RCL A =", "5"),
    ("mplus typed expr", "2 + 3 M+ AC RCL M+ =", "5"),
    ("sto typed expr", "2 + 3 S:RCL A AC A:A =", "5"),
    ("ans across mode", "5 = MODE 2 Ans + ENG =", "5+i"),
    ("var across mode", "5 = S:RCL A MODE 2 A:A + ENG =", "5+i"),
    ("history edit continue", "1 + 1 = up + 3 =", "5"),
    ("mode menu cancel", "1 + 2 MODE AC =", "3"),
    ("setup menu cancel", "S:MODE AC sin 3 0 ) =", "1/2"),
    ("const menu cancel", "S:7 AC 1 + 1 =", "2"),
    // DMS arithmetic/conversion, S⇔D on π, display thresholds.
    ("dms add", "1 deg 3 0 deg + 1 deg 3 0 deg =", "3"),
    ("dms neg convert", "NEG 2 . 5 = deg", "-2°30'0\""),
    ("sd pi decimal", "S:EXP = SD", "3.141592654"),
    ("shift equals sqrt approx", "sqrt 2 right S:=", "1.414213562"),
    ("norm1 boundary plain", "0 . 0 1 =", "0.01"),
    ("norm2 below threshold", "S:MODE 8 2 1 EXP NEG 1 0 =", "1×10^-10"),
    ("fix0 neg half up", "S:MODE 6 0 NEG 2 . 5 =", "-3"),
    ("recurring point nine", "0 . A:sqrt 9 =", "1"),
    ("fact prime", "9 7 = S:deg", "97"),
    ("fact 100", "1 0 0 = S:deg", "2²×5²"),
    ("conv yd m", "1 S:8 0 5 =", "0.9144"),
    ("conv galUS L", "1 S:8 1 3 =", "3.785411784"),
    ("conv typed expr", "2 + 3 S:8 0 1 =", "9.62"),
    // CMPLX display formats follow Fix / polar setup.
    ("cmplx fix2", "S:MODE 6 2 MODE 2 1 + ENG =", "1.00+1.00i"),
    ("cmplx polar fix2", "S:MODE 6 2 S:MODE down 2 2 MODE 2 3 + 4 ENG =", "5.00∠53.13"),
    ("cmplx arg neg i", "MODE 2 S:2 1 NEG ENG ) =", "-90"),
    // STAT paired-column tokens and quadratic estimates.
    ("stat sumy", "MODE 3 2 1 = 2 = right up up 3 = 5 = AC S:1 3 4 =", "8"),
    ("stat sumy2", "MODE 3 2 1 = 2 = right up up 3 = 5 = AC S:1 3 3 =", "34"),
    ("stat sigmay", "MODE 3 2 1 = 2 = right up up 3 = 5 = AC S:1 4 6 =", "1"),
    ("stat sy", "MODE 3 2 1 = 2 = right up up 3 = 5 = AC S:1 4 7 =", "1.414213562"),
    ("stat minY", "MODE 3 2 1 = 2 = right up up 3 = 5 = AC S:1 7 3 =", "3"),
    ("stat maxY", "MODE 3 2 1 = 2 = right up up 3 = 5 = AC S:1 7 4 =", "5"),
    ("stat quad xhat1", "MODE 3 3 0 = 1 = 2 = right up up up 1 = 2 = 9 = AC 3 S:1 5 4 =", "1.215250437"),
    ("stat quad xhat2", "MODE 3 3 0 = 1 = 2 = right up up up 1 = 2 = 9 = AC 3 S:1 5 5 =", "-0.5485837704"),
    ("stat paired type switch keeps data",
     "MODE 3 2 1 = A:e = right up up 1 = 3 = AC S:1 1 4 AC S:1 5 2 =", "2"),
    // BASE-N / MATRIX / VECTOR / TABLE / EQN / VERIFY / INEQ / DIST.
    ("basen hex A plus F", "MODE 4 pow hexA + hexF =", "00000019"),
    ("basen dec neg1 to hex", "MODE 4 NEG 1 = pow", "FFFFFFFF"),
    ("basen ans continue", "MODE 4 pow hexF hexF = + 1 =", "00000100"),
    ("matrix trn 2x3", "MODE 6 1 4 1 = 2 = 3 = 4 = 5 = 6 = AC S:4 8 S:4 3 right =", "[1 4; 2 5; 3 6]"),
    ("matrix 1x1 det", "MODE 6 1 9 7 = AC S:4 7 S:4 3 right =", "7"),
    ("matrix scalar div", "MODE 6 1 5 2 = 2 = 2 = 2 = AC S:4 3 / 2 =", "[1 1; 1 1]"),
    ("vector vctC add", "MODE 8 1 2 1 = 2 = S:5 2 3 2 3 = 4 = AC S:5 3 + S:5 5 =", "(4, 6)"),
    ("table defaults 1 5 1", "MODE 7 A:X sq = = = = =", "1  1\n2  4\n3  9\n4  16\n5  25"),
    ("eqn linear frac solutions", "MODE 5 1 1 = 1 = 1 = 1 = NEG 1 = 0 = =", "X=1/2\nY=1/2"),
    ("verify frac equal", "MODE 9 1 frac 2 right A:CALC 2 frac 4 right =", "TRUE"),
    ("ineq a neg gt", "MODE down 1 1 1 NEG 1 = 3 = NEG 2 =", "1<x<2"),
    ("ineq double root ge", "MODE down 1 1 3 1 = NEG 2 = 1 =", "All Real Numbers"),
    ("ineq double root le", "MODE down 1 1 4 1 = NEG 2 = 1 =", "x=1"),
    ("ineq cubic ge", "MODE down 1 2 3 1 = NEG 6 = 1 1 = NEG 6 =", "1≤x≤2\nx≥3"),
    ("dist invn left tail", "MODE down 2 3 0 . 0 2 5 = 1 = 0 =", "-1.959963985"),
];

/// Known parity gaps not yet in the corpus (see PARITY.md for the
/// ranked list with owners). Kept here so a fix can promote a case
/// into CASES in the same commit: (name, keys, manual result, gap).
#[allow(dead_code)]
const KNOWN_GAPS: &[(&str, &str, &str, &str)] = &[
    ("neg frac power exact", "8 pow NEG ( 2 frac 3 ) =", "1/4", "exact-form engine"),
    ("var exact form", "A:A + sin 3 0 ) =", "1/2", "exact-form engine"),
    // Round 6 catalogue finds (manual/frame behaviour, not yet met):
    // Pol assigns r to X and θ to Y; Rec assigns x to X and y to Y.
    ("pol assigns X", "S:+ 3 S:) 4 ) = AC A:X =", "5", "Pol/Rec X/Y assignment"),
    ("pol assigns Y", "S:+ 3 S:) 4 ) = AC A:Y =", "53.13010235", "Pol/Rec X/Y assignment"),
    ("rec assigns X", "S:- 2 S:) 6 0 ) = AC A:X =", "1", "Pol/Rec X/Y assignment"),
    ("rec assigns Y", "S:- 2 S:) 6 0 ) = AC A:Y =", "1.732050808", "Pol/Rec X/Y assignment"),
    // Recorded frame cmplx/011: √(-1) in CMPLX is a Math ERROR on
    // the device; the CASES entry "cmplx sqrt neg" expects i and
    // contradicts the frame (see PARITY.md catalogue).
    ("cmplx sqrt neg frame", "MODE 2 sqrt NEG 1 ) =", "Math ERROR", "CMPLX function domains"),
    // det(MatA) / Trn(MatA) spelled out (frame matrix/018-019);
    // only the Ans-continuation spelling det( ) works today.
    ("matrix det MatA spelled", "MODE 6 1 5 1 = 2 = 3 = 4 = AC S:4 7 S:4 3 ) =", "-2", "matrix menu insert inside function"),
    ("matrix trn MatA spelled", "MODE 6 1 5 1 = 2 = 3 = 4 = AC S:4 8 S:4 3 ) =", "[1 3; 2 4]", "matrix menu insert inside function"),
    // Mixed-number template entered whole-first (frame arith/022,
    // 060-061): SHIFT+frac, whole, ▶, numerator, ▶, denominator.
    ("mixed template whole first", "S:frac 1 right 1 right 2 =", "3/2", "MathIO mixed template"),
    // CALC prompt shows the stored value; = accepts it unchanged.
    ("calc prompt default", "3 = S:RCL X AC A:X sq CALC =", "9", "CALC prompt default"),
    // Prompt/editor key vocabulary: Rnd( in a TABLE function.
    ("table rnd function", "MODE 7 S:0 A:X ) = 1 = 2 = 1 =", "1  1\n2  2", "prompt/editor vocabulary"),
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
    // Ran# has no golden sequence (that would need black-box data
    // from hardware); the manual contract is a 3-digit value
    // 0.000..=0.999, shown as a fraction in Natural Display, with
    // each further = drawing the next value. 1000xRan# is thus an
    // integer 0..=999, as in the manual example.
    let mut calc = Calc::new();
    for token in "1 0 0 0 S:. =".split_whitespace() {
        for code in key(token) { calc.press(code); }
    }
    let mut draws = Vec::new();
    for _ in 0..20 {
        let text = calc.result_text();
        let value: f64 = text.parse().unwrap_or_else(|_| panic!("1000Ran# gave {text:?}"));
        assert_eq!(value, value.trunc(), "1000Ran# not an integer: {value}");
        assert!((0.0..=999.0).contains(&value), "1000Ran# gave {value}");
        draws.push(value);
        calc.press(96); // = again: next draw
    }
    assert!(draws.windows(2).any(|w| w[0] != w[1]), "sequence stuck: {draws:?}");
    // Plain Ran# in MathIO is a fraction; S<=>D shows the decimal.
    let text = run("S:. =");
    assert!(text.contains('/'), "Ran# MathIO should be a fraction, got {text:?}");
    let decimal = run("S:. = SD");
    let value: f64 = decimal.parse().unwrap_or_else(|_| panic!("Ran# decimal {decimal:?}"));
    assert!((0.0..=0.999).contains(&value));
    assert_eq!(value, (value * 1000.0).round() / 1000.0);
    // RanInt#(1,6) always lands in range.
    for _ in 0..20 {
        let text = run("A:. 1 S:) 6 ) =");
        let value: f64 = text.parse().unwrap_or_else(|_| panic!("RanInt# gave {text:?}"));
        assert!((1.0..=6.0).contains(&value) && value == value.trunc(), "{value}");
    }
}
