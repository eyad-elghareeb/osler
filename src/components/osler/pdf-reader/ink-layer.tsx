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
  CHISEL_ANGLE,
  DEFAULT_FIRST_PRESSURE,
  PRESSURE_PROFILES,
  beginVelocity,
  constrainToLine,
  distanceToStroke,
  pointInPolygon,
  strokeOutline,
  strokeUnder,
  strokesInPolygon,
  velocityPressure,
  type Point,
  type VelocityState,
} from "@/lib/osler/ink-geometry";
import type { InkStroke } from "@/lib/osler/annotations";
import { pointerMayPaint, pointerOwnsStroke, toolHoldsPageGestures, toolMovesPage, toolPlacesText } from "@/lib/osler/ink-input";
import { textInRects, type TextSpan } from "@/lib/osler/pdf-text-selection";
import { isDoubleTap, showsNibPreview, type PenTap } from "@/lib/osler/ink-input";
import type { TextDirection } from "@/lib/osler/text-box";

export type InkToolName = "pen" | "chisel" | "mono" | "pencil" | "eraser" | "lasso" | "ruler" | "pan";

/** The tools the layer answers for: the six that draw ink, plus the marker,
 *  whose highlights are ours too so the colour dots can reach them. */
export type LayerTool = InkToolName | "marker" | "none";

export interface InkMark extends InkStroke {
  id: string;
  /** Which tool drew it, for its pressure profile. */
  tool?: "pen" | "pencil" | "mono" | "chisel";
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
  /** Whether the pen's pressure changes the width of a stroke. */
  pressure: boolean;
  /** Whether the pen's tilt is recorded with the stroke. */
  tilt: boolean;
  /** The student's own switch: with it on a finger paints with the armed tool
   *  and the page holds its gestures, so the page is moved with the pan tool.
   *  Off by default, because on every device with a finger the finger is how
   *  the page moves. */
  fingerDraws?: boolean;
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
  /** Two quick pencil taps in one place: the pencil's own way to change tool
   *  without leaving the page. */
  onDoubleTap?: () => void;
  /** A drag on an existing box, in fractions of the page since the last move.
   *  The box moves with the finger; the reader writes it when the drag ends. */
  onMoveText?: (id: string, du: number, dv: number) => void;
  /** The drag ended: the box is where the student put it, so it can be saved. */
  onTextMoved?: (id: string) => void;
  /** A drag of a box's corner, in fractions of the page width since the last
   *  move. The box wraps to the new width; the height follows from the text. */
  onResizeText?: (id: string, du: number) => void;
  /** Boxes the student deleted, so the reader can drop their records. A box is
   *  a mark like a stroke, so a lasso and the Delete key take it too. */
  onRemoveTexts?: (ids: string[]) => void;
  onTextChange?: (id: string, text: string) => void;
  onTextCommit?: (id: string) => void;
  /** The box being typed into, if any. */
  editingText?: string | null;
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

/** The page's text layer as boxes and words, normalised to the page's own box,
 *  which is the space a highlight's rects are stored in. */
function textSpansOf(box: PageBox): TextSpan[] {
  const pageRect = box.element.getBoundingClientRect();
  if (!pageRect.width || !pageRect.height) return [];
  const spans: TextSpan[] = [];
  for (const span of Array.from(box.element.querySelectorAll<HTMLElement>(".textLayer span"))) {
    const text = span.textContent ?? "";
    if (!text.trim()) continue;
    const rect = span.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    spans.push({
      box: {
        x: (rect.left - pageRect.left) / pageRect.width,
        y: (rect.top - pageRect.top) / pageRect.height,
        w: rect.width / pageRect.width,
        h: rect.height / pageRect.height,
      },
      text,
    });
  }
  return spans;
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
  return 0;
}

/**
 * The stroke as a filled shape whose width follows the pressure the pen
 * recorded, rather than a line of one thickness. This is what makes a pencil
 * look like a pencil instead of a wire.
 */
function pathFor(mark: InkMark, box: PageBox, nibAngle: number): string {
  const { points, pressures } = mark;
  const samples: Point[] = [];
  for (let i = 0; i + 1 < points.length; i += 2) {
    samples.push({ x: points[i] * box.width, y: points[i + 1] * box.height });
  }
  if (!samples.length) return "";
  const profile = PRESSURE_PROFILES[mark.tool ?? "pen"] ?? PRESSURE_PROFILES.pen;
  const outline = strokeOutline(
    samples,
    pressures ?? [],
    Math.max(1, mark.width * box.width),
    profile.min,
    profile.max,
    profile.curve,
    mark.tapered ?? profile.tapered,
    // A chisel offsets from its own fixed angle; everything else follows the
    // path's normal.
    mark.tool === "chisel" ? (mark.nib ?? nibAngle) : undefined,
    // The recorded tilt widens the mark as the pen leans over. A stroke made
    // with tilt switched off carries no angles, so this changes nothing there.
    mark.tilts,
    tiltGainFor(mark.tool ?? "pen"),
  );
  if (outline.length < 3) return "";
  let d = `M ${outline[0].x} ${outline[0].y} `;
  for (let i = 1; i < outline.length; i += 1) d += `L ${outline[i].x} ${outline[i].y} `;
  return `${d}Z`;
}

export function InkLayer(props: InkLayerProps) {
  const { container, revision, tool, colour, weight, opacity, pressure, tilt, nibAngle, fingerDraws, marks, onMarks, highlights, onHighlights, onReplace, onSelection, onSelectionActions, labels, texts = [], onPlaceText, onEditText, onDoubleTap, onMoveText, onTextMoved, onResizeText, onRemoveTexts, onTextChange, onTextCommit, editingText = null } = props;
  const [pages, setPages] = React.useState<PageBox[]>([]);
  // Which pointers are pencils on the screen, and which one owns the stroke in
  // progress. Refs, because a stroke start re-renders the layer and the
  // listeners are re-subscribed: a palm that arrived before the pencil has to
  // still be a palm afterwards.
  const pencilsRef = React.useRef<Set<number>>(new Set());
  const strokePointerRef = React.useRef<number | null>(null);
  /** Where the page was grabbed, while the pan tool has it. */
  const panRef = React.useRef<{ id: number; x: number; y: number } | null>(null);
  const [draft, setDraft] = React.useState<InkMark | null>(null);
  const [lasso, setLasso] = React.useState<{ page: number; points: number[] } | null>(null);
  /** Where the pencil is while it hovers, so its nib can be shown before it
   *  lands. A pen reports its position with no button down; nothing else does. */
  const [hover, setHover] = React.useState<{ page: number; u: number; v: number } | null>(null);
  /** The last pencil tap, and the dot it left, so a second tap inside the
   *  threshold is the pencil's double tap rather than two dots. */
  const penTapRef = React.useRef<PenTap | null>(null);
  const penTapMarkRef = React.useRef<string | null>(null);
  /** A box under the finger: where the press started, and whether it has moved
   *  far enough to be a drag rather than a tap. */
  const textDragRef = React.useRef<{ id: string; x: number; y: number; moved: boolean; pageW: number; pageH: number; mode: "move" | "resize" } | null>(null);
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
  } | null>(null);
  const draftRef = React.useRef<InkMark | null>(null);
  const lassoRef = React.useRef<{ page: number; points: number[] } | null>(null);

  // Page boxes move on every zoom, reflow and render, and nothing in the DOM
  // tells us when: pdf.js writes inline styles. Measuring on the revision the
  // reader bumps, and on resize, covers both.
  React.useEffect(() => {
    const measure = () => setPages(measurePages(container));
    measure();
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [container, revision]);

  const active = tool !== "none";

  /** Take the nearest stroke to a point on a page, if the finger is on one. */
  const eraseAt = React.useCallback(
    (page: number, point: Point, width: number) => {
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
    [marks, highlights, onMarks, onHighlights],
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
    // Only the tools a finger works need the page's own gestures held off. With
    // a pen armed the page keeps its pan and pinch, so a hand can still scroll.
    if (toolHoldsPageGestures(tool, fingerDraws)) style.touchAction = "none";

    const down = (event: PointerEvent) => {
      if (event.button !== 0 && event.pointerType === "mouse") return;
      // A pencil that touches the page is drawing, not hovering: the nib
      // preview belongs to the moment before the pen lands. Called
      // unconditionally because this listener closes over the state it was
      // created with, and React drops a set to the value it already holds.
      setHover(null);
      // The pan tool moves the page instead of drawing on it. A finger is the
      // browser's own pan and pinch, so the layer stays out of the way; a
      // pencil and a mouse do not pan a page by themselves, so it drives them.
      if (toolPlacesText(tool)) {
        // A press that landed on a box belongs to the box: it decides for
        // itself whether it was a tap (open the editor) or a drag (move it).
        // This listener sits on the layer, so it runs before the box's own
        // React handler; it has to stand aside rather than guess.
        const target = event.target as Element | null;
        // A press on a box, or on the handle that resizes one, belongs to that
        // control. This listener runs before their own handlers, so it stands
        // aside rather than placing a new box under the student's finger.
        if (target?.closest?.("foreignObject") || target?.closest?.("[data-osler-text-handle]")) return;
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
      if (toolMovesPage(tool)) {
        if (event.pointerType === "touch") return;
        panRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
        event.preventDefault();
        return;
      }
      const pencilDown = pencilsDown.size > 0;
      // Two quick taps of the pencil in the same place are its double tap, the
      // gesture a student uses to change tools without leaving the page. The
      // first tap already left a dot, so that dot goes with the switch: a
      // double tap that painted two dots would be a mark they have to undo.
      if (event.pointerType === "pen" && !pencilDown && isDoubleTap(penTapRef.current, { at: event.timeStamp, x: event.clientX, y: event.clientY })) {
        const dot = penTapMarkRef.current;
        penTapRef.current = null;
        penTapMarkRef.current = null;
        if (dot) onMarks(marks.filter((mark) => mark.id !== dot));
        setHover(null);
        onDoubleTap?.();
        return;
      }
      if (event.pointerType === "pen") pencilsDown.add(event.pointerId);
      // A finger moves the page, and a palm is a finger that arrives while the
      // pencil is already down. Neither is a stroke, and neither is ours to
      // preventDefault: leaving it alone is what keeps the page scrolling.
      if (!pointerMayPaint({ pointerType: event.pointerType, tool, pencilDown, fingerDraws })) return;
      strokePointerRef.current = event.pointerId;
      const boxes = measurePages(container);
      setPages(boxes);
      const hit = pageAt(boxes, container, event.clientX, event.clientY);
      if (!hit) return;
      const point = { x: hit.u, y: hit.v };

      if (tool === "marker") {
        const target = highlights.find(
          (mark) =>
            mark.page === hit.box.page &&
            Array.from({ length: mark.rects.length / 4 }, (_, i) => i).some((i) => {
              const [x, y, w, h] = mark.rects.slice(i * 4, i * 4 + 4);
              return hit.u >= x && hit.u <= x + w && hit.v >= y && hit.v <= y + h;
            }),
        );
        if (target) {
          // The dots reach a mark that is already on the page: this is the
          // thing pdf.js could not do.
          event.preventDefault();
          onHighlights(highlights.map((mark) => (mark.id === target.id ? { ...mark, colour } : mark)));
          return;
        }
        return;
      }
      const pageMarks = marks.filter((mark) => mark.page === hit.box.page);
      const ink: InkStroke[] = pageMarks.map((mark) => ({ points: mark.points, pressures: mark.pressures }));

      if (tool === "eraser") {
        // The eraser keeps going while the pencil is down, the way a rubber
        // does: one tap is a tap, a drag clears a run of strokes.
        drawing.current = { page: hit.box.page, width: hit.box.width, height: hit.box.height, velocity: null, nib: 0 };
        eraseAt(hit.box.page, point, hit.box.width);
        event.preventDefault();
        return;
      }

      if (tool === "lasso") {
        event.preventDefault();
        drawing.current = { page: hit.box.page, width: hit.box.width, height: hit.box.height, velocity: null, nib: 0 };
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
      // A pen that reports pressure owns the width. A finger, a trackpad and a
      // mouse report a flat 0.5, so on those the width comes from how fast the
      // hand moves instead: the two round pens draw broad when slow and fine
      // when flicked. The chisel takes its width from the nib's angle and the
      // technical pen draws one weight on purpose, so neither simulates.
      const fromPen = event.pointerType === "pen" && event.pressure > 0;
      const nib = Math.max(1, widthFraction(tool as InkToolName, weight) * hit.box.width);
      const simulated = pressure && !fromPen && (tool === "pen" || tool === "pencil");
      const first = simulated ? beginVelocity(event.clientX, event.clientY, event.timeStamp) : null;
      drawing.current = {
        page: hit.box.page,
        width: hit.box.width,
        height: hit.box.height,
        velocity: first,
        nib,
      };
      const next: InkMark = {
        id: `draft-${Date.now()}`,
        page: hit.box.page,
        points: [hit.u, hit.v],
        // A tool with pressure or tilt switched off records neither: the switch
        // is about what the stroke carries, not only about how it looks while
        // it is being drawn.
        pressures: pressure ? [first ? first.pressure : event.pressure || DEFAULT_FIRST_PRESSURE] : [],
        tilts: tilt ? [altitudeOf(event)] : [],
        azimuths: tilt ? [azimuthOf(event)] : [],
        colour,
        // A ruled line is drawn with the pen's profile but must not taper
        // along its length, so it keeps the pen's range and a flat width.
        tool: tool === "ruler" ? "pen" : (tool as "pen" | "pencil" | "mono" | "chisel"),
        width: widthFraction(tool as InkToolName, weight),
        opacity: tool === "pencil" ? Math.min(opacity, 0.75) : tool === "mono" ? 1 : opacity,
        tapered: tool === "ruler" || !pressure ? false : undefined,
        nib: tool === "chisel" ? nibAngle : undefined,
      };
      draftRef.current = next;
      setDraft(next);
      setSelected([]);
    };

    const move = (event: PointerEvent) => {
      // A pencil reports where it is before it touches. That is the only chance
      // to show a student where the nib will land, so a hover sets the preview
      // and stops there: nothing is drawn and the page keeps its gestures.
      if (showsNibPreview({ pointerType: event.pointerType, down: event.buttons !== 0, tool })) {
        const boxes = measurePages(container);
        const hit = pageAt(boxes, container, event.clientX, event.clientY);
        setHover(hit ? { page: hit.box.page, u: hit.u, v: hit.v } : null);
        return;
      }
      setHover(null);
      const pan = panRef.current;
      if (pan && pan.id === event.pointerId) {
        container.scrollLeft -= event.clientX - pan.x;
        container.scrollTop -= event.clientY - pan.y;
        pan.x = event.clientX;
        pan.y = event.clientY;
        return;
      }
      const box = drawing.current;
      if (!box) return;
      // A palm sliding across the page while the pencil writes is not the hand
      // drawing: only the pointer that started the stroke moves it.
      if (!pointerOwnsStroke(event.pointerId, owns())) return;
      const boxes = pages.length ? pages : measurePages(container);
      const page = boxes.find((candidate) => candidate.page === box.page);
      if (!page) return;
      const rect = page.element.getBoundingClientRect();
      const u = (event.clientX - rect.left) / rect.width;
      const v = (event.clientY - rect.top) / rect.height;
      // A simulated stroke follows the hand's speed, and every pointer event
      // advances it, including the ones too close together to keep: velocity is
      // a property of the movement, not of the samples we store. A pen that
      // reports its own pressure is never simulated.
      if (box.velocity) {
        box.velocity = velocityPressure(box.velocity, event.clientX, event.clientY, event.timeStamp, box.nib);
      }
      const samplePressure = box.velocity ? box.velocity.pressure : event.pressure || 0.5;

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
      // One sample per CSS pixel of travel is already finer than the eye;
      // more than that is bytes for nothing.
      if (Math.hypot(u - lastX, v - lastY) < 0.0025) return;
      const next: InkMark = {
        ...current,
        points: [...current.points, u, v],
        pressures: pressure ? [...(current.pressures ?? []), samplePressure] : [],
        tilts: tilt ? [...(current.tilts ?? []), altitudeOf(event)] : [],
        azimuths: tilt ? [...(current.azimuths ?? []), azimuthOf(event)] : [],
      };
      draftRef.current = next;
      setDraft(next);
    };

    const up = (event: PointerEvent) => {
      if (panRef.current && panRef.current.id === event.pointerId) panRef.current = null;
      if (event.pointerType === "pen") {
        pencilsDown.delete(event.pointerId);
        // What the pencil just did, so a second tap can be recognised. The dot
        // it left is remembered too, because the double tap has to take it back.
        penTapRef.current = { at: event.timeStamp, x: event.clientX, y: event.clientY };
        penTapMarkRef.current = null;
      }
      if (!pointerOwnsStroke(event.pointerId, owns())) return;
      strokePointerRef.current = null;
      drawing.current = null;
      setRulerGuide(null);
      if (tool === "marker") {
        const selection = window.getSelection();
        if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
        const boxes = measurePages(container);
        const perPage = new Map<number, number[]>();
        const text = selection.toString().replace(/\s+/g, " ").trim();
        for (const rect of Array.from(selection.getRangeAt(0).getClientRects())) {
          if (rect.width < 1 || rect.height < 1) continue;
          // A selection that runs over a page break has rects on both pages,
          // so each rect is placed on whichever page it actually sits on.
          const box = boxes.find((candidate) => {
            const boxRect = candidate.element.getBoundingClientRect();
            return (
              rect.left >= boxRect.left - 2 &&
              rect.left <= boxRect.right + 2 &&
              rect.top >= boxRect.top - 2 &&
              rect.top <= boxRect.bottom + 2
            );
          });
          if (!box) continue;
          const boxRect = box.element.getBoundingClientRect();
          // A selection that runs over a page break also produces rects for the
          // blocks between the lines. Clamping to the page and dropping the
          // ones that are a block rather than a line keeps a highlight the
          // height of the text it marks instead of flooding the page.
          const left = Math.max(rect.left, boxRect.left);
          const top = Math.max(rect.top, boxRect.top);
          const right = Math.min(rect.right, boxRect.right);
          const bottom = Math.min(rect.bottom, boxRect.bottom);
          const width = right - left;
          const height = bottom - top;
          if (width < 2 || height < 2) continue;
          if (height > boxRect.height * 0.12) continue;
          const list = perPage.get(box.page) ?? [];
          list.push(
            (left - boxRect.left) / boxRect.width,
            (top - boxRect.top) / boxRect.height,
            width / boxRect.width,
            height / boxRect.height,
          );
          perPage.set(box.page, list);
        }
        if (!perPage.size) return;
        const added: HighlightMark[] = [];
        for (const [page, rects] of perPage) {
          // The words under this mark's own boxes, not the whole selection: a
          // selection that runs over a page break would otherwise quote the
          // other page's half on both marks.
          const box = boxes.find((candidate) => candidate.page === page);
          const spans = box ? textSpansOf(box) : [];
          const quote = textInRects(spans, rects) || (perPage.size === 1 ? text : "");
          added.push({
            id: `hl-${Date.now()}-${page}`,
            page,
            rects,
            colour,
            opacity: Math.min(opacity, 0.6),
            quote: quote || undefined,
          });
        }
        onHighlights([...highlights, ...added]);
        selection.removeAllRanges();
        return;
      }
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
      if (!current || current.points.length < 2) return;
      onMarks([...marks, current]);
      // A tap that left a dot: if the next pencil tap is quick enough to be a
      // double tap, this is the dot the switch has to take back.
      if (event.pointerType === "pen") penTapMarkRef.current = current.id;
    };

    container.addEventListener("pointerdown", down);
    container.addEventListener("pointermove", move);
    container.addEventListener("pointerup", up);
    container.addEventListener("pointercancel", up);
    return () => {
      style.touchAction = previous;
      container.removeEventListener("pointerdown", down);
      container.removeEventListener("pointermove", move);
      container.removeEventListener("pointerup", up);
      container.removeEventListener("pointercancel", up);
    };
  }, [container, active, tool, colour, weight, opacity, nibAngle, fingerDraws, marks, highlights, onMarks, onHighlights, pages, onSelection, eraseAt]);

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
      {pages.map((box) => {
        const onPage = marks.filter((mark) => mark.page === box.page);
        const highlightsOnPage = highlights.filter((mark) => mark.page === box.page);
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
              <path
                key={mark.id}
                d={pathFor(mark, box, nibAngle)}
                fill={mark.colour}
                stroke={mark.colour}
                strokeWidth={0.75}
                strokeLinejoin="round"
                opacity={mark.opacity}
                className={selected.includes(mark.id) ? "osler-ink-selected" : undefined}
              />
            ))}
            {draft && draft.page === box.page && (
              <path
                d={pathFor(draft, box, nibAngle)}
                fill={draft.colour}
                stroke={draft.colour}
                strokeWidth={0.75}
                strokeLinejoin="round"
                opacity={draft.opacity}
              />
            )}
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
            {toolPlacesText(tool) &&
              texts
                .filter((mark) => mark.page === box.page && mark.id !== editingText)
                .map((mark) => {
                  const cx = (mark.dir === "rtl" ? mark.left : mark.left + mark.width) * box.width;
                  const cy = (mark.top + mark.height) * box.height;
                  return (
                    <g key={`handle-${mark.id}`} data-osler-text-handle={mark.id}>
                      <circle cx={cx} cy={cy} r={10} fill="rgba(79,140,255,.10)" pointerEvents="none" />
                      <circle
                        cx={cx}
                        cy={cy}
                        r={5}
                        fill="#ffffff"
                        stroke="rgba(79,140,255,.95)"
                        strokeWidth={1.5}
                        style={{ cursor: "nwse-resize", touchAction: "none" }}
                        onPointerDown={(event) => {
                          event.stopPropagation();
                          try {
                            event.currentTarget.setPointerCapture(event.pointerId);
                          } catch {
                            // A pointer that is already gone, or a synthetic one.
                          }
                          textDragRef.current = {
                            id: mark.id,
                            x: event.clientX,
                            y: event.clientY,
                            moved: false,
                            pageW: box.width,
                            pageH: box.height,
                            mode: "resize",
                          };
                        }}
                        onPointerMove={(event) => {
                          const drag = textDragRef.current;
                          if (!drag || drag.id !== mark.id || drag.mode !== "resize") return;
                          const dx = event.clientX - drag.x;
                          if (!drag.moved && Math.abs(dx) < 3) return;
                          drag.moved = true;
                          drag.x = event.clientX;
                          // A right-to-left box grows the other way, so the drag
                          // that makes it wider is the one towards the left.
                          onResizeText?.(mark.id, (mark.dir === "rtl" ? -dx : dx) / drag.pageW);
                        }}
                        onPointerUp={() => {
                          const drag = textDragRef.current;
                          textDragRef.current = null;
                          if (drag && drag.moved) onTextMoved?.(drag.id);
                        }}
                        onPointerCancel={() => {
                          const drag = textDragRef.current;
                          textDragRef.current = null;
                          if (drag?.moved) onTextMoved?.(drag.id);
                        }}
                      />
                    </g>
                  );
                })}
            {hover && hover.page === box.page && (
              <g data-osler-nib-preview="" pointerEvents="none">
                <circle
                  cx={hover.u * box.width}
                  cy={hover.v * box.height}
                  r={Math.max(3, widthFraction(tool as InkToolName, weight) * box.width)}
                  fill={colour}
                  opacity={0.28}
                />
                <circle
                  cx={hover.u * box.width}
                  cy={hover.v * box.height}
                  r={Math.max(3, widthFraction(tool as InkToolName, weight) * box.width)}
                  fill="none"
                  stroke={colour}
                  strokeWidth={1}
                  opacity={0.75}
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
            {texts
              .filter((mark) => mark.page === box.page)
              .map((mark) => {
                const size = mark.size * box.height;
                return (
                  <foreignObject
                    key={mark.id}
                    x={mark.left * box.width}
                    y={mark.top * box.height}
                    width={mark.width * box.width}
                    height={Math.max(mark.height * box.height, size * 1.35 * 1.2)}
                    style={{ overflow: "visible" }}
                  >
                    {editingText === mark.id ? (
                      <textarea
                        autoFocus
                        value={mark.text}
                        onChange={(e) => onTextChange?.(mark.id, e.target.value)}
                        onBlur={() => onTextCommit?.(mark.id)}
                        aria-label="text"
                        dir={mark.dir}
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
                          outline: "none",
                          textAlign: mark.dir === "rtl" ? "right" : "left",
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
                            mode: "move",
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
                        dir={mark.dir}
                        style={{
                          whiteSpace: "pre-wrap",
                          font: `${size}px/1.35 ui-sans-serif, system-ui, sans-serif`,
                          color: mark.colour,
                          textAlign: mark.dir === "rtl" ? "right" : "left",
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
}
