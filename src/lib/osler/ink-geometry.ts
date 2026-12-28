/**
 * The geometry three tools need, in one place and without a DOM.
 *
 * An eraser has to answer "is the pencil on this stroke", a lasso has to
 * answer "is this stroke inside the loop I just drew", and a ruler has to
 * answer "where does the straight line end". pdf.js cannot answer any of them:
 * its ink editors are opaque, which is why the eraser, lasso and ruler were
 * blocked behind these four functions.
 *
 * Everything here works in the PDF page's own coordinate space, the same one
 * `InkStroke` uses, so a hit at 40% zoom on a phone and at 200% on an iPad
 * gives the same answer. Callers convert once, at the edge.
 */

import type { InkStroke } from "./annotations";

export interface Point {
  x: number;
  y: number;
}

/** Distance from a point to the segment a–b. */
export function distanceToSegment(point: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  if (length === 0) return Math.hypot(point.x - a.x, point.y - a.y);
  let t = ((point.x - a.x) * dx + (point.y - a.y) * dy) / length;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

/**
 * How far a point is from a stroke, in page units. A single-sample stroke (a
 * tap with the pen) is a dot, not nothing: it is still erasable.
 */
export function distanceToStroke(stroke: InkStroke, point: Point): number {
  const { points } = stroke;
  const count = Math.floor(points.length / 2);
  if (count === 0) return Number.POSITIVE_INFINITY;
  if (count === 1) return Math.hypot(point.x - points[0], point.y - points[1]);
  let best = Number.POSITIVE_INFINITY;
  for (let i = 1; i < count; i += 1) {
    const a = { x: points[(i - 1) * 2], y: points[(i - 1) * 2 + 1] };
    const b = { x: points[i * 2], y: points[i * 2 + 1] };
    const distance = distanceToSegment(point, a, b);
    if (distance < best) best = distance;
  }
  return best;
}

/**
 * The stroke under the pencil, if any. `reach` is the tolerance in page units
 * and should be the drawn width plus a finger's slack, never a fixed pixel
 * count: at 200% zoom a fixed pixel reach becomes a tenth of what it was.
 * The nearest stroke wins, so a stroke drawn over another is the one erased.
 */
export function strokeUnder(strokes: InkStroke[], point: Point, reach: number): number {
  let best = -1;
  let bestDistance = reach;
  for (let i = 0; i < strokes.length; i += 1) {
    const distance = distanceToStroke(strokes[i], point);
    if (distance <= bestDistance) {
      bestDistance = distance;
      best = i;
    }
  }
  return best;
}

/** Even-odd test: is the point inside the loop the lasso drew? */
export function pointInPolygon(polygon: Point[], point: Point): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const a = polygon[i];
    const b = polygon[j];
    const crosses = a.y > point.y !== b.y > point.y;
    if (!crosses) continue;
    const x = a.x + ((point.y - a.y) / (b.y - a.y)) * (b.x - a.x);
    if (point.x < x) inside = !inside;
  }
  return inside;
}

/**
 * Does the lasso catch this stroke? Any sample inside the loop is enough,
 * because a student loops a word and expects the stroke through it to come
 * with it. A stroke that merely passes through the loop without a sample
 * inside is missed, which is why the caller samples densely on the way in.
 */
export function strokeInPolygon(stroke: InkStroke, polygon: Point[]): boolean {
  const { points } = stroke;
  const count = Math.floor(points.length / 2);
  for (let i = 0; i < count; i += 1) {
    if (pointInPolygon(polygon, { x: points[i * 2], y: points[i * 2 + 1] })) return true;
  }
  return false;
}

/** Every stroke the lasso catches, in the order they were drawn. */
export function strokesInPolygon(strokes: InkStroke[], polygon: Point[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < strokes.length; i += 1) {
    if (strokeInPolygon(strokes[i], polygon)) out.push(i);
  }
  return out;
}

/** The lasso's own path, simplified for storage and for the even-odd test. */
export function simplifyPolygon(polygon: Point[], tolerance = 0): Point[] {
  if (polygon.length <= 2 || tolerance <= 0) return polygon.slice();
  const flat: number[] = [];
  for (const point of polygon) flat.push(point.x, point.y);
  const keep: Point[] = [];
  const stack: Array<[number, number]> = [[0, polygon.length - 1]];
  const kept = new Uint8Array(polygon.length);
  kept[0] = 1;
  kept[polygon.length - 1] = 1;
  while (stack.length) {
    const [from, to] = stack.pop() as [number, number];
    let worst = -1;
    let worstIndex = -1;
    for (let i = from + 1; i < to; i += 1) {
      const distance = distanceToSegment(polygon[i], polygon[from], polygon[to]);
      if (distance > worst) {
        worst = distance;
        worstIndex = i;
      }
    }
    if (worstIndex >= 0 && worst > tolerance) {
      kept[worstIndex] = 1;
      stack.push([from, worstIndex], [worstIndex, to]);
    }
  }
  for (let i = 0; i < polygon.length; i += 1) if (kept[i]) keep.push(polygon[i]);
  return keep;
}

const SNAP = Math.PI / 36; // 5 degrees

/**
 * Where a ruled line ends. The line always starts where the pencil went down;
 * its angle snaps to horizontal, vertical or 45° when it is within five
 * degrees of one, which is what makes a hand-drawn underline look ruled
 * rather than nearly straight.
 */
export function constrainToLine(start: Point, end: Point, snap = true): Point {
  if (!snap) return { x: end.x, y: end.y };
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) return { x: start.x, y: start.y };
  const angle = Math.atan2(dy, dx);
  const step = Math.PI / 4;
  const snapped = Math.round(angle / step) * step;
  if (Math.abs(angle - snapped) > SNAP) return { x: end.x, y: end.y };
  // The line ends where the finger is, along the ruled direction: projecting
  // rather than keeping the raw length is what stops a horizontal underline
  // ending a pixel past the finger on a slightly diagonal drag.
  const along = dx * Math.cos(snapped) + dy * Math.sin(snapped);
  return { x: start.x + Math.cos(snapped) * along, y: start.y + Math.sin(snapped) * along };
}

/**
 * Width for a pressure sample, in page units. A pencil at 0 pressure still
 * leaves a visible line: a stroke that vanishes when the hand is light reads
 * as a broken tablet.
 */
export function widthForPressure(
  pressure: number,
  base: number,
  min = 0.35,
  max = 1.6,
  curve = 1,
): number {
  const p = Number.isFinite(pressure) ? Math.max(0, Math.min(1, pressure)) : 0.5;
  // A pencil's pressure does not travel linearly: most of the useful range is
  // in the first half of the stroke, so a curve under 1 makes light touches
  // already visible and keeps the firm end from turning into a blob.
  return base * (min + (max - min) * Math.pow(p, curve));
}

/**
 * Width for a hand with no pressure sensor: a finger, a trackpad, a mouse.
 *
 * The idea and the shape of the numbers come from perfect-freehand (Steve
 * Ruiz, tldraw), whose `simulatePressure` is the reference implementation of
 * velocity-driven width: the distance the hand covers in one frame, measured
 * in nib widths, is turned into a pressure between "broad" and "fine", and each
 * sample eases toward that target so the width cannot jitter between samples.
 *
 * One part is deliberately different. perfect-freehand eases by an amount
 * proportional to the speed itself, so a slow hand both aims high and climbs
 * slowly: a stroke that creeps stays thin for its whole length, which is
 * backwards for ink. The easing here is a fixed time constant instead, so the
 * width follows the hand in about four frames whatever the speed, and a slow
 * stroke is broad from the first centimetre.
 */
export const FRAME_MS = 16;

/**
 * How much of the gap to the target width one frame closes. A time constant of
 * about two frames: fast enough that a slow stroke is at full width within the
 * first centimetre, slow enough that a single noisy sample cannot show.
 */
export const WIDTH_EASING = 0.4;

/** The first sample of a stroke, which a hand almost always draws slow. */
export const DEFAULT_FIRST_PRESSURE = 0.25;

/**
 * How many nib widths a hand has to cross in one frame to draw at its finest.
 * Twelve is about 1700 px/s for a 2 pt pen on a page at 100%: an ordinary hand
 * writes at a fifth of that and keeps its width, and a flick crosses the whole
 * range in a frame or two.
 */
export const NIB_WIDTHS_PER_FRAME = 12;

/**
 * The pressure a travel distance implies, before easing. `travel` is in the
 * caller's units per frame and `nib` is the nib's width in the same units, so a
 * broad tool has to be moved faster than a fine one before it starts to thin.
 */
export function pressureForTravel(travel: number, nib: number): number {
  const reference = Math.max(0.5, nib) * NIB_WIDTHS_PER_FRAME;
  return Math.max(0, 1 - Math.min(1, Math.abs(travel) / reference));
}

/** How fast the hand moves thins the line, in page widths per second. A pencil
 *  laid down fast leaves less graphite: the line holds its full weight up to a
 *  normal writing speed, then falls to a floor as the hand flicks. The fall is
 *  squared, so doubling a normal handwriting speed costs only a tenth of the
 *  width and only a real flick reads as thin.
 *
 *  Measured against a pen that does not thin at all (inkline's, which ignores
 *  speed): at 0.35/1.15/0.45 an ordinary hand writing at about 460 px/s on a
 *  612 pt page lost 14% of its width, and a flick lost 55%. At 0.55/1.4/0.75
 *  the same hand loses 1%, and only a real flick thins, to 25%. The floor is
 *  the number that matters: it is what a fast stroke keeps. */
export const SPEED_THINNING = { full: 0.55, flick: 1.4, floor: 0.75 };

/** The width multiplier for a hand moving at `speed`, page widths per second. */
export function speedWidthFactor(speed: number): number {
  const { full, flick, floor } = SPEED_THINNING;
  if (!(speed > full)) return 1;
  const t = Math.min(1, (speed - full) / (flick - full));
  return 1 - (1 - floor) * t * t;
}

export interface VelocityState {
  /** The pressure the last sample was given, 0–1. */
  pressure: number;
  /** Where and when that sample was, in the caller's units and milliseconds. */
  x: number;
  y: number;
  time: number;
}

/** The start of a stroke: a low pressure, because a hand starts slow. */
export function beginVelocity(x: number, y: number, time: number): VelocityState {
  return { pressure: DEFAULT_FIRST_PRESSURE, x, y, time };
}

/**
 * The pressure for the next sample of a stroke drawn without a sensor. Time
 * rather than sample count decides the step, so the same hand draws the same
 * line on a 240 Hz pencil and a 60 Hz mouse.
 */
export function velocityPressure(state: VelocityState, x: number, y: number, time: number, nib: number): VelocityState {
  const elapsed = Math.max(1, time - state.time);
  const travel = Math.hypot(x - state.x, y - state.y) * (FRAME_MS / elapsed);
  const target = pressureForTravel(travel, nib);
  const step = Math.min(1, WIDTH_EASING * (elapsed / FRAME_MS));
  return {
    pressure: state.pressure + (target - state.pressure) * step,
    x,
    y,
    time,
  };
}

/**
 * How much wider a leaning pen draws. Upright (π/2) is 1; flat on the page (0)
 * is 1 + gain. Apple's pencil behaves this way: held up it draws a line, laid
 * over it shades a band.
 */
export function tiltWidthFactor(altitude: number, gain: number): number {
  const a = Math.min(Math.PI / 2, Math.max(0, altitude));
  return 1 + gain * (1 - a / (Math.PI / 2));
}

/**
 * A flat nib (chisel, highlighter) swept along a stroke, as the union of the
 * little quads between consecutive samples: each sample contributes the nib
 * segment itself (centre ± half width along the nib's fixed angle), and the
 * quad between two samples is exactly the area that segment covered moving
 * from one to the other.
 *
 * Why not one outline polygon down one side and back up the other? That
 * polygon crosses itself whenever the hand loops, retraces or writes over
 * its own line, and a self-crossing polygon filled the usual (nonzero) way
 * cancels where the winding reverses — whole bands of the stroke vanished
 * where it overlapped itself, which is most of handwriting. Quads do not
 * have that failure, with one care: quads whose winding runs one way must
 * never share a fill with quads winding the other, or the overlap cancels
 * again. So they come back in two groups by winding sign. Fill each group
 * as one path (same-sign overlaps only add winding, so the union fills
 * solid however often the stroke crosses itself) and paint the two groups
 * over each other inside one opacity group, so a translucent marker does
 * not darken where it overlaps itself either.
 *
 * A quad can still bow-tie when the hand reverses hard between two samples
 * (its two long edges cross). Those are split at the crossing into the two
 * triangles the sweep actually covered, each filed under its own winding.
 *
 * `pressures` are the caller's per-sample width factors, already carrying
 * pressure, speed and tilt; they are read through `widthForPressure` exactly
 * as the old outline read them, so a stroke keeps the weight it was drawn
 * with. A single sample is the nib stamped once: a square turned to the
 * nib's angle.
 */
export interface SweptNib {
  /** Quads (and split triangles) winding one way, each a closed polygon. */
  positive: Point[][];
  /** The same, winding the other way. Paint over `positive`, never with it. */
  negative: Point[][];
}

function signedArea(polygon: Point[]): number {
  let area = 0;
  for (let i = 0; i < polygon.length; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    area += a.x * b.y - b.x * a.y;
  }
  return area / 2;
}

/** Where segments a–b and c–d cross, if they cross properly (not just touch). */
function segmentCrossing(a: Point, b: Point, c: Point, d: Point): Point | null {
  const r = { x: b.x - a.x, y: b.y - a.y };
  const s = { x: d.x - c.x, y: d.y - c.y };
  const denom = r.x * s.y - r.y * s.x;
  if (denom === 0) return null;
  const t = ((c.x - a.x) * s.y - (c.y - a.y) * s.x) / denom;
  const u = ((c.x - a.x) * r.y - (c.y - a.y) * r.x) / denom;
  if (t <= 0 || t >= 1 || u <= 0 || u >= 1) return null;
  return { x: a.x + t * r.x, y: a.y + t * r.y };
}

export function sweptNibQuads(
  points: Point[],
  pressures: number[],
  base: number,
  nibAngle: number,
  tapered = true,
): SweptNib {
  const out: SweptNib = { positive: [], negative: [] };
  if (!points.length) return out;
  // A hand that lifts leaves almost no pressure, and a stroke that pinches to
  // nothing closes on itself with a ragged tail. A floor of a fifth of the
  // base width keeps the tip fine without letting it tear.
  const floor = Math.max(0.35, base * 0.18);
  const halfAt = (i: number) => {
    const width = tapered ? widthForPressure(pressures[i] ?? 0.5, base, 0.35, 1.6, 1) : base;
    return Math.max(width, floor) / 2;
  };
  const nib = { x: Math.cos(nibAngle), y: Math.sin(nibAngle) };
  if (points.length === 1) {
    const [only] = points;
    const half = halfAt(0);
    const across = { x: -nib.y, y: nib.x };
    const stamp = [
      { x: only.x + (nib.x + across.x) * half, y: only.y + (nib.y + across.y) * half },
      { x: only.x + (nib.x - across.x) * half, y: only.y + (nib.y - across.y) * half },
      { x: only.x - (nib.x + across.x) * half, y: only.y - (nib.y + across.y) * half },
      { x: only.x - (nib.x - across.x) * half, y: only.y - (nib.y - across.y) * half },
    ];
    (signedArea(stamp) >= 0 ? out.positive : out.negative).push(stamp);
    return out;
  }
  // Sparse samples (a fast flick) would leave straight facets on a curve, so
  // long segments are subdivided along a Catmull-Rom through the samples.
  // The deviation from the straight segment is clamped to a quarter nib, so
  // a hard reversal rounds a little instead of spiking past the turn.
  interface Sample { x: number; y: number; half: number }
  const samples: Sample[] = [{ ...points[0], half: halfAt(0) }];
  const step = Math.max(3, base * 0.6);
  for (let i = 1; i < points.length; i += 1) {
    const from = points[i - 1];
    const to = points[i];
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    const subdivisions = Math.min(10, Math.max(1, Math.ceil(length / step)));
    const before = points[Math.max(0, i - 2)];
    const after = points[Math.min(points.length - 1, i + 1)];
    for (let j = 1; j <= subdivisions; j += 1) {
      const t = j / subdivisions;
      let x = from.x + (to.x - from.x) * t;
      let y = from.y + (to.y - from.y) * t;
      if (subdivisions > 1 && j < subdivisions) {
        const t2 = t * t;
        const t3 = t2 * t;
        const cr = (p0: number, p1: number, p2: number, p3: number) =>
          0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
        const limit = base * 0.25;
        const dx = Math.max(-limit, Math.min(limit, cr(before.x, from.x, to.x, after.x) - x));
        const dy = Math.max(-limit, Math.min(limit, cr(before.y, from.y, to.y, after.y) - y));
        x += dx;
        y += dy;
      }
      samples.push({ x, y, half: halfAt(i - 1) + (halfAt(i) - halfAt(i - 1)) * t });
    }
  }
  const file = (polygon: Point[]) => {
    if (Math.abs(signedArea(polygon)) < 1e-9) return;
    (signedArea(polygon) > 0 ? out.positive : out.negative).push(polygon);
  };
  for (let i = 1; i < samples.length; i += 1) {
    const a = samples[i - 1];
    const b = samples[i];
    const leftA = { x: a.x + nib.x * a.half, y: a.y + nib.y * a.half };
    const rightA = { x: a.x - nib.x * a.half, y: a.y - nib.y * a.half };
    const leftB = { x: b.x + nib.x * b.half, y: b.y + nib.y * b.half };
    const rightB = { x: b.x - nib.x * b.half, y: b.y - nib.y * b.half };
    const crossing = segmentCrossing(leftA, leftB, rightA, rightB);
    if (crossing) {
      file([leftA, crossing, rightA]);
      file([leftB, rightB, crossing]);
    } else if (Math.abs(signedArea([leftA, leftB, rightB, rightA])) < Math.hypot(b.x - a.x, b.y - a.y) * Math.max(0.35, base * 0.04)) {
      // Pulling along the nib itself sweeps a quad with no area: the edge
      // has a thickness even when it travels along its own line, so the
      // hairline is filed as a thin band around the segment instead of
      // vanishing. A real chisel pulled along its edge still marks.
      const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const perp = { x: (-(b.y - a.y) / length) * Math.max(0.35, base * 0.04), y: ((b.x - a.x) / length) * Math.max(0.35, base * 0.04) };
      file([
        { x: a.x + perp.x, y: a.y + perp.y },
        { x: b.x + perp.x, y: b.y + perp.y },
        { x: b.x - perp.x, y: b.y - perp.y },
        { x: a.x - perp.x, y: a.y - perp.y },
      ]);
    } else {
      file([leftA, leftB, rightB, rightA]);
    }
  }
  return out;
}

/**
 * Densify a round nib's samples before they reach perfect-freehand.
 *
 * A fast hand outruns the sample rate: at 120Hz a stroke moving
 * 1500–3000px/s lands a sample every 12–25px, and perfect-freehand's
 * streamline only moves each rendered point part-way toward the
 * sample it was handed, so the outline chords across every curve
 * and hairpin — measured on a cursive path, the ink covered 82% of
 * the line the hand actually travelled at 12px spacing and 30% at
 * 25px, which is the stroke visibly breaking up and losing pieces
 * at speed. The flat nib never had this: `sweptNibQuads` already
 * subdivides long segments along a Catmull-Rom. This is the same
 * subdivision for the round nib — interpolated points on the curve
 * through the samples, width carried linearly so pressure, speed
 * and tilt keep shaping the line — and with samples a few pixels
 * apart the streamline lag shrinks to under a pixel, so the ink
 * stays on the nib without giving up the stabilisation.
 *
 * The deviation from the straight segment is clamped to a third of
 * its length, so a hard reversal rounds a little instead of the
 * spline spiking past the turn. Slow, dense writing is untouched:
 * segments already shorter than `step` pass through as recorded.
 * Stored points never change — this is render-only, so erasing,
 * lassoing, recognising and sync all keep the hand's own samples.
 */
export interface StrokeSample {
  x: number;
  y: number;
  /** Width factor for this sample, as the renderer computed it. */
  width: number;
}

export function densifyStrokeSamples(samples: StrokeSample[], step: number): StrokeSample[] {
  if (samples.length < 3 || !(step > 0)) return samples;
  const out: StrokeSample[] = [samples[0]];
  for (let i = 1; i < samples.length; i += 1) {
    const from = samples[i - 1];
    const to = samples[i];
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    const subdivisions = Math.min(16, Math.max(1, Math.ceil(length / step)));
    if (subdivisions === 1) {
      out.push(to);
      continue;
    }
    const before = samples[Math.max(0, i - 2)];
    const after = samples[Math.min(samples.length - 1, i + 1)];
    const limit = Math.max(2, length * 0.35);
    for (let j = 1; j <= subdivisions; j += 1) {
      const t = j / subdivisions;
      let x = from.x + (to.x - from.x) * t;
      let y = from.y + (to.y - from.y) * t;
      if (j < subdivisions) {
        const t2 = t * t;
        const t3 = t2 * t;
        const cr = (p0: number, p1: number, p2: number, p3: number) =>
          0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
        x += Math.max(-limit, Math.min(limit, cr(before.x, from.x, to.x, after.x) - x));
        y += Math.max(-limit, Math.min(limit, cr(before.y, from.y, to.y, after.y) - y));
      }
      out.push({ x, y, width: from.width + (to.width - from.width) * t });
    }
  }
  return out;
}

/** The stroke's bounding box, for culling and for selection handles. */
export function strokeBounds(stroke: InkStroke): { x: number; y: number; width: number; height: number } {
  const { points } = stroke;
  const count = Math.floor(points.length / 2);
  if (count === 0) return { x: 0, y: 0, width: 0, height: 0 };
  let minX = points[0];
  let maxX = points[0];
  let minY = points[1];
  let maxY = points[1];
  for (let i = 1; i < count; i += 1) {
    const x = points[i * 2];
    const y = points[i * 2 + 1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}
