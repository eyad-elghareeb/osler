/**
 * The UrWorld runner's top bar must not absorb the status-bar inset twice.
 *
 * `.urworld-experience` is a fixed full-screen root that already pads by
 * `--osler-top-inset`, and the bar inside it also carries `osler-titlebar-pt`
 * (padding-top: the same inset) so its navy background bleeds under the status
 * bar. With a bare `height: 52px` and border-box sizing, that padding came out
 * of the bar's own row: on a notched iPhone (inset 47-59px) the 48px controls
 * were crushed into a few pixels and the bar read as cut off. The exam-mode
 * header in quiz-view.tsx already solves this by growing its height by the
 * inset; the UrWorld bar has to do the same.
 *
 * Run: npm run test:urworld-topbar
 */
import fs from "node:fs";
import { stripComments, stripCssComments } from "./lib/code-text.mjs";

let failures = 0;
const check = (name, condition, detail) => {
  if (condition) {
    console.log(`  ok   ${name}`);
    return;
  }
  failures++;
  console.log(`  FAIL ${name}${detail ? " :: " + detail : ""}`);
};

// Comments blanked in both languages: a className or a CSS rule commented
// out during a refactor must not keep satisfying these checks.
const view = stripComments(fs.readFileSync("src/components/osler/qbank/urworld/urworld-view.tsx", "utf8"));
const css = stripCssComments(fs.readFileSync("src/components/osler/qbank/urworld/urworld.css", "utf8"));
const quiz = stripComments(fs.readFileSync("src/components/osler/qbank/quiz-view.tsx", "utf8"));

// The bar element itself.
const topBar = view.match(/className="rt-top[^"]*"/)?.[0] ?? "";
check("urworld-view: the top bar carries osler-titlebar-pt", topBar.includes("osler-titlebar-pt"), topBar || "rt-top element not found");
check("urworld-view: the top bar keeps the WCO drag and side reservation", topBar.includes("osler-wco-bar") && topBar.includes("osler-titlebar-safe-x"), topBar);

// Its height rule: the row must stay whole after the inset padding is taken
// out, and it is the same row the exam-mode header reserves (checked below).
const rule = css.match(/\.urworld-experience \.rt-top \{[^}]*\}/)?.[0] ?? "";
check("urworld.css: the .rt-top rule was found", rule.length > 0);
const height = rule.match(/height:\s*([^;]+);/)?.[1]?.trim() ?? "";
check(
  "urworld.css: .rt-top height includes the top inset",
  height.includes("var(--osler-top-inset"),
  height ? `height: ${height}` : "no height declaration",
);
// The row the bar reserves is the exam-mode header's own row, read from that
// header's rule rather than typed here a second time. It used to pin 52px, and
// that pin is exactly what made the header unification a two-place change: the
// bars were set to 48 and this check still demanded 52, so the build failed on
// a number that had been deliberately changed. Read from quiz-view.tsx, the two
// bars cannot drift apart without this failing, and resizing them is one edit.
const examRule = quiz.match(/h-\[calc\(([\d.]+)rem\+var\(--osler-top-inset,0px\)\)\]/);
check("quiz-view: the exam-mode header still grows by the inset", !!examRule, "h-[calc(<n>rem+var(--osler-top-inset,0px))] not found");
const rowPx = examRule ? Number(examRule[1]) * 16 : null;
check(
  `urworld.css: .rt-top reserves the exam-mode header's ${rowPx ?? "?"}px row`,
  rowPx !== null && height.includes(`${rowPx}px`),
  height ? `height: ${height}` : "no height declaration",
);

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
