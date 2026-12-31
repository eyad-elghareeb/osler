# fx-991ES PLUS parity notes (clean-room)

Behaviour below is implemented from the public user manual and
observable device behaviour only. No firmware was read, decompiled,
copied or bundled. Manual references: the fx-570ES PLUS /
fx-991ES PLUS user's guide (Ran# / RanInt# "Function Calculations",
"Base-n Calculations (BASE-N)", "Equation Calculations (EQN)",
"Using VERIFY (VERIF)", and the calculation-range table).

## Ran# / RanInt#

- Ran# generates a 3-digit pseudo-random number, 0.000 to 0.999 in
  steps of 0.001. In Natural Display the result shows as a fraction
  (459/1000, reduced); S⇔D toggles to the decimal. `1000×Ran#` is
  an integer 0–999, and pressing `=` again draws the next value,
  as in the manual example.
- RanInt#(a, b) (ALPHA+`.`) generates a random integer in a..=b.
  Non-integer arguments are an Argument ERROR. a > b, |a| or |b|
  over 1×10^10, or b − a over 1×10^10 is a Math ERROR (the
  manual's input range).
- Both draw from one per-calculator sequence. AC and mode changes
  do not reseed; a full reset (CLR All, or a fresh calculator)
  restarts the sequence. The result lands in Ans (and PreAns
  shifts) like any other result, so it can be stored with STO or
  continued from with an operator key.

### Known limit: the sequence itself

The exact sequence of values will **not** match a real fx-991ES
PLUS. The manual documents only the format/range contract above;
the ROM seed and generator algorithm are not public, and matching
them clean-room would require black-box sequence data from a real
unit (a long recorded sequence after a known reset, from which a
generator could be fitted and then verified against further
draws). Our generator is an ordinary xorshift64* with our own
seed, chosen for distribution quality, not as a claim about the
ROM. Everything observable *around* the sequence — digits, range,
fraction display, Ans/storage, AC/reset semantics, RanInt#
errors — matches the manual.

## EQN (MODE 5)

- Simultaneous linear equations, 2 or 3 unknowns. Inconsistent
  systems display "No Solution"; dependent consistent systems
  display "Infinite Solutions".
- Quadratic: roots in exact fraction/√ form in Natural Display
  for integer coefficients (e.g. (3+√57)/4, −3/2, 1+i), a single
  X= for a double root, then the X-Value/Y-Value Minimum (a > 0)
  or Maximum (a < 0) of y = aX²+bX+c. Complex roots follow the
  CMPLX a+bi / r∠θ setting. a = 0 is a Math ERROR.
- Cubic: three roots, real roots first then the complex pair
  (+im before −im); a = 0 is a Math ERROR.
- AC in the Coefficient Editor clears the coefficients and stays
  in the editor; AC or `=` on a solution returns to the editor.
  (Our editor restarts entry from the first coefficient; the
  device keeps coefficients editable in place.)

## VERIFY (MODE 9)

- Equalities/inequalities, including chained forms (1<2<3,
  5²=25=√625), display TRUE/FALSE and assign 1/0 to Ans.
  Relational operators are inserted from the SHIFT+6 menu
  (=, ≠, >, <, ≥, ≤) or ALPHA+CALC for `=`.
- Syntax ERROR for: no relational operator, an empty side, a
  relational operator inside parentheses/a function, consecutive
  operators, mixed directions (5≤6≥4), ≠ combined with another
  operator (4<6≠8), and Pol/Rec/÷R in the expression.
  Relational input outside VERIFY mode is also a Syntax ERROR.
- Variables stand for their stored values. Comparison uses a
  magnitude-scaled tolerance, so 0.1+0.2=0.3 is TRUE while
  1000000000=1000000001 is FALSE.

## BASE-N (MODE 4)

- Ranges per the manual: binary is 16-bit
  (0000000000000000–0111111111111111 positive,
  1000000000000000–1111111111111111 negative, sign-extended, so
  BIN all-ones is DEC −1 / HEX FFFFFFFF); DEC/HEX/OCT are 32-bit
  (−2147483648..2147483647, 00000000..FFFFFFFF,
  00000000000..37777777777).
- Results display zero-padded to the base's width (HEX 0000022B,
  BIN 0000001000101011, OCT 00000001053); DEC is plain signed.
- and/or/xor/xnor/Not/Neg operate on 16 bits in BIN mode
  (Not(1010) = 1111111111110101, Neg(101101) = 1111111111010011)
  and 32 bits otherwise. Arithmetic overflow of the current
  mode's range and division by zero are Math ERROR; division
  truncates toward zero. d/h/b/o prefixes force a literal's base.
- Re-entering MODE 4 with a result displayed converts it to the
  chosen base; a value that does not fit BIN's 16 bits is a
  Math ERROR and keeps the old base.
