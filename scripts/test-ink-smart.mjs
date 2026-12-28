#!/usr/bin/env node
/**
 * Smart inking recogniser: `npm run test:ink-smart`.
 *
 * The failure that matters is not a shape missed — the student lifts
 * and keeps their stroke — it is handwriting rewritten: a word, a
 * check mark or a letter "o" snapping into geometry. So the distorted
 * shapes must recognise AND the writing-like strokes must not, both
 * deterministically: every stroke below is generated from fixed
 * formulas with fixed wobble, no randomness, no browser.
 */
import { createRequire } from "node:module";

const CLAIM = "runs: the real recogniser over generated distorted shapes, writing-like strokes and scribbles, checking kinds, targets and smoothing bounds";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild",
  "src/lib/osler/ink-smart.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.ink-smart.cjs",
  "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const S = requireBundle("../out/.ink-smart.cjs");

const failures = [];
const ok = (value, label) => {
  if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`);
};
const eq = (actual, expected, label) => {
  if (actual !== expected) failures.push(`${label}: expected ${expected}, got ${JSON.stringify(actual)}`);
};
const near = (actual, expected, label, slack = 0.01) => {
  if (Math.abs(actual - expected) > slack) failures.push(`${label}: expected ~${expected}, got ${actual}`);
};

const ASPECT = 1.294; // A4-ish page, height / width
// Strokes are generated in isotropic space (x, y both in page widths)
// and converted to the normalised space the recogniser takes.
const flat = (pts) => pts.flatMap(([x, y]) => [x, y / ASPECT]);
const recognise = (pts) => S.recognizeSmartShape(flat(pts), ASPECT);
const kindOf = (pts) => recognise(pts)?.kind ?? null;
// Deterministic hand wobble: two sine harmonics, fixed phase.
const wobble = (i, amp = 0.0022) => amp * Math.sin(i * 1.7) + amp * 0.6 * Math.sin(i * 4.3 + 1.3);
const along = (a, b, n, amp = 0.0022) =>
  Array.from({ length: n }, (_, i) => {
    const t = i / (n - 1);
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    const w = i === 0 || i === n - 1 ? 0 : wobble(i, amp);
    return [a[0] + dx * t + (-dy / len) * w, a[1] + dy * t + (dx / len) * w];
  });
const join = (...segments) => segments.flatMap((seg, i) => (i === 0 ? seg : seg.slice(1)));

// ── Lines ─────────────────────────────────────────────────────────────
// Near-horizontal underline with a 3° slope and wobble: snaps level.
const underline = along([0.15, 0.4], [0.75, 0.431], 60);
const snappedLine = recognise(underline);
eq(snappedLine?.kind, "line", "wobbly near-horizontal line recognises");
const lineYs = snappedLine.points.filter((_, i) => i % 2 === 1);
ok(Math.max(...lineYs) - Math.min(...lineYs) < 1e-9, "near-horizontal line snaps exactly horizontal");

// Near-vertical, 4° off: snaps vertical.
const vertical = along([0.3, 0.2], [0.321, 0.7], 60);
const snappedVertical = recognise(vertical);
eq(snappedVertical?.kind, "line", "wobbly near-vertical line recognises");
const lineXs = snappedVertical.points.filter((_, i) => i % 2 === 0);
ok(Math.max(...lineXs) - Math.min(...lineXs) < 1e-9, "near-vertical line snaps exactly vertical");

// A deliberate 30° diagonal keeps its angle.
const diagonal = along([0.15, 0.25], [0.65, 0.539], 60);
const snappedDiagonal = recognise(diagonal);
eq(snappedDiagonal?.kind, "line", "diagonal line recognises");
const dPts = snappedDiagonal.points;
const dAngle = Math.atan2((dPts[dPts.length - 1] - dPts[1]) * ASPECT, dPts[dPts.length - 2] - dPts[0]);
near((dAngle * 180) / Math.PI, 30, "diagonal keeps its fitted angle", 2);

// ── Ellipse and circle ────────────────────────────────────────────────
const ellipsePts = Array.from({ length: 90 }, (_, i) => {
  const t = (i / 89) * Math.PI * 2 + 0.4;
  const r = 1 + 0.03 * Math.sin(i * 2.1) + 0.015 * Math.sin(i * 5.7);
  return [0.5 + Math.cos(t) * 0.17 * r, 0.55 + Math.sin(t) * 0.115 * r];
});
const snappedEllipse = recognise(ellipsePts);
eq(snappedEllipse?.kind, "ellipse", "wobbly ellipse recognises as ellipse, not rectangle");
const eXs = snappedEllipse.points.filter((_, i) => i % 2 === 0);
const eYs = snappedEllipse.points.filter((_, i) => i % 2 === 1);
near(Math.max(...eXs) - Math.min(...eXs), 0.34, "ellipse keeps its width", 0.02);
near((Math.max(...eYs) - Math.min(...eYs)) * ASPECT, 0.23, "ellipse keeps its height", 0.02);

const circlePts = Array.from({ length: 90 }, (_, i) => {
  const t = (i / 89) * Math.PI * 2;
  const r = 1 + 0.035 * Math.sin(i * 1.9 + 0.7);
  return [0.45 + Math.cos(t) * 0.125 * r, 0.5 + Math.sin(t) * 0.125 * r];
});
const snappedCircle = recognise(circlePts);
eq(snappedCircle?.kind, "ellipse", "wobbly circle recognises");
const cXs = snappedCircle.points.filter((_, i) => i % 2 === 0);
const cYs = snappedCircle.points.filter((_, i) => i % 2 === 1);
near(
  Math.max(...cXs) - Math.min(...cXs),
  (Math.max(...cYs) - Math.min(...cYs)) * ASPECT,
  "near-circle snaps to a true circle in page space",
  0.004,
);

// ── Rectangle, axis-aligned and rotated ───────────────────────────────
const rectCorners = [[0.2, 0.3], [0.72, 0.315], [0.71, 0.68], [0.205, 0.665]];
const rectPts = join(
  along(rectCorners[0], rectCorners[1], 34),
  along(rectCorners[1], rectCorners[2], 26),
  along(rectCorners[2], rectCorners[3], 34),
  along(rectCorners[3], [0.212, 0.312], 26),
);
const snappedRect = recognise(rectPts);
eq(snappedRect?.kind, "rectangle", "wobbly rectangle recognises");
const rYs = snappedRect.points.filter((_, i) => i % 2 === 1);
near(Math.min(...rYs) * ASPECT, 0.307, "rectangle top edge levels out", 0.015);

const rot = (p, deg) => {
  const t = (deg * Math.PI) / 180;
  return [0.5 + (p[0] - 0.5) * Math.cos(t) - (p[1] - 0.5) * Math.sin(t),
          0.5 + (p[0] - 0.5) * Math.sin(t) + (p[1] - 0.5) * Math.cos(t)];
};
const rotCorners = [[0.24, 0.36], [0.76, 0.36], [0.76, 0.64], [0.24, 0.64]].map((p) => rot(p, 25));
const rotRectPts = join(
  along(rotCorners[0], rotCorners[1], 34),
  along(rotCorners[1], rotCorners[2], 22),
  along(rotCorners[2], rotCorners[3], 34),
  along(rotCorners[3], rotCorners[0], 22),
);
eq(kindOf(rotRectPts), "rectangle", "rotated wobbly rectangle recognises");

// ── Triangle ──────────────────────────────────────────────────────────
const triPts = join(
  along([0.5, 0.24], [0.78, 0.72], 34),
  along([0.78, 0.72], [0.2, 0.705], 38),
  along([0.2, 0.705], [0.505, 0.255], 34),
);
eq(kindOf(triPts), "triangle", "wobbly triangle recognises");

// ── Arrows: one barb and both barbs ───────────────────────────────────
const arrowOne = join(
  along([0.15, 0.5], [0.78, 0.47], 50),
  along([0.78, 0.47], [0.63, 0.375], 16),
);
eq(kindOf(arrowOne), "arrow", "one-barb arrow recognises");
const arrowBoth = join(
  along([0.15, 0.5], [0.78, 0.5], 50),
  along([0.78, 0.5], [0.64, 0.405], 16),
  along([0.64, 0.405], [0.775, 0.502], 16),
  along([0.775, 0.502], [0.64, 0.6], 16),
);
const snappedArrow = recognise(arrowBoth);
eq(snappedArrow?.kind, "arrow", "two-barb arrow recognises");
const aXs = snappedArrow.points.filter((_, i) => i % 2 === 0);
near(Math.max(...aXs), 0.78, "arrow tip stays where the hand put it", 0.01);

// ── Handwriting and near-misses must not convert ──────────────────────
// A cursive-like word: humps along a baseline, open at both ends.
const word = Array.from({ length: 140 }, (_, i) => {
  const t = i / 139;
  return [0.15 + t * 0.55, 0.5 + 0.045 * Math.sin(t * Math.PI * 7) * (0.6 + 0.4 * Math.sin(t * 9))];
});
eq(kindOf(word), null, "a written word does not convert");

// A small letter "o".
const letterO = Array.from({ length: 40 }, (_, i) => {
  const t = (i / 39) * Math.PI * 2;
  return [0.4 + Math.cos(t) * 0.013, 0.5 + Math.sin(t) * 0.016];
});
eq(kindOf(letterO), null, "a letter o does not convert");

// A check mark, an L, a V, a 7.
eq(kindOf(join(along([0.25, 0.5], [0.42, 0.66], 22), along([0.42, 0.66], [0.78, 0.3], 40))), null,
  "a check mark does not convert");
eq(kindOf(join(along([0.3, 0.25], [0.3, 0.7], 40), along([0.3, 0.7], [0.62, 0.7], 30))), null,
  "an L does not convert");
eq(kindOf(join(along([0.25, 0.3], [0.5, 0.68], 34), along([0.5, 0.68], [0.75, 0.3], 34))), null,
  "a V does not convert");

// A wavy underline: too much deviation to be a line, open, so nothing.
const wavy = Array.from({ length: 80 }, (_, i) => {
  const t = i / 79;
  return [0.15 + t * 0.6, 0.55 + 0.02 * Math.sin(t * Math.PI * 5)];
});
eq(kindOf(wavy), null, "a wavy underline does not convert");

// A C-shaped arc, a spiral, and a closed scribble.
const arc = Array.from({ length: 70 }, (_, i) => {
  const t = 0.7 + (i / 69) * Math.PI * 1.55;
  return [0.5 + Math.cos(t) * 0.17, 0.55 + Math.sin(t) * 0.17];
});
eq(kindOf(arc), null, "an open arc does not convert");
const spiral = Array.from({ length: 160 }, (_, i) => {
  const t = (i / 159) * Math.PI * 5;
  const r = 0.02 + (i / 159) * 0.15;
  return [0.5 + Math.cos(t) * r, 0.55 + Math.sin(t) * r];
});
eq(kindOf(spiral), null, "a spiral does not convert");
const scribble = Array.from({ length: 120 }, (_, i) => {
  const t = i / 119;
  return [0.25 + t * 0.5, 0.5 + 0.11 * Math.sin(t * Math.PI * 9)];
});
eq(kindOf(join(scribble, along(scribble[scribble.length - 1], scribble[0], 30))), null,
  "a closed scribble does not convert");

// ── Light smoothing ───────────────────────────────────────────────────
const jitter = Array.from({ length: 60 }, (_, i) => [0.15 + i * 0.01, 0.5 + (i % 2 ? 0.0016 : -0.0016)]);
const smoothed = S.smoothSmartStroke(flat(jitter), ASPECT);
eq(smoothed.length, flat(jitter).length, "smoothing keeps the sample count (pressure stays aligned)");
eq(smoothed[0], flat(jitter)[0], "smoothing keeps the first point");
eq(smoothed[smoothed.length - 1], flat(jitter)[flat(jitter).length - 1], "smoothing keeps the last point");
const jitterAmp = (arr) => {
  // Interior only: the endpoints are pinned by design.
  const ys = arr.filter((_, i) => i % 2 === 1).slice(2, -2).map((y) => y * ASPECT);
  return Math.max(...ys) - Math.min(...ys);
};
ok(jitterAmp(smoothed) < jitterAmp(flat(jitter)) * 0.75, "smoothing reduces jitter amplitude");
// No point moves further than the cap, in isotropic units.
let maxMove = 0;
for (let i = 0; i < jitter.length; i += 1) {
  maxMove = Math.max(maxMove, Math.hypot(smoothed[i * 2] - jitter[i][0], smoothed[i * 2 + 1] * ASPECT - jitter[i][1]));
}
ok(maxMove <= 0.0011 + 1e-9, `smoothing move is capped (got ${maxMove})`);
// A sharp corner (a letter's hook) does not move at all.
const hook = join(along([0.2, 0.3], [0.2, 0.62], 26, 0), along([0.2, 0.62], [0.45, 0.62], 20, 0));
const hookSmoothed = S.smoothSmartStroke(flat(hook), ASPECT);
const cornerIndex = 25;
near(hookSmoothed[cornerIndex * 2], 0.2, "sharp corner x is untouched", 1e-9);
near(hookSmoothed[cornerIndex * 2 + 1] * ASPECT, 0.62, "sharp corner y is untouched", 1e-9);

// ── Scribble to erase ─────────────────────────────────────────────────
// Back-and-forth scratch over a word, drifting down a little per pass.
const scratch = [];
for (let pass = 0; pass < 5; pass += 1) {
  const y = 0.47 + pass * 0.016;
  const seg = pass % 2 === 0 ? along([0.22, y], [0.62, y + 0.008], 36) : along([0.62, y], [0.22, y + 0.008], 36);
  scratch.push(...(pass === 0 ? seg : seg.slice(1)));
}
eq(S.isScribbleStroke(flat(scratch), ASPECT), true, "horizontal scratch-out is a scribble");
// Vertical scratch over a column.
const scratchV = [];
for (let pass = 0; pass < 5; pass += 1) {
  const x = 0.4 + pass * 0.018;
  const seg = pass % 2 === 0 ? along([x, 0.3], [x + 0.006, 0.72], 36) : along([x, 0.72], [x + 0.006, 0.3], 36);
  scratchV.push(...(pass === 0 ? seg : seg.slice(1)));
}
eq(S.isScribbleStroke(flat(scratchV), ASPECT), true, "vertical scratch-out is a scribble");
// Tight zigzag across the writing (the Scribble delete gesture).
const zigzag = [];
for (let tooth = 0; tooth <= 10; tooth += 1) {
  zigzag.push([0.2 + tooth * 0.042, tooth % 2 === 0 ? 0.44 : 0.56]);
}
const zigzagPts = join(...zigzag.slice(1).map((pt, i) => along(zigzag[i], pt, 10)));
eq(S.isScribbleStroke(flat(zigzagPts), ASPECT), true, "tight zigzag is a scribble");
// Writing is not: a word, cursive loops, a double underline, shapes.
eq(S.isScribbleStroke(flat(word), ASPECT), false, "a written word is not a scribble");
const cursive = Array.from({ length: 160 }, (_, i) => {
  const t = i / 159;
  return [0.15 + t * 0.5 + 0.02 * Math.sin(t * Math.PI * 10), 0.5 + 0.035 * Math.cos(t * Math.PI * 10)];
});
eq(S.isScribbleStroke(flat(cursive), ASPECT), false, "cursive loops are not a scribble");
const doubleUnderline = join(
  along([0.2, 0.6], [0.65, 0.6], 44),
  along([0.65, 0.6], [0.2, 0.625], 44),
  along([0.2, 0.625], [0.65, 0.625], 44),
);
eq(S.isScribbleStroke(flat(doubleUnderline), ASPECT), false, "a double underline is emphasis, not erasing");
eq(S.isScribbleStroke(flat(rectPts), ASPECT), false, "a rectangle is not a scribble");
eq(S.isScribbleStroke(flat(ellipsePts), ASPECT), false, "an ellipse is not a scribble");
eq(S.isScribbleStroke(flat(arrowBoth), ASPECT), false, "an arrow is not a scribble");
eq(S.isScribbleStroke(flat(underline), ASPECT), false, "a line is not a scribble");

// What the scribble covers: the word under it goes whole, the dot
// outside the area and a far stroke stay, a long stroke passing
// through stays.
const wordStroke = { points: flat(word.map(([x, y]) => [x * 0.62 + 0.13, y])) };
const dotStroke = { points: flat([[0.42, 0.4], [0.425, 0.405]]) };
const farStroke = { points: flat(along([0.15, 0.95], [0.6, 0.95], 30)) };
const longStroke = { points: flat(along([0.05, 0.5], [0.95, 0.5], 80)) };
const targets = S.scribbleEraseTargets(flat(scratch), [wordStroke, dotStroke, farStroke, longStroke], ASPECT);
eq(JSON.stringify(targets), JSON.stringify([0]), "scribble erases the covered word only");

// ── Setting and tools ─────────────────────────────────────────────────
eq(S.readSmartInk(null), true, "smart ink defaults on");
eq(S.readSmartInk("on"), true, "smart ink on reads on");
eq(S.readSmartInk("off"), false, "smart ink off reads off");
eq(S.smartToolEligible("pen"), true, "pen corrects shapes");
eq(S.smartToolEligible("pencil"), true, "pencil corrects shapes");
eq(S.smartToolEligible("mono"), true, "technical pen corrects shapes");
// Every ink pen corrects: a student holding a chisel or highlighter
// still expects the shape to snap (ink-notes recognises in the
// current pen or highlighter width). Only non-drawing tools are out.
eq(S.smartToolEligible("chisel"), true, "chisel corrects shapes");
eq(S.smartToolEligible("marker"), true, "marker corrects shapes");
eq(S.smartToolEligible("eraser"), false, "eraser is not a drawing pen");
eq(S.smartToolEligible("lasso"), false, "lasso is not a drawing pen");
eq(S.smartToolEligible("ruler"), false, "ruler is already straight");
ok(S.SMART_HOLD_MS >= 350 && S.SMART_HOLD_MS <= 700, "hold is a deliberate pause, not a hesitation");

// ── Realistic hand shapes: closure gaps, overshoot, hold clusters ────
// A hand rarely closes a shape exactly, and the hold itself leaves a
// jitter cluster where the pencil rested. These are the strokes a
// real student leaves, at real wobble amplitude (~5px on an 800px
// page), not the clean formulas above.
const rough = (a, b, n) => along(a, b, n, 0.006);
// Rectangle ending 0.05 of the page short of where it started.
const gapRect = join(
  rough([0.2, 0.3], [0.7, 0.31], 34),
  rough([0.7, 0.31], [0.69, 0.66], 26),
  rough([0.69, 0.66], [0.21, 0.65], 34),
  rough([0.21, 0.65], [0.215, 0.355], 24),
);
eq(kindOf(gapRect), "rectangle", "rectangle with a closure gap recognises");
// Rectangle overshooting the start corner along the top edge.
const overRect = join(
  rough([0.2, 0.3], [0.7, 0.31], 34),
  rough([0.7, 0.31], [0.69, 0.66], 26),
  rough([0.69, 0.66], [0.21, 0.65], 34),
  rough([0.21, 0.65], [0.205, 0.29], 26),
  rough([0.205, 0.29], [0.26, 0.295], 6),
);
eq(kindOf(overRect), "rectangle", "rectangle with closure overshoot recognises");
// Circle left open by a gap, then a hold cluster of jitter samples.
const gapCircle = Array.from({ length: 80 }, (_, i) => {
  const t = 0.5 + (i / 79) * Math.PI * 1.82;
  const r = 1 + 0.045 * Math.sin(i * 1.9 + 0.7);
  return [0.45 + Math.cos(t) * 0.14 * r, 0.52 + Math.sin(t) * 0.14 * r];
});
const holdCluster = Array.from({ length: 26 }, (_, i) => [
  gapCircle[gapCircle.length - 1][0] + 0.006 * Math.sin(i * 2.4),
  gapCircle[gapCircle.length - 1][1] + 0.006 * Math.cos(i * 1.9),
]);
eq(kindOf([...gapCircle, ...holdCluster]), "ellipse", "open circle with hold cluster recognises");
// A small square, the size a student boxes an answer with.
const smallSquare = join(
  rough([0.4, 0.4], [0.465, 0.405], 12),
  rough([0.465, 0.405], [0.46, 0.47], 12),
  rough([0.46, 0.47], [0.398, 0.465], 12),
  rough([0.398, 0.465], [0.402, 0.408], 12),
);
eq(kindOf(smallSquare), "rectangle", "small answer-box square recognises");
// A hand line with real wobble, held at the end.
const roughLine = Array.from({ length: 90 }, (_, i) => {
  const t = i / 89;
  return [0.15 + t * 0.47, 0.45 + t * 0.015 + 0.006 * Math.sin(t * 9.4) + 0.003 * Math.sin(t * 23)];
});
const lineCluster = Array.from({ length: 26 }, (_, i) => [
  0.62 + 0.006 * Math.sin(i * 2.4),
  0.465 + 0.006 * Math.cos(i * 1.9),
]);
eq(kindOf([...roughLine, ...lineCluster]), "line",
  "wobbly hand line with hold cluster recognises");
// Triangle with a closure gap.
const gapTri = join(
  rough([0.5, 0.26], [0.76, 0.7], 34),
  rough([0.76, 0.7], [0.22, 0.69], 38),
  rough([0.22, 0.69], [0.47, 0.31], 30),
);
eq(kindOf(gapTri), "triangle", "triangle with a closure gap recognises");

// ── Realistic scribbles: small word, few passes ──────────────────────
// Three passes over a short word, then hold: the common scratch-out.
const smallScratch = [];
for (let pass = 0; pass < 3; pass += 1) {
  const y = 0.485 + pass * 0.014;
  const seg = pass % 2 === 0 ? rough([0.34, y], [0.54, y + 0.006], 24) : rough([0.54, y], [0.34, y + 0.006], 24);
  smallScratch.push(...(pass === 0 ? seg : seg.slice(1)));
}
eq(S.isScribbleStroke(flat(smallScratch), ASPECT), true, "three-pass scratch over a short word is a scribble");
// A short zigzag, six teeth.
const shortZig = [];
for (let tooth = 0; tooth <= 6; tooth += 1) {
  shortZig.push([0.3 + tooth * 0.045, tooth % 2 === 0 ? 0.455 : 0.545]);
}
const shortZigPts = join(...shortZig.slice(1).map((pt, i) => along(shortZig[i], pt, 9, 0.004)));
eq(S.isScribbleStroke(flat(shortZigPts), ASPECT), true, "short zigzag is a scribble");

// ── Hold detection over simulated pointer streams ─────────────────────
// The tracker the ink layer feeds with real pointer samples (CSS px,
// event timestamps). A resting pencil is never still: it jitters a
// few px at 120Hz and drifts as the hand settles. The old anchor
// rule (re-arm past 7px) let that drift postpone the snap forever.
const feed = (tracker, samples) => {
  let firedAt = null;
  for (const [x, y, t] of samples) {
    if (tracker.sample(x, y, t) && firedAt === null) firedAt = t;
  }
  return firedAt;
};
// Fast drawing, then a jittery pen hold.
{
  const tracker = S.createSmartHoldTracker();
  const samples = [];
  for (let i = 0; i <= 40; i += 1) samples.push([100 + i * 7.5, 300, i * 8]); // 400px in 320ms
  for (let i = 1; i <= 90; i += 1) {
    samples.push([400 + 6 * Math.sin(i * 1.3), 300 + 5 * Math.cos(i * 1.7), 320 + i * 8]);
  }
  const firedAt = feed(tracker, samples);
  ok(firedAt !== null && firedAt <= 320 + 700, `jittery pen hold fires (firedAt=${firedAt})`);
}
// Settling drift: the hand slides 16px while holding.
{
  const tracker = S.createSmartHoldTracker();
  const samples = [];
  for (let i = 0; i <= 40; i += 1) samples.push([100 + i * 7.5, 300, i * 8]);
  for (let i = 1; i <= 100; i += 1) {
    const t = i / 100;
    samples.push([400 + 16 * t + 3 * Math.sin(i), 300 + 9 * t, 320 + i * 8]);
  }
  const firedAt = feed(tracker, samples);
  ok(firedAt !== null && firedAt <= 320 + 800, `settling-drift hold fires (firedAt=${firedAt})`);
}
// A finger hold jitters wider than a pencil.
{
  const tracker = S.createSmartHoldTracker();
  const samples = [];
  for (let i = 0; i <= 30; i += 1) samples.push([100 + i * 10, 300, i * 16]);
  for (let i = 1; i <= 50; i += 1) {
    samples.push([400 + 9 * Math.sin(i * 0.9), 300 + 8 * Math.cos(i * 1.1), 480 + i * 16]);
  }
  const firedAt = feed(tracker, samples);
  ok(firedAt !== null && firedAt <= 480 + 800, `finger hold fires (firedAt=${firedAt})`);
}
// Drawing at writing speed never fires, however long the stroke.
{
  const tracker = S.createSmartHoldTracker();
  const samples = [];
  for (let i = 0; i <= 250; i += 1) samples.push([100 + i * 3.2, 300 + 40 * Math.sin(i / 9), i * 8]);
  eq(feed(tracker, samples), null, "writing-speed stroke never fires the hold");
}
// Lifting after a clear pause still counts; lifting at once does not.
{
  const tracker = S.createSmartHoldTracker();
  const samples = [];
  for (let i = 0; i <= 40; i += 1) samples.push([100 + i * 7.5, 300, i * 8]);
  for (let i = 1; i <= 40; i += 1) samples.push([400 + 2 * Math.sin(i), 300, 320 + i * 8]);
  feed(tracker, samples);
  ok(tracker.stillFor(320 + 320) >= S.SMART_HOLD_LIFT_MS,
    `a 320ms pause at lift counts as a hold (stillFor=${tracker.stillFor(640)})`);
  const quick = S.createSmartHoldTracker();
  feed(quick, samples.slice(0, 46));
  ok(quick.stillFor(320 + 48) < S.SMART_HOLD_LIFT_MS,
    `lifting straight away is not a hold (stillFor=${quick.stillFor(368)})`);
}
// Moving on after a fire re-arms: a second hold fires again.
{
  const tracker = S.createSmartHoldTracker();
  const samples = [];
  for (let i = 0; i <= 80; i += 1) samples.push([400 + 2 * Math.sin(i), 300, i * 8]);
  const first = feed(tracker, samples);
  ok(first !== null, "first hold fires");
  const more = [];
  for (let i = 1; i <= 40; i += 1) more.push([400 + i * 7.5, 300, 640 + i * 8]);
  for (let i = 1; i <= 90; i += 1) more.push([700 + 2 * Math.sin(i), 300, 960 + i * 8]);
  const second = feed(tracker, more);
  ok(second !== null && second > first, `second hold after moving fires again (second=${second})`);
}

// ── The shapes a real hand actually leaves (round: "not working") ────
// Eyad held shapes on the iPad and nothing snapped. Probing the
// recogniser with hand-like strokes (rounded corners, a closure gap
// where the hand stopped short, word-sized shapes, a hook where the
// pen decelerated, a curved arrow shaft, the canonical GoodNotes
// zigzag) showed every one of these refused, while the clean
// formulas above passed. The hold is the intent signal, so the
// geometry bar has to sit where a hand lands, not where a formula
// does — the $1 recogniser's whole point is scoring the closest
// candidate, not demanding a near-perfect one.
const roundedRect = (cx, cy, w, h, r, gap = 0) => {
  const pts = [];
  const per = 2 * (w + h) - 8 * r + 2 * Math.PI * r;
  const straight = [w - 2 * r, h - 2 * r, w - 2 * r, h - 2 * r];
  const corners = [
    [cx + w / 2 - r, cy - h / 2 + r, -Math.PI / 2],
    [cx + w / 2 - r, cy + h / 2 - r, 0],
    [cx - w / 2 + r, cy + h / 2 - r, Math.PI / 2],
    [cx - w / 2 + r, cy - h / 2 + r, Math.PI],
  ];
  for (let i = 0; i < 140; i += 1) {
    let d = (i / 139) * (1 - gap) * per;
    let side = 0;
    while (d > straight[side] + (Math.PI * r) / 2) {
      d -= straight[side] + (Math.PI * r) / 2;
      side = (side + 1) % 4;
    }
    let x, y;
    if (d < straight[side]) {
      if (side === 0) { x = cx - w / 2 + r + d; y = cy - h / 2; }
      else if (side === 1) { x = cx + w / 2; y = cy - h / 2 + r + d; }
      else if (side === 2) { x = cx + w / 2 - r - d; y = cy + h / 2; }
      else { x = cx - w / 2; y = cy + h / 2 - r - d; }
    } else {
      const [ccx, ccy, a0] = corners[side];
      const ang = a0 + (d - straight[side]) / r;
      x = ccx + Math.cos(ang) * r;
      y = ccy + Math.sin(ang) * r;
    }
    pts.push([x + wobble(i, 0.003) * 0.5, y + wobble(i + 9, 0.003) * 0.5]);
  }
  return pts;
};
eq(kindOf(roundedRect(0.45, 0.5, 0.34, 0.34, 0.1)), "rectangle",
  "square with well-rounded corners is a rectangle, not an ellipse");
eq(kindOf(roundedRect(0.45, 0.5, 0.34, 0.34, 0.03, 0.12)), "rectangle",
  "square stopped 12% short of closing still snaps");
eq(kindOf(roundedRect(0.45, 0.5, 0.11, 0.11, 0.02)), "rectangle",
  "word-sized square (~90px) snaps as a rectangle");
const gapCircle15 = Array.from({ length: 120 }, (_, i) => {
  const t = (i / 119) * Math.PI * 2 * 0.85;
  const r = 0.14 * (1 + 0.03 * Math.sin(i * 1.9));
  return [0.45 + Math.cos(t) * r, 0.5 + Math.sin(t) * r];
});
eq(kindOf(gapCircle15), "ellipse", "circle stopped 15% short of closing still snaps");
const smallCircle = Array.from({ length: 90 }, (_, i) => {
  const t = (i / 89) * Math.PI * 2;
  const r = 0.045 * (1 + 0.06 * Math.sin(i * 1.9));
  return [0.45 + Math.cos(t) * r, 0.5 + Math.sin(t) * r];
});
eq(kindOf(smallCircle), "ellipse", "small circle (~70px) around a word snaps");
// Circles and ellipses the way a hand actually leaves them, which
// used to snap to rectangle: a hand ellipse is rarely axis-aligned
// (the wrist tilts it), a hand circle has flattened sides where the
// hand changed direction, and a noisy circle's bounding-ellipse
// radial error crossed the validity bar so the quadrilateral won by
// invalidity without beating the ellipse's fit. Eyad: "circles
// often become rectangle/square".
const tiltedEllipse = ({ rx, ry, deg, start = 0, sweep = 1, noise = 0.04, drift = 0 }) =>
  Array.from({ length: 130 }, (_, i) => {
    const t = i / 129;
    const th = start + t * sweep * Math.PI * 2;
    const r = 1 + noise * Math.sin(th * 3 + 1) + noise * 0.6 * Math.cos(th * 2);
    const x = Math.cos(th) * rx * r;
    const y = Math.sin(th) * ry * r;
    const d = (deg * Math.PI) / 180;
    return [
      0.45 + x * Math.cos(d) - y * Math.sin(d) + drift * t,
      0.52 + x * Math.sin(d) + y * Math.cos(d) + drift * 0.5 * t,
    ];
  });
eq(kindOf(tiltedEllipse({ rx: 0.17, ry: 0.102, deg: 25 })), "ellipse",
  "ellipse tilted 25° is an ellipse, not a rectangle");
eq(kindOf(tiltedEllipse({ rx: 0.17, ry: 0.102, deg: -35, start: 1.2 })), "ellipse",
  "ellipse tilted -35° from a diagonal start is an ellipse");
eq(kindOf(tiltedEllipse({ rx: 0.16, ry: 0.096, deg: 40, start: 0.6, sweep: 0.92, noise: 0.06 })), "ellipse",
  "tilted ellipse stopped short of closing is an ellipse");
eq(kindOf(tiltedEllipse({ rx: 0.19, ry: 0.1045, deg: -22, start: 2.8, sweep: 1.06, drift: 0.015 })), "ellipse",
  "tilted ellipse with overshoot and drift is an ellipse");
eq(kindOf(tiltedEllipse({ rx: 0.18, ry: 0.117, deg: 20, start: -Math.PI / 2, sweep: 1.1 })), "ellipse",
  "tilted ellipse from the top with overshoot is an ellipse");
// A squarish hand circle: sides flattened where the hand turned,
// corners still round — a superellipse, not a rounded square with
// straight runs meeting at corners.
const squarishCircle = Array.from({ length: 130 }, (_, i) => {
  const th = 0.7 + (i / 129) * Math.PI * 2;
  const c = Math.cos(th);
  const s = Math.sin(th);
  const r = 1 + 0.03 * Math.sin(th * 3);
  return [
    0.45 + 0.15 * r * Math.sign(c) * Math.abs(c) ** (2 / 3),
    0.52 + 0.14 * r * Math.sign(s) * Math.abs(s) ** (2 / 3),
  ];
});
eq(kindOf(squarishCircle), "ellipse", "squarish hand circle is an ellipse, not a square");
const flatSidedCircle = Array.from({ length: 130 }, (_, i) => {
  const th = -0.4 + (i / 129) * Math.PI * 2;
  let x = Math.cos(th) * 0.15;
  let y = Math.sin(th) * 0.15;
  const lim = 0.15 * 0.92;
  if (Math.abs(x) > lim) x = Math.sign(x) * (lim + (Math.abs(x) - lim) * 0.15);
  if (Math.abs(y) > lim) y = Math.sign(y) * (lim + (Math.abs(y) - lim) * 0.15);
  return [0.45 + x, 0.52 + y];
});
eq(kindOf(flatSidedCircle), "ellipse", "circle with flattened sides is an ellipse");
// A noisy circle: several wobble harmonics at once, the radius
// wandering ~15% — still plainly a circle to the eye.
const noisyCircle = Array.from({ length: 130 }, (_, i) => {
  const th = (i / 129) * Math.PI * 2;
  const r = 0.15 * (1 + 0.12 * Math.sin(th * 5 + 1) + 0.084 * Math.sin(th * 9) + 0.096 * Math.cos(th * 2 - 0.5));
  return [0.45 + Math.cos(th) * r, 0.52 + Math.sin(th) * r];
});
eq(kindOf(noisyCircle), "ellipse", "noisy circle is an ellipse, not a rectangle");
// A line whose end hooks as the pen decelerates into the hold.
eq(kindOf(join(along([0.15, 0.4], [0.72, 0.41], 60), along([0.72, 0.41], [0.75, 0.45], 10, 0.001))),
  "line", "line with a deceleration hook at the end snaps");
// A short underline, one word long, with ordinary wobble.
eq(kindOf(along([0.3, 0.4], [0.45, 0.41], 40)), "line", "short word underline snaps");
// The hold itself: the resting hand drifts ~20px while it waits.
{
  const line = along([0.15, 0.4], [0.75, 0.42], 70);
  const drift = Array.from({ length: 40 }, (_, i) => [0.75 + (0.025 * i) / 39, 0.42 + (0.02 * i) / 39]);
  eq(kindOf([...line, ...drift]), "line", "line held with a drifting rest still snaps");
}
// Arrow with a bowed shaft, and the V-head form (barb, dip, barb).
eq(kindOf(join(
  along([0.15, 0.55], [0.7, 0.48], 55, 0.003).map(([x, y], i, a) => [x, y + 0.03 * Math.sin((i / (a.length - 1)) * Math.PI)]),
  along([0.7, 0.48], [0.6, 0.4], 18),
  along([0.6, 0.4], [0.7, 0.48], 18),
  along([0.7, 0.48], [0.61, 0.57], 18),
)), "arrow", "arrow with a bowed shaft snaps");
eq(kindOf(join(
  along([0.15, 0.5], [0.7, 0.5], 55),
  along([0.7, 0.5], [0.6, 0.42], 18),
  along([0.6, 0.42], [0.62, 0.5], 10),
  along([0.62, 0.5], [0.6, 0.58], 18),
)), "arrow", "V-head arrow snaps");
// The canonical scribble: a tight zigzag across the writing, at the
// pitch a hand makes over a word (GoodNotes' own illustration).
for (const teeth of [4, 6]) {
  const peaks = Array.from({ length: teeth + 1 }, (_, i) => [0.3 + (0.32 * i) / teeth, 0.5 + (i % 2 ? 0.03 : -0.03)]);
  const pts = join(...peaks.slice(1).map((pt, i) => along(peaks[i], pt, 12, 0.002)));
  eq(S.isScribbleStroke(flat(pts), ASPECT), true, `tight zigzag (${teeth} teeth) is a scribble`);
}
// Drawing carefully is not holding: a slow, deliberate shape at
// ~70px/s must not fire the hold mid-stroke (the following anchor's
// lag alone called that "still"), and the rest after it must.
{
  const tracker = S.createSmartHoldTracker();
  const samples = [];
  for (let i = 0; i <= 360; i += 1) samples.push([100 + i * 0.58, 300, i * 8.33]); // ~70px/s for 3s
  eq(feed(tracker, samples), null, "slow careful drawing never fires the hold");
  const rest = [];
  for (let i = 1; i <= 90; i += 1) rest.push([309 + 2 * Math.sin(i), 300 + 2 * Math.cos(i * 1.3), 3000 + i * 8.33]);
  const firedAt = feed(tracker, rest);
  ok(firedAt !== null && firedAt <= 3000 + 800, `rest after slow drawing fires (firedAt=${firedAt})`);
}

// A wide oval started at the top and stopped short: the ends are a
// long way apart along the long axis, and a closure limit set by
// the short side refused it before the ellipse fit saw it. The
// same oval drawn fast and rough — per-sample jitter inflating the
// raw path length past the perimeter bar — used to become a
// rectangle by invalidity. Both are plainly ovals to the eye.
{
  const oval = ({ rx, ry, n = 90, sweep = 1, start = 0, jitter = 0.02, wobbleAmp = 0 }) =>
    Array.from({ length: n }, (_, i) => {
      const t = start + (i / (n - 1)) * Math.PI * 2 * sweep;
      const r = 1
        + jitter * Math.sin(i * 2.1) + jitter * 0.5 * Math.sin(i * 5.7 + 2)
        + wobbleAmp * Math.sin(2 * (t - start) + 1)
        + wobbleAmp * 0.7 * Math.sin(3 * (t - start) + 2);
      return [0.5 + Math.cos(t) * rx * r, 0.55 + Math.sin(t) * ry * r];
    });
  eq(kindOf(oval({ rx: 0.23, ry: 0.085, sweep: 0.88, start: -Math.PI / 2, wobbleAmp: 0.05 })),
    "ellipse", "wide oval stopped 12% short from the top still snaps");
  eq(kindOf(oval({ rx: 0.23, ry: 0.085, sweep: 0.85, start: -Math.PI / 2 })),
    "ellipse", "wide oval stopped 15% short from the top still snaps");
  eq(kindOf(oval({ rx: 0.23, ry: 0.085, sweep: 0.88, start: Math.PI / 2, wobbleAmp: 0.05 })),
    "ellipse", "wide oval stopped short from the bottom still snaps");
  eq(kindOf(oval({ rx: 0.13, ry: 0.13, jitter: 0.08 })),
    "ellipse", "fast jittery circle is an ellipse, not a rectangle");
  eq(kindOf(oval({ rx: 0.23, ry: 0.085, jitter: 0.06 })),
    "ellipse", "fast jittery wide oval is an ellipse, not a rectangle");
  eq(kindOf(oval({ rx: 0.23, ry: 0.085, n: 16, jitter: 0.04 })),
    "ellipse", "wide oval in 16 fast samples snaps");
  eq(kindOf(oval({ rx: 0.07, ry: 0.21, sweep: 0.9, start: 0, wobbleAmp: 0.04 })),
    "ellipse", "tall oval stopped short from the side still snaps");
  // …and an arc that never meant to close stays itself.
  eq(kindOf(oval({ rx: 0.14, ry: 0.14, sweep: 0.72, jitter: 0.01 })), null,
    "a C-arc does not snap to an ellipse");
  eq(kindOf(oval({ rx: 0.23, ry: 0.085, sweep: 0.75, start: -Math.PI / 2, jitter: 0.01 })), null,
    "a wide arc stopped a quarter short does not snap");
}

if (failures.length) {
  console.error(`test-ink-smart: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-ink-smart: all checks passed");
console.log(`  ${CLAIM}`);
