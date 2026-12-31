# fx-991ES PLUS clean-room parity audit

Black-box only: every claim below comes from the public manual
concepts, textbook results, and key-sequence golden tests in
`tests/manual_corpus.rs`. No firmware was read, copied, decompiled,
or used as an oracle.

## Corpus status (round 4, 2026-12-31)

- Manual key-sequence corpus: **474/474** (was 175/175 at `e0099e70`).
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
2. VERIFY only accepted `=`. SHIFT+3 now opens the relation menu
   (=, ≠, >, <, ≥, ≤), chained relations verify, and Ans is set to
   1 (True) / 0 (False) per the manual.
3. BASE-N base switching was missing: SHIFT+3 BASE menu and the
   direct SHIFT+x²/x^/log/ln (DEC/HEX/BIN/OCT) keys convert the
   displayed result or typed literal.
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

## Remaining known gaps, ranked

### Owned by other round-4 workstreams (do not fix here)

1. **BCD / decimal rounding.** Display rounding is binary-float
   based: Fix 0 of 2.5 shows `2` (manual: `3`, half-up), Sci 2 of
   9999 shows `10×10^3` (manual: `1.00×10^4`, mantissa carry), and
   10-significant-digit results can differ in the last digit from
   the device's 15-digit BCD arithmetic. Corpus cases for these are
   parked in `KNOWN_GAPS` in `tests/manual_corpus.rs`.
2. **Ran# / RanInt#.** ALPHA+. (RanInt#) does not insert; Ran#
   should be a 3-digit pseudo-random fraction in MathIO (displayed
   as a fraction), with the device's sequence/reset behaviour.
3. **STAT data editor.** Entry is prompt-based; the device's
   spreadsheet editor (cursor editing of entered rows, row
   insert/delete, FREQ column editing in place) is not reproduced.
4. **MATRIX editor.** Same: prompt-based entry instead of the
   device's element editor screen.

### Unowned / next rounds

5. **Exact-form coverage.** Negative fractional powers display
   decimal (`8^(-2/3)` → `0.25`, manual exact `1/4`); expressions
   containing variables lose exact form (`A+sin(30)` with A=0 →
   `0.5`, not `1/2`); nested radicals, exact log forms beyond
   integer results, and π-form range limits (|x| < 10^5 per manual)
   are only partially modelled. Gra inverse-trig exact results can
   display as fractions (`100/3`) where the device shows a decimal.
6. **Scientific constants vintage.** The CONST table uses current
   CODATA values (e.g. N_A = 6.02214076×10^23, exact SI), while the
   fx-991ES PLUS manual table carries older values (N_A =
   6.02214179×10^23). Several constants therefore differ in the
   last digits from the device. Needs an explicit decision:
   device-faithful table vs modern values. Corpus constant cases
   currently only pin values that agree with both.
7. **CMPLX transcendentals.** sin/ln/e^ of a complex argument are
   Math/Syntax ERROR here; the exact device behaviour for each
   function in CMPLX mode is unverified against the manual and
   needs a function-by-function audit.
8. **Percent semantics.** Bare `100+10%` computes `100.1`
   (10% = 0.1). Whether the device treats a trailing percent after
   +/− as a percentage of the left operand is unverified; the
   manual examples only cover the `200-200×10%` form, which works.
9. **SOLVE fidelity.** Newton iteration from the guess only:
   root choice, "Can't Solve" conditions, L−R display precision,
   and the continue/restart prompt flow are approximations of the
   device's solver.
10. **CALC prompt order** is order-of-first-appearance; the
    device's exact prompt order for multi-variable expressions is
    unverified. CALC/SOLVE availability per mode is not audited.
11. **Input limits and stack.** The 99-byte input limit, nesting/
    stack limits (Stack ERROR), and argument-count errors are not
    modelled; very long expressions are accepted.
12. **Underflow.** Nonzero results below 1e-99 display in
    scientific form instead of flushing to 0 as the manual's
    calculation range implies.
13. **Display/indicators.** Screen indicators, expression
    scrolling, result continuation markers, contrast adjustment,
    and OFF behaviour are host/render concerns outside the corpus;
    only result text is pinned.
14. **TABLE/STAT/EQN prompt editing.** Re-entering a mode to edit
    previous coefficients/functions, and arrow-key editing inside
    prompts, are only partially reproduced (see also gaps 3–4).
15. **VERIFY with variables / Ans in relations** and the 99-byte
    VERIFY limit are untested against the manual.

## How to promote a gap

Add the key sequence to `CASES` in `tests/manual_corpus.rs` with
the manual result, fix until green, and delete the gap entry here
(and from `KNOWN_GAPS` if parked there) in the same commit.
