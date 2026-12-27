#!/usr/bin/env node
/**
 * PDF reader chrome visibility: `npm run test:pdf-chrome`.
 *
 * Hide while writing/scrolling, stay hidden until asked — one finger tap
 * or the corner eye (shown only while hidden) brings it back at once, and
 * nothing returns on a timer (Eyad, 2026-12-27). The failures are all in the edges: a tap
 * hiding it, a pen tap revealing it, a panel losing its bar, momentum
 * scroll revealing it on its own. The state machine is pure, so every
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
const hiddenByWriting = () =>
  run([{ type: "stroke-start" }, { type: "stroke-move", travel: 40 }, { type: "stroke-end" }]);

// ── writing hides, and nothing brings it back on its own ───────────────────
let s = run([{ type: "stroke-start" }, { type: "stroke-move", travel: 3 }]);
ok(!s.hidden, "a tap or a dot does not hide the chrome");
s = run([{ type: "stroke-move", travel: C.CHROME_STROKE_TRAVEL_PX }], s);
ok(s.hidden, "a stroke that travels hides the chrome");
s = run([{ type: "stroke-end" }], s);
ok(s.hidden, "the pen lifting does not bring it back — no idle timer");
ok(!("revealAt" in s), "the state carries no reveal countdown at all");
s = run(
  [{ type: "stroke-start" }, { type: "stroke-move", travel: 30 }, { type: "stroke-end" }],
  s,
);
ok(s.hidden, "writing again while hidden keeps it away, no flicker between strokes");

// A pen resting mid-line: still hidden, however long.
s = run([{ type: "stroke-start" }, { type: "stroke-move", travel: 40 }]);
ok(s.hidden && s.writing, "a resting pen keeps the chrome away mid-line");

// ── a finger tap asks for it back; a pen tap never does ────────────────────
// (The reader only turns a touch tap into finger-tap; a pen tap is a
// stroke-start/stroke-end pair, which the cases above pin as no reveal.)
s = run([{ type: "finger-tap" }], hiddenByWriting());
ok(!s.hidden, "one finger tap brings the chrome back at once");
s = run([{ type: "stroke-start" }, { type: "stroke-move", travel: 40 }]);
s = run([{ type: "finger-tap" }], s);
ok(s.hidden, "a finger tap while the pen is down (a palm) does not reveal");
s = run([{ type: "stroke-end" }, { type: "finger-tap" }], s);
ok(!s.hidden, "the same finger tap after the pen lifts reveals");

// ── the corner eye: only there while hidden, and it only shows ────────────
s = run([{ type: "corner-button" }], hiddenByWriting());
ok(!s.hidden, "the corner eye shows hidden chrome");
ok(
  C.chromeReducer(s, { type: "corner-button" }) === s,
  "the corner eye never hides shown chrome — it is not on screen then",
);
s = run([{ type: "hold", held: true }, { type: "corner-button" }], hiddenByWriting());
ok(!s.hidden, "the corner eye cannot hide chrome a panel is holding");

// ── scrolling hides, and momentum ending reveals nothing ───────────────────
s = run([{ type: "scroll", delta: 10, now: 0 }, { type: "scroll", delta: 10, now: 50 }]);
ok(!s.hidden, "a small scroll adjustment does not hide the chrome");
s = run([{ type: "scroll", delta: 10, now: 100 }], s);
ok(s.hidden, "a scroll burst that travels hides it");
s = run(
  [
    { type: "scroll", delta: 30, now: 500 },
    { type: "scroll", delta: 12, now: 900 },
    { type: "scroll-end" },
  ],
  s,
);
ok(s.hidden, "momentum ending does not bring it back on its own");
s = run([{ type: "finger-tap" }], s);
ok(!s.hidden, "a finger tap after scrolling brings it back");

// Travel does not accumulate across separate bursts.
s = run([
  { type: "scroll", delta: 20, now: 0 },
  { type: "scroll-end" },
  { type: "scroll", delta: 20, now: 5000 },
]);
ok(!s.hidden, "two small scrolls minutes apart do not add up to a hide");

// ── holding ────────────────────────────────────────────────────────────────
s = run([
  { type: "hold", held: true },
  { type: "stroke-start" },
  { type: "stroke-move", travel: 80 },
  { type: "scroll", delta: 200, now: 0 },
]);
ok(!s.hidden, "an open panel holds the chrome against writing and scrolling");
s = run([{ type: "hold", held: false }, { type: "scroll", delta: 200, now: 1000 }], s);
ok(s.hidden, "once released, the next real scroll hides it again");
s = run([
  { type: "scroll", delta: 100, now: 0 },
  { type: "scroll-end" },
  { type: "hold", held: true },
]);
ok(!s.hidden, "holding reveals a hidden chrome at once (search by keyboard)");

// Mouse edge arrival still asks it back.
s = run([{ type: "reveal" }], hiddenByWriting());
ok(!s.hidden, "a mouse edge arrival brings it back at once");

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
  C.chromeReducer(C.initialChromeState, { type: "finger-tap" }) === C.initialChromeState,
  "a finger tap with the chrome already shown changes nothing",
);

if (failures.length) {
  console.error(`test-pdf-chrome: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-pdf-chrome: all checks passed");
