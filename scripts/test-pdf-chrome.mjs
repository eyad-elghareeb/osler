#!/usr/bin/env node
/**
 * PDF reader chrome visibility: `npm run test:pdf-chrome`.
 *
 * Hide while writing/scrolling, back after two idle seconds — the failures
 * are all in the edges: a tap hiding it, a resting pen getting it back
 * mid-line, a panel losing its bar, momentum scroll timing the reveal from
 * the finger instead of the movement. The state machine is pure, so every
 * one of those is pinned here without a browser.
 * CLAIM: runs: chromeReducer from src/lib/osler/pdf-chrome.ts, executed on
 * the event sequences below.
 */
const CLAIM = "runs: chromeReducer from src/lib/osler/pdf-chrome.ts, executed on the event sequences below";
void CLAIM;
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild",
  "src/lib/osler/pdf-chrome.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.pdf-chrome.cjs",
  "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const C = requireBundle("../out/.pdf-chrome.cjs");

const failures = [];
const ok = (value, label) => {
  if (!value) failures.push(`${label}: expected a truthy value, got ${JSON.stringify(value)}`);
};
const run = (events, from = C.initialChromeState) => events.reduce(C.chromeReducer, from);

// ── writing ─────────────────────────────────────────────────────────────────
let s = run([{ type: "stroke-start" }, { type: "stroke-move", travel: 3 }]);
ok(!s.hidden, "a tap or a dot does not hide the chrome");
s = run([{ type: "stroke-move", travel: C.CHROME_STROKE_TRAVEL_PX }], s);
ok(s.hidden, "a stroke that travels hides the chrome");
s = run([{ type: "stroke-end", now: 1000 }], s);
ok(s.revealAt === 1000 + C.CHROME_REVEAL_MS, "the two seconds run from the pen lifting");
s = run([{ type: "tick", now: 2999 }], s);
ok(s.hidden, "still hidden just before two idle seconds");
s = run([{ type: "tick", now: 3000 }], s);
ok(!s.hidden && s.revealAt === null, "back after two idle seconds");

// A pen resting mid-line: no reveal while it is down, however long.
s = run([
  { type: "stroke-start" },
  { type: "stroke-move", travel: 40 },
  { type: "tick", now: 60_000 },
]);
ok(s.hidden && s.revealAt === null, "a resting pen never gets the chrome back mid-line");
s = run([{ type: "stroke-end", now: 60_000 }, { type: "tick", now: 62_000 }], s);
ok(!s.hidden, "and it returns two seconds after that long stroke ends");

// Pauses between strokes shorter than the reveal never flicker: the next
// stroke cancels the countdown before it can fire.
s = run([
  { type: "stroke-start" },
  { type: "stroke-move", travel: 40 },
  { type: "stroke-end", now: 1000 },
  { type: "stroke-start" },
  { type: "tick", now: 5000 },
]);
ok(s.hidden, "writing again inside two seconds keeps the chrome away, no flicker");

// ── scrolling ───────────────────────────────────────────────────────────────
s = run([{ type: "scroll", delta: 10, now: 0 }, { type: "scroll", delta: 10, now: 50 }]);
ok(!s.hidden, "a small scroll adjustment does not hide the chrome");
s = run([{ type: "scroll", delta: 10, now: 100 }], s);
ok(s.hidden, "a scroll burst that travels hides it");
// Momentum: events keep arriving after the finger lifts; the reveal is
// timed from the last movement.
s = run(
  [
    { type: "scroll", delta: 30, now: 500 },
    { type: "scroll", delta: 12, now: 900 },
    { type: "scroll-end", now: 900 },
  ],
  s,
);
ok(s.revealAt === 900 + C.CHROME_REVEAL_MS, "momentum times the reveal from the last movement");
s = run([{ type: "tick", now: 2900 }], s);
ok(!s.hidden, "and it returns on that schedule");

// Travel does not accumulate across separate bursts.
s = run([
  { type: "scroll", delta: 20, now: 0 },
  { type: "scroll-end", now: 0 },
  { type: "scroll", delta: 20, now: 5000 },
]);
ok(!s.hidden, "two small scrolls minutes apart do not add up to a hide");

// Scrolling while a stroke is down (the other hand) cannot reveal either.
s = run([
  { type: "stroke-start" },
  { type: "stroke-move", travel: 40 },
  { type: "scroll", delta: 60, now: 100 },
  { type: "stroke-end", now: 200 },
]);
ok(s.hidden && s.revealAt === null, "stroke end during a scroll schedules no reveal");
s = run([{ type: "scroll-end", now: 300 }], s);
ok(s.revealAt === 300 + C.CHROME_REVEAL_MS, "the scroll ending schedules it instead");

// ── asking for it back, and holding it ──────────────────────────────────────
s = run([
  { type: "stroke-start" },
  { type: "stroke-move", travel: 40 },
  { type: "stroke-end", now: 0 },
  { type: "reveal" },
]);
ok(!s.hidden && s.revealAt === null, "a reading tap brings it back at once, no waiting");

s = run([
  { type: "hold", held: true },
  { type: "stroke-start" },
  { type: "stroke-move", travel: 80 },
  { type: "scroll", delta: 200, now: 0 },
]);
ok(!s.hidden, "an open panel holds the chrome against writing and scrolling");
s = run([{ type: "hold", held: false }, { type: "scroll", delta: 200, now: 1000 }], s);
ok(s.hidden, "once released, the next real scroll hides it again");

// Holding while hidden reveals immediately (search opened by keyboard).
s = run([
  { type: "scroll", delta: 100, now: 0 },
  { type: "scroll-end", now: 0 },
  { type: "hold", held: true },
]);
ok(!s.hidden && s.revealAt === null, "holding reveals a hidden chrome at once");

// No-op events return the same state, so the reader does not re-render on
// every pointer move or scroll tick while already hidden.
const hiddenState = run([
  { type: "stroke-start" },
  { type: "stroke-move", travel: 40 },
]);
ok(
  C.chromeReducer(hiddenState, { type: "stroke-move", travel: 90 }) === hiddenState,
  "stroke moves while hidden change nothing",
);
ok(
  C.chromeReducer(C.initialChromeState, { type: "tick", now: 9999 }) === C.initialChromeState,
  "a tick with nothing scheduled changes nothing",
);

if (failures.length) {
  console.error(`test-pdf-chrome: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-pdf-chrome: all checks passed");
