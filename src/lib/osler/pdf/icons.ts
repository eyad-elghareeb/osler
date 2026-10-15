/**
 * Vector icon strokes — check / cross / pulse mark drawn with hairline
 * vector paths, never Unicode glyphs (core PDF fonts lack them).
 */
import type { jsPDF } from "jspdf";
import type { RGB } from "./tokens";

export function drawCheck(doc: jsPDF, cx: number, cy: number, s: number, color: RGB): void {
  doc.setDrawColor(...color);
  doc.setLineWidth(Math.max(0.35, s * 0.22));
  doc.setLineCap(1);
  doc.line(cx - s * 0.5, cy + s * 0.02, cx - s * 0.12, cy + s * 0.42);
  doc.line(cx - s * 0.12, cy + s * 0.42, cx + s * 0.55, cy - s * 0.42);
  doc.setLineCap(0);
}

export function drawCross(doc: jsPDF, cx: number, cy: number, s: number, color: RGB): void {
  doc.setDrawColor(...color);
  doc.setLineWidth(Math.max(0.35, s * 0.2));
  doc.setLineCap(1);
  doc.line(cx - s * 0.4, cy - s * 0.4, cx + s * 0.4, cy + s * 0.4);
  doc.line(cx - s * 0.4, cy + s * 0.4, cx + s * 0.4, cy - s * 0.4);
  doc.setLineCap(0);
}

/** A small drawn pulse/heartbeat line inside a hairline circle - Osler's mark. */export function drawPulseMark(doc: jsPDF, cx: number, cy: number, r: number, ring: RGB, line: RGB): void {
  doc.setDrawColor(...ring);
  doc.setLineWidth(Math.max(0.3, r * 0.045));
  doc.circle(cx, cy, r, "S");
  const w = r * 1.05;
  const pts: [number, number][] = [
    [cx - w, cy],
    [cx - w * 0.5, cy],
    [cx - w * 0.24, cy - r * 0.7],
    [cx + w * 0.02, cy + r * 0.7],
    [cx + w * 0.28, cy - r * 0.32],
    [cx + w * 0.5, cy],
    [cx + w, cy],
  ];
  doc.setDrawColor(...line);
  doc.setLineWidth(Math.max(0.35, r * 0.065));
  doc.setLineCap(1);
  doc.setLineJoin(1);
  for (let i = 0; i < pts.length - 1; i++) {
    doc.line(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
  }
  doc.setLineCap(0);
  doc.setLineJoin(0);
}

/** Information mark — hairline ring, a dot, and a stem. For note/info notices. */
export function drawInfo(doc: jsPDF, cx: number, cy: number, r: number, color: RGB): void {
  doc.setDrawColor(...color);
  doc.setLineWidth(Math.max(0.3, r * 0.19));
  doc.circle(cx, cy, r, "S");
  doc.setFillColor(...color);
  doc.circle(cx, cy - r * 0.4, Math.max(0.26, r * 0.12), "F");
  doc.setLineWidth(Math.max(0.32, r * 0.22));
  doc.setLineCap(1);
  doc.line(cx, cy - r * 0.08, cx, cy + r * 0.46);
  doc.setLineCap(0);
}

/** Caution mark — hairline triangle with a bang. For warning/danger notices. */
export function drawWarning(doc: jsPDF, cx: number, cy: number, r: number, color: RGB): void {
  const dx = r * 0.95;
  const h = r * 1.62;
  doc.setDrawColor(...color);
  doc.setLineWidth(Math.max(0.3, r * 0.17));
  doc.setLineJoin(1);
  doc.lines([[dx * 2, 0], [-dx, -h], [-dx, h]], cx - dx, cy + r * 0.68, [1, 1], "S", true);
  doc.setLineJoin(0);
  doc.setFillColor(...color);
  doc.circle(cx, cy + r * 0.34, Math.max(0.24, r * 0.1), "F");
  doc.setLineWidth(Math.max(0.32, r * 0.2));
  doc.setLineCap(1);
  doc.line(cx, cy - r * 0.4, cx, cy + r * 0.06);
  doc.setLineCap(0);
}

