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
const files = { [VIEW]: readFileSync(VIEW, "utf8"), [GEOMETRY]: readFileSync(GEOMETRY, "utf8") };
const failures = [];

const MOVED = ["TWO_COL_MIN_OPTIONS", "TWO_COL_MIN_VIEWPORT", "contentIsRtl", "findArticleFolder", "articleLeaves"];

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

if (failures.length) {
  console.error("test:quiz-view-split - the split drifted:");
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log(`test:quiz-view-split - ${MOVED.length} symbols in the geometry module, defined once, still pure`);
