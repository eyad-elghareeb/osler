#!/usr/bin/env node
/**
 * Pomodoro plugin timer logic - `npm run test:pomodoro`.
 *
 * CLAIM: runs: the bundled pomodoro.ts settings, remaining-time, phase-order
 * and settle functions return the values asserted below for the given inputs.
 */
const CLAIM = "runs: the bundled pomodoro.ts settings, remaining-time, phase-order and settle functions for the inputs asserted below";
import { runNpx } from "../../../scripts/lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.pomodoro.cjs";
runNpx([
  "esbuild", "plugins/pomodoro/src/pomodoro.ts", "--bundle", "--platform=node",
  "--format=cjs", `--outfile=${OUT}`, "--log-level=error",
]);
const P = createRequire(import.meta.url)(`../../../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  if (actual !== expected) failures.push(`${label}: expected ${expected}, got ${actual}`);
};

const settings = P.pomodoroSettings({});
eq(settings.focusMinutes, 25, "default focus");
eq(P.pomodoroSettings({ focusMinutes: 9999 }).focusMinutes, 180, "focus clamped");
eq(P.pomodoroSettings({ focusMinutes: "x" }).focusMinutes, 25, "garbage falls back");
eq(P.pomodoroSettings({ notify: false }).notify, false, "notify off respected");
eq(P.pomodoroSettings({ focusMinutes: null }).focusMinutes, 25, "null focus falls back, not 1 minute");
eq(P.pomodoroSettings({ focusMinutes: "" }).focusMinutes, 25, "empty focus falls back");
eq(P.pomodoroSettings({ cyclesBeforeLong: 0.4 }).cyclesBeforeLong, 1, "fractional cycles clamp to 1");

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
eq(ancient.state.phase, "focus", "ancient state resets to focus");
eq(ancient.state.remainingMs, 25 * 60_000, "ancient state is not stranded at 00:00");

eq(P.formatClock(25 * 60_000), "25:00", "clock format");
eq(P.formatClock(61_500), "01:02", "clock rounds up");
eq(P.formatClock(0), "00:00", "clock zero");

// Settings changed in Settings apply to the live timer, not only the
// next phase: an untouched idle timer takes the new full duration, a
// paused/running timer keeps its elapsed fraction, and the cycle count
// is clamped into the new set size.
const longer = P.pomodoroSettings({ focusMinutes: 50, cyclesBeforeLong: 2 });
eq(P.reconcileSettings(P.idleState(settings), settings, longer, t0).remainingMs, 50 * 60_000, "idle timer takes new duration");
const halfPaused = P.pause(P.start(P.idleState(settings), t0), t0 + 12.5 * 60_000);
eq(P.reconcileSettings(halfPaused, settings, longer, t0).remainingMs, 25 * 60_000, "paused timer keeps elapsed fraction");
const running = P.start(P.idleState(settings), t0);
eq(P.remainingAt(P.reconcileSettings(running, settings, longer, t0 + 12.5 * 60_000), t0 + 12.5 * 60_000), 25 * 60_000, "running timer keeps elapsed fraction");
eq(P.reconcileSettings({ ...P.idleState(settings), cycle: 9 }, settings, longer, t0).cycle, 2, "cycle clamped to new set");

// Persisted state is device-local input, not trusted shape: NaN,
// negative and absurd values must not strand the widget.
const dirty = P.sanitizeState({ phase: "focus", cycle: -3, running: true, endsAt: Number.NaN, remainingMs: -50 }, settings, t0);
eq(dirty.cycle, 0, "negative cycle sanitized");
eq(dirty.running, false, "running without a finite end pauses");
eq(dirty.remainingMs, 25 * 60_000, "negative remaining resets to the phase");
eq(P.sanitizeState({ phase: "break", cycle: 1, running: false, endsAt: null, remainingMs: 999 * 60_000 }, settings, t0).remainingMs, 5 * 60_000, "remaining capped at phase duration");

// Dragging the pill must not read as a click: movement under the slop
// is a tap, beyond it is a drag (the click after pointerup is eaten).
eq(P.isDragDistance(100, 100, 103, 104), false, "small movement is a tap");
eq(P.isDragDistance(100, 100, 120, 100), true, "real movement is a drag");

if (failures.length) {
  console.error(`FAIL - ${failures.length} pomodoro problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - pomodoro: clock-derived remaining, phase order, asleep settle, clamps");
