# fx-991ES PLUS clean-room parity audit

Black-box only: every claim below comes from the public manual
concepts, textbook results, and key-sequence golden tests in
`tests/manual_corpus.rs`. No firmware was read, copied, decompiled,
or used as an oracle.

## Corpus status (round 4, 2026-12-31)

- Manual key-sequence corpus: **519 cases** (was 175/175 at `e0099e70`, 474 after the corpus expansion; Ran#/EQN/VERIFY/BASE-N, STAT-editor and MATRIX/VECTOR-editor workstreams added the rest, plus 2 promoted BCD cases).
- Coverage now spans COMP (fractions/mixed/recurring/S⇔D, roots,
  logs, trig in Deg/Rad/Gra, hyperbolics, factorial/nPr/nCr,
  Pol/Rec, GCD/LCM, Int/Intg/Rnd, constants, conversions,
  CALC/SOLVE, multi-statement, ENG/Fix/Sci/Norm, DMS/DRG, calculus
  templates, memory/history/editing, errors/range), CMPLX
  (arg/Conjg/polar conversion and setup, exact forms), STAT (all
  eight types: 1-VAR, A+BX, _+CX2, lnX, e^X, A·B^X, A·X^B, 1/X,
  plus Sum/Var/MinMax/Reg tokens, x̂/ŷ, frequency column), BASE-N
  (all bases, logical ops, prefixes, base switching), EQN (2-var,
  3-var, quadratic, cubic, singular systems), MATRIX, VECTOR,
  TABLE (f(x) and f(x),g(x)), VERIFY (all six relations, chains),
  INEQ (quadratic/cubic, all relations), DIST (all seven types).
- The corpus asserts the **display text** only. Pixel-level MathIO
  layout, indicators (D/R/G, Fix/Sci, M, STO/RCL), scrolling, and
  contrast are covered, if at all, by unit tests — not by this
  corpus. A green corpus is not a claim of 100% device parity.

## Fixed in round 4 (found by expanding the corpus)

1. ALPHA-layer functions were unreachable: GCD (ALPHA×), LCM (ALPHA÷),
   Int (ALPHA+), Intg (ALPHA−), and the M variable (ALPHA M+) now
   insert; GCD/LCM reject non-integer/out-of-range arguments with
   Math ERROR instead of truncating.
2. VERIFY only accepted `=`. SHIFT+3 and SHIFT+6 both open the
   relation menu (=, ≠, >, <, ≥, ≤), chained relations verify,
   results display TRUE/FALSE, and Ans is set to 1 / 0 per the
   manual. Syntax precautions (empty side, operator inside
   parentheses, mixed directions, ≠ combined with another
   operator, Pol/Rec/÷R, relational input outside VERIFY) are
   Syntax ERROR; variables stand for their stored values.
3. BASE-N base switching was missing: SHIFT+3 BASE menu and the
   direct SHIFT+x²/x^/log/ln (DEC/HEX/BIN/OCT) keys convert the
   displayed result or typed literal. Ranges are the manual's:
   BIN 16-bit sign-extended, DEC/HEX/OCT 32-bit, zero-padded
   display, and/or/xor/xnor/Not/Neg at the mode's width, overflow
   and division by zero Math ERROR, division truncates toward
   zero, d/h/b/o literal prefixes. Converting a result that does
   not fit BIN's 16 bits is a Math ERROR and keeps the old base.
4. CALC prompted only for X. It now prompts for every variable in
   the expression, in order of first appearance.
5. Multi-statement expressions (`1+1:2+2`) were a Syntax ERROR;
   each `=` now executes the next statement with Ans carrying over.
6. Results of magnitude ≥ 1e100 displayed instead of Math ERROR
   (manual calculation range); checked in scalar arithmetic and
   function results.
7. Exact trig had no Gra branch (`cos(100)` in Gra showed
   6.12×10^-17) and inverse trig had no exact form in Rad
   (`asin(0.5)` showed a decimal, not π/6). Both fixed, including
   Deg/Gra inverse forms.
8. °′″ on a DMS result did not toggle back to decimal.
9. EQN singular systems always said "No Solution"; consistent
   dependent systems now say "Infinite Solutions" (2-var and 3-var).
   Quadratic roots display in exact fraction/√ form in Natural
   Display for integer coefficients, a double root shows one X=,
   the X/Y-Value Minimum/Maximum follows, complex roots follow
   the CMPLX a+bi / r∠θ setting, and a = 0 in a quadratic/cubic
   is a Math ERROR. Cubic roots are ordered real-first, then the
   complex pair (+im before −im). AC in the Coefficient Editor
   clears coefficients and stays; AC/`=` on a solution returns to
   the editor (entry restarts at the first coefficient — the
   device keeps coefficients editable in place).
10. **15-digit decimal core (BCD).** `Decimal15` carries the exact
    15-significant-digit value (round-half-up, ±99 exponent range,
    overflow Math ERROR, underflow below 1e-99 flushes to zero,
    exact integer sqrt) for real + − × ÷, integer powers, percent,
    factorial/nCr/nPr, √, Int/Intg/Rnd, literals, π/e, Ans/
    variables and M+/M−; display rounds half-up from it (Fix 0 of
    2.5 is `3`, Sci mantissa carry works). Matrix/vector scaling,
    products, dot and cross products compute elementwise in
    decimal. Complex arithmetic, transcendentals, statistics and
    matrix determinant/inverse still seed from f64 and round to
    15 digits — a residual last-digit risk, not full BCD there.
11. **Ran# / RanInt#.** Ran# is a 3-digit pseudo-random fraction
    0.000–0.999 (fraction display in Natural Display, S⇔D for the
    decimal; `1000×Ran#` an integer 0–999; `=` again draws the
    next). RanInt#(a, b) on ALPHA+`.` draws an integer in a..=b;
    non-integer arguments are Argument ERROR, a > b or |a|, |b| or
    b − a over 1×10^10 is Math ERROR. Both draw from one
    per-calculator sequence: AC and mode changes do not reseed, a
    full reset (CLR All / fresh calculator) restarts it, and the
    result lands in Ans/PreAns like any other. **The sequence
    itself will not match a real unit**: the manual documents only
    the format/range contract; the ROM seed/algorithm are not
    public and fitting them would need black-box sequence data
    from hardware. Ours is xorshift64* with our own seed.
12. **STAT and MATRIX/VECTOR data editors.** Grid editors replace
    prompt-only entry: STAT x/y/FREQ columns with cursor editing,
    line insert/delete and delete-all; MATRIX (up to 3×3) and
    VECTOR (2/3-dim) grids with wrap-around cell entry, arrow
    commit/move, DEL cell edit/clear, Data re-entry, and
    det/Trn/Abs wrapping the displayed result. The VECTOR menu is
    the manual's seven items (no Angle — see gap 12 below);
    remaining editor residuals are listed below.

## Remaining known gaps, ranked

1. **Ran# sequence.** Format/range/reset contract matches the
   manual; the exact value sequence does not and cannot be fitted
   clean-room without black-box data from a real unit (see 11).
2. **Decimal core coverage.** Complex arithmetic, transcendentals,
   statistics and matrix determinant/inverse seed from f64 and
   round to 15 digits; last-digit differences from the device's
   BCD arithmetic remain possible there.
3. **Exact-form coverage.** Negative fractional powers display
   decimal (`8^(-2/3)` → `0.25`, manual exact `1/4`); expressions
   containing variables lose exact form (`A+sin(30)` with A=0 →
   `0.5`, not `1/2`); nested radicals, exact log forms beyond
   integer results, and π-form range limits (|x| < 10^5 per manual)
   are only partially modelled. Gra inverse-trig exact results can
   display as fractions (`100/3`) where the device shows a decimal.
4. **Scientific constants vintage.** The CONST table uses current
   CODATA values (e.g. N_A = 6.02214076×10^23, exact SI), while the
   fx-991ES PLUS manual table carries older values (N_A =
   6.02214179×10^23). Several constants therefore differ in the
   last digits from the device. Needs an explicit decision:
   device-faithful table vs modern values. Corpus constant cases
   currently only pin values that agree with both.
5. **CMPLX transcendentals.** sin/ln/e^ of a complex argument are
   Math/Syntax ERROR here; the exact device behaviour for each
   function in CMPLX mode is unverified against the manual and
   needs a function-by-function audit.
6. **Percent semantics.** Bare `100+10%` computes `100.1`
   (10% = 0.1). Whether the device treats a trailing percent after
   +/− as a percentage of the left operand is unverified; the
   manual examples only cover the `200-200×10%` form, which works.
7. **SOLVE fidelity.** Newton iteration from the guess only:
   root choice, "Can't Solve" conditions, L−R display precision,
   and the continue/restart prompt flow are approximations of the
   device's solver.
8. **CALC prompt order** is order-of-first-appearance; the
   device's exact prompt order for multi-variable expressions is
   unverified. CALC/SOLVE availability per mode is not audited.
9. **Input limits and stack.** The 99-byte input limit (including
   VERIFY), nesting/stack limits (Stack ERROR), and argument-count
   errors are not modelled; very long expressions are accepted.
10. **Display/indicators.** Screen indicators, expression
    scrolling, result continuation markers, contrast adjustment,
    and OFF behaviour are host/render concerns outside the corpus;
    only result text is pinned.
11. **Editor/prompt residuals.** EQN coefficients restart entry
    from the first coefficient instead of editing in place;
    TABLE function re-entry and arrow-key editing inside prompts
    are only partially reproduced. STAT/MATRIX/VECTOR grid-editor
    behaviour beyond the corpus key sequences (scrolling windows,
    insert/delete edge cases) is not exhaustively pinned.
12. **Angle( extension.** `Angle(` remains evaluable as a
    documented extension; it is not on the VECTOR menu and the
    manual has no such function.

## How to promote a gap

Add the key sequence to `CASES` in `tests/manual_corpus.rs` with
the manual result, fix until green, and delete the gap entry here
(and from `KNOWN_GAPS` if parked there) in the same commit.

## Recorded-frame corpus (lane A, 2026-12-31)

`tests/frame_corpus.txt` holds 264 recorded LCD final frames
(96x31 dots in the 512-byte VRAM layout) with their key sequences,
grouped arith/cmplx/engine-gaps/eqn/matrix/modes/shift/table.
`tests/frame_corpus.rs` replays each sequence through
`Calc::press`/`Calc::render` and ratchets exact matches and total
dot diff (`FRAME_REPORT=1` prints per-group counts, `=2` per case).

Measured on import (dev `cfe6392a`): **0/264 exact, 72,899 dot
diff**. After this lane's rendering fixes (9-row entry/result face,
6-row small/menu face, 2-wide cursor, full-cell parens, fraction
gaps, root-sign shape, indicator positions, two-column menus,
MODE-menu inverted boxes, TABLE prompts, BASE-N label, ALPHA
X/Y key correction, M+/STO evaluating the typed entry):
**79/264 exact, 46,392 dot diff**.

| group | before exact | after exact | before diff | after diff |
|---|---|---|---|---|
| arith | 0/68 | 44/68 | 12,449 | 2,981 |
| cmplx | 0/18 | 13/18 | 1,909 | 491 |
| engine-gaps | 0/16 | 3/16 | 3,216 | 1,265 |
| eqn | 0/6 | 0/6 | 2,269 | 1,841 |
| matrix | 0/48 | 0/48 | 25,056 | 20,812 |
| modes | 0/40 | 6/40 | 14,616 | 9,138 |
| shift | 0/60 | 13/60 | 11,545 | 8,527 |
| table | 0/8 | 0/8 | 1,839 | 1,337 |

Remaining top diffs: matrix/vector and EQN/STAT grid editors
(bracket + cell layout not yet device-shaped), STAT editor,
MODE/SETUP menu glyph details, surd-result forms in engine-gaps,
fraction-template cursor staying in the denominator
(`1/2+1/3` entry), and blink-phase cursor snapshots (a few cases
differ only by the 2-wide cursor bar).

## Round 5 (2026-12-31, other-agent corpus integrated)

- Imported 264 recorded LCD final frames (arith/cmplx/engine-gaps/
  eqn/matrix/modes/shift/table) as `tests/frame_corpus.rs` ratchet.
  Before: **0/264 exact, 72,899 dot diff**. After 9-row entry/result
  face, 6-row menu face, indicator/menu/TABLE-prompt fixes:
  **79/264 exact, 46,392 dot diff**. Not 100%: remaining diffs are
  concentrated in matrix/modes/stat editor faces and MathIO layout.
- Numeric core: complex components are 15-digit decimal end to end,
  Ran#/RanInt# store exact decimals, matrix det/inverse and STAT
  summaries are decimal. Ran# sequence is our seed, not proven to
  match hardware draws.
- Mode editors: EQN coefficient grid, six-glyph matrix cells, STAT
  row numbers, TABLE scroll clamp.
- Tests: 166 unit + frame corpus + 519-case manual corpus, green.
