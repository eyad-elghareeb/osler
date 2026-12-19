#!/usr/bin/env node
/**
 * Jump to a question from a search hit: `npm run test:qbank-jump`.
 *
 * A question search result names ONE question, so the runner has to open on it.
 * Two things can go wrong and neither shows up as an error:
 *
 *  - the wrong index (an off-by-one, or a position used where an id was meant),
 *    which lands the student on a neighbour's question and looks like a working
 *    feature until someone reads the stem;
 *  - a silent fallback to zero, which looks identical to "the pack opened".
 *
 * The matching logic is pinned below, then the wiring is asserted at source
 * level: the route carries the id, the page reads it, the palette sends it, and
 * the studio opens on it instead of on the launch dialog.
 */
import { readFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.qbank-jump.cjs";
runNpx([
  "esbuild",
  "src/lib/osler/qbank/jump.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${OUT}`,
  "--alias:@=./src",
  "--log-level=error",
]);
const { questionJumpIndex } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}\n    expected ${b}\n    got      ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

const pool = [{ id: "q-1" }, { id: "q-2" }, { id: "q-3" }, { id: "q-4" }];

/* ── matching ───────────────────────────────────────────────────────── */

eq(questionJumpIndex(pool, { itemId: "q-3" }), 2, "an exact id opens that question (0-based)");
eq(questionJumpIndex(pool, { itemId: "q-1" }), 0, "the first question is a real jump, not a no-op");
eq(questionJumpIndex(pool, { itemId: "quiz-cardio::q-3" }), 2, "a pack-prefixed pool id still matches");
eq(questionJumpIndex(pool, { itemId: "q-3", index: 1 }), 2, "the id wins over a stale position");
eq(questionJumpIndex(pool, { itemId: null, index: 3 }), 2, "with no id, a 1-based position is the fallback");
eq(questionJumpIndex(pool, { itemId: "gone", index: 4 }), 3, "an id the pool no longer holds falls back to the position");
eq(questionJumpIndex(pool, { itemId: "gone", index: 99 }), null, "an out-of-range position resolves to nothing");
eq(questionJumpIndex(pool, { itemId: "gone" }), null, "an unknown id with no position resolves to nothing");
eq(questionJumpIndex(pool, null), null, "no target is not a jump");
eq(questionJumpIndex([], { itemId: "q-1" }), null, "an empty pool cannot be jumped into");
eq(questionJumpIndex(pool, { itemId: "  q-2  " }), 1, "a padded id is trimmed");
eq(questionJumpIndex([{ id: "a" }, { id: "q-2" }], { itemId: "q-2" }), 1, "the match is by id, not by shape of the list");

/* ── the wiring ─────────────────────────────────────────────────────── */

const navigation = readFileSync("src/lib/osler/navigation.ts", "utf8");
const page = readFileSync("src/app/(app)/qbank/page.tsx", "utf8");
const studio = readFileSync("src/components/osler/qbank-studio/index.tsx", "utf8");
const shell = readFileSync("src/components/osler/app-shell.tsx", "utf8");

ok(/question\?: string;/.test(navigation), "the route params carry a question id");
ok(/if \(params\?\.question\) q\.set\("question", params\.question\)/.test(navigation), "the qbank route writes ?question=");
ok(/params\.get\("question"\)/.test(page), "the qbank page reads ?question=");
ok(/question=\{question \?\? null\}/.test(page), "the page hands it to the studio");
ok(/question\?: string \| null;/.test(studio), "the studio accepts a question id");
ok(/questionJumpIndex\(questions as PoolQuestion\[\], options\.focus\)/.test(studio), "the studio resolves it against the final pool");
ok(/current: focusIndex \?\? 0/.test(studio), "the session opens at the resolved index, and at 0 when there is none");
ok(/setSession\(focusIndex != null \? \{ \.\.\.active, current: focusIndex \} : active\)/.test(studio), "an explicit jump outranks a resumed position");
ok(/startSession\(activeItem, activeContent, \{ focus: \{ itemId: question, index: null \} \}\)/.test(studio), "a jump starts the session instead of opening the launch dialog");
ok(/question: r\.payload\.itemId \?\? undefined/.test(shell), "the palette sends the question id with the pack");

/* ── result ─────────────────────────────────────────────────────────── */

if (failures.length) {
  console.error(`\nqbank-jump: ${failures.length} failure(s)\n`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log("qbank-jump: all assertions passed");
