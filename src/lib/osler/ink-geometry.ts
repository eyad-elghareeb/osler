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

/** How each tool answers the pencil. The fountain pen uses the whole range;
 *  the pencil is narrower and softer, so it reads as graphite rather than as a
 *  thin pen; the technical pen does not taper at all, which is the point of it. */
export type PressureProfile = { min: number; max: number; curve: number; tapered: boolean };

export const PRESSURE_PROFILES: Record<"pen" | "pencil" | "mono" | "chisel", PressureProfile> = {
  pen: { min: 0.3, max: 1.85, curve: 0.8, tapered: true },
  pencil: { min: 0.55, max: 1.3, curve: 0.65, tapered: true },
  mono: { min: 1, max: 1, curve: 1, tapered: false },
  // A chisel nib's thick and thin comes from the angle of the hand, not from
  // pressure, so pressure only changes the size of the nib a little.
  chisel: { min: 0.72, max: 1.18, curve: 0.85, tapered: true },
};

/** The angle of a chisel nib's edge, in radians: a broad italic nib held the
 *  way a right-handed writer holds it. */
export const CHISEL_ANGLE = Math.PI / 4;

/**
 * The outline of a stroke, as a closed polygon: down one side and back up the
 * other, each sample as wide as its pressure says. This is what turns the
 * pressure the pen records into a line the eye can see. A single sample comes
 * back as a small square, which draws as a dot.
 *
 * Points are in the caller's own units and widths come back in the same ones.
 */
/**
 * How much wider a leaning pen draws. Upright (π/2) is 1; flat on the page (0)
 * is 1 + gain. Apple's pencil behaves this way: held up it draws a line, laid
 * over it shades a band.
 */
export function tiltWidthFactor(altitude: number, gain: number): number {
  const a = Math.min(Math.PI / 2, Math.max(0, altitude));
  return 1 + gain * (1 - a / (Math.PI / 2));
}

export function strokeOutline(
  points: Point[],
  pressures: number[],
  base: number,
  min = 0.35,
  max = 1.6,
  curve = 1,
  tapered = true,
  nibAngle?: number,
  /** The pen's tilt, one altitude per point in radians (π/2 upright). */
  tilts?: number[],
  /** How much a leaning pen widens the mark: 0 ignores tilt entirely. */
  tiltGain = 0,
): Point[] {
  if (!points.length) return [];
  // A hand that lifts leaves almost no pressure, and a stroke that pinches to
  // nothing closes on itself with a ragged tail. A floor of a fifth of the
  // base width keeps the tip fine without letting it tear.
  const floor = Math.max(0.35, base * 0.18);
  const widths = points.map((_, i) => {
    const width = tapered ? widthForPressure(pressures[i] ?? 0.5, base, min, max, curve) : base;
    // A pen held upright draws at its own width; laid over it spreads, which
    // is the one thing tilt is for. No angles recorded means no change.
    const lean = tiltGain && tilts?.length ? tiltWidthFactor(tilts[i] ?? Math.PI / 2, tiltGain) : 1;
    return Math.max(width * lean, floor) / 2;
  });
  if (points.length === 1) {
    const [only] = points;
    const half = widths[0];
    return [
      { x: only.x - half, y: only.y - half },
      { x: only.x + half, y: only.y - half },
      { x: only.x + half, y: only.y + half },
      { x: only.x - half, y: only.y + half },
    ];
  }
  const left: Point[] = [];
  const right: Point[] = [];
  // A round nib spreads its width across the path, so the offset follows the
  // path's normal. A chisel is a flat edge held at one angle: the offset is
  // that fixed direction whatever the hand does, which is why pulling along
  // the nib draws thin and pulling across it draws broad.
  const fixed = nibAngle === undefined ? null : { x: Math.cos(nibAngle), y: Math.sin(nibAngle) };
  for (let i = 0; i < points.length; i += 1) {
    let nx: number;
    let ny: number;
    if (fixed) {
      nx = fixed.x;
      ny = fixed.y;
    } else {
      const before = points[Math.max(0, i - 1)];
      const after = points[Math.min(points.length - 1, i + 1)];
      let dx = after.x - before.x;
      let dy = after.y - before.y;
      const length = Math.hypot(dx, dy) || 1;
      nx = -dy / length;
      ny = dx / length;
    }
    const half = widths[i];
    left.push({ x: points[i].x + nx * half, y: points[i].y + ny * half });
    right.push({ x: points[i].x - nx * half, y: points[i].y - ny * half });
  }
  return [...left, ...right.reverse()];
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
