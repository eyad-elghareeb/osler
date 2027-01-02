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

/* ── Round 5: heavy torture tests (2027-01-02) ────────────────── */
// Internet-sourced violent tests (calculator forensics, Casio
// calculation-range boundaries, cancellation identities, near-1
// logs, DIST far tails, STAT large offsets, BASE-N extremes),
// measured black-box against the ROM oracle. Only sequences that
// settle exact or AC-Break enter the denominator; settled diffs
// (forensics fingerprint, large-argument radian reduction, entry
// faces for Abs/fraction/scientific templates) are documented as
// residuals in PARITY.md, not hidden in the ratchet.
for (const [id, keys, note] of [
  ["forensics-29", "S:sin S:cos S:tan ( S:ln ln sqrt tan cos sin 2 9 ) ) ) right sq ) ) ) =", "29 variant"],
  ["sin-deg-max-in", "sin 8 9 9 9 9 9 9 9 9 9 ) =", ""],
  ["sin-deg-max-out", "sin 9 0 0 0 0 0 0 0 0 0 ) =", ""],
  ["cos-deg-max-in", "cos 8 9 9 9 9 9 9 9 9 9 ) =", ""],
  ["tan-deg-max-in", "tan 8 9 9 9 9 9 9 9 9 9 ) =", ""],
  ["sin180", "sin 1 8 0 ) =", ""],
  ["cos90", "cos 9 0 ) =", ""],
  ["tan-near90-8", "tan 8 9 . 9 9 9 9 9 9 9 9 ) =", ""],
  ["asin-near1", "S:sin 0 . 9 9 9 9 9 9 9 9 9 9 ) =", ""],
  ["asin-over1", "S:sin 1 . 0 0 0 0 0 0 0 0 0 1 ) =", ""],
  ["acos-tiny", "S:cos 1 EXP NEG 1 0 ) =", ""],
  ["atan-huge", "S:tan 1 EXP 9 9 ) =", ""],
  ["sin-gra100", "S:MODE 5 sin 1 0 0 ) =", ""],
  ["tan-gra100", "S:MODE 5 tan 1 0 0 ) =", ""],
  ["sin-rad-near-pi2", "S:MODE 4 sin 8 2 4 8 . 2 5 1 5 1 2 ) =", ""],
  ["sin-rad-max-out", "S:MODE 4 sin 1 5 7 0 7 9 6 3 3 ) =", ""],
  ["sin-pi-rad", "S:MODE 4 sin S:EXP ) =", ""],
  ["tan-pi2-rad", "S:MODE 4 tan S:EXP / 2 ) =", ""],
  ["ln1p-12", "ln 1 + 1 EXP NEG 1 2 ) =", ""],
  ["expm1-12", "S:ln 1 EXP NEG 1 2 ) - 1 =", ""],
  ["sqrt-cancel", "sqrt 1 EXP 1 6 + 1 right - 1 EXP 8 =", ""],
  ["kahan-sqrt", "1 . 5 = sqrt Ans right = sqrt Ans right = sqrt Ans right = sqrt Ans right = sqrt Ans right = ", ""],
  ["ans-third", "1 / 3 = Ans * 3 =", ""],
  ["sqrt2-sq-2", "sqrt 2 right sq - 2 =", ""],
  ["fact69", "6 9 S:xinv =", ""],
  ["fact70", "7 0 S:xinv =", ""],
  ["fact-half", "0 . 5 S:xinv =", ""],
  ["fact-neg", "NEG 1 S:xinv =", ""],
  ["ncr-100-50", "1 0 0 S:/ 5 0 =", ""],
  ["ncr-1000-500", "1 0 0 0 S:/ 5 0 0 =", ""],
  ["ncr-huge-2", "9 9 9 9 9 9 9 9 9 9 S:/ 2 =", ""],
  ["ncr-huge-sym", "9 9 9 9 9 9 9 9 9 9 S:/ 9 9 9 9 9 9 9 9 9 7 =", ""],
  ["npr-69-69", "6 9 S:* 6 9 =", ""],
  ["ncr-frac", "5 . 5 S:/ 2 =", ""],
  ["gcd-huge", "A:* 9 9 9 9 9 9 9 9 9 S:) 8 8 8 8 8 8 8 8 8 ) =", ""],
  ["sinh-max", "hyp 1 2 3 0 . 2 5 8 5 0 9 2 ) =", ""],
  ["sinh-over", "hyp 1 2 3 0 . 2 5 8 5 0 9 3 ) =", ""],
  ["cosh-max", "hyp 2 2 3 0 . 2 5 8 5 0 9 2 ) =", ""],
  ["tanh20", "hyp 3 2 0 ) =", ""],
  ["atanh-near1", "hyp 6 0 . 9 9 9 9 9 9 9 9 9 9 ) =", ""],
  ["exp-max", "S:ln 2 3 0 . 2 5 8 5 0 9 2 ) =", ""],
  ["exp-over", "S:ln 2 3 0 . 2 5 8 5 0 9 3 ) =", ""],
  ["pow10-max", "S:log 9 9 . 9 9 9 9 9 9 9 9 ) =", ""],
  ["pow10-100", "S:log 1 0 0 ) =", ""],
  ["ln-max", "ln 9 . 9 9 9 9 9 9 9 9 9 EXP 9 9 ) =", ""],
  ["ln-min", "ln 1 EXP NEG 9 9 ) =", ""],
  ["exp-neg230", "S:ln NEG 2 3 0 ) =", ""],
  ["pow10-neg100", "S:log NEG 1 0 0 ) =", ""],
  ["pow10-neg99", "S:log NEG 9 9 ) =", ""],
  ["pow-0-0", "0 pow 0 =", ""],
  ["pow-0-neg", "0 pow NEG 1 =", ""],
  ["pow-underflow", "( 1 EXP NEG 9 9 ) sq =", ""],
  ["pow-overflow", "9 . 9 9 9 9 9 9 9 9 9 EXP 9 9 sq =", ""],
  ["int-base-half", "4 pow ( 1 frac 2 right ) =", ""],
  ["int-base-neg-half", "4 pow ( NEG 1 frac 2 right ) =", ""],
  ["neg-base-half", "( NEG 2 ) pow 0 . 5 =", ""],
  ["pow-2-half", "2 pow 0 . 5 =", ""],
  ["perfect-32", "3 2 pow ( 1 frac 5 right ) =", ""],
  ["perfect-32-neg", "3 2 pow ( NEG 1 frac 5 right ) =", ""],
  ["cmplx-pow100", "MODE 2 ( 1 + ENG ) pow 1 0 0 =", ""],
  ["cmplx-pow1000", "MODE 2 ( 1 + ENG ) pow 1 0 0 0 =", ""],
  ["cmplx-sin-i", "MODE 2 sin ENG ) =", ""],
  ["cmplx-ln-neg", "MODE 2 ln NEG 1 ) =", ""],
  ["cmplx-exp-i", "MODE 2 S:ln ENG ) =", ""],
  ["cmplx-sqrt-neg", "MODE 2 sqrt NEG 1 right =", ""],
  ["cmplx-polar-wrap", "MODE 2 2 S:2 4 1 7 9 . 9 9 9 9 9 9 9 =", ""],
  ["eqn-quad-cancel", "MODE 5 3 1 = NEG 1 0 0 0 0 0 0 0 0 = 1 = =", ""],
  ["eqn-quad-near-double", "MODE 5 3 1 = NEG 2 = 0 . 9 9 9 9 9 9 9 9 9 9 = =", ""],
  ["eqn-quad-near-double-c", "MODE 5 3 1 = NEG 2 = 1 . 0 0 0 0 0 0 0 0 0 1 = =", ""],
  ["eqn-cubic-triple", "MODE 5 4 1 = NEG 3 = 3 = NEG 1 = =", ""],
  ["stat-offset-mean", "MODE 3 1 1 0 0 0 0 0 0 0 0 1 = 1 0 0 0 0 0 0 0 0 2 = 1 0 0 0 0 0 0 0 0 3 = 1 0 0 0 0 0 0 0 0 4 = 1 0 0 0 0 0 0 0 0 5 = AC S:1 4 2 =", ""],
  ["stat-offset-sigma", "MODE 3 1 1 0 0 0 0 0 0 0 0 1 = 1 0 0 0 0 0 0 0 0 2 = 1 0 0 0 0 0 0 0 0 3 = 1 0 0 0 0 0 0 0 0 4 = 1 0 0 0 0 0 0 0 0 5 = AC S:1 4 3 =", ""],
  ["stat-offset-sx", "MODE 3 1 1 0 0 0 0 0 0 0 0 1 = 1 0 0 0 0 0 0 0 0 2 = 1 0 0 0 0 0 0 0 0 3 = 1 0 0 0 0 0 0 0 0 4 = 1 0 0 0 0 0 0 0 0 5 = AC S:1 4 4 =", ""],
  ["stat-reg-offset-a", "MODE 3 2 1 0 0 0 0 0 0 0 1 = 1 0 0 0 0 0 0 0 2 = 1 0 0 0 0 0 0 0 3 = 1 0 0 0 0 0 0 0 4 = 1 0 0 0 0 0 0 0 5 = right up up up up 3 = 5 = 7 = 9 = 1 1 = AC S:1 5 1 =", ""],
  ["stat-reg-offset-b", "MODE 3 2 1 0 0 0 0 0 0 0 1 = 1 0 0 0 0 0 0 0 2 = 1 0 0 0 0 0 0 0 3 = 1 0 0 0 0 0 0 0 4 = 1 0 0 0 0 0 0 0 5 = right up up up up 3 = 5 = 7 = 9 = 1 1 = AC S:1 5 2 =", ""],
  ["stat-reg-offset-r", "MODE 3 2 1 0 0 0 0 0 0 0 1 = 1 0 0 0 0 0 0 0 2 = 1 0 0 0 0 0 0 0 3 = 1 0 0 0 0 0 0 0 4 = 1 0 0 0 0 0 0 0 5 = right up up up up 3 = 5 = 7 = 9 = 1 1 = AC S:1 5 3 =", ""],
  ["dist-r3", "MODE 3 1 1 = 2 = 3 = AC S:1 5 3 3 ) =", ""],
  ["dist-r5", "MODE 3 1 1 = 2 = 3 = AC S:1 5 3 5 ) =", ""],
  ["dist-r6", "MODE 3 1 1 = 2 = 3 = AC S:1 5 3 6 ) =", ""],
  ["dist-r8", "MODE 3 1 1 = 2 = 3 = AC S:1 5 3 8 ) =", ""],
  ["dist-r10", "MODE 3 1 1 = 2 = 3 = AC S:1 5 3 1 0 ) =", ""],
  ["dist-p-neg5", "MODE 3 1 1 = 2 = 3 = AC S:1 5 1 NEG 5 ) =", ""],
  ["dist-q5", "MODE 3 1 1 = 2 = 3 = AC S:1 5 2 5 ) =", ""],
  ["basen-dec-max-plus", "MODE 4 2 1 4 7 4 8 3 6 4 7 + 1 =", ""],
  ["basen-dec-min-minus", "MODE 4 NEG 2 1 4 7 4 8 3 6 4 8 - 1 =", ""],
  ["basen-bin-sign", "MODE 4 log 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 = sq", ""],
  ["basen-div-trunc", "MODE 4 7 / 2 =", ""],
  ["basen-div-neg", "MODE 4 NEG 7 / 2 =", ""],
  ["basen-not0", "MODE 4 S:3 5 0 ) =", ""],
  ["basen-neg0", "MODE 4 S:3 6 0 ) =", ""],
  ["int-gauss", "S:MODE 4 int S:ln NEG A:X sq right down 0 up 1 right =", ""],
  ["int-sqrt-sing", "S:MODE 4 int 1 / sqrt A:X right down 0 up 1 right =", ""],
  ["int-semicircle", "S:MODE 4 int sqrt 1 - A:X sq right down 0 up 1 right =", ""],
  ["int-osc", "S:MODE 4 int sin 1 0 0 A:X ) down 0 up S:EXP right =", ""],
  ["int-spike", "S:MODE 4 int S:ln NEG 1 0 0 A:X sq right down NEG 1 up 1 right =", ""],
  ["deriv-osc", "S:MODE 4 S:int sin 1 0 0 0 A:X ) right 0 right =", ""],
  ["deriv-abs0", "S:int S:hyp A:X right right 0 right =", ""],
  ["sum-inv-sq-1000", "S:logbase 1 / A:X sq right down 1 up 1 0 0 0 right =", ""],
  ["sum-alt-1000", "S:logbase ( NEG 1 ) pow A:X right / A:X right down 1 up 1 0 0 0 right =", ""],
  ["solve-newton-cycle", "A:X S:sq - 2 A:X + 2 A:CALC 0 S:CALC 0 =", ""],
  ["solve-double-root", "( A:X - 1 ) sq A:CALC 0 S:CALC 0 =", ""],
  ["solve-cosx", "S:MODE 4 A:X - cos A:X ) A:CALC 0 S:CALC 0 =", ""],
  ["logbase-near1-fix", "logbase 1 + 1 EXP NEG 1 2 right right 2 =", "log base near1"],
  ["sqrt-sci", "sqrt 1 EXP NEG 1 2 right =", "sqrt(1e-12)"],
  ["sqrt-dec", "sqrt 0 . 0 0 0 0 0 0 0 0 0 0 0 1 right =", "sqrt decimal"],
  ["frac-million", "1 frac 1 0 0 0 0 0 0 right =", "1/1000000 fraction entry"],
  ["dec-million", "0 . 0 0 0 0 0 1 =", "0.000001"],
  ["cmplx-arg-branch-fix", "MODE 2 S:2 1 NEG 1 - 1 EXP NEG 1 2 right ENG ) =", "arg branch"],
  ["basen-hex-ffffffff-fix", "MODE 4 pow hexF hexF hexF hexF hexF hexF hexF hexF = sq", "hex FFFFFFFF to dec"],
  ["basen-hex-max-plus", "MODE 4 pow 7 hexF hexF hexF hexF hexF hexF hexF + 1 =", "7FFFFFFF+1"],
  ["int-gauss-fix", "S:MODE 4 int S:ln NEG A:X sq right right down 0 up 1 right =", "gauss integral"],
  ["int-spike-fix", "S:MODE 4 int S:ln NEG 1 0 0 A:X sq right right down NEG 1 up 1 right =", "spike integral"],
  ["dist-r55", "MODE 3 1 1 = 2 = 3 = AC S:1 5 3 5 . 5 ) =", "R5.5"],
  ["dist-r65", "MODE 3 1 1 = 2 = 3 = AC S:1 5 3 6 . 5 ) =", "R6.5"],
  ["dist-r7", "MODE 3 1 1 = 2 = 3 = AC S:1 5 3 7 ) =", "R7"],
  ["dist-r75", "MODE 3 1 1 = 2 = 3 = AC S:1 5 3 7 . 5 ) =", "R7.5"],
  ["dist-r9", "MODE 3 1 1 = 2 = 3 = AC S:1 5 3 9 ) =", "R9"],
  ["dist-p-neg8", "MODE 3 1 1 = 2 = 3 = AC S:1 5 1 NEG 8 ) =", "P-8"],
  ["dist-p-neg10", "MODE 3 1 1 = 2 = 3 = AC S:1 5 1 NEG 1 0 ) =", "P-10"],
  ["stat-reg-offset-a-fix", "MODE 3 2 1 0 0 0 0 0 0 0 1 = 1 0 0 0 0 0 0 0 2 = 1 0 0 0 0 0 0 0 3 = 1 0 0 0 0 0 0 0 4 = 1 0 0 0 0 0 0 0 5 = right up up up up up 3 = 5 = 7 = 9 = 1 1 = AC S:1 5 1 =", "reg A offset"],
]) add(5, "heavy", id, keys, note);

// Round 6: button/combo probe fixes (lanes A/B/C, 2027-01-02).
for (const [id, keys, note] of [
  ["on-ans-retained", "2 + 3 = ON Ans + 1 =", "Ans survives ON"],
  ["alpha-xinv-inert", "A:xinv 2 + 3 =", "ALPHA fallthrough inert"],
  ["alpha-log-inert", "A:log 2 + 3 =", "ALPHA fallthrough inert"],
  ["empty-sq-fill", "sq 2 =", "empty-base postfix template"],
  ["empty-sq-plus", "sq + 1 =", "empty-base postfix template"],
  ["empty-xinv-plus", "xinv + 1 =", "empty-base postfix template"],
  ["eng-initial-inert", "ENG 1 2 3 4 5 = ENG ENG S:ENG", "initial ENG inert"],
  ["sd-initial-inert", "S:SD frac 7 down 3 right = S:SD S:SD", "initial mixed toggle inert"],
  ["solve-empty-inert", "S:CALC 0 =", "SOLVE on blank inert"],
  ["clr-complete-eq", "S:9 1 = 2 + 3 =", "CLR Complete then blank"],
  ["fact-sd-inert", "1 0 0 = S:deg SD", "SD inert on FACT"],
  ["divr-standalone", "1 2 A:frac 5 =", "remainder division Q/R"],
  ["divr-expression", "5 A:frac 2 + 1 =", "remainder division quotient"],
  ["divr-negative", "NEG 5 A:frac 2 =", "negative remainder division"],
  ["var-e-plus", "A:cos left 9 right + 2 =", "9E+2 is variable E"],
  ["rec-exact-ans", "S:- 2 S:) 3 0 ) = + 1 =", "Rec exact Ans retention"],
  ["pol-exact-ans", "S:+ 2 S:) 3 ) = + 1 =", "Pol exact Ans retention"],
  ["rnd-exact", "S:0 1 . 2 3 4 ) =", "Rnd exact fraction"],
  ["sto-exact-recall", "frac 3 down 4 right = S:RCL B AC 2 * A:B =", "stored exact recall"],
  ["template-del-10pow", "S:log 3 left DEL 2 right =", "DEL deletes 10^ prefix"],
  ["dms-plus-exact", "1 deg 3 0 deg + 1 =", "DMS plus exact result"],
  ["approx-frac-exact", "frac 1 down 3 right S:=", "approx keeps fraction exact"],
  ["dist-listvar-left", "MODE down 3 4 left", "DIST List/Var left"],
  ["matrix-dim-left", "MODE 6 1 left", "matrix dim menu left"],
  ["vector-dim-left", "MODE 8 1 left", "vector dim menu left"],
  ["table-fprompt-clr", "MODE 7 S:9", "TABLE f prompt CLR"],
  ["table-fprompt-const", "MODE 7 S:7", "TABLE f prompt CONST"],
  ["cmplx-int-inert", "MODE 2 3 + 4 ENG int", "integral key eaten in CMPLX"],
  ["cmplx-abs-zero", "MODE 2 S:hyp 0 =", "Abs(0) is 0"],
  ["stat-editor-eq-stay", "MODE 3 1 1 0 = 2 0 = 3 0 = up =", "STAT editor = stays"],
  ["basen-prefix-d-hex", "MODE 4 pow S:3 down 1 9 9 + 1 =", "d prefix in HEX"],
  ["basen-prefix-b-hex", "MODE 4 pow S:3 down 3 1 0 1 + 1 =", "b prefix in HEX"],
]) add(6, "button-combos", id, keys, note);

// Round 7: remaining-diff fixes (lanes A/B/C, 2027-01-02).
for (const [id, keys, note] of [
  ["eng-shift-small", "0 . 0 0 1 2 3 = S:ENG", "ENG small exponent"],
  ["eng-zero", "0 = ENG", "ENG zero"],
  ["basen-solve-inert", "MODE 4 S:CALC", "SOLVE inert in BASE-N"],
  ["basen-oct-invalid8", "MODE 4 ln 1 7 8", "invalid digit accepted in entry"],
  ["sd-pure-real-frac", "MODE 2 frac 1 down 3 right = SD", "no recurring form in CMPLX"],
  ["fix2-cmplx-frac", "MODE 2 S:MODE 6 2 0 . 1 2 5 + 0 . 3 7 5 ENG =", "Fix keeps exact fractions in CMPLX"],
  ["nest-logbase-frac-base", "logbase frac 1 down 2 right right 8 right =", "fraction in log base"],
  ["nest-logbase-frac-arg", "logbase 2 right frac 1 down 2 right right =", "fraction in log argument"],
  ["matrix-entry-ac", "MODE 6 1 5 1 2 AC", "AC clears cell edit, stays in grid"],
  ["eng-calc-prompt", "A:X + 1 CALC ENG", "ENG at CALC prompt"],
]) add(7, "round7", id, keys, note);

// Round 8 lane A: TABLE template geometry, nested-template
// vertical layout, lone-`)`/factorial cursor (2027-01-02).
for (const [id, keys, note] of [
  ["table-frac-template", "MODE 7 frac 1 down 2", "TABLE fraction template"],
  ["table-frac-x", "MODE 7 frac A:X down 2", "TABLE fraction with X"],
  ["table-sqrt-frac", "MODE 7 sqrt frac 1 down 2", "TABLE radicand fraction"],
  ["table-pow-frac", "MODE 7 A:X pow frac 1 down 2", "TABLE exponent fraction"],
  ["table-abs-bars", "MODE 7 S:hyp A:X", "TABLE Abs bars"],
  ["table-sin-frac", "MODE 7 sin frac A:X down 2", "TABLE sin of fraction"],
  ["table-int-eaten", "MODE 7 int A:X right 0 right 1", "integral key eaten in TABLE"],
  ["table-frac-exit", "MODE 7 frac 1 down 2 right + 3", "TABLE fraction exit then operator"],
  ["nest-frac-sin", "frac sin 1 right down 2", "function in numerator, no close bracket"],
  ["nest-frac-tenpow", "frac S:log 2 right down 3", "10^ in numerator small base"],
  ["nest-tenpow-frac", "S:log frac 1 down 2", "10^ tall fraction exponent"],
  ["nest-frac-logbase", "frac logbase 2 right 3 right down 4", "log-base in numerator"],
  ["lone-rparen", ")", "lone close paren full-size"],
  ["lone-rparen-digit", ") 5", "lone close paren then digit"],
  ["lone-factorial", "S:xinv", "lone factorial full-size"],
  ["lone-factorial-digit", "S:xinv 5", "lone factorial then digit"],
]) add(8, "round8-laneA", id, keys, note);
// Round 8 lane B: CMPLX two-line/polar render + unary-minus spacing.
for (const [id, keys, note] of [
  ["unary-after-plus", "3 + NEG 5 =", "narrow unary minus after binary +"],
  ["unary-after-minus", "3 - NEG 5 =", "narrow unary minus after binary -"],
  ["unary-double-neg", "NEG NEG 5 =", "narrow second leading sign"],
  ["cmplx-neg-both", "MODE 2 NEG 3 + NEG 4 ENG =", "CMPLX unary minus after +"],
  ["polar-conv-oneline", "MODE 2 3 + 4 ENG = S:2 3 =", "fresh polar conversion stays one line"],
  ["polar-conv-sd-wrap", "MODE 2 3 + 4 ENG = S:2 3 = SD", "S<=>D polar wraps r / angle"],
  ["polar-theta0", "MODE 2 4 = S:2 3 =", "zero angle shows bare modulus"],
  ["polar-fix0", "S:MODE 6 0 S:MODE down 3 2 MODE 2 3 + 4 ENG =", "Fix0 polar keeps decimal points"],
  ["sci-factor-i", "MODE 2 2 EXP 3 ENG =", "i leaves the x10^ exponent slot"],
  ["sci-factor-x", "2 EXP 3 A:X", "factor leaves the x10^ exponent slot"],
  ["cmplx-sci-sum-i", "MODE 2 1 EXP 2 0 + 1 EXP 2 0 ENG =", "CMPLX sci sum one-line compression"],
  ["cmplx-tiny-imag", "MODE 2 1 EXP NEG 2 0 + 2 EXP NEG 2 0 ENG =", "tiny components both display"],
  ["polar-conv-neg-im", "MODE 2 3 - 4 ENG = S:2 3 =", "negative angle one line"],
]) add(8, "cmplx-unary", id, keys, note);
// Round 8 lane C: matrix menu scroll (Ref/Rref below the fold),
// mode-roundtrip retention (LineIO Ans bottom), ENG at a typed
// CALC value, BASE-N hex CALC face (2027-01-02).
for (const [id, keys, note] of [
  ["matrix-menu-ref", "MODE 6 1 5 1 = 2 = 3 = 4 = AC S:4 down", "Ref/Rref below the fold"],
  ["matrix-ref-entry", "MODE 6 1 5 1 = 2 = 3 = 4 = AC S:4 down 1 S:4 3 )", "Ref(MatA) entry"],
  ["matrix-rref-entry", "MODE 6 1 5 1 = 2 = 3 = 4 = AC S:4 down 2 S:4 3 )", "Rref(MatA) entry"],
  ["matrix-menu-shift-cancel", "MODE 6 1 5 1 = 2 = 3 = 4 = AC S:4 S:4", "SHIFT+4 cancels menu"],
  ["eng-calc-typed", "A:X + 1 CALC 1 2 3 4 5 ENG", "ENG inert at typed CALC value"],
  ["eng-calc-typed-eq", "A:X + 1 CALC 1 2 3 4 5 ENG =", "typed ENG does not carry to result"],
  ["cmplx-calc-eng-i", "MODE 2 A:X + 1 CALC ENG =", "ENG is i in CMPLX CALC prompt"],
  ["basen-hex-calc-typed", "MODE 4 pow hexA hexB CALC", "CALC inert on typed hex"],
  ["stat-calc-inert", "MODE 3 1 1 = AC A:X + 1 CALC 1 2 3 4", "CALC inert in STAT"],
  ["matrix-solve-inert", "MODE 6 1 5 1 = 2 = 3 = 4 = AC A:X sq - 2 S:CALC", "SOLVE inert in MATRIX, linear entry"],
  ["stat-linear-frac", "MODE 3 1 1 = AC 1 frac 2", "STAT entry is linear"],
  ["lineio-ans-roundtrip", "S:MODE 2 1 / 2 = MODE 2 MODE 1 Ans =", "Ans survives mode roundtrip"],
]) add(8, "round8-lane-c", id, keys, note);

// Round 9 lane A: render faces (2027-01-02): the log-base
// argument bracket always draws, TABLE prompt ▶ leaves/wraps
// templates as in COMP, and a fraction integrand steps to the
// integral/sigma bounds with the dx spacing of its ending.
for (const [id, keys, note] of [
  ["logbase-arg-bracket", "logbase 2 right 8", "log-base argument bracket draws unclosed"],
  ["logbase-frac-arg-bracket", "logbase 2 right frac 1 down 2", "tall log-base argument bracket"],
  ["table-logbase-frac-arg", "MODE 7 logbase 2 right frac 1 down 2", "TABLE log-base fraction argument"],
  ["table-log-right-wrap", "MODE 7 log A:X right", "TABLE log argument right wraps"],
  ["table-log-right-type", "MODE 7 log A:X right 5", "TABLE log right then type at start"],
  ["table-sin-right-type", "MODE 7 sin A:X right 5", "TABLE sin right then type at start"],
  ["table-sqrt-right-type", "MODE 7 sqrt A:X right 5", "TABLE radicand right closes"],
  ["table-abs-right-type", "MODE 7 S:hyp A:X right 5", "TABLE Abs right closes"],
  ["table-logbase-right-type", "MODE 7 logbase 2 right A:X right 5", "TABLE log-base argument right closes"],
  ["table-frac-right-type", "MODE 7 frac 1 down 2 right 5", "TABLE fraction right exits"],
  ["table-pow-right-type", "MODE 7 A:X pow 2 right 5", "TABLE exponent right exits"],
  ["table-sin-pow-right", "MODE 7 sin A:X pow 2 right 5", "TABLE nested exponent right exits"],
  ["int-frac-bounds", "int frac 1 down 2 right right 0 right 1", "fraction integrand to bounds"],
  ["int-frac-down-bounds", "int frac 1 down 2 down 0 up 1", "fraction integrand down to lower bound"],
  ["int-paren-frac-bounds", "int ( frac 1 down 2 right ) right 0 right 1", "tall-bracket integrand dx spacing"],
  ["int-sin-frac-bounds", "int sin frac 1 down 2 down 0 up 1", "sin-of-fraction integrand bounds"],
  ["int-logbase-frac-bounds", "int logbase 2 right frac 1 down 2 down 0 up 1", "log-base fraction integrand dx spacing"],
  ["sigma-frac-bounds", "S:logbase frac 1 down 2 right right 0 right 1", "sigma fraction argument tall brackets"],
]) add(9, "round9-laneA", id, keys, note);
// Round 8 lane B render residuals: tall exact result under a
// tall entry, fraction/mixed angle operand, S<=>D Fix/Sci/polar
// two-line wrap (2027-01-02).
for (const [id, keys, note] of [
  ["tall-exact-cmplx", "MODE 2 frac 4 1 down 1 5 2 right + frac 2 6 3 down 4 1 right ENG =", "tall exact result shifts entry up"],
  ["angle-frac-entry", "MODE 2 2 S:NEG frac 1 down 3 right", "fraction angle operand entry"],
  ["angle-frac-frac-entry", "MODE 2 frac 1 down 2 right S:NEG frac 1 down 3 right", "fraction modulus and angle entry"],
  ["angle-mixed-entry", "MODE 2 2 S:NEG S:frac 1 right 1 down 3 right", "mixed angle operand entry"],
  ["ncr-frac-entry", "5 S:/ frac 1 down 3 right", "fraction after nCr"],
  ["verify-frac-entry", "MODE down 2 1 S:6 4 frac 1 down 2 right", "fraction after VERIFY relation"],
  ["sd-fix2-wrap", "S:MODE 6 2 MODE 2 3 + 4 ENG = SD", "S<=>D Fix2 wraps rect two lines"],
  ["sd-fix2-unwrap", "S:MODE 6 2 MODE 2 3 + 4 ENG = SD SD", "second S<=>D unwraps"],
  ["sd-sci2-wrap", "S:MODE 7 2 MODE 2 3 + 4 ENG = SD", "S<=>D Sci2 wraps with compressed x10"],
  ["sd-sci-magnitude-wrap", "MODE 2 1 EXP 2 0 + 1 EXP 2 0 ENG = SD", "S<=>D sci magnitude wraps rect"],
  ["sd-sci-small-wrap", "MODE 2 1 EXP NEG 2 0 + 2 EXP NEG 2 0 ENG = SD", "S<=>D tiny sci wraps rect"],
  ["sd-polar-setup-wrap", "S:MODE down 3 2 MODE 2 3 + 4 ENG = SD", "S<=>D polar setup wraps r/angle"],
  ["sd-polar-setup-exact", "S:MODE down 3 2 MODE 2 1 + ENG = SD", "S<=>D polar exact to decimal wrap"],
  ["sd-fix2-real", "S:MODE 6 2 3 = SD", "S<=>D Fix2 real stays decimal"],
  ["sd-fix2-imag", "S:MODE 6 2 MODE 2 4 ENG = SD", "S<=>D Fix2 imag-only stays one line"],
  ["sd-fix2-log-wrap", "S:MODE 6 2 MODE 2 log 2 ) + log 3 ) ENG = SD", "S<=>D Fix2 decimal-only wraps"],
]) add(8, "round8-laneB-render", id, keys, note);
// Round 9 lane C render faces: fraction-first linear entry in
// STAT/MATRIX/VECTOR, CALC/SOLVE prompt geometry, SETUP
// Fix/Sci/Norm result faces (2027-01-02).
for (const [id, keys, note] of [
  ["stat-editor-frac-first", "MODE 3 1 frac 1 down 2", "STAT cell fraction-first linear"],
  ["stat-editor-logbase", "MODE 3 1 logbase 2 right 8", "STAT cell log key is plain log("],
  ["stat-expr-frac-first", "MODE 3 1 1 = AC frac 1 down 2", "STAT expr fraction-first linear"],
  ["stat-expr-sqrt-decimal", "MODE 3 1 1 = AC sqrt 2 =", "STAT scalar result decimal, linear expr"],
  ["stat-expr-pow-decimal", "MODE 3 1 1 = AC 2 pow 3 =", "STAT power linear expr"],
  ["matrix-editor-frac-first", "MODE 6 1 5 frac 1 down 2", "MATRIX cell fraction-first linear"],
  ["matrix-expr-frac-first", "MODE 6 1 5 1 = 2 = 3 = 4 = AC frac 1 down 2", "MATRIX expr fraction-first linear"],
  ["vector-expr-frac-first", "MODE down 1 1 2 1 = 2 = AC frac 1 down 2", "VECTOR expr fraction-first linear"],
  ["calc-frac-first", "A:X + 1 CALC frac 1 down 2", "CALC prompt fraction-first linear"],
  ["calc-frac-exact", "A:X + 1 CALC frac 1 down 2 =", "CALC typed fraction keeps exact form"],
  ["calc-sqrt-exact", "A:X + 1 CALC sqrt 2 =", "CALC typed root keeps exact form"],
  ["calc-logbase-plain", "A:X + 1 CALC logbase 2 right 8 =", "CALC log key is plain log("],
  ["calc-frac-nested", "A:X + 1 CALC frac frac 1 down 2 right down 3 =", "CALC nested fraction linear"],
  ["solve-frac-value", "A:X sq - 2 S:CALC frac 3 down 2 =", "SOLVE guess fraction linear"],
  ["fix-after-result", "1 / 3 = S:MODE 6 2", "Fix chosen after result re-derives exact"],
  ["fix-after-sd", "1 / 3 = SD S:MODE 6 2", "Fix after S<=>D restores exact"],
  ["norm-after-sd", "1 / 3 = SD S:MODE 8 2", "Norm after S<=>D restores exact"],
  ["sci-after-sd", "1 / 3 = SD S:MODE 7 2", "Sci after S<=>D restores exact"],
  ["fix0-after-result", "1 / 3 = S:MODE 6 0", "Fix0 after result"],
  ["fix2-eng", "S:MODE 6 2 1 2 3 4 5 = ENG", "ENG wins over Fix display"],
  ["eng-sd-inert", "S:MODE 6 2 1 2 3 4 5 = ENG SD", "S<=>D inert while ENG form shows"],
  ["norm-small-after", "0 . 0 0 0 0 1 = S:MODE 8 1", "Norm after small result re-derives exact"],
  ["stat-int-eaten", "MODE 3 1 1 = AC int A:X right 0 right 1", "integral key eaten in STAT"],
  ["matrix-int-eaten", "MODE 6 1 5 1 = 2 = 3 = 4 = AC int A:X", "integral key eaten in MATRIX"],
  ["stat-sigma-flat", "MODE 3 1 1 = AC S:logbase A:X right 0 right 1", "Sigma flat on STAT screen"],
  ["lineio-sigma-flat", "S:MODE 2 S:logbase A:X right 0 right 1", "Sigma flat in LineIO"],
  ["stat-editor-up-cursor", "MODE 3 1 1 2 up 3", "STAT cell up moves entry cursor to start"],
  ["stat-q-empty-ans", "MODE 3 1 1 = 2 = 3 = AC S:1 5 2 =", "Distr Q( empty argument is Ans"],
  ["stat-sin-result", "MODE 3 1 1 = AC sin 2 =", "STAT sin linear result face"],
  ["dist-r-sci-band", "MODE 3 1 1 = 2 = 3 = AC S:1 5 3 3 ) =", "Distr sci result keeps small x10 band"],
]) add(9, "round9-lane-c", id, keys, note);

// Round 10 render faces: STAT/MATRIX/VECTOR fraction-template
// S<=>D cycle, exact-shown Ans/var origin, linear mixed
// concatenation, Abs/root calculus faces, template cursor
// stay-put arrows (2027-01-02).
for (const [id, keys, note] of [
  ["stat-frac-eq", "MODE 3 1 1 = AC 1 frac 2 =", "STAT fraction result exact inline"],
  ["stat-frac-sd", "MODE 3 1 1 = AC 1 frac 2 = SD", "STAT fraction S<=>D wide decimal"],
  ["stat-frac-sd2", "MODE 3 1 1 = AC 1 frac 2 = SD SD", "STAT fraction S<=>D back to exact"],
  ["stat-frac3-sd2", "MODE 3 1 1 = AC 1 frac 3 = SD SD", "STAT 1/3 cycle has no recurring form"],
  ["matrix-frac-sd", "MODE 6 1 5 1 = 2 = 3 = 4 = AC 1 frac 2 = SD", "MATRIX fraction S<=>D"],
  ["vector-frac-eq", "MODE 8 1 2 1 = 2 = AC 1 frac 2 =", "VECTOR fraction result exact"],
  ["stat-ans-frac", "frac 1 down 2 = MODE 3 1 1 = AC Ans =", "Ans from fraction template exact in STAT"],
  ["stat-ans-div", "1 / 2 = MODE 3 1 1 = AC Ans =", "Ans from division decimal in STAT"],
  ["stat-ans-div-sd", "1 / 2 = MODE 3 1 1 = AC Ans = SD", "Ans division S<=>D to exact in STAT"],
  ["stat-var-frac", "frac 1 down 2 = S:RCL NEG MODE 3 1 1 = AC A:NEG =", "variable from fraction exact in STAT"],
  ["stat-var-div", "1 / 2 = S:RCL NEG MODE 3 1 1 = AC A:NEG =", "variable from division decimal in STAT"],
  ["stat-mixed-eq", "MODE 3 1 1 = AC 1 S:frac 1 frac 2 =", "STAT mixed concatenated exact 11/2"],
  ["stat-mixed-sd", "MODE 3 1 1 = AC 1 S:frac 1 frac 2 = SD", "STAT mixed S<=>D 5.5"],
  ["lineio-mixed-sd", "S:MODE 2 1 S:frac 1 frac 2 = SD", "LineIO mixed S<=>D 5.5"],
  ["lineio-abc-sd", "S:MODE 2 S:MODE down 1 3 frac 2 = SD", "LineIO ab/c S<=>D true decimal"],
  ["stat-sqrt-sd", "MODE 3 1 1 = AC sqrt 2 = SD", "STAT sqrt S<=>D inert"],
  ["deriv-frac-down", "S:int frac 1 down 2 down 3", "derivative denominator down stays"],
  ["deriv-sin-down", "S:int sin A:X down 3", "derivative sin argument down stays"],
  ["int-abs-frac", "int S:hyp frac 1 down 2", "integral Abs fraction integrand"],
  ["int-sqrt-frac", "int sqrt frac 1 down 2", "integral root fraction integrand"],
  ["abs-frac-eq", "S:hyp frac 1 down 2 right =", "Abs fraction result"],
  ["frac-den-down", "frac 1 down 2 down 3", "denominator down stays"],
  ["pow-down", "2 pow 3 down 4", "exponent down stays"],
  ["sin-down", "sin 3 0 down 4", "function argument down stays"],
  ["logbase-down", "logbase 2 down 3", "log base down stays"],
  ["root-down", "sqrt 2 down 3", "radicand down stays"],
  ["int-logbase-rr", "int logbase 2 right 8 right right 3", "integral log-base right right to lower bound"],
]) add(10, "round10-render", id, keys, note);

// Round 11 Abs template width: the Abs template reserves two
// trailing dots, so the derivative evaluation bar and the
// Sigma/product closing bracket sit two dots further right per
// Abs (nested included); standalone and integral faces keep
// their recorded positions (2027-01-02).
for (const [id, keys, note] of [
  ["deriv-abs", "S:int S:hyp 2", "derivative Abs function bar position"],
  ["deriv-abs-frac", "S:int S:hyp frac 1 down 2", "derivative Abs fraction function"],
  ["deriv-abs-sum", "S:int S:hyp 2 + 3", "derivative Abs sum function"],
  ["deriv-2abs", "S:int 2 + S:hyp 3", "derivative trailing Abs"],
  ["deriv-absabs", "S:int S:hyp S:hyp 2", "derivative nested Abs"],
  ["sigma-abs", "S:logbase S:hyp 2", "sigma Abs argument bracket"],
  ["sigma-abs-frac", "S:logbase S:hyp frac 1 2 down 3", "sigma Abs fraction argument"],
  ["sigma-absabs", "S:logbase S:hyp S:hyp 2", "sigma nested Abs"],
  ["prod-abs", "A:logbase S:hyp 2", "product Abs argument bracket"],
  ["abs-follow-digit", "S:hyp 2 right 3", "standalone Abs then digit spacing"],
]) add(11, "round11-abs-width", id, keys, note);


// Round 12 MODE 0 authenticity QR/ID screen + annunciator bits
// (2027-01-02): the old "MODE 0 garbled screen" residual is the
// QR check face; AC returns to the MODE menu page it came from.
for (const [id, keys, note] of [
  ["mode0-qr", "MODE 0", "authenticity ID and QR face"],
  ["mode0-qr-page2", "MODE down 0", "QR face from MODE page 2"],
  ["mode0-qr-ac", "MODE 0 AC", "AC returns to MODE page 1"],
  ["mode0-qr-page2-ac", "MODE down 0 AC", "AC returns to MODE page 2"],
  ["mode0-qr-keys-ignored", "MODE 0 1 = DEL down", "keys ignored on QR face"],
  ["mode0-qr-after-result", "1 + 2 = MODE 0 AC AC", "history intact after QR face"],
  ["annunciator-mode-page1", "MODE", "scroll-down indicator only"],
  ["annunciator-mode-page2", "MODE down", "scroll-up indicator only"],
  ["annunciator-result", "1 + 2 =", "D Math scroll-up indicators"],
  ["annunciator-disp", "1 + 2 A:int 3 + 4 =", "Disp with intermediate result"],
]) add(12, "round12-qr-annunciator", id, keys, note);

console.log("# round\ttopic\tid\tkeys\tnote");
console.log(rows.join("\n"));
