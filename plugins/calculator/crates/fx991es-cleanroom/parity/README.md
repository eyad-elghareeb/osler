# Black-box parity framework

Repeatable comparison of the clean-room fx-991ES PLUS engine
against a real-device oracle, using observable behaviour only:
the same physical keypresses go into both engines and the LCD
frames (96x31 dots plus the indicator row, 512-byte VRAM) are
compared dot for dot.

Black-box rules, non-negotiable:

- Keys in, LCD out. Nothing here reads, copies, decompiles or
  disassembles firmware, and no ROM is committed to the repo.
  The oracle is the student's own firmware file, supplied
  locally through `FX_ROM`, running in the shipped ROM core.
- A sequence the oracle interrupts with its **AC Break** screen
  pins no settled behaviour. It is classified `ac-break`, never
  imitated, and its result value is pinned only as textbook /
  manual text in `tests/manual_corpus.rs`.
- Green here is **not** a claim of 100% whole-device parity.
  The denominator is exactly the sequences in `sequences.tsv`;
  everything outside it (unprobed key combinations, timing,
  contrast, sound, battery behaviour) is unmeasured.

## Layout

- `gen-sequences.mjs` — deterministic generator for the
  denominator. Edit this, then regenerate `sequences.tsv`.
- `sequences.tsv` — `round \t topic \t id \t key tokens \t note`.
  Key tokens match `tests/manual_corpus.rs` (`S:x` = SHIFT+x,
  `A:x` = ALPHA+x, `#nnn` = raw key code).
- `harness.mjs` — the runner (no dependencies, Node >= 18).
- `ratchet.json` — measured counts the full run must not
  regress below. Raise `minExact` / lower `maxSettledDiffs`
  when a fix lands; never lower the denominator to go green.

Rounds:

1. **Residuals** from the previous parity report: EQN/INEQ
   solution screens and paging, matrix/vector operations,
   template-exit cursor/DEL, STO/RCL faces, glyph/layout,
   AC-Break-interrupted computes.
2. **Sweep**: every mode (COMP, CMPLX, STAT, BASE-N, EQN,
   MATRIX, TABLE, VECTOR, INEQ, VERIFY, DIST) across editor,
   navigation, errors, cursor, blink, render, results, setup.
3. **Generated combinations**: template exits x following key,
   editor walks, error-recovery keys, mode-switch retention,
   STO/RCL per variable, result continuations, wide-entry
   scrolling.

## Running

```sh
cd plugins/calculator/crates/fx991es-cleanroom/parity
FX_ROM=/path/to/your-rom.bin node harness.mjs            # all rounds
FX_ROM=... node harness.mjs --round 1                    # one round
FX_ROM=... node harness.mjs --topic template-exit        # one topic
FX_ROM=... node harness.mjs --id tpl-frac-exit-del       # one sequence + ASCII diff
FX_ROM=... node harness.mjs --json report.json --ratchet ratchet.json
```

The clean-room side defaults to the shipped WASM asset under
`public/assets/calculator/`. To measure unshipped source, build
it and point the harness at it:

```sh
cd plugins/calculator/crates/fx991es-cleanroom
cargo build --release --target wasm32-unknown-unknown
FX_ROM=... node parity/harness.mjs \
  --clean-wasm target/wasm32-unknown-unknown/release/fx991es_cleanroom.wasm
```

Each sequence boots fresh oracle and clean-room instances,
presses the keys with a 120k-instruction gap (`--key-gap`), then
samples both LCDs while time advances (settle scan), so cursor
blink phase cannot manufacture a diff. Classification:

| class | meaning |
|---|---|
| `exact` | min dot diff 0 over the settle scan |
| `blink` | min dot diff <= 20 with a toggling cursor |
| `ac-break` | oracle showed its AC Break screen mid-sequence or in the scan |
| `diff` | settled mismatch, min dot diff <= 200 |
| `big` | settled mismatch, min dot diff > 200 |

`diff`/`big` are the settled residual list. Fix them in the
engine, add the settled behaviour to `tests/manual_corpus.rs`,
and record exact frames into the frame corpus:

```sh
FX_ROM=... node harness.mjs --record ../tests/frame_corpus.txt
```

Recording only appends sequences whose **final** frame is exact
(the frame corpus renders once after the last key) and whose
key codes are not already pinned; then update the count and
ratchet in `tests/frame_corpus.rs`.

## CI

CI has no ROM, so it cannot run the oracle. `tests/parity_framework.rs`
guards the denominator instead: sequence count, round/topic
coverage, unique ids, and ratchet consistency. The oracle run
itself is a local, pre-merge step for calculator changes; its
counts belong in the PR body and in `../PARITY.md`.
