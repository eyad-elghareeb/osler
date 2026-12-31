# fx-991ES PLUS clean-room parity audit

Black-box only: every claim below comes from the public manual
concepts, textbook results, and key-sequence golden tests in
`tests/manual_corpus.rs`. No firmware was read, copied, decompiled,
or used as an oracle.

## Corpus status (round 5, 2026-12-31)

- Manual key-sequence corpus: **589 cases** (519 after round 4; round 5 added all 40 scientific constants, percent semantics, CALC/SOLVE prompt flow, and the 99-byte/stack limits).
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
    the manual's seven items (no Angle — see gap 9 below);
    remaining editor residuals are listed below.

## Fixed in round 5 (constants / limits / semantics)

1. **Scientific constants vintage — device parity wins.** The
   manual states "The values are based on CODATA recommended
   values (March 2007)", so the CONST table now carries that
   vintage (CODATA 2006: N_A = 6.02214179×10^23,
   h = 6.62606896×10^-34, k = 1.3806504×10^-23,
   G = 6.67428×10^-11, ...) instead of current CODATA / exact-SI
   values. Do not "modernise" it. All 40 displayed values are
   pinned in the corpus. Vm is the March 2007 table's molar
   volume of an ideal gas at 273.15 K, 101.325 kPa
   (0.022413996 m^3/mol); newer editions quoting 100 kPa differ.
   Stored digits are the public recommended values of that
   vintage — the device's internal digits are not published, so
   10-significant-digit display is what is pinned.
2. **Percent semantics verified.** Bare percent is a postfix
   divide-by-100 (manual priority 3, addition/subtraction 11th):
   200+10% = 200.1, 200-10% = 199.9, 200×10% = 20,
   660/880% = 75. It is not a percentage of the left operand —
   the manual's increase/discount examples spell out
   2500+2500×15% = 2875 and 3500-3500×25% = 2625 precisely
   because the bare form does not do that.
3. **99-byte input limit.** Input that would exceed 99 device
   bytes is refused whole (input stops; it is not an error), in
   the expression (including VERIFY), prompts, and editors. One
   byte per numeral/symbol/function token; an inserted constant
   or conversion counts as the single command it came from, not
   its stored numeric expansion.
4. **Stack ERROR.** Bracket/function nesting (and unary-minus
   chains) deeper than 24 levels is a Stack ERROR at `=`; 24
   levels still evaluates, and flat expressions are bounded by
   the byte limit instead. Wrong argument counts (sin(),
   sin(1,2), GCD(1), ...) are Argument ERROR.
5. **CALC prompt order and forms.** Prompts follow order of
   first appearance, not alphabetical (B-A prompts B first; the
   manual's SOLVE example Y=AX²+B prompts Y, A, B, which rules
   out alphabetical order for these prompts). Adjacent variables
   (AX) are implicit multiplication and each prompts. The
   equality form A=B+C prompts for the right-hand variables and
   assigns A; multi-statements prompt once and execute per `=`;
   prompts show the current value and empty `=` keeps it. CALC
   is COMP/CMPLX only.
6. **SOLVE fidelity.** COMP only. Non-solution variables prompt
   in appearance order before the initial guess; empty guess
   uses the solution variable's current value. The
   `equation, Y` syntax solves for Y and assigns it; no X and
   no specified variable (or a specified variable absent from
   the equation) is Variable ERROR. The manual's forbidden
   functions in an equation (degree sign, d/dx, integral, Pol,
   Rec) are Syntax ERROR. Newton iteration runs in batches: a
   cycling/non-converging equation shows the manual's
   "Continue: [=]" screen (`=` continues from the last iterate,
   AC cancels); Can't Solve is for zero derivative / undefined
   values. The solution screen shows the decimal solution and
   L-R = (left side)-(right side) at the solution, and `=`/CALC
   on it re-prompts for the next set of values.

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
4. **CMPLX transcendentals.** sin/ln/e^ of a complex argument are
   Math/Syntax ERROR here; the exact device behaviour for each
   function in CMPLX mode is unverified against the manual and
   needs a function-by-function audit.
5. **SOLVE/CALC residuals.** The manual does not publish SOLVE's
   preset convergence count, so the Continue batch (20 Newton
   iterations) and the exact Can't Solve boundary are
   approximations; the L-R zero threshold (1e-12) is likewise
   ours. The solution screen shows variable, solution and L-R
   but not the equation line the manual shows. CALC prompt
   current-value display is modelled as value-plus-cursor; the
   device's exact prompt layout is not pinned by the corpus.
6. **Input-limit/stack residuals.** The manual does not publish
   per-function byte costs ("some functions require three to 13
   bytes") or this model's stack capacities, so template
   functions (integral/sum/derivative) count as one byte here,
   a hand-typed parenthesised long literal is undercounted like
   an inserted constant, and the 24-level nesting limit is the
   predecessor fx-991ES manual's command-stack size, not a
   published fx-991ES PLUS figure. The numeric (10-level),
   matrix (3) and vector (5) stacks are not simulated beyond
   nesting depth. The cursor-shape change at 10 bytes remaining
   is a host/render concern, not modelled in the engine.
7. **Display/indicators.** Screen indicators, expression
   scrolling, result continuation markers, contrast adjustment,
   and OFF behaviour are host/render concerns outside the corpus;
   only result text is pinned.
8. **Editor/prompt residuals.** EQN coefficients restart entry
   from the first coefficient instead of editing in place;
   TABLE function re-entry and arrow-key editing inside prompts
   are only partially reproduced. STAT/MATRIX/VECTOR grid-editor
   behaviour beyond the corpus key sequences (scrolling windows,
   insert/delete edge cases) is not exhaustively pinned.
9. **Angle( extension.** `Angle(` remains evaluable as a
   documented extension; it is not on the VECTOR menu and the
   manual has no such function.

## How to promote a gap

Add the key sequence to `CASES` in `tests/manual_corpus.rs` with
the manual result, fix until green, and delete the gap entry here
(and from `KNOWN_GAPS` if parked there) in the same commit.
