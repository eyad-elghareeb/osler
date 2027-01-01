#!/usr/bin/env node
// Deterministic generator for sequences.tsv — the black-box parity
// denominator. Each row: round \t topic \t id \t key tokens \t note.
// Key tokens match tests/manual_corpus.rs (S:x = SHIFT+x, A:x =
// ALPHA+x). Regenerate with: node gen-sequences.mjs > sequences.tsv
// Sequences are observable-behaviour probes only: same keypresses
// into the ROM oracle and the clean-room engine, LCD frames compared.
const rows = [];
const add = (round, topic, id, keys, note = "") =>
  rows.push([round, topic, id, keys, note].join("\t"));

/* ── Round 1: residuals from the last parity report ────────────── */
// EQN solution screens + paging (oracle AC-Break class expected).
const eqnQuad = "MODE 5 3 1 = NEG 3 = 2 = =";
const eqnCubic = "MODE 5 4 1 = NEG 6 = 1 1 = NEG 6 = =";
const eqnLin = "MODE 5 1 1 = 1 = 3 = 1 = NEG 1 = 1 = =";
for (const [name, base] of [["quad", eqnQuad], ["cubic", eqnCubic], ["lin", eqnLin]]) {
  add(1, "eqn-solution", `eqn-${name}-solve`, base, "solution screen");
  for (const [suffix, tail] of [["down", "down"], ["down2", "down down"],
    ["up", "up"], ["eq", "="], ["ac", "AC"], ["right", "right"], ["del", "DEL"]])
    add(1, "eqn-solution", `eqn-${name}-${suffix}`, `${base} ${tail}`, "solution paging/exit");
}
add(1, "eqn-solution", "eqn-quad-complex", "MODE 5 3 1 = NEG 2 = 2 = =", "complex roots");
add(1, "eqn-solution", "eqn-quad-radical", "MODE 5 3 2 = NEG 3 = NEG 6 = =", "radical roots");
add(1, "eqn-solution", "eqn-no-solution", "MODE 5 1 1 = 1 = 1 = 1 = 1 = 2 = =", "No Solution");
add(1, "eqn-solution", "eqn-infinite", "MODE 5 1 1 = 1 = 1 = 2 = 2 = 2 = =", "Infinite Solutions");
add(1, "eqn-solution", "eqn-a-zero", "MODE 5 3 0 = 1 = 1 = =", "Math ERROR");
add(1, "eqn-solution", "eqn-ans-after", `${eqnQuad} AC Ans =`, "Ans after solve");
// INEQ solution screens + paging.
const ineqQuad = "MODE down 1 1 1 1 = NEG 3 = 2 = =";
const ineqCubic = "MODE down 1 2 1 1 = NEG 6 = 1 1 = NEG 6 = =";
for (const [name, base] of [["quad", ineqQuad], ["cubic", ineqCubic]]) {
  add(1, "ineq-solution", `ineq-${name}-solve`, base, "solution screen");
  for (const [suffix, tail] of [["down", "down"], ["up", "up"], ["eq", "="], ["ac", "AC"]])
    add(1, "ineq-solution", `ineq-${name}-${suffix}`, `${base} ${tail}`, "solution paging/exit");
}
add(1, "ineq-solution", "ineq-no-sol", "MODE down 1 1 2 1 = 0 = 1 = =", "No Solution");
add(1, "ineq-solution", "ineq-all-real", "MODE down 1 1 1 1 = 0 = 1 = =", "All Real Numbers");
// Matrix / vector operations (entry + compute + result navigation).
const matA = "MODE 6 1 5 2 = 1 = 1 = 1 = AC"; // MatA=[[2,1],[1,1]]
for (const [id, tail, note] of [
  ["det", "S:4 7 S:4 3 ) =", "Det(MatA)"],
  ["inv", "S:4 3 xinv =", "MatA^-1"],
  ["sq", "S:4 3 sq =", "MatA^2"],
  ["scalar-mul", "3 * S:4 3 =", "3*MatA"],
  ["scalar-div", "S:4 3 / 2 =", "MatA/2"],
  ["add-self", "S:4 3 + S:4 3 =", "MatA+MatA"],
  ["sub-self", "S:4 3 - S:4 3 =", "MatA-MatA"],
  ["neg", "NEG S:4 3 =", "-MatA"],
  ["trn", "S:4 8 S:4 3 right =", "Trn(MatA)"],
  ["abs", "S:hyp S:4 3 ) =", "Abs(MatA)"],
  ["inv-plus", "S:4 3 xinv + S:4 3 =", "MatA^-1+MatA"],
  ["result-down", "S:4 3 + S:4 3 = down", "result grid nav"],
  ["result-right", "S:4 3 + S:4 3 = right", "result grid nav"],
  ["result-del", "S:4 3 + S:4 3 = DEL", "DEL on result grid"],
  ["result-ac-ans", "S:4 3 + S:4 3 = AC Ans =", "Ans after matrix"],
  ["entry-face", "S:4 3", "MatA token entry"],
]) add(1, "matrix-ops", `matrix-${id}`, `${matA} ${tail}`, note);
add(1, "matrix-ops", "matrix-singular-inv",
  "MODE 6 1 5 1 = 2 = 2 = 4 = AC S:4 3 xinv =", "singular inverse error");
add(1, "matrix-ops", "matrix-dim-mismatch",
  "MODE 6 1 5 2 = 1 = 1 = 1 = S:4 2 2 6 1 = 2 = 3 = AC S:4 3 + S:4 4 =", "Dimension ERROR");
add(1, "matrix-ops", "matrix-frac-cells",
  "MODE 6 1 5 frac 1 down 2 right = frac 1 down 3 right = 0 = 0 = AC S:4 3 + S:4 3 =",
  "exact fraction elements");
const vctA = "MODE 8 1 2 1 = 2 ="; // VctA=(1,2)
for (const [id, tail, note] of [
  ["scalar", "AC 3 * S:5 3 =", "3*VctA"],
  ["neg", "AC NEG S:5 3 =", "-VctA"],
  ["div", "AC S:5 3 / 2 =", "VctA/2"],
  ["abs", "AC S:hyp S:5 3 ) =", "Abs(VctA)"],
  ["add-self", "AC S:5 3 + S:5 3 =", "VctA+VctA"],
  ["result-down", "AC S:5 3 + S:5 3 = down", "result nav"],
]) add(1, "vector-ops", `vector-${id}`, `${vctA} ${tail}`, note);
add(1, "vector-ops", "vector-dot",
  "MODE 8 1 2 1 = 2 = S:5 2 2 2 3 = 4 = AC S:5 3 S:5 7 S:5 4 =", "dot product");
add(1, "vector-ops", "vector-cross",
  "MODE 8 1 1 1 = 2 = 3 = S:5 2 2 1 4 = 5 = 6 = AC S:5 3 * S:5 4 =", "cross product");
// Template-exit cursor / DEL semantics.
for (const [id, keys] of [
  ["frac-exit", "frac 1 down 2 right"],
  ["frac-exit-del", "frac 1 down 2 right DEL"],
  ["frac-exit-left", "frac 1 down 2 right left"],
  ["frac-exit-left-del", "frac 1 down 2 right left DEL"],
  ["frac-exit-left2-del", "frac 1 down 2 right left left DEL"],
  ["frac-exit-type", "frac 1 down 2 right 3"],
  ["frac-exit-op", "frac 1 down 2 right + 3 ="],
  ["frac-num-del", "frac 1 2 DEL"],
  ["frac-den-del", "frac 1 down 2 3 DEL"],
  ["frac-empty-del", "frac DEL"],
  ["frac-nested-exit", "frac frac 1 down 2 right down 3 right"],
  ["frac-nested-del", "frac frac 1 down 2 right down 3 right DEL"],
  ["sqrt-exit", "sqrt 9 right"],
  ["sqrt-exit-del", "sqrt 9 right DEL"],
  ["sqrt-exit-left-del", "sqrt 9 right left DEL"],
  ["sqrt-exit-type", "sqrt 9 right 2 ="],
  ["pow-exit", "2 pow 3 right"],
  ["pow-exit-del", "2 pow 3 right DEL"],
  ["pow-exit-left-del", "2 pow 3 right left DEL"],
  ["pow-exit-type", "2 pow 3 right 4"],
  ["x10-exit", "1 EXP 3 right"],
  ["x10-exit-del", "1 EXP 3 right DEL"],
  ["logbase-exit", "logbase 2 right 8 right"],
  ["logbase-arg", "logbase 2 right"],
  ["logbase-down", "logbase 2 down"],
  ["mixed-frac", "1 S:frac 1 down 2 right"],
  ["mixed-frac-nest", "1 S:frac 1 frac 2"],
  ["mixed-frac-del", "1 S:frac 1 down 2 right DEL"],
  ["cube-root", "S:sqrt 8 right"],
  ["nth-root", "3 S:pow 8 right"],
  ["nth-root-del", "3 S:pow 8 right DEL"],
  ["recurring", "0 . A:sqrt 3"],
  ["abs-exit", "S:hyp NEG 3 right"],
  ["abs-exit-del", "S:hyp NEG 3 right DEL"],
]) add(1, "template-exit", `tpl-${id}`, keys, "template exit/cursor/DEL");
// STO / RCL faces.
for (const [id, keys] of [
  ["sto-face", "5 S:RCL"],
  ["sto-a", "5 S:RCL A"],
  ["sto-x", "5 S:RCL X"],
  ["sto-m", "5 S:RCL M+"],
  ["sto-cancel-ac", "5 S:RCL AC"],
  ["sto-cancel-del", "5 S:RCL DEL"],
  ["sto-invalid", "5 S:RCL +"],
  ["sto-then-rcl", "5 S:RCL A AC RCL A"],
  ["rcl-face", "RCL"],
  ["rcl-a", "RCL A"],
  ["rcl-cancel", "RCL AC"],
  ["rcl-invalid", "RCL +"],
  ["rcl-in-expr", "2 + RCL A ="],
  ["sto-result", "2 + 3 = S:RCL A AC A:A ="],
  ["mplus", "5 M+ AC RCL M+"],
  ["mminus", "5 S:M+ AC RCL M+"],
  ["sto-shift", "5 S:RCL SHIFT"],
  ["rcl-alpha", "RCL ALPHA"],
]) add(1, "sto-rcl", id, keys, "STO/RCL prompt face/behaviour");
// Glyph / layout probes.
for (const [id, keys] of [
  ["glyph-pi", "S:EXP ="],
  ["glyph-e", "A:EXP ="],
  ["glyph-ans", "Ans"],
  ["glyph-preans", "2 = 3 = A:Ans"],
  ["glyph-var-x", "A:X"],
  ["glyph-var-y", "A:Y"],
  ["glyph-angle", "S:deg"],
  ["glyph-dms", "1 deg 3 0 deg ="],
  ["glyph-eng", "1 2 3 4 5 = ENG"],
  ["glyph-eng2", "1 2 3 4 5 = ENG ENG"],
  ["glyph-percent", "5 0 S:Ans ="],
  ["glyph-factorial", "5 S:xinv ="],
  ["glyph-npr", "5 S:* 2 ="],
  ["glyph-ncr", "5 S:/ 2 ="],
  ["glyph-pol", "S:+ 3 S:) 4 ) ="],
  ["glyph-rec", "S:- 5 S:) 3 7 ) ="],
  ["glyph-ran", "S:."],
  ["glyph-ranint", "A:. 1 S:) 6 )"],
  ["glyph-const-menu", "S:7"],
  ["glyph-conv-menu", "S:8"],
  ["glyph-clr-menu", "S:9"],
  ["glyph-mode-menu", "MODE"],
  ["glyph-mode-menu2", "MODE down"],
  ["glyph-setup-menu", "S:MODE"],
  ["glyph-setup-menu2", "S:MODE down"],
]) add(1, "glyph-layout", id, keys, "glyph/menu layout");
// AC-Break-interrupted computes (classification, not imitation).
for (const [id, keys] of [
  ["solve-linear", "A:X + 2 A:CALC 5 S:CALC 0 ="],
  ["integral", "int A:X sq down 0 up 1 right ="],
  ["derivative", "S:int A:X sq right 3 right ="],
  ["sum", "S:logbase A:X down 1 up 1 0 right ="],
  ["table-gen", "MODE 7 A:X sq = = 1 = 3 = 1 ="],
  ["verify-eval", "MODE down 2 2 + 2 A:CALC 4 ="],
  ["dist-normal", "MODE down 3 1 0 = 1 = 0 ="],
  ["stat-reg", "MODE 3 2 1 = 2 = right up up 3 = 5 = AC S:1 5 2 ="],
]) add(1, "ac-break", `acbreak-${id}`, keys, "long compute; oracle may AC-Break");

/* ── Round 2: every mode / topic sweep ─────────────────────────── */
// Mode entry faces + a result in each mode.
for (const [id, keys] of [
  ["comp", "1 + 2 ="], ["cmplx", "MODE 2 3 + 4 ENG ="],
  ["stat", "MODE 3 1 1 = 2 = 3 = AC S:1 4 2 ="],
  ["basen", "MODE 4 1 0 1 0 ="],
  ["eqn", "MODE 5"], ["matrix", "MODE 6"], ["table", "MODE 7"],
  ["vector", "MODE 8"], ["ineq", "MODE down 1"],
  ["verify", "MODE down 2"], ["dist", "MODE down 3"],
]) add(2, "modes", `mode-${id}`, keys, "mode entry/result");
// Editor behaviour per mode.
for (const [id, keys] of [
  ["comp-edit-left", "1 2 3 left 9"],
  ["comp-edit-del", "1 2 3 left DEL"],
  ["comp-edit-ins", "S:DEL 1 2 3 left 9"],
  ["comp-history-up", "1 + 2 = 3 + 4 = up"],
  ["comp-history-up2", "1 + 2 = 3 + 4 = up up"],
  ["comp-history-down", "1 + 2 = 3 + 4 = up down"],
  ["stat-editor-nav", "MODE 3 1 1 = 2 = up"],
  ["stat-editor-del", "MODE 3 1 1 = 2 = DEL"],
  ["stat-editor-ins", "MODE 3 1 1 0 = 3 0 = up S:1 3 1"],
  ["eqn-editor-nav", "MODE 5 3 1 = up"],
  ["eqn-editor-del", "MODE 5 3 1 2 DEL"],
  ["matrix-editor-nav", "MODE 6 1 5 2 = up"],
  ["vector-editor-nav", "MODE 8 1 2 1 = up"],
  ["table-func-edit", "MODE 7 A:X sq left"],
  ["dist-list-nav", "MODE down 3 4 2 3 = up"],
  ["basen-edit", "MODE 4 1 0 1 left DEL"],
  ["cmplx-edit", "MODE 2 3 + 4 ENG left"],
  ["verify-edit", "MODE down 2 2 + 2 left"],
  ["ineq-editor-nav", "MODE down 1 1 1 1 = up"],
]) add(2, "editor", id, keys, "editor navigation/editing");
// Navigation: menus, arrows at boundaries.
for (const [id, keys] of [
  ["mode-down-wrap", "MODE down down down"],
  ["mode-up", "MODE up"],
  ["setup-down", "S:MODE down down"],
  ["const-page", "S:7 1 0"],
  ["const-invalid", "S:7 9 9"],
  ["conv-page", "S:8 0 1"],
  ["arrow-left-empty", "left"],
  ["arrow-right-end", "1 right right"],
  ["arrow-up-typing", "1 2 up"],
  ["arrow-down-result", "1 + 2 = down"],
  ["stat-menu-nav", "MODE 3 1 1 = AC S:1 down"],
  ["dist-menu-nav", "MODE down 3 1 S:1"],
  ["matrix-menu", "MODE 6 1 5 2 = 1 = 1 = 1 = AC S:4"],
  ["vector-menu", "MODE 8 1 2 1 = 2 = AC S:5"],
  ["eqn-type-invalid", "MODE 5 9"],
  ["ineq-type-invalid", "MODE down 1 9"],
]) add(2, "navigation", id, keys, "menu/arrow navigation");
// Errors + recovery (AC cancel vs arrow Goto).
for (const [id, keys] of [
  ["math-div0", "1 / 0 ="],
  ["math-div0-ac", "1 / 0 = AC"],
  ["math-div0-left", "1 / 0 = left"],
  ["math-div0-right", "1 / 0 = right"],
  ["syntax-open", "( 1 + ="],
  ["syntax-goto", "( 1 + = left"],
  ["syntax-empty-sin", "sin ="],
  ["math-sqrt-neg", "sqrt NEG 1 right ="],
  ["math-log-neg", "log NEG 1 ) ="],
  ["stack-error", "( 1" + " + ( 1".repeat(12) + " ="],
  ["arg-error-dist", "MODE down 3 1 0 = NEG 1 = 0 ="],
  ["dim-error", "MODE 6 1 5 2 = 1 = 1 = 1 = S:4 2 2 6 1 = 2 = 3 = AC S:4 3 + S:4 4 ="],
  ["stat-error-type", "MODE 3 1 1 = AC S:1 1 2"],
  ["error-shift", "1 / 0 = SHIFT"],
  ["error-alpha", "1 / 0 = ALPHA"],
  ["error-mode", "1 / 0 = MODE"],
  ["error-del", "1 / 0 = DEL"],
  ["error-digit", "1 / 0 = 5"],
]) add(2, "errors", id, keys, "error face/recovery");
// Cursor positions.
for (const [id, keys] of [
  ["cursor-empty", "AC"],
  ["cursor-after-digit", "7"],
  ["cursor-mid", "1 2 3 left left"],
  ["cursor-frac-num", "frac"],
  ["cursor-frac-den", "frac 1 down"],
  ["cursor-sqrt", "sqrt"],
  ["cursor-pow", "2 pow"],
  ["cursor-logbase-base", "logbase"],
  ["cursor-logbase-arg", "logbase 2 right"],
  ["cursor-result", "1 + 2 ="],
  ["cursor-shift", "SHIFT"],
  ["cursor-alpha", "ALPHA"],
  ["cursor-shift-alpha", "SHIFT ALPHA"],
  ["cursor-menu", "MODE"],
  ["cursor-sto", "S:RCL"],
  ["cursor-rcl", "RCL"],
  ["cursor-ins", "S:DEL"],
  ["cursor-wide", "1 2 3 4 5 6 7 8 9 0 1 2 3 4 5"],
]) add(2, "cursor", id, keys, "cursor render position");
// Blink: cursor-bearing screens sampled over the settle window.
for (const [id, keys] of [
  ["blink-empty", "AC"], ["blink-digit", "7"], ["blink-frac", "frac 1 down"],
  ["blink-sqrt", "sqrt 9"], ["blink-pow", "2 pow 3"],
  ["blink-stat-cell", "MODE 3 1"], ["blink-eqn-cell", "MODE 5 3"],
  ["blink-matrix-cell", "MODE 6 1 5"], ["blink-table-func", "MODE 7"],
  ["blink-dist-prompt", "MODE down 3 1"],
  ["blink-verify", "MODE down 2"],
  ["blink-lineio", "S:MODE 2 7"],
]) add(2, "blink", id, keys, "cursor blink phase/toggle");
// Render: display formats, scrolling, indicators.
for (const [id, keys] of [
  ["render-wide-entry", "1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0"],
  ["render-wide-result", "1 2 3 4 5 6 7 8 9 * 9 8 7 6 5 4 3 2 1 ="],
  ["render-lineio-frac", "S:MODE 2 frac 1 down 2 right ="],
  ["render-lineio-sqrt", "S:MODE 2 sqrt 2 right ="],
  ["render-fix2", "S:MODE 6 2 1 / 3 ="],
  ["render-sci2", "S:MODE 7 2 1 2 3 4 5 ="],
  ["render-norm1", "S:MODE 8 1 0 . 0 0 0 0 1 ="],
  ["render-norm2", "S:MODE 8 2 0 . 0 0 0 0 1 ="],
  ["render-rad", "S:MODE 4 S:sin 1 ) ="],
  ["render-gra", "S:MODE 5 S:sin 1 ) ="],
  ["render-sd-dec", "frac 1 down 3 right = SD"],
  ["render-sd-exact", "frac 1 down 3 right = SD SD"],
  ["render-mixed", "frac 7 down 3 right = S:SD"],
  ["render-ind-m", "5 M+ AC"],
  ["render-ind-shift", "SHIFT"],
  ["render-ind-alpha", "ALPHA"],
  ["render-complex-polar", "MODE 2 S:MODE down 3 2 3 + 4 ENG ="],
  ["render-basen-hex", "MODE 4 pow 2 5 5 ="],
  ["render-basen-bin", "MODE 4 log 1 0 1 0 ="],
]) add(2, "render", id, keys, "display format/render");
// Results across topics.
for (const [id, keys] of [
  ["res-trig", "sin 3 0 ) ="], ["res-log", "log 1 0 0 ) ="],
  ["res-ln", "ln S:EXP ) ="], ["res-root", "sqrt 2 right ="],
  ["res-power", "2 pow 1 0 right ="], ["res-frac", "frac 2 2 down 7 right ="],
  ["res-complex-div", "MODE 2 ( 3 + 4 ENG ) / ( 1 + ENG ) ="],
  ["res-stat-mean", "MODE 3 1 1 = 2 = 3 = AC S:1 4 2 ="],
  ["res-basen-logic", "MODE 4 pow hexF hexF S:3 1 0 hexF ="],
  ["res-table-row", "MODE 7 A:X sq = = 1 = 3 = 1 = down"],
  ["res-verify-true", "MODE down 2 2 + 2 A:CALC 4 ="],
  ["res-dist-p", "MODE 3 1 1 = 2 = AC S:1 5 1 ) ="],
  ["res-calc", "A:X sq CALC 3 ="],
  ["res-solve", "A:X + 2 A:CALC 5 S:CALC 0 ="],
  ["res-multi", "1 + 2 S:CALC 3 + 4 ="],
  ["res-eng-neg", "NEG 1 2 3 4 5 = ENG"],
]) add(2, "results", id, keys, "computed result face");
// Memory / setup / menus.
for (const [id, keys] of [
  ["mem-ans-chain", "2 + 3 = * 4 ="],
  ["mem-preans", "2 = 3 = A:Ans + 1 ="],
  ["mem-clear-setup", "S:9 1 ="],
  ["mem-clear-memory", "5 S:RCL A S:9 2 = AC A:A ="],
  ["mem-clear-all", "S:9 3 ="],
  ["setup-contrast", "S:MODE down 6"],
  ["setup-freq-on", "S:MODE down 4 1 MODE 3 1"],
  ["setup-stat-freq", "MODE 3 1 S:MODE down 4 1 AC"],
  ["menu-const-insert", "S:7 0 1 ="],
  ["menu-conv-insert", "2 S:8 0 1 ="],
  ["menu-drg", "S:MODE 4"],
  ["menu-display", "S:MODE 1"],
  ["menu-display-lineio", "S:MODE 1 2"],
  ["menu-display-mthio", "S:MODE 2 S:MODE 1 1"],
]) add(2, "setup", id, keys, "setup/memory/menu behaviour");

/* ── Round 3: generated combinations ───────────────────────────── */
// Template exits x following key.
const templates = [
  ["frac", "frac 1 down 2 right"], ["sqrt", "sqrt 9 right"],
  ["pow", "2 pow 3 right"], ["x10", "1 EXP 3 right"],
  ["logbase", "logbase 2 right 8 right"], ["abs", "S:hyp NEG 3 right"],
];
for (const [tname, base] of templates)
  for (const [kname, tail] of [["del", "DEL"], ["left-del", "left DEL"],
    ["type", "3"], ["op-eq", "+ 1 ="], ["sq", "sq ="], ["neg", "NEG"]])
    add(3, "template-exit", `gen-${tname}-${kname}`, `${base} ${tail}`, "generated template-exit combo");
// Editor arrow/DEL walks in COMP.
for (const [id, tail] of [["l", "left"], ["ll", "left left"], ["lll", "left left left"],
  ["lr", "left right"], ["l-del", "left DEL"], ["ll-del", "left left DEL"],
  ["del3", "DEL DEL DEL"], ["home-type", "left left left 9"],
  ["ins-mid", "S:DEL left 9"], ["up-down", "up down"]])
  add(3, "editor", `gen-edit-${id}`, `1 2 3 4 ${tail}`, "generated editor walk");
// Error recovery keys.
for (const [kname, tail] of [["ac", "AC"], ["left", "left"], ["right", "right"],
  ["up", "up"], ["down", "down"], ["del", "DEL"], ["eq", "="], ["digit", "5"],
  ["shift", "SHIFT"], ["mode", "MODE"], ["on", "ON"]])
  add(3, "errors", `gen-err-${kname}`, `1 / 0 = ${tail}`, "generated error recovery");
// Mode switch retention.
for (const [id, keys] of [
  ["comp-cmplx-comp", "5 S:RCL A MODE 2 MODE 1 A:A ="],
  ["comp-stat-comp", "2 + 3 = MODE 3 1 MODE 1 Ans ="],
  ["comp-basen-comp", "2 + 3 = MODE 4 MODE 1 Ans ="],
  ["eqn-comp-eqn", "MODE 5 3 1 = MODE 1 MODE 5"],
  ["matrix-comp-matrix", "MODE 6 1 5 2 = 1 = 1 = 1 = MODE 1 MODE 6"],
  ["table-comp-table", "MODE 7 A:X sq MODE 1 MODE 7"],
  ["dist-comp-dist", "MODE down 3 1 MODE 1 MODE down 3"],
  ["verify-comp", "MODE down 2 MODE 1"],
  ["ineq-comp", "MODE down 1 MODE 1"],
  ["vector-comp", "MODE 8 MODE 1"],
]) add(3, "modes", `gen-switch-${id}`, keys, "generated mode-switch retention");
// STO/RCL each variable face.
for (const v of ["A", "B", "C", "D", "E", "F", "X", "Y", "M+"])
  add(3, "sto-rcl", `gen-sto-${v.replace("+", "plus")}`, `7 S:RCL ${v} AC RCL ${v}`,
    "generated STO/RCL variable");
// Result continuation keys.
for (const [kname, tail] of [["op", "+ 1 ="], ["sq", "sq ="], ["xinv", "xinv ="],
  ["sd", "SD"], ["eng", "ENG"], ["del", "DEL"], ["left", "left"],
  ["up", "up"], ["digit", "9"], ["frac", "frac"], ["neg", "NEG 1 ="]])
  add(3, "results", `gen-result-${kname}`, `frac 1 down 3 right = ${tail}`,
    "generated result continuation");
// Wide-entry scrolling walks.
for (const n of [12, 14, 16, 18, 20])
  add(3, "render", `gen-wide-${n}`,
    Array.from({ length: n }, (_, i) => String((i + 1) % 10)).join(" "),
    "generated wide entry scroll");
for (const [id, tail] of [["left3", "left left left"], ["del", "DEL"],
  ["home", "left left left left left left left left left left left left"]])
  add(3, "render", `gen-wide-${id}`,
    `1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 ${tail}`, "generated wide scroll walk");

/* ── Round 4: settled diffs closed 2027-01-01 ─────────────────── */
// x10 exponent exit wraps to the start; DEL at the start deletes
// the first token; an unclosed argument end wraps; a lone open
// function applies to Ans; Abs/10^ following-token spacing; DMS
// entry marks; pi-coefficient result face.
for (const [id, keys, note] of [
  ["x10-wrap-type", "1 EXP 3 right right 4", "second right steps past mantissa"],
  ["x10-empty-mantissa", "EXP 3", "empty mantissa spacing"],
  ["del-start-plain", "1 2 3 right DEL", "DEL at start deletes first token"],
  ["del-start-sin", "sin 3 0 right DEL", "DEL at start deletes sin( token"],
  ["del-start-paren", "( 1 + 2 right DEL", "DEL at start deletes paren"],
  ["del-start-frac-tail", "frac 1 down 2 right + 3 right DEL", "leading fraction unwraps"],
  ["arg-wrap-type", "sin 3 0 right 4", "unclosed argument wraps"],
  ["arg-wrap-grouped-frac", "sin frac 1 down 2 right right 4", "grouped fraction in argument wraps"],
  ["empty-sin-ans", "5 = AC sin =", "lone sin( applies to Ans"],
  ["empty-paren-ans", "5 = AC ( =", "lone paren applies to Ans"],
  ["empty-cos-ans", "cos =", "lone cos( applies to Ans"],
  ["empty-sinh-ans", "hyp 1 =", "lone sinh( applies to Ans"],
  ["dms-entry-marks", "1 deg 2 deg 3 deg", "DMS entry ring marks"],
  ["pi-coeff-sixth", "S:MODE 4 S:EXP / 6 =", "pi coefficient result face"],
  ["pi-coeff-three-half", "S:MODE 4 3 S:EXP / 2 =", "pi coefficient result face"],
  ["pi-coeff-negative", "NEG S:EXP / 2 =", "negative pi coefficient face"],
  ["pow10-following-digit", "S:log 3 right 4", "digit after 10^ box spacing"],
]) add(4, "settled", `settled-${id}`, keys, note);

console.log("# round\ttopic\tid\tkeys\tnote");
console.log(rows.join("\n"));
