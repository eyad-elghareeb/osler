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
export function strokeOutline(
  points: Point[],
  pressures: number[],
  base: number,
  min = 0.35,
  max = 1.6,
  curve = 1,
  tapered = true,
  nibAngle?: number,
): Point[] {
  if (!points.length) return [];
  // A hand that lifts leaves almost no pressure, and a stroke that pinches to
  // nothing closes on itself with a ragged tail. A floor of a fifth of the
  // base width keeps the tip fine without letting it tear.
  const floor = Math.max(0.35, base * 0.18);
  const widths = points.map((_, i) => {
    const width = tapered ? widthForPressure(pressures[i] ?? 0.5, base, min, max, curve) : base;
    return Math.max(width, floor) / 2;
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
