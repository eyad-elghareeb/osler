"use client";

import type { ReactNode } from "react";

/**
 * The artwork for one tool in the mark-up bar.
 *
 * Each tool is one vector drawing, inlined here so its tip can take the ink
 * colour: the tip path is filled with `currentColor` and the slot hands it the
 * armed colour through CSS, which an <img> could not do. Everything else in a
 * drawing keeps its own material. Gradient ids are prefixed per tool so all
 * eight can sit on one page without colliding.
 *
 * Two ways to draw the same artwork:
 *
 *  - `tray` is the tool standing in the bar. It is drawn at its full length,
 *    anchored by its tip, and the bar's own edge cuts its foot off, so a row of
 *    tools reads as held in a tray rather than as seven small icons.
 *  - otherwise the tool is drawn complete at `size`, which is what the armed
 *    copy that rises out of the bar uses.
 */

export type ToolName =
  | "pen"
  | "chisel"
  | "mono"
  | "marker"
  | "eraser"
  | "lasso"
  | "ruler"
  | "pan"
  | "text"
  | "pencil";

type Art = { box: string; w: number; h: number; body: ReactNode };


/** Every drawing is laid out as fractions of its own length and width, so the
 *  shapes can be compared with the reference bar number for number: 0 is the
 *  tip, 1 is the foot, and a width of 1 is the widest point of the tool. */
const TIP_Y = 0.35;
const TIP_L = 15.65;
const ART_W = 5.3;
const py = (f: number) => +(TIP_Y + f * TIP_L).toFixed(3);
const px = (half: number) => +(ART_W / 2 - half).toFixed(3);
const px2 = (half: number) => +(ART_W / 2 + half).toFixed(3);
const halfW = (f: number) => (f * ART_W) / 2;

/** A tapered barrel through the given [length, width] points, flat at both ends. */
function taper(points: Array<[number, number]>) {
  const first = points[0];
  const last = points[points.length - 1];
  const left = [`M${px(halfW(first[1]))} ${py(first[0])}`];
  for (const p of points.slice(1)) left.push(`L${px(halfW(p[1]))} ${py(p[0])}`);
  const right = [`L${px2(halfW(last[1]))} ${py(last[0])}`];
  for (const p of points.slice(0, -1).reverse()) right.push(`L${px2(halfW(p[1]))} ${py(p[0])}`);
  return [...left, ...right, "Z"].join(" ");
}

/** A nib: a narrow column that opens in the first few pixels and then runs
 *  nearly parallel before it meets the neck. A triangle here reads as a cap
 *  sitting on a cone, which is exactly what the reference does not do. */
function nib(points: Array<[number, number]>) {
  return taper(points);
}

/** A flat blade: the chisel and the highlighter tips, cut on a slant. */
function tipBlade(from: number, to: number, topWidth: number, bottomWidth: number) {
  return `M${px(halfW(topWidth))} ${py(from + (to - from) * 0.28)} L${px2(halfW(topWidth))} ${py(from)} L${px2(halfW(bottomWidth))} ${py(to)} L${px(halfW(bottomWidth))} ${py(to)} Z`;
}


/** A flat tip cut on a slant: the reference's chisel and highlighter blades both
 *  run up to one corner rather than ending in a level edge. */
function blade(from: number, to: number, topWidth: number, bottomWidth: number, slant: number) {
  return [
    `M${px(halfW(topWidth))} ${py(from) + slant}`,
    `L${px2(halfW(topWidth))} ${py(from)}`,
    `L${px2(halfW(bottomWidth))} ${py(to)}`,
    `L${px(halfW(bottomWidth))} ${py(to)}`,
    "Z",
  ].join(" ");
}

/** The band round the barrel: it takes the barrel's width at its top and bottom
 *  edges and bulges slightly in between, with the ends rounded off, so it reads
 *  as a ring round the pen rather than a painted stripe. */
function bandPath(from: number, to: number, topWidth: number, bottomWidth: number) {
  const y0 = py(from);
  const y1 = py(to);
  // The ring sits inside the barrel's own edge rather than on it, and its ends
  // are rounded, so it reads as a band round the pen and not as a stripe painted
  // across it.
  const w = Math.max(0.05, Math.min(topWidth, bottomWidth) - 0.04);
  const half = halfW(w);
  const l = px(half);
  const r = px2(half);
  const rad = Math.min((y1 - y0) * 0.34, half * 1.6);
  return [
    `M${l} ${y0 + rad}`,
    `Q${l} ${y0} ${l + rad} ${y0}`,
    `L${r - rad} ${y0}`,
    `Q${r} ${y0} ${r} ${y0 + rad}`,
    `L${r} ${y1 - rad}`,
    `Q${r} ${y1} ${r - rad} ${y1}`,
    `L${l + rad} ${y1}`,
    `Q${l} ${y1} ${l} ${y1 - rad}`,
    "Z",
  ].join(" ");
}

/** The material every pen is cut from: a dark barrel with a soft sheen down the
 *  left, and a band that takes the ink colour with a little roundness on it so
 *  it reads as a ring round the barrel rather than a painted stripe. */
function penDefs(id: string, w: number, bandFrom = 0.62, bandTo = 1) {
  return (
    <>
      <linearGradient id={`${id}-body`} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={w} y2="0">
        <stop offset="0" stopColor="#4c4c56" />
        <stop offset="0.09" stopColor="#33333a" />
        <stop offset="0.42" stopColor="#24242a" />
        <stop offset="0.76" stopColor="#1b1b20" />
        <stop offset="0.96" stopColor="#131318" />
        <stop offset="1" stopColor="#26262c" />
      </linearGradient>
      <linearGradient id={`${id}-sheen`} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={w * 0.62} y2="0">
        <stop offset="0" stopColor="#ffffff" stopOpacity="0.26" />
        <stop offset="0.14" stopColor="#ffffff" stopOpacity="0.10" />
        <stop offset="0.42" stopColor="#ffffff" stopOpacity="0.02" />
        <stop offset="1" stopColor="#000000" stopOpacity="0.18" />
      </linearGradient>
      <linearGradient id={`${id}-band`} gradientUnits="userSpaceOnUse" x1="0" y1={py(bandFrom)} x2="0" y2={py(bandTo)}>
        <stop offset="0" stopColor="#ffffff" stopOpacity="0.26" />
        <stop offset="0.30" stopColor="#ffffff" stopOpacity="0.02" />
        <stop offset="0.72" stopColor="#000000" stopOpacity="0.06" />
        <stop offset="1" stopColor="#000000" stopOpacity="0.26" />
      </linearGradient>
    </>
  );
}



/** The technical pen is the one tool that is not a plain taper: a long needle
 *  that narrows to a collar, then a barrel that flares out under it. The neck is
 *  what makes it read as a technical pen rather than a slim cone. */
const MONO_NEEDLE: Array<[number, number]> = [[0, 0.02], [0.04, 0.12], [0.10, 0.140], [0.32, 0.103], [0.52, 0.066]];
const MONO_BARREL: Array<[number, number]> = [[0.52, 0.066], [0.60, 0.20], [0.68, 0.34], [0.75, 0.45], [0.81, 0.52]];

const ART: Record<ToolName, Art> = {
  pen: {
    box: "0 0 5.3 16",
    w: 5.3,
    h: 16.0,
    body: (
      <>
        <defs>{penDefs("pen", 5.3, 0.56, 0.66)}</defs>
        <path d={nib([[0, 0.02], [0.04, 0.17], [0.10, 0.25]])} fill="currentColor" />
        <path d={nib([[0, 0.02], [0.04, 0.17], [0.10, 0.25]])} fill="url(#pen-sheen)" />
        <path d={taper([[0.10, 0.25], [0.13, 0.09], [0.18, 0.075], [0.30, 0.075], [0.34, 0.22], [0.39, 0.52], [0.44, 0.60], [0.49, 0.68], [0.53, 0.78], [0.56, 0.88]])} fill="url(#pen-body)" />
        <path d={taper([[0.10, 0.25], [0.13, 0.09], [0.18, 0.075], [0.30, 0.075], [0.34, 0.22], [0.39, 0.52], [0.44, 0.60], [0.49, 0.68], [0.53, 0.78], [0.56, 0.88]])} fill="url(#pen-sheen)" />
        <path d={bandPath(0.56, 0.66, 0.88, 0.90)} fill="currentColor" />
        <path d={bandPath(0.56, 0.66, 0.88, 0.90)} fill="url(#pen-band)" />
        <path d={taper([[0.65, 0.74], [1.0, 0.74]])} fill="url(#pen-body)" />
      </>
    ),
  },
  chisel: {
    box: "0 0 5.3 16",
    w: 5.3,
    h: 16.0,
    body: (
      <>
        <defs>{penDefs("chisel", 5.3, 0.75, 0.95)}</defs>
        <path d={blade(0.0, 0.16, 0.13, 0.26, 0.30)} fill="currentColor" />
        <path d={blade(0.0, 0.16, 0.13, 0.26, 0.30)} fill="url(#chisel-sheen)" />
        <path d={taper([[0.16, 0.26], [0.24, 0.28], [0.35, 0.30], [0.46, 0.33], [0.58, 0.40], [0.68, 0.52], [0.75, 0.66]])} fill="url(#chisel-body)" />
        <path d={taper([[0.16, 0.26], [0.24, 0.28], [0.35, 0.30], [0.46, 0.33], [0.58, 0.40], [0.68, 0.52], [0.75, 0.66]])} fill="url(#chisel-sheen)" />
        <path d={bandPath(0.75, 0.95, 0.66, 0.70)} fill="currentColor" />
        <path d={bandPath(0.75, 0.95, 0.66, 0.70)} fill="url(#chisel-band)" />
        <path d={taper([[0.95, 0.88], [1.0, 0.88]])} fill="url(#chisel-body)" />
      </>
    ),
  },
  mono: {
    box: "0 0 5.3 16",
    w: 5.3,
    h: 16.0,
    body: (
      <>
        <defs>{penDefs("mono", 5.3, 0.81, 1.0)}</defs>
        <path d={taper(MONO_NEEDLE)} fill="currentColor" />
        <path d={taper(MONO_NEEDLE)} fill="url(#mono-sheen)" />
        <path d={taper(MONO_BARREL)} fill="url(#mono-body)" />
        <path d={taper(MONO_BARREL)} fill="url(#mono-sheen)" />
        <path d={bandPath(0.81, 1.0, 0.52, 0.56)} fill="currentColor" />
        <path d={bandPath(0.81, 1.0, 0.52, 0.56)} fill="url(#mono-band)" />
      </>
    ),
  },
  marker: {
    box: "0 0 5.3 16",
    w: 5.3,
    h: 16.0,
    body: (
      <>
        <defs>{penDefs("marker", 5.3, 0.75, 1.0)}</defs>
        <path d={blade(0.0, 0.25, 0.28, 0.52, 0.50)} fill="currentColor" />
        <path d={blade(0.0, 0.25, 0.28, 0.52, 0.50)} fill="url(#marker-sheen)" />
        <path d={taper([[0.25, 0.52], [0.38, 0.44], [0.52, 0.42], [0.62, 0.50], [0.70, 0.62], [0.75, 0.72]])} fill="url(#marker-body)" />
        <path d={taper([[0.25, 0.52], [0.38, 0.44], [0.52, 0.42], [0.62, 0.50], [0.70, 0.62], [0.75, 0.72]])} fill="url(#marker-sheen)" />
        <path d={bandPath(0.75, 1.0, 0.72, 0.76)} fill="currentColor" />
        <path d={bandPath(0.75, 1.0, 0.72, 0.76)} fill="url(#marker-band)" />
      </>
    ),
  },
  pencil: {
    box: "0 0 5.3 16",
    w: 5.3,
    h: 16.0,
    body: (
      <>
        <defs>{penDefs("pencil", 5.3, 0.72, 0.88)}</defs>
        <path d={nib([[0, 0.01], [0.04, 0.18], [0.13, 0.20]])} fill="#111115" />
        <path d={taper([[0.13, 0.20], [0.26, 0.52]])} fill="#43434c" />
        <path d={taper([[0.13, 0.20], [0.26, 0.52]])} fill="url(#pencil-sheen)" />
        <path d={taper([[0.26, 0.52], [0.34, 0.52]])} fill="url(#pencil-body)" />
        <path d={taper([[0.34, 0.52], [1.0, 0.58]])} fill="url(#pencil-body)" />
        <path d={taper([[0.34, 0.52], [1.0, 0.58]])} fill="url(#pencil-sheen)" />
        <path d={bandPath(0.72, 0.88, 0.57, 0.57)} fill="currentColor" />
        <path d={bandPath(0.72, 0.88, 0.57, 0.57)} fill="url(#pencil-band)" />
      </>
    ),
  },
  eraser: {
    box: "0 0 10.5 13.5",
    w: 10.5,
    h: 13.5,
    body: (
      <>
<g stroke="#96969c" strokeWidth="1.1" fill="none" strokeLinecap="round">
    <rect x="0.55" y="0.55" width="9.4" height="12.4" rx="1.6"/>
    <path d="M0.55 8.4 L9.95 8.4"/>
  </g>
      </>
    ),
  },
  lasso: {
    box: "0 0 10.5 13.5",
    w: 10.5,
    h: 13.5,
    body: (
      <>
<g stroke="#96969c" strokeWidth="1.1" fill="none" strokeLinecap="round">
    <ellipse cx="5.25" cy="4.0" rx="4.7" ry="3.45"/>
    <path d="M7.6 7.1 C8.9 8.4 7.9 10.6 8.9 13.5" strokeWidth="0.85"/>
  </g>
      </>
    ),
  },
  text: {
    box: "0 0 10.5 13.5",
    w: 10.5,
    h: 13.5,
    body: (
      <>
<g stroke="#96969c" strokeWidth="1.1" fill="none" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2.15 3.1 L8.35 3.1"/>
    <path d="M5.25 3.1 L5.25 11.5"/>
    <path d="M3.75 11.5 L6.75 11.5"/>
  </g>
      </>
    ),
  },
  pan: {
    box: "0 0 10.5 13.5",
    w: 10.5,
    h: 13.5,
    body: (
      <>
<g stroke="#96969c" strokeWidth="1.1" fill="none" strokeLinecap="round" strokeLinejoin="round">
  <path d="M2.15 12.95 L2.15 9.35 C 1.60 9.3 0.90 8.6 1.15 7.9 C 1.40 7.2 2.25 7.25 2.60 7.95 C 2.75 8.2 2.75 8.75 2.75 9.15 L2.15 3.90 C 2.15 2.76 3.90 2.76 3.90 3.90 L3.90 5.90 L5.40 5.90 L5.40 2.90 C 5.40 1.76 7.15 1.76 7.15 2.90 L7.15 6.10 L8.65 6.10 L8.65 3.60 C 8.65 2.46 10.40 2.46 10.40 3.60 L10.40 6.20 L10.40 9.9 C 10.40 11.7 8.50 12.95 7.50 12.95 Z"/>
</g>
      </>
    ),
  },
  ruler: {
    box: "0 0 10.5 13.5",
    w: 10.5,
    h: 13.5,
    body: (
      <>
<g stroke="#96969c" fill="none" strokeLinecap="round">
    <rect x="0.55" y="0.55" width="9.4" height="12.4" rx="1.2" strokeWidth="1.1"/>
    <path d="M4.65 0.55 L4.65 12.95" strokeWidth="1.1"/>
    <g strokeWidth="1"><path d="M0.55 2.00 L4.60 2.00"/><path d="M0.55 4.00 L3.10 4.00"/><path d="M0.55 6.00 L4.60 6.00"/><path d="M0.55 8.00 L3.10 8.00"/><path d="M0.55 10.00 L4.60 10.00"/><path d="M0.55 12.00 L3.10 12.00"/></g>
  </g>
      </>
    ),
  },
};

/** How long a tool is drawn standing in the bar, in CSS pixels. Longer than the
 *  bar is tall: the bar crops it, which is what makes the row read as a tray. */
export const TRAY_LENGTH = 76;
/** How long the armed tool is drawn where it stands out of the bar. */
export const RISEN_LENGTH = 76;
/** The height of one slot in the bar. */
export const ROW_HEIGHT = 34;
/** How far a standing tool is lifted above its slot, so its tip sits just under
 *  the bar's top edge and its foot just above the bottom one, as in the
 *  reference: the whole tool is on show rather than cropped by the bar. */
export const TRAY_TOP = -6.5;

/** The design height the drawings are cut against: the pens and the pencil are
 *  26 units tall, and the flat tools are cut to a fraction of that in their own
 *  viewBoxes, so every drawing is scaled by its own height rather than sharing
 *  one length. */
const ROW_UNIT = 26;

/** Whether a tool is longer than the row, and so stands in the bar with the
 *  bar cropping its foot. A drawing that fits sits whole in the middle instead. */
export function toolStands(name: ToolName) {
  return (ART[name].h * TRAY_LENGTH) / ROW_UNIT > ROW_HEIGHT;
}

/** How long the icon tools are drawn: a step shorter than the pens, so the
 *  group on the right of the tray reads as a different kind of control. */
export const ICON_TRAY_LENGTH = 46;

/** How wide a tool stands in the tray at a given drawn length. Read from the
 *  drawing's own viewBox, so a re-cut drawing with a bigger tip or a slimmer
 *  body sizes itself. */
export function toolSlotWidthAt(name: ToolName, length: number) {
  const art = ART[name];
  return (art.w * length) / ROW_UNIT;
}

/** How wide a tool stands in the tray. */
export function toolSlotWidth(name: ToolName) {
  return toolSlotWidthAt(name, TRAY_LENGTH);
}

export function ToolArt({
  name,
  size = 26,
  tray = false,
  trayLength = TRAY_LENGTH,
}: {
  name: ToolName;
  size?: number;
  tray?: boolean;
  /** How long the tool is drawn where it stands in the tray. */
  trayLength?: number;
}) {
  const art = ART[name];
  const length = ((tray ? trayLength : size) * art.h) / ROW_UNIT;
  const width = (length * art.w) / art.h;
  // A long tool stands on the bar's floor with its tip up and the bar crops its
  // foot. A drawing shorter than the row is whole, so it sits centred in it.
  const standing = tray && length > ROW_HEIGHT;
  return (
    <span
      className="osler-tool-slot"
      aria-hidden
      style={{
        width: tray ? width : size,
        height: size,
        position: tray ? "relative" : undefined,
        overflow: tray ? "visible" : undefined,
        // The tip paths are filled with currentColor: this is where the armed
        // ink colour reaches them.
        color: "var(--osler-ink)",
      }}
    >
      <svg
        viewBox={art.box}
        width={width}
        height={length}
        fill="none"
        style={
          !tray
            ? { display: "block" }
            : standing
              ? { position: "absolute", top: TRAY_TOP, left: "50%", transform: "translateX(-50%)", display: "block" }
              : { position: "absolute", top: "50%", left: "50%", transform: "translate(-50%, -50%)", display: "block" }
        }
      >
        {art.body}
      </svg>
    </span>
  );
}
