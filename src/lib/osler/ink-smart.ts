/**
 * Smart inking: shape and line correction for the PDF pens, in the
 * spirit of Apple Notes — draw a rough line, ellipse, rectangle,
 * triangle or arrow, hold the pencil still for a moment, and the
 * stroke snaps clean. Lifting straight away keeps the raw stroke, so
 * ordinary handwriting is never rewritten: the hold is the intent,
 * exactly as in Notes, where shape recognition triggers on the pause
 * at the end of the stroke and lifting preserves the freehand line.
 *
 * The recogniser is plain geometry, no model. It borrows the $1
 * unistroke recogniser's first step (Wobbrock, Wilson & Li, UIST '07:
 * resample to evenly spaced points so drawing speed cannot change the
 * answer) and then scores the stroke against each candidate shape by
 * fit error, the way $1 scores templates by point distance — but the
 * candidates are fitted shapes (a PCA line, a bounding ellipse, an
 * RDP-simplified polygon), not stored templates, because the output
 * has to be the shape the student drew, at its size and place. The
 * competitive-scoring shape of the whole thing — Douglas–Peucker
 * simplification plus candidates scored against each other in the
 * same units, closest wins — follows the open-source note apps that
 * ship this exact gesture (FineNotes, Joost-8/FineNotes; Notate,
 * alexdremov/notate, whose ShapeRecognizer is documented as
 * "Douglas-Peucker + competitive scoring"), and the scribble branch
 * follows GoodNotes' Scribble to Erase: a tight zigzag or a
 * back-and-forth scratch over writing, with a scribble on empty
 * paper staying ink. No code is copied from any of them; the
 * thresholds here are fitted against the hand-like strokes in
 * scripts/test-ink-smart.mjs.
 * Smoothing stays light on purpose: perfect-freehand already
 * streamlines the rendered outline (see ink-layer), so all that is
 * added here is a corner-preserving pass over the stored points that
 * takes out sample jitter without moving a letter's hooks.
 *
 * Everything works in the page's normalised coordinates (0–1 across
 * the page box, the same space `InkStroke` uses). The caller passes
 * the page aspect (height / width) so distances, angles and circles
 * are judged in isotropic space: a circle on an A4 page is taller
 * than it is wide in normalised units, and recognising it in raw
 * units would call every circle an ellipse.
 *
 * A recognised shape comes back as ordinary stroke points. It is
 * stored, erased, lassoed and undone exactly like the freehand stroke
 * it replaced — there is no second mark type to keep in sync.
 */

export type SmartShapeKind = "line" | "ellipse" | "rectangle" | "triangle" | "arrow";

export interface SmartShape {
  kind: SmartShapeKind;
  /** Clean stroke points, flat [x, y, …] in page-normalised units. */
  points: number[];
  /** Fit error of the winning candidate; lower is a closer match. */
  score: number;
}

/** The settings record the toggle is remembered in. */
export const SMART_INK_KEY = "annotations:smart-ink:v1";

/**
 * On unless switched off. The hold is an explicit gesture, so the
 * default cannot rewrite handwriting behind the student's back; the
 * only always-on part is the light jitter smoothing.
 */
export function readSmartInk(raw: string | null | undefined): boolean {
  return raw !== "off";
}

/** How long the pencil rests at the end of a stroke before it snaps.
 *  Notes snaps after roughly half a second of holding still; much
 *  shorter and a thinking pause mid-letter would fire it. */
export const SMART_HOLD_MS = 450;

/**
 * Which tools correct shapes: every pen that lays ink. The chisel and
 * the marker snap too — the shape is stored as ordinary points in the
 * tool's own nib, the way ink-notes replaces a held sketch "in the
 * width of the current pen or highlighter". A student who drew with
 * the highlighter and held still meant the same thing as one holding
 * the pen; silently doing nothing for two of the five pens read as
 * the feature being broken. The ruler is already straight, and the
 * eraser, lasso, text and pan tools lay no ink to correct.
 */
export function smartToolEligible(tool: string): boolean {
  return tool === "pen" || tool === "pencil" || tool === "mono" || tool === "chisel" || tool === "marker";
}

/**
 * A pause at lift that still counts as the hold. Students lift as the
 * snap is expected, often a beat before a full hold elapses; if the
 * hand was clearly resting at the end of the stroke, the intent was
 * the same. Lifting straight away (well under this) keeps the
 * freehand stroke, exactly as in Notes.
 */
export const SMART_HOLD_LIFT_MS = 240;

/**
 * Hold-still detection over real pointer samples, in CSS pixels.
 *
 * A resting pencil is never still: it jitters a few pixels at
 * 120Hz and drifts as the hand settles onto the glass. Two earlier
 * rules both failed on a real hand, in opposite directions. A fixed
 * anchor re-armed whenever the hand strayed 7px, so settling drift
 * postponed the snap past any patience. A following anchor (lag =
 * speed × time constant) fixed the drift but called careful drawing
 * "still": at 70px/s — exactly how a student draws a shape they
 * mean — the lag stayed inside the radius, the hold fired
 * mid-stroke on a partial shape, and the spent tracker then had
 * nothing left for the real rest at the end.
 *
 * So stillness is judged by speed, the way dwell detectors in
 * pen-input research do it: how far a lightly smoothed position
 * travels inside a short trailing window. Jitter reverses itself
 * and the smoothing attenuates it; drift and tremor travel slower
 * than ~58px/s; a deliberate stroke, however careful, travels
 * faster and keeps resetting the clock. When the window first
 * proves stillness, the clock is backdated to the window's start —
 * the hand was resting throughout it, we just could not prove it
 * sooner. A generous displacement cap restarts the clock if the
 * resting hand wanders across the page, so a slow slide is not a
 * hold either.
 *
 * `sample` returns true once, when the hold completes; moving on
 * re-arms it, so a second hold in the same stroke fires again.
 * `stillFor` lets the caller honour a pause that ends in a lift.
 * The caller still owns a timer for the perfectly-still hand that
 * sends no samples at all.
 */
export interface SmartHoldTracker {
  sample: (x: number, y: number, timeMs: number) => boolean;
  stillFor: (timeMs: number) => number;
  reset: () => void;
}

const SMART_HOLD_SMOOTH_TAU_MS = 40;
const SMART_HOLD_WINDOW_MS = 120;
/** Smoothed travel inside the window that still counts as resting:
 *  7px in 120ms ≈ 58px/s. Careful drawing is faster than that;
 *  drift and tremor are slower. */
const SMART_HOLD_WINDOW_TRAVEL_PX = 7;
/** A resting hand may drift this far during one hold. */
const SMART_HOLD_DRIFT_CAP_PX = 34;

export function createSmartHoldTracker(holdMs: number = SMART_HOLD_MS): SmartHoldTracker {
  let smoothed: { x: number; y: number } | null = null;
  let window: Array<{ x: number; y: number; t: number }> = [];
  let stillSince: number | null = null;
  let stillAt: { x: number; y: number } | null = null;
  let lastAt = 0;
  let fired = false;
  return {
    sample(x, y, timeMs) {
      if (!smoothed) {
        smoothed = { x, y };
        window = [{ x, y, t: timeMs }];
        stillSince = timeMs;
        stillAt = { x, y };
        lastAt = timeMs;
        fired = false;
        return false;
      }
      const dt = Math.max(0, timeMs - lastAt);
      lastAt = timeMs;
      const follow = 1 - Math.exp(-dt / SMART_HOLD_SMOOTH_TAU_MS);
      smoothed = {
        x: smoothed.x + (x - smoothed.x) * follow,
        y: smoothed.y + (y - smoothed.y) * follow,
      };
      window.push({ x: smoothed.x, y: smoothed.y, t: timeMs });
      while (window.length > 2 && window[1].t <= timeMs - SMART_HOLD_WINDOW_MS) window.shift();
      const oldest = window[0];
      const age = Math.max(1, timeMs - oldest.t);
      const travel = Math.hypot(smoothed.x - oldest.x, smoothed.y - oldest.y);
      // Travel scaled to the full window, so a young buffer at the
      // start of a stroke is judged by the same speed.
      const windowTravel = travel * (SMART_HOLD_WINDOW_MS / age);
      if (age >= 40 && windowTravel > SMART_HOLD_WINDOW_TRAVEL_PX) {
        // Drawing, however carefully: not a hold, and any spent
        // hold re-arms for the rest that ends the stroke.
        stillSince = null;
        stillAt = null;
        fired = false;
        return false;
      }
      if (stillSince === null || !stillAt) {
        // The window just proved the hand was already resting
        // throughout it, so stillness starts at its beginning,
        // not at the moment we could first prove it.
        stillSince = oldest.t;
        stillAt = { x, y };
      }
      if (!fired && Math.hypot(x - stillAt.x, y - stillAt.y) > SMART_HOLD_DRIFT_CAP_PX) {
        stillSince = oldest.t;
        stillAt = { x, y };
        return false;
      }
      if (!fired && timeMs - stillSince >= holdMs) {
        fired = true;
        return true;
      }
      return false;
    },
    stillFor(timeMs) {
      return stillSince === null ? 0 : Math.max(0, timeMs - stillSince);
    },
    reset() {
      smoothed = null;
      window = [];
      stillSince = null;
      stillAt = null;
      fired = false;
    },
  };
}

interface Pt {
  x: number;
  y: number;
}

const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

function pathLength(pts: Pt[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) total += dist(pts[i - 1], pts[i]);
  return total;
}

function bounds(pts: Pt[]) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, maxX, minY, maxY, w: maxX - minX, h: maxY - minY };
}

/** $1's resample: n points evenly spaced along the path, so a slow
 *  careful corner and a fast flick weigh the same in every score. */
function resample(pts: Pt[], n: number): Pt[] {
  const total = pathLength(pts);
  if (total === 0 || pts.length < 2) return pts.slice();
  const step = total / (n - 1);
  const out: Pt[] = [pts[0]];
  let carried = 0;
  let prev = pts[0];
  for (let i = 1; i < pts.length; i += 1) {
    let cur = pts[i];
    let d = dist(prev, cur);
    while (carried + d >= step && d > 0) {
      const t = (step - carried) / d;
      const q = { x: prev.x + (cur.x - prev.x) * t, y: prev.y + (cur.y - prev.y) * t };
      out.push(q);
      cur = q;
      d = dist(prev, cur);
      carried = 0;
      // The inserted point becomes the new start of the remainder.
      prev = q;
      d = dist(prev, pts[i]);
      cur = pts[i];
    }
    carried += d;
    prev = pts[i];
  }
  while (out.length < n) out.push(pts[pts.length - 1]);
  return out.slice(0, n);
}

/** Ramer–Douglas–Peucker simplification, iterative. */
function simplify(pts: Pt[], epsilon: number): Pt[] {
  if (pts.length <= 2) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length) {
    const [from, to] = stack.pop() as [number, number];
    const a = pts[from];
    const b = pts[to];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    let worst = -1;
    let worstIndex = -1;
    for (let i = from + 1; i < to; i += 1) {
      const d = len === 0
        ? dist(pts[i], a)
        : Math.abs((pts[i].x - a.x) * dy - (pts[i].y - a.y) * dx) / len;
      if (d > worst) {
        worst = d;
        worstIndex = i;
      }
    }
    if (worstIndex >= 0 && worst > epsilon) {
      keep[worstIndex] = 1;
      stack.push([from, worstIndex], [worstIndex, to]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Angle at `at` between the rays to `a` and `b`, in degrees 0–180. */
function angleAt(at: Pt, a: Pt, b: Pt): number {
  const v1 = { x: a.x - at.x, y: a.y - at.y };
  const v2 = { x: b.x - at.x, y: b.y - at.y };
  const m = Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y);
  if (m === 0) return 180;
  const cos = Math.max(-1, Math.min(1, (v1.x * v2.x + v1.y * v2.y) / m));
  return (Math.acos(cos) * 180) / Math.PI;
}

/** Mean distance from resampled points to a closed polygon's edges. */
function polygonFitError(sampled: Pt[], polygon: Pt[]): number {
  // Trimmed mean: the closest 85% of points. A rounded corner's
  // points sit inside the sharp corner the hand meant, and scoring
  // them at full weight handed every well-rounded square to the
  // ellipse; a circle's bulge from its diamond simplification is
  // spread along every edge, so trimming does not rescue it.
  const distances: number[] = [];
  for (const p of sampled) {
    let best = Infinity;
    for (let i = 0; i < polygon.length; i += 1) {
      const a = polygon[i];
      const b = polygon[(i + 1) % polygon.length];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
      best = Math.min(best, Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy)));
    }
    distances.push(best);
  }
  distances.sort((a, b) => a - b);
  const kept = Math.max(1, Math.floor(distances.length * 0.85));
  let total = 0;
  for (let i = 0; i < kept; i += 1) total += distances[i];
  return total / kept;
}

/** Densify a polyline so the renderer, eraser and lasso see the same
 *  dense samples a hand would have left, corners kept exact. */
function densify(pts: Pt[], step = 0.008): Pt[] {
  const out: Pt[] = [];
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const n = Math.max(1, Math.ceil(dist(a, b) / step));
    for (let j = i === 1 ? 0 : 1; j <= n; j += 1) {
      out.push({ x: a.x + ((b.x - a.x) * j) / n, y: a.y + ((b.y - a.y) * j) / n });
    }
  }
  return out.length ? out : pts.slice();
}

const DEG = Math.PI / 180;

interface EllipseFit {
  centre: Pt;
  radiusX: number;
  radiusY: number;
  /** Rotation of the radiusX axis, radians. */
  theta: number;
  /** Trimmed mean distance from the sampled points to the ellipse. */
  trimmedDev: number;
}

/**
 * Fit an ellipse — centre, radii and rotation — minimising the
 * trimmed mean distance from the sampled points to the curve
 * (Nelder–Mead from the bounding-box and PCA starts, the better
 * kept). The bounding ellipse this replaced was axis-aligned, and a
 * hand ellipse is rarely axis-aligned: the wrist tilts it, the
 * bounding fit's radial error crossed the validity bar, and the
 * quadrilateral candidate won by invalidity — Eyad's circles
 * snapping to rectangles. Trimming the worst 15% is the robust
 * part: the closure hook and the one wobble spike are not the shape.
 * Distance is the first-order approximation |f| / |∇f| for
 * f = (u/rx)² + (v/ry)² − 1, exact on the curve and close near it,
 * which is the only place the score is read.
 */
function fitEllipse(sampledAll: Pt[], box: { x1: number; x2: number; y1: number; y2: number }): EllipseFit {
  const diag = Math.hypot(box.x2 - box.x1, box.y2 - box.y1);
  // Every second resampled point is plenty to place five parameters,
  // and the fit runs on the hold, on the main thread, where the
  // student is waiting for the snap: at 128 points and a strict
  // convergence bar it cost ~40ms a call, a visible hitch of its
  // own. Flat typed arrays, no per-evaluation allocation.
  const sampled = sampledAll.filter((_, i) => i % 2 === 0);
  const xs = Float64Array.from(sampled, (p) => p.x);
  const ys = Float64Array.from(sampled, (p) => p.y);
  const devs = new Float64Array(sampled.length);
  const objective = (par: number[]): number => {
    const [cx, cy, logRx, logRy, theta] = par;
    const rx = Math.exp(logRx);
    const ry = Math.exp(logRy);
    if (rx < 0.08 * diag || ry < 0.08 * diag || rx > 0.75 * diag || ry > 0.75 * diag) return 1e6;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    const invRx2 = 1 / (rx * rx);
    const invRy2 = 1 / (ry * ry);
    for (let i = 0; i < xs.length; i += 1) {
      const dx = xs[i] - cx;
      const dy = ys[i] - cy;
      const u = dx * cos + dy * sin;
      const v = -dx * sin + dy * cos;
      const f = u * u * invRx2 + v * v * invRy2 - 1;
      const gu = 2 * u * invRx2;
      const gv = 2 * v * invRy2;
      const grad = Math.sqrt(gu * gu + gv * gv);
      devs[i] = grad > 1e-9 ? Math.abs(f) / grad : Math.hypot(dx, dy);
    }
    devs.sort();
    const kept = Math.max(1, Math.floor(devs.length * 0.85));
    let total = 0;
    for (let i = 0; i < kept; i += 1) total += devs[i];
    // The centre stays near the box the hand actually reached; a
    // centre wandering off fits an arc of something else.
    const wander =
      Math.max(0, Math.abs(cx - (box.x1 + box.x2) / 2) - (box.x2 - box.x1) * 0.35) +
      Math.max(0, Math.abs(cy - (box.y1 + box.y2) / 2) - (box.y2 - box.y1) * 0.35);
    return total / kept + wander * 2;
  };
  const nelderMead = (start: number[], iterations: number): { par: number[]; value: number } => {
    const n = start.length;
    const steps = [0.01, 0.01, 0.08, 0.08, 0.15];
    let simplex = [start];
    for (let i = 0; i < n; i += 1) {
      const point = [...start];
      point[i] += steps[i];
      simplex.push(point);
    }
    let values = simplex.map(objective);
    for (let iter = 0; iter < iterations; iter += 1) {
      const order = values.map((_, i) => i).sort((a, b) => values[a] - values[b]);
      simplex = order.map((i) => simplex[i]);
      values = order.map((i) => values[i]);
      if (Math.abs(values[n] - values[0]) < 2e-6) break;
      const centroid = Array.from({ length: n }, (_, j) =>
        simplex.slice(0, n).reduce((sum, point) => sum + point[j], 0) / n);
      const worst = simplex[n];
      const reflected = centroid.map((c, j) => c + (c - worst[j]));
      const reflectedValue = objective(reflected);
      if (reflectedValue < values[0]) {
        const expanded = centroid.map((c, j) => c + 2 * (c - worst[j]));
        const expandedValue = objective(expanded);
        if (expandedValue < reflectedValue) {
          simplex[n] = expanded;
          values[n] = expandedValue;
        } else {
          simplex[n] = reflected;
          values[n] = reflectedValue;
        }
      } else if (reflectedValue < values[n - 1]) {
        simplex[n] = reflected;
        values[n] = reflectedValue;
      } else {
        const contracted = centroid.map((c, j) => c + 0.5 * (worst[j] - c));
        const contractedValue = objective(contracted);
        if (contractedValue < values[n]) {
          simplex[n] = contracted;
          values[n] = contractedValue;
        } else {
          for (let i = 1; i <= n; i += 1) {
            simplex[i] = simplex[i].map((v, j) => simplex[0][j] + 0.5 * (v - simplex[0][j]));
            values[i] = objective(simplex[i]);
          }
        }
      }
    }
    const best = values.indexOf(Math.min(...values));
    return { par: simplex[best], value: values[best] };
  };
  // PCA start: the axes a tilted ellipse actually lies on. Points
  // spread around an ellipse have variance rx²/2 along its axis, so
  // √2·σ estimates the radius before refinement.
  const mean = {
    x: sampled.reduce((s, p) => s + p.x, 0) / sampled.length,
    y: sampled.reduce((s, p) => s + p.y, 0) / sampled.length,
  };
  let sxx = 0, syy = 0, sxy = 0;
  for (const p of sampled) {
    sxx += (p.x - mean.x) ** 2;
    syy += (p.y - mean.y) ** 2;
    sxy += (p.x - mean.x) * (p.y - mean.y);
  }
  const pcaTheta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const pcaCos = Math.cos(pcaTheta);
  const pcaSin = Math.sin(pcaTheta);
  const sigma = (project: (p: Pt) => number) =>
    Math.sqrt(sampled.reduce((sum, p) => sum + project(p) ** 2, 0) / sampled.length);
  const starts = [
    [
      (box.x1 + box.x2) / 2,
      (box.y1 + box.y2) / 2,
      Math.log(Math.max(0.01, (box.x2 - box.x1) / 2)),
      Math.log(Math.max(0.01, (box.y2 - box.y1) / 2)),
      0,
    ],
    [
      mean.x,
      mean.y,
      Math.log(Math.max(0.01, sigma((p) => (p.x - mean.x) * pcaCos + (p.y - mean.y) * pcaSin) * Math.SQRT2)),
      Math.log(Math.max(0.01, sigma((p) => -(p.x - mean.x) * pcaSin + (p.y - mean.y) * pcaCos) * Math.SQRT2)),
      pcaTheta,
    ],
  ];
  // Coarse-to-fine: both starts briefly, then only the winner is
  // refined — the losing start's full run was half the fit's cost.
  const coarse = starts.map((start) => nelderMead(start, 60)).sort((a, b) => a.value - b.value)[0];
  const best = nelderMead(coarse.par, 90);
  const [cx, cy, logRx, logRy, theta] = best.par;
  return {
    centre: { x: cx, y: cy },
    radiusX: Math.exp(logRx),
    radiusY: Math.exp(logRy),
    theta,
    trimmedDev: best.value,
  };
}

/**
 * How much the stroke itself looks like it has corners: straight
 * runs (little turning over a window of the resampled path) plus
 * turning concentrated into a few places, against curvature spread
 * evenly all the way round. A rounded square scores high — its
 * sides are straight and its turning lives in four corner arcs; a
 * circle scores near zero. A tilted ellipse's long sides are
 * straightish too, which is why this only sets the margin the
 * quadrilateral must beat the ellipse by, never the winner alone:
 * the ellipse's fit on a true ellipse is far closer than any quad's.
 */
function cornerEvidence(sampled: Pt[]): number {
  const smoothed = sampled.map((_, i) => {
    let x = 0, y = 0, count = 0;
    for (let k = -4; k <= 4; k += 1) {
      const q = sampled[Math.min(sampled.length - 1, Math.max(0, i + k))];
      x += q.x;
      y += q.y;
      count += 1;
    }
    return { x: x / count, y: y / count };
  });
  const turnAt = (i: number, k: number): number => {
    const a = smoothed[i - k];
    const p = smoothed[i];
    const b = smoothed[i + k];
    const v1 = { x: p.x - a.x, y: p.y - a.y };
    const v2 = { x: b.x - p.x, y: b.y - p.y };
    const m = Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y);
    if (m === 0) return 0;
    const cos = Math.max(-1, Math.min(1, (v1.x * v2.x + v1.y * v2.y) / m));
    return (Math.acos(cos) * 180) / Math.PI;
  };
  let straight = 0;
  let judged = 0;
  for (let i = 8; i < smoothed.length - 8; i += 1) {
    judged += 1;
    if (turnAt(i, 8) < 14) straight += 1;
  }
  const segmentTurns: number[] = [];
  for (let i = 4; i + 8 < smoothed.length; i += 4) segmentTurns.push(turnAt(i + 4, 4));
  const totalTurn = segmentTurns.reduce((sum, t) => sum + t, 0) || 1;
  const concentrated =
    [...segmentTurns].sort((a, b) => b - a).slice(0, 8).reduce((sum, t) => sum + t, 0) / totalTurn;
  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
  return (
    0.5 * clamp01((straight / Math.max(1, judged) - 0.08) / 0.3) +
    0.5 * clamp01((concentrated - 0.32) / 0.25)
  );
}

/**
 * Recognise a finished stroke as a shape to snap to, or null to leave
 * it exactly as drawn. `flat` is page-normalised [x, y, …]; `aspect`
 * is the page's height / width.
 *
 * The guards are the feature: a stroke must be big enough not to be a
 * letter, closed enough to be a closed shape, and fit its candidate
 * closely. Anything else — a word, a check mark, a spiral, a wavy
 * underline — comes back null even when the student held still.
 */
function recognizePrepared(raw: Pt[], safeAspect: number): SmartShape | null {
  if (raw.length < 5) return null;
  // The hold itself leaves a cluster of jitter samples where the
  // pencil rested, spread over several millimetres. Collapse the
  // trailing cluster to its centroid so closure and endpoints are
  // judged on the drawing, not on the resting; same at the head,
  // where a hesitant start leaves the same blob.
  let pts = raw;
  const collapseEnd = (list: Pt[], fromEnd: boolean): Pt[] => {
    const end = fromEnd ? list[list.length - 1] : list[0];
    let cut = fromEnd ? list.length - 1 : 0;
    while (
      (fromEnd ? cut > 4 : cut < list.length - 5) &&
      dist(list[fromEnd ? cut - 1 : cut + 1], end) < 0.014
    ) cut += fromEnd ? -1 : 1;
    if (cut === (fromEnd ? list.length - 1 : 0)) return list;
    const cluster = fromEnd ? list.slice(cut) : list.slice(0, cut + 1);
    const centroid = {
      x: cluster.reduce((s, p) => s + p.x, 0) / cluster.length,
      y: cluster.reduce((s, p) => s + p.y, 0) / cluster.length,
    };
    return fromEnd ? [...list.slice(0, cut), centroid] : [centroid, ...list.slice(cut + 1)];
  };
  pts = collapseEnd(collapseEnd(pts, true), false);
  // Closure overshoot: the hand carries past the start corner along
  // the first edge before resting. That tail is not part of the
  // shape; cut the stroke where it first came back to its start.
  {
    const total = pathLength(pts);
    let travelled = 0;
    for (let i = 1; i < pts.length - 1; i += 1) {
      travelled += dist(pts[i - 1], pts[i]);
      if (travelled > 0.55 * total && dist(pts[i], pts[0]) < 0.025 && total - travelled < 0.3 * total) {
        pts = pts.slice(0, i + 1);
        break;
      }
    }
  }

  const length = pathLength(pts);
  const box = bounds(pts);
  const diag = Math.hypot(box.w, box.h);
  // Smaller than this is handwriting: a letter "o", a dot, a tick.
  if (length < 0.04 || diag < 0.055) return null;

  const finish = (kind: SmartShapeKind, clean: Pt[], score: number): SmartShape => ({
    kind,
    points: densify(clean).flatMap((p) => [p.x, p.y / safeAspect]),
    score,
  });

  // ── Arrow ──────────────────────────────────────────────────────────
  // Drawn in one stroke: shaft to the tip, back along one barb, and
  // (in the full form) back to the tip and out along the other. RDP
  // leaves exactly those corners. A check mark fails the barb-length
  // ratio (its long arm is the second segment), an "L" fails the
  // reversal angle, a "V" fails the ratio the other way.
  const arrow = ((): SmartShape | null => {
    // A bowed shaft leaves an extra RDP vertex at fine tolerance;
    // growing the tolerance (the same ladder the polygon candidate
    // uses) straightens the shaft on paper until the barb corners
    // are what remains. The ratio/angle guards below are unchanged,
    // so a check mark, an L and a V fail at every rung.
    for (const factor of [0.03, 0.05, 0.075]) {
    const verts = simplify(pts, Math.max(0.006, diag * factor));
    const build = (tail: Pt, tip: Pt, barbLength: number, score: number) => {
      const shaft = dist(tail, tip);
      const back = Math.atan2(tail.y - tip.y, tail.x - tip.x);
      const len = Math.max(0.16 * shaft, Math.min(0.4 * shaft, barbLength));
      const barb = (sign: number): Pt => ({
        x: tip.x + Math.cos(back + sign * 35 * DEG) * len,
        y: tip.y + Math.sin(back + sign * 35 * DEG) * len,
      });
      return finish("arrow", [tail, tip, barb(1), tip, barb(-1)], score);
    };
    const oneBarb = (tail: Pt, tip: Pt, barbEnd: Pt) => {
      const shaft = dist(tail, tip);
      const barbLength = dist(tip, barbEnd);
      if (shaft < 0.05) return null;
      if (barbLength < 0.13 * shaft || barbLength > 0.68 * shaft) return null;
      // The barb leaves the tip back toward the tail, folded against
      // the shaft: the interior angle at the tip is acute, where a
      // corner of handwriting (an "L", a "7") is near a right angle.
      const interior = angleAt(tip, tail, barbEnd);
      if (interior < 10 || interior > 75) return null;
      return build(tail, tip, barbLength, interior / 180);
    };
    if (verts.length === 3) { const hit = oneBarb(verts[0], verts[1], verts[2]); if (hit) return hit; continue; }
    if (verts.length === 5) {
      const [tail, tip, barb1, tipAgain, barb2] = verts;
      const shaft = dist(tail, tip);
      if (shaft < 0.05 || dist(tip, tipAgain) > 0.35 * shaft) return null;
      const first = oneBarb(tail, tip, barb1);
      if (!first) return null;
      const barbLength = (dist(tip, barb1) + dist(tipAgain, barb2)) / 2;
      if (dist(tipAgain, barb2) < 0.12 * shaft || dist(tipAgain, barb2) > 0.7 * shaft) return null;
      const midTip = { x: (tip.x + tipAgain.x) / 2, y: (tip.y + tipAgain.y) / 2 };
      return build(tail, midTip, barbLength, first.score);
    }
    }
    return null;
  })();
  if (arrow) return arrow;

  // ── Straight line ──────────────────────────────────────────────────
  // PCA through the resampled points; the stroke must hug the chord
  // and not wander or backtrack. Near-horizontal and near-vertical
  // lines snap to the axis, the way a ruled underline should; a
  // deliberate diagonal keeps its fitted angle.
  const start = pts[0];
  const end = pts[pts.length - 1];
  const chord = dist(start, end);
  if (chord >= 0.035 && length / chord <= 1.9) {
    const sampled = resample(pts, 48);
    const cx = sampled.reduce((s, p) => s + p.x, 0) / sampled.length;
    const cy = sampled.reduce((s, p) => s + p.y, 0) / sampled.length;
    let sxx = 0, syy = 0, sxy = 0;
    for (const p of sampled) {
      sxx += (p.x - cx) ** 2;
      syy += (p.y - cy) ** 2;
      sxy += (p.x - cx) * (p.y - cy);
    }
    const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const dir = { x: Math.cos(theta), y: Math.sin(theta) };
    let maxDev = 0;
    let sumDev = 0;
    for (const p of sampled) {
      const dev = Math.abs((p.x - cx) * dir.y - (p.y - cy) * dir.x);
      maxDev = Math.max(maxDev, dev);
      sumDev += dev;
    }
    const meanDev = sumDev / sampled.length;
    // Path length alone cannot judge a line: sample jitter inflates
    // it far past the chord on a short stroke. What a line never
    // does is travel backwards along itself, so measure that.
    let backtrack = 0;
    let prevT = -Infinity;
    for (const p of sampled) {
      const t = (p.x - cx) * dir.x + (p.y - cy) * dir.y;
      if (t < prevT) backtrack += prevT - t;
      prevT = Math.max(prevT, t);
    }
    if (
      maxDev <= Math.max(0.011, chord * 0.055) &&
      meanDev <= Math.max(0.0038, chord * 0.02) &&
      backtrack <= 0.12 * chord
    ) {
      const project = (p: Pt) => (p.x - cx) * dir.x + (p.y - cy) * dir.y;
      const t0 = project(start);
      const t1 = project(end);
      const angle = Math.atan2(Math.abs(dir.y), Math.abs(dir.x));
      const snapAxis = angle <= 7.5 * DEG ? "h" : angle >= 82.5 * DEG ? "v" : null;
      const a = snapAxis === "h"
        ? { x: cx + t0 * Math.sign(dir.x || 1), y: cy }
        : snapAxis === "v"
          ? { x: cx, y: cy + t0 * Math.sign(dir.y || 1) }
          : { x: cx + dir.x * t0, y: cy + dir.y * t0 };
      const b = snapAxis === "h"
        ? { x: cx + t1 * Math.sign(dir.x || 1), y: cy }
        : snapAxis === "v"
          ? { x: cx, y: cy + t1 * Math.sign(dir.y || 1) }
          : { x: cx + dir.x * t1, y: cy + dir.y * t1 };
      return finish("line", [a, b], meanDev / chord);
    }
  }

  // ── Closed shapes ──────────────────────────────────────────────────
  const closure = dist(start, end);
  // The gap a hand leaves is measured against the shape it was
  // drawing, not its short side: a wide oval started at the top
  // and stopped 12% short ends a long way from its start along the
  // long axis — 0.16 of the page on a 0.47×0.17 oval — and a limit
  // set by the short side alone refused it before the ellipse fit
  // ever saw it, however perfectly the stroke hugged one. The long
  // side sets a second limit; angular coverage and fit error below
  // are what keep a C-arc or a letter from walking through it.
  if (closure > Math.max(0.05, 0.62 * Math.min(box.w, box.h), 0.48 * Math.max(box.w, box.h))) return null;
  if (box.w < 0.028 || box.h < 0.024) return null;

  const sampled = resample(pts, 128);
  // How far the hand travelled, measured on a lightly smoothed
  // path. Raw length counts every jitter zigzag: a fast, rough
  // circle's samples inflated it to 1.64× the fitted perimeter,
  // which failed the ellipse's length bar and handed the stroke
  // to the quadrilateral by invalidity. Smoothing over a few
  // resampled points removes the zigzag and keeps the travel —
  // a spiral or scribble is still far longer than its perimeter.
  const travelled = pathLength(
    sampled.map((_, i) => {
      let x = 0, y = 0, count = 0;
      for (let k = -2; k <= 2; k += 1) {
        const q = sampled[Math.min(sampled.length - 1, Math.max(0, i + k))];
        x += q.x;
        y += q.y;
        count += 1;
      }
      return { x: x / count, y: y / count };
    }),
  );
  // A closed outline's length is about its perimeter. Much longer is
  // a spiral or a scribble that happened to end near its start.
  const perimeterScale = box.w + box.h;
  if (travelled < 0.92 * perimeterScale || travelled > 2.9 * perimeterScale) return null;

  // Ellipse candidate: a fitted ellipse (centre, radii, rotation —
  // see fitEllipse), judged by trimmed distance to the curve, plus
  // angular coverage in the ellipse's own frame so an arc that
  // closes with a chord is not one. Percentile bounds seed the fit
  // and the rectangle candidate below, so one wobble spike cannot
  // inflate either.
  const percentile = (values: number[], q: number) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];
  };
  const x1 = percentile(sampled.map((p) => p.x), 0.01);
  const x2 = percentile(sampled.map((p) => p.x), 0.99);
  const y1 = percentile(sampled.map((p) => p.y), 0.01);
  const y2 = percentile(sampled.map((p) => p.y), 0.99);
  const fit = fitEllipse(sampled, { x1, x2, y1, y2 });
  const centre = fit.centre;
  let radiusX = fit.radiusX;
  let radiusY = fit.radiusY;
  const ellipseTheta = fit.theta;
  let radialError = 0;
  const bins = new Set<number>();
  const fitCos = Math.cos(ellipseTheta);
  const fitSin = Math.sin(ellipseTheta);
  for (const p of sampled) {
    const dx = p.x - centre.x;
    const dy = p.y - centre.y;
    const nx = (dx * fitCos + dy * fitSin) / radiusX;
    const ny = (-dx * fitSin + dy * fitCos) / radiusY;
    radialError += Math.abs(Math.hypot(nx, ny) - 1);
    bins.add(Math.floor(((Math.atan2(ny, nx) + Math.PI) / (2 * Math.PI)) * 16) % 16);
  }
  radialError /= sampled.length;
  const ellipsePerimeter = Math.PI * (radiusX + radiusY);
  const meanRadialDev = radialError * ((radiusX + radiusY) / 2);
  const ellipseScore = fit.trimmedDev / diag;
  const ellipseValid =
    (radialError <= 0.13 || meanRadialDev <= 0.0075) && bins.size >= 12 &&
    travelled / ellipsePerimeter >= 0.62 && travelled / ellipsePerimeter <= 1.4;
  // Plausible is the bar for competing, valid the bar for standing
  // alone: a noisy or squarish circle can miss the strict radial
  // bar while still hugging its fitted ellipse far closer than any
  // quadrilateral hugs it, and it must not lose by invalidity.
  const ellipsePlausible =
    bins.size >= 12 && ellipseScore <= 0.048 &&
    travelled / ellipsePerimeter >= 0.62 && travelled / ellipsePerimeter <= 1.4;

  // Polygon candidate: RDP at growing tolerance until the ring is a
  // triangle or a quadrilateral, then judged by how closely the raw
  // stroke hugs that polygon — which is what stops a circle, whose
  // coarse simplification is a diamond, becoming a rectangle: the
  // hand's points bulge far from the diamond's chords.
  let polygon: { kind: "triangle" | "rectangle"; verts: Pt[]; score: number } | null = null;
  for (const factor of [0.028, 0.045, 0.065, 0.09, 0.12]) {
    const ring = simplify(pts, diag * factor);
    let verts = ring.length > 1 && dist(ring[0], ring[ring.length - 1]) < diag * 0.08
      ? ring.slice(0, -1)
      : ring;
    // Merge near-duplicate corners and drop near-collinear ones.
    verts = verts.filter((v, i) => i === 0 || dist(v, verts[i - 1]) > diag * 0.05);
    let changed = true;
    while (changed && verts.length > 3) {
      changed = false;
      for (let i = 0; i < verts.length; i += 1) {
        const prev = verts[(i + verts.length - 1) % verts.length];
        const next = verts[(i + 1) % verts.length];
        if (angleAt(verts[i], prev, next) > 162) {
          verts = verts.filter((_, j) => j !== i);
          changed = true;
          break;
        }
      }
    }
    // A shape stopped short of closing leaves five RDP vertices:
    // the corners plus an endpoint on an edge. Dropping either
    // endpoint recovers the ring the hand was drawing; the fit
    // score judges whether that recovery is honest.
    // The percentile bounding box is a candidate too: a rounded
    // rectangle's RDP vertices lie on its corner arcs, so the
    // polygon through them cuts the corners it should restore,
    // while the box the hand actually reached is the rectangle.
    // A circle's box fits far worse than its ellipse, so the
    // score comparison below keeps the two apart.
    const candidateSets = [
      verts,
      verts.slice(1),
      verts.slice(0, -1),
      [
        { x: x1, y: y1 },
        { x: x2, y: y1 },
        { x: x2, y: y2 },
        { x: x1, y: y2 },
      ],
    ];
    // Rounded corners leave RDP more than four vertices — the arc
    // is several short runs. The canonical-polygon step from the
    // $1 family: keep the sharpest-turning vertices as the corners
    // and let the fit score judge them. A circle's sharpest four
    // are its diamond, which the ellipse out-scores; a rounded
    // square's are its corners, which nothing else explains.
    if (verts.length > 4) {
      const bySharpness = verts
        .map((v, i) => ({ i, angle: angleAt(v, verts[(i + verts.length - 1) % verts.length], verts[(i + 1) % verts.length]) }))
        .sort((a, b) => a.angle - b.angle);
      for (const keep of [4, 3]) {
        const chosen = new Set(bySharpness.slice(0, keep).map((entry) => entry.i));
        candidateSets.push(verts.filter((_, i) => chosen.has(i)));
      }
    }
    for (const verts of candidateSets) {
    if (verts.length !== 3 && verts.length !== 4) continue;
    const fit = polygonFitError(sampled, verts) / diag;
    if (fit > 0.065) continue;
    if (verts.length === 3) {
      const sides = [dist(verts[0], verts[1]), dist(verts[1], verts[2]), dist(verts[2], verts[0])];
      const area = Math.abs(
        (verts[1].x - verts[0].x) * (verts[2].y - verts[0].y) -
        (verts[2].x - verts[0].x) * (verts[1].y - verts[0].y),
      ) / 2;
      if (Math.min(...sides) < 0.22 * diag || area < 0.12 * box.w * box.h) continue;
      // Level a near-horizontal base / near-vertical side: that is
      // what the hand was aiming at.
      const clean = verts.map((v) => ({ ...v }));
      for (let i = 0; i < 3; i += 1) {
        const a = clean[i];
        const b = clean[(i + 1) % 3];
        const angle = Math.atan2(Math.abs(b.y - a.y), Math.abs(b.x - a.x));
        if (angle <= 6 * DEG) { const y = (a.y + b.y) / 2; a.y = y; b.y = y; }
        else if (angle >= 84 * DEG) { const x = (a.x + b.x) / 2; a.x = x; b.x = x; }
      }
      if (!polygon || fit < polygon.score) {
        polygon = { kind: "triangle", verts: [...clean, clean[0]], score: fit };
      }
      continue;
    }
    const angles = verts.map((v, i) =>
      angleAt(v, verts[(i + 3) % 4], verts[(i + 1) % 4]));
    if (angles.some((a) => a < 48 || a > 132)) continue;
    const sides = verts.map((v, i) => dist(v, verts[(i + 1) % 4]));
    if (Math.min(sides[0], sides[2]) / Math.max(sides[0], sides[2]) < 0.38) continue;
    if (Math.min(sides[1], sides[3]) / Math.max(sides[1], sides[3]) < 0.38) continue;
    // Regularise: centre plus averaged half-edge vectors, so opposite
    // sides come out parallel and equal however wobbly the hand was.
    const c = {
      x: verts.reduce((s, v) => s + v.x, 0) / 4,
      y: verts.reduce((s, v) => s + v.y, 0) / 4,
    };
    let u = {
      x: (verts[1].x - verts[0].x + (verts[2].x - verts[3].x)) / 4,
      y: (verts[1].y - verts[0].y + (verts[2].y - verts[3].y)) / 4,
    };
    let v = {
      x: (verts[3].x - verts[0].x + (verts[2].x - verts[1].x)) / 4,
      y: (verts[3].y - verts[0].y + (verts[2].y - verts[1].y)) / 4,
    };
    // Near-axis-aligned rectangles snap to the page axes.
    const uAngle = Math.atan2(Math.abs(u.y), Math.abs(u.x));
    if (uAngle <= 8 * DEG) {
      u = { x: Math.hypot(u.x, u.y), y: 0 };
      v = { x: 0, y: Math.hypot(v.x, v.y) };
    } else if (uAngle >= 82 * DEG) {
      const swap = u;
      u = { x: Math.hypot(v.x, v.y), y: 0 };
      v = { x: 0, y: Math.hypot(swap.x, swap.y) };
    }
    const corners = [
      { x: c.x - u.x - v.x, y: c.y - u.y - v.y },
      { x: c.x + u.x - v.x, y: c.y + u.y - v.y },
      { x: c.x + u.x + v.x, y: c.y + u.y + v.y },
      { x: c.x - u.x + v.x, y: c.y - u.y + v.y },
    ];
    if (!polygon || fit < polygon.score) {
      polygon = { kind: "rectangle", verts: [...corners, corners[0]], score: fit };
    }
    }
  }

  // The closer fit wins, with both scores in the same units: mean
  // distance from the hand's points to the candidate, over the
  // diagonal. (Comparing polygon fit/diag against the ellipse's
  // dimensionless radial error, as before, systematically handed
  // rounded and small squares to the ellipse.) A circle's points
  // bulge ~0.04 of the diagonal from its diamond simplification
  // while hugging the ellipse; a rounded square hugs its rectangle
  // and sits far inside its fitted ellipse at the corners.
  //
  // The quadrilateral must beat a plausible ellipse on score, by a
  // margin the stroke's own corner evidence sets: straight runs and
  // turning concentrated at four corners (a rounded square, or a
  // small answer-box square whose wobble is large against its size)
  // let it win at 0.95× the ellipse's score, while curvature spread
  // all the way round (a squarish hand circle, whose sides flattened
  // where the hand turned) makes it win at 0.5× or not at all. It never
  // wins merely because the ellipse missed the stricter validity
  // bar — that was the tilted/noisy circle becoming a rectangle.
  if (polygon) {
    const margin = polygon.kind === "rectangle"
      ? 0.5 + 0.45 * cornerEvidence(sampled)
      : 0.85;
    if (!ellipsePlausible || polygon.score <= ellipseScore * margin) {
      return finish(polygon.kind, polygon.verts, polygon.score);
    }
  }
  if (ellipseValid || ellipsePlausible) {
    // Near-circular snaps to a true circle; a deliberate ellipse
    // keeps its radii and the tilt the hand gave it.
    const ratio = radiusX / radiusY;
    if (ratio >= 0.88 && ratio <= 1.14) {
      const r = (radiusX + radiusY) / 2;
      radiusX = r;
      radiusY = r;
    }
    const ring: Pt[] = [];
    const steps = 72;
    for (let i = 0; i <= steps; i += 1) {
      const t = (i / steps) * 2 * Math.PI;
      const u = Math.cos(t) * radiusX;
      const v = Math.sin(t) * radiusY;
      ring.push({
        x: centre.x + u * fitCos - v * fitSin,
        y: centre.y + u * fitSin + v * fitCos,
      });
    }
    return finish("ellipse", ring, radialError);
  }
  if (polygon) return finish(polygon.kind, polygon.verts, polygon.score);
  return null;
}

/**
 * Recognise a held stroke, trying the stroke as drawn first and
 * then with its tail trimmed. The tail is where a real hand spoils
 * an otherwise plain shape: the hook as the pen decelerates into
 * the hold, the drift while it rests there. $1-style recognisers
 * score the closest candidate rather than demanding the whole
 * sample stream be the shape; trimming the last few percent of
 * path and re-scoring is that idea applied to the one place the
 * gesture itself adds ink. A trimmed match is only used when the
 * full stroke matches nothing, and it must pass every guard the
 * full stroke would — a word, a check mark and a wavy underline
 * stay themselves at every trim.
 */
export function recognizeSmartShape(flat: number[], aspect = 1.294): SmartShape | null {
  const safeAspect = Number.isFinite(aspect) && aspect > 0.2 && aspect < 5 ? aspect : 1.294;
  const raw: Pt[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const x = flat[i];
    const y = flat[i + 1] * safeAspect;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (!raw.length || dist(raw[raw.length - 1], { x, y }) > 1e-5) raw.push({ x, y });
  }
  if (raw.length < 5) return null;
  const whole = recognizePrepared(raw, safeAspect);
  if (whole) return whole;
  const total = pathLength(raw);
  if (total <= 0) return null;
  for (const keepFraction of [0.94, 0.88]) {
    const budget = total * keepFraction;
    let travelled = 0;
    let cut = raw.length;
    for (let i = 1; i < raw.length; i += 1) {
      travelled += dist(raw[i - 1], raw[i]);
      if (travelled >= budget) {
        cut = i + 1;
        break;
      }
    }
    if (cut < 5 || cut >= raw.length) continue;
    const trimmed = recognizePrepared(raw.slice(0, cut), safeAspect);
    if (trimmed) return trimmed;
  }
  return null;
}

/**
 * Light smoothing for an ordinary stroke: one corner-preserving pass
 * that removes sample jitter and nothing else. Points where the hand
 * turned sharply (a letter's hook, a dot's return) do not move at
 * all; everywhere else the move is capped at about half a point on
 * the page, so the letter keeps its shape and the pressure/tilt
 * samples stay aligned with the points they were recorded at — the
 * count never changes. The rendered outline's streamline does the
 * rest; this only stops the stored centreline carrying the tremor.
 */
export function smoothSmartStroke(flat: number[], aspect = 1.294): number[] {
  const safeAspect = Number.isFinite(aspect) && aspect > 0.2 && aspect < 5 ? aspect : 1.294;
  const count = Math.floor(flat.length / 2);
  if (count < 5) return flat.slice();
  const pts: Pt[] = [];
  for (let i = 0; i < count; i += 1) pts.push({ x: flat[i * 2], y: flat[i * 2 + 1] * safeAspect });
  const cap = 0.0011;
  const out = pts.map((p) => ({ ...p }));
  for (let i = 1; i < count - 1; i += 1) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const next = pts[i + 1];
    const turn = 180 - angleAt(cur, prev, next);
    if (turn > 38) continue;
    let dx = 0.25 * prev.x + 0.5 * cur.x + 0.25 * next.x - cur.x;
    let dy = 0.25 * prev.y + 0.5 * cur.y + 0.25 * next.y - cur.y;
    const move = Math.hypot(dx, dy);
    if (move > cap) {
      dx *= cap / move;
      dy *= cap / move;
    }
    out[i] = { x: cur.x + dx, y: cur.y + dy };
  }
  return out.flatMap((p) => [p.x, p.y / safeAspect]);
}

/** Isotropic points from a flat normalised stroke, or null if unusable. */
function isotropicPoints(flat: number[], aspect: number): Pt[] | null {
  const safeAspect = Number.isFinite(aspect) && aspect > 0.2 && aspect < 5 ? aspect : 1.294;
  const pts: Pt[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const x = flat[i];
    const y = flat[i + 1] * safeAspect;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (!pts.length || dist(pts[pts.length - 1], { x, y }) > 1e-5) pts.push({ x, y });
  }
  return pts.length >= 5 ? pts : null;
}

/**
 * Direction reversals along one axis: how many times the hand turned
 * back after travelling a real fraction of the stroke's extent.
 * Jitter and letter humps retreat a few percent; a scratch-out
 * retreats across the whole word, every pass. The first significant
 * travel only sets the direction — it is not itself a reversal,
 * whichever end the hand started from.
 */
function axisReversals(values: number[], extent: number): number {
  if (extent <= 0 || !values.length) return 0;
  const retreat = 0.38 * extent;
  let trend = 0;
  let extreme = values[0];
  let reversals = 0;
  for (const value of values) {
    if (trend === 0) {
      if (value - extreme > retreat) {
        trend = 1;
        extreme = value;
      } else if (extreme - value > retreat) {
        trend = -1;
        extreme = value;
      }
      continue;
    }
    if (trend > 0) {
      extreme = Math.max(extreme, value);
      if (extreme - value > retreat) {
        reversals += 1;
        trend = -1;
        extreme = value;
      }
    } else {
      extreme = Math.min(extreme, value);
      if (value - extreme > retreat) {
        reversals += 1;
        trend = 1;
        extreme = value;
      }
    }
  }
  return reversals;
}

/**
 * Is this stroke a scratch-out scribble? Apple Notes erases when the
 * student scratches back and forth over writing and then holds the
 * pencil down; GoodNotes erases on the scribble alone, which its own
 * reviewers note sometimes eats real writing. The hold is kept here
 * as the intent signal (the caller only asks on hold), and the
 * geometry still has to be unmistakably a scribble:
 *
 * - back-and-forth: at least three full reversals along the stroke's
 *   main axis inside a tight band, path length several times the
 *   extent — a double underline (two reversals) is emphasis, not
 *   erasing, and stays;
 * - or a tight zigzag across the writing: repeated full-amplitude
 *   teeth with sharp turns, the Scribble delete gesture.
 *
 * A written word fails both: it progresses along its axis without
 * reversing across it, and its humps are neither full-amplitude nor
 * sharp. Cursive loops backtrack only a letter's width, far under
 * the reversal retreat. Cross-hatching held still over ink does
 * count — it is geometrically a scribble — which is why the toggle
 * exists.
 */
export function isScribbleStroke(flat: number[], aspect = 1.294): boolean {
  const raw = isotropicPoints(flat, aspect);
  if (!raw) return false;
  const length = pathLength(raw);
  if (length < 0.09) return false;
  const sampled = resample(raw, 96);
  const cx = sampled.reduce((s, p) => s + p.x, 0) / sampled.length;
  const cy = sampled.reduce((s, p) => s + p.y, 0) / sampled.length;
  let sxx = 0, syy = 0, sxy = 0;
  for (const p of sampled) {
    sxx += (p.x - cx) ** 2;
    syy += (p.y - cy) ** 2;
    sxy += (p.x - cx) * (p.y - cy);
  }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const axis = { x: Math.cos(theta), y: Math.sin(theta) };
  const alongAxis = sampled.map((p) => (p.x - cx) * axis.x + (p.y - cy) * axis.y);
  const acrossAxis = sampled.map((p) => -(p.x - cx) * axis.y + (p.y - cy) * axis.x);
  const extentAlong = Math.max(...alongAxis) - Math.min(...alongAxis);
  const extentAcross = Math.max(...acrossAxis) - Math.min(...acrossAxis);
  if (extentAlong < 0.032) return false;

  const box = bounds(raw);
  const diag = Math.hypot(box.w, box.h);
  const verts = simplify(raw, Math.max(0.003, diag * 0.02));
  let sharpTurns = 0;
  for (let i = 1; i < verts.length - 1; i += 1) {
    if (angleAt(verts[i], verts[i - 1], verts[i + 1]) < 85) sharpTurns += 1;
  }

  const reversalsAlong = axisReversals(alongAxis, extentAlong);
  // Three full passes always count. Two count when the passes are
  // spread across a real band — a scratch over a word — while a
  // double underline's two reversals hug one line (across/along
  // under a tenth) and stay emphasis.
  if (
    (reversalsAlong >= 3 || (reversalsAlong >= 2 && extentAcross >= 0.09 * extentAlong)) &&
    length >= 2.3 * extentAlong &&
    extentAcross <= 0.75 * extentAlong &&
    sharpTurns >= 2
  ) return true;

  // Zigzag across the writing: teeth that reach both edges of their
  // band, again and again, while progressing along it.
  const reversalsAcross = axisReversals(acrossAxis, extentAcross);
  const low = Math.min(...acrossAxis);
  const high = Math.max(...acrossAxis);
  let fullTeeth = 0;
  for (let i = 1; i < acrossAxis.length - 1; i += 1) {
    const isExtreme =
      (acrossAxis[i] >= acrossAxis[i - 1] && acrossAxis[i] >= acrossAxis[i + 1]) ||
      (acrossAxis[i] <= acrossAxis[i - 1] && acrossAxis[i] <= acrossAxis[i + 1]);
    if (!isExtreme) continue;
    if (acrossAxis[i] - low <= 0.18 * extentAcross || high - acrossAxis[i] <= 0.18 * extentAcross) {
      fullTeeth += 1;
    }
  }
  if (
    reversalsAcross >= 3 &&
    extentAcross >= 0.15 * extentAlong &&
    length >= 1.8 * extentAlong &&
    sharpTurns >= 3 &&
    fullTeeth >= 3
  ) return true;

  // The canonical zigzag at a hand's pitch over a word is wider
  // than it is tall, so its path is barely longer than its extent
  // and its teeth are obtuse — the length/sharpness guards above
  // refused exactly the gesture GoodNotes illustrates. What sets
  // it apart from cursive humps is that its teeth are straight
  // runs between peaks: fit the polyline through the alternating
  // extremes and the hand's points hug it, where a sine-like word
  // bulges away from every chord.
  if (extentAcross < 0.12 * extentAlong || length < 1.08 * extentAlong) return false;
  const extremes: Array<{ along: number; across: number }> = [];
  let seeking: "high" | "low" | null = null;
  let extremeIndex = 0;
  for (let i = 0; i < acrossAxis.length; i += 1) {
    if (seeking === null) {
      extremeIndex = i;
      if (acrossAxis[i] - low >= 0.75 * extentAcross) seeking = "high";
      else if (high - acrossAxis[i] >= 0.75 * extentAcross) seeking = "low";
      continue;
    }
    const better = seeking === "high"
      ? acrossAxis[i] >= acrossAxis[extremeIndex]
      : acrossAxis[i] <= acrossAxis[extremeIndex];
    if (better) extremeIndex = i;
    const retreated = seeking === "high"
      ? acrossAxis[extremeIndex] - acrossAxis[i] >= 0.55 * extentAcross
      : acrossAxis[i] - acrossAxis[extremeIndex] >= 0.55 * extentAcross;
    if (retreated) {
      extremes.push({ along: alongAxis[extremeIndex], across: acrossAxis[extremeIndex] });
      seeking = seeking === "high" ? "low" : "high";
      extremeIndex = i;
    }
  }
  if (seeking !== null) {
    extremes.push({ along: alongAxis[extremeIndex], across: acrossAxis[extremeIndex] });
  }
  if (extremes.length < 4) return false;
  let deviation = 0;
  for (let i = 0; i < sampled.length; i += 1) {
    let best = Infinity;
    for (let j = 1; j < extremes.length; j += 1) {
      const a = extremes[j - 1];
      const b = extremes[j];
      const dx = b.along - a.along;
      const dy = b.across - a.across;
      const len2 = dx * dx + dy * dy;
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1,
        ((alongAxis[i] - a.along) * dx + (acrossAxis[i] - a.across) * dy) / len2));
      best = Math.min(best, Math.hypot(alongAxis[i] - (a.along + t * dx), acrossAxis[i] - (a.across + t * dy)));
    }
    deviation += best;
  }
  deviation /= sampled.length;
  return deviation <= 0.055 * extentAcross;
}

/**
 * Which existing strokes a scribble covers, as indices into `marks`.
 * Whole strokes go, the way Osler's eraser already works: a stroke
 * mostly inside the scribbled area, or centred in it with a real
 * share inside. A dot outside the area stays — GoodNotes behaves
 * the same and tells the student to cover it — and a long stroke
 * merely passing through the area stays too, however much of the
 * scribble it crosses.
 */
export function scribbleEraseTargets(
  scribbleFlat: number[],
  marks: Array<{ points: number[] }>,
  aspect = 1.294,
): number[] {
  const safeAspect = Number.isFinite(aspect) && aspect > 0.2 && aspect < 5 ? aspect : 1.294;
  const scribble: Pt[] = [];
  for (let i = 0; i + 1 < scribbleFlat.length; i += 2) {
    scribble.push({ x: scribbleFlat[i], y: scribbleFlat[i + 1] });
  }
  if (scribble.length < 2) return [];
  const box = bounds(scribble);
  const scribbleDiag = Math.hypot(box.w, box.h * safeAspect);
  const padX = Math.max(0.012, box.w * 0.08);
  const padY = Math.max(0.012 / safeAspect, box.h * 0.15);
  const area = {
    minX: box.minX - padX,
    maxX: box.maxX + padX,
    minY: box.minY - padY,
    maxY: box.maxY + padY,
  };
  const targets: number[] = [];
  marks.forEach((mark, index) => {
    const count = Math.floor(mark.points.length / 2);
    if (!count) return;
    let inside = 0;
    let sumX = 0;
    let sumY = 0;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < count; i += 1) {
      const x = mark.points[i * 2];
      const y = mark.points[i * 2 + 1];
      sumX += x;
      sumY += y;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      if (x >= area.minX && x <= area.maxX && y >= area.minY && y <= area.maxY) inside += 1;
    }
    const fraction = inside / count;
    const markDiag = Math.hypot(maxX - minX, (maxY - minY) * safeAspect);
    // A stroke far bigger than the scribble is passing through it,
    // not sitting under it, unless the scribble covers nearly all
    // of it anyway.
    if (markDiag > 2.2 * scribbleDiag && fraction < 0.8) return;
    const centreInside =
      sumX / count >= area.minX && sumX / count <= area.maxX &&
      sumY / count >= area.minY && sumY / count <= area.maxY;
    if (fraction >= 0.4 || (centreInside && fraction >= 0.2)) targets.push(index);
  });
  return targets;
}
