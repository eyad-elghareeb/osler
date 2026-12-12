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
    box: "0 0 4.4 26",
    w: 4.4,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="rp-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.4" y2="0">
      <stop offset="0" stopColor="#2c5685"/>
      <stop offset="0.07" stopColor="#5b8abf"/>
      <stop offset="0.17" stopColor="#96bfe7"/>
      <stop offset="0.3" stopColor="#d9eafc"/>
      <stop offset="0.42" stopColor="#a9c9e9"/>
      <stop offset="0.6" stopColor="#5c88b7"/>
      <stop offset="0.82" stopColor="#2c5282"/>
      <stop offset="1" stopColor="#112e4b"/>
    </linearGradient>
    <linearGradient id="rp-metal" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.4" y2="0">
      <stop offset="0" stopColor="#8f9aa7"/>
      <stop offset="0.2" stopColor="#eef3f8"/>
      <stop offset="0.45" stopColor="#fbfdff"/>
      <stop offset="0.75" stopColor="#aab5c1"/>
      <stop offset="1" stopColor="#68747f"/>
    </linearGradient>
    <linearGradient id="rp-nib" gradientUnits="userSpaceOnUse" x1="0.75" y1="0" x2="3.65" y2="0">
      <stop offset="0" stopColor="#ffffff" stopOpacity="0.5"/>
      <stop offset="0.42" stopColor="#ffffff" stopOpacity="0.12"/>
      <stop offset="1" stopColor="#000000" stopOpacity="0.28"/>
    </linearGradient>
  </defs>
  <path d="M0.75 15.2 L3.65 15.2 C3.2 10.2 2.95 5 2.78 1.55 Q2.78 0 2.2 0 Q1.62 0 1.62 1.55 C1.45 5 1.2 10.2 0.75 15.2 Z" fill="currentColor"/>
  <path d="M0.75 15.2 L3.65 15.2 C3.2 10.2 2.95 5 2.78 1.55 Q2.78 0 2.2 0 Q1.62 0 1.62 1.55 C1.45 5 1.2 10.2 0.75 15.2 Z" fill="url(#rp-nib)"/>
  <path d="M0 15.05 L4.4 15.05 L4.4 27.6 L0 27.6 Z" fill="url(#rp-body)"/>
  <rect x="0.65" y="16" width="0.1" height="6.2" fill="#ffffff" opacity="0.16"/>
  <rect x="1.75" y="16" width="0.14" height="6.2" fill="#ffffff" opacity="0.22"/>
  <rect x="3.05" y="16" width="0.1" height="6.2" fill="#ffffff" opacity="0.09"/>
  <rect x="0.45" y="14.95" width="3.5" height="0.34" fill="url(#rp-metal)" opacity="0.9"/>
  <rect x="0" y="15.1" width="4.4" height="0.36" fill="url(#rp-metal)" opacity="0.9"/>
  <rect x="0" y="22.4" width="4.4" height="0.4" fill="url(#rp-metal)" opacity="0.85"/>
      </>
    ),
  },
  chisel: {
    box: "0 0 4.4 26",
    w: 4.4,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="cp-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.4" y2="0">
      <stop offset="0" stopColor="#543112"/>
      <stop offset="0.07" stopColor="#8d5c26"/>
      <stop offset="0.18" stopColor="#c99a5e"/>
      <stop offset="0.31" stopColor="#f7e4c6"/>
      <stop offset="0.43" stopColor="#d2a768"/>
      <stop offset="0.62" stopColor="#96622c"/>
      <stop offset="0.83" stopColor="#583416"/>
      <stop offset="1" stopColor="#311b07"/>
    </linearGradient>
    <linearGradient id="cp-collar" gradientUnits="userSpaceOnUse" x1="0.45" y1="0" x2="4" y2="0">
      <stop offset="0" stopColor="#1d1309"/>
      <stop offset="0.25" stopColor="#6d5335"/>
      <stop offset="0.55" stopColor="#33220f"/>
      <stop offset="1" stopColor="#100a03"/>
    </linearGradient>
    <linearGradient id="cp-blade" gradientUnits="userSpaceOnUse" x1="0.55" y1="14.85" x2="3.95" y2="0">
      <stop offset="0" stopColor="#000000" stopOpacity="0.3"/>
      <stop offset="0.55" stopColor="#ffffff" stopOpacity="0.05"/>
      <stop offset="1" stopColor="#ffffff" stopOpacity="0.45"/>
    </linearGradient>
    <linearGradient id="cp-metal" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.4" y2="0">
      <stop offset="0" stopColor="#83673f"/>
      <stop offset="0.22" stopColor="#f6e6cd"/>
      <stop offset="0.45" stopColor="#fffaf2"/>
      <stop offset="0.76" stopColor="#b39673"/>
      <stop offset="1" stopColor="#5b4630"/>
    </linearGradient>
  </defs>
  <path d="M0.55 2.6 L3.95 0 L3.95 14.6 Q3.95 14.85 3.7 14.85 L0.8 14.85 Q0.55 14.85 0.55 14.6 Z" fill="currentColor"/>
  <path d="M0.55 2.6 L3.95 0 L3.95 14.6 Q3.95 14.85 3.7 14.85 L0.8 14.85 Q0.55 14.85 0.55 14.6 Z" fill="url(#cp-blade)"/>
  <path d="M0.55 2.6 L3.95 0 L3.95 1.35 L0.85 3.9 Z" fill="#ffffff" opacity="0.22"/>
  <rect x="0.45" y="14.85" width="3.55" height="1.45" fill="url(#cp-collar)"/>
  <path d="M0.45 16.3 L4 16.3 L4.4 17.5 L0 17.5 Z" fill="url(#cp-body)"/>
  <path d="M0 17.4 L4.4 17.4 L4.4 27.6 L0 27.6 Z" fill="url(#cp-body)"/>
  <rect x="0.65" y="18.1" width="0.1" height="4.2" fill="#ffffff" opacity="0.16"/>
  <rect x="1.75" y="18.1" width="0.14" height="4.2" fill="#ffffff" opacity="0.2"/>
  <rect x="0" y="17.35" width="4.4" height="0.3" fill="url(#cp-metal)" opacity="0.85"/>
  <rect x="0" y="22.4" width="4.4" height="0.4" fill="url(#cp-metal)" opacity="0.85"/>
      </>
    ),
  },
  mono: {
    box: "0 0 4.4 26",
    w: 4.4,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="tp-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.4" y2="0">
      <stop offset="0" stopColor="#171a1e"/>
      <stop offset="0.08" stopColor="#3c4148"/>
      <stop offset="0.2" stopColor="#767e88"/>
      <stop offset="0.31" stopColor="#a8b0ba"/>
      <stop offset="0.43" stopColor="#5d646d"/>
      <stop offset="0.64" stopColor="#31353b"/>
      <stop offset="0.85" stopColor="#17191d"/>
      <stop offset="1" stopColor="#080a0c"/>
    </linearGradient>
    <linearGradient id="tp-metal" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.4" y2="0">
      <stop offset="0" stopColor="#8d949d"/>
      <stop offset="0.22" stopColor="#e6eaef"/>
      <stop offset="0.45" stopColor="#fbfcfe"/>
      <stop offset="0.75" stopColor="#a7aeb7"/>
      <stop offset="1" stopColor="#575e67"/>
    </linearGradient>
    <linearGradient id="tp-collar" gradientUnits="userSpaceOnUse" x1="0.6" y1="0" x2="3.8" y2="0">
      <stop offset="0" stopColor="#121417"/>
      <stop offset="0.24" stopColor="#4a5058"/>
      <stop offset="0.44" stopColor="#6c747e"/>
      <stop offset="0.72" stopColor="#2a2e33"/>
      <stop offset="1" stopColor="#090b0d"/>
    </linearGradient>
    <linearGradient id="tp-tip" gradientUnits="userSpaceOnUse" x1="1.8" y1="9.2" x2="2.6" y2="0">
      <stop offset="0" stopColor="#000000" stopOpacity="0.3"/>
      <stop offset="0.55" stopColor="#ffffff" stopOpacity="0.06"/>
      <stop offset="1" stopColor="#ffffff" stopOpacity="0.45"/>
    </linearGradient>
  </defs>
  <path d="M1.8 0 L2.6 0 L2.85 9.2 L1.55 9.2 Z" fill="currentColor"/>
  <path d="M1.8 0 L2.6 0 L2.85 9.2 L1.55 9.2 Z" fill="url(#tp-tip)"/>
  <path d="M1.55 9.2 L2.85 9.2 L3.5 12.9 L0.9 12.9 Z" fill="url(#tp-metal)"/>
  <rect x="0.6" y="12.9" width="3.2" height="2.4" rx="0.2" fill="url(#tp-collar)"/>
  <rect x="0.6" y="13.35" width="3.2" height="0.24" fill="#07090b" opacity="0.7"/>
  <rect x="0.6" y="14" width="3.2" height="0.24" fill="#07090b" opacity="0.7"/>
  <rect x="0.6" y="14.65" width="3.2" height="0.24" fill="#07090b" opacity="0.7"/>
  <path d="M0.6 15.3 L3.8 15.3 L4.4 16.5 L0 16.5 Z" fill="url(#tp-metal)"/>
  <path d="M0 16.4 L4.4 16.4 L4.4 27.6 L0 27.6 Z" fill="url(#tp-body)"/>
  <rect x="0.7" y="17.4" width="0.11" height="4.6" fill="#ffffff" opacity="0.12"/>
  <rect x="0" y="17.15" width="4.4" height="0.38" fill="url(#tp-metal)"/>
  <rect x="0" y="22.4" width="4.4" height="0.4" fill="url(#tp-metal)"/>
      </>
    ),
  },
  marker: {
    box: "0 0 4.8 26",
    w: 4.8,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="hl-shell" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.8" y2="0">
      <stop offset="0" stopColor="#a2b18e"/>
      <stop offset="0.1" stopColor="#dfe8cd"/>
      <stop offset="0.26" stopColor="#f7fbec"/>
      <stop offset="0.5" stopColor="#e4ecd4"/>
      <stop offset="0.78" stopColor="#bcc9a7"/>
      <stop offset="1" stopColor="#748267"/>
    </linearGradient>
    <linearGradient id="hl-fluid" gradientUnits="userSpaceOnUse" x1="0.75" y1="0" x2="4.05" y2="0">
      <stop offset="0" stopColor="#9dbb52"/>
      <stop offset="0.14" stopColor="#c8dd7d"/>
      <stop offset="0.34" stopColor="#e9f4aa"/>
      <stop offset="0.62" stopColor="#c2d873"/>
      <stop offset="0.86" stopColor="#8fae43"/>
      <stop offset="1" stopColor="#5d7826"/>
    </linearGradient>
    <linearGradient id="hl-cap" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.8" y2="0">
      <stop offset="0" stopColor="#181b20"/>
      <stop offset="0.12" stopColor="#4b5058"/>
      <stop offset="0.3" stopColor="#6f767f"/>
      <stop offset="0.52" stopColor="#3a3f46"/>
      <stop offset="0.82" stopColor="#1d2127"/>
      <stop offset="1" stopColor="#0b0e12"/>
    </linearGradient>
    <linearGradient id="hl-blade" gradientUnits="userSpaceOnUse" x1="0.7" y1="12.35" x2="4.1" y2="0">
      <stop offset="0" stopColor="#000000" stopOpacity="0.3"/>
      <stop offset="0.55" stopColor="#ffffff" stopOpacity="0.1"/>
      <stop offset="1" stopColor="#ffffff" stopOpacity="0.5"/>
    </linearGradient>
  </defs>
  <path d="M0.7 0 L4.1 2.9 L4.1 12.1 Q4.1 12.35 3.85 12.35 L0.95 12.35 Q0.7 12.35 0.7 12.1 Z" fill="currentColor"/>
  <path d="M0.7 0 L4.1 2.9 L4.1 12.1 Q4.1 12.35 3.85 12.35 L0.95 12.35 Q0.7 12.35 0.7 12.1 Z" fill="url(#hl-blade)"/>
  <path d="M0.7 0 L4.1 2.9 L4.1 4.3 L0.95 1.6 Z" fill="#ffffff" opacity="0.24"/>
  <rect x="0.5" y="12.35" width="3.8" height="1.95" rx="0.22" fill="url(#hl-cap)"/>
  <path d="M0 14.3 L4.8 14.3 L4.8 22.9 L0 22.9 Z" fill="url(#hl-shell)"/>
  <rect x="0.75" y="14.95" width="3.3" height="7.3" rx="0.24" fill="url(#hl-fluid)" opacity="0.95"/>
  <rect x="0.2" y="14.6" width="0.24" height="7.9" fill="#ffffff" opacity="0.55"/>
  <rect x="4.5" y="14.6" width="0.24" height="7.9" fill="#ffffff" opacity="0.3"/>
  <path d="M0 22.9 L4.8 22.9 L4.8 27.6 L0 27.6 Z" fill="url(#hl-cap)"/>
  <rect x="0" y="22.9" width="4.8" height="0.3" fill="#090b0f" opacity="0.6"/>
      </>
    ),
  },
  eraser: {
    box: "0 0 8.6 26",
    w: 8.6,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="er-rubber" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="8.6" y2="0">
      <stop offset="0" stopColor="#b9bdc3"/>
      <stop offset="0.06" stopColor="#e4e6ea"/>
      <stop offset="0.22" stopColor="#fbfcfd"/>
      <stop offset="0.52" stopColor="#f1f2f5"/>
      <stop offset="0.8" stopColor="#ccd0d6"/>
      <stop offset="0.94" stopColor="#a9aeb6"/>
      <stop offset="1" stopColor="#82878f"/>
    </linearGradient>
    <linearGradient id="er-sleeve" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="8.6" y2="0">
      <stop offset="0" stopColor="#1a4172"/>
      <stop offset="0.08" stopColor="#3c74b8"/>
      <stop offset="0.26" stopColor="#7aa9e2"/>
      <stop offset="0.42" stopColor="#4f89cd"/>
      <stop offset="0.72" stopColor="#2b5c9e"/>
      <stop offset="0.92" stopColor="#1b4076"/>
      <stop offset="1" stopColor="#0d2544"/>
    </linearGradient>
  </defs>
  <path d="M2.1 0 L6.5 0 Q8.6 0 8.6 2.1 L8.6 27.6 L0 27.6 L0 2.1 Q0 0 2.1 0 Z" fill="url(#er-rubber)"/>
  <rect x="0" y="18.2" width="8.6" height="4.2" fill="url(#er-sleeve)"/>
  <rect x="0" y="18.2" width="8.6" height="0.28" fill="#ffffff" opacity="0.35"/>
  <rect x="0" y="22.12" width="8.6" height="0.28" fill="#061525" opacity="0.45"/>
      </>
    ),
  },
  lasso: {
    box: "0 0 12 26",
    w: 12.0,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="ls-cord" gradientUnits="userSpaceOnUse" x1="0.5" y1="0" x2="11.5" y2="26">
      <stop offset="0" stopColor="#ffffff"/>
      <stop offset="0.22" stopColor="#eceef1"/>
      <stop offset="0.48" stopColor="#c2c7cd"/>
      <stop offset="0.72" stopColor="#98a0a8"/>
      <stop offset="1" stopColor="#ccd1d7"/>
    </linearGradient>
    <linearGradient id="ls-knot" gradientUnits="userSpaceOnUse" x1="4.9" y1="13.6" x2="7.5" y2="16.6">
      <stop offset="0" stopColor="#f4f5f7"/>
      <stop offset="0.45" stopColor="#d3d7dc"/>
      <stop offset="1" stopColor="#868d95"/>
    </linearGradient>
  </defs>
  <ellipse cx="6" cy="7.65" rx="5.05" ry="6.7" stroke="url(#ls-cord)" strokeWidth="1.9"/>
  <ellipse cx="6" cy="7.65" rx="4.8" ry="6.45" stroke="#ffffff" strokeWidth="0.3" opacity="0.42"
           strokeDasharray="0.36 1.16"/>
  <path d="M5.55 15.7 C5.2 19.5 4.7 24 4.6 27.6" stroke="url(#ls-cord)" strokeWidth="1.8"/>
  <path d="M6.45 15.7 C6.8 19.5 7.3 24 7.4 27.6" stroke="url(#ls-cord)" strokeWidth="1.8"/>
  <path d="M5.3 13.7 L6.75 15.9" stroke="url(#ls-knot)" strokeWidth="1.6" strokeLinecap="round"/>
  <path d="M6.7 13.7 L5.25 15.9" stroke="url(#ls-knot)" strokeWidth="1.6" strokeLinecap="round"/>
      </>
    ),
  },
  ruler: {
    box: "0 0 5 26",
    w: 5.0,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="ru-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="5" y2="0">
      <stop offset="0" stopColor="#bfc3ca"/>
      <stop offset="0.08" stopColor="#eef0f4"/>
      <stop offset="0.26" stopColor="#fdfeff"/>
      <stop offset="0.6" stopColor="#f0f2f6"/>
      <stop offset="0.86" stopColor="#d8dce3"/>
      <stop offset="1" stopColor="#a2a7af"/>
    </linearGradient>
  </defs>
  <path d="M0 -8 L5 -8 L5 27.6 L0 27.6 Z" fill="url(#ru-body)"/>
  <g stroke="#585d66" strokeWidth="0.42" strokeLinecap="butt"><path d="M0 -8.00 h1.85"/><path d="M0 -6.40 h1.0"/><path d="M0 -4.80 h1.0"/><path d="M0 -3.20 h1.0"/><path d="M0 -1.60 h1.0"/><path d="M0 -0.00 h1.85"/><path d="M0 1.60 h1.0"/><path d="M0 3.20 h1.0"/><path d="M0 4.80 h1.0"/><path d="M0 6.40 h1.0"/><path d="M0 8.00 h1.85"/><path d="M0 9.60 h1.0"/><path d="M0 11.20 h1.0"/><path d="M0 12.80 h1.0"/><path d="M0 14.40 h1.0"/><path d="M0 16.00 h1.85"/><path d="M0 17.60 h1.0"/><path d="M0 19.20 h1.0"/><path d="M0 20.80 h1.0"/><path d="M0 22.40 h1.0"/><path d="M0 24.00 h1.85"/><path d="M0 25.60 h1.0"/><path d="M0 27.20 h1.0"/></g>
  <rect x="4.66" y="-8" width="0.34" height="35.6" fill="#ffffff" opacity="0.45"/>
      </>
    ),
  },
  pencil: {
    box: "0 0 4.4 26",
    w: 4.4,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="pc-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.4" y2="0">
      <stop offset="0" stopColor="#87410e"/>
      <stop offset="0.07" stopColor="#c9741f"/>
      <stop offset="0.2" stopColor="#e79b3c"/>
      <stop offset="0.32" stopColor="#f8c877"/>
      <stop offset="0.44" stopColor="#eda844"/>
      <stop offset="0.63" stopColor="#c47a26"/>
      <stop offset="0.84" stopColor="#87470b"/>
      <stop offset="1" stopColor="#552b05"/>
    </linearGradient>
    <linearGradient id="pc-wood" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.4" y2="0">
      <stop offset="0" stopColor="#946e3d"/>
      <stop offset="0.14" stopColor="#d8b98c"/>
      <stop offset="0.34" stopColor="#f3e0c3"/>
      <stop offset="0.6" stopColor="#d3b287"/>
      <stop offset="0.86" stopColor="#a8825a"/>
      <stop offset="1" stopColor="#664526"/>
    </linearGradient>
    <linearGradient id="pc-graphite" gradientUnits="userSpaceOnUse" x1="1.4" y1="8.2" x2="3" y2="0">
      <stop offset="0" stopColor="#000000" stopOpacity="0.35"/>
      <stop offset="0.6" stopColor="#ffffff" stopOpacity="0.05"/>
      <stop offset="1" stopColor="#ffffff" stopOpacity="0.36"/>
    </linearGradient>
  </defs>
  <path d="M1.4 8.2 L3 8.2 L2.45 0 L1.95 0 Z" fill="currentColor"/>
  <path d="M1.4 8.2 L3 8.2 L2.45 0 L1.95 0 Z" fill="url(#pc-graphite)"/>
  <path d="M0 15.2 L4.4 15.2 L3 8.2 L1.4 8.2 Z" fill="url(#pc-wood)"/>
  <path d="M0 15.2 L1.1 14.9 L2.2 15.2 L3.3 14.9 L4.4 15.2 L4.4 27.6 L0 27.6 Z" fill="url(#pc-body)"/>
  <rect x="0.85" y="15.6" width="0.12" height="12" fill="#ffe3ae" opacity="0.26"/>
  <rect x="1.75" y="15.6" width="0.16" height="12" fill="#ffffff" opacity="0.15"/>
  <rect x="2.95" y="15.6" width="0.12" height="12" fill="#4d2604" opacity="0.26"/>
      </>
    ),
  },
};

/** How long a tool is drawn standing in the bar, in CSS pixels. Longer than the
 *  bar is tall: the bar crops it, which is what makes the row read as a tray. */
export const TRAY_LENGTH = 60;
/** How long the armed tool is drawn where it stands out of the bar. */
export const RISEN_LENGTH = 76;

/** How wide a tool stands in the tray. Read from the drawing's own viewBox, so
 *  a re-cut drawing with a bigger tip or a slimmer body sizes itself. */
export function toolSlotWidth(name: ToolName) {
  const art = ART[name];
  return (TRAY_LENGTH * art.w) / art.h;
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
  const length = tray ? TRAY_LENGTH : size;
  const width = (length * art.w) / art.h;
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
          tray
            ? { position: "absolute", top: 0, left: "50%", transform: "translateX(-50%)", display: "block" }
            : { display: "block" }
        }
      >
        {art.body}
      </svg>
    </span>
  );
}
