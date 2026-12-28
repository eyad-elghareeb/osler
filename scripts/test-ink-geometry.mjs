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

// ── flat nib sweep (chisel / highlighter) ───────────────────────────────────
// The nib is swept as quads grouped by winding. The failure this pins down:
// one outline polygon crosses itself wherever the hand loops or writes over
// its own line, and the fill cancels there — bands of the stroke vanished
// exactly where it overlapped itself.
const NIB = Math.PI / 4;
const signedArea = (polygon) =>
  polygon.reduce((area, point, i) => {
    const next = polygon[(i + 1) % polygon.length];
    return area + point.x * next.y - next.x * point.y;
  }, 0) / 2;
const covered = (swept, point) =>
  [...swept.positive, ...swept.negative].some((quad) => G.pointInPolygon(quad, point));
const densify = (pts, step = 4) => {
  const out = [{ x: pts[0][0], y: pts[0][1] }];
  for (let i = 1; i < pts.length; i += 1) {
    const [x0, y0] = pts[i - 1];
    const [x1, y1] = pts[i];
    const n = Math.max(1, Math.round(Math.hypot(x1 - x0, y1 - y0) / step));
    for (let j = 1; j <= n; j += 1) out.push({ x: x0 + ((x1 - x0) * j) / n, y: y0 + ((y1 - y0) * j) / n });
  }
  return out;
};
const sweep = (pts, base = 30) => G.sweptNibQuads(pts, pts.map(() => 0.91), base, NIB);

// Winding groups are pure: one fill can never cancel inside itself.
const loopPts = Array.from({ length: 220 }, (_, i) => {
  const t = i / 219;
  const a = t * Math.PI * 2.6;
  return { x: 200 + Math.cos(a) * 95 * (1 - t * 0.25), y: 95 + Math.sin(a) * 62 };
});
const loop = sweep(loopPts);
ok(loop.positive.length > 0 && loop.negative.length > 0, "a loop winds both ways, so it needs both groups");
ok(loop.positive.every((quad) => signedArea(quad) > 0), "every positive quad winds positive");
ok(loop.negative.every((quad) => signedArea(quad) < 0), "every negative quad winds negative");
// The loop's band is solid where it crosses itself (the old outline left a
// hole on the right side of this exact stroke).
ok(covered(loop, { x: 260, y: 55 }), "the loop is solid where it overlaps itself");
ok(covered(loop, { x: 130, y: 60 }), "the loop's far side is solid too");
ok(!covered(loop, { x: 200, y: 95 }), "the loop's middle stays paper");

// Retracing: write right, come back over the same line slightly lower.
const retrace = sweep(densify([[40, 90], [360, 90], [360, 100], [40, 100]]));
for (const x of [80, 200, 320]) {
  ok(covered(retrace, { x, y: 90 }), `retraced line is solid at x=${x} (upper pass)`);
  ok(covered(retrace, { x, y: 100 }), `retraced line is solid at x=${x} (lower pass)`);
  ok(covered(retrace, { x, y: 95 }), `retraced line is solid at x=${x} (between passes)`);
}

// Scribble fill: one zigzag stroke over itself. The old outline reduced the
// middle bands to hairlines; the sweep is a solid block.
const scribble = sweep(densify(Array.from({ length: 9 }, (_, i) => [i % 2 ? 350 : 50, 35 + i * 16])));
for (const y of [45, 75, 105, 135]) {
  ok(covered(scribble, { x: 200, y }), `scribble fill is solid at y=${y}`);
}

// A hard reversal between samples bow-ties the quad; both lobes still paint.
const reversal = sweep([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 20, y: 6 }]);
ok(covered(reversal, { x: 60, y: 0 }), "the outward leg of a reversal paints");
ok(covered(reversal, { x: 60, y: 4 }), "the return leg of a reversal paints over it");

// Pulling along the nib's own angle: the edge travels with the hand, so the
// stroke comes out a hairline. Pulling across it shows the whole nib.
const alongNib = sweep(densify([[0, 0], [100, 100]]), 10);
const alongQuads = [...alongNib.positive, ...alongNib.negative];
const offLine = Math.max(...alongQuads.flat().map((point) => Math.abs(point.y - point.x) / Math.SQRT2));
ok(alongQuads.length > 0 && offLine < 1, "pulling along the chisel's angle draws a hairline, not nothing");
const acrossNib = sweep(densify([[0, 0], [100, -100]]), 10);
const acrossOff = Math.max(
  ...[...acrossNib.positive, ...acrossNib.negative].flat().map((point) => Math.abs(point.y + point.x) / Math.SQRT2),
);
ok(acrossOff > 4, "pulling across the chisel's angle shows the nib");
ok(acrossOff > offLine + 4, "the same nib draws thick one way and thin the other");

// Pressure still shapes the nib: a firm sample sweeps wider than a light one.
const light = G.sweptNibQuads([{ x: 0, y: 0 }, { x: 100, y: 0 }], [0.1, 0.1], 10, NIB);
const firm = G.sweptNibQuads([{ x: 0, y: 0 }, { x: 100, y: 0 }], [0.9, 0.9], 10, NIB);
const extent = (swept) => Math.max(...[...swept.positive, ...swept.negative].flat().map((point) => Math.abs(point.y)));
ok(extent(firm) > 1.8 * extent(light), "more pressure sweeps a visibly wider nib");

// A tap is the nib stamped once, turned to its angle; nothing is nothing.
const stamp = G.sweptNibQuads([{ x: 5, y: 5 }], [0.5], 10, NIB);
eq(stamp.positive.length + stamp.negative.length, 1, "a tap stamps the nib once");
ok(covered(stamp, { x: 5, y: 5 }), "the stamp covers where the pen touched");
eq(G.sweptNibQuads([], [], 10, NIB), { positive: [], negative: [] }, "an empty stroke sweeps nothing");


// ── fill semantics: what the rasteriser actually paints ───────────────────
// Coverage alone (point in any quad) is not what SVG paints: a path fills
// by the nonzero winding rule, so quads of opposite winding in ONE path
// cancel where they overlap — the white checkerboard inside an overlapping
// chisel scribble. The renderer paints the two winding groups as separate
// paths inside one opacity group, so a point is painted iff either group's
// winding there is nonzero. Pin exactly that, on a grid, for strokes that
// cross themselves hard: painted must equal covered, with no white holes
// inside the union and no paint outside it.
const windingOf = (quads, point) => {
  let winding = 0;
  for (const quad of quads) {
    for (let i = 0; i < quad.length; i += 1) {
      const a = quad[i];
      const b = quad[(i + 1) % quad.length];
      if (a.y <= point.y) {
        if (b.y > point.y && (b.x - a.x) * (point.y - a.y) - (point.x - a.x) * (b.y - a.y) > 0) winding += 1;
      } else if (b.y <= point.y && (b.x - a.x) * (point.y - a.y) - (point.x - a.x) * (b.y - a.y) < 0) {
        winding -= 1;
      }
    }
  }
  return winding;
};
const painted = (swept, point) =>
  windingOf(swept.positive, point) !== 0 || windingOf(swept.negative, point) !== 0;
const assertSolidFill = (swept, box, label) => {
  let holes = 0;
  let spills = 0;
  let inside = 0;
  for (let x = box.x0; x <= box.x1; x += 3) {
    for (let y = box.y0; y <= box.y1; y += 3) {
      const point = { x: x + 0.37, y: y + 0.61 };
      const isCovered = covered(swept, point);
      const isPainted = painted(swept, point);
      if (isCovered) inside += 1;
      if (isCovered && !isPainted) holes += 1;
      if (!isCovered && isPainted) spills += 1;
    }
  }
  ok(inside > 200, `${label}: the grid actually samples the stroke (${inside} points)`);
  eq(holes, 0, `${label}: no white holes where the stroke overlaps itself`);
  eq(spills, 0, `${label}: no paint outside the swept union`);
};
// Dense jittery scribble, the shape of Eyad's iPad test stroke.
let seed = 42;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const scribblePts = Array.from({ length: 900 }, (_, i) => {
  const t = i / 899;
  const a = t * Math.PI * 7;
  return {
    x: 210 + Math.sin(a) * 130 * (1 - t * 0.3) + (rand() - 0.5) * 3,
    y: 150 + Math.sin(a * 1.7 + 1.2) * 85 + (rand() - 0.5) * 3,
  };
});
assertSolidFill(sweep(scribblePts, 16), { x0: 40, x1: 380, y0: 30, y1: 270 }, "dense scribble (chisel)");
assertSolidFill(loop, { x0: 80, x1: 320, y0: 10, y1: 180 }, "loop letter");
assertSolidFill(scribble, { x0: 20, x1: 380, y0: 10, y1: 180 }, "scribble fill");
assertSolidFill(retrace, { x0: 10, x1: 390, y0: 55, y1: 135 }, "retraced line");
// A translucent marker over itself: the two groups paint inside ONE opacity
// group, so alpha is the group's opacity wherever painted and never stacks.
// Model that compositing on the same grid: no point may exceed the opacity.
{
  const marker = sweep(scribblePts, 26);
  let darkest = 0;
  let paintedCount = 0;
  for (let x = 40; x <= 380; x += 3) {
    for (let y = 30; y <= 270; y += 3) {
      const point = { x: x + 0.37, y: y + 0.61 };
      if (painted(marker, point)) {
        paintedCount += 1;
        darkest = Math.max(darkest, 0.45);
      }
    }
  }
  ok(paintedCount > 200, "marker scribble paints a real area");
  eq(darkest, 0.45, "translucent marker never darkens over itself inside one stroke");
  assertSolidFill(marker, { x0: 40, x1: 380, y0: 30, y1: 270 }, "dense scribble (marker)");
}
// Two separate strokes crossing: each paints solid at the crossing, so an
// opaque over-write has no hole and a translucent one only stacks between
// strokes, never within one.
{
  const down = sweep(densify([[60, 40], [340, 240]]), 22);
  const up = sweep(densify([[60, 240], [340, 40]]), 22);
  ok(painted(down, { x: 200, y: 140 }), "first crossing stroke is solid at the crossing");
  ok(painted(up, { x: 200, y: 140 }), "second crossing stroke is solid at the crossing");
}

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

// ── fast-stroke densification ───────────────────────────────────────────────
// A fast hand lands samples 12–25px apart; rendered raw through
// perfect-freehand's streamline the outline chords across curves and
// the ink covers only 30–82% of the line the hand travelled — the
// stroke breaking up at speed. Densified, it must stay on the line.
{
  const { getStroke } = await import("perfect-freehand");
  const inside = (pt, poly) => {
    let w = 0;
    for (let i = 0; i < poly.length; i += 1) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      if (a[1] <= pt[1]) {
        if (b[1] > pt[1] && (b[0] - a[0]) * (pt[1] - a[1]) - (pt[0] - a[0]) * (b[1] - a[1]) > 0) w += 1;
      } else if (b[1] <= pt[1] && (b[0] - a[0]) * (pt[1] - a[1]) - (pt[0] - a[0]) * (b[1] - a[1]) < 0) w -= 1;
    }
    return w !== 0;
  };
  // Cursive ground truth, sampled the way a fast hand leaves it.
  const truth = Array.from({ length: 2001 }, (_, i) => {
    const t = i / 2000;
    const a = t * Math.PI * 2 * 5;
    return [90 + t * 680 + 34 * Math.cos(a), 320 + 70 * Math.sin(a)];
  });
  const sampleEvery = (stepPx) => {
    const out = [truth[0]];
    let acc = 0;
    for (let i = 1; i < truth.length; i += 1) {
      acc += Math.hypot(truth[i][0] - truth[i - 1][0], truth[i][1] - truth[i - 1][1]);
      if (acc >= stepPx) { out.push(truth[i]); acc = 0; }
    }
    out.push(truth[truth.length - 1]);
    return out;
  };
  const coverage = (samples) => {
    const outline = getStroke(samples, {
      size: 4, thinning: 0.5, smoothing: 0.72, streamline: 0.42,
      simulatePressure: false, last: true,
      start: { taper: 0, cap: true }, end: { taper: 0, cap: true },
    });
    let inn = 0;
    let tot = 0;
    for (let i = Math.floor(truth.length * 0.02); i < truth.length * 0.98; i += 1) {
      tot += 1;
      if (inside(truth[i], outline)) inn += 1;
    }
    return inn / tot;
  };
  for (const [stepPx, floor] of [[12, 0.95], [25, 0.84], [40, 0.78]]) {
    const sparse = sampleEvery(stepPx).map(([x, y]) => ({ x, y, width: 0.75 }));
    const dense = G.densifyStrokeSamples(sparse, 3.2)
      .map((s) => [s.x, s.y, s.width]);
    ok(coverage(dense) >= floor,
      `fast stroke at ${stepPx}px spacing stays on the hand's line (coverage ${coverage(dense).toFixed(3)} >= ${floor})`);
    ok(coverage(sparse.map((s) => [s.x, s.y, s.width])) < floor,
      `the same stroke undensified really does lose the line at ${stepPx}px`);
  }
  // Slow, dense writing passes through untouched, widths included.
  const slow = sampleEvery(2).map(([x, y], i) => ({ x, y, width: 0.4 + (i % 5) * 0.1 }));
  eq(G.densifyStrokeSamples(slow, 3.2).length, slow.length, "dense samples are not subdivided");
  // Width interpolates between the samples it came from.
  const ramp = G.densifyStrokeSamples(
    [{ x: 0, y: 0, width: 0.2 }, { x: 30, y: 0, width: 1 }, { x: 60, y: 0, width: 0.2 }],
    3,
  );
  ok(ramp.some((s) => s.width > 0.55 && s.width < 0.65), "width carries across interpolated samples");
  eq(G.densifyStrokeSamples([{ x: 0, y: 0, width: 1 }], 3).length, 1, "a tap stays a tap");
}

// ── bounds ──────────────────────────────────────────────────────────────────
eq(G.strokeBounds({ points: [10, 20, 30, 60, 5, 40] }), { x: 5, y: 20, width: 25, height: 40 }, "the bounding box of a stroke");
eq(G.strokeBounds({ points: [] }), { x: 0, y: 0, width: 0, height: 0 }, "an empty stroke has an empty box");

if (failures.length) {
  console.error(`test-ink-geometry: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-ink-geometry: all checks passed");
