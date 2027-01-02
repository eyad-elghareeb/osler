# fx-991ES PLUS clean-room parity audit

Black-box only: claims below come from public manual concepts,
textbook results, key-sequence golden tests in
`tests/manual_corpus.rs`, and recorded LCD final frames observed
through key sequences. No firmware code was read, copied, or
decompiled, and no ROM is bundled.

## Corpus status (round 4, 2026-12-31)

- Manual key-sequence corpus: **668 cases** after round 7 lane C (570 before it) (519 at round 5; round 6 catalogue pins added 51: memory/Ans/history/menu-cancel, DMS, display thresholds, CMPLX Fix/polar, STAT paired tokens + quadratic x̂, BASE-N/MATRIX/VECTOR/TABLE/EQN/VERIFY/INEQ/DIST leftovers). Was 175/175 at `e0099e70`, 474 after the corpus expansion; Ran#/EQN/VERIFY/BASE-N, STAT-editor and MATRIX/VECTOR-editor workstreams added the rest, plus 2 promoted BCD cases.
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
2. VERIFY only accepted `=`. SHIFT+6 opens the (round 7 recorded:
   SHIFT+3 is eaten in VERIFY)
   relation menu (=, ≠, >, <, ≥, ≤), chained relations verify,
   results display TRUE/FALSE, and Ans is set to 1 / 0 per the
   manual. Syntax precautions (empty side, operator inside
   parentheses, mixed directions, ≠ combined with another
   operator, Pol/Rec/÷R, relational input outside VERIFY) are
   Syntax ERROR; variables stand for their stored values.
3. BASE-N base switching was missing: the direct unshifted
   x²/x^/log/ln (DEC/HEX/BIN/OCT) keys convert the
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
4. **Scientific constants vintage — resolved in round 7 lane C.**
   The CONST table now carries the device's own values, measured
   black-box from the displayed results plus residual probes for
   digits past the 10-digit display (see the round-7 section).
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

## Round 6 MATRIX lane (2026-12-31)

- MATRIX/VECTOR recorded frames: **0/48 exact, 19,233 dot diff**
  -> **48/48 exact, 0 dot diff**; total corpus 79/264 -> 127/264
  exact, 44,992 -> 25,719 dot diff (ratchet updated).
- Pickers read `Matrix?`/`Vector?`; the dimension prompt is
  `MatA(m×n) m×n?` with items 1-6 shown and 7-9 under the scroll
  indicator (vector: `VctA(n) n?`, items 1:3/2:2, unrecorded).
- Editor and Ans result share the device grid: small letter/`Ans`
  label, bracketed six-position cells (28-dot column pitch,
  scientific cells spend two positions on the tiny ×10 block, a
  negative exponent's minus over it), highlighted element
  inverted, its full value (or typed input) on the entry line.
  A vector is one horizontal row. Arrows move the Ans highlight.
- AC out of the editor is a blank expression with cursor and Ans
  untouched on the result line; det/Trn/Abs take the name inside
  (`det(MatA)`), they do not wrap an implicit operand there.
  Manual-corpus sequences updated to the recorded key flow.
- Remaining matrix gaps are unrecorded behaviour: MatB/MatC and
  VctB/VctC label glyphs, the vector dimension title, typing
  (uncommitted) cell/entry-line scrolling, 1-column grids,
  LineIO matrix results, and AC/operator continuation from the
  Ans grid.

## Round 6 STAT/EQN lane (2026-12-31)

Black-box only, from the recorded frames and manual behaviour.
Before this lane: **79/264 exact, 46,392 dot diff** (eqn 0/6,
2,061; STAT editor frames stat-03..08/23/24 at 415–825 each).
After: **106/264 exact, 36,499 dot diff** (eqn **6/6 exact, 0**;
modes 6/40 → 24/40, 9,138 → 2,679; arith 44/68 → 47/68 as a
side effect of the menu-face glyph fixes; no group regressed).

- **STAT data editor** is now the recorded grid, not text lines:
  vertical separators x=10/38/66/94, headers and row numbers in
  the 3x5 editor face, three rows on a 6-row pitch, values
  right-aligned ending x=35/63/91, cursor cell a solid inverted
  rectangle with the stored value knocked out, typed input on
  the bottom entry line. All eight recorded editor frames exact.
- **EQN type menu** is a single column of formula items
  (anX+bnY=cn with subscript n, aX²+bX+c=0, aX³+bX²+cX+d=0);
  menus with items wider than a half-LCD column stack likewise.
- **EQN coefficient editor** is the recorded grid: a/b/c headers,
  row numbers for simultaneous systems, left/right frame
  verticals with corner ticks, inverted cursor cell, bottom
  entry line (typed value left, cursor value right).
- **EQN solutions page one at a time**: label on the entry line,
  value bottom-right, scroll-down indicator while more follow;
  `=`/▼ advances and returns to the editor after the last page,
  AC returns at once, ▲ goes back. Recorded X=2 page exact.
- **STAT menus corrected to the recorded numbering**: type menu
  (`3:_+CX²`, `4:ln X`, italic e in e^X, pointed A in 1-VAR,
  rounded A/B/C), editor menu is only Type/Data/Edit, calc menu
  Type/Data/Sum/Var/(Reg)/Distr/MinMax, Sum has no `n` (Var 1:n),
  1-VAR MinMax carries Q1/med/Q3, and the Distr submenu
  (P(/Q(/R(/t) exists. Q1/Med/Q3 compute (Tukey hinges over the
  frequency-expanded x data) and P/Q/R/t evaluate (standard
  normal probabilities; t = (value − x̄)/σx). All recorded STAT
  menu frames exact; the STAT calculation screen shows Ans
  bottom-right when nothing is typed, as recorded.
- Menu-face glyphs measured from the frames: s/y/p/Z/Σ/σ/²/³ in
  the 6-row face, x̄/ȳ merged into one cell in draw_text, and
  private-use placeholders for the menu-only variants (subscript
  n, pointed/rounded A/B/C, italic e, full-width hyphen) so the
  flat face keeps its own shapes.

Remaining STAT/EQN gaps, ranked:

1. STAT token entry screens (x̄/ȳ/σx/Σx/minX typed on the
   calculation screen) still differ 8–58 dots: the MathIO entry
   layout for combining-macron and Σ/σ tokens, not the editor.
2. Four-column EQN grids (3 unknowns, cubic) and the FREQ column
   header have no recorded frame; column pitch/header position
   are inferred (20-dot pitch, centred FREQ), unverified.
3. Solution pages beyond the first (X1=/X2= subscripts, X/Y-Value
   Minimum/Maximum labels, fraction/radical values) and the
   No/Infinite Solution message screen are unrecorded; paging
   behaviour is manual-based, label shapes inferred.
4. Quartile convention (Tukey hinges) and Distr P/Q/R/t
   definitions are manual-based, not pinned by a recorded frame
   or a manual worked example in the corpus.
5. Editor cells in scientific form (×10^ exponent layout),
   two-digit row numbers, and values wider than six editor
   glyphs are inferred from the matrix-editor cell format, not
   recorded for STAT/EQN.
## Round 6 modes/table lane (2026-12-31)

Black-box only, from the recorded frames and manual concepts.
Before this lane: **79/264 exact, 46,392 dot diff** (modes 6/40,
9,097; table 0/8, 1,337). After: **101/264 exact, 39,286 dot
diff** (modes 13/40, 6,679 — all of it STAT editor/menu cases,
the non-STAT mode screens are exact; table 7/8, 428).

- MODE menu is dot-exact: 7-row menu face, names 9 dots in from
  the column edge, digit cut out of the inverted box's five
  middle rows (1-8 shown; 9:VERIFY below the fold).
- BASE-N entry has no DEC/HEX/OCT/BIN picker: MODE 4 lands on
  the DEC calculation screen (cursor, Dec label, 0 result), and
  x²/x^/log/ln unshifted are the DEC/HEX/BIN/OCT keys (their
  SHIFT functions stay available). This supersedes the round-4
  SHIFT+key description; manual-corpus BASE-N sequences were
  rewritten to the recorded key flow. Hex result A and Bin's
  plain i are their measured shapes; BIN conversion refusal
  (16-bit) now applies to the direct keys too.
- TABLE defaults to f(x),g(x): g(X)= is prompted (empty = f
  only, 20-row cap), including after CLR Setup. Prompt faces
  are exact: f/g label + typed function with 2-wide cursor (no
  placeholder box, postfix ² cursor back on the baseline),
  Start?/End?/Step? label with the default on the result line,
  typing replaces the label while the default stays.
- EQN type menu is one item per row with subscript n and raised
  ²/³; Matrix?/Vector? picker titles; SHIFT+1/4/5 are eaten
  outside STAT/MATRIX/VECTOR (recorded frames).
- Remaining in this lane: table/008 is the "AC Break" generation
  screen captured mid-generation — a timing snapshot; the
  steady-state table screen has no recorded frame yet, so its
  column layout/scroll face is still modelled, not measured.
  STAT editor/menu diffs (6,679) are the other lane's.
## Round 6 SHIFT/ALPHA/CONST lane (2026-12-31)

Black-box only: manual concepts and the recorded frames. No
firmware, ROM, oracle, or disassembly was used.

Before (base `ed133e93`): **79/264 exact, 46,392 dot diff**;
shift group **13/60 exact, 8,527 dot diff**.
After: **139/264 exact, 34,861 dot diff**;
shift group **54/60 exact, 457 dot diff**.

After, by group (shift before: 13/60 exact, 8,527 diff):

| group | exact | dot diff |
|---|---|---|
| arith | 58/68 | 1,947 |
| cmplx | 16/18 | 467 |
| engine-gaps | 3/16 | 1,257 |
| eqn | 0/6 | 2,061 |
| matrix | 0/48 | 19,218 |
| modes | 7/40 | 8,153 |
| shift | 54/60 | 457 |
| table | 1/8 | 1,301 |

Implemented from the recorded frames:

- CONST inserts the constant symbol (`m_p`, `h`, `N_A`, `µ0`, `α`,
  …) with a subscript, not a parenthesised literal; evaluation
  expands the symbol boundary-aware. Four device values are
  frame-proven and used: m_p `1.672621898e-27`, h
  `6.62607004e-34`, α `7.2973525664e-3`, N_A `6.022140857e23`
  (an older CODATA vintage than current SI values; the other
  constants still carry current CODATA values and may differ in
  the last digits — not frame-proven).
- Scientific notation entry/result layout: small `×10` mark,
  full-size entry exponent, 6-row top-aligned result exponent,
  negative result exponent as a bar over the `×10`.
- MODE/ALPHA+MODE menu exact (inverted 5x5 number faces, menu
  letter glyphs); CLR/CONSTANT/CONVERSION list faces with title
  row and CONST/CONV two-digit slots; DRG menu `1:° 2:ʳ 3:ᵍ`.
- Mode-gated SHIFT menus: SHIFT+1/4/5 in COMP do nothing (STAT /
  MATRIX / VECTOR menus only in their modes); ALPHA+digit does
  nothing; STO/RCL eat a following non-variable key.
- Reset All asks first (`Reset All? [=]:Yes [AC]:Cancel`), then
  shows `Reset All / Press [AC] Key`; AC backs out.
- Empty parenthesis arguments show no placeholder box; template
  slots (fraction/root/exponent/log base) do, with a solid cursor
  bar in the box. Entry line stays as typed after `=`.
- Measured templates: inverse-trig superscript `-1`, `Abs(□)`
  bars, recurring-mark overlined box, `nPr`/`nCr` alone,
  `10^□`/`e^□`, `∛(`/`√[` root boxes, fraction-key-alone boxes,
  tall `Σ(`/log-base limit+argument boxes, tall `d/dx(□,x=□)`.
- Glyph/near-miss fixes: binary vs unary minus width, M indicator
  position, `#`, `r`, `G`, `d`, `L`, `m`, `h`, `N`, `µ`, `α`,
  menu-face `? p P R K s ~ ° ʳ ᵍ`, leading `% , : =` as text.

Remaining shift diffs (457 total):

- `shift/203` CONST 33 `µ0` (218) and `shift/106` radians sine
  (208): recorded frames show the entry with no result despite a
  final `=`; treated as recording anomalies, not device behaviour
  to imitate without more evidence.
- `shift/040` `³` alone (21): placeholder-base box/cursor shape.
- `shift/030`/`031` `10^`/`e^` (4 each) and `shift/029`
  fraction alone (2): cursor blink-phase dots.

Tests: 166 unit + frame corpus ratchet (139 exact / 34,861 diff)
+ 519-case manual corpus, green. Not 100%: matrix/vector, EQN
and STAT editors remain the largest gaps, outside this lane.
## Round 6, arith lane (2026-12-31)

Recorded frames, arith group: **44/68 exact, 2,981 dot diff →
68/68 exact, 0 dot diff**. Whole corpus on this branch:
79/264, 44,992 → **112/264, 39,414** (cmplx 16/18, engine-gaps
7/16, shift 15/60 also improved; matrix +2 dots and the shift
CONST cases +~90 dots from the scientific layout, whose entry
still shows the numeric text instead of the constant symbol —
a shift-lane gap).

Template-box semantics now match the recordings: a denominator
or exponent captures operators typed at its end (`1/2+1/3` is
1/(2+1/3), `2^3+4` is 2^(3+4); ▶ exits), fraction and mixed
templates open empty with ▶ stepping whole→numerator→
denominator, `)` inside a radical is a literal (Syntax ERROR),
and manual-corpus sequences were corrected to the physical
▶-exit form. Rendering: binary minus full width vs narrow sign,
`y` in the 6-row face, small ×/÷, root body one column left,
mixed whole part small, compact ×10^ (full-face entry exponent,
small result exponent), recurring-decimal overline, tall entry
beside its result, wide entry head-truncated with a scroll
triangle, unclosed plain paren stays unclosed. Keys: ALPHA+digit
and SHIFT+4/5 outside MATRIX/VECTOR are eaten, a non-variable
key after STO/RCL is eaten, M indicator one dot right.
## Round 6 lane CMPLX/ENGINE-GAPS (2026-12-31)

Black-box frame work on the cmplx and engine-gaps groups only.
Before: cmplx **13/18 exact, 491 dot diff**; engine-gaps
**3/16 exact, 1,265 dot diff**; total 79/264, 46,392.
After: cmplx **17/18 exact, 12 dot diff**; engine-gaps
**13/16 exact, 157 dot diff**; total **103/264, 42,818**
(ratchet updated to match).

- Binary minus draws five dots wide; the unary sign stays three
  (the wide glyph arm was unreachable). Fixes the `(1+i)(1-i)`
  entry and the `3-4i` entry/result.
- The radicand sits one dot left, under the vinculum, in both the
  entry and the result, and the small (fraction-slot) root sign's
  junction drop is four rows with the vertex column running to
  the bottom. Surd results `2√2`, `√2`, `√2/2`, `√6/3`,
  `2√2/3`, `√10/5`, `√2/4` are now frame-exact.
- The cursor after a closing paren is claimed in the gap after
  its cell (`(1+i)` entry exact), and the cursor in an empty
  template slot is the slot's left edge drawn solid, so the
  empty-exponent power template (`1+2^`) is exact; text beside
  the template already sat on the base row.
- A `)` key inside a radical box is a literal glyph the
  vinculum grows to cover, not the box's close, and `=` then
  reports Syntax ERROR (the recorded cmplx/011 and
  engine-gaps/008 frames are the Syntax screen plus the CMPLX
  indicator, not Math ERROR as first labelled). The editor
  stores a marker distinct from the ▶-exit close; manual-corpus
  key sequences now exit radicals with ▶ as on the device.
  The 6-row `y` glyph is corrected to the recorded Syntax
  screen shape.
- Remaining in these groups: cmplx/016 and engine-gaps/003
  differ only by the 2-wide cursor bar (blink-phase snapshot,
  12 dots each), and engine-gaps/015/016 recorded frames show
  no result and no result indicator after `=` (86/59 dots,
  all of it our √15/5 / √3/4 result) — no display rule
  distinguishes them from the exact √10/5 frame, so they are
  left as recorded-frame gaps rather than blanking a result.
  Literal-`)` handling covers the main expression editor;
  prompt/editor sub-inputs (TABLE f(x), grid cells) still store
  a plain `)`.
## Capability catalogue (round 6, 2026-12-31)

Audit of `src/state.rs` key handling against the manual corpus and
the recorded-frame corpus. Status marks, per capability:

- **C** corpus-pinned: a `tests/manual_corpus.rs` case asserts the
  display text (570 cases, all passing).
- **F** frame-covered: a sequence exists in `tests/frame_corpus.txt`
  (264 frames, **79/264 exact** at `ed133e93`; measured dot diff
  44,992 — the round-5 table above says 46,392 and is stale).
  F does **not** mean pixel-exact; per-group exact counts are in
  the table above (arith 44/68, cmplx 13/18, shift 13/60,
  modes 6/40, engine-gaps 3/16, eqn/matrix/table 0).
- **I** implemented (code/unit tests) but pinned by neither corpus.
- **G** gap: missing, wrong, or unverified against the manual.

### Modes (MODE menu, ▼ for page 2)

| mode | entry | capabilities | status |
|---|---|---|---|
| COMP | MODE 1 | full expression engine (below) | C, F arith |
| CMPLX | MODE 2 | a+bi / r∠θ, i on ENG key, ∠ SHIFT+ENG and SHIFT+(-), arg/Conjg/▶r∠θ/▶a+bi (SHIFT+2), exact forms, CALC | C, F cmplx; G function domains (below) |
| STAT | MODE 3 | 8 types, grid editor, SHIFT+1 menus | C, F modes/stat; G Distr |
| BASE-N | MODE 4 | DEC/HEX/OCT/BIN, and/or/xor/xnor/Not/Neg, d/h/b/o prefixes, base switching | C, F modes (partial) |
| EQN | MODE 5 | 2-/3-unknown, quadratic, cubic, coefficient grid | C, F eqn 0/6 |
| MATRIX | MODE 6 | MatA/B/C to 3×3, det/Trn/Abs, inverse, MatAns | C, F matrix 0/48; G det(MatA) spelling |
| TABLE | MODE 7 | f(x) / f(x),g(x), Start/End/Step prompts, defaults 1/5/1 | C, F table 0/8 |
| VECTOR | MODE 8 | VctA/B/C 2–3 dim, Dot, cross (×), Abs, VctAns | C, F matrix (3 vector frames) |
| VERIFY | MODE ▼ 2 | = ≠ > < ≥ ≤, chains, TRUE/FALSE, Ans 1/0 | C |
| INEQ | MODE ▼ 1 | quadratic/cubic, 4 relations, coefficient grid editor | C, F |
| DIST | MODE ▼ 3 | Normal PD/CD, Inverse Normal, Binomial PD/CD, Poisson PD/CD (two menu pages), parameter prompts with retained defaults | C, F |

COMP engine: + − × ÷, implicit multiplication and its priority,
powers (right-assoc), ²/³/^-1, √/∛/nth-root templates, fraction and
mixed templates, recurring-decimal input (ALPHA+√) and display
(Rdec), exact form (fractions, surds, π, exact trig) with S⇔D
cycling exact → recurring → decimal and SHIFT+= approximate,
log/ln/log_[ ]/10^/e^, trig + inverse + hyperbolics (hyp prefix) in
Deg/Rad/Gra, °′″ DMS input/conversion/toggle, DRG suffixes
(SHIFT+Ans), % , !, nPr/nCr, Pol/Rec, Abs, GCD/LCM, Int/Intg/Rnd,
Ran#/RanInt#, ∫, d/dx, Σ templates, CONST 01–40, CONV 01–40,
FACT prime factorisation (SHIFT+°′″), CALC (multi-variable),
SOLVE (Newton), multi-statement `:`, Ans/PreAns, variables
A–F/M/X/Y, STO/RCL, M+/M−, history ▲▼ recall+edit, ENG/¬ENG
exponent steps, Fix/Sci/Norm display. All C except: Pol/Rec X/Y
assignment G, exact-form edges G (gap 3), percent-after-+/− G
(gap 6), Ran# sequence G (gap 1).

### SHIFT layer (every key)

| key | function | status |
|---|---|---|
| MODE | SETUP menu | C, F |
| 9 | CLR menu (Setup/Memory/All) | C, F (face differs) |
| 7 / 8 | CONST / CONV number 01–40 prompt | C, F |
| 4 / 5 | MATRIX / VECTOR menu | C, F |
| 2 | CMPLX menu (CMPLX only; inert elsewhere) | C |
| 1 | STAT menu (STAT) / last STAT summary (elsewhere) | C, F |
| 3 | BASE menu (BASE-N only); inert elsewhere, VERIFY included | C |
| 6 | VERIFY relation menu (VERIFY only) | C |
| 0 | Rnd( | C (expression screen); G in prompts/editors |
| DEL | INS overwrite toggle (LineIO only) | I (unit) |
| = | approximate (decimal) result | C |
| + / − | Pol( / Rec( | C; G X/Y assignment |
| × / ÷ | nPr / nCr | C |
| . | Ran# | C (format only; sequence G) |
| EXP | π | C, F |
| Ans | DRG menu (° / ʳ / ᵍ suffix) | C |
| ( | % | C |
| ) | comma (argument separator) | C |
| S⇔D | mixed ↔ improper toggle | C |
| M+ | M− | C |
| ENG | ENG exponent −3 (CMPLX: ∠) | C |
| CALC | SOLVE | C; G fidelity (gap 7), mode availability unverified |
| ∫ | d/dx( | C, F |
| x^-1 | ! | C, F |
| log_[ | Σ( | C, F |
| frac | mixed-number template ⌊ | C only as `whole SHIFT+frac num frac den`; G whole-first template entry (frame arith/022, 060–061 Syntax ERROR) |
| √ | ∛( | C |
| x² / x^ / log / ln | ³ / nth-root √[ / 10^ / e^; in BASE-N: DEC/HEX/BIN/OCT switch | C |
| (-) | ∠ in CMPLX, minus sign in COMP | C, F |
| °′″ | FACT | C |
| hyp | Abs( | C |
| sin/cos/tan | inverse trig (hyp prefix: inverse hyperbolic) | C |
| RCL | STO | C |
| AC | OFF (ON revives, expression cleared) | C (off/on sequence) |
| arrows, SHIFT | cursor move; SHIFT cancels SHIFT, ALPHA cancels SHIFT | I |

### ALPHA layer (every key)

| key | function | status |
|---|---|---|
| (-) °′″ hyp sin cos tan | variables A B C D E F | C (A, B), I (C–F recall/store paths) |
| ) / S⇔D / M+ | X / Y / M | C |
| EXP | e | C, F |
| Ans | PreAns | C, F |
| CALC | = (equation / VERIFY relation) | C |
| ∫ | : multi-statement separator | C |
| + / − | Int( / Intg( | C |
| × / ÷ | GCD( / LCM( (two arguments; a third is Syntax ERROR) | C |
| . | RanInt#( | C |
| √ | recurring-decimal marker (MathIO only) | C |
| ( | nothing inserted | I, unverified vs device |
| ENG | ENG cycle even in CMPLX (no i) | I, unverified vs device |
| digits, DEL, AC, MODE, arrows | no ALPHA function (digit inserts) | I |

### Menus

All menus: AC cancels back to the invoking screen (C for
MODE/SETUP/CONST; I elsewhere), an unoffered digit mostly keeps
the menu open (I). Menu faces are F-covered but rarely exact
(modes 6/40, shift 13/60).

| menu | items | status |
|---|---|---|
| MODE / MODE ▼ | COMP CMPLX STAT BASE-N EQN MATRIX TABLE VECTOR / INEQ VERIF DIST (9 eaten on page 1) | C, F |
| SETUP / SETUP ▼ | see SETUP below | C (choices), G (page-2 numbering) |
| CLR | 1:Setup 2:Memory 3:All | C, F |
| CONST / CONV | two-digit 01–40, DEL clears first digit | C, F |
| CMPLX (SHIFT+2) | arg, Conjg, ▶r∠θ, ▶a+bi | C |
| STAT type | 1-VAR, A+BX, _+CX2, lnX, e^X, A·B^X, A·X^B, 1/X | C, F |
| STAT (calc screen) | Type, Data, Sum, Var, Reg (paired), Distr, MinMax | C, F (Distr menu + ▶t) |
| STAT (editor) | Type, Data, Edit (Ins/Del-A), Sum, Var, MinMax, Reg | C |
| STAT Sum | Σx² Σx (+ Σy² Σy Σxy Σx³ Σx²y Σx⁴ paired) | C, F (paired menu + Σx³/Σx²y/Σx⁴/Σxy) |
| STAT Var | n x̄ σx sx (+ ȳ σy sy paired) | C (all seven) |
| STAT Reg | A B r x̂ ŷ; quadratic A B C x̂1 x̂2 ŷ | C (all) |
| STAT MinMax | minX maxX (+ minY maxY paired; Q1 med Q3 in 1-VAR) | C, F (1-VAR menu + Q1/med/Q3) |
| EQN type | anX+bnY=cn, anX+bnY+cnZ=dn, quadratic, cubic | C, F |
| MATRIX (SHIFT+4) | Dim, Data, MatA, MatB, MatC, MatAns, det, Trn | C; G det(MatA) spelling |
| MATRIX Dim | 3×3 3×2 3×1 2×3 2×2 2×1 1×3 1×2 1×1 | C (2×2, 3×1, 2×3, 1×1), I (rest) |
| VECTOR (SHIFT+5) | Dim, Data, VctA, VctB, VctC, VctAns, Dot (no Angle — manual-correct) | C |
| VECTOR Dim | 3, 2 | C |
| BASE (SHIFT+3) page 1 | and or xor xnor Not Neg | C, F |
| BASE (SHIFT+3 ▼) page 2 / base keys | d h b o prefixes; x²/x^/log/ln switch DEC/HEX/BIN/OCT; log_[ eaten | C, F |
| DRG (SHIFT+Ans) | Deg Rad Gra suffix | C |
| VERIFY (SHIFT+6) | = ≠ > < ≥ ≤ | C, F |
| INEQ | degree, then full-formula relation rows | C, F |
| DIST | 7 types above, two pages (4 + 3 renumbered) | C, F |

### SETUP (SHIFT+MODE)

Page 1: 1:MthIO 2:LineIO 3:Deg 4:Rad 5:Gra 6:Fix 0–9 7:Sci 0–9
8:Norm (Norm1/Norm2) 9:ab/c toggle — choices C, face F.
Page 2 (▼): 1:Rdec ON/OFF, 2:CMPLX a+bi/r∠θ, 3:FreqOn, 4:FreqOff,
5:ab/c, 6:d/c, 7:TABLE f(x)/f(x),g(x) — choices C, **but the
page-2 numbering is internally established, not verified against
the manual** (see the `open_setup2` comment; TABLE took a free
slot rather than renumbering), and ab/c appears on both pages.
**G:** no third page — Disp (Dot/Comma decimal point) and Contrast
adjustment are absent; ▼ on page 2 does nothing. CLR Setup resets
angle/Fix/Sci/Norm/MathIO/mixed/Rdec/Freq/CMPLX-format/TABLE
setting+range (C for angle; I for the rest).

### Editors and prompts

| surface | behaviour | status |
|---|---|---|
| STAT grid | x/y/FREQ columns, = commits + down, arrows commit+move, DEL deletes char or whole line, Ins/Del-A, AC to calc screen, type switch paired↔1-VAR clears, Freq toggle clears, line limit | C, F (editor faces 0 exact); G Distr, scrolling windows unpinned |
| MATRIX/VECTOR grid | wrap-around = entry, arrow commit/move, DEL edit/clear cell, Dim/Data re-entry, AC exits showing value, operator continuation, SHIFT+4/5 from editor | C, F 0/48; G det(MatA)/Trn(MatA) spelled out |
| EQN coefficient grid | commit+advance, last cell arms, next = solves, AC clears + stays, arrows edit in place, AC/= on solution returns to grid | C, F 0/6 |
| TABLE prompts | f(X)= [g(X)=], Start/End/Step with retained defaults, AC returns to f(X)=, row caps 30/20, ERROR row for undefined x | C, F 0/8; G prompt vocabulary |
| INEQ editor / DIST prompts | coefficient grid (arm-then-solve) / `<Type>:<Param>?` prompts, retained defaults, expressions allowed | C, F |
| CALC prompt | per-variable prompts, first-appearance order | C; G empty = should accept stored value (Syntax ERROR today), prompt order unverified (gap 8) |
| SOLVE prompt | X= guess prompt, L−R display, Can't Solve | C; G fidelity (gap 7) |
| CONST/CONV prompt | two digits; invalid second digit rejected, first digit stays in its slot | C, F |
| prompt/editor key vocabulary | `prompt_key_text`: no Rnd(, PreAns, Y, CONST/CONV, STAT/CMPLX/BASE menus, DRG, mixed toggle, SOLVE; SHIFT+digit inserts the digit (e.g. SHIFT+7 in STAT editor types 7) | **G** (parked: table Rnd function) |

### Errors and messages

Implemented and C-pinned: Math ERROR, Syntax ERROR, Dimension
ERROR (matrix/vector mismatch), Argument ERROR (RanInt#),
Insufficient MEM (TABLE cap, STAT insert at limit — I for STAT),
Can't Solve, No Solution, Infinite Solutions, All Real Numbers,
TRUE/FALSE, TABLE `ERROR` row. Error screen: AC cancels/clears,
◀/▶ Goto returns to the expression (I; editor Goto/Cancel I).
**G:** Stack ERROR and the 99-byte input limit are not modelled
(gap 9); argument-count errors are Syntax ERROR where the device
may differ (unverified).

### Extensions (not on the device)

`Angle(` evaluable but on no menu (gap 12); `∏(` recognised by the
TABLE ban list with no key; `÷R` recognised only to reject it in
VERIFY. These must not grow keys/menus.

### Round-6 gap finds, ranked (above the older list where noted)

1. **CMPLX √ of a negative**: recorded frame cmplx/011 shows
   Math ERROR; ours returns i, and the manual-corpus case
   "cmplx sqrt neg" pins the wrong answer. Fix the domain audit
   (gap 5) function by function; parked in KNOWN_GAPS.
2. **det(MatA) / Trn(MatA) spelled out** (frame matrix/018–019)
   is Syntax ERROR; only Ans-continuation `det( )` works.
   Menu-insert inside an open function is broken generally.
3. **Pol/Rec do not assign X/Y** (manual: Pol r→X, θ→Y;
   Rec x→X, y→Y). Parked in KNOWN_GAPS.
4. **STAT Distr submenu missing** (P(/Q(/R(/▶t).
5. ~~SETUP page 2 numbering unverified + no Disp/Contrast page.~~ Fixed round 7 lane D (see below); host LCD contrast still not applied.
6. **Mixed-number template whole-first entry** (frame
   arith/022, 060–061) is Syntax ERROR. Parked in KNOWN_GAPS.
7. **Prompt/editor key vocabulary** holes (Rnd(, PreAns, Y,
   menus inside prompts/editors; SHIFT+digit types the digit).
8. **CALC prompt default**: empty = Syntax ERROR instead of
   accepting the stored value. Parked in KNOWN_GAPS.
9. SOLVE availability per mode unverified (SOLVE currently runs
   in CMPLX); CALC in BASE-N/STAT/EQN/TABLE likewise (gap 8).

Older ranked gaps 1–12 above still stand; new finds 1–2 outrank
all but the Ran# sequence and decimal-core items for a student
following the manual.


## Round 6 integrated (2026-12-31)

Seven parallel black-box lanes (matrix, modes/TABLE, SHIFT/ALPHA/
CONST, STAT/EQN, arith, CMPLX/engine-gaps, capability catalogue)
merged. Recorded-frame corpus: **79/264 exact, 44,992 dot diff ->
239/264 exact, 1,691 dot diff**. Per group: arith 66/68 (240),
cmplx 17/18 (12), engine-gaps 12/16 (161), eqn 5/6 (98),
matrix 47/48 (18), modes 31/40 (271), shift 54/60 (463),
table 7/8 (428). Manual corpus 579 cases. Not 100%: remaining
diff is concentrated in TABLE generation snapshot, recorded
anomalies (entry with no result after `=`), blink-phase cursor
dots, STAT token-entry layout, and unrecorded editor geometry.

## Round 7 lane A: INEQ/VERIFY/DIST + MODE page 2 (2026-12-31)

Black-box oracle probing corrected the mode map: MODE page 1 is
1-8 only (9 is eaten, menu stays), page 2 is 1:INEQ 2:VERIF
(truncated on the device) 3:DIST. INEQ relation rows repeat the
full formula; coefficients go in a grid editor (three visible
columns, cubic scrolls to d, committing the last cell arms the
solve). VERIFY entry shows TRUE/FALSE bottom-right; SHIFT+3 is
eaten there, SHIFT+6 alone opens the relation menu. DIST types
span two one-column pages (Normal PD/CD, Inverse Normal,
Binomial PD / Binomial CD, Poisson PD/CD renumbered 1-3);
prompts are `<Type>:<Param>?` (InvrNorm for Inverse Normal) with
retained defaults (σ 1, rest 0), empty `=` accepts, result is
`p=` (Inverse `x=`) plus value bottom-right, `=` on the result
restarts with values retained, AC restarts with initial defaults.
27 recorded frames added (modes/009-035): corpus **239/264 exact,
1,691 dot diff -> 268/291 exact, 1,630 dot diff** (modes 60/67;
the one non-exact new frame is verify-entry cursor blink, diff 2).
Manual corpus entry sequences corrected to the recorded paths
(VERIFY MODE ▼ 2, DIST MODE ▼ 3, INEQ arm-then-solve) plus 6 cases.
Gaps: the oracle interrupts VERIFY evaluation, INEQ solving and
DIST computes other than Normal PD with its AC Break screen, so
those result layouts are inferred from the entry/prompt layout,
not recorded; Poisson CD is reachable (page 2 item 3) and kept.
SETUP page 1 likewise has no item 9 on the device (observed, not
fixed in this lane).## Round 7 lane B: EQN menu boxes, cursor blink phase (2026-12-31)

- **EQN type menu (MODE 5) fixed, 98 -> 0 dots.** The subscript-n
  placeholder (`\u{E000}` in `a_nX+b_nY=c_n`) had a measured glyph
  in `draw_text` but the EQN menu renderer draws through `glyph6`,
  where it fell through to the unknown-char box — hence boxes
  around every subscript in items 1/2. `glyph6` now carries the
  subscript-n glyph `[0,0,22,25,17,17]`; eqn group 6/6 exact.
- **Boot / CMPLX entry (MODE 2) / BASE-N entry (MODE 4) / TABLE
  f(x)= prompt (MODE 7) cursor diffs are blink phase, not shape.**
  Probing the reference at many instruction budgets: the 2-wide,
  9-tall cursor bar (VRAM rows 2-10) cycles with a ~42k-instruction
  period — full bar, partial-height rewrite, absent, partial,
  full. At a fixed 200k/key snapshot the diff vs cleanroom reads
  4-18 dots depending on phase (boot 18, CMPLX 18, BASE-N 10,
  TABLE 4 in this lane's probe; other budgets give the 6/12/18
  figures seen earlier). Sampled every 5k over 2M extra
  instructions, the cleanroom frame is **exact** against the
  reference in ~23% of samples (the full-bar phase) and differs
  by the full 18-dot bar in ~23% (absent phase) for boot, AC,
  CMPLX, BASE-N and TABLE alike. The cleanroom's steady full bar
  is therefore the correct on-phase rendering and matches the
  recorded corpus frames (cmplx/001, modes/003, table/001); no
  rendering change. The host stabilizer already holds the ROM
  engine's toggling cursor steady, and cleanroom mode does not
  tick `fx_run`, so a blink timer would be invisible in product.
- **Corpus:** four ROM-recorded frames added at the cursor-on
  phase (modes/009 boot-AC blank cursor, cmplx/019 CMPLX-AC,
  modes/010 BASE-N-AC, eqn/007 coefficient editor after AC), all
  exact. Corpus 239/264 exact, 1,691 dot diff -> **244/268
  exact, 1,593 dot diff** (eqn 7/7).
- **Ran# (SHIFT . =) unchanged, 56 dots:** the value sequence
  differs from the reference unit's, as documented in gap 1
  above. Format/range match; the sequence is not fitted.
- Spotted while probing, not fixed here: AC inside the TABLE
  f(x)= prompt and inside the EQN type menu diverges from the
  reference (74 and 291 dots at best phase) — AC there does not
  do what the cleanroom does. Needs its own lane.## Round 7 lane C: CONST + CONVERSION (2026-12-31)

Black-box key-sequence/LCD observation only; no firmware code was
read, copied, or decompiled, and no ROM is bundled.

- Flows: CONST is SHIFT+7, two digits, `=`; CONVERSION is the
  value, SHIFT+8, two digits, `=`. Both menus keep the
  `CONSTANT`/`CONVERSION` title and `Number 01~40?` prompt; a typed
  first digit appears full-size in the left bottom slot and its
  underline disappears. An invalid second digit is rejected with
  the first digit left in place (4,1,0 selects 40); DEL clears the
  first digit and AC cancels.
- All 40 constant values are now the device's. Displayed values
  were read from the result line, then residual probes
  (constant scaled minus the displayed mantissa) recovered digits
  past the 10-digit display: a₀, α, rₑ, λc, λcp, λcn, R∞, µp, e,
  µ₀ and Z₀ carry an extra digit; the rest are exact as displayed.
  Notable device values: V_m = 0.022710947 (not current CODATA),
  γ_p = 267522190, N_A = 6.022140857×10^23, t = 273.15 exactly.
- Conversions are exact arithmetic suffixes appended as one token
  (`1in►cm`, `1gal(US)►ℓ`, `1kgf/cm²►Pa`): each pair shares one
  short exact factor, forward multiplies and reverse divides by
  the same factor, so 1cm►in = 50/127 and 1m²►acre = 125/505857.
  Device factors include acre►m² ×4046.856, gal(US)►ℓ ×3.785412,
  pc►km ×3.085678×10^13, oz►g ×28.34952, lb►kg ×0.4535924,
  mmHg►Pa ×133.3224, hp►kW ×0.7457, lbf/in²►kPa ×6.894757 and
  cal►J ×4.1858; temperature is affine (°F►°C = ×5÷9−160÷9).
  A conversion with no input, or after an operator, is Syntax
  ERROR; right after a result it attaches to Ans; DEL removes the
  whole token. Typed inside a fraction denominator it converts the
  denominator (1/(2in►cm) = 25/127); after an exited fraction it
  binds to the whole fraction without parentheses.
- CONST/CONV results are exact like typed decimals (t = 5463/20,
  1in►cm = 127/50), not decimal-only. A plain rational displays as
  a fraction iff its mixed-form digit budget fits (whole +
  remainder + denominator ≤ 8 digits, or ≤ 9 for a proper
  fraction); CMPLX components keep their narrower limit. ENG on a
  result forces engineering/decimal form.
- Long recurring S⇔D faces truncate to the LCD width with the
  overline running to the right edge and a filled scroll-right
  triangle clipping the last shown digit (50/127, 1/17, 1/31,
  −1/17 recorded exact); an exact-fit period (1/53) right-aligns.
- Corpus: 110 recorded frames added (all 40 CONST and all 40 CONV
  input-1 final frames, menus/invalid pairs, Ans/precedence/
  fraction-input/temperature probes, recurring faces) and the
  result-less `shift/203` recording replaced by the same sequence's
  final frame. Frame corpus is now **354/374 exact, 1,306 dot
  diff** (const 47/47 and conv 54/54 exact, 0 diff; base
  239/264 exact, 1,691 diff). Manual corpus is **668 cases**,
  including all 40 constants and all 40 conversions at input 1.
- Remaining gaps from this lane: DMS results with a seconds part
  still display decimal here instead of the device's DMS form
  (S⇔D cycles DMS → fraction → decimal there), and entry-before-`=`
  cursor frames differ by blink phase only (14/16/4 dots on the
  recorded CONST/CONV entry faces), so they are not in the corpus.
## Round 7 lane D (misc menus/functions, 2026-12-31)

Black-box oracle comparison against the recorded-frame corpus:
**239/264 exact, 1,691 dot diff -> 264/288 exact, 1,162 dot diff**
(24 new `misc` frames recorded; 23 exact, MODE page 2 off by 3
dots: the DIST box-digit `2` shape there differs from the same
digit on MODE page 1, left as a documented residual). On the
original 264 frames alone: 241/264 exact, 1,159 dot diff.
Manual corpus 611 cases.

Fixed: `hyp` is a numbered menu (1:sinh 2:cosh 3:tanh
4:sinh⁻¹ 5:cosh⁻¹ 6:tanh⁻¹), not a prefix; non-digit keys are
ignored, so `hyp sin 1)=` is Syntax ERROR and empty function
arguments are Syntax ERROR generally. SETUP page 2 real
numbering (1:ab/c 2:d/c 3:CMPLX 4:STAT 5:TABLE 6:Rdec 7:Disp
8:◀CONT▶) with titled submenus, Disp Dot/Comma (comma in the
result only; entry keeps the dot), and a contrast screen
(level tracked internally; host LCD contrast not applied).
MODE page 2 is 1:INEQ 9:VERIFY 2:DIST; invalid menu digits
leave menus open. CLR asks `[=]:Yes / [AC]:Cancel` then shows
Complete!/Reset All. FACT acts only on a displayed result:
blank on empty entry, no-op on a typed entry, Math ERROR for
1. S⇔D recurring overline width, nCr/nPr between-operands
letters, x-root/cube-root template, superscript gap (CALC),
log-base argument closing paren on `=` and literal `)` inside
the argument, STO/RCL/M+/M− entry+result display with Ans
continuation, EQN 4-column grids as a 3-column scrolling
window at 28-dot pitch, and TABLE generation shows AC Break
until `fx_run` ticks elapse (~600k ticks; AC/◀/▶ cancel to the
f(X)= prompt).

Integration warning: TABLE AC Break needs the rebuilt
clean-room WASM and the host ticking change in
`plugins/calculator/src/calculator.ts` to land together; new
WASM with an old host would stick on AC Break.


## Round 7 integrated (2026-12-31)

Four black-box lanes against the Cy847 oracle (key presses + LCD
reads only; the other 12 ES PLUS ROMs in the supplied zip are
rejected by the existing core, init=0, so only Cy847/Cy847B --
byte-identical -- could be compared): INEQ/VERIFY/DIST menus and
flows, EQN subscript glyph + cursor blink-phase proof, device
CONST/CONVERSION values (46/46 and 54/54 frames exact), hyp/DRG/
SETUP page 2/CLR/TABLE AC Break. Corpus grew 264 -> 426 recorded
frames: **407/426 exact, 782 dot diff** (was 239/264, 1,691).
MODE page 2 numbering is 1:INEQ 2:VERIFY 3:DIST as recorded.
Manual corpus 696 cases. Remaining: arith 76/77, cmplx 18/19,
engine-gaps 12/16, matrix 47/48, modes 60/67, shift 55/60.

## Round 8 lane A: STAT/modes (2026-12-31)

Black-box only: recorded frames plus oracle key-press/LCD probes
(no firmware code read). Corpus **407/426 exact, 782 dot diff ->
414/426 exact, 572 dot diff**; modes group **67/67 exact, 0**.
All seven assigned cases fixed: modes/019 verify-entry,
stat-14/31 x̄, stat-18 Σx² (the corpus name says stat-sumx;
the sequence is Sum item 1), stat-19 Σx (named stat-sumx2),
stat-21 minX, stat-27 ȳ.

- STAT value tokens are atomic entry units in MathIO, not
  composed templates: Σx²/Σy² keep the base on the entry line
  with only the small 2 raised (a power template dropped the
  base two rows), x̄/ȳ/x̂/ŷ are one cell (small-face letter low
  in the band, macron/circumflex above; previously x̄/ȳ fell
  back to flat rendering with a small result), minX/minY use
  the plain text i, and the 9-row Σ and Q glyphs are the
  measured shapes. Reg A/B/C display as the single rounded
  letter, med is lowercase, and the Distr normalized variate
  is the ▶t token (menu item `4:▶t` included).
- modes/019 was a blink-phase snapshot: probing the reference
  over two blink periods shows the VERIFY entry cursor cycling
  through partial heights (the recorded frame is the rows 3-10
  phase); the fully-drawn rows 2-10 frame was re-recorded in
  its place, matching the cleanroom's steady cursor. No
  rendering change was faked for it.
- Paired STAT calc menu corrected by probe: it is
  Type/Data/Sum/Var/Reg/MinMax — Distr is 1-VAR only, so
  6:MinMax and 7 is eaten (previously 6:Distr/7:MinMax).
  Unoffered digits on STAT menus now stay in the menu instead
  of cancelling to the calculation screen. Reg menu A/B/C are
  the rounded menu letters, x̂1/x̂2 menu subscripts are the
  lowered digits, and the STAT calculation screen keeps Ans
  on the result line while typing (probed token entry faces:
  Σy²/Σy/Σxy/σy/sy/minY/maxY/Q1/med/Q3/Reg/x̂/ŷ/▶t entry and
  paired/quad Reg, Distr and MinMax menus all exact against
  the oracle; not added to the corpus).
- Residual: Reg A/B/C entry after `=` could not be compared
  (the oracle interrupts that evaluation with its AC Break
  screen); ▶t after a STAT token operand (not a literal) is
  still Syntax ERROR here, unverified on the device.
## Round 8 lane B: shift/cmplx/matrix (2026-12-31)

Black-box only: recorded frames plus oracle key presses + LCD
reads (canonical snapshot and blink-phase scans). No firmware,
ROM, or disassembly was read or copied, and no ROM/oracle is
committed.

Before (base `49051a13`): **407/426 exact, 782 dot diff**.
After: **416/426 exact, 491 dot diff** (ratchet updated to
match). Shift 55/60 -> **60/60**, cmplx 18/19 -> **19/19**,
matrix 47/48 -> **48/48**; the same cursor rule also fixed
engine-gaps/002 and engine-gaps/003 (12/16 -> 14/16). No case
regressed.

- Canonical cursor blink phase, measured over the oracle's blink
  cycle: a full-height (9-row) cursor is drawn in the recorded
  canonical frame, while a cursor in a small 6-row slot
  (exponent, fraction slot) is caught in its off phase and does
  not show. Modelling that phase makes `10^□` (shift/030),
  `e^□` (shift/031) and CMPLX `1+i^2` (cmplx/016) exact, and
  likewise the generic `1+2^` / `1+2^3` frames. The placeholder
  box itself is unchanged; only the blink-phase cursor bar is
  suppressed in small slots.
- Placeholder-box cursor straddles the box's left edge (one
  column left of the box plus the edge column), not the box's
  two left interior columns: `³` alone (shift/040) keeps the
  cursor in its empty base box instead of after the template,
  and Abs(□) stays exact with the body drawn six dots in
  (Abs(2, √□ and ² alone verified dot-exact against the oracle
  canonical frame; they are not corpus cases).
- ALPHA fraction (shift/029): the numerator box's top/bottom
  edges stop one dot short of its right side; the corners are
  never lit in any blink phase.
- MATRIX/VECTOR AC out of the grid editor shows the entry
  cursor beside the Ans result on the empty entry line, like
  BASE-N (matrix/008; VECTOR AC verified against the oracle).
- shift/106 (radians sine) was a recording anomaly, now
  re-recorded: the old frame showed the entry with no result
  despite the final `=` because the recording settled while the
  device was still evaluating (the result appears roughly
  32k cycles after the old snapshot point, deterministically
  over three fresh oracle runs). With an extended settle the
  device shows `0.8939966636` plus the result indicator, which
  is what the engine already rendered; the corpus frame was
  replaced with that settled canonical frame. No device
  behaviour was faked.

Residuals in this lane's groups: none in shift/cmplx/matrix.
Known non-corpus gap noticed while verifying: a filled
`10^2` still renders through the generic power layout rather
than the narrow-base `10^□` face (59 dots vs the oracle).
## Round 8 lane C: arith/engine-gaps (2026-12-31)

Black-box oracle probing (key presses + LCD reads only) on the five
remaining arith/engine-gaps frames: **407/426 exact, 782 dot diff ->
414/426 exact, 477 dot diff** (ratchet updated; arith 77/77 and
engine-gaps 16/16, both 0 diff; shift also 55/60 -> 57/60 from the
placeholder-cursor fix and its two re-recorded frames).

- **arith/021 (136 dots) was structural brackets drawn as typed
  ones.** A sum typed in a denominator (`1/2+1/3` = 1/(2+1/3)) is
  scoped by the editor materialising parentheses into the flat
  expression string, and the renderer drew them, widening the
  nested fraction. Probing shows the device draws no brackets for
  box grouping, but a `(` key typed inside the denominator or
  exponent does draw its brackets — the two must stay distinct.
  The editor now materialises one-byte structural group markers
  (`mathio::GROUP_OPEN/CLOSE`) instead of parentheses: the renderer
  draws the body alone, the evaluator tokenises them as
  parentheses, and text surfaces map them back to `(`/`)`. This
  also drops the brackets around an exited template bound by a
  following digit/postfix (`(1/2)3`) and lets a typed exponent
  parenthesis draw, where the parser previously unwrapped both.
- **engine-gaps/002 (4 dots) was a real cursor-shape bug, not
  blink.** The cursor in an empty small slot (fraction
  numerator/denominator, exponent, log base, 10^/e^ box) is a
  one-wide bar immediately left of the placeholder box, the box's
  full height, in the cursor-on phase; ours painted solid over
  the box's left columns. The recorded frame was the blink-off
  bare box, so it is replaced by the recorded cursor-on phase,
  as are shift/030 and shift/031 (10^/e^, same slot). Full-size
  placeholders (Abs argument, radicand) keep the recorded solid
  left-columns cursor.
- **engine-gaps/003 (12 dots) was blink phase only.** The filled
  exponent cursor (2-wide, 6-tall bar after the exponent digit)
  matches the device cursor-on phase exactly; the recorded frame
  was cursor-off and is replaced by the cursor-on phase.
- **engine-gaps/015/016 (86/59 dots) were pre-result snapshots,
  not a display rule.** Re-recording with a longer run: the
  device does show √15/5 and √3/4, frame-exact against ours. The
  exact-form computation takes ~76-78k cycles after `=` while the
  entry line sits unchanged, so the harness settle declared the
  frame stable and its fewest-lit snapshot rule kept the entry
  with no result. Both recorded frames are replaced by the final
  result frames. Slow exact forms near the settle window can
  still produce pre-result recordings; a result-less frame after
  `=` should be re-probed with a longer run before being treated
  as device behaviour.

Residuals in these groups: none. Typed-parenthesis spacing inside
a denominator still differs from the device (brackets drawn, but
narrower than recorded; no corpus frame covers it), and the
empty-radicand placeholder box/cursor geometry differs (no corpus
frame; Abs empty remains exact).

## Round 8 lane D: corpus expansion (2026-12-31)

Black-box oracle recordings only (key presses + LCD reads; no ROM
or oracle binary committed). 163 candidate frames were recorded;
109 exact frames were appended, taking the corpus 426 -> 535 and
the measured ratchet **407/426 exact, 782 dot diff ->
518/535 exact, 716 dot diff** (the fixes below also repaired two
previously non-exact frames). Added by corpus group: modes 51,
arith 19, matrix 12 (including 4 vector-id frames), misc 9,
cmplx 7, eqn 6, table 5. Coverage added: VECTOR dim/editor/menu/
mismatch, MatB/MatC prompts/editors/results, BASE-N menus/ops/
prefixes/overflow, STAT Distr/Reg/MinMax/Sum screens and tokens,
VERIFY relations/true/false, INEQ typing/relation, DIST prompts,
CMPLX menu/arg/Conjg, percent/factorial/combinatorics/GCD/LCM/
Int/Intg/ENG/DRG/memory/multi-statement/PreAns, SETUP
CMPLX/STAT/TABLE/Rdec/contrast/Disp comma/CALC, EQN editors, and
TABLE f/g/start/step prompts.

Engine fixes the recordings exposed:

- BASE-N flow corrected: SHIFT+3 page 1 is
  `1:and 2:or 3:xor 4:xnor 5:Not 6:Neg`, ▼ page 2 is
  `1:d 2:h 3:b 4:o`, ▲ returns, unoffered digits are eaten, base
  switching is the direct unshifted x²/x^/log/ln keys, and log_[
  does nothing. Word operators insert with no surrounding spaces
  (`F0and0F`) and the tokenizer splits them from hex literals.
  Ans stays on the result line while typing. Double-stem hex
  A-F entry/result glyphs, BASE/MATRIX scroll indicators, and the
  pending multi-statement indicator were measured and added.
- STAT paired Sum has eight items (Σx², Σx, Σy², Σy, Σxy, Σx³,
  Σx²y, Σx⁴); the three new sums are computed in both summary
  paths and render as flat entry tokens. Distr item 4 is `▶t`
  and inserts the `▶t` postfix. MinMax inserts `med` (not `Med`).
  Reg A/B/C use the rounded menu face; quadratic x̂1/x̂2 use
  subscript digits.
- Measured glyphs: Q, >, <, ≠, j (entry and menu), Σ, superscript
  ³/⁴, ▶, CMPLX-menu italic i, and the m-shaped n of the
  Vct?(n) dimension title. Neg/Not and STAT tokens render as
  single MathIO units; VERIFY ≠ parses as a relation.

Residuals: this oracle interrupts many longer computations with
an AC Break screen or a mid-compute snapshot even after extended
cycle budgets, so steady-state final screens could not be
recorded here for TABLE generation, EQN No/Infinite Solution,
INEQ solving, most DIST computes, SOLVE, integral/sum, Rnd(, Abs(,
some Pol/Rec and hyperbolic forms, CMPLX polar conversion/input/
Abs/inverse, STAT Reg/Distr P/Q/R results, several matrix/vector
result computes (inverse/square/scalar/det/sub/cross/dot), and
some BASE-N negative conversions. Those candidate frames were
dropped rather than recorded as device behaviour; VERIFY
true/false were recorded via the settled `= AC` screens. Other
unkept non-exact candidates: vector editor typing, 1x1 matrix
result layout, STAT FREQ header spacing, Rec/Fix/Sci/DMS/LineIO/
history layouts, CALC/SOLVE prompt faces, TABLE AC-cancel cursor
phase, and a BASE-N hex-entry cursor blink-phase frame.

## Round 8 integrated (2026-12-31)

Four black-box lanes (STAT/modes, shift/cmplx/matrix,
arith/engine-gaps, corpus expansion) integrated: the last 19
frames of the 426-frame corpus are exact (**426/426, 0 dot
diff**), and 109 newly recorded frames (modes 51, arith 19,
matrix/vector 12, misc 9, cmplx 7, eqn 6, table 5) are exact
too: **535/535 recorded frames exact, 0 dot diff** (was
407/426, 782). Every group is exact. Canonical cursor phase is
the recorded one throughout: full-height cursor drawn, small
6-row slot cursor in its off blink phase; pre-result snapshots
(shift/106, engine-gaps/015/016) were re-recorded settled.
Manual corpus and full crate tests green. Residuals are the
unrecorded steady-state screens listed in lane D above — the
oracle interrupts those computations, so they remain unpinned
rather than recorded wrong.

## Calculus templates (2026-12-31)

Integral, derivative and sigma keys are real MathIO templates
(`∫(f,lower,upper)`, `d/dx(f,point)`, `Σ(f,lower,upper)` stored
flat with comma slot separators): cursor starts in the first
slot, ▼/▲ move between integrand/argument and the limits, ▶
steps slot to slot and out of the template, and evaluation is
numeric (Simpson integration, central-difference derivative,
summation). Black-box dot diff against the ROM harness went to
0 for the empty, filled and exited integral/derivative/sigma
frames, the empty fraction template (now a stacked `□/□`;
ALPHA+fraction keeps its distinct division-sign template), and
cursor wrap (▶ at the end wraps to the start, ◀ at the start
wraps to the end, including after a result). Note: in the ROM
harness a filled calculus template followed by `=` shows Syntax
ERROR; the clean-room follows the manual and computes the
numeric result, so result frames differ there by design.
## Round 9 lane TABLE+EQN (2026-12-31)

Black-box only: key presses + LCD reads through the oracle
harness; no ROM/oracle code read, nothing committed but recorded
frames and engine fixes. Corpus **535/535 exact, 0 dot diff ->
570/570 exact, 0 dot diff** (table 13 -> 36, eqn 13 -> 25; every
new frame recorded three times byte-identical and exact against
the engine before appending). Manual corpus gained 3 cases
(699 total).

The steady-state TABLE generation rows/scroll and EQN solution
pages (incl. No/Infinite Solution) still could not be recorded:
the oracle interrupts every such computation with its AC Break
screen and never completes it. Retried this lane with longer
budgets (500M cycles after the final `=`, screen unchanged),
simpler inputs (f(X)=X one row, f(X)=1, identity/quadratic/
double-root EQN, a=0), short final-key holds, press-exact
key-read holds, release/tick pokes, DOWN/SHIFT/=/DEL pokes during
the break, and every ROM in the supplied ES PLUS zip (the ones
that boot all break identically). AC/◀/▶ from the break return to
the f(X)= prompt / coefficient editor, so `= AC` does not reveal
a result here the way it does for VERIFY; those editor-return
frames were not recorded as solution behaviour. What does settle
is recorded instead: TABLE Math ERROR (Start>End, Step 0),
Insufficient MEM, and the AC/cursor behaviour below. TABLE row
layout/scroll and EQN pages past X= (Y=/Z=, X1=/X2=, X/Y-Value
Minimum/Maximum, No/Infinite Solution message) remain modelled,
not measured.

Engine fixes the recordings exposed:

- AC in the f(X)=/g(X)= prompt clears the typed function and
  stays on the prompt (it used to drop to a blank expression);
  AC in Start?/End?/Step? returns to f(X)= with the function
  retained and the cursor at its start. AC-cancel from TABLE
  generation and AC/◀/▶ from a TABLE Math ERROR / Insufficient
  MEM screen land on that same cursor-at-start f(X)= face;
  ◀/▶ Goto from AC Break lands at the end of the function.
- AC in the EQN type menu opens the two-unknowns coefficient
  editor with cleared coefficients, whatever type was used
  before (like the recorded INEQ/DIST menu AC landings).
- TABLE function prompts have a cursor: ◀/▶ move it a token
  (▶ wraps end -> start, ◀ wraps start -> end), typing inserts
  at it, DEL deletes before it — except a trailing ²/³, where
  the first DEL only steps in front of it. Recorded cursor
  faces: solid bar at the start of the function, no bar in
  front of a ²/³ (small-slot blink-off phase).

Residuals in this lane: deleting that ²/³ then leaves the empty
exponent box (X^) whose cursor face still differs (44 dots),
◀◀ into the start of X² shows no bar on the device but ours
draws the solid start bar (14 dots), and typing in front of a
²/³ differs (33 dots) — none recorded. The generation/solution
screens above remain the main unpinned TABLE/EQN behaviour.

## Round 9 lane INEQ+DIST (2026-12-31)

30 newly recorded settled frames (modes/076-105), all exact:
**565/565 recorded frames exact, 0 dot diff** (was 535/535).

Findings, all black-box (key presses + LCD reads, settled after
extended cycle budgets):

- Binomial/Poisson PD/CD ask **List or Var** first on a fresh
  device (`1:List 2:Var`); AC there lands on the Var x prompt.
  Earlier corpus sequences for these types omitted the Var digit
  (a retained Var choice), so modes/031-034 and 066-068/070
  sequences gained the digit; their frames are unchanged.
- The DIST List editor is the STAT-style grid with columns
  `x | Ans | Bpd` (Bcd/Ppd/Pcd per type), separators at
  x=10/38/66, x/Ans headers in the 3x5 editor face, the result
  header in the 6-row menu face. Typing commits with `=`, an
  empty-row `=` proceeds to the parameter prompts.
- STAT Distr P/Q/R settle after a longer budget and are now
  recorded: values carry five significant digits (P(1)=0.84134,
  Q(1)=0.34134, R(1)=0.15866, P(5)=1) and Q is unsigned
  (Q(-2)=0.47725). The device approximation differs in the last
  digit for some arguments (Q(0.1), R(3) and beyond); the engine
  rounds the true value to five significant digits.
- Inverse Normal endpoints clamp instead of erroring: Area 0
  gives xInv=-9.99x10^99, Area 1 gives xInv=9.99x10^99 (the
  result label is `xInv=`, and scientific DIST values now render
  through the MathIO result layout). Area outside [0,1] and
  sigma<=0 remain Math ERROR.
- DIST shortcut semantics recorded: Normal CD with equal bounds
  gives p=0; Binomial/Poisson negative x gives p=0 (CD gives
  p=1 above the range); Binomial N=0 and Poisson mu=0 are Math
  ERROR (previously degenerate values).
- INEQ editor frames: armed coefficients before the solving
  `=`, cubic <= editor, negative-coefficient typing.

Residuals: general INEQ solving and general DIST computes still
cannot be recorded — the oracle interrupts every solve/compute
tried (including trivial coefficients, 60M+ extra cycles,
interrupt feeding, key holds) with its AC Break screen, and
error computes with an error variant of it, so the INEQ solution
layout, the general DIST result layout, and the DIST List
result-column layout remain unpinned rather than recorded wrong.
The engine keeps its existing layouts for those screens.

## Round 9 lane SOLVE + integral/sum (2026-12-31)

Black-box oracle recordings only (key presses + LCD reads, long
settle budgets; no decompile/disassembly/ROM reading, no ROM or
oracle committed). 38 steady frames appended as group `solveint`,
taking the corpus 535 -> 573: **573/573 recorded frames exact,
0 dot diff** (was 535/535). Coverage: CALC prompt untyped
(`X?`/`A?`/`B?`, stored value bottom-right, first-appearance
order, second prompt), typed prompt input (digits, negative,
expression, sin(, pi), prompt cursor-left and DEL, CALC prompt
AC, two-variable CALC result; SOLVE prompt (`Solve for X`,
stored X bottom-right), typed guess, SOLVE results (linear,
no `=` sign treated as =0, exact quadratic/cubic/sqrt roots,
1/3 and 1/7 roots, close-guess sqrt2 root, big and scientific
small roots, other-variable equation), SOLVE result `=` re-prompt
/ AC / left / right editing, AC and arrows from the interrupted
solve screen, and Variable ERROR (A/Y/constant equations).

Engine fixes the recordings exposed:

- SOLVE result is its own screen: equation on the entry line
  (tall equations one row higher, base rows 3..11), `X=` with the
  root right-aligned on the middle line, `L-R=` (full-width
  hyphen) with the residual right-aligned on the bottom line,
  scientific values in result face. `=` re-prompts `Solve for X`
  with the root as stored X, AC blanks, left edits the equation
  at its end, right at its start.
- CALC/SOLVE prompts render as recorded: untyped label plus
  stored value, typed input with a solid full-height cursor and
  the stored value still bottom-right. The prompt fraction key
  stays a flat slash while other templates (sin(, pi) render as
  MathIO. Prompt input is editable (arrows, DEL, insert at
  cursor); AC in a prompt blanks the entry instead of returning
  to the expression. An empty CALC value keeps the stored
  variable; an empty SOLVE guess is stored X, not 0.
- SOLVE prompts for other variables in the equation, CALC-style,
  before the guess; an equation with no X ends in Variable
  ERROR after the guess. Error goto arrows both land at the
  equation end. The full-height entry cursor is solid, not
  inverted, where it overlaps the next glyph.

Residuals, all oracle limits rather than recorded behaviour:

- Integral, sum and derivative final results could not be
  recorded: every evaluation path tried (comma entry and
  template-navigation entry; `=`, M+, CALC, parenthesised and
  +0 forms; holds of the final key from 300 cycles to 10M;
  budgets to 30M cycles) ends on the AC Break screen, and a full
  key scan at that screen found no continue key, only AC and
  the goto arrows. The same interruption hits SOLVE when the
  guess needs many iterations (X^2=2 from 1, X^2-4=0 from -1,
  X^2+1=0 from 0 all show AC Break, not a root or Can't
  Solve), so the true Can't Solve screen and any nonzero L-R
  remain unrecorded; every recorded successful solve displays
  L-R=0. Those interrupted frames were dropped, not recorded
  as device behaviour; integral/sum/derivative numeric results
  stay pinned by the manual corpus.
- Integral/sum/derivative entry templates are tall MathIO boxes
  on the device (upper/lower limit boxes, dx, x= lower box),
  while the engine still renders the comma form inline; those
  entry frames were recorded but not appended until the engine
  reproduces them. Likewise CALC-prompt template inputs
  (x^2, sqrt, power, fraction slash) sit in a compressed
  9-row prompt band the engine does not yet reproduce, and a
  fraction equation on the SOLVE result screen is compressed
  the same way; those frames were dropped.
- Prompt/result frames reached through a prior STO/result
  sequence carry an extra retained result-indicator dot that
  fresh sequences do not; that latch is not modelled yet, so
  those frames were not appended.

## Round 9 lane MATRIX/VECTOR computes (2026-12-31)

Black-box oracle recordings only (key presses + LCD reads; no ROM
or oracle binary committed). 27 steady-state frames appended,
corpus 535 -> 562, ratchet **562/562 exact, 0 dot diff** (matrix
group 60 -> 87). New coverage: matrix sub (self/AB/3x3), add
(AB/3x3/nontrivial self), Abs(MatA) elementwise, Trn 3x3 and
Trn(1x3), true 1x1/1x3/3x1 result layouts, vector cross 3-D and
2-D, dot 3-D, sub/add 3-D, Abs(VctA) 2-D/3-D, vector and matrix
editor typing, Abs( empty entry in VECTOR, the scrolled MATRIX
dimension menu, and dim-menu digits 7/9 eaten on page 1.

Engine fixes the recordings exposed:

- MATRIX dimension menu page 1 offers only 3- and 2-row
  dimensions (digits 7-9 eaten, recorded matrix/076-077); the
  1-row dimensions live on the ▼-scrolled page renumbered
  1:1×3, 2:1×2, 3:1×1 (matrix/074), ▲ returns. The engine
  previously accepted 7/8/9 on page 1 as 1×3/1×2/1×1.
- Grid-editor typing: the grid keeps showing the stored
  elements and the typed cell input appears left-aligned on the
  line under the grid (matrix/075, vector/020-021); the
  highlighted element's value stays right-aligned there when
  not typing. `=` with nothing typed is eaten and does not
  advance the cursor cell.
- MATRIX/VECTOR entry is flat text: `Abs(` is a literal token
  there, not the COMP bar template (vector/017-018, vector/023),
  and Ans stays on the result line while typing, as in STAT.

Residuals: matrix inverse, square, scalar multiply, det and
matrix×matrix multiply still cannot be recorded steady-state
from this oracle: after any AC press in MATRIX mode those
computes land on the AC Break screen within ~1M cycles and stay
there, at every settle budget (100k-60M cycles/key), gap and
hold tried, and for the simplest inputs (true 1x1 det/inverse/
square/scalar/mul, identity, zero, diagonal). Add/sub/Trn/Abs
and all vector computes above do settle. The previously
recorded det (matrix/018) and mul (matrix/015) frames are not
reproducible through this oracle press path either (AC Break,
440/544 dot diff vs the recorded frames), so those computes
remain pinned only by the older recordings and the manual
corpus, not by new steady-state frames. Vector scalar multiply
and matrix negation also AC-Break; 1/MatA and MatA^(-1) are
Syntax/Math ERROR on the device.

## Round 9 integrated (2026-12-31)

Four black-box lanes (TABLE+EQN +35 frames, INEQ+DIST +30,
SOLVE/integral +38, MATRIX/VECTOR +27) integrated on round 8's
535: **665/665 recorded frames exact, 0 dot diff**, every group
exact (arith 96, cmplx 26, const 46, conv 54, engine-gaps 16,
eqn 25, matrix 87, misc 33, modes 148, shift 60, solveint 38,
table 36). Manual corpus **707/707** on the lane base (727/727 after
merging dev's calculus-template work, #1011); full crate tests
green. WASM rebuilt and served under its content-hashed name
(885,399 bytes, sha256 8e71164a4161…).
Integration unions: TABLE prompt cursor and CALC/SOLVE prompt
cursor share one prompt_cursor field (DEL/insert/arrows per
prompt kind), DIST List/Var menu and EQN-type menu AC landings
coexist, MathIO try_render_inner carries both the prompt
flat-slash face and the MATRIX/VECTOR flat-Abs face, and the
INEQ lane's re-sequenced modes/031-034, 066-068, 070 frames
(Var digit added, frames unchanged) are the recorded ones.
Residuals are the oracle-interrupted steady screens in the lane
sections above, still unpinned rather than recorded wrong: TABLE
generation rows/scroll, EQN solution pages, INEQ solving,
general DIST computes and List result column, integral/sum/
derivative results (and tall entry templates), and matrix
inverse/det/multiply/scalar steady screens — every such
computation ends on the oracle's AC Break screen.

## Fraction wrap exactness (2026-12-31)

Black-box trace of `frac 1 ▼ 2 ▶ ▶ + frac 1 ▼ 3 ▶ ▶ =`: ▶
wrapping to a leading fraction lands before the whole template,
a distinct position from the numerator start. Typing there
inserts outside it — a digit is an implicit factor (`9` before
`1/2` is `9/2`, not the mixed `19/2` previously recorded), an
operator precedes it, and the fraction key captures the whole
template as the new denominator (`+□/{1/2}`, then ▼ before the
nested fraction and `3` as its implicit factor: `+1/(3·1/2) =
2/3`). ▶ from before enters the numerator (`91/2`), ◀ wraps to
the exited end (digit multiplies), DEL deletes the template
into a sum (`1+2`), ▲/▼ from before only move the drawn cursor
to the denominator row, ▼ lands at the denominator start
(`1/23` ▼ `9` is `1/923`) and ▲ at the numerator end. Step dot
diffs against the ROM harness went from
`0,12,5,6,2,15,42,42,42,47,85,98,82,122` to
`0,12,5,6,2,2,9,0,0,11,11,10,6,0`; every residual is confined
to a ≤2-column cursor box (blink phase: canonical full-height
on / small-slot off vs the harness capture instant), and the
final frame is exact. Simple wrap (`1+2 ▶ 9 =` → 93) and
left-wrap (`1+2 ◀◀◀◀ 9 =` → 30) finals are exact with
cursor-only intermediate diffs. Manual corpus gains the capture
case and the wrap variants; frame corpus stays 665/665 exact.
WASM rebuilt and served under its content-hashed name
(sha256 21576fc39bf2…).

## DEL / template / function before a fraction (2026-12-31)

Side-by-side black-box trace (same keypresses, clean-room WASM
left, ROM harness right) at the two distinct positions around a
leading `1/2`: before the whole template (▶ wrap) and at its
numerator start (one more ▶). Corrections to the section above:
DEL at either position deletes the template and joins numerator
and denominator (`12`, not `1+2`); the manual-corpus case now
records `12`. Before the whole fraction, a root opens an empty
template factor (`√□×1/2`; filled `√9×1/2 = 3/2`, empty is a
Syntax ERROR) and `^` opens an empty base box with the fraction
as exponent (`□^(1/2)`; `9` fills the base, `9^(1/2) = 3`),
while a function or `(` captures the fraction as its argument
(`sin(1/2)`). At the numerator start, root/function/`(` open
empty templates inside the numerator (`√□1/2`, `sin(□)1/2`,
drawn without the closing bracket until filled) and `^` opens
an empty base there (`□^1/2`; `9` gives `9^1/2 = 9/2`); the
existing numerator following a closed template is a Syntax
ERROR on `=`, as is any literal `)` immediately followed by a
digit (`sin(30)2`), while an exited fraction followed by a
digit stays implicit multiplication. `)` pressed before the
closing paren of the box the cursor is in exits that box
instead of inserting a second `)`. Expanded side-by-side sheet:
59 sequences (both positions × DEL/root/function/fraction/
power/square/log/paren/integral/mixed/ALPHA-fraction/operator/
digit, plus boot/mode/setup/fraction-add/template-add/root/
power/STAT/EQN); semantic finals exact, remaining dot diffs
are cursor blink/claim boxes and the known integral/ALPHA-
fraction-in-a-slot rendering. Frame corpus stays 665/665
exact; manual corpus gains the DEL/template/function cases.
WASM rebuilt and served under its content-hashed name
(sha256 3701318881bf…).

## Slot-size templates + ALPHA advance (2026-12-31)

Black-box side-by-side residuals from the before-fraction sheet:
ALPHA-fraction advance was 13, the device advances 11 (following
digit/fraction two dots earlier; alpha-before-fraction now exact,
alpha-digit diff is cursor blink phase only). In a small slot
(fraction numerator) ALPHA-fraction compresses to 6 rows on
axis 3 (was full 9, pushing the bar three rows down), the
integral integrand and derivative function follow the slot size
(6-row face, small dx, derivative empty box 5x6 offset one dot),
instead of staying full-height. Measured diffs: integral in
numerator 48 -> 6, filled 49 -> 0, ALPHA in numerator 84 -> 17,
ALPHA+digit in numerator 110 -> 5, derivative in numerator
57 -> 8; every remaining diff in the sheet is a cursor
blink-phase/claim box at the capture instant. Frame corpus
stays 665/665 exact. WASM rebuilt under its content-hashed
name (sha256 aa5bd94ad593…).

## Fraction text cursor blink (2026-12-31)

The small (6-row) slot cursor — fraction numerator/denominator
and exponent — was never drawn: only the canonical recorded
phase existed, where it is off. Black-box ROM measurement: the
cursor toggles every 20k instructions (numerator cursor after
fraction+1 is the 2x6 bar at x=7..8, y=1..6). The clean-room
now advances blink ticks in `fx_run`, a key press restarts the
canonical phase (so the 665/665 recorded corpus is unchanged),
and half a period later the phases swap: the fraction text
cursor shows and the full-height cursor is off. Side-by-side
against the ROM in both phases — empty numerator, numerator 1,
empty denominator, denominator 2, 1/2, mixed, power, plain,
empty root, integral — every frame exact, dot diff 0. WASM
rebuilt under its content-hashed name (sha256 2269254fb4e7…).

## Complicated / nested fractions (2026-12-31)

Black-box side-by-side against the ROM for nested fractions:
template in an empty numerator/denominator nests scoped
(`{□/□}/□`, `1/{□/□}`), a typed numerator becomes the inner
numerator, both-slots and triple/quadruple nesting build and
compute, tall layouts scroll/clip vertically with a
bottom-aligned window instead of falling back to flat text,
and the result keeps that window. Root/function/`(` inside a
slot are closed template boxes (`√2/√3`, `sin(30)/2` via `)`);
`▶` out of a function argument leaves the whole fraction.
Fraction after `×`/`÷`/`-`/`(` is group-scoped so the left
operand is not captured; `)` inside a template fraction slot
is literal (Syntax ERROR), while a typed-numerator slash
fraction lets `)` close the enclosing group (`sin(π/2)`).
Sign in an empty slot belongs to the slot (`{-1}/2`,
`1/{-2}`); sign before the template stays at the axis.
Mixed-numerator template nests; `◀`/`DEL` walks through
nested slots match the device. Canonical sequences (nested
numerator/denominator/both, triple, quadruple, navigation,
editing, operators, mixed, negative) end at dot diff 0
against the ROM; remaining known diffs are cursor blink
phase, wide (>15 digit) horizontal scroll, exponent-fraction
`=` and history replay editing. Frame corpus 665/665 exact,
manual corpus 744/744. WASM rebuilt under its content-hashed
name (sha256 63f25fcbfd2a…).

## CMPLX + BASE-N + VERIFY stress round (2027-01-01)

Black-box side-by-side against the ROM, 193 key sequences
(CMPLX powers/roots/division/polar/arg/Conjg/transcendentals,
BASE-N overflow/logic/conversions/prefixes, VERIFY relations
and chains, plus COMP Pol/Rec/Abs neighbours): 181 exact,
the rest cursor-blink phase (6) and VERIFY evaluation, which
the oracle still interrupts with AC Break (6) — VERIFY entry,
menu and pre-evaluation errors compare exact. 177 new exact
frames joined the corpus (842/842, dot diff 0).

Measured and fixed: SHIFT+ENG is i again in CMPLX (∠ is
SHIFT+(-) alone); CMPLX ^ answers only exponents 2/3/-1 on a
complex base, √(complex), complex-exponent e^/10^ and Pol/Rec
in CMPLX are errors; % is eaten in CMPLX/BASE-N; x²/x³/x⁻¹ do
not stack and 2²^3 is a Syntax ERROR; a typed `)` inside the
Abs bars is literal; exact complex components display bare
(1/2+1/3i, √2/2∠45) with the plain-rational digit budget;
S⇔D decimal complex wraps re/im over two lines while an
initially-decimal result scrolls on one line with a filled
▶; SHIFT+= in CMPLX keeps the exact form when both
components are fractions; 10^ keeps its narrow base with a
filled exponent; BASE-N A-F type in every base ((-) is the
letter A, never a sign), a typed entry is reinterpreted (not
converted) on a base switch, an unreadable digit is Syntax
before overflow Math, and hex entry glyphs keep their
double stem when the entry scrolls. Pol/Rec answer r/x in an
expression, display r=/θ= (X=/Y=) standalone and assign X/Y.

## STAT+DIST stress vs ROM (2027-01-01)

Black-box only: same keypresses through the ROM harness and the
clean-room WASM, final LCD dot-diff. Main run 228 sequences (all
eight STAT types, Sum/Var/MinMax/Reg/Distr tokens, x̂/ŷ, frequency
including fractional/zero, quartiles at several n, all seven DIST
types with boundary/invalid parameters, DIST List editor):
**109 exact, 85 oracle AC-Break** (general Reg/DIST computes and
their error variants never settle through this press path, as in
earlier lanes; Ans after cancelling a break is 0, so no result
leaks), **34 settled diffs** including 5 artificial post-break
probes. Follow-up probes pinned the settled mismatches, now fixed:

- DIST parameter validation is **Argument ERROR**, not Math
  (σ≤0, Lower>Upper, Area∉[0,1], p∉[0,1], N=0/non-integer/
  negative, non-integer x, μ≤0).
- sx/sy of constant data is **0** at n=1 and for a single
  freq<1 row; spread data with total freq ≤1 stays Math ERROR.
- **Zero-frequency rows** weigh nothing in sums/means/deviations/
  quartiles but still count for min/max and regression domain
  checks (ln x=0 freq-0 is Math ERROR). All-zero frequencies:
  n/Σ/min/max defined (0/0/min/max), mean/σ/sx/quartiles Math.
- Distr P/Q/R tails match the Abramowitz–Stegun erf
  approximation at 5 significant digits (R(3)=1.35×10^-3,
  R(4)=3.1686×10^-5, P(-5)=2.8711×10^-7); that approximation now
  backs P/Q/R only. Residual: small-t Q still differs in the
  last digit (device Q(0.01)=3.9888×10^-3, Q(0.1)=0.039827 vs
  approx 3.9894×10^-3 / 0.039828).
- Inverse Normal Area=1/2 returns μ exactly (no 1e-16 residue);
  quadratic regression fits in 15-digit decimal (Cramer on the
  normal equations, moderate magnitudes) so exact fits give
  B=0, not a binary epsilon.

Verification rerun of the settled cases plus controls: **61/65
exact**, the 4 diffs being the small-t Q residual above. Manual
corpus gained the settled STAT/DIST cases. General Reg/DIST
result values remain unpinned by this oracle (AC Break), as
before; they are covered by the manual corpus textbook values.

## Lane D EQN/INEQ/MATRIX/VECTOR/TABLE stress (2027-01-01)

157 heavy black-box sequences against the ROM harness: 49 exact
final frames; the rest end on the oracle AC Break screen (EQN/
INEQ solves, matrix inverse/det/mul/scalar, vector scalar, most
TABLE generation) and pin settled result text instead. Fixes:
cubic roots by the depressed-cubic closed form (double/triple
roots exact, casus irreducibilis trigonometric, complex pair),
rational approximation tightened so sqrt(2) no longer displays
as a huge fraction, `(-)` after a result starts a fresh negative
expression (not Ans-), x⁻¹ is a fixed postfix so a following
operator binds to the whole power (`MatA⁻¹+MatA`), TABLE prompt
SHIFT+0 inserts Rnd( and Abs( in a TABLE function is a Syntax
ERROR, and `)` inside a grouped fraction slot is literal again.
Residual: matrix/vector exact element display is origin-
dependent (add/sub/Trn of fraction cells and fraction dot
products show inline fractions, cross elements decimal); the
f64 element store shows decimals there (KNOWN_GAPS).
## Stress-lane integration (2027-01-01)

COMP, CMPLX+BASE-N+VERIFY, STAT+DIST and EQN/INEQ/MATRIX/
VECTOR/TABLE lanes merged. Reconciliations measured from both
lanes: Abs is valid in COMP (`Abs(-3 =` is 3; a typed `)` inside
the bars is literal, so `Abs(-3)` is a Syntax ERROR); Pol/Rec
display r=/θ= (X=/Y=) standalone; Rnd under Sci2 rounds to two
significant figures; the ×10^/10^ exponent slot exits on an
operator in COMP but captures in CMPLX (`10^(1+i)` and
`1.5×10^(2×i)` are Math ERRORs); x⁻¹ neither stacks on a power
postfix nor captures a following operator. Frame corpus
842/842 exact (dot diff 0), manual corpus 821/821. WASM rebuilt
under its content-hashed name (sha256 94aeb102a5aa…).

## EQN/INEQ/MATRIX/VECTOR/TABLE editor stress (2027-01-01)

Black-box only: same keypresses through the ROM harness and the
clean-room WASM, final LCD dot-diff, 120k-instruction settle gap.
Two batches, 1,097 sequences total (EQN/INEQ coefficient editors,
navigation/DEL/AC, solution paging attempts, MATRIX/VECTOR
dimension/cell editors, Mat/Vct menus, TABLE prompts/range/
scroll/Rnd, mode-switch retention, error recovery/Goto, exact
element display, Ans after computes). Before fixes: 476 exact,
178 small diffs (1-24 dots, mostly cursor blink phase), 443 big.
After fixes (rerun of both batches): 623 exact, 230 small, 244 big. The
remaining big diffs are dominated by oracle AC Break computes
(EQN/INEQ solves and solution paging, matrix inverse/det/square/
scalar/div/neg, vector scalar/neg/div) whose settled result text
is pinned in the manual corpus instead, plus generated sequences
that take a wrong menu path on both devices (e.g. vector setup
without its dimension digit).

Measured and fixed:

- Invalid menu digits stay on the menu (EQN type 0/5-9, Mat/Vct
  menu and Dim/Data/which/dimension digits).
- Empty `=` in the EQN/INEQ coefficient editor is an Argument
  ERROR, with AC/Goto returning to the same cell. (The oracle
  interrupts that compute with its AC Break screen, as it does
  singular-inverse and Rnd-fraction generation, so those error
  frames are text-pinned, not frame-pinned.)
- Arrows while typing edit the typed cell expression (insert/
  delete at the text cursor, ▲ start, ▼ end); they do not commit
  and move cells. With empty input, ▲/▼ stay in their column and
  clamp at the first/last row (a one-row grid does not jump to
  the last cell). Same clamp on the matrix/vector result grid.
- SHIFT+7/8/9 (CONST/CONV/CLR) open from the EQN/INEQ/MATRIX/
  VECTOR editors and return there; other SHIFT+digits are eaten.
  SHIFT+4/5 inside the matrix/vector editor opens the Dim/Data-
  only menu; MODE/SETUP cancel returns to the grid.
- Exact element display is origin-dependent and now tracked:
  fraction/root/pi/trig/log/power cell origins keep their exact
  form on the selected-element line and in add/sub/Trn/scalar/
  multiply results and fraction dot products (vector add
  (3/4, 8/15), dot 23/120 promoted from KNOWN_GAPS); plain
  decimal origins and cross-product elements stay decimal; grid
  cells stay decimal. Scalar/multiply exact forms are textbook-
  pinned only, because those computes AC-Break in the oracle.
- DEL on a matrix/vector result grid is eaten; ENG formats the
  selected element; AC in MATRIX/VECTOR leaves blank entry with
  Ans on the result line.
- TABLE: entering the mode clears f/g (range defaults retained);
  function syntax is checked at generation, not at f/g commit
  (f(X)=1+ advances to g(X)=, Syntax ERROR after Step);
  Rnd( of a fraction template is an Argument ERROR at
  generation; Abs( renders as flat text in the f/g prompt.

Residuals, honestly: EQN/INEQ solution screens and paging, Ans
after EQN/INEQ solves, and the AC-Break computes above remain
oracle-unpinned (manual-corpus text only). TABLE prompt template
faces (sqrt/power/fraction/Y entry, Abs cursor) and typed-input
cursor rendering still show small-to-mid dot diffs on some
sequences; most other small diffs are cursor blink phase. This
is not a claim of 100% device parity.

Manual corpus 837/837, frame corpus 842/842. WASM rebuilt
under its content-hashed name (sha256 eb4ea9b0f8fa…).

## MODES transition lane: CMPLX/BASE-N/VERIFY/STAT/DIST (2027-01-01)

Black-box only (same keypresses through the ROM harness and the
clean-room WASM, final LCD dot-diff; no disassembly). 1,076
sequences aimed at behavior transitions rather than computation
values: mode switching preserving/clearing Ans, PreAns, memory,
editor data and typed expressions; STAT editor navigation,
insert/delete and the frequency column; DIST list editor and
parameter prompts; CMPLX setup/result toggles; BASE-N editing,
overflow and logic; VERIFY entry/errors; SHIFT/ALPHA menus in
each mode; AC/ON/DEL in editors; error recovery (AC Cancel vs
arrow Goto). Initial full-budget counts: **754 exact, 47
cursor-blink phase, 49 oracle AC Break, 226 settled diffs**.
After the fixes below the same 1,076 rerun: **907 exact, 56
blink, 49 AC Break, 64 settled diffs** (the settled remainder is
itemised under Residuals; AC Break is the oracle interrupting
long computes such as VERIFY evaluation and general DIST/Reg
results while the key is held, not evidence the instant
clean-room result is wrong for a tap-and-wait flow).

Measured and fixed:

- Mode selection clears history and PreAns and resets STAT/DIST
  editor state (DIST parameters back to defaults); Ans and
  variables survive. Leaving CMPLX truncates a complex Ans/
  variable to its real part, and returning does not restore the
  imaginary part. Re-entering BASE-N resets blank in DEC with
  result 0.
- SHIFT/ALPHA inside a menu toggle the modifier; the next menu
  key is eaten and the menu stays. MODE/SETUP opened from the
  DIST list, prompt or result return there on cancel, and a
  SETUP Fix/Sci/ENG choice recomputes the DIST result line.
  SHIFT+1 in DIST opens the Type/Data/Edit menu (face residual
  below).
- STAT editor: the bottom line shows the cursor cell value
  bottom-right when not typing; Up/Down wrap between row 1 and
  the blank row below the data; Data/Type re-entry lands on the
  first row; SHIFT+digit is eaten except SHIFT+1 (menu) and
  SHIFT+0 (`Rnd(`); a cell error's Goto keeps the typed input,
  AC drops it. Switching single-variable <-> paired-variable
  type gives **Stat ERROR** (even with no data; only AC returns,
  data/cursor intact), while MODE-entry type selection starts
  fresh. A negative frequency counts as its absolute value
  (x=10, FREQ=-1 gives n=1, mean 10; abs vs clamp-to-1 not yet
  distinguished). DEL deletes a whole `P(`/`Q(`/`R(` Distr token.
- Small-t `Q(`: P/R round to 5 significant digits, Q truncates
  toward zero to 5sf for |t|<1.6 (Q(0.05)=0.019938,
  Q(0.1)=0.039827, Q(0.5)=0.19146 now exact). Residual below.
- DIST list: bottom line shows the cursor x value; Down/Up wrap
  around the blank row; AC resets cursor/scroll to the first
  line keeping data; DEL on a line deletes/shifts it and its
  result; typed input plus Up/Down is eaten (unlike STAT);
  SHIFT+digit eaten except SHIFT+1/SHIFT+0. OFF/ON keeps the
  DIST list, prompt or result screen. Parameter prompts support
  Left/Right cursor editing; AC in a prompt keeps entered values
  and returns to the first prompt, AC on a result resets
  defaults. ENG on a DIST result shows a 10-significant-digit
  mantissa (398.9422804×10^-3).
- CMPLX: ▶r∠θ/▶a+bi on a result attach to Ans; DEL on a
  displayed result is eaten (also COMP/BASE-N/STAT); PreAns is
  eaten in CMPLX/VERIFY/BASE-N and SOLVE in CMPLX; a Fix/Sci/
  Norm setup choice puts the result in decimal form so Fix2
  shows 3.00+4.00i.
- BASE-N: SHIFT+digit eaten except SHIFT+3 (BASE menu);
  SHIFT+base keys switch base like the unshifted keys. Non-BASE
  keys (`.`, EXP, fraction, sqrt, calculus, Pol/Rec/Int/Intg/
  nPr/nCr/GCD/LCM, Ran#/RanInt#, π/e, comma, FACT, Abs, inverse
  trig, log-base, ENG, DRG, mixed-fraction toggle) are eaten,
  keeping the already-exact syntax-error cases. Variables work
  in BASE-N as tokens distinct from hex literals (ALPHA+A is
  variable A, unshifted `(-)` is hex A; RCL into a non-empty
  expression inserts the variable). Only hex literals A-F get
  the double-stem glyph; `Ans`/`and`/`or`/`xor`/`xnor`/`Not`/
  `Neg` keep ordinary glyphs, and a logic operator on an empty
  entry does not prefix Ans.
- VERIFY: CALC and SHIFT+CALC insert the `=` relation; M+ and
  STO are eaten. The TRUE/FALSE placeholder shows on fresh
  entry, AC (including error Cancel and OFF/ON wake), but not
  after DEL deletes the sole digit.

Corpus: manual +11 cases (832 total), frame +15 `modes2-*`
cases, each first verified exact against the ROM (857/857,
dot diff 0).

Residuals (64 settled diffs, grouped): `MODE 0` after an entry
shows a garbled/offset MODE-menu-like ROM screen that later
keys do not recover from normally (2 sequences, diff 1272; not
imitated without more evidence); STAT editor SHIFT+7/8/9 open
CONST/CONV/Stat-ERROR-like screens not yet implemented (diff
317 each) and the Stat ERROR face itself differs (358) though
its behavior is right; DIST SHIFT+1 menu face is a one-line top
strip on the device vs the clean two-column menu (116/146, and
221 from a parameter prompt where it is still eaten); VERIFY
error-Goto cursor rendering (54-193), `≥`/`≤` entry glyphs
(49), `= DEL` placeholder/cursor (188); STAT FREQ header
glyph/position (52 across 13 sequences) and LineIO x̄ entry
(59); BASE-N variable glyph shapes (A 45, X 86, M 79-81) and
long-BIN error-Goto scrolling (55-57); CMPLX LineIO result
layout (101), Sci complex result rendering (327; text
3.0×10^0+4.0×10^0i is right, the MathIO exponent layout is
not), angle-key entry glyph (90) and syntax-error Goto
(103/450); DIST result OFF/ON then Ans (43); small-t Q still
off in the last digits at t=0.01 (clean 3.9893×10^-3 vs device
3.9888×10^-3) and t=0.001 (3.9894×10^-4 vs 3.9838×10^-4).

## COMP+EDITOR parity lane (2027-01-01)

581 black-box key sequences (editor navigation/editing, history,
wide entry, templates, SETUP/CLR, memory, CALC/SOLVE, calculus
entry, LineIO/MathIO, Fix/Sci/Norm, angle/ENG/DMS/percent/
recurring/FACT, errors) through the ROM harness vs the clean
room, final LCD dot-diff with a blink/settle scan: **421 exact,
91 blink/small (best diff ≤20), 69 diff >20**, of which 21 are
large (>200) and mostly the oracle AC Break screen (SOLVE,
integral/derivative/sum computes, some fraction-history `=`,
empty-argument `sin =`), which pin no settled behaviour. This
is not whole-device parity.

Settled mismatches fixed: wide MathIO entry scrolls in 8-dot
columns (offsets 1, −7, −15, −23, −23, −31 for 15–20 digits)
with a filled scroll-right triangle only once content runs past
the last column; LineIO is a real flat face (9-row entry, 2-wide
cursor, INS underline, Ans on the result line, 10-significant-
digit decimal, `1⌐2` exact fraction, 13-cell window with filled
scroll-left triangle) whose templates linearise (`2^(3`,
`log(2`, `√(`, small ×10 mark with baseline exponent, small
`10^(`/`e^(` base, superscript `⁻¹`/`²`, mixed `13/4` answering
`1⌐3⌐4`); LineIO `/` is plain division (1/2+3 = 7/2) while its
exponent/radicand boxes capture (2^(3+4 = 128, √(9+7 = 4), and
`10^` captures in both displays (10^(2+3 = 100000; only `×10^`
exits on an operator); LineIO arrows do not wrap and ▶ steps
between template slots; calculus templates show flat with
commas in LineIO; DEL on a result is eaten; ▲ on a result
recalls the previous calculation, ▲ while typing is eaten, and
history recall restores the exact form; SETUP `1:MthIO` opens a
Display submenu (1:MthIO / 2:LineIO) while `2:LineIO` selects
directly; SHIFT+fraction after a result no longer panics.
Manual corpus gained the settled COMP/LineIO cases (833 cases);
frame corpus stays 842/842 exact. WASM rebuilt under its
content-hashed name (sha256 b53ef5534244…).

Residuals (settled, not fixed): template-exit cursor/DEL
semantics after fraction/exponent/root (◀◀ DEL and typing at
the exit), log-base ▼ argument box cursor, derivative/integral
tall-template entry and LineIO calculus slot pitch, nth-root
LineIO glyph, SETUP Display submenu geometry and LineIO landing
Ans suppression, STO/RCL prompt faces, ENG/DMS/angle small
diffs, CALC prompt small diffs, empty-argument inline
`Syntax ERROR`, and every AC-Break-interrupted compute above.

## MODES + COMP integration onto EQN/cursor dev (2027-01-01)

The MODES transition lane and the COMP+EDITOR lane above were
reconciled onto `dev` after the double-cursor fix (#1087) and the
EQN/INEQ/MATRIX/VECTOR/TABLE editor lane (#1089) merged, superseding
#1090 and #1092. Conflict unions kept every lane: `MenuKind` gained
`MatrixMenuEditor`/`VectorMenuEditor` (EQN), `DistStatMenu` (MODES)
and `SetupDisplay` (COMP); the manual corpus keeps the EQN, MODES
and COMP case sets (860/860; the generation-time `table abs syntax`
variant from the EQN lane is the one kept); frame corpus 857/857
exact (dot diff 0). WASM rebuilt once from the integrated source
under its content-hashed name (sha256 1891cc939232…), plugin
version 1.2.3. The per-lane corpus/WASM figures in the sections
above describe those lanes as originally landed, not this
integration.

## Lane C residuals: CMPLX/BASE-N/VERIFY/modes/setup/errors (2027-01-01)

Black-box ROM harness vs clean room, final LCD dot-diff with a
blink scan. A 64-sequence broad batch (CMPLX, BASE-N, VERIFY,
SETUP, MODE, errors, STAT, DIST, navigation) went to **56 exact,
6 blink-only (best diff 0), 2 settled diffs** (SETUP `1:MthIO`
submenu face 209, DIST Ins/Del-A submenu 2); the targeted probe
sets for each fix below are exact or blink-only. This is not
whole-device parity; AC-Break-interrupted computes (VERIFY
evaluation, general DIST/Reg, EQN/INEQ solves, TABLE generation,
integral/sum/derivative, matrix inverse/det/mul/scalar) still
pin no settled behaviour.

Fixed: VERIFY `≥`/`≤` entry glyphs (relation tokens in the
MathIO equation parser; bottom bar 30 dots); BASE-N variable
entry A–F/M/X/Y (the alpha-fraction token collided with variable
A at U+E030 — moved to U+E040 — and the parser now accepts the
variable tokens as atoms); CMPLX Sci complex results
(`3.0×10^0+4.0×10^0i` parses, implicit `i` after a Sci term);
CMPLX LineIO complex result wraps (real part middle line, signed
imaginary part result line, both right-aligned); STAT FREQ
header position/glyphs (x=17+28·col, editor F/E/Q faces); STAT
single↔paired type switch asks **Clear Memory?** (`=` deletes
the data and switches, AC keeps type/data/cursor) — the earlier
"Stat ERROR" reading was wrong and is corrected here and in the
tests; SHIFT+7/8/9 (CONST/CONV/CLR) open from the STAT editor,
DIST list editor and DIST parameter prompt and return there
(constant/conversion tokens land in the cell/prompt input, CLR
confirm returns to the originating screen, EQN editor included);
DIST SHIFT+1 menu shapes (list `1:Type 2:Edit` with Edit opening
Ins/Del-A, prompt/result `1:Type` alone, digits past the item
count eaten); editor scientific cells draw `×10^` as two glyphs
(second carries the exponent sign) so `1×10^-27`/`9.9×10^-3`
fit the six-glyph cell; editor digit 7 face; constant-symbol
subscripts on editor entry lines (`m_p`).

Manual corpus 870/870 at lane landing; frame corpus 857/857
exact. Merged with lane A (Result Format LineO) on dev; WASM
rebuilt from the merged source under its content-hashed name;
plugin version 1.2.5.

Residuals (settled, not fixed): MODE 0 garbled ROM screen
(1272, not imitated); VERIFY relation-empty Syntax ERROR title
face (191) and VERIFY DEL placeholder/cursor (170+); CMPLX
LineIO decimal-component result layout (188) and LineIO `3-4i`
minus glyph (4); SETUP Display submenu face (209); DIST
Ins/Del-A submenu (2); DIST prompt/list constant entry faces
(43/16) and non-`p` subscript glyphs on editor entry lines;
error-Goto cursor/scroll small diffs; DIST OFF/ON then Ans;
small-t Q last digits (t=0.01/0.001); LineIO x̄ entry.
## COMP residuals lane A: Result Format + template DEL (2027-01-01)

Black-box only (same keypresses through the ROM harness vs the
clean room, final LCD dot-diff with a blink scan; the analysis
zip's disassembly was not opened). 215 probe sequences across
COMP/editor/cursor, SETUP, log-base, STO/RCL, DMS, ENG, CALC
and empty-argument areas.

Fixed, each verified exact (best blink diff 0) against the ROM:

- **SETUP 1 is `Result Format?` (1:MathO / 2:LineO)**, not a
  Display/MthIO/LineIO submenu. LineO keeps MathIO entry and
  the MathIO indicator with LineIO-style results:
  fraction-template results stay exact (`1/2+1/3` is `5/6`),
  other exact forms answer decimal (`√2` is `1.414213562`,
  `π` is `3.141592654`, `sin(30)` is `0.5`, `1÷2` is `0.5`).
  The submenu face itself is now dot-exact (was diff 209).
- **DEL just outside an exited fraction/exponent template
  re-enters it** (`1/2` ▶ DEL keeps `1/2`, ▶ DEL DEL is
  `1/`; `2^3` ▶ DEL keeps `2^3`). The same holds after
  ²/³/^-1: first DEL re-enters, second deletes inside
  (`2²` DEL DEL and `2²` ◀ DEL leave the empty superscript
  box, Syntax ERROR on `=`; `2x⁻¹` ◀ DEL is `2^-`).
- **DEL at an exponent-box start deletes the `^`**, merging
  base and exponent (`2^3` ◀ DEL is `23`, then `4` is
  `243`); denominator-start DEL still steps back to the
  numerator. DEL deleting a root template also removes its
  matching close (`√(9)` ◀◀ DEL is `9`, not `9)`).
- **Log-base argument placeholder** shows while the base is
  being typed (`log_[2` shows the argument box), not only
  for an empty base.

Manual corpus gained 18 cases for the above. WASM rebuilt
under its content-hashed name (sha256 df9aae285b9f…), plugin
version 1.2.4.

Residuals (settled, not fixed): log-base ▼ enters a boxed
argument whose `=` is Syntax ERROR on the device (diff
33–100; ▶ entry is the working path, diff 9 blink-phase),
nth-root template-exit DEL (diff 51), sin-argument-exit DEL
(diff 123), LineO S⇔D from a decimal sqrt result (diff
186), DMS entry glyph/cursor (diff 6–18), squared-fraction
entry cursor (diff 18), and the garbled entry screen after
a sole empty trig/paren `=` (not imitated without more
evidence). This is not a claim of 100% device parity.

## Lane B residuals: STAT/DIST/EQN/INEQ/MATRIX/VECTOR/TABLE (2027-01-01)

Black-box only: same keypresses through the ROM harness and the
clean room, final LCD dot-diff with a blink/settle scan; no
firmware code was read and no ROM/oracle is bundled or committed.
A broad 158-sequence batch across STAT, DIST, EQN, INEQ, MATRIX,
VECTOR and TABLE settled 147 sequences (131 exact, 2 small
diffs of at most 20 dots, 14 settled diffs over 20 dots) and
hit the oracle AC Break screen on 11. After the fixes below
(including the STAT/DIST menu work that landed in parallel in
lane C and was reconciled on rebase), a corrected focused
56-sequence batch measured **39 exact, 9 small, 2 settled diffs,
6 AC Break, 50 settled**. This is not whole-device parity.

Fixed in this lane: Distr `P(`/`Q(`/`R(` with an empty argument
evaluates Ans and shows e.g. `P(Ans)`; small-t `Q` uses the true
CDF with the measured sub-0.01 offset (`Q(0.01)=3.9888×10^-3`,
`Q(0.001)=3.9838×10^-4`; the empirical offset still leaves
`Q(0.005)`/`Q(0.02)` one last digit off); DIST result OFF/ON
wakes on the first parameter prompt with values retained, and
editor/prompt screens (including a TABLE range prompt waking on
`f(X)=`) survive OFF/ON; a one-row TABLE settles at once and
draws the settled grid (`x | f(X)` / `x | f(X) | g(X)` columns,
row numbers, inverted cursor cell, cursor value bottom-right,
cursor wrapping through the blank row below the data) instead
of the text list; MATRIX/VECTOR scalar exact fractions (vector
dot `23/120`) draw inline with a slash at the bottom right, not
stacked; a CONST/CONV token chosen from the STAT editor lands
in the cell input.

Manual corpus gained 13 lane-B cases. WASM rebuilt from the
rebased source under its content-hashed name (sha256
69b98742e160…), plugin version 1.2.6.

Residuals (settled, not fixed): LineIO x̄ token entry (77 dots);
STAT editor constant-token cell entry face (26); TABLE one-row
grid (22) and two-function grid (26) glyph/position detail;
matrix/vector fraction grid element (10), vector-dot inline
fraction (16), Distr empty-argument entry face (9), DIST
Ins/Del-A submenu (2). Unpinned because the oracle interrupts
them with AC Break, so no settled screen is claimed: EQN
solution pages/solves, INEQ solving, general DIST computes,
multi-row TABLE generation rows/scroll, matrix
inverse/det/multiply/scalar, vector scalar, and the other
long computes (integral/sum/derivative) outside this lane.

## Black-box parity framework rounds 1-3 (2027-01-01)

A repeatable black-box framework now lives in `parity/`:
`gen-sequences.mjs` deterministically generates the 392-sequence
denominator in `sequences.tsv`, and `harness.mjs` sends the same
physical keypresses to the clean-room WASM and to Eyad's locally
supplied ROM oracle, comparing LCD frames dot-for-dot after a
blink-tolerant settle scan. No firmware is committed and no
firmware internals are inspected. CI cannot run the oracle, so
`tests/parity_framework.rs` guards the denominator, round/topic
coverage, unique ids, and `parity/ratchet.json` consistency.

Honest denominator for the shipped WASM in this change, after
integrating the lane A/B/C residuals already on `dev`: 392
sequences total; 66 were interrupted by the oracle AC Break
screen and pin no settled frame behaviour, leaving a settled
denominator of 326. Of those, 283 were exact, 32 differed only
by cursor-blink phase, and 11 settled diffs remained (10 `diff`,
1 `big`). This is not a claim of 100% whole-device parity:
unprobed combinations and non-LCD behaviour remain unmeasured.

By round: round 1 residuals, 154 total (83 exact, 10 blink, 59
AC Break, 2 diff); round 2 mode/topic sweep, 143 total (130
exact, 6 blink, 5 AC Break, 1 diff, 1 big); round 3 generated
combinations, 95 total (70 exact, 16 blink, 2 AC Break, 7 diff).
The baseline before this lane's fixes was 391 sequences: 266
exact, 32 blink, 65 AC Break, 23 diff, 5 big.

Fixes from these rounds: MathIO fraction key inside a mixed
fraction numerator now nests instead of stepping to the
denominator; STO/RCL followed by hyp selects variable C instead
of opening the hyp menu; Ans continuation preserves an exact
rational result (`1/3 = +1 =` gives `4/3`, squaring gives `1/9`);
an exited x10^ notation binds following input to the whole
notation and renders its grouping parentheses; log-base argument
shows the placeholder box; history recall of a non-latest entry
lights scroll-up instead of Disp; CONST/CONV eats a first digit
above 4. The frame corpus grew from 857 to 1001 recorded exact
final frames (144 newly recorded, deduped by key sequence), all
exact with dot diff 0; the manual corpus is 907/907. WASM was rebuilt from the integrated
source under its content-hashed name (sha256 ae5cece9ea9f...),
plugin version 1.2.7.

Residual settled diffs (11): x10^ template-exit DEL/type/
operator/negative render and cursor semantics (5 sequences,
24-154 dots, values correct); Abs template-exit following
digit/operator/square render size/cursor (3, 18-38 dots, values
correct); DMS result glyph shapes (18); radian `pi/2` tall
fraction layout (65); empty-argument `sin =` compute never
settles in the oracle (458). AC-Break class (66):
EQN/INEQ solution screens and paging, matrix/vector computes,
calculus, VERIFY, STAT regression and DIST computes remain
oracle-unpinned as frames; settled result text is pinned in the
manual corpus instead. The AC Break screen is never imitated.
v

## Black-box parity framework round 4 (2027-01-01)

Round 4 closed the 11 residual settled diffs from rounds 1-3 and
added 17 settled probes for the newly pinned behaviour (409 total).
Measured with the same oracle/harness: 312 exact, 32 blink-only,
65 AC Break, **0 settled diffs** (settled denominator 344).
`parity/ratchet.json` now floors exact at 312 and caps settled
diffs at 0; the frame corpus grew to 1018 recorded exact final
frames, all exact with dot diff 0.

Behaviour pinned black-box this round: exiting a trailing x10^
exponent with right wraps to the expression start (following
input lands at the front, e.g. `1 EXP 3` right `+1=` is 11000);
right at the end of an unclosed function/paren argument also
wraps (Abs and log-base argument boxes still exit normally);
DEL with the cursor at the start deletes the first token (a
leading fraction unwraps); a lone open function/paren on `=`
applies to Ans; following-token spacing after Abs (+2 dots, top
aligned) and after 10^/e^ boxes (+1 dot); DMS entry marks all
draw the same ring glyph; exact pi-coefficient results draw the
coefficient fraction followed by full-size pi; an empty x10^
mantissa takes no leading gap.

Still not whole-device parity: the 65 AC-Break sequences
(EQN/INEQ solution screens, matrix/vector/calculus/DIST long
computes) pin no settled frame behaviour, and unprobed
combinations, timing, contrast and sound remain unmeasured.
WASM rebuilt from this source under its content-hashed name
(sha256 ae5cece9ea9f...), plugin version 1.3.3.

## Heavy torture round 5 (2027-01-02)

Internet-sourced violent tests, measured black-box (same keys into
the ROM oracle and the clean-room WASM, LCD frames dot-for-dot;
the ROM result is the expected result even when mathematically
"wrong"): Mike Sebastian's calculator forensics
(rskey.org/~mwsebastian/miscprj/algorithm.htm), Casio's official
calculation ranges (support.casio.com fx-570ES PLUS/991ES PLUS
technical information: 15 internal digits, DEG trig |x|<9x10^9,
RAD |x|<157079632.7, sinh/cosh |x|<=230.2585092, factorial
0-69), Rump's cancellation example, large-argument trig
(numerics.net), NIST Hilbert matrices, and normal-distribution
far tails. 156 candidate sequences: 100 exact, 33 AC Break,
1 blink, 22 settled diffs before fixes.

Fixes landed from the settled diffs: Deg/Gra trig reduces the
argument modulo the period in exact decimal first
(sin(123456789 deg), tan(89.999999 deg) keep their last digits;
quadrant mapping corrected, tan(90 deg) is Math ERROR);
odd-denominator roots/powers of negatives are signed
(3√[-8] = (-8)^(1/3) = -2, (-8)^(2/3) = 4); perfect-power exact
form only for integer bases ((8/27)^(1/3) = 0.6666666667, but
8^(-2/3) = 1/4); ln/log/log-base near 1 through the exact
decimal offset (ln(1+10^-12) = 10^-12), stable acosh/atanh near
1, (1+10^-12)^(10^12) = e; nCr/nPr computed as exact integers
rounded once to 15 digits (100C50 - 100C49x51/50 = 0); STAT
Distr P/R far tails computed as the tail product itself
(R(8) = 6.2847x10^-16, R(10) = 7.7703x10^-24, the device's
A&S-class approximation, not the true tail and not 1-CDF
cancellation); right out of a x10^ exponent inside Abs bars or
another box no longer wraps to the expression start
(Abs(1x10^99+1x10^99i) = 1.414213562x10^99).

120 heavy sequences entered the denominator (90 exact, 30 AC
Break): 529 total, 402 exact, 32 blink-only, 95 AC Break,
**0 settled diffs** (settled denominator 434). Frame corpus
grew to 1085 recorded exact final frames, dot diff 0.

Residuals, documented not hidden: the forensics chain
(sin^-1(cos^-1(tan^-1(tan(cos(sin(9))))))) is exactly 9 here
vs the device's 9.000000007-class fingerprint; large-argument
radian trig (sin/cos/tan(10^6 rad), sin(157079632 rad)) is
mathematically correct here and less accurate on the device,
whose reduction model is not yet fitted; Rump's example and
several entry faces (Abs bars / stacked fraction / scientific
template tall rendering, root result scientific form) differ
in frame while values agree. AC-Break sequences pin no settled
frame. Still not whole-device 100% parity. WASM rebuilt under
its content-hashed name (sha256 ae5cece9ea9f...), plugin
version 1.3.4.

## Button/combo round 6 (2027-01-02)

Black-box button/combination probes (2795 sequences across three
lanes) found 168 settled diffs. Fixes landed by class: ON/OFF
retention (Ans, EQN/INEQ/DIST/TABLE editors, mode wake faces),
ALPHA fallthrough inert, empty-base postfix templates, initial
ENG/SHIFT+SD inert, SOLVE-on-blank inert, CALC re-prompt, CLR
Complete blanking, FACT blank/SD, remainder division (÷R with
`2,R=2` standalone display), variable E vs scientific notation,
exact Ans/variable retention (Rec/Pol/Rnd/STO-RCL), template-box
DEL for 10^/e^/×10^, DMS-plus exact form, SHIFT+= keeping
fraction-template results exact, DIST List/Var and matrix/vector
dimension-menu ◀, TABLE f(X)= SHIFT+7/9 menus, CMPLX/VERIFY
integral key eaten, Abs(0)=0, STAT editor `=` on the last data
row, BASE-N d/b prefixes in HEX, RCL+variable in editors/prompts
and after a result, arg(/Conjg( without Ans wrap, Rnd( wrapping
Ans, and editor ×10^ rendering.

32 representative fixed sequences entered the denominator as
round 6 (all 32 exact): 561 total, 434 exact, 32 blink-only,
95 AC Break, **0 settled diffs** in the denominator (settled
denominator 466; rounds 1-5 counts carried from the round-5
measurement, frame corpus re-verified exact). Frame corpus grew
to 1115 recorded exact final frames.

Residuals from the probe lanes, documented not hidden: of the
168 settled probe diffs, subset re-runs plus spot verification
leave roughly 87 settled (editor/prompt ENG engineering-display
faces, TABLE/DIST template prompt faces, BASE-N CALC/SOLVE and
invalid-digit faces, CMPLX S⇔D/Fix/polar faces, matrix menu
scroll/retention faces, nested-template exact forms and
navigation, lone-`)`/factorial/sign-spacing glyph faces, and
Ran#/RanInt# sequence values). AC-Break sequences pin no settled
frame. Still not whole-device 100% parity. WASM rebuilt under
its content-hashed name (sha256 ae5cece9ea9f...), plugin
version 1.3.6.

## Remaining-diffs round 7 (2027-01-02)

Three probe lanes (182 sequences) found 36 settled diffs against
the round-6 build. Fixes landed by class: ENG explicit-exponent
state (small/zero/prompt faces, SHIFT+ENG stepping), BASE-N
SOLVE inert, hex letters not CALC variables, invalid digits
accepted in the editor entry, fraction templates inside log-base
and nth-root slots, CMPLX exact fractions retained under Fix,
no recurring form in CMPLX, S⇔D polar conversion when no exact
cycle shows (Fix/Sci/sci-notation magnitude), EXP ×10^ exponent
exits for a following factor/i in CMPLX while a typed ×10^ power
still captures (token-origin marker), narrow unary minus after a
binary +/- or leading sign, matrix/vector AC clearing an
uncommitted cell edit in place, and the MATRIX menu ▼
single-line Dim/Data face.

Lane re-runs against the rebuilt WASM: A 54 exact / 4 blink /
4 diff of 62, B 48 / 3 / 9 of 60, C 49 / 2 / 9 of 60 (22 settled
probe diffs remain, mostly render faces: TABLE f(x) template
geometry, CMPLX two-line expression compression and polar
render, matrix menu scroll spacing and mode-roundtrip retention,
nested-template vertical layout, lone-`)`/factorial cursor,
unary-minus spacing, ENG at a typed CALC value, BASE-N hex CALC
face). 10 representative fixed sequences entered the denominator
as round 7 (all exact): 571 total. Frame corpus re-verified
1115/1115 exact. AC-Break sequences pin no settled frame. Still
not whole-device 100% parity. WASM rebuilt under its
content-hashed name (sha256 ae5cece9ea9f...), plugin version
1.3.7.

## Remaining-diffs round 8, lane A (2027-01-02)

Lane A categories: TABLE f(x) template geometry,
nested-template vertical layout, lone-`)`/factorial cursor.
103 constructed probe sequences found 47 settled diffs against
the round-7 build; after the fixes 100 are exact/blink-only and
3 settled diffs remain (TABLE log-base fraction argument face,
integral bounds spacing with a fraction integrand, TABLE
log-argument ▶ cursor face). Fixes by class:
the TABLE f(X)=/g(X)= prompt is a template editor (fraction
key opens a numerator box, ▼/▲/▶ slot moves, log-base ▶ enters
the argument, calculus slots step, Abs draws bars, ∫/d/dx/Σ
keys are eaten); lone `)` and leading `!` are full-size glyphs
with the ordinary cursor, not the flat fallback; `10^`/`e^`
base sits five rows below the exponent's bottom however tall
the exponent is, with the 5-row small base in a fraction
numerator; a function argument in a small slot draws no
closing bracket; small-slot parens are full cells; subscript
drop is two rows higher in a small slot; function/exponent
boxes filling a fraction numerator drop ▼/▶ to the outer
denominator; log-base templates inserted in a fraction slot
are closed up front so the outer slash is not captured.

16 representative fixed sequences entered the denominator as
round 8 lane A (13 exact, 3 blink-only): 587 total, 456 exact,
36 blink-only, 95 AC Break, **0 settled diffs** in the
denominator (settled denominator 492). AC-Break sequences pin
no settled frame. Still not whole-device 100% parity. WASM
rebuilt under its content-hashed name (sha256
f7f13ffe3507...), plugin version 1.3.8.
## Remaining-diffs round 8 lane B: CMPLX/polar/unary (2027-01-02)

Black-box probes (127 sequences: unary-minus positions, CMPLX
entry/result widths, polar conversion/setup/Fix/Sci/angle units)
against the round-7 build: 92 exact, 10 blink-only, 17 diff,
7 big, 1 AC Break. Fixes landed by class: a narrow unary minus
after a binary +/- or a leading sign now actually parses as
unary (it was re-read as a wide binary minus: `3+-5`, `--5`,
`-3+-4i`) and keeps the full 6-dot advance with a 3-dot glyph;
a fresh ▶r∠θ conversion / polar-setup result stays on one line
and only S⇔D wraps it `r` / `∠θ` (the S⇔D Fix/Sci polar
conversion keeps the device face `3.00` / `+∠53.13i`, still
~100 dots off in the lower line's compression); a zero angle
shows the bare modulus (`4`, not `4∠0`); Fix0 polar components
keep their decimal points (`5.∠53.`); a factor after a ×10^
exponent binds to the whole scientific term in entry too
(`2×10^3i`, `2×10^3X`, `1×10^20+1×10^20i` one line instead of
the flat parenthesised two-line face); complex components drop
only when exactly zero (`1×10^-20+2×10^-20i` both display).

Probe re-run: 114 exact, 10 blink-only, 1 diff, 1 big,
1 AC Break. Residuals, documented not hidden: tall exact
fraction result under a tall fraction expression
(`41/152+263/41i`, device shifts the expression up and shows
no result line), `1/2∠1/3` Syntax ERROR face, the S⇔D
Fix/Sci polar lower-line compression above, and
`NEG 2∠30` interrupted by AC Break. 13 representative fixed
sequences entered the denominator as round 8 (all exact):
584 total. AC-Break sequences pin no settled frame. Still not
whole-device 100% parity.
## Remaining-diffs round 8 lane C (2027-01-02)

Categories: matrix menu scroll spacing, mode-roundtrip
retention, ENG at a typed CALC value, BASE-N hex CALC face.
Black-box probing (190+ constructed sequences) found and fixed
by class: the MATRIX menu ▼ face is the two below-the-fold
items renumbered on one line, **1:Ref 2:Rref** (not Dim/Data),
inserting Ref(/Rref( with textbook row-echelon evaluation (the
oracle AC-Breaks their evaluation, so no settled result frame
is pinned); pressing a menu's own SHIFT+digit again cancels it
like AC; CALC prompts only in COMP/CMPLX and SOLVE only in
COMP (inert in STAT/MATRIX/VECTOR/BASE-N/VERIFY, ALPHA+CALC
is = only in COMP/CMPLX/VERIFY), so typed hex is no longer
evaluated by CALC; ENG at a CALC/SOLVE prompt steps the stored
value only before anything is typed and never carries into
the result or next prompt, while in CMPLX the ENG key inserts
i in the prompt too, and a nonzero stored value lights Disp;
STAT/MATRIX/VECTOR entry is linear even in MathIO; the LineIO
result line reads 0 after AC/mode entry/selecting LineIO
(Ans itself survives the roundtrip and shows while typing
over a result). 12 representative sequences entered the
denominator as round 8 lane C (11 exact, 1 blink): full run
583 total, 456 exact, 33 blink, 94 AC-Break, 0 settled diffs.
Manual corpus 937 cases. Remaining in these categories:
fraction-first template entry in STAT/MATRIX, CALC-prompt
fraction geometry, and SETUP Fix/Norm result faces (outside
this lane). Still not whole-device 100% parity. WASM rebuilt
under its content-hashed name (sha256 ae5cece9ea9f...), plugin
version 1.3.8.

## Round 8 integration (2027-01-02)

The three lane sections above were integrated onto current `dev`
and re-measured as one build: denominator **612 total, 482 exact,
36 blink-only, 94 AC Break, 0 settled diffs** (settled
denominator 518). WASM rebuilt under its content-hashed name
(sha256 d49ea1b74318...), plugin version 1.3.8. Remaining honest
residuals are the per-lane lists above (a handful of render faces
per lane) plus AC-Break computes pinning no settled frame; still
not whole-device 100% parity.

## Round 9 lane A: render faces (2027-01-02)

The three round-8 lane A residuals, probed by class (32 core
sequences before: 4 exact, 12 blink-masked settled faces, 15
diff, 1 big; after: 30 exact, 2 blink. 21 neighbour sequences
after: 17 exact, 3 blink, 1 diff). Fixes: the `log_[base](arg)` argument
bracket is a template bracket and always draws, tall with a
fraction argument, in COMP and TABLE alike (a plain function
argument still draws no `)` until typed); TABLE f(X)= ▶ leaves
the innermost template as in COMP — a plain function/paren
argument wraps to the start (`log(X` ▶ `5` is `5log(X`, the
cursor face that was the residual), a radicand/Abs/log-base
argument closes with `)`, a fraction denominator/exponent is
grouped so following input binds outside it; a fraction (or
exponent) integrand steps to the integral/sigma bounds with
▶▶/▼/▲ instead of re-entering the denominator, the trailing
dx sits three dots after an integrand ending in a tall closing
bracket/bar and one dot otherwise, and a tall sigma argument
gets tall brackets. 18 representative sequences entered the
denominator as round 9 lane A (17 exact, 1 blink): **630 total,
503 exact, 33 blink-only, 94 AC Break, 0 settled diffs**
(settled denominator 536). Frame corpus 1130. Residual from
the neighbour probes, documented not hidden: ▼ from a
derivative fraction function (`d/dx(1/2` ▼ `3`, diff 75) and
the tall-Abs/sqrt-fraction integrand vertical faces. Still not
whole-device 100% parity. WASM rebuilt under its
content-hashed name (sha256 b02aec70520c...), plugin version
1.3.9.

## Round 8 lane B render faces (2027-01-02)

The three render residuals left by the lane B section above were
re-probed black-box by class (72 constructed sequences: tall
entry/result columns, fraction/mixed operands after `∠` and
neighbouring operators, S⇔D under Fix/Sci/sci-magnitude/polar
setup/conversion, real/imag-only, exact/decimal-only). Against
the round-8 integration build: 47 exact, 2 blink-only, 14 diff,
9 big. After the fixes: **70 exact, 2 blink-only, 0 diff, 0 big**
(the 2 blink-only are pre-existing indicator-phase cases).

Corrections to the earlier reading, established cell-by-cell:
the S⇔D Fix2 face for `3+4i` is `3.00` / `+4.00i` — there is no
`∠` overlay and no angle digits; the diagonal strokes are the
ordinary `4` glyph. The earlier `+∠53.13i` description (and the
clean-room code that drew it, ~100 dots off) was a misreading.
Likewise `1/2∠1/3` is not a Syntax ERROR on the device: it
renders both fractions at one level and computes (slowly — a
single `=` can still show the entry during the settle scan).

Fixes by class: when a tall exact result's column meets a tall
entry's column with no blank row between, the entry shifts up
one row (`41/152+263/41i` entry rows 1-15, result rows 17-31;
beside-column results keep the usual top row); a fraction
template opens after `∠`, `nCr`/`nPr`, VERIFY relations and the
dot product, scoped so `2∠1/3` reads as 2∠(1/3), and a mixed
template after an operator is scoped the same way (the unscoped
mixed template after `∠` also panicked on a char boundary —
fixed); S⇔D with no displayable exact form (plain exact
suppressed under Fix/Sci, sci-notation magnitude, polar setup
with no exact polar form) toggles the two-line decimal wrap in
CMPLX instead of converting to polar — rectangular `3.00` /
`+4.00i`, Sci components compressing `×10^` on both lines
(`3.0×10^0` / `+4.0×10^0i`), polar setup `5` / `∠53.13010235` —
while a ▶r∠θ conversion still only wraps, an exact-displayable
form still cycles exact/decimal, a rectangular decimal with no
exact form in Norm stays inert one-line, Fix/Sci real results
stay decimal (`3` under Fix2 stays `3.00`), and imag-only
Fix/Sci S⇔D stays one line (it previously crashed the WASM).

16 representative fixed sequences entered the denominator as
round 8 `round8-laneB-render` (all exact): full run **628 total,
498 exact, 36 blink-only, 94 AC Break, 0 settled diffs**
(settled denominator 534). Frame corpus 1135/1135 exact (11 new
final frames recorded; slow computes whose final frame is still
the entry pin nothing). Manual corpus 952 cases. WASM rebuilt
under its content-hashed name (sha256 f1f6493fb699...), plugin
version 1.3.9. Residuals, documented not hidden: `NEG 2∠30`
still interrupted by AC Break and pins no settled frame; slow
ROM computes (tall exact CMPLX, angle-fraction `=`) can leave
the final frame pre-result even when the settle scan matches;
unprobed combinations, timing, contrast and sound remain
unmeasured. Still not whole-device 100% parity.

## Round 9 lane C render faces (2027-01-02)

Scope: the round 8 lane C residuals — fraction-first template
entry in STAT/MATRIX, CALC-prompt fraction geometry, SETUP
Fix/Norm result faces — probed by neighbouring class
(218 constructed sequences). The main 80-sequence probe went
from 42 exact, 9 blink-only, 19 diff, 6 big, 4 AC Break to
74 exact, 6 blink-only, 0 settled diffs. Fixes landed by
class: STAT/MATRIX/VECTOR calculation screens and editor
bottom lines, CALC/SOLVE typed prompts, DIST parameter and
TABLE Start/End/Step prompts all edit linearly (fraction key
is the ┘ separator in entry order, `√(2`, `2^(3`, the log key
is plain `log(` there — only TABLE f(X)= keeps the log-base
template — ∫/d/dx keys are eaten on the linear screens while
Σ/∏ are flat, ▶ leaves a fraction but not a power, ▲ in a
STAT cell moves the entry cursor to the start); a typed CALC
value keeps its exact form (`1┘2` in `X+1` answers `3/2`);
STAT/MATRIX/VECTOR scalar results are decimal with the
linear expression face, a Distr sci result keeps the small
×10 band, and an empty Distr argument shows `Q(Ans`;
choosing Fix/Sci/Norm re-derives the result form from
scratch (exact form returns even after S⇔D, plain integers
follow the new Fix/Sci, ENG form is dropped, DMS stays),
ENG wins over the Fix display while Sci still bounds its
mantissa, S⇔D is inert while the ENG form shows, and Fix0
keeps its decimal point (`3.`). A linear-render crash on an
unclosed log base is fixed.

30 representative fixed sequences entered the denominator as
round 9 lane C: full run **642 total, 511 exact, 37
blink-only, 94 AC Break, 0 settled diffs** (settled
denominator 548); 35 newly exact final frames recorded
(frame corpus 1159, 1158 exact on a single render, one 12-dot cursor-blink phase). AC-Break sequences pin no settled
frame. Residuals, documented not hidden: a STAT/MATRIX
fraction-template result shows its decimal in a small band
and S⇔D cycles small/wide decimal instead of exact
(`1┘2 =` is small `0.5`, ~51 dots; the value is right), and
Σ evaluation is AC-Break-interrupted on the oracle. Still
not whole-device 100% parity. WASM rebuilt under its
content-hashed name (sha256 363d1298d3aa...), plugin
version 1.3.9.

## Round 9 integration (2027-01-02)

Lanes A (TABLE/integral/log faces), B (CMPLX tall/angle/S-D
wrap) and C (linear entry, Fix/Norm) integrated on the
round-8 base: denominator sequences unioned (18 + 16 + 30 new,
regenerated deterministically), frame/manual corpora unioned,
and the one semantic conflict resolved in lane B's favour —
its removal of the misread S-D polar-overlay state stands, and
lane C's result-form reset no longer touches that removed
state. One WASM rebuilt for the integrated engine under its
content-hashed name (sha256 5308aa568821...), plugin version
1.3.9; the three lane WASM assets are gone.

Full black-box harness on the integrated build: **676 total,
548 exact, 34 blink-only, 94 AC Break, 0 settled diffs**
(settled denominator 582). Frame corpus 1176 cases, 1175
exact on a single render with one 12-dot cursor-blink phase
(MAX_TOTAL_DOT_DIFF 12). Residuals, documented not hidden:
lane A's derivative-fraction ▼ face and tall-Abs/sqrt-fraction
integrand vertical faces; lane C's STAT/MATRIX small-band
decimal S-D cycle for fraction-template results; AC-Break
sequences pin no settled frame; unprobed combinations,
timing, contrast and sound remain unmeasured. Still not
whole-device 100% parity.

## Round 10 render faces (2027-01-02)

The three round-9 residuals, probed by class (100+ constructed
sequences; the cancelled lane's uncommitted WIP was audited
black-box, kept where exact, and corrected where it was not —
its Abs/root wrapper-exit step and its form-based exact-shown
flag both diverged from the device). Fixes by class: a
fraction-template result in STAT/MATRIX/VECTOR shows its exact
form inline (`1┘2` is `1⌐2`) and S⇔D cycles exact <-> wide
decimal with no recurring form (`1┘3` is `1⌐3`, decimal, `1⌐3`);
surd/pi exact forms are not displayable on the linear screens
and S⇔D is inert there. Exact-shown origin is the fraction
template, not the displayed form: Ans/a variable from `1/2`
typed with the fraction key recalls exact in STAT, while `1÷2`
and `0.5` recall decimal (S⇔D then toggles to exact), and the
flag rides Ans/variables through sums. The linear mixed
template's exact register concatenates: `1⌊1/2` displays
`11⌐2`, S⇔D is 5.5, `1⌊1/2+1` exact is `13⌐2`, and Ans recall
in COMP stacks 11/2, while the numeric value stays 1.5 and an
ab/c mixed form keeps the ⌐ separator with a true decimal
S⇔D. Abs bars span the body (fraction body: 16-row bar), the
integral/sigma/derivative axis follows a tall integrand/
argument, and ▼/▲ stay inside a denominator, exponent,
radicand, function argument or fresh log base (▶ is the exit;
▼ from a derivative exponent at the function end fills the
x= slot, ▼ from its denominator stays). PreAns is eaten in
STAT/MATRIX/VECTOR. 27 representative sequences entered the
denominator as round 10 (25 exact, 2 blink): full run **703
total, 571 exact, 38 blink-only, 94 AC Break, 0 settled
diffs** (settled denominator 609). Frame corpus 1196 cases,
1195 exact on a single render with one 12-dot cursor-blink
phase (20 new final frames recorded). Manual corpus gained 10
cases. WASM rebuilt under its content-hashed name (sha256
da1ca657c2b1...), plugin version 1.4.1. Residuals, documented
not hidden: the derivative/sigma Abs-of-fraction face and the
integral Abs/root ▶▶ lower-bound face still differ (42-123
dots; semantics correct, template width/axis off), the
derivative power-function point-slot face differs by one cell
(104-110 dots), PreAns in LineIO, and AC-Break sequences pin
no settled frame. Still not whole-device 100% parity.

## Round 11 Abs template width (2027-01-02)

The round-10 residual "derivative/sigma Abs-of-fraction face"
probed by class: any Abs as the derivative function or the
Sigma/product argument was 26-120 dots off, plain and fraction
bodies alike, nested Abs doubling the error. The device Abs
template reserves two trailing dots after its closing bar; ours
carried that spacing only as a row gap before a following token,
so the derivative evaluation bar and the Sigma/product closing
bracket sat two dots too far left per Abs. The template width
now reserves the dots (bars and body unmoved), the row gap and
the superscript-after-Abs gap normalize onto them, the integral
dx gap for an Abs integrand drops to the plain gap, and the
derivative closing paren sits one dot into the reserved dots.
Standalone, integral and Abs-squared faces keep their recorded
positions. 10 sequences entered the denominator as round 11
(1 exact, 9 blink-only): full run **713 total, 572 exact,
47 blink-only, 94 AC Break, 0 settled diffs** (settled
denominator 619). The parity-framework guard now covers rounds
10-11 (it still asserted rounds 1-9). WASM rebuilt under its
content-hashed name (sha256 a9cdad5560a2...), plugin version
1.4.3. Residuals, documented not hidden: a tall integrand
(Abs/root of a fraction) with a filled lower bound shifts dx
six dots on the device (61 dots; semantics correct), the
derivative log-base closing paren sits two dots left and an
Abs-then-operator derivative paren one dot left, PreAns in
LineIO after `=` differs by 14 dots, and AC-Break sequences
pin no settled frame. Still not whole-device 100% parity.

## Round 12 MODE 0 QR check + annunciator strip (2027-01-02)

The long-standing residual "MODE 0 garbled ROM screen, diff
1272" is not garbled: it is the authenticity screen. MODE 0
(either MODE menu page) shows the calculator ID text
(`847A-0000-0000-0000-0000-0000`; the per-device part is zero
in the reference image and stays zero here — a clean-room
engine has no device serial and must not invent one) beside a
29x29 QR code (version 3, EC level Q, mask 4) encoding the
fixed payload https://edu.casio.com, no indicator lit. AC
returns to the MODE menu page it came from, ON resets, every
other key is ignored. The face is dot-identical to the device
(794 dots). 10 sequences entered the denominator as round 12
(all exact, including annunciator-bit probes for the MODE
pages, a result, and a multi-statement Disp): full run **723
total, 582 exact, 47 blink-only, 94 AC Break, 0 settled
diffs** (settled denominator 629). Host side, the annunciator
strip now renders as printed on the real display (measured
from Eyad's contrast-screen photo): fixed positions, condensed
bold, S/A/D/R/G as paper letters in solid ink squares, and
the scroll triangles and Disp lit from their verified row-0
bits (VCT's host mask was also wrong, 0x01 for 0x02). WASM
rebuilt under its content-hashed name (sha256
e4d62ef990c9...), plugin version 1.4.4. Still not whole-device
100% parity: AC-Break sequences pin no settled frame, and the
host still does not apply the contrast level to the LCD.
