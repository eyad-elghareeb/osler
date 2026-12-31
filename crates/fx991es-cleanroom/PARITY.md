# fx-991ES PLUS clean-room parity audit

Black-box only: every claim below comes from the public manual
concepts, textbook results, and key-sequence golden tests in
`tests/manual_corpus.rs`. No firmware was read, copied, decompiled,
or used as an oracle.

## Corpus status (round 5 STAT, 2026-12-31)

- Manual key-sequence corpus: **532 cases** (was 519 at round 4; the STAT completion workstream added 13: Distr P/Q/R/▶t including the manual's Fix-3 normalised-variate example, MinMax Q1/med/Q3, and the paired Sum items Σy²/Σy/Σx³/Σx²y/Σx⁴).
- Coverage now spans COMP (fractions/mixed/recurring/S⇔D, roots,
  logs, trig in Deg/Rad/Gra, hyperbolics, factorial/nPr/nCr,
  Pol/Rec, GCD/LCM, Int/Intg/Rnd, constants, conversions,
  CALC/SOLVE, multi-statement, ENG/Fix/Sci/Norm, DMS/DRG, calculus
  templates, memory/history/editing, errors/range), CMPLX
  (arg/Conjg/polar conversion and setup, exact forms), STAT (all
  eight types: 1-VAR, A+BX, _+CX2, lnX, e^X, A·B^X, A·X^B, 1/X,
  plus Sum/Var/MinMax/Reg/Distr tokens, x̂/ŷ, Q1/med/Q3,
  P(t)/Q(t)/R(t)/▶t, frequency column), BASE-N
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

13. **STAT completion (round 5).** The SHIFT+1 menu is the
    manual's: 1:Type 2:Data 3:Sum 4:Var 5:Reg (paired) /
    5:Distr (1-VAR) 6:MinMax on the calculation screen, with
    3:Edit inserted in the editor (shifting the rest up one).
    Distr offers 1:P( 2:Q( 3:R( 4:▶t — left tail, signed
    mean-to-t area, right tail, and the normalised variate
    (x−x̄)/σx — verified against the manual's Fix-3 example
    (▶t = −0.762, P(Ans) = 0.223). The Sum menu is the manual's
    eight items (Σx², Σx, Σy², Σy, Σxy, Σx³, Σx²y, Σx⁴; n is a
    Var item, not Sum — earlier numbering here was wrong and the
    corpus sequences were corrected), 1-VAR offering only Σx²/Σx.
    MinMax gained the 1-VAR quartiles Q1/med/Q3 (medians of the
    halves, median excluded when n is odd, frequencies expanded).
    Statistics now accumulate in Decimal15: sums (including
    Σx³/Σx²y/Σx⁴, saturating to a Math ERROR on range overflow
    rather than hiding the mean), means, centred second moments,
    σ/s square roots, quartile averaging, ▶t, and the regression
    normal equations / linearised fit (Linear and Inverse points
    are exact decimal transforms; ln/exp linearisations still
    seed from f64). Data cells themselves are still stored as
    f64 and taken at 15 significant digits on entry to the sums.

## Remaining known gaps, ranked

1. **Ran# sequence.** Format/range/reset contract matches the
   manual; the exact value sequence does not and cannot be fitted
   clean-room without black-box data from a real unit (see 11).
2. **Decimal core coverage.** Complex arithmetic, transcendentals
   and matrix determinant/inverse seed from f64 and round to 15
   digits; last-digit differences from the device's BCD
   arithmetic remain possible there. Statistics accumulate in
   decimal (round 5), but entered data cells are stored as f64
   (taken at 15 digits), the ln/exp regression linearisations
   seed from f64, and P/Q/R probabilities are f64 normal-CDF
   values rounded to 15 digits.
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
12. **STAT editor menu numbering.** The calculation-screen
    numbering (5:Reg/Distr, 6:MinMax) and the editor's 3:Edit are
    manual-documented; whether the editor menu orders MinMax
    before Reg/Distr (6:MinMax 7:Reg/Distr, as implemented) or
    mirrors the calculation screen shifted by Edit
    (6:Reg/Distr 7:MinMax) is unverified. Quartiles with a
    fractional frequency use the cumulative-frequency-ratio rule;
    the device's exact behaviour there is unverified.
13. **Angle( extension.** `Angle(` remains evaluable as a
    documented extension; it is not on the VECTOR menu and the
    manual has no such function.

## How to promote a gap

Add the key sequence to `CASES` in `tests/manual_corpus.rs` with
the manual result, fix until green, and delete the gap entry here
(and from `KNOWN_GAPS` if parked there) in the same commit.
