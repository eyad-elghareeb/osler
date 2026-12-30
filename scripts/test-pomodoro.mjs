#!/usr/bin/env node
/**
 * Pomodoro plugin timer logic - `npm run test:pomodoro`.
 *
 * CLAIM: runs: the bundled pomodoro.ts settings, remaining-time, phase-order
 * and settle functions return the values asserted below for the given inputs.
 */
const CLAIM = "runs: the bundled pomodoro.ts settings, remaining-time, phase-order and settle functions for the inputs asserted below";
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.pomodoro.cjs";
runNpx([
  "esbuild", "src/lib/osler/plugins/pomodoro.ts", "--bundle", "--platform=node",
  "--format=cjs", `--outfile=${OUT}`, "--log-level=error",
]);
const P = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  if (actual !== expected) failures.push(`${label}: expected ${expected}, got ${actual}`);
};

const settings = P.pomodoroSettings({});
eq(settings.focusMinutes, 25, "default focus");
eq(P.pomodoroSettings({ focusMinutes: 9999 }).focusMinutes, 180, "focus clamped");
eq(P.pomodoroSettings({ focusMinutes: "x" }).focusMinutes, 25, "garbage falls back");
eq(P.pomodoroSettings({ notify: false }).notify, false, "notify off respected");

const t0 = 1_000_000;
let s = P.idleState(settings);
eq(P.remainingAt(s, t0), 25 * 60_000, "idle remaining is the full phase");
s = P.start(s, t0);
eq(P.remainingAt(s, t0 + 60_000), 24 * 60_000, "running remaining derives from the clock");
s = P.pause(s, t0 + 60_000);
eq(P.remainingAt(s, t0 + 999_000), 24 * 60_000, "paused remaining freezes");
s = P.start(s, t0 + 999_000);
eq(s.endsAt, t0 + 999_000 + 24 * 60_000, "resume re-anchors endsAt");

// Phase order: focus -> break -> focus ... -> longBreak -> focus (cycle resets).
let cur = P.idleState(settings);
const order = [];
for (let i = 0; i < 9; i += 1) {
  order.push(cur.phase);
  cur = P.advance(cur, settings, t0);
}
eq(order.join(","), "focus,break,focus,break,focus,break,focus,longBreak,focus", "phase order");
eq(cur.phase, "break", "focus after the long break is followed by a short break");
eq(cur.cycle, 1, "cycle restarted counting after the long break");

// Settle: a tab asleep through focus+break lands in the next focus.
let asleep = P.start(P.idleState(settings), t0);
const settled = P.settle(asleep, settings, t0 + 31 * 60_000);
eq(settled.completed, 2, "two phases ended while asleep");
eq(settled.state.phase, "focus", "lands in the next focus");
eq(P.remainingAt(settled.state, t0 + 31 * 60_000), 24 * 60_000, "anchored to phase ends, not wake time");

// Settle never spins on an ancient persisted state.
const ancient = P.settle(P.start(P.idleState(settings), 0), settings, 365 * 24 * 3600_000);
eq(ancient.state.running, false, "ancient state pauses instead of spinning");

eq(P.formatClock(25 * 60_000), "25:00", "clock format");
eq(P.formatClock(61_500), "01:02", "clock rounds up");
eq(P.formatClock(0), "00:00", "clock zero");

if (failures.length) {
  console.error(`FAIL - ${failures.length} pomodoro problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - pomodoro: clock-derived remaining, phase order, asleep settle, clamps");
