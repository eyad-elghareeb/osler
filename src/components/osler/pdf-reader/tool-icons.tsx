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
  | "pencil";

type Art = { box: string; w: number; h: number; body: ReactNode };

const ART: Record<ToolName, Art> = {
  pen: {
    box: "0 0 5.6 16",
    w: 5.6,
    h: 16.0,
    body: (
      <>
      <defs>
        <linearGradient id="pen-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="5.6" y2="0"><stop offset="0" stopColor="#55555f"/><stop offset="0.1" stopColor="#3b3b42"/><stop offset="0.42" stopColor="#2b2b31"/><stop offset="0.74" stopColor="#202026"/><stop offset="0.94" stopColor="#16161a"/><stop offset="1" stopColor="#2b2b31"/></linearGradient>
        <linearGradient id="pen-sheen" gradientUnits="userSpaceOnUse" x1="1.68" y1="0" x2="4.20" y2="0"><stop offset="0" stopColor="#ffffff" stopOpacity="0.42"/><stop offset="0.45" stopColor="#ffffff" stopOpacity="0.06"/><stop offset="1" stopColor="#000000" stopOpacity="0.24"/></linearGradient>
        <clipPath id="pen-clip"><path d="M1.20 3.00 L4.40 3.00 L5.60 17.40 L0.00 17.40 Z"/></clipPath>
      </defs>
      <path d="M2.05 3.00 L3.55 3.00 L3.11 1.95 Q2.95 1.30 2.80 1.30 Q2.65 1.30 2.48 1.95 Z" fill="currentColor"/>
      <path d="M2.05 3.00 L3.55 3.00 L3.11 1.95 Q2.95 1.30 2.80 1.30 Q2.65 1.30 2.48 1.95 Z" fill="url(#pen-sheen)"/>
      <rect x="1.16" y="2.98" width="3.28" height="0.22" fill="#2b2b31"/>
      <path d="M1.20 3.42 L4.40 3.42 L5.60 17.40 L0.00 17.40 Z" fill="url(#pen-body)"/>
      <path d="M1.20 3.42 L4.40 3.42 L5.60 17.40 L0.00 17.40 Z" fill="url(#pen-sheen)"/>
      <g clipPath="url(#pen-clip)"><rect x="0" y="12.83" width="5.6" height="0.22" fill="#ffffff" fillOpacity="0.24"/><rect x="0" y="13.05" width="5.6" height="1.68" fill="currentColor"/></g>
      </>
    ),
  },
  chisel: {
    box: "0 0 5.6 16",
    w: 5.6,
    h: 16.0,
    body: (
      <>
      <defs>
        <linearGradient id="chisel-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="5.6" y2="0"><stop offset="0" stopColor="#55555f"/><stop offset="0.1" stopColor="#3b3b42"/><stop offset="0.42" stopColor="#2b2b31"/><stop offset="0.74" stopColor="#202026"/><stop offset="0.94" stopColor="#16161a"/><stop offset="1" stopColor="#2b2b31"/></linearGradient>
        <linearGradient id="chisel-sheen" gradientUnits="userSpaceOnUse" x1="1.68" y1="0" x2="4.20" y2="0"><stop offset="0" stopColor="#ffffff" stopOpacity="0.42"/><stop offset="0.45" stopColor="#ffffff" stopOpacity="0.06"/><stop offset="1" stopColor="#000000" stopOpacity="0.24"/></linearGradient>
        <clipPath id="chisel-clip"><path d="M0.90 2.40 L4.70 2.40 L5.60 17.40 L0.00 17.40 Z"/></clipPath>
      </defs>
      <path d="M0.90 2.82 L4.70 2.82 L4.70 1.30 L1.34 2.06 Z" fill="currentColor"/>
      <path d="M0.90 2.82 L4.70 2.82 L4.70 1.30 L1.34 2.06 Z" fill="url(#chisel-sheen)"/>
      <path d="M1.34 2.06 L4.70 1.30" stroke="#ffffff" strokeOpacity="0.30" strokeWidth="0.26" strokeLinecap="round" fill="none"/>
      <path d="M0.90 2.82 L4.70 2.82 L5.60 17.40 L0.00 17.40 Z" fill="url(#chisel-body)"/>
      <path d="M0.90 2.82 L4.70 2.82 L5.60 17.40 L0.00 17.40 Z" fill="url(#chisel-sheen)"/>
      <g clipPath="url(#chisel-clip)"><rect x="0" y="12.83" width="5.6" height="0.22" fill="#ffffff" fillOpacity="0.24"/><rect x="0" y="13.05" width="5.6" height="1.68" fill="currentColor"/></g>
      </>
    ),
  },
  mono: {
    box: "0 0 5.6 16",
    w: 5.6,
    h: 16.0,
    body: (
      <>
      <defs>
        <linearGradient id="mono-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="5.6" y2="0"><stop offset="0" stopColor="#55555f"/><stop offset="0.1" stopColor="#3b3b42"/><stop offset="0.42" stopColor="#2b2b31"/><stop offset="0.74" stopColor="#202026"/><stop offset="0.94" stopColor="#16161a"/><stop offset="1" stopColor="#2b2b31"/></linearGradient>
        <linearGradient id="mono-sheen" gradientUnits="userSpaceOnUse" x1="1.68" y1="0" x2="4.20" y2="0"><stop offset="0" stopColor="#ffffff" stopOpacity="0.42"/><stop offset="0.45" stopColor="#ffffff" stopOpacity="0.06"/><stop offset="1" stopColor="#000000" stopOpacity="0.24"/></linearGradient>
        <clipPath id="mono-clip"><path d="M1.60 3.40 L4.00 3.40 L5.60 17.40 L0.00 17.40 Z"/></clipPath>
      </defs>
      <path d="M2.30 3.40 L3.30 3.40 L3.01 0.9 Q2.90 0 2.80 0 Q2.70 0 2.59 0.9 Z" fill="currentColor"/>
      <path d="M2.30 3.40 L3.30 3.40 L3.01 0.9 Q2.90 0 2.80 0 Q2.70 0 2.59 0.9 Z" fill="url(#mono-sheen)"/>
      <rect x="1.56" y="3.38" width="2.48" height="0.22" fill="#2b2b31"/>
      <path d="M1.60 3.82 L4.00 3.82 L5.60 17.40 L0.00 17.40 Z" fill="url(#mono-body)"/>
      <path d="M1.60 3.82 L4.00 3.82 L5.60 17.40 L0.00 17.40 Z" fill="url(#mono-sheen)"/>
      <g clipPath="url(#mono-clip)"><rect x="0" y="12.83" width="5.6" height="0.22" fill="#ffffff" fillOpacity="0.24"/><rect x="0" y="13.05" width="5.6" height="1.68" fill="currentColor"/></g>
      </>
    ),
  },
  marker: {
    box: "0 0 6.0 16",
    w: 6.0,
    h: 16.0,
    body: (
      <>
      <defs>
        <linearGradient id="marker-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="6.0" y2="0"><stop offset="0" stopColor="#9fb457"/><stop offset="0.12" stopColor="#d3e488"/><stop offset="0.5" stopColor="#c2d977"/><stop offset="1" stopColor="#8ea346"/></linearGradient>
        <linearGradient id="marker-sheen" gradientUnits="userSpaceOnUse" x1="1.80" y1="0" x2="4.50" y2="0"><stop offset="0" stopColor="#ffffff" stopOpacity="0.42"/><stop offset="0.45" stopColor="#ffffff" stopOpacity="0.06"/><stop offset="1" stopColor="#000000" stopOpacity="0.24"/></linearGradient>
        <clipPath id="marker-clip"><path d="M1.30 3.00 L4.70 3.00 L6.00 17.40 L0.00 17.40 Z"/></clipPath>
      </defs>
      <path d="M1.30 3.42 L4.70 3.42 L4.98 2.06 L1.06 2.50 Z" fill="currentColor"/>
      <path d="M1.30 3.42 L4.70 3.42 L4.98 2.06 L1.06 2.50 Z" fill="url(#marker-sheen)"/>
      <path d="M1.06 2.50 L4.98 2.06" stroke="#ffffff" strokeOpacity="0.30" strokeWidth="0.26" strokeLinecap="round" fill="none"/>
      <path d="M1.30 3.42 L4.70 3.42 L6.00 17.40 L0.00 17.40 Z" fill="url(#marker-body)"/>
      <path d="M1.30 3.42 L4.70 3.42 L6.00 17.40 L0.00 17.40 Z" fill="url(#marker-sheen)"/>
      <g clipPath="url(#marker-clip)"><rect x="0" y="12.71" width="6.0" height="0.22" fill="#ffffff" fillOpacity="0.24"/><rect x="0" y="12.93" width="6.0" height="1.80" fill="currentColor"/></g>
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
  pencil: {
    box: "0 0 5.6 16",
    w: 5.6,
    h: 16.0,
    body: (
      <>
      <defs>
        <linearGradient id="pencil-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="5.6" y2="0"><stop offset="0" stopColor="#c9a227"/><stop offset="0.4" stopColor="#e8c766"/><stop offset="1" stopColor="#a9821c"/></linearGradient>
        <linearGradient id="pencil-sheen" gradientUnits="userSpaceOnUse" x1="1.68" y1="0" x2="4.20" y2="0"><stop offset="0" stopColor="#ffffff" stopOpacity="0.42"/><stop offset="0.45" stopColor="#ffffff" stopOpacity="0.06"/><stop offset="1" stopColor="#000000" stopOpacity="0.24"/></linearGradient>
        <clipPath id="pencil-clip"><path d="M1.10 3.20 L4.50 3.20 L5.60 17.40 L0.00 17.40 Z"/></clipPath>
      </defs>
      <path d="M1.95 3.20 L3.65 3.20 L3.16 2.05 Q2.97 1.33 2.80 1.33 Q2.63 1.33 2.44 2.05 Z" fill="currentColor"/>
      <path d="M1.95 3.20 L3.65 3.20 L3.16 2.05 Q2.97 1.33 2.80 1.33 Q2.63 1.33 2.44 2.05 Z" fill="url(#pencil-sheen)"/>
      <rect x="1.06" y="3.18" width="3.48" height="0.22" fill="#2b2b31"/>
      <path d="M1.10 3.62 L4.50 3.62 L5.60 17.40 L0.00 17.40 Z" fill="url(#pencil-body)"/>
      <path d="M1.10 3.62 L4.50 3.62 L5.60 17.40 L0.00 17.40 Z" fill="url(#pencil-sheen)"/>
      <g clipPath="url(#pencil-clip)"><rect x="0" y="12.83" width="5.6" height="0.22" fill="#ffffff" fillOpacity="0.24"/><rect x="0" y="13.05" width="5.6" height="1.68" fill="currentColor"/></g>
      </>
    ),
  },
};

/** How long a tool is drawn standing in the bar, in CSS pixels. Longer than the
 *  bar is tall: the bar crops it, which is what makes the row read as a tray. */
export const TRAY_LENGTH = 60;
/** How long the armed tool is drawn where it stands out of the bar. */
export const RISEN_LENGTH = 76;
/** The height of one slot in the bar. */
export const ROW_HEIGHT = 34;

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
              ? { position: "absolute", top: 0, left: "50%", transform: "translateX(-50%)", display: "block" }
              : { position: "absolute", top: "50%", left: "50%", transform: "translate(-50%, -50%)", display: "block" }
        }
      >
        {art.body}
      </svg>
    </span>
  );
}
