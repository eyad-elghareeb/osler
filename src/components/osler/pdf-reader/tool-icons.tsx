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
    box: "0 0 4.8 20",
    w: 4.8,
    h: 20.0,
    body: (
      <>
      <defs>
        <linearGradient id="rp-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.8" y2="0"><stop offset="0" stopColor="#55555f"/><stop offset="0.1" stopColor="#3b3b42"/><stop offset="0.42" stopColor="#2b2b31"/><stop offset="0.74" stopColor="#202026"/><stop offset="0.94" stopColor="#16161a"/><stop offset="1" stopColor="#2b2b31"/></linearGradient>
        <linearGradient id="rp-sheen" gradientUnits="userSpaceOnUse" x1="1.45" y1="0" x2="3.35" y2="0"><stop offset="0" stopColor="#ffffff" stopOpacity="0.4"/><stop offset="0.45" stopColor="#ffffff" stopOpacity="0.05"/><stop offset="1" stopColor="#000000" stopOpacity="0.22"/></linearGradient>
        <clipPath id="rp-clip"><path d="M1.15 4.75 L3.65 4.75 L4.8 17.5 L4.8 22 L0 22 L0 17.5 Z"/></clipPath>
      </defs>
      <path d="M1.45 2.4 L3.35 2.4 L3.0 0.35 Q2.95 0 2.4 0 Q1.85 0 1.8 0.35 Z" fill="currentColor"/>
      <path d="M1.45 2.4 L3.35 2.4 L3.0 0.35 Q2.95 0 2.4 0 Q1.85 0 1.8 0.35 Z" fill="url(#rp-sheen)"/>
      <path d="M1.45 2.4 L3.35 2.4 L3.55 4.15 L1.25 4.15 Z" fill="url(#rp-body)"/>
      <rect x="1.15" y="4.15" width="2.5" height="0.6" rx="0.14" fill="currentColor"/>
      <path d="M1.15 4.75 L3.65 4.75 L4.8 17.5 L4.8 21.4 L0 21.4 L0 17.5 Z" fill="url(#rp-body)"/>
      <g clipPath="url(#rp-clip)"><rect x="0" y="12.4" width="4.8" height="0.85" fill="currentColor"/></g>
      </>
    ),
  },
  chisel: {
    box: "0 0 4.8 20",
    w: 4.8,
    h: 20.0,
    body: (
      <>
      <defs>
        <linearGradient id="cp-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.8" y2="0"><stop offset="0" stopColor="#55555f"/><stop offset="0.1" stopColor="#3b3b42"/><stop offset="0.42" stopColor="#2b2b31"/><stop offset="0.74" stopColor="#202026"/><stop offset="0.94" stopColor="#16161a"/><stop offset="1" stopColor="#2b2b31"/></linearGradient>
        <linearGradient id="cp-sheen" gradientUnits="userSpaceOnUse" x1="1.3" y1="0" x2="3.55" y2="0"><stop offset="0" stopColor="#ffffff" stopOpacity="0.4"/><stop offset="0.45" stopColor="#ffffff" stopOpacity="0.05"/><stop offset="1" stopColor="#000000" stopOpacity="0.22"/></linearGradient>
        <clipPath id="cp-clip"><path d="M1.06 4.75 L3.74 4.75 L4.8 17.5 L4.8 22 L0 22 L0 17.5 Z"/></clipPath>
      </defs>
      <path d="M1.3 0.45 L3.55 0 L3.55 2.35 L1.3 2.35 Z" fill="currentColor"/>
      <path d="M1.3 0.45 L3.55 0 L3.55 2.35 L1.3 2.35 Z" fill="url(#cp-sheen)"/>
      <path d="M1.3 2.35 L3.55 2.35 L3.65 4.15 L1.15 4.15 Z" fill="url(#cp-body)"/>
      <rect x="1.06" y="4.15" width="2.68" height="0.6" rx="0.14" fill="currentColor"/>
      <path d="M1.06 4.75 L3.74 4.75 L4.8 17.5 L4.8 21.4 L0 21.4 L0 17.5 Z" fill="url(#cp-body)"/>
      <g clipPath="url(#cp-clip)">
        <rect x="0" y="8.9" width="4.8" height="0.8" fill="currentColor"/>
        <rect x="0" y="12.9" width="4.8" height="0.8" fill="currentColor"/>
      </g>
      </>
    ),
  },
  mono: {
    box: "0 0 4.8 20",
    w: 4.8,
    h: 20.0,
    body: (
      <>
      <defs>
        <linearGradient id="tp-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.8" y2="0"><stop offset="0" stopColor="#55555f"/><stop offset="0.1" stopColor="#3b3b42"/><stop offset="0.42" stopColor="#2b2b31"/><stop offset="0.74" stopColor="#202026"/><stop offset="0.94" stopColor="#16161a"/><stop offset="1" stopColor="#2b2b31"/></linearGradient>
        <linearGradient id="tp-sheen" gradientUnits="userSpaceOnUse" x1="2.0" y1="0" x2="2.8" y2="0"><stop offset="0" stopColor="#ffffff" stopOpacity="0.4"/><stop offset="0.45" stopColor="#ffffff" stopOpacity="0.05"/><stop offset="1" stopColor="#000000" stopOpacity="0.22"/></linearGradient>
        <clipPath id="tp-clip"><path d="M1.65 4.75 L3.15 4.75 L4.8 17.5 L4.8 22 L0 22 L0 17.5 Z"/></clipPath>
      </defs>
      <path d="M2.2 0 L2.6 0 L2.85 2.2 L1.95 2.2 Z" fill="currentColor"/>
      <path d="M2.2 0 L2.6 0 L2.85 2.2 L1.95 2.2 Z" fill="url(#tp-sheen)"/>
      <path d="M1.95 2.2 L2.85 2.2 L3.15 4.15 L1.65 4.15 Z" fill="url(#tp-body)"/>
      <rect x="1.55" y="4.15" width="1.7" height="0.6" rx="0.14" fill="currentColor"/>
      <path d="M1.65 4.75 L3.15 4.75 L4.8 17.5 L4.8 21.4 L0 21.4 L0 17.5 Z" fill="url(#tp-body)"/>
      <g clipPath="url(#tp-clip)">
        <rect x="0" y="7.7" width="4.8" height="0.7" fill="currentColor"/>
        <rect x="0" y="13.2" width="4.8" height="0.7" fill="currentColor"/>
      </g>
      </>
    ),
  },
  marker: {
    box: "0 0 5.2 20",
    w: 5.2,
    h: 20.0,
    body: (
      <>
      <defs>
        <linearGradient id="hl-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="5.2" y2="0">
          <stop offset="0" stopColor="#9fb457"/>
          <stop offset="0.12" stopColor="#d3e488"/>
          <stop offset="0.34" stopColor="#eef7b2"/>
          <stop offset="0.62" stopColor="#cfe178"/>
          <stop offset="0.88" stopColor="#9fb545"/>
          <stop offset="1" stopColor="#778b2c"/>
        </linearGradient>
        <linearGradient id="hl-neck" gradientUnits="userSpaceOnUse" x1="1.2" y1="0" x2="4.0" y2="0">
          <stop offset="0" stopColor="#4d4d55"/>
          <stop offset="0.45" stopColor="#28282e"/>
          <stop offset="1" stopColor="#15151a"/>
        </linearGradient>
        <linearGradient id="hl-sheen" gradientUnits="userSpaceOnUse" x1="1.15" y1="0" x2="4.05" y2="0"><stop offset="0" stopColor="#ffffff" stopOpacity="0.4"/><stop offset="0.45" stopColor="#ffffff" stopOpacity="0.05"/><stop offset="1" stopColor="#000000" stopOpacity="0.22"/></linearGradient>
        <clipPath id="hl-clip"><path d="M1.2 5.6 L4.0 5.6 L5.2 17.4 L5.2 22 L0 22 L0 17.4 Z"/></clipPath>
      </defs>
      <path d="M1.15 0.5 L4.05 0 L4.05 2.3 L1.15 2.3 Z" fill="currentColor"/>
      <path d="M1.15 0.5 L4.05 0 L4.05 2.3 L1.15 2.3 Z" fill="url(#hl-sheen)"/>
      <path d="M1.15 2.3 L4.05 2.3 L4.0 5.6 L1.2 5.6 Z" fill="url(#hl-neck)"/>
      <path d="M1.2 5.6 L4.0 5.6 L5.2 17.4 L5.2 21.4 L0 21.4 L0 17.4 Z" fill="url(#hl-body)"/>
      <g clipPath="url(#hl-clip)"><rect x="0" y="12.5" width="5.2" height="1.0" fill="#6f8327"/></g>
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
    box: "0 0 4.8 20",
    w: 4.8,
    h: 20.0,
    body: (
      <>
      <defs>
        <linearGradient id="pc-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.8" y2="0"><stop offset="0" stopColor="#55555f"/><stop offset="0.1" stopColor="#3b3b42"/><stop offset="0.42" stopColor="#2b2b31"/><stop offset="0.74" stopColor="#202026"/><stop offset="0.94" stopColor="#16161a"/><stop offset="1" stopColor="#2b2b31"/></linearGradient>
        <linearGradient id="pc-sheen" gradientUnits="userSpaceOnUse" x1="2.1" y1="0" x2="2.9" y2="0"><stop offset="0" stopColor="#ffffff" stopOpacity="0.4"/><stop offset="0.45" stopColor="#ffffff" stopOpacity="0.05"/><stop offset="1" stopColor="#000000" stopOpacity="0.22"/></linearGradient>
        <linearGradient id="pc-wood" gradientUnits="userSpaceOnUse" x1="0.9" y1="0" x2="3.9" y2="0">
          <stop offset="0" stopColor="#a9743f"/>
          <stop offset="0.18" stopColor="#d3a06a"/>
          <stop offset="0.44" stopColor="#efc493"/>
          <stop offset="0.72" stopColor="#cf9c63"/>
          <stop offset="1" stopColor="#96652f"/>
        </linearGradient>
        <linearGradient id="pc-woodsheen" gradientUnits="userSpaceOnUse" x1="1.55" y1="4.3" x2="3.25" y2="8.2">
          <stop offset="0" stopColor="#000000" stopOpacity="0.18"/>
          <stop offset="0.5" stopColor="#ffffff" stopOpacity="0.1"/>
          <stop offset="1" stopColor="#000000" stopOpacity="0.1"/>
        </linearGradient>
        <clipPath id="pc-clip"><path d="M0.9 8.2 L3.9 8.2 L4.8 17.5 L4.8 22 L0 22 L0 17.5 Z"/></clipPath>
      </defs>
      <path d="M2.1 0 L2.4 0 L3.05 1.9 L1.75 1.9 Z" fill="currentColor"/>
      <path d="M2.1 0 L2.4 0 L3.05 1.9 L1.75 1.9 Z" fill="url(#pc-sheen)"/>
      <path d="M1.75 1.9 L3.05 1.9 L3.15 3.2 L1.65 3.2 Z" fill="url(#pc-body)"/>
      <rect x="1.4" y="3.2" width="2.0" height="1.1" rx="0.2" fill="currentColor"/>
      <path d="M1.55 4.3 L3.25 4.3 L3.9 8.2 L0.9 8.2 Z" fill="url(#pc-wood)"/>
      <path d="M1.55 4.3 L3.25 4.3 L3.9 8.2 L0.9 8.2 Z" fill="url(#pc-woodsheen)"/>
      <path d="M0.9 8.2 L3.9 8.2 L4.8 17.5 L4.8 21.4 L0 21.4 L0 17.5 Z" fill="url(#pc-body)"/>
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

/** How wide a tool stands in the tray. Read from the drawing's own viewBox, so
 *  a re-cut drawing with a bigger tip or a slimmer body sizes itself. */
export function toolSlotWidth(name: ToolName) {
  const art = ART[name];
  return (art.w * TRAY_LENGTH) / ROW_UNIT;
}

export function ToolArt({
  name,
  size = 26,
  tray = false,
}: {
  name: ToolName;
  size?: number;
  tray?: boolean;
}) {
  const art = ART[name];
  const length = ((tray ? TRAY_LENGTH : size) * art.h) / ROW_UNIT;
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
