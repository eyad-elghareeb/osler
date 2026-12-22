#!/usr/bin/env node
/**
 * The voice budget arithmetic, against the numbers the instance actually ships.
 *
 * The admin screen turns caps into stations. That arithmetic decides whether an
 * admin sees "four stations a day" or "no station fits", so it is checked here
 * rather than trusted on screen: a wrong division is a config the owner reads
 * as generous and the route refuses.
 */
import assert from "node:assert/strict";
import { formatUsd, voiceBudgetSentence, voiceBudgetView } from "../src/lib/osler/voice-budget.ts";

// The shipped defaults: Gemini 4 Live at $0.023/min, a 600s ceiling, 60
// minutes and $1.00 a day per student, $10 a day for the instance.
const shipped = voiceBudgetView({
  priceMicrosPerMin: 23_000,
  catalogPriceMicrosPerMin: 23_000,
  maxSecondsPerSession: 600,
  minutesPerDayPerStudent: 60,
  usdPerDayPerStudent: 1,
  usdPerDay: 10,
});

assert.equal(shipped.stationMinutes, 10, "a 600-second ceiling is a ten-minute station");
assert.ok(Math.abs(shipped.stationCostUsd - 0.23) < 1e-9, "ten minutes at $0.023/min is $0.23");
assert.equal(shipped.stationsByMinutes, 6, "60 minutes is six stations");
assert.equal(shipped.stationsByStudentMoney, 4, "$1.00 at $0.23 is four stations");
assert.equal(shipped.stationsByInstanceMoney, 43, "$10 at $0.23 is forty-three stations");
assert.equal(shipped.bindsFirst, "student_money", "the per-student budget binds before the minute cap");
assert.equal(shipped.allowedStations, 4);
assert.equal(shipped.cannotStart, false);
assert.equal(shipped.rateOverridden, false);
assert.deepEqual(voiceBudgetSentence(shipped), { kind: "stations", count: 4, bindsFirst: "student_money" }, "the sentence descriptor names the count and the binding ceiling; the screen translates it");

// The trap: GPT-Live's model selected, Gemini's rate left in the field. The
// arithmetic must report the override, not silently meter at the old price.
const drifted = voiceBudgetView({
  priceMicrosPerMin: 23_000,
  catalogPriceMicrosPerMin: 50_000,
  maxSecondsPerSession: 600,
  minutesPerDayPerStudent: 60,
  usdPerDayPerStudent: 1,
  usdPerDay: 10,
});
assert.equal(drifted.rateOverridden, true, "a rate that is not the catalog's is an override");
assert.ok(Math.abs(drifted.stationCostUsd - 0.23) < 1e-9, "the metered number is the one in the field");
assert.ok(Math.abs((drifted.catalogStationCostUsd ?? 0) - 0.5) < 1e-9, "the catalog number is the model's real rate");
assert.equal(drifted.stationsByStudentMoney, 4, "at the drifted rate a student sees four stations");
assert.equal(
  voiceBudgetView({
    priceMicrosPerMin: 50_000,
    catalogPriceMicrosPerMin: 50_000,
    maxSecondsPerSession: 600,
    minutesPerDayPerStudent: 60,
    usdPerDayPerStudent: 1,
    usdPerDay: 10,
  }).stationsByStudentMoney,
  2,
  "at the real rate the same dollar buys two",
);

// A ceiling the money cannot pay for: the state the route refuses every session
// in, and the one the screen must shout about.
const tooLong = voiceBudgetView({
  priceMicrosPerMin: 50_000,
  catalogPriceMicrosPerMin: 50_000,
  maxSecondsPerSession: 1_800,
  minutesPerDayPerStudent: 60,
  usdPerDayPerStudent: 1,
  usdPerDay: 10,
});
assert.equal(tooLong.cannotStart, true, "a $1.50 station under a $1.00 budget cannot start");
assert.deepEqual(voiceBudgetSentence(tooLong), { kind: "cannotStart" });

// No ceilings at all is a real configuration, and it says so rather than
// claiming zero stations.
const open = voiceBudgetView({
  priceMicrosPerMin: 23_000,
  catalogPriceMicrosPerMin: 23_000,
  maxSecondsPerSession: 600,
  minutesPerDayPerStudent: null,
  usdPerDayPerStudent: null,
  usdPerDay: null,
});
assert.equal(open.allowedStations, null);
assert.equal(open.bindsFirst, "none");
assert.deepEqual(voiceBudgetSentence(open), { kind: "noCeiling" });

// A minute cap that binds before the money: the sentence names the right one.
const minutesFirst = voiceBudgetView({
  priceMicrosPerMin: 23_000,
  catalogPriceMicrosPerMin: 23_000,
  maxSecondsPerSession: 600,
  minutesPerDayPerStudent: 20,
  usdPerDayPerStudent: 5,
  usdPerDay: 50,
});
assert.equal(minutesFirst.bindsFirst, "minutes");
assert.equal(minutesFirst.allowedStations, 2);
assert.deepEqual(voiceBudgetSentence(minutesFirst), { kind: "stations", count: 2, bindsFirst: "minutes" });

assert.equal(formatUsd(0.23), "$0.23");
assert.equal(formatUsd(1), "$1.00");

console.log("ok: voice budget arithmetic matches the shipped numbers, the drifted rate and the refusal state");
