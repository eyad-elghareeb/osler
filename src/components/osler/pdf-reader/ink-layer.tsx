"use client";

/**
 * Our own ink layer.
 *
 * pdf.js can draw a stroke but cannot answer a question about one: its ink
 * editors hold the geometry privately, so an eraser cannot tell which stroke
 * is under the pencil and a lasso cannot tell which strokes it looped. That is
 * why the eraser, lasso and ruler live here, on top of the page, over a model
 * we own.
 *
 * Coordinates are the page's, normalised to 0–1 across the page box, so a
 * stroke drawn at 40% zoom on a phone and one drawn at 200% on an iPad land in
 * the same place, and a zoom does not move the ink. Widths are stored the same
 * way, as a fraction of the page width, so a hairline stays a hairline.
 *
 * The layer is pointer-driven and passive in the DOM: it never takes the
 * pointer unless a tool that draws is armed, so reading, selecting text and
 * scrolling the document keep working exactly as they did.
 */

import * as React from "react";
import {
  constrainToLine,
  densifyStrokeSamples,
  distanceToStroke,
  pointInPolygon,
  speedWidthFactor,
  sweptNibQuads,
  strokeUnder,
  tiltWidthFactor,
  strokesInPolygon,
  type Point,
  type VelocityState,
} from "@/lib/osler/ink-geometry";
import type { InkStroke } from "@/lib/osler/annotations";
import { pointerMayPaint, pointerMayPan, pointerOwnsStroke, toolHoldsPageGestures, toolMovesPage, toolPlacesText, type DrawInputMode } from "@/lib/osler/ink-input";
import { getStroke } from "perfect-freehand";
import { createSmartHoldTracker, isScribbleStroke, recognizeSmartShape, scribbleEraseTargets, smoothSmartStroke, smartToolEligible, SMART_HOLD_LIFT_MS, SMART_HOLD_MS, type SmartHoldTracker } from "@/lib/osler/ink-smart";
import { haptic } from "@/lib/osler/native";
import type { TextDirection } from "@/lib/osler/text-box";

export type InkToolName = "pen" | "chisel" | "mono" | "pencil" | "marker" | "eraser" | "lasso" | "ruler" | "pan";

/** The tools the layer answers for. The marker is one of them: a free,
 *  translucent wide pen, drawn like ink — not a text selection, which
 *  on the iPad never started and read as a broken tool. Older
 *  selection highlights still render and erase as before. */
export type LayerTool = InkToolName | "none";

export interface InkMark extends InkStroke {
  id: string;
  /** Which tool drew it, for its pressure profile. */
  tool?: "pen" | "pencil" | "mono" | "chisel" | "marker";
  /** A chisel nib's angle, in radians. */
  nib?: number;
  /** pdf.js page number, 1-based, as it appears in `data-page-number`. */
  page: number;
  colour: string;
  /** Width as a fraction of the page width, so zoom cannot change it. */
  width: number;
  opacity: number;
  /** Whether the pressure the pen recorded changes the width of this stroke. */
  tapered?: boolean;
}

interface PageBox {
  page: number;
  /** Position inside the scrolled content, for drawing. */
  left: number;
  top: number;
  width: number;
  height: number;
  /** The page element itself, for hit-testing: a scrolled container moves the
   *  page under the finger, and only the element knows where it is now. */
  element: HTMLElement;
}

/** A text highlight on a page: one box per line it covers, normalised the same
 *  way ink is. Ours rather than pdf.js's, because pdf.js fixes its highlight
 *  colours when the viewer is built, so the dots in the bar could never reach
 *  a mark that was already on the page. */
export interface HighlightMark {
  id: string;
  page: number;
  /** `x,y,width,height` as fractions of the page box, repeated per line. */
  rects: number[];
  colour: string;
  opacity: number;
  /** The words under the boxes, so a note made from this mark can quote them. */
  quote?: string;
}

export interface InkLayerProps {
  /** The scrolling container that holds the pages. */
  container: HTMLElement | null;
  /** Bumped whenever pdf.js has rendered, scaled or reflowed a page. */
  revision: number;
  tool: LayerTool;
  colour: string;
  /** The weight slider, in points; converted to a page fraction on the way in. */
  weight: number;
  opacity: number;
  /** Who may work the armed tool. Pencil-only hands one finger back to
   *  the page even while a tool is armed. */
  inputMode: DrawInputMode;
  /** Two fingers are moving on the page while a tool is armed: preview
   *  only — the cumulative ratio since they landed and where their
   *  midpoint started and is now. The reader transform-scales the
   *  column (compositor work, no re-layout, no re-raster) and commits
   *  the real scale once, on `onPinchEnd`. Committing per move is what
   *  made pinch flicker: every step re-laid the column, tore the
   *  renderer down and blanked the visible canvases. */
  onPinchPreview?: (ratio: number, startFocal: { x: number; y: number }, focal: { x: number; y: number }) => void;
  /** The pinch ended (or was cancelled): commit the previewed scale. */
  onPinchEnd?: () => void;
  /** The chisel nib's angle in radians, for new strokes. */
  nibAngle: number;
  /** The strokes themselves. The reader owns them: they are what gets saved. */
  marks: InkMark[];
  onMarks: (next: InkMark[]) => void;
  highlights: HighlightMark[];
  onHighlights: (next: HighlightMark[]) => void;
  /** Both sets at once, for one gesture that touches both: a delete must be a
   *  single step to undo, not two that look like nothing happened. */
  onReplace: (next: { marks: InkMark[]; highlights: HighlightMark[] }) => void;
  /** Called with the number of selected strokes, so the bar can offer delete. */
  onSelection: (count: number) => void;
  /** The actions a selection offers, handed up to the reader. A key is not an
   *  affordance on an iPad, which has no Delete. */
  onSelectionActions?: (actions: { remove: () => void; clear: () => void } | null) => void;
  labels: { lassoHint: string };
  /** Typed boxes on the page, already placed, in fractions of their page. */
  texts?: TextMark[];
  /** A tap with the text tool: page is 1-based, the point is 0-1 across it. */
  onPlaceText?: (page: number, u: number, v: number) => void;
  /** A tap on an existing box, to type into it. */
  onEditText?: (id: string) => void;
  /** A drag on an existing box, in fractions of the page since the last move.
   *  The box moves with the finger; the reader writes it when the drag ends. */
  onMoveText?: (id: string, du: number, dv: number) => void;
  /** The drag ended: the box is where the student put it, so it can be saved. */
  onTextMoved?: (id: string) => void;
  /** Boxes the student deleted, so the reader can drop their records. A box is
   *  a mark like a stroke, so a lasso and the Delete key take it too. */
  onRemoveTexts?: (ids: string[]) => void;
  onTextChange?: (id: string, text: string) => void;
  onTextCommit?: (id: string) => void;
  /** The box being typed into, if any. */
  editingText?: string | null;
  /** Two fingers tapped the page together. In Markup that is undo, and it is
   *  the only undo an iPad has without a keyboard: the bar's button is a small
   *  target at the far end of a row of tools. */
  onUndoTap?: () => void;
  /** Smart shapes: hold still at the end of a rough line, ellipse,
   *  rectangle, triangle or arrow and it snaps clean (see ink-smart).
   *  On unless the student switched it off in the bar's more menu. */
  smartInk?: boolean;
}

/** A typed box as the layer draws it: fractions of its own page, so the same
 *  box lands in the same place at any zoom and on any screen. */
export interface TextMark {
  id: string;
  page: number;
  left: number;
  top: number;
  width: number;
  size: number;
  text: string;
  colour: string;
  /** How tall the box is, as a fraction of its page, so a lasso can tell
   *  whether it looped the box and a tap can tell whether it landed on one. */
  height: number;
  /** Which way the box reads: the page's own direction, recorded when the box
   *  was placed, so a box in an Arabic chapter keeps its right-to-left lines
   *  after a reload and on another device. */
  dir: TextDirection;
}

/**
 * How far the pen is leaning, in radians from the page: π/2 is upright, 0 is
 * flat. iPadOS reports `altitudeAngle` straight from the pencil; a browser that
 * only reports tiltX/tiltY gets the same angle worked out from the two.
 */
function altitudeOf(event: PointerEvent): number {
  const tilted = event as PointerEvent & { altitudeAngle?: number; tiltX?: number; tiltY?: number };
  if (typeof tilted.altitudeAngle === "number" && Number.isFinite(tilted.altitudeAngle)) {
    return tilted.altitudeAngle;
  }
  if (typeof tilted.tiltX === "number" && typeof tilted.tiltY === "number") {
    const tilt = Math.hypot(tilted.tiltX, tilted.tiltY);
    return Math.max(0, Math.PI / 2 - (tilt * Math.PI) / 180);
  }
  return Math.PI / 2;
}

/** Which way the pen leans, in radians, measured the same two ways. */
function azimuthOf(event: PointerEvent): number {
  const tilted = event as PointerEvent & { azimuthAngle?: number; tiltX?: number; tiltY?: number };
  if (typeof tilted.azimuthAngle === "number" && Number.isFinite(tilted.azimuthAngle)) {
    return tilted.azimuthAngle;
  }
  if (typeof tilted.tiltX === "number" && typeof tilted.tiltY === "number") {
    return Math.atan2(tilted.tiltY, tilted.tiltX);
  }
  return 0;
}

/** The middle sample of a per-point array, for flattening a snapped
 *  shape's pressure/tilt to what the hand was actually doing. */
function medianOf(values: number[] | undefined, fallback: number): number {
  if (!values?.length) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** Is the finger inside one of a highlight's boxes? */
function inHighlight(mark: HighlightMark, point: Point): boolean {
  for (let i = 0; i + 3 < mark.rects.length; i += 4) {
    const [x, y, w, h] = mark.rects.slice(i, i + 4);
    if (point.x >= x && point.x <= x + w && point.y >= y && point.y <= y + h) return true;
  }
  return false;
}

/** Points per page box, as pdf.js lays them out inside `.pdfViewer`. */
function measurePages(container: HTMLElement | null): PageBox[] {
  if (!container) return [];
  // The layer is a sibling of `.pdfViewer`, not a child of it: pdf.js empties
  // its viewer element when it boots, so anything React put there disappears.
  const viewer = container.querySelector<HTMLElement>(".pdfViewer");
  const shiftX = viewer?.offsetLeft ?? 0;
  const shiftY = viewer?.offsetTop ?? 0;
  const boxes: PageBox[] = [];
  for (const element of Array.from(container.querySelectorAll<HTMLElement>(".pdfViewer .page"))) {
    const page = Number(element.dataset.pageNumber || 0);
    if (!page) continue;
    boxes.push({
      page,
      left: shiftX + element.offsetLeft,
      top: shiftY + element.offsetTop,
      width: element.offsetWidth,
      height: element.offsetHeight,
      element,
    });
  }
  return boxes;
}

function pageAt(boxes: PageBox[], container: HTMLElement, clientX: number, clientY: number) {
  for (const box of boxes) {
    // The page's own rect, so scrolling the document does not move the ink.
    const rect = box.element.getBoundingClientRect();
    if (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    ) {
      return { box, u: (clientX - rect.left) / rect.width, v: (clientY - rect.top) / rect.height };
    }
  }
  void container;
  return null;
}

/**
 * How wide each tool draws, as a fraction of the page width. A page is about
 * 612 points wide, so a 2pt line is 2/612 of it: storing the fraction rather
 * than a pixel count is what keeps the same line the same weight at every
 * zoom, and what lets the technical pen ignore the slider.
 */
function widthFraction(tool: InkToolName, weight: number): number {
  const points =
    tool === "mono"
      ? 0.9
      : tool === "pencil"
        ? Math.max(0.8, weight * 0.7)
        : tool === "chisel"
          ? weight * 1.9
          : tool === "pen"
            ? weight * PEN_WIDTH_SCALE
            : tool === "marker"
              ? 4 + weight * 4
              : weight;
  return points / 612;
}

/**
 * How much a leaning pen widens what it draws. A pencil answers the lean most,
 * the way a graphite edge laid flat shades a band; a technical pen answers
 * none, because it draws one weight on purpose.
 */
function tiltGainFor(tool: InkMark["tool"]): number {
  if (tool === "pencil") return 1.1;
  if (tool === "pen") return 0.7;
  if (tool === "chisel" || tool === "marker") return 0.5;
  return 0;
}

/** Pressure as a width factor with a fixed light-line floor: the lightest
 *  touch still lays a visible line at 35% of the picked weight, full
 *  pressure reaches 115%. Touch reports a constant 0.5, which lands near
 *  the picked weight. */
export function pressureWidthFactor(pressure: number): number {
  const p = Math.min(1, Math.max(0, Number.isFinite(pressure) ? pressure : 0.5));
  return 0.35 + p * 0.8;
}

/**
 * The stroke as a filled shape whose width follows the pressure the pen
 * recorded, rather than a line of one thickness. This is what makes a pencil
 * look like a pencil instead of a wire.
 */
/** Taper length at each end of a stroke, in multiples of the nib width. The
 *  pen has none at either end; every other tool keeps the lifted-nib taper it
 *  has always had, so this change is the pen's alone.
 *
 *  Measured on the same recorded stroke: at 0.35/1.0 the first sample came out
 *  0.11 px wide and the last 0.26 px, which is the spike that reads as
 *  scratchy. A half-nib tail (0.5) only moved that last sample to 0.04 px: it
 *  is a shorter spike, not a blunt end, because perfect-freehand collapses the
 *  taper to a point whatever its length. Zero ends the line at the width its
 *  pressure says, which is what the reference pen does, and a lifted hand still
 *  thins the tail on its own through the pressure it records. */
const TAPER_START_NIBS = 0;
const TAPER_END_NIBS = 0;
const OTHER_TAPER_NIBS = { start: 0.35, end: 1.0 };

/** The pen draws a fifth heavier than its slider says. The slider has three
 *  steps and the pen that matches the reference ink needs 2.4 pt where the
 *  middle step is 2, so the scale sits in the pen's own branch above rather
 *  than in the slider: 1, 2 and 3 now draw 1.2, 2.4 and 3.6 pt, and every other
 *  tool is untouched. */
const PEN_WIDTH_SCALE = 1.2;

/** A closed outline as a smooth path: quadratic curves through the
 *  midpoints of consecutive outline points, each outline point the
 *  control. Straight segments between outline points are what made the
 *  writing look faceted — a polygon pretending to be ink. This is the
 *  same midpoint-curve construction every smooth freehand renderer
 *  uses, written here for our outline. */
function smoothPath(outline: Array<[number, number]>): string {
  if (outline.length < 3) return "";
  const mid = (a: [number, number], b: [number, number]): [number, number] => [
    (a[0] + b[0]) / 2,
    (a[1] + b[1]) / 2,
  ];
  let d = `M ${mid(outline[outline.length - 1], outline[0])[0].toFixed(2)} ${mid(outline[outline.length - 1], outline[0])[1].toFixed(2)} `;
  for (let i = 0; i < outline.length; i += 1) {
    const point = outline[i];
    const next = outline[(i + 1) % outline.length];
    const m = mid(point, next);
    d += `Q ${point[0].toFixed(2)} ${point[1].toFixed(2)} ${m[0].toFixed(2)} ${m[1].toFixed(2)} `;
  }
  return `${d}Z`;
}

/** Paths for one mark: a round nib is a single outline; a flat nib is its
 *  swept quads in winding groups (see sweptNibQuads), chunked so no single
 *  path element carries hundreds of subpaths. Callers paint them inside
 *  one opacity group with an explicit nonzero fill rule, so overlaps never
 *  darken (translucent) or cancel into white holes (opaque). */
const QUADS_PER_PATH = 64;
function pathsFor(
  mark: InkMark,
  box: { width: number; height: number },
  nibAngle: number,
  live = false,
): string[] {
  const { points, pressures } = mark;
  const count = Math.floor(points.length / 2);
  if (!count) return [];
  const size = Math.max(1, mark.width * box.width);
  // The lean of the pen widens the mark, per sample. getStroke takes ONE size
  // for the whole stroke and varies width only through the pressure it is
  // handed, so tilt has to arrive as width: `tiltWidthFactor` (the same
  // function the chisel's outline uses) turns an altitude into a multiplier,
  // and the product is what the stroke is drawn at. Without this the tilts
  // recorded on every sample were stored and never read, which is why a pencil
  // could not look like a pencil however hard it leaned.
  const tiltGain = tiltGainFor(mark.tool);
  const tiltAt = (i: number) =>
    tiltGain && mark.tilts && mark.tilts.length > i ? tiltWidthFactor(mark.tilts[i], tiltGain) : 1;
  const samples: [number, number, number][] = [];
  const pointsOut: { x: number; y: number }[] = [];
  const pressuresOut: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const pressure = pressures && pressures.length > i ? pressures[i] : 0.5;
    // Speed thins the body, not only the ends: a fast sample is a lighter one.
    const speed = mark.speeds && mark.speeds.length > i ? mark.speeds[i] : 0;
    // A constant-width stroke (every stroke drawn now) takes none of the
    // multipliers: pressure, speed and tilt are recorded, never rendered.
    const width = mark.tapered === false
      ? 0.5
      : Math.min(1.2, Math.max(0.18, pressureWidthFactor(pressure) * speedWidthFactor(speed) * tiltAt(i)));
    samples.push([points[i * 2] * box.width, points[i * 2 + 1] * box.height, width]);
    pointsOut.push({ x: points[i * 2] * box.width, y: points[i * 2 + 1] * box.height });
    pressuresOut.push(width);
  }
  if (samples.length === 1) samples.push([samples[0][0] + 0.01, samples[0][1] + 0.01, samples[0][2]]);

  // The chisel is a FLAT edge held at one angle, and a round stroke cannot be
  // one: getStroke offsets along the path's normal, so a chisel drawn through
  // it is only a fatter pen. `sweptNibQuads` sweeps the nib segment itself
  // along the samples - pulling along the nib draws thin, pulling across it
  // draws broad, which is what a chisel does - and returns the sweep as
  // winding-grouped quads, because the single outline this used to draw
  // crossed itself wherever the hand looped or wrote over its own line and
  // the fill cancelled there, erasing bands of the stroke.
  // The highlighter has a real flat tip too, held at the same nib angle
  // the student set for the chisel: pulling along the edge draws the thin
  // line, across it the broad band — not a round pen made wide.
  // A flat tool ALWAYS sweeps, even a mark recorded before the nib angle
  // was stored (or with a corrupt one): those used to fall back to the
  // round outline, which is the one construction whose fill can cancel
  // where the stroke crosses itself — the white checkerboard inside an
  // overlapping chisel scribble. The default 45° is the angle every flat
  // tool starts at, so a legacy mark keeps a flat edge, solid over itself.
  // Tilt is already inside pressuresOut (tiltAt above); the old outline
  // applied it a second time, so a leaning chisel widened by the square of
  // its lean. It is applied once now, like every other tool.
  if ((mark.tool === "chisel" || mark.tool === "marker") && pointsOut.length > 0) {
    const nib = typeof mark.nib === "number" && Number.isFinite(mark.nib) ? mark.nib : Math.PI / 4;
    const swept = sweptNibQuads(pointsOut, pressuresOut, size, nib, mark.tapered !== false);
    const serialise = (quads: Point[][]) => {
      const out: string[] = [];
      for (let i = 0; i < quads.length; i += QUADS_PER_PATH) {
        out.push(
          quads
            .slice(i, i + QUADS_PER_PATH)
            .map((quad) => `M ${quad.map((point) => `${point.x.toFixed(2)} ${point.y.toFixed(2)}`).join(" L ")} Z`)
            .join(" "),
        );
      }
      return out;
    };
    return [...serialise(swept.positive), ...serialise(swept.negative)];
  }
  const taper = mark.tool === "pen" || mark.tool === "marker" || !mark.tool
    ? { start: TAPER_START_NIBS, end: TAPER_END_NIBS }
    : OTHER_TAPER_NIBS;
  // A fast hand lands samples 12–25px apart and the streamline
  // below only moves each rendered point part-way toward its
  // sample, so the outline chorded across curves and the stroke
  // broke up at speed. Densifying long segments along the curve
  // through the samples (the flat nib's swept quads already do
  // this) keeps the ink on the line the hand travelled; slow,
  // dense writing passes through untouched. Wet and committed
  // share this, so nothing changes shape at lift.
  const dense = densifyStrokeSamples(
    samples.map(([x, y, width]) => ({ x, y, width })),
    Math.min(6, Math.max(2.5, size * 0.8)),
  ).map((sample): [number, number, number] => [sample.x, sample.y, sample.width]);
  const outline = getStroke(dense, {
    size,
    // Constant width is the settled behaviour: no pressure thinning, so
    // the line is the weight the student picked from start to finish.
    // Strokes recorded before that keep the profile they were drawn with.
    thinning: mark.tapered === false ? 0 : 0.5,
    // Smoothing rounds the outline's corners; streamline steadies the
    // hand's tremor without lagging behind it. Together they are the
    // difference between a polygon and ink.
    // Balanced, as settled: a smoother outline (0.72) with less
    // streamline lag (0.42), so the line is calm without trailing
    // the nib. Denser samples below feed it the real curve.
    smoothing: 0.72,
    streamline: 0.42,
    simulatePressure: false,
    // The live stroke is not finished: `last` would taper the tail to a
    // point the hand has not reached yet.
    last: !live,
    // How far the ends narrow, in multiples of the nib's own width: the pen
    // flat at both ends, every other tool as before. Bigger values drew a
    // calligraphic tail that reads as a brush pen.
    start: { taper: size * taper.start, cap: true },
    end: { taper: size * taper.end, cap: true },
  });
  return [smoothPath(outline as Array<[number, number]>)].filter(Boolean);
}

/**
 * The real renderer, exposed for the ink preview page.
 *
 * The preview has to draw with the SAME function the app draws with - a copy of
 * the maths would be a picture of the maths, not of the app - so this renders
 * `pathsFor` over a list of marks and nothing else. It is the component's own
 * `<svg><path d=...>` markup, minus the pages, gestures and PDF behind it, so a
 * stroke drawn here is a stroke the reader would draw.
 *
 * Deliberately dumb: no state, no effects, no measurement. The preview page
 * owns the stroke it feeds in.
 */
export function InkStrokePreview({
  marks,
  width,
  height,
  background = "transparent",
}: {
  marks: InkMark[];
  width: number;
  height: number;
  background?: string;
}) {
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      // The default preview box is 900px wide; on a phone it must shrink
      // to its panel (viewBox keeps the stroke's proportions) instead of
      // stretching the page past the viewport.
      style={{ background, display: "block", maxWidth: "100%", height: "auto" }}
      data-walkthrough="ink-preview-svg"
    >
      {marks.map((mark) => (
        <g key={mark.id} opacity={mark.opacity}>
          {pathsFor(mark, { width, height }, mark.nib ?? 0).map((d, index) => (
            <path key={index} d={d} fill={mark.colour} fillRule="nonzero" stroke="none" />
          ))}
        </g>
      ))}
    </svg>
  );
}

/** One finished mark.
 *
 *  Its outline is a pure function of the mark and the page box, and a mark does
 *  not change while another stroke is being drawn, so it is computed once and
 *  left alone. Recomputing every mark's `d` on every frame of a new stroke is
 *  what made the old layer's cost grow with the number of marks on the page as
 *  well as with the length of the stroke.
 */
const MarkPath = React.memo(function MarkPath({
  mark,
  width,
  height,
  nibAngle,
  selected,
}: {
  mark: InkMark;
  // Numbers, not the box object: a re-measure hands every page a fresh
  // box even when nothing moved, and the memo must survive that or
  // every scroll frame recomputes every outline on screen.
  width: number;
  height: number;
  nibAngle: number;
  selected: boolean;
}) {
  const paths = React.useMemo(() => pathsFor(mark, { width, height }, nibAngle), [mark, width, height]);
  return (
    <g opacity={mark.opacity} className={selected ? "osler-ink-selected" : undefined}>
      {paths.map((d, index) => (
        <path key={index} d={d} fill={mark.colour} fillRule="nonzero" stroke="none" />
      ))}
    </g>
  );
});

/** Memoised: page turns while scrolling re-render the reader, and the
 *  ink on screen has not changed. The reader keeps its props stable. */
export const InkLayer = React.memo(function InkLayer(props: InkLayerProps) {
  const { container, revision, tool, colour, weight, opacity, nibAngle, inputMode, smartInk = true, onPinchPreview, onPinchEnd, marks, onMarks, highlights, onHighlights, onReplace, onSelection, onSelectionActions, labels, texts = [], onPlaceText, onEditText, onMoveText, onTextMoved, onRemoveTexts, onTextChange, onTextCommit, editingText = null, onUndoTap } = props;
  const [pages, setPages] = React.useState<PageBox[]>([]);
  // Only pages near the viewport carry an SVG. A 60-page document with a
  // layer per page is 60 composited surfaces the scroller drags along;
  // the marks on far pages are not on screen and cost nothing until
  // they are.
  const [nearPages, setNearPages] = React.useState<Set<number> | null>(null);
  // Which pointers are pencils on the screen, and which one owns the stroke in
  // progress. Refs, because a stroke start re-renders the layer and the
  // listeners are re-subscribed: a palm that arrived before the pencil has to
  // still be a palm afterwards.
  const pencilsRef = React.useRef<Set<number>>(new Set());
  const strokePointerRef = React.useRef<number | null>(null);
  /** Where the page was grabbed, while a pan has it — the pan tool's
   *  pencil/mouse, or one finger in pencil-only mode. Velocity is kept
   *  so a finger flick keeps gliding after it lifts, the way the native
   *  scroller it stands in for would. */
  const panRef = React.useRef<{ id: number; x: number; y: number; vx: number; vy: number; t: number; glide: boolean } | null>(null);
  const momentumRef = React.useRef<number | null>(null);
  const stopMomentum = React.useCallback(() => {
    if (momentumRef.current !== null) cancelAnimationFrame(momentumRef.current);
    momentumRef.current = null;
  }, []);
  const [draft, setDraft] = React.useState<InkMark | null>(null);
  const [lasso, setLasso] = React.useState<{ page: number; points: number[] } | null>(null);
  /** A box under the finger: where the press started, and whether it has moved
   *  far enough to be a drag rather than a tap. */
  const textDragRef = React.useRef<{ id: string; x: number; y: number; moved: boolean; pageW: number; pageH: number } | null>(null);
  const [selected, setSelected] = React.useState<string[]>([]);
  // The axis a ruler stroke is locked to, so the student can see the line they
  // are drawing along rather than guessing at it. Normalised, like the marks.
  const [rulerGuide, setRulerGuide] = React.useState<{ page: number; x1: number; y1: number; x2: number; y2: number } | null>(null);
  const drawing = React.useRef<{
    page: number;
    width: number;
    height: number;
    /** Where the width of this stroke comes from while the pointer is down. */
    velocity: VelocityState | null;
    /** The nib's width on screen, which is what a travel distance is measured against. */
    nib: number;
    /** The last sample's time and place, in page fractions: the clock the
     *  hand's speed is measured against. Every event advances it, including the
     *  ones too close together to keep. */
    last: { t: number; u: number; v: number };
  } | null>(null);
  /** A two-finger tap in progress, and the pair that makes it a double tap.
   *  Component scope, because a hook cannot live inside the effect below. */
  const tapRef = React.useRef<{ ids: Set<number>; count: number; at: number; x: number; y: number; valid: boolean; paired: boolean } | null>(null);
  const doubleTapWindowRef = React.useRef(0);
  const lastTapAtRef = React.useRef(0);
  const lastClickAtRef = React.useRef(0);
  const draftRef = React.useRef<InkMark | null>(null);
  /** Smart-shape hold state for the stroke in progress: the dwell
   *  tracker that decides the hand is resting, the timer that snaps
   *  it for a hand too still to send samples, and — once snapped —
   *  the freehand original, so moving again hands the stroke back
   *  exactly as drawn instead of trapping the student in the shape. */
  const smartRef = React.useRef<{
    timer: number | null;
    /** When the armed hold timer is due, so a sample that does not
     *  move the deadline does not clear and re-arm it. A desktop
     *  mouse reports hundreds of samples a second and every one used
     *  to churn a setTimeout/clearTimeout pair. */
    timerDeadline: number;
    /** The stroke a snap attempt already refused, by length and end
     *  point: re-recognising an unchanged stroke is deterministic
     *  refusal at ~15ms a try, on the main thread, during the hold. */
    refusedKey: string | null;
    tracker: SmartHoldTracker;
    /** Last snap attempt, so a resting hand whose shape was refused
     *  retries a few times a second, not once per jitter sample. */
    lastTryAt: number;
    original: { points: number[]; pressures?: number[]; speeds?: number[]; tilts?: number[]; azimuths?: number[] } | null;
    snappedAt: { u: number; v: number } | null;
    /** This touch already erased by scribble: the draft is spent and
     *  must never commit; moving on starts a fresh stroke in the
     *  same touch, so a remaining dot can be scribbled away too. */
    erased: boolean;
  }>({ timer: null, timerDeadline: 0, refusedKey: null, tracker: createSmartHoldTracker(), lastTryAt: 0, original: null, snappedAt: null, erased: false });
  const lassoRef = React.useRef<{ page: number; points: number[] } | null>(null);
  /** The wet stroke: the SVG path element per page, the `d` built up as the
   *  pencil moves, and where it last was. Written to directly on the DOM rather
   *  than through state, because a React render per pointer sample is the thing
   *  that made the pen feel heavy. */
  const wetRefs = React.useRef(new Map<number, SVGGElement>());
  const wet = React.useRef<{ page: number; d: string; x: number; y: number; width: number } | null>(null);
  const wetFrame = React.useRef<number | null>(null);
  /** The browser's predicted next sample, for the wet stroke only: drawing
   *  one frame ahead of the hand is what makes ink feel attached to the
   *  nib instead of trailing it. Never stored. */
  const predictedRef = React.useRef<{ u: number; v: number } | null>(null);
  /** When a pencil was last seen (hover or down): a touch right after it
   *  is the palm, not a finger that means to write. */
  const penSeenAtRef = React.useRef(0);
  /** Two touches on the page: they move and pinch it, tool armed or not. */
  /** Every touch currently down, so the second one is recognised as a
   *  page gesture whatever the armed tool was doing with the first. */
  const touchesRef = React.useRef(new Map<number, { x: number; y: number }>());
  const gestureRef = React.useRef<{
    ids: Map<number, { x: number; y: number }>;
    /** Where the pair landed: the preview is cumulative from here, so
     *  the reader never has to commit a step to know the next one. */
    startMid: { x: number; y: number };
    startDist: number;
  } | null>(null);
  const nibAngleRef = React.useRef(nibAngle);
  nibAngleRef.current = nibAngle;

  /** Paint the newest samples of the stroke, once per frame.
   *
   *  The path string is appended to, not rebuilt: one `L` per new sample, with
   *  the width the pen reported for that sample. The finished mark is drawn
   *  from the full outline when the stroke ends, so the wet line only has to
   *  follow the nib closely.
   */
  const paintWet = React.useCallback(() => {
    wetFrame.current = null;
    const state = wet.current;
    const current = draftRef.current;
    if (!state || !current) return;
    const group = wetRefs.current.get(state.page);
    if (!group) return;
    const box = pages.find((candidate) => candidate.page === state.page);
    if (!box) return;
    // The wet stroke is the finished mark's own outline, recomputed from the
    // samples so far. It has to be: a line drawn one way while the pencil is
    // down and another way when it lifts makes every stroke change shape at
    // pointerup, which reads as broken even at 60fps.
    // The whole outline, every frame: decimating it made the wet stroke a
    // coarser shape than the committed one, and the change at lift read
    // as a glitch. Only a very long stroke strides, and it keeps its last
    // sample so the nib never lags. One stride for every per-sample
    // array, so pressures stay aligned with points.
    const stride = current.points.length > 2600 ? 4 : current.points.length > 1400 ? 3 : current.points.length > 700 ? 2 : 1;
    let preview: InkMark = stride === 1
      ? current
      : {
          ...current,
          points: current.points.filter((_, index) => Math.floor(index / 2) % stride === 0),
          pressures: current.pressures?.filter((_, index) => index % stride === 0),
          tilts: current.tilts?.filter((_, index) => index % stride === 0),
          azimuths: current.azimuths?.filter((_, index) => index % stride === 0),
          speeds: current.speeds?.filter((_, index) => index % stride === 0),
        };
    const predicted = smartRef.current.original ? null : predictedRef.current;
    if (predicted) {
      preview = {
        ...preview,
        points: [...preview.points, predicted.u, predicted.v],
        pressures: [...(preview.pressures ?? []), 0.5],
        speeds: [...(preview.speeds ?? []), 0],
      };
    }
    // The wet stroke is the committed mark's own paths - one outline for a
    // round nib, the chunked winding groups for a flat one - inside one
    // opacity group, so a chisel crossing itself mid-stroke already looks
    // like the mark it will become instead of changing shape at lift. The
    // group grows path children as a long flat stroke crosses chunk
    // boundaries; that is direct DOM work, still no React render per sample.
    const paths = pathsFor(preview, box, nibAngleRef.current, true);
    // Attribute writes invalidate style even when the value is the
    // same; only `d` changes frame to frame, so the rest are written
    // only when they actually differ.
    if (group.getAttribute("opacity") !== String(current.opacity)) {
      group.setAttribute("opacity", String(current.opacity));
    }
    while (group.children.length < paths.length) {
      group.appendChild(document.createElementNS("http://www.w3.org/2000/svg", "path"));
    }
    for (let index = 0; index < group.children.length; index += 1) {
      const path = group.children[index];
      path.setAttribute("d", paths[index] ?? "");
      if (path.getAttribute("fill") !== current.colour) path.setAttribute("fill", current.colour);
      if (path.getAttribute("fill-rule") !== "nonzero") path.setAttribute("fill-rule", "nonzero");
      // No stroke: the committed mark is a filled shape with no outline of
      // its own, and a 0.75px stroke on the wet path made a stroke look
      // heavier while it was being drawn than it did the moment the pencil
      // lifted.
      if (path.getAttribute("stroke") !== "none") path.setAttribute("stroke", "none");
    }
  }, [pages]);

  const scheduleWet = React.useCallback(() => {
    if (wetFrame.current !== null) return;
    wetFrame.current = requestAnimationFrame(paintWet);
  }, [paintWet]);

  const clearWet = React.useCallback(() => {
    if (wetFrame.current !== null) {
      cancelAnimationFrame(wetFrame.current);
      wetFrame.current = null;
    }
    const state = wet.current;
    if (state) {
      const group = wetRefs.current.get(state.page);
      if (group) for (const path of group.children) path.setAttribute("d", "");
    }
    wet.current = null;
  }, []);

  // Page boxes move on every zoom, reflow and render, and nothing in the DOM
  // tells us when: pdf.js writes inline styles. Measuring on the revision the
  // reader bumps, and on resize, covers both.
  React.useEffect(() => {
    const measure = () =>
      setPages((was) => {
        const next = measurePages(container);
        // Same boxes, same array: a re-measure that changed nothing must
        // not re-render every ink SVG on screen mid-scroll.
        if (
          was.length === next.length &&
          was.every((box, i) => box.page === next[i].page && box.left === next[i].left && box.top === next[i].top && box.width === next[i].width && box.height === next[i].height && box.element === next[i].element)
        ) return was;
        return next;
      });
    measure();
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [container, revision]);

  React.useEffect(() => {
    if (!container) return;
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      const view = container.getBoundingClientRect();
      const next = new Set<number>();
      for (const box of pages) {
        const rect = box.element.getBoundingClientRect();
        if (rect.bottom > view.top - view.height && rect.top < view.bottom + view.height) {
          next.add(box.page);
        }
      }
      setNearPages((was) => {
        if (was && was.size === next.size && [...next].every((p) => was.has(p))) return was;
        return next;
      });
    };
    const onScroll = () => { if (frame === null) frame = requestAnimationFrame(measure); };
    measure();
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [container, pages]);

  const active = tool !== "none";

  /** Take the nearest stroke to a point on a page, if the finger is on one. */
  const eraseAt = React.useCallback(
    (page: number, point: Point, width: number) => {
      // Whole-mark eraser: a typed box goes entire, like a stroke.
      const boxHere = texts.find(
        (mark) =>
          mark.page === page &&
          point.x >= mark.left &&
          point.x <= mark.left + mark.width &&
          point.y >= mark.top &&
          point.y <= mark.top + mark.height,
      );
      if (boxHere) {
        onRemoveTexts?.([boxHere.id]);
        return;
      }
      // One family of marks, one gesture: a highlight goes the same way a
      // stroke does, and it wins when the finger is inside one.
      const highlightHere = highlights.find((mark) => mark.page === page && inHighlight(mark, point));
      if (highlightHere) {
        onHighlights(highlights.filter((mark) => mark.id !== highlightHere.id));
        return;
      }
      const reach = 16 / Math.max(1, width);
      const onPage = marks.filter((mark) => mark.page === page);
      const index = strokeUnder(
        onPage.map((mark) => ({ points: mark.points, pressures: mark.pressures })),
        point,
        reach,
      );
      if (index < 0) return;
      onMarks(marks.filter((mark) => mark.id !== onPage[index].id));
    },
    [marks, highlights, texts, onMarks, onHighlights, onRemoveTexts],
  );

  // The pointer belongs to the layer only while a tool that draws is armed.
  // Otherwise a scroll, a text selection and a highlight all stay pdf.js's.
  React.useEffect(() => {
    if (!container || !active) return;
    const style = container.style;
    const previous = style.touchAction;
    // The pencils on the screen and the pointer that owns the stroke in
    // progress live in refs, not in this closure: starting a stroke re-measures
    // the pages, which re-renders and re-subscribes these listeners, and a palm
    // that arrived before the pencil would otherwise be forgotten half a
    // gesture later.
    const pencilsDown = pencilsRef.current;
    const owns = () => strokePointerRef.current;
    // While a tool is armed the browser's own pan/pinch stand down and
    // the layer answers fingers itself: in touch mode one finger works
    // the tool, in pencil-only mode one finger pans the page by hand
    // (below) — either way a native scroll mid-stroke or mid-pinch is
    // the conflict that made writing feel broken. The pan tool and no
    // tool keep the native scroller, momentum and all.
    if (toolHoldsPageGestures(tool)) style.touchAction = "none";
    const previousCursor = style.cursor;
    if (toolMovesPage(tool)) style.cursor = "grab";

    /** How long one tap may last, and how far either finger may travel before
     *  it is a pinch or a scroll instead of a tap. A finger that rests on glass
     *  for longer than this is not tapping. */
    const TAP_MS = 320;
    const TAP_SLOP = 12;

    /** The window between the two taps of a double tap. The platform owns this
     *  number - it is the OS double-click interval - and the web exposes no way
     *  to read it. What the web does expose is the browser's own verdict: a
     *  second click it counted as part of a double click arrives with
     *  `detail === 2`. So the window is learned from those verdicts, and until
     *  one has been seen the fallback below is used. It is a fallback, not the
     *  rule: as soon as the browser decides a double click in front of us, its
     *  interval replaces it. */
    const FALLBACK_DOUBLE_TAP_MS = 320;

    const learnDoubleTapWindow = (event: MouseEvent) => {
      const now = performance.now();
      if (event.detail === 2 && lastClickAtRef.current) {
        const interval = now - lastClickAtRef.current;
        // The browser's own answer, kept inside what a hand can do.
        if (interval > 80 && interval < 800) doubleTapWindowRef.current = interval;
      }
      lastClickAtRef.current = now;
    };

    /** A two-finger tap in progress. Two fingers, no travel, both lifted inside
     *  TAP_MS. Anything else - a third finger, a stroke already being drawn,
     *  either finger moving - clears it, so a pinch and a two-finger scroll
     *  cannot undo by accident. */

    const tapWindow = () => doubleTapWindowRef.current || FALLBACK_DOUBLE_TAP_MS;

    // Smart shapes: the hand rests at the end of a rough shape and the
    // stroke snaps clean; lifting straight away keeps it freehand.
    // The timer lives in a ref and this effect's cleanup never clears
    // it — the effect re-subscribes as pages re-measure mid-stroke,
    // and clearing here would cancel the hold the student is in.
    const clearSmartHold = () => {
      if (smartRef.current.timer !== null) window.clearTimeout(smartRef.current.timer);
      smartRef.current.timer = null;
      smartRef.current.timerDeadline = 0;
    };
    const resetSmart = () => {
      clearSmartHold();
      smartRef.current.tracker.reset();
      smartRef.current.refusedKey = null;
      smartRef.current.original = null;
      smartRef.current.snappedAt = null;
      smartRef.current.erased = false;
    };
    /** One snap attempt. True when it handled the stroke (snapped or
     *  erased); false leaves the caller to retry while the hand is
     *  still resting — the first attempt can land while the last
     *  corner is still settling, and one refusal must not spend the
     *  whole hold. */
    const trySmartSnap = (): boolean => {
      smartRef.current.timer = null;
      smartRef.current.lastTryAt = performance.now();
      const current = draftRef.current;
      const state = drawing.current;
      if (!current || !state || smartRef.current.original || smartRef.current.erased) return true;
      if (!smartInk || !smartToolEligible(tool)) return true;
      const aspect = state.height / state.width;
      // Scratch-out first: a scribble held still over existing ink
      // erases what it covers, Apple Notes style. The scribble
      // itself is never stored, and the removal goes through
      // onMarks as one commit, so one undo brings the writing back.
      // A scribble over empty page erases nothing and stays a
      // stroke — the student may simply be shading.
      if (isScribbleStroke(current.points, aspect)) {
        const pageMarks = marks.filter((mark) => mark.page === current.page);
        const targets = scribbleEraseTargets(current.points, pageMarks, aspect);
        if (targets.length) {
          const gone = new Set(targets.map((index) => pageMarks[index].id));
          smartRef.current.erased = true;
          smartRef.current.snappedAt = {
            u: current.points[current.points.length - 2],
            v: current.points[current.points.length - 1],
          };
          clearWet();
          haptic("warning");
          onMarks(marks.filter((mark) => !gone.has(mark.id)));
          return true;
        }
      }
      const refusedKey = `${current.points.length}:${current.points[current.points.length - 2]}:${current.points[current.points.length - 1]}`;
      if (smartRef.current.refusedKey === refusedKey) return true;
      const shape = recognizeSmartShape(current.points, aspect);
      if (!shape) {
        smartRef.current.refusedKey = refusedKey;
        return false;
      }
      smartRef.current.refusedKey = null;
      const pressure = medianOf(current.pressures, 0.5);
      const tilt = medianOf(current.tilts, Math.PI / 2);
      const azimuth = current.azimuths?.[current.azimuths.length - 1] ?? 0;
      smartRef.current.original = {
        points: [...current.points],
        pressures: current.pressures ? [...current.pressures] : undefined,
        speeds: current.speeds ? [...current.speeds] : undefined,
        tilts: current.tilts ? [...current.tilts] : undefined,
        azimuths: current.azimuths ? [...current.azimuths] : undefined,
      };
      smartRef.current.snappedAt = {
        u: current.points[current.points.length - 2],
        v: current.points[current.points.length - 1],
      };
      // The shape is an ordinary stroke from here: same tool, colour,
      // width and opacity, per-sample arrays flattened to what the
      // hand was doing, so it stores, erases, lassos and undoes
      // exactly like the freehand stroke it replaced.
      const count = Math.floor(shape.points.length / 2);
      current.points = shape.points;
      current.pressures = Array.from({ length: count }, () => pressure);
      current.speeds = Array.from({ length: count }, () => 0);
      current.tilts = Array.from({ length: count }, () => tilt);
      current.azimuths = Array.from({ length: count }, () => azimuth);
      haptic("selection");
      scheduleWet();
      return true;
    };
    /** Feed one pointer sample to the dwell tracker and keep a timer
     *  on its deadline, for the hand that rests so still it sends no
     *  samples at all. The deadline is computed from when the hand
     *  came to rest, so jitter samples re-aim the timer at the same
     *  moment instead of postponing it — the old anchor rule let
     *  settling drift push the snap out forever. */
    const armSmartHold = (u: number, v: number, timeMs: number) => {
      if (!smartInk || !smartToolEligible(tool)) return;
      const state = drawing.current;
      if (!state) return;
      const fired = smartRef.current.tracker.sample(u * state.width, v * state.height, timeMs);
      if (fired) {
        clearSmartHold();
        if (!trySmartSnap()) scheduleSmartRetry();
        return;
      }
      let remaining = SMART_HOLD_MS - smartRef.current.tracker.stillFor(timeMs);
      if (remaining <= 0) remaining = Math.max(0, 150 - (timeMs - smartRef.current.lastTryAt));
      // The deadline is when the hand came to rest plus the hold;
      // samples that do not move it (the mouse reporting at hundreds
      // of hertz while drawing, jitter while resting) keep the timer
      // already armed instead of clearing and re-arming per sample.
      // A mouse that stops moving sends no more samples, so the
      // timer armed by its last travelling sample is what fires.
      const deadline = timeMs + Math.max(0, remaining);
      if (smartRef.current.timer !== null && Math.abs(deadline - smartRef.current.timerDeadline) < 60) return;
      clearSmartHold();
      smartRef.current.timerDeadline = deadline;
      smartRef.current.timer = window.setTimeout(() => {
        smartRef.current.timer = null;
        smartRef.current.timerDeadline = 0;
        if (!drawing.current || !draftRef.current) return;
        if (smartRef.current.tracker.stillFor(performance.now()) < SMART_HOLD_MS - 5) return;
        if (!trySmartSnap()) scheduleSmartRetry();
      }, Math.max(0, remaining));
    };
    const scheduleSmartRetry = () => {
      clearSmartHold();
      smartRef.current.timerDeadline = performance.now() + 150;
      smartRef.current.timer = window.setTimeout(() => {
        smartRef.current.timer = null;
        smartRef.current.timerDeadline = 0;
        if (!drawing.current || !draftRef.current) return;
        if (!trySmartSnap()) scheduleSmartRetry();
      }, 150);
    };

    const noteTapDown = (event: PointerEvent) => {
      if (event.pointerType !== "touch") return;
      // A finger landing while a stroke is being drawn is a second finger on
      // the page, not half a tap: with a finger drawing, the first one already
      // owns the stroke.
      if (drawing.current || strokePointerRef.current !== null) {
        tapRef.current = null;
        return;
      }
      const tap = tapRef.current;
      if (!tap) {
        // The first finger of a new tap. If the last one ended inside the
        // double-tap window, this tap is the second half of a double tap; the
        // interval is measured from the end of one tap to the start of the
        // next, which is how a double tap is defined and is kinder than
        // measuring end to end.
        const now = performance.now();
        const paired = lastTapAtRef.current > 0 && now - lastTapAtRef.current <= tapWindow();
        if (paired) lastTapAtRef.current = 0;
        tapRef.current = { ids: new Set([event.pointerId]), count: 1, at: event.timeStamp, x: event.clientX, y: event.clientY, valid: true, paired };
        return;
      }
      if (tap.ids.has(event.pointerId)) return;
      tap.ids.add(event.pointerId);
      tap.count += 1;
      if (tap.count > 2) tap.valid = false;
    };

    const noteTapMove = (event: PointerEvent) => {
      const tap = tapRef.current;
      if (!tap || event.pointerType !== "touch") return;
      if (Math.hypot(event.clientX - tap.x, event.clientY - tap.y) > TAP_SLOP) tap.valid = false;
    };

    /** What this lift was: the second half of a two-finger double tap, a single
     *  two-finger tap that is now waiting for a partner, or nothing. */
    const noteTapUp = (event: PointerEvent): "undo" | "armed" | "none" => {
      const tap = tapRef.current;
      if (!tap || event.pointerType !== "touch" || !tap.ids.has(event.pointerId)) return "none";
      tap.ids.delete(event.pointerId);
      if (tap.ids.size > 0) return "none";
      const held = event.timeStamp - tap.at;
      const tapped = tap.valid && tap.count === 2 && held <= TAP_MS;
      const paired = tap.paired;
      tapRef.current = null;
      if (!tapped) return "none";
      // A tap that lands too late is not two single taps: it is one tap that
      // arms a new window and undoes nothing.
      lastTapAtRef.current = performance.now();
      return paired ? "undo" : "armed";
    };

    const down = (event: PointerEvent) => {
      if (event.pointerType === "pen") {
        penSeenAtRef.current = performance.now();
        // The pencil is here to write: a finger pan that started before
        // it (a palm settling) ends now, not under the stroke.
        if (panRef.current?.glide) panRef.current = null;
        stopMomentum();
      }
      // A second finger means the page, not the tool: whatever stroke the
      // first finger started is abandoned (never committed), and the pair
      // moves/pinches the page until they lift. This is the escape hatch
      // that touch-exclusive drawing owes the student.
      if (event.pointerType === "touch" && toolMovesPage(tool)) {
        // The pan tool leaves two fingers to the browser and the
        // reader's gesture preview; a manual gesture here would fight
        // the native scroll the first finger already started.
        touchesRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        noteTapDown(event);
        return;
      }
      if (event.pointerType === "touch" && (gestureRef.current || touchesRef.current.size >= 1)) {
        stopMomentum();
        panRef.current = null;
        const gesture = gestureRef.current ?? {
          ids: new Map<number, { x: number; y: number }>(),
          startMid: { x: event.clientX, y: event.clientY },
          startDist: 0,
        };
        if (!gesture.ids.size) {
          for (const [id, point] of touchesRef.current) gesture.ids.set(id, point);
        }
        gesture.ids.set(event.pointerId, { x: event.clientX, y: event.clientY });
        const points = Array.from(gesture.ids.values());
        if (points.length >= 2 && !gesture.startDist) {
          gesture.startMid = {
            x: (points[0].x + points[1].x) / 2,
            y: (points[0].y + points[1].y) / 2,
          };
          gesture.startDist = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
        }
        gestureRef.current = gesture;
        touchesRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (drawing.current) {
          resetSmart();
          drawing.current = null;
          draftRef.current = null;
          setDraft(null);
          lassoRef.current = null;
          setLasso(null);
          setRulerGuide(null);
          clearWet();
          strokePointerRef.current = null;
        }
        event.preventDefault();
        return;
      }
      if (event.pointerType === "touch") {
        touchesRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      }
      noteTapDown(event);
      if (event.button !== 0 && event.pointerType === "mouse") return;
      stopMomentum();
      // One pointer moves the page instead of marking it: the pan tool
      // (pencil/mouse by hand here, a finger natively), or — pencil-only
      // mode — one finger while any tool is armed. The palm that follows
      // the pencil down is not that finger.
      if (pointerMayPan({ pointerType: event.pointerType, tool, pencilDown: pencilsDown.size > 0, mode: inputMode })) {
        if (toolMovesPage(tool) && event.pointerType === "touch") return;
        panRef.current = {
          id: event.pointerId, x: event.clientX, y: event.clientY,
          vx: 0, vy: 0, t: event.timeStamp,
          glide: event.pointerType === "touch",
        };
        event.preventDefault();
        return;
      }
      if (toolPlacesText(tool)) {
        // Placing a box is annotating, and an armed tool owns the touch:
        // a finger places the box, exactly as it would draw. A palm that
        // follows a hovering pencil is still ignored.
        if (event.pointerType === "touch" && (pencilsDown.size > 0 || performance.now() - penSeenAtRef.current < 1500)) return;
        // A press that landed on a box belongs to the box: it decides for
        // itself whether it was a tap (open the editor) or a drag (move it).
        // This listener sits on the layer, so it runs before the box's own
        // React handler; it has to stand aside rather than guess.
        const target = event.target as Element | null;
        if (target?.closest?.("foreignObject")) return;
        const boxes = measurePages(container);
        setPages(boxes);
        const hit = pageAt(boxes, container, event.clientX, event.clientY);
        if (!hit) return;
        event.preventDefault();
        // A tap on a box that is already there opens it; anywhere else is a
        // new box at the tap.
        const under = texts.find((mark) => mark.page === hit.box.page && hit.u >= mark.left && hit.u <= mark.left + mark.width && hit.v >= mark.top && hit.v <= mark.top + mark.size * 4);
        if (under) onEditText?.(under.id);
        else onPlaceText?.(hit.box.page, hit.u, hit.v);
        return;
      }
      const pencilDown = pencilsDown.size > 0;
      if (event.pointerType === "pen") pencilsDown.add(event.pointerId);
      // A finger moves the page, and a palm is a finger that arrives while the
      // pencil is already down. Neither is a stroke, and neither is ours to
      // preventDefault: leaving it alone is what keeps the page scrolling.
      if (!pointerMayPaint({
        pointerType: event.pointerType,
        tool,
        pencilDown,
        penNearby: performance.now() - penSeenAtRef.current < 1500,
        mode: inputMode,
      })) return;
      strokePointerRef.current = event.pointerId;
      const boxes = measurePages(container);
      setPages(boxes);
      const hit = pageAt(boxes, container, event.clientX, event.clientY);
      if (!hit) return;
      const point = { x: hit.u, y: hit.v };

      const pageMarks = marks.filter((mark) => mark.page === hit.box.page);
      const ink: InkStroke[] = pageMarks.map((mark) => ({ points: mark.points, pressures: mark.pressures }));

      if (tool === "eraser") {
        // The eraser keeps going while the pencil is down, the way a rubber
        // does: one tap is a tap, a drag clears a run of strokes.
        drawing.current = { page: hit.box.page, width: hit.box.width, height: hit.box.height, velocity: null, nib: 0, last: { t: event.timeStamp, u: hit.u, v: hit.v } };
        eraseAt(hit.box.page, point, hit.box.width);
        event.preventDefault();
        return;
      }

      if (tool === "lasso") {
        event.preventDefault();
        drawing.current = { page: hit.box.page, width: hit.box.width, height: hit.box.height, velocity: null, nib: 0, last: { t: event.timeStamp, u: hit.u, v: hit.v } };
        lassoRef.current = { page: hit.box.page, points: [hit.u, hit.v] };
        setLasso(lassoRef.current);
        return;
      }

      if (tool === "ruler") {
        // The guide starts as a point: it takes its direction from the first
        // movement, which is also what the stroke is constrained to.
        setRulerGuide({ page: hit.box.page, x1: hit.u, y1: hit.v, x2: hit.u, y2: hit.v });
      }

      event.preventDefault();
      // Pressure and tilt shape the width around the picked weight, with
      // a fixed light-line floor so the lightest touch still shows.
      const nib = Math.max(1, widthFraction(tool as InkToolName, weight) * hit.box.width);
      drawing.current = {
        page: hit.box.page,
        width: hit.box.width,
        height: hit.box.height,
        velocity: null,
        nib,
        last: { t: event.timeStamp, u: hit.u, v: hit.v },
      };
      const next: InkMark = {
        id: `draft-${Date.now()}`,
        page: hit.box.page,
        points: [hit.u, hit.v],
        // A tool with pressure or tilt switched off records neither: the switch
        // is about what the stroke carries, not only about how it looks while
        // it is being drawn.
        pressures: [event.pressure || 0.5],
        speeds: [0],
        tilts: [altitudeOf(event)],
        azimuths: [azimuthOf(event)],
        colour,
        // A ruled line is drawn with the pen's profile but must not taper
        // along its length, so it keeps the pen's range and a flat width.
        tool: tool === "ruler" ? "pen" : (tool as "pen" | "pencil" | "mono" | "chisel" | "marker"),
        width: widthFraction(tool as InkToolName, weight),
        // The marker is translucent by nature, whatever the slider
        // was left at: a free highlighter that covers the words is
        // just a wide pen.
        opacity: tool === "marker" ? Math.min(opacity, 0.55) : tool === "pencil" ? Math.min(opacity, 0.75) : tool === "mono" ? 1 : opacity,
        // Pressure and tilt shape the line (Eyad, 2026-12-26); the
        // technical pen and the ruler stay constant on purpose.
        tapered: tool !== "mono" && tool !== "ruler",
        nib: tool === "chisel" || tool === "marker" ? nibAngle : undefined,
      };
      draftRef.current = next;
      resetSmart();
      armSmartHold(hit.u, hit.v, event.timeStamp);
      // One render to give the wet path its colour and opacity; from here the
      // stroke is written straight to that element.
      setDraft(next);
      for (const [page, group] of wetRefs.current) {
        if (page !== hit.box.page) for (const path of group.children) path.setAttribute("d", "");
      }
      wet.current = {
        page: hit.box.page,
        d: `M ${(hit.u * hit.box.width).toFixed(2)} ${(hit.v * hit.box.height).toFixed(2)} `,
        x: hit.u * hit.box.width,
        y: hit.v * hit.box.height,
        width: Math.max(1, next.width * hit.box.width),
      };
      setSelected([]);
      // Capture the stroke pointer to the container: a hand resting
      // at the page edge, or drifting over the bar mid-hold, must not
      // lose its move/up to whatever is under the nib — losing the
      // up commits nothing and losing moves starves the hold.
      try {
        container.setPointerCapture(event.pointerId);
      } catch {
        // A pointer the browser already considers gone; the stroke
        // still works through the container listeners.
      }
    };

    const move = (event: PointerEvent) => {
      if (event.pointerType === "pen") penSeenAtRef.current = performance.now();
      if (event.pointerType === "touch" && touchesRef.current.has(event.pointerId)) {
        touchesRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      }
      const gesture = gestureRef.current;
      if (gesture && event.pointerType === "touch" && gesture.ids.has(event.pointerId)) {
        gesture.ids.set(event.pointerId, { x: event.clientX, y: event.clientY });
        const points = Array.from(gesture.ids.values());
        if (points.length >= 2) {
          const mid = {
            x: (points[0].x + points[1].x) / 2,
            y: (points[0].y + points[1].y) / 2,
          };
          const dist = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
          // Preview only, cumulative from where the pair landed: the
          // reader transform-scales the column and nothing re-lays out,
          // re-rasters or scrolls until the fingers lift. The old path
          // committed a new scale every 2% of travel — a full column
          // re-layout and a blanked canvas per step, which is the
          // flicker Eyad saw on the iPad.
          const ratio = gesture.startDist > 24 && dist > 24 ? dist / gesture.startDist : 1;
          onPinchPreview?.(ratio, gesture.startMid, mid);
        }
        event.preventDefault();
        return;
      }
      noteTapMove(event);
      const pan = panRef.current;
      if (pan && pan.id === event.pointerId) {
        const dx = event.clientX - pan.x;
        const dy = event.clientY - pan.y;
        container.scrollLeft -= dx;
        container.scrollTop -= dy;
        const dt = Math.max(1, event.timeStamp - pan.t);
        // Smoothed, so one jittery sample does not launch the page.
        pan.vx = pan.vx * 0.7 + (dx / dt) * 0.3;
        pan.vy = pan.vy * 0.7 + (dy / dt) * 0.3;
        pan.x = event.clientX;
        pan.y = event.clientY;
        pan.t = event.timeStamp;
        return;
      }
      // A pen reports faster than the screen paints, so its movement arrives in
      // bursts: the event we are handed is the last of several, and the ones
      // before it are only reachable through getCoalescedEvents. Keeping just
      // the last one throws away the shape of a fast stroke - on WebKit it is
      // the difference between the curve that was drawn and a straight line
      // between frames. Each sample goes through the same path as before, in
      // the order it was produced, so widths and taper are untouched.
      // One layout read per move event, shared by its coalesced
      // samples: getBoundingClientRect per sample forced layout
      // work into the middle of a high-rate mouse stream.
      const drawingBox = drawing.current;
      const pageBox = drawingBox
        ? (pages.length ? pages : measurePages(container)).find((candidate) => candidate.page === drawingBox.page)
        : undefined;
      const pageRect = pageBox?.element.getBoundingClientRect();
      const coalesced = typeof event.getCoalescedEvents === "function" ? event.getCoalescedEvents() : [];
      if (coalesced.length > 1) {
        for (const sample of coalesced) addSample(sample, pageBox, pageRect);
      } else {
        addSample(event, pageBox, pageRect);
      }
      // One predicted sample ahead for the wet stroke only — for a
      // pen. Prediction exists to hide pen latency; a desktop mouse
      // already reports faster than the screen paints, and its
      // extrapolated tip overshot on every direction change and was
      // pulled back by the next real sample: the flicker at the tip
      // Eyad saw drawing with the mouse.
      const predicted = event.pointerType === "pen" && typeof event.getPredictedEvents === "function"
        ? event.getPredictedEvents()
        : [];
      const next = predicted[predicted.length - 1];
      if (next && drawingBox && pageRect && draftRef.current) {
        predictedRef.current = {
          u: (next.clientX - pageRect.left) / pageRect.width,
          v: (next.clientY - pageRect.top) / pageRect.height,
        };
        scheduleWet();
      } else {
        predictedRef.current = null;
      }
    };

    const addSample = (event: PointerEvent, pageBox?: PageBox, pageRect?: DOMRect) => {
      const box = drawing.current;
      if (!box) return;
      // A palm sliding across the page while the pencil writes is not the hand
      // drawing: only the pointer that started the stroke moves it.
      if (!pointerOwnsStroke(event.pointerId, owns())) return;
      const page = pageBox ?? (pages.length ? pages : measurePages(container)).find((candidate) => candidate.page === box.page);
      if (!page) return;
      const rect = pageRect ?? page.element.getBoundingClientRect();
      const u = (event.clientX - rect.left) / rect.width;
      const v = (event.clientY - rect.top) / rect.height;
      const samplePressure = event.pressure || 0.5;

      if (tool === "eraser") {
        eraseAt(page.page, { x: u, y: v }, page.width);
        return;
      }

      if (tool === "lasso") {
        const current = lassoRef.current;
        if (!current) return;
        const last = { x: current.points[current.points.length - 2], y: current.points[current.points.length - 1] };
        // Sample densely: the even-odd test can only see points it has.
        if (Math.hypot(u - last.x, v - last.y) < 0.004) return;
        lassoRef.current = { ...current, points: [...current.points, u, v] };
        setLasso(lassoRef.current);
        return;
      }

      const current = draftRef.current;
      if (!current) return;
      if (smartRef.current.erased && smartRef.current.snappedAt) {
        const movedPx = Math.hypot(
          (u - smartRef.current.snappedAt.u) * box.width,
          (v - smartRef.current.snappedAt.v) * box.height,
        );
        if (movedPx <= 24) return;
        // Still in the same touch, the student scribbles on — at a
        // dot the first scribble missed, say. A fresh draft starts
        // here; the spent scribble never reaches the page.
        current.points = [u, v];
        current.pressures = [samplePressure];
        current.speeds = [0];
        current.tilts = [altitudeOf(event)];
        current.azimuths = [azimuthOf(event)];
        smartRef.current.erased = false;
        smartRef.current.snappedAt = null;
        armSmartHold(u, v, event.timeStamp);
        scheduleWet();
        return;
      }
      if (smartRef.current.original && smartRef.current.snappedAt) {
        const movedPx = Math.hypot(
          (u - smartRef.current.snappedAt.u) * box.width,
          (v - smartRef.current.snappedAt.v) * box.height,
        );
        if (movedPx <= 16) return;
        // The student kept drawing: hand the freehand stroke back
        // untouched and let this sample extend it, as if the snap
        // had only been a preview. Holding still again re-snaps.
        const original = smartRef.current.original;
        current.points = original.points;
        current.pressures = original.pressures;
        current.speeds = original.speeds;
        current.tilts = original.tilts;
        current.azimuths = original.azimuths;
        smartRef.current.original = null;
        smartRef.current.snappedAt = null;
        armSmartHold(u, v, event.timeStamp);
      }
      if (tool === "ruler") {
        const end = constrainToLine({ x: current.points[0], y: current.points[1] }, { x: u, y: v });
        const next = { ...current, points: [current.points[0], current.points[1], end.x, end.y], pressures: [0.5, 0.5] };
        draftRef.current = next;
        setDraft(next);
        // The guide runs past the stroke at both ends, the way a straight edge
        // does: it is the line being drawn along, not the stroke itself.
        const dx = end.x - current.points[0];
        const dy = end.y - current.points[1];
        const length = Math.hypot(dx, dy) || 1;
        const overshoot = 0.09;
        setRulerGuide({
          page: current.page,
          x1: current.points[0] - (dx / length) * overshoot,
          y1: current.points[1] - (dy / length) * overshoot,
          x2: end.x + (dx / length) * overshoot,
          y2: end.y + (dy / length) * overshoot,
        });
        return;
      }
      const lastX = current.points[current.points.length - 2];
      const lastY = current.points[current.points.length - 1];
      // Every sample feeds the hold tracker, including the ones too
      // close together to store: a resting pencil's jitter is
      // exactly the evidence that it is resting, and starving the
      // tracker of it left the hold to a timer aimed by the last
      // travelling sample.
      armSmartHold(u, v, event.timeStamp);
      // Once the hand has plainly come to rest, its samples stop
      // joining the stroke. The drift and tremor of a hold are not
      // drawing, and appending them dragged a tail onto the shape
      // the recogniser then had to forgive — a held line grew a
      // hook, a held square's closure wandered. Moving on resumes
      // appending from the rest point.
      if (
        smartInk && smartToolEligible(tool) &&
        smartRef.current.tracker.stillFor(event.timeStamp) >= 160 &&
        Math.hypot((u - lastX) * box.width, (v - lastY) * box.height) <= 18
      ) {
        return;
      }
      // About half a CSS pixel of travel: denser than that is bytes for
      // nothing, sparser is what made curves come out as chords.
      if (Math.hypot(u - lastX, v - lastY) < 0.0007) return;
      // Mutate the draft's arrays in place: spreading five arrays per
      // sample made a long stroke O(n^2) in copies before any drawing.
      // The draft object is not React state after its first render, so
      // nothing observes the mutation until the stroke commits.
      current.points.push(u, v);
      (current.pressures ??= []).push(samplePressure);
      (current.speeds ??= []).push(speedOf(event, u, v));
      (current.tilts ??= []).push(altitudeOf(event));
      (current.azimuths ??= []).push(azimuthOf(event));
      // A scribble that just erased cleared the wet stroke; painting
      // it again would show the spent scribble until the lift.
      if (!smartRef.current.erased) scheduleWet();
    };

    /** Page widths per second at this sample. A simulated stroke already takes
     *  its width from its speed, so it reports zero here and the width is not
     *  thinned twice. */
    const speedOf = (event: PointerEvent, u: number, v: number) => {
      const state = drawing.current;
      if (!state) return 0;
      const elapsed = Math.max(1, event.timeStamp - state.last.t);
      const travel = Math.hypot(u - state.last.u, v - state.last.v);
      state.last = { t: event.timeStamp, u, v };
      return (travel / elapsed) * 1000;
    };

    const up = (event: PointerEvent) => {
      predictedRef.current = null;
      if (event.pointerType === "touch") touchesRef.current.delete(event.pointerId);
      const gesture = gestureRef.current;
      if (gesture && event.pointerType === "touch" && gesture.ids.has(event.pointerId)) {
        gesture.ids.delete(event.pointerId);
        if (gesture.ids.size < 2) {
          gestureRef.current = null;
          // One commit for the whole pinch, now the fingers are done.
          onPinchEnd?.();
        }
        if (event.type === "pointercancel") tapRef.current = null;
        else if (noteTapUp(event) === "undo") onUndoTap?.();
        return;
      }
      if (event.type === "pointercancel") tapRef.current = null;
      else if (!drawing.current && noteTapUp(event) === "undo") onUndoTap?.();
      if (panRef.current && panRef.current.id === event.pointerId) {
        const pan = panRef.current;
        panRef.current = null;
        // A finger flick glides: the manual pan stands in for the native
        // scroller in pencil-only mode, and a page that stops dead at
        // lift is the tell that it is not one. Decays per frame; any new
        // touch, pencil or pinch stops it (see down()).
        const speed = Math.hypot(pan.vx, pan.vy);
        if (pan.glide && event.type === "pointerup" && speed > 0.25) {
          let vx = pan.vx * 16;
          let vy = pan.vy * 16;
          const step = () => {
            container.scrollLeft -= vx;
            container.scrollTop -= vy;
            vx *= 0.94;
            vy *= 0.94;
            momentumRef.current = Math.hypot(vx, vy) > 0.4 ? requestAnimationFrame(step) : null;
          };
          momentumRef.current = requestAnimationFrame(step);
        }
      }
      if (event.pointerType === "pen") pencilsDown.delete(event.pointerId);
      // Only the pointer that owns the stroke may end it. A finger lifting
      // while the pencil was still down used to clear the wet stroke here, so
      // the line vanished until the pencil moved again.
      if (!pointerOwnsStroke(event.pointerId, owns())) return;
      try {
        if (container.hasPointerCapture(event.pointerId)) container.releasePointerCapture(event.pointerId);
      } catch {
        // Already released by the browser on pointerup.
      }
      // A clear pause at the end of the stroke, ended by lifting, is
      // the same intent as holding through the snap: try once before
      // the stroke commits freehand. Lifting straight away keeps it.
      if (
        event.type === "pointerup" &&
        drawing.current &&
        draftRef.current &&
        !smartRef.current.original &&
        !smartRef.current.erased &&
        smartRef.current.tracker.stillFor(event.timeStamp) >= SMART_HOLD_LIFT_MS
      ) trySmartSnap();
      const smartAspect = drawing.current ? drawing.current.height / drawing.current.width : 1.294;
      const smartSnapped = smartRef.current.original !== null;
      const smartErased = smartRef.current.erased;
      resetSmart();
      clearWet();
      strokePointerRef.current = null;
      drawing.current = null;
      setRulerGuide(null);
      if (tool === "lasso") {
        const current = lassoRef.current;
        lassoRef.current = null;
        setLasso(null);
        if (!current) return;
        const polygon: Point[] = [];
        for (let i = 0; i < current.points.length; i += 2) polygon.push({ x: current.points[i], y: current.points[i + 1] });
        const onPage = marks.filter((mark) => mark.page === current.page);
        const caught = strokesInPolygon(
          onPage.map((mark) => ({ points: mark.points, pressures: mark.pressures })),
          polygon,
        );
        const ids = caught.map((index) => onPage[index].id);
        // Highlights are part of the same family: a loop takes the ones it
        // covers, so one gesture selects everything inside it.
        for (const mark of highlights) {
          if (mark.page !== current.page) continue;
          const inside = Array.from({ length: mark.rects.length / 4 }, (_, i) => i).some((i) => {
            const [x, y, w, h] = mark.rects.slice(i * 4, i * 4 + 4);
            return pointInPolygon(polygon, { x: x + w / 2, y: y + h / 2 });
          });
          if (inside) ids.push(mark.id);
        }
        // A typed box is a mark like the rest: a loop around it selects it, so
        // one gesture and one Delete key take whatever the student drew.
        for (const mark of texts) {
          if (mark.page !== current.page) continue;
          const centre = { x: mark.left + mark.width / 2, y: mark.top + mark.height / 2 };
          if (pointInPolygon(polygon, centre)) ids.push(mark.id);
        }
        setSelected(ids);
        onSelection(ids.length);
        return;
      }
      const current = draftRef.current;
      draftRef.current = null;
      setDraft(null);
      if (!current || current.points.length < 2 || smartErased) return;
      // Light, corner-preserving jitter removal for an ordinary
      // stroke; a snapped shape is already clean, and every other
      // tool keeps its samples exactly as drawn.
      if (smartInk && !smartSnapped && smartToolEligible(tool)) {
        current.points = smoothSmartStroke(current.points, smartAspect);
      }
      onMarks([...marks, current]);
    };

    container.addEventListener("click", learnDoubleTapWindow);
    container.addEventListener("pointerdown", down);
    container.addEventListener("pointermove", move);
    container.addEventListener("pointerup", up);
    container.addEventListener("pointercancel", up);
    return () => {
      style.touchAction = previous;
      style.cursor = previousCursor;
      // Not stopMomentum / gesture commit here: this effect re-subscribes
      // on every render that touches its deps (a stroke starting, a page
      // re-measure), and killing the gesture in cleanup is killing the
      // pinch the student is in the middle of. Unmount commits, below.
      container.removeEventListener("click", learnDoubleTapWindow);
      container.removeEventListener("pointerdown", down);
      container.removeEventListener("pointermove", move);
      container.removeEventListener("pointerup", up);
      container.removeEventListener("pointercancel", up);
    };
  }, [container, active, tool, colour, weight, opacity, nibAngle, inputMode, smartInk, onPinchPreview, onPinchEnd, marks, highlights, onMarks, onHighlights, pages, onSelection, eraseAt, onUndoTap, stopMomentum, scheduleWet]);

  // Unmount only: a pinch or glide in flight when the reader closes
  // still commits/stops exactly once.
  const onPinchEndRef = React.useRef(onPinchEnd);
  onPinchEndRef.current = onPinchEnd;
  React.useEffect(() => () => {
    if (smartRef.current.timer !== null) window.clearTimeout(smartRef.current.timer);
    stopMomentum();
    if (gestureRef.current) {
      gestureRef.current = null;
      onPinchEndRef.current?.();
    }
  }, [stopMomentum]);

  // Removing a selection: the Delete key on a keyboard, and the same action
  // handed up so a touch device has a way to do it too.
  const removeSelected = React.useCallback(() => {
    if (!selected.length) return;
    onReplace({
      marks: marks.filter((mark) => !selected.includes(mark.id)),
      highlights: highlights.filter((mark) => !selected.includes(mark.id)),
    });
    // A box in the selection goes with it. The reader drops the records: a box
    // only hidden here would come back on the next reload.
    const boxes = texts.filter((mark) => selected.includes(mark.id)).map((mark) => mark.id);
    if (boxes.length) onRemoveTexts?.(boxes);
    setSelected([]);
    onSelection(0);
  }, [selected, marks, highlights, texts, onReplace, onRemoveTexts, onSelection]);

  const clearSelected = React.useCallback(() => {
    setSelected([]);
    onSelection(0);
  }, [onSelection]);

  React.useEffect(() => {
    if (!selected.length) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      event.preventDefault();
      removeSelected();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, removeSelected]);

  // Hand the actions up whenever the selection changes, and take them back when
  // it empties, so the reader only shows the chip while there is something to
  // act on.
  React.useEffect(() => {
    if (!onSelectionActions) return;
    onSelectionActions(selected.length ? { remove: removeSelected, clear: clearSelected } : null);
  }, [selected, removeSelected, clearSelected, onSelectionActions]);

  const polygonPoints = (box: PageBox, points: number[]) => {
    const out: string[] = [];
    for (let i = 0; i < points.length; i += 2) out.push(`${points[i] * box.width},${points[i + 1] * box.height}`);
    return out.join(" ");
  };

  return (
    <div className="osler-ink-layer" aria-hidden={!lasso} title={lasso ? labels.lassoHint : undefined}>
      {pages.filter((box) => !nearPages || nearPages.has(box.page) || draft?.page === box.page).map((box) => {
        const onPage = marks.filter((mark) => mark.page === box.page);
        const highlightsOnPage = highlights.filter((mark) => mark.page === box.page);
        const textsOnPage = texts.filter((mark) => mark.page === box.page);
        // A page with nothing on it carries no SVG at all. Mounting and
        // unmounting an empty composited surface per page as it crosses
        // the near window is scroll work for a layer nobody can see.
        const hasInk =
          onPage.length > 0 || highlightsOnPage.length > 0 || textsOnPage.length > 0 ||
          draft?.page === box.page || lasso?.page === box.page || rulerGuide?.page === box.page;
        if (!hasInk) return null;
        return (
          <svg
            key={box.page}
            className="osler-ink-page"
            style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
            viewBox={`0 0 ${box.width} ${box.height}`}
          >
            {highlightsOnPage.map((mark) =>
              Array.from({ length: mark.rects.length / 4 }, (_, i) => {
                const [x, y, w, h] = mark.rects.slice(i * 4, i * 4 + 4);
                return (
                  <rect
                    key={`${mark.id}-${i}`}
                    x={x * box.width}
                    y={y * box.height}
                    width={w * box.width}
                    height={h * box.height}
                    fill={mark.colour}
                    opacity={mark.opacity}
                    rx={1}
                    className={selected.includes(mark.id) ? "osler-ink-selected" : undefined}
                  />
                );
              }),
            )}
            {onPage.map((mark) => (
              <MarkPath
                key={mark.id}
                mark={mark}
                width={box.width}
                height={box.height}
                nibAngle={nibAngle}
                selected={selected.includes(mark.id)}
              />
            ))}
            {/* The wet stroke is written straight to these paths, once per
                frame, so no React render happens while the pencil is moving.
                It starts as one path; paintWet appends more as a flat
                stroke's chunked winding groups need them. */}
            <g
              ref={(node) => {
                if (node) wetRefs.current.set(box.page, node);
                else wetRefs.current.delete(box.page);
              }}
            >
              <path fill="none" fillRule="nonzero" stroke="none" strokeLinejoin="round" />
            </g>
            {/* The guide sits above the stroke: it is the straight edge being
                drawn along, not part of the mark. Grey with a light halo so it
                reads on white paper and over a highlight alike. */}
            {rulerGuide && rulerGuide.page === box.page && (
              <g data-osler-ruler-guide="">
                <line
                  x1={rulerGuide.x1 * box.width}
                  y1={rulerGuide.y1 * box.height}
                  x2={rulerGuide.x2 * box.width}
                  y2={rulerGuide.y2 * box.height}
                  stroke="#ffffff"
                  strokeWidth={2.5}
                  opacity={0.55}
                />
                <line
                  x1={rulerGuide.x1 * box.width}
                  y1={rulerGuide.y1 * box.height}
                  x2={rulerGuide.x2 * box.width}
                  y2={rulerGuide.y2 * box.height}
                  stroke="#5b6472"
                  strokeWidth={1}
                  strokeDasharray="5 5"
                  opacity={0.9}
                />
              </g>
            )}
            {lasso && lasso.page === box.page && lasso.points.length > 3 && (
              <polygon
                points={polygonPoints(box, lasso.points)}
                fill="rgba(79,140,255,.10)"
                stroke="rgba(79,140,255,.85)"
                strokeWidth="1.2"
                strokeDasharray="4 4"
              />
            )}
            {textsOnPage.map((mark) => {
                const size = mark.size * box.height;
                return (
                  <foreignObject
                    key={mark.id}
                    x={mark.left * box.width}
                    y={mark.top * box.height}
                    width={mark.width * box.width}
                    height={Math.max(mark.height * box.height, size * 1.35 * 1.2)}
                    style={{ overflow: "visible", pointerEvents: editingText === mark.id || toolPlacesText(tool) ? "auto" : "none" }}
                  >
                    {editingText === mark.id ? (
                      <textarea
                        autoFocus
                        ref={(node) => { node?.focus({ preventScroll: true }); }}
                        onPointerDown={(event) => event.stopPropagation()}
                        value={mark.text}
                        onChange={(e) => onTextChange?.(mark.id, e.target.value)}
                        onBlur={() => onTextCommit?.(mark.id)}
                        aria-label="text"
                        // A box on a page that reads right to left stays right
                        // to left whatever is typed in it. A box on a left-to-
                        // right page follows what is typed, so an Arabic note
                        // on an English page reads the way it was written
                        // instead of being pinned to the left edge.
                        dir={mark.dir === "rtl" ? "rtl" : "auto"}
                        style={{
                          width: "100%",
                          height: "100%",
                          font: `${size}px/1.35 ui-sans-serif, system-ui, sans-serif`,
                          color: mark.colour,
                          background: "rgba(255,255,255,.985)",
                          border: "1px solid rgba(79,140,255,.85)",
                          borderRadius: 2,
                          padding: 0,
                          margin: 0,
                          resize: "none",
                          pointerEvents: "auto",
                          touchAction: "auto",
                          // The page itself is not selectable (see the
                          // reader's page CSS), but a box being typed in
                          // is an editor: its text selects and callouts
                          // work exactly as in any other field.
                          userSelect: "text",
                          WebkitUserSelect: "text",
                          WebkitTouchCallout: "default",
                          outline: "none",
                          textAlign: mark.dir === "rtl" ? "right" : "start",
                        }}
                      />
                    ) : (
                      <div
                        onPointerDown={(event) => {
                          event.stopPropagation();
                          // A press on a box can become a drag or stay a tap.
                          // The pointer is captured so the box keeps following a
                          // finger that leaves its own rectangle, and which one
                          // it was is decided by how far it went.
                          try {
                            event.currentTarget.setPointerCapture(event.pointerId);
                          } catch {
                            // A pointer that is already gone, or a synthetic one:
                            // the drag still works without the capture.
                          }
                          textDragRef.current = {
                            id: mark.id,
                            x: event.clientX,
                            y: event.clientY,
                            moved: false,
                            pageW: box.width,
                            pageH: box.height,
                          };
                        }}
                        onPointerMove={(event) => {
                          const drag = textDragRef.current;
                          if (!drag || drag.id !== mark.id) return;
                          const dx = event.clientX - drag.x;
                          const dy = event.clientY - drag.y;
                          if (!drag.moved && Math.hypot(dx, dy) < 4) return;
                          drag.moved = true;
                          drag.x = event.clientX;
                          drag.y = event.clientY;
                          onMoveText?.(mark.id, dx / drag.pageW, dy / drag.pageH);
                        }}
                        onPointerUp={(event) => {
                          const drag = textDragRef.current;
                          textDragRef.current = null;
                          if (!drag || drag.id !== mark.id) return;
                          event.stopPropagation();
                          if (drag.moved) onTextMoved?.(mark.id);
                          else onEditText?.(mark.id);
                        }}
                        onPointerCancel={() => {
                          const drag = textDragRef.current;
                          textDragRef.current = null;
                          if (drag?.moved) onTextMoved?.(drag.id);
                        }}
                        dir={mark.dir === "rtl" ? "rtl" : "auto"}
                        style={{
                          whiteSpace: "pre-wrap",
                          font: `${size}px/1.35 ui-sans-serif, system-ui, sans-serif`,
                          color: mark.colour,
                          textAlign: mark.dir === "rtl" ? "right" : "start",
                          // A typed box sits on a page that already has words on
                          // it, so it carries its own plate: without one the text
                          // lands on the printed line and neither can be read.
                          background: "rgba(255,255,255,.985)",
                          borderRadius: 3,
                          padding: "1px 3px",
                          cursor: "text",
                          boxShadow: selected.includes(mark.id) ? "0 0 0 1.5px rgba(79,140,255,.9)" : undefined,
                        }}
                      >
                        {mark.text}
                      </div>
                    )}
                  </foreignObject>
                );
              })}
          </svg>
        );
      })}
    </div>
  );
});
