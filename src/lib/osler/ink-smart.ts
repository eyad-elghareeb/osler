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
 * has to be the shape the student drew, at its size and place.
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
 * Which tools correct shapes. The writing pens do; the chisel and the
 * marker keep their flat-nib sweep untouched (a snapped rectangle
 * through a chisel edge is a band, not a shape), and the ruler is
 * already a straight line by construction.
 */
export function smartToolEligible(tool: string): boolean {
  return tool === "pen" || tool === "pencil" || tool === "mono";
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
  let total = 0;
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
    total += best;
  }
  return total / Math.max(1, sampled.length);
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
  // The hold itself leaves a cluster of samples where the pencil
  // rested. Trim both ends' clusters so closure and endpoints are
  // judged on the drawing, not on the resting.
  let pts = raw;
  while (pts.length > 5 && dist(pts[pts.length - 2], pts[pts.length - 1]) < 0.0035) {
    pts = pts.slice(0, -2).concat(pts[pts.length - 1]);
  }
  while (pts.length > 5 && dist(pts[0], pts[1]) < 0.0035) pts = pts.slice(1);

  const length = pathLength(pts);
  const box = bounds(pts);
  const diag = Math.hypot(box.w, box.h);
  // Smaller than this is handwriting: a letter "o", a dot, a tick.
  if (length < 0.045 || diag < 0.04) return null;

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
    const verts = simplify(pts, Math.max(0.006, diag * 0.03));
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
      if (shaft < 0.06) return null;
      if (barbLength < 0.16 * shaft || barbLength > 0.58 * shaft) return null;
      // The barb leaves the tip back toward the tail, folded against
      // the shaft: the interior angle at the tip is acute, where a
      // corner of handwriting (an "L", a "7") is near a right angle.
      const interior = angleAt(tip, tail, barbEnd);
      if (interior < 12 || interior > 68) return null;
      return build(tail, tip, barbLength, interior / 180);
    };
    if (verts.length === 3) return oneBarb(verts[0], verts[1], verts[2]);
    if (verts.length === 5) {
      const [tail, tip, barb1, tipAgain, barb2] = verts;
      const shaft = dist(tail, tip);
      if (shaft < 0.06 || dist(tip, tipAgain) > 0.3 * shaft) return null;
      const first = oneBarb(tail, tip, barb1);
      if (!first) return null;
      const barbLength = (dist(tip, barb1) + dist(tipAgain, barb2)) / 2;
      if (dist(tipAgain, barb2) < 0.14 * shaft || dist(tipAgain, barb2) > 0.62 * shaft) return null;
      const midTip = { x: (tip.x + tipAgain.x) / 2, y: (tip.y + tipAgain.y) / 2 };
      return build(tail, midTip, barbLength, first.score);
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
  if (chord >= 0.05 && length / chord <= 1.09) {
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
    if (maxDev <= Math.max(0.005, chord * 0.032) && meanDev <= chord * 0.013) {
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
  if (closure > Math.max(0.02, 0.22 * Math.min(box.w, box.h))) return null;
  if (box.w < 0.035 || box.h < 0.03) return null;
  // A closed outline's length is about its perimeter. Much longer is
  // a spiral or a scribble that happened to end near its start.
  const perimeterScale = box.w + box.h;
  if (length < 1.3 * perimeterScale || length > 2.7 * perimeterScale) return null;

  const sampled = resample(pts, 128);

  // Ellipse candidate: radial error against the bounding ellipse
  // (percentile bounds, so one wobble spike cannot inflate it), plus
  // angular coverage so an arc that closes with a chord is not one.
  const percentile = (values: number[], q: number) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];
  };
  const x1 = percentile(sampled.map((p) => p.x), 0.01);
  const x2 = percentile(sampled.map((p) => p.x), 0.99);
  const y1 = percentile(sampled.map((p) => p.y), 0.01);
  const y2 = percentile(sampled.map((p) => p.y), 0.99);
  const centre = { x: (x1 + x2) / 2, y: (y1 + y2) / 2 };
  let radiusX = Math.max(0.01, (x2 - x1) / 2);
  let radiusY = Math.max(0.01, (y2 - y1) / 2);
  let radialError = 0;
  const bins = new Set<number>();
  for (const p of sampled) {
    const nx = (p.x - centre.x) / radiusX;
    const ny = (p.y - centre.y) / radiusY;
    radialError += Math.abs(Math.hypot(nx, ny) - 1);
    bins.add(Math.floor(((Math.atan2(ny, nx) + Math.PI) / (2 * Math.PI)) * 16) % 16);
  }
  radialError /= sampled.length;
  const ellipsePerimeter = Math.PI * (radiusX + radiusY);
  const ellipseValid =
    radialError <= 0.085 && bins.size >= 13 &&
    length / ellipsePerimeter >= 0.78 && length / ellipsePerimeter <= 1.28;

  // Polygon candidate: RDP at growing tolerance until the ring is a
  // triangle or a quadrilateral, then judged by how closely the raw
  // stroke hugs that polygon — which is what stops a circle, whose
  // coarse simplification is a diamond, becoming a rectangle: the
  // hand's points bulge far from the diamond's chords.
  let polygon: { kind: "triangle" | "rectangle"; verts: Pt[]; score: number } | null = null;
  for (const factor of [0.028, 0.045, 0.065]) {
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
    if (verts.length !== 3 && verts.length !== 4) continue;
    const fit = polygonFitError(sampled, verts) / diag;
    if (fit > 0.032) continue;
    if (verts.length === 3) {
      const sides = [dist(verts[0], verts[1]), dist(verts[1], verts[2]), dist(verts[2], verts[0])];
      const area = Math.abs(
        (verts[1].x - verts[0].x) * (verts[2].y - verts[0].y) -
        (verts[2].x - verts[0].x) * (verts[1].y - verts[0].y),
      ) / 2;
      if (Math.min(...sides) < 0.28 * diag || area < 0.16 * box.w * box.h) continue;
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
      polygon = { kind: "triangle", verts: [...clean, clean[0]], score: fit };
      break;
    }
    const angles = verts.map((v, i) =>
      angleAt(v, verts[(i + 3) % 4], verts[(i + 1) % 4]));
    if (angles.some((a) => a < 58 || a > 122)) continue;
    const sides = verts.map((v, i) => dist(v, verts[(i + 1) % 4]));
    if (Math.min(sides[0], sides[2]) / Math.max(sides[0], sides[2]) < 0.5) continue;
    if (Math.min(sides[1], sides[3]) / Math.max(sides[1], sides[3]) < 0.5) continue;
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
    polygon = { kind: "rectangle", verts: [...corners, corners[0]], score: fit };
    break;
  }

  // The closer fit wins. A rectangle's radial error against its
  // bounding ellipse is ~0.12 and a circle's distance to its diamond
  // simplification is ~0.04 of the diagonal, so the two scores do not
  // compete on the same stroke in practice; comparing them keeps a
  // rounded rectangle (both fits mediocre) with whichever it is
  // nearer to being.
  if (polygon && (!ellipseValid || polygon.score * 2.2 <= radialError)) {
    return finish(polygon.kind, polygon.verts, polygon.score);
  }
  if (ellipseValid) {
    // Near-circular snaps to a true circle; a deliberate ellipse
    // keeps its radii.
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
      ring.push({ x: centre.x + Math.cos(t) * radiusX, y: centre.y + Math.sin(t) * radiusY });
    }
    return finish("ellipse", ring, radialError);
  }
  if (polygon) return finish(polygon.kind, polygon.verts, polygon.score);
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
