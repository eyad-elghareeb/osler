#!/usr/bin/env node
/**
 * The quiz view's pure parts stay out of the component -
 * `npm run test:quiz-view-split`.
 *
 * Cut 1 of the quiz-view split moved two thresholds and three lookups into
 * quiz-view/geometry.ts. That module must stay pure - no React, no state, no
 * DOM - because the whole reason it is safe to move is that nothing about when
 * it runs changed. If a `useEffect` or a hook ever appears in it, the module
 * has started owning timing and the safety argument is gone.
 *
 * The other half is the usual copy check: a helper re-declared in the component
 * still works, so nothing fails while the two copies drift apart.
 */
import { readFileSync } from "node:fs";

const VIEW = "src/components/osler/qbank/quiz-view.tsx";
const GEOMETRY = "src/components/osler/qbank/quiz-view/geometry.ts";
const CARD = "src/components/osler/qbank/quiz-view/question-content.tsx";
const files = {
  [VIEW]: readFileSync(VIEW, "utf8"),
  [GEOMETRY]: readFileSync(GEOMETRY, "utf8"),
  [CARD]: readFileSync(CARD, "utf8"),
};
const failures = [];

const MOVED = ["TWO_COL_MIN_OPTIONS", "TWO_COL_MIN_VIEWPORT", "contentIsRtl", "findArticleFolder", "articleLeaves"];
/**
 * Cut 2: the question card moved to its own component. Two things can go wrong
 * silently there - a second copy of the card left behind in the view (both
 * render, the screen looks fine, edits go to the wrong one), and the card
 * growing a dependency back on the view it was cut out of (a cycle that only
 * bites at import time in some bundler configurations).
 */
const CARD_SYMBOL = "QuestionContent";

function declarations(name) {
  const pattern = new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?(?:function|const|let)\\s+${name}\\b`, "gm");
  return Object.entries(files).filter(([, text]) => (text.match(pattern) ?? []).length > 0).map(([file]) => file);
}

for (const name of MOVED) {
  const where = declarations(name);
  if (where.length !== 1) failures.push(`${name} must be defined exactly once, found in: ${where.join(", ") || "nowhere"}`);
  else if (where[0] !== GEOMETRY) failures.push(`${name} belongs in ${GEOMETRY}, found in ${where[0]}`);
}

const view = files[VIEW];
if (!/from "@\/components\/osler\/qbank\/quiz-view\/geometry"/.test(view)) {
  failures.push(`${VIEW} must import the geometry module`);
}
for (const name of MOVED) {
  if (!new RegExp(`\\b${name}\\b`).test(view)) failures.push(`${VIEW} no longer uses ${name}; drop it from ${GEOMETRY}`);
}

const geometry = files[GEOMETRY];
for (const forbidden of ['"use client"', "react", "React.", "useEffect", "useState"]) {
  if (geometry.includes(forbidden)) failures.push(`${GEOMETRY} must stay pure - it contains ${forbidden}`);
}

/* ── The two hooks the browser flows drive ────────────────────────────────────
 *
 * The E2E flows address the split divider as role="separator" with a vertical
 * orientation and an aria-valuenow between 30 and 75, and the proximity panel
 * through the toggle's accessible name ("Show explanation" / "Hide
 * explanation"). Those are the only handles a test has on either behaviour, so
 * a cut that renames one leaves the suite green and the behaviour untested -
 * the worst of both. Pin them here; a cut that needs to move them updates this
 * guard in the same commit.
 */
const DICT_EN = "src/lib/osler/i18n/en.ts";
const DICT_AR = "src/lib/osler/i18n/ar.ts";

if (!/role="separator"/.test(view)) failures.push("the split divider lost role=\"separator\"; the E2E flow addresses it by that role");
if (!/aria-orientation="vertical"/.test(view)) failures.push("the split divider lost aria-orientation=\"vertical\"");
if (!/aria-valuenow=\{[^}]*100[^}]*\}/.test(view)) failures.push("the split divider lost its aria-valuenow percentage; the flow asserts a value between 30 and 75");

for (const key of ["qbank.session.proximityExpand", "qbank.session.proximityCollapse"]) {
  if (!view.includes(key)) failures.push(`${VIEW} no longer uses ${key}; the flow finds the proximity toggle by that label`);
  for (const dict of [DICT_EN, DICT_AR]) {
    const text = readFileSync(dict, "utf8");
    if (!text.includes(`"${key}"`)) failures.push(`${dict} is missing ${key}, so the toggle has no accessible name`);
  }
}

/* ── Cut 2: the question card is defined once, imported, and rendered once ── */
const cardDecls = Object.entries(files).filter(([, text]) =>
  new RegExp(`^export function ${CARD_SYMBOL}\\b`, "m").test(text),
).map(([f]) => f);
if (cardDecls.length !== 1) failures.push(`${CARD_SYMBOL} must be defined exactly once, found in: ${cardDecls.join(", ") || "nowhere"}`);
else if (cardDecls[0] !== CARD) failures.push(`${CARD_SYMBOL} belongs in ${CARD}, found in ${cardDecls[0]}`);
if (!/from "\.\/quiz-view\/question-content"/.test(view)) failures.push(`${VIEW} must import ${CARD_SYMBOL} from ./quiz-view/question-content`);
const renders = (view.match(new RegExp(`<${CARD_SYMBOL}\\b`, "g")) ?? []).length;
if (renders !== 1) failures.push(`${VIEW} renders <${CARD_SYMBOL}> ${renders} time(s); one card component, rendered once per call`);
if (/from "\.\.\/quiz-view"|from "\.\/quiz-view"/.test(files[CARD])) {
  failures.push(`${CARD} must not import the view it was cut out of - that is a cycle`);
}

if (failures.length) {
  console.error("test:quiz-view-split - the split drifted:");
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log(`test:quiz-view-split - ${MOVED.length} symbols in the geometry module, defined once, still pure; the flow handles (separator, proximity labels) are intact`);
