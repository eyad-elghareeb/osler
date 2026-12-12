#!/usr/bin/env node
/**
 * Ink geometry: `npm run test:ink-geometry`.
 *
 * The eraser, the lasso and the ruler each fail quietly when this is wrong:
 * a stroke that cannot be erased looks like a tool that does nothing, a lasso
 * that misses a stroke leaves the student selecting twice, and a ruler that
 * snaps when it should not makes a ruled line impossible to draw. None of it
 * needs a browser, so none of it waits for one.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild",
  "src/lib/osler/ink-geometry.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.ink-geometry.cjs",
  "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const G = requireBundle("../out/.ink-geometry.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => {
  if (!value) failures.push(`${label}: expected a truthy value, got ${JSON.stringify(value)}`);
};
const near = (actual, expected, label, slack = 0.01) => {
  if (Math.abs(actual - expected) > slack) failures.push(`${label}: expected ~${expected}, got ${actual}`);
};

// A straight stroke along y = 100, from x = 0 to x = 200.
const line = { points: [0, 100, 200, 100] };

// ── distance ────────────────────────────────────────────────────────────────
near(G.distanceToSegment({ x: 100, y: 90 }, { x: 0, y: 100 }, { x: 200, y: 100 }), 10, "distance to a segment");
near(G.distanceToSegment({ x: 210, y: 100 }, { x: 0, y: 100 }, { x: 200, y: 100 }), 10, "distance past the end is measured from the end");
near(G.distanceToSegment({ x: 5, y: 5 }, { x: 5, y: 5 }, { x: 5, y: 5 }), 0, "a zero-length segment is a point");
near(G.distanceToStroke(line, { x: 100, y: 103 }), 3, "distance to a stroke");
eq(G.distanceToStroke({ points: [] }, { x: 0, y: 0 }), null === null ? Infinity : Infinity, "an empty stroke is never near");
near(G.distanceToStroke({ points: [10, 10] }, { x: 13, y: 14 }), 5, "a tap is a dot, and still erasable");

// ── eraser ──────────────────────────────────────────────────────────────────
const strokes = [
  { points: [0, 100, 200, 100] },
  { points: [0, 200, 200, 200] },
];
eq(G.strokeUnder(strokes, { x: 100, y: 102 }, 4), 0, "the eraser finds the stroke under it");
eq(G.strokeUnder(strokes, { x: 100, y: 150 }, 4), -1, "nothing under the eraser means nothing erased");
eq(G.strokeUnder(strokes, { x: 100, y: 196 }, 6), 1, "the second stroke is erasable too");
eq(G.strokeUnder(strokes, { x: 100, y: 102 }, 1), -1, "a reach smaller than the gap misses");
eq(
  G.strokeUnder([{ points: [0, 100, 200, 100] }, { points: [0, 101, 200, 101] }], { x: 100, y: 100.4 }, 5),
  0,
  "of two strokes under the eraser, the nearer one goes",
);

// ── lasso ───────────────────────────────────────────────────────────────────
const square = [
  { x: 0, y: 0 },
  { x: 100, y: 0 },
  { x: 100, y: 100 },
  { x: 0, y: 100 },
];
ok(G.pointInPolygon(square, { x: 50, y: 50 }), "a point inside the loop is inside");
ok(!G.pointInPolygon(square, { x: 150, y: 50 }), "a point outside the loop is outside");
ok(!G.pointInPolygon(square, { x: 100, y: 50 }), "the edge is not inside");
ok(!G.pointInPolygon([{ x: 0, y: 0 }], { x: 0, y: 0 }), "a loop of two points catches nothing");
eq(G.strokesInPolygon([{ points: [10, 10, 90, 90] }, { points: [200, 200, 300, 300] }], square), [0], "the lasso takes only what it looped");
eq(G.strokesInPolygon([{ points: [10, 10, 90, 90] }, { points: [50, 50, 60, 60] }], square), [0, 1], "every stroke inside comes along");
const simplified = G.simplifyPolygon(
  [
    { x: 0, y: 0 },
    { x: 50, y: 0.1 },
    { x: 100, y: 0 },
    { x: 100, y: 100 },
    { x: 0, y: 100 },
  ],
  1,
);
eq(simplified.length, 4, "a nearly straight lasso edge is simplified away");
ok(G.pointInPolygon(simplified, { x: 50, y: 50 }), "simplifying does not change what the loop catches");

// ── ruler ───────────────────────────────────────────────────────────────────
const start = { x: 100, y: 100 };
eq(G.constrainToLine(start, { x: 200, y: 103 }), { x: 200, y: 100 }, "a nearly horizontal drag rules horizontal");
eq(G.constrainToLine(start, { x: 103, y: 200 }), { x: 100, y: 200 }, "a nearly vertical drag rules vertical");
const diagonal = G.constrainToLine(start, { x: 200, y: 197 });
near(diagonal.x, 200, "a 45 degree drag keeps its length in x", 2);
near(diagonal.y, 200, "a 45 degree drag keeps its length in y", 2);
eq(G.constrainToLine(start, { x: 200, y: 140 }), { x: 200, y: 140 }, "a drag well off the snaps is left alone");
eq(G.constrainToLine(start, { x: 100, y: 100 }), { x: 100, y: 100 }, "a drag that went nowhere stays nowhere");
eq(G.constrainToLine(start, { x: 200, y: 140 }, false), { x: 200, y: 140 }, "snapping can be turned off");

// ── pressure ────────────────────────────────────────────────────────────────
near(G.widthForPressure(0.5, 2), 2 * (0.35 + (1.6 - 0.35) * 0.5), "half pressure is half way between the bounds");
ok(G.widthForPressure(0, 2) > 0, "no pressure still leaves a visible line");
ok(G.widthForPressure(1, 2) > G.widthForPressure(0, 2), "more pressure is a wider line");
near(G.widthForPressure(Number.NaN, 2), G.widthForPressure(0.5, 2), "a device with no pressure behaves as half");

// ── outline ─────────────────────────────────────────────────────────────────
const outline = G.strokeOutline(
  [{ x: 0, y: 0 }, { x: 100, y: 0 }],
  [0.5, 0.5],
  10,
);
eq(outline.length, 4, "a two point stroke outlines to four corners");
ok(outline.some((point) => point.y < -1), "the outline has a side above the stroke");
ok(outline.some((point) => point.y > 1), "and a side below it");
const tapered = G.strokeOutline(
  [{ x: 0, y: 0 }, { x: 100, y: 0 }],
  [0.1, 0.9],
  10,
);
const halfWidths = tapered.map((point) => Math.abs(point.y));
ok(
  Math.max(...halfWidths) > 2 * Math.min(...halfWidths),
  "more pressure draws a visibly wider stroke at that sample",
);
eq(G.strokeOutline([{ x: 5, y: 5 }], [0.5], 10).length, 4, "a tap outlines to a dot");
eq(G.strokeOutline([], [], 10), [], "an empty stroke has no outline");

// ── chisel nib ──────────────────────────────────────────────────────────────
const NIB = Math.PI / 4;
// pulling along the nib's own angle: the edge travels with the hand, so the
// stroke comes out a hairline
const alongNib = G.strokeOutline(
  [{ x: 0, y: 0 }, { x: 100, y: 100 }],
  [0.5, 0.5],
  10,
  1,
  1,
  1,
  true,
  NIB,
);
const offLine = Math.max(...alongNib.map((point) => Math.abs(point.y - point.x) / Math.SQRT2));
ok(offLine < 0.001, "pulling along the chisel's angle draws a hairline");
// pulling across it: the full width of the edge shows
const acrossNib = G.strokeOutline(
  [{ x: 0, y: 0 }, { x: 100, y: -100 }],
  [0.5, 0.5],
  10,
  1,
  1,
  1,
  true,
  NIB,
);
const acrossOff = Math.max(...acrossNib.map((point) => Math.abs(point.y + point.x) / Math.SQRT2));
near(acrossOff, 5, "pulling across the chisel's angle shows the whole nib", 0.01);
ok(
  acrossOff > offLine + 4,
  "the same nib draws thick one way and thin the other",
);

// ── width from the hand's speed ────────────────────────────────────────────
// A finger, a trackpad and a mouse have no pressure sensor, so the width comes
// from velocity. These pin the two halves of it down: the width a travel
// distance implies, and the easing that keeps it from jittering.
const PEN_NIB = 700 * (2 / 612);
eq(G.pressureForTravel(0, PEN_NIB), 1, "a hand that has not moved draws at full width");
eq(G.pressureForTravel(G.NIB_WIDTHS_PER_FRAME * PEN_NIB, PEN_NIB), 0, "twelve nib widths in a frame is the finest line");
eq(G.pressureForTravel(1e6, PEN_NIB), 0, "a travel past the range is still inside 0–1");
ok(
  G.pressureForTravel(4, PEN_NIB) > G.pressureForTravel(20, PEN_NIB),
  "more travel in the same frame means a thinner line",
);
ok(
  G.pressureForTravel(20, PEN_NIB * 4) > G.pressureForTravel(20, PEN_NIB),
  "a broad nib has to be moved faster before it thins",
);

// The same hand, once creeping and once flicked, on a 2 pt pen.
const draw = (pxPerSecond, milliseconds, msPerSample = 8) => {
  let state = G.beginVelocity(0, 0, 0);
  const perSample = (pxPerSecond / 1000) * msPerSample;
  const samples = Math.round(milliseconds / msPerSample);
  for (let i = 1; i <= samples; i += 1) {
    state = G.velocityPressure(state, perSample * i, 0, i * msPerSample, PEN_NIB);
  }
  return state.pressure;
};
const creeping = draw(80, 1000);
const writing = draw(300, 1000);
const quick = draw(700, 1000);
const flicked = draw(2000, 200);
ok(
  creeping > writing && writing > quick && quick > flicked,
  `faster hands draw thinner (${creeping.toFixed(2)} > ${writing.toFixed(2)} > ${quick.toFixed(2)} > ${flicked.toFixed(2)})`,
);
ok(creeping > 0.9, `a slow stroke draws broad (${creeping.toFixed(3)})`);
ok(writing > 0.75, `ordinary writing keeps most of its width (${writing.toFixed(3)})`);
ok(flicked < 0.1, `a flick thins out (${flicked.toFixed(3)})`);
ok(creeping <= 1 && flicked >= 0, "simulated pressure stays inside 0–1");
// A stroke that stops moving thickens, which is what a pen resting on paper does.
const stopped = G.velocityPressure({ pressure: flicked, x: 0, y: 0, time: 0 }, 0, 0, 16, PEN_NIB);
ok(stopped.pressure > flicked, "stopping the hand thickens the line");
// A sample that arrives in the same millisecond must not divide by zero.
ok(Number.isFinite(G.velocityPressure(G.beginVelocity(0, 0, 5), 3, 4, 5, PEN_NIB).pressure), "two samples in the same millisecond still give a width");
// The same speed at three sample rates: the width must not depend on how often
// the device reports, only on the hand.
const atRate = (msPerSample) => {
  let state = G.beginVelocity(0, 0, 0);
  const perSample = (400 / 1000) * msPerSample;
  for (let i = 1; i <= Math.round(400 / msPerSample); i += 1) {
    state = G.velocityPressure(state, perSample * i, 0, i * msPerSample, PEN_NIB);
  }
  return state.pressure;
};
near(atRate(8), atRate(4), "the same hand at 125 Hz and 250 Hz draws the same width", 0.01);
near(atRate(16), atRate(4), "the same hand at 60 Hz draws the same width too", 0.02);

// ── bounds ──────────────────────────────────────────────────────────────────
eq(G.strokeBounds({ points: [10, 20, 30, 60, 5, 40] }), { x: 5, y: 20, width: 25, height: 40 }, "the bounding box of a stroke");
eq(G.strokeBounds({ points: [] }), { x: 0, y: 0, width: 0, height: 0 }, "an empty stroke has an empty box");

if (failures.length) {
  console.error(`test-ink-geometry: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-ink-geometry: all checks passed");
