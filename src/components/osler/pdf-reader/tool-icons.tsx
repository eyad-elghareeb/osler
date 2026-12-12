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
    box: "0 0 4.6 26",
    w: 4.6,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="rp-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.6" y2="0">
      <stop offset="0" stopColor="#2d5887"/>
      <stop offset="0.07" stopColor="#5b8abf"/>
      <stop offset="0.17" stopColor="#96bfe7"/>
      <stop offset="0.3" stopColor="#d9eafc"/>
      <stop offset="0.42" stopColor="#a9c9e9"/>
      <stop offset="0.6" stopColor="#5c88b7"/>
      <stop offset="0.82" stopColor="#2c5282"/>
      <stop offset="1" stopColor="#12304e"/>
    </linearGradient>
    <linearGradient id="rp-metal" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.6" y2="0">
      <stop offset="0" stopColor="#8f9aa7"/>
      <stop offset="0.2" stopColor="#eef3f8"/>
      <stop offset="0.45" stopColor="#fbfdff"/>
      <stop offset="0.75" stopColor="#aab5c1"/>
      <stop offset="1" stopColor="#6a7683"/>
    </linearGradient>
    <linearGradient id="rp-nib" gradientUnits="userSpaceOnUse" x1="1" y1="0" x2="3.6" y2="0">
      <stop offset="0" stopColor="#ffffff" stopOpacity="0.5"/>
      <stop offset="0.42" stopColor="#ffffff" stopOpacity="0.14"/>
      <stop offset="1" stopColor="#000000" stopOpacity="0.26"/>
    </linearGradient>
  </defs>
  <path d="M1 5.7 L3.6 5.7 L2.85 1.42 Q2.85 0 2.3 0 Q1.75 0 1.75 1.42 Z" fill="currentColor"/>
  <path d="M1 5.7 L3.6 5.7 L2.85 1.42 Q2.85 0 2.3 0 Q1.75 0 1.75 1.42 Z" fill="url(#rp-nib)"/>
  <path d="M1 5.55 L3.6 5.55 L4.6 10.3 L0 10.3 Z" fill="url(#rp-body)"/>
  <path d="M0 10.1 L4.6 10.1 L4.6 27.6 L0 27.6 Z" fill="url(#rp-body)"/>
  <rect x="0.7" y="10.7" width="0.1" height="11.2" fill="#ffffff" opacity="0.16"/>
  <rect x="1.85" y="10.7" width="0.14" height="11.2" fill="#ffffff" opacity="0.22"/>
  <rect x="3.2" y="10.7" width="0.1" height="11.2" fill="#ffffff" opacity="0.09"/>
  <rect x="1" y="5.45" width="2.6" height="0.34" fill="url(#rp-metal)" opacity="0.9"/>
  <rect x="0" y="10.05" width="4.6" height="0.34" fill="url(#rp-metal)" opacity="0.9"/>
  <rect x="0" y="22.2" width="4.6" height="0.4" fill="url(#rp-metal)" opacity="0.85"/>
      </>
    ),
  },
  chisel: {
    box: "0 0 4.6 26",
    w: 4.6,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="cp-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.6" y2="0">
      <stop offset="0" stopColor="#553213"/>
      <stop offset="0.07" stopColor="#8d5c26"/>
      <stop offset="0.18" stopColor="#c99a5e"/>
      <stop offset="0.31" stopColor="#f7e4c6"/>
      <stop offset="0.43" stopColor="#d2a768"/>
      <stop offset="0.62" stopColor="#96622c"/>
      <stop offset="0.83" stopColor="#5a3516"/>
      <stop offset="1" stopColor="#351d08"/>
    </linearGradient>
    <linearGradient id="cp-collar" gradientUnits="userSpaceOnUse" x1="0.9" y1="0" x2="3.8" y2="0">
      <stop offset="0" stopColor="#20150a"/>
      <stop offset="0.25" stopColor="#6d5335"/>
      <stop offset="0.55" stopColor="#33220f"/>
      <stop offset="1" stopColor="#120b04"/>
    </linearGradient>
    <linearGradient id="cp-blade" gradientUnits="userSpaceOnUse" x1="1" y1="4.25" x2="3.7" y2="0">
      <stop offset="0" stopColor="#000000" stopOpacity="0.32"/>
      <stop offset="0.5" stopColor="#ffffff" stopOpacity="0.06"/>
      <stop offset="1" stopColor="#ffffff" stopOpacity="0.5"/>
    </linearGradient>
    <linearGradient id="cp-metal" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.6" y2="0">
      <stop offset="0" stopColor="#83673f"/>
      <stop offset="0.22" stopColor="#f6e6cd"/>
      <stop offset="0.45" stopColor="#fffaf2"/>
      <stop offset="0.76" stopColor="#b39673"/>
      <stop offset="1" stopColor="#5d4830"/>
    </linearGradient>
  </defs>
  <path d="M1 0 L2.1 1.55 L3.7 1.55 L3.7 4.1 Q3.7 4.25 3.55 4.25 L1.15 4.25 Q1 4.25 1 4.1 Z" fill="currentColor"/>
  <path d="M1 0 L2.1 1.55 L3.7 1.55 L3.7 4.1 Q3.7 4.25 3.55 4.25 L1.15 4.25 Q1 4.25 1 4.1 Z" fill="url(#cp-blade)"/>
  <rect x="0.9" y="4.25" width="2.9" height="1.25" fill="url(#cp-collar)"/>
  <path d="M0.9 5.5 L3.8 5.5 L4.6 10.2 L0 10.2 Z" fill="url(#cp-body)"/>
  <path d="M0 10 L4.6 10 L4.6 27.6 L0 27.6 Z" fill="url(#cp-body)"/>
  <rect x="0.7" y="10.6" width="0.1" height="11.2" fill="#ffffff" opacity="0.16"/>
  <rect x="1.85" y="10.6" width="0.14" height="11.2" fill="#ffffff" opacity="0.2"/>
  <rect x="0" y="9.95" width="4.6" height="0.3" fill="url(#cp-metal)" opacity="0.85"/>
  <rect x="0" y="22.2" width="4.6" height="0.4" fill="url(#cp-metal)" opacity="0.85"/>
      </>
    ),
  },
  mono: {
    box: "0 0 4.6 26",
    w: 4.6,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="tp-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.6" y2="0">
      <stop offset="0" stopColor="#191c20"/>
      <stop offset="0.08" stopColor="#3c4148"/>
      <stop offset="0.2" stopColor="#767e88"/>
      <stop offset="0.31" stopColor="#a8b0ba"/>
      <stop offset="0.43" stopColor="#5d646d"/>
      <stop offset="0.64" stopColor="#31353b"/>
      <stop offset="0.85" stopColor="#181b1f"/>
      <stop offset="1" stopColor="#0a0c0e"/>
    </linearGradient>
    <linearGradient id="tp-metal" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.6" y2="0">
      <stop offset="0" stopColor="#8d949d"/>
      <stop offset="0.22" stopColor="#e6eaef"/>
      <stop offset="0.45" stopColor="#fbfcfe"/>
      <stop offset="0.75" stopColor="#a7aeb7"/>
      <stop offset="1" stopColor="#5a616a"/>
    </linearGradient>
    <linearGradient id="tp-collar" gradientUnits="userSpaceOnUse" x1="0.6" y1="0" x2="4" y2="0">
      <stop offset="0" stopColor="#141619"/>
      <stop offset="0.24" stopColor="#4a5058"/>
      <stop offset="0.44" stopColor="#6c747e"/>
      <stop offset="0.72" stopColor="#2a2e33"/>
      <stop offset="1" stopColor="#0b0d10"/>
    </linearGradient>
    <linearGradient id="tp-tip" gradientUnits="userSpaceOnUse" x1="1.55" y1="4.25" x2="3.05" y2="0">
      <stop offset="0" stopColor="#000000" stopOpacity="0.3"/>
      <stop offset="0.55" stopColor="#ffffff" stopOpacity="0.06"/>
      <stop offset="1" stopColor="#ffffff" stopOpacity="0.45"/>
    </linearGradient>
  </defs>
  <path d="M2.08 0 L2.52 0 L3.05 4.25 L1.55 4.25 Z" fill="currentColor"/>
  <path d="M2.08 0 L2.52 0 L3.05 4.25 L1.55 4.25 Z" fill="url(#tp-tip)"/>
  <path d="M1.55 4.25 L3.05 4.25 L3.6 6.2 L1 6.2 Z" fill="url(#tp-metal)"/>
  <rect x="0.6" y="6.2" width="3.4" height="3.7" rx="0.25" fill="url(#tp-collar)"/>
  <rect x="0.6" y="6.85" width="3.4" height="0.26" fill="#080a0c" opacity="0.7"/>
  <rect x="0.6" y="7.65" width="3.4" height="0.26" fill="#080a0c" opacity="0.7"/>
  <rect x="0.6" y="8.45" width="3.4" height="0.26" fill="#080a0c" opacity="0.7"/>
  <path d="M0.6 9.9 L4 9.9 L4.6 11.2 L0 11.2 Z" fill="url(#tp-metal)"/>
  <path d="M0 11.05 L4.6 11.05 L4.6 27.6 L0 27.6 Z" fill="url(#tp-body)"/>
  <rect x="0.75" y="12.6" width="0.11" height="9.3" fill="#ffffff" opacity="0.12"/>
  <rect x="0" y="11.85" width="4.6" height="0.4" fill="url(#tp-metal)"/>
  <rect x="0" y="22.15" width="4.6" height="0.4" fill="url(#tp-metal)"/>
      </>
    ),
  },
  marker: {
    box: "0 0 5 26",
    w: 5.0,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="hl-shell" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="5" y2="0">
      <stop offset="0" stopColor="#a5b491"/>
      <stop offset="0.1" stopColor="#dfe8cd"/>
      <stop offset="0.26" stopColor="#f7fbec"/>
      <stop offset="0.5" stopColor="#e4ecd4"/>
      <stop offset="0.78" stopColor="#bcc9a7"/>
      <stop offset="1" stopColor="#78866a"/>
    </linearGradient>
    <linearGradient id="hl-fluid" gradientUnits="userSpaceOnUse" x1="0.8" y1="0" x2="4.2" y2="0">
      <stop offset="0" stopColor="#9dbb52"/>
      <stop offset="0.14" stopColor="#c8dd7d"/>
      <stop offset="0.34" stopColor="#e9f4aa"/>
      <stop offset="0.62" stopColor="#c2d873"/>
      <stop offset="0.86" stopColor="#8fae43"/>
      <stop offset="1" stopColor="#617c28"/>
    </linearGradient>
    <linearGradient id="hl-cap" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="5" y2="0">
      <stop offset="0" stopColor="#1a1d22"/>
      <stop offset="0.12" stopColor="#4b5058"/>
      <stop offset="0.3" stopColor="#6f767f"/>
      <stop offset="0.52" stopColor="#3a3f46"/>
      <stop offset="0.82" stopColor="#1f2329"/>
      <stop offset="1" stopColor="#0d1014"/>
    </linearGradient>
    <linearGradient id="hl-blade" gradientUnits="userSpaceOnUse" x1="0.85" y1="4.45" x2="4.15" y2="0">
      <stop offset="0" stopColor="#000000" stopOpacity="0.3"/>
      <stop offset="0.55" stopColor="#ffffff" stopOpacity="0.1"/>
      <stop offset="1" stopColor="#ffffff" stopOpacity="0.5"/>
    </linearGradient>
  </defs>
  <path d="M0.85 0 L2.25 1.62 L4.15 1.62 L4.15 4.3 Q4.15 4.45 4 4.45 L1 4.45 Q0.85 4.45 0.85 4.3 Z" fill="currentColor"/>
  <path d="M0.85 0 L2.25 1.62 L4.15 1.62 L4.15 4.3 Q4.15 4.45 4 4.45 L1 4.45 Q0.85 4.45 0.85 4.3 Z" fill="url(#hl-blade)"/>
  <rect x="0.55" y="4.45" width="3.9" height="2.05" rx="0.24" fill="url(#hl-cap)"/>
  <path d="M0 6.5 L5 6.5 L5 20.8 L0 20.8 Z" fill="url(#hl-shell)"/>
  <rect x="0.8" y="7.2" width="3.4" height="12.8" rx="0.26" fill="url(#hl-fluid)" opacity="0.95"/>
  <rect x="0.22" y="6.9" width="0.26" height="13.4" fill="#ffffff" opacity="0.55"/>
  <rect x="4.68" y="6.9" width="0.26" height="13.4" fill="#ffffff" opacity="0.3"/>
  <path d="M0 20.8 L5 20.8 L5 27.6 L0 27.6 Z" fill="url(#hl-cap)"/>
  <rect x="0" y="20.8" width="5" height="0.3" fill="#0a0d11" opacity="0.6"/>
      </>
    ),
  },
  eraser: {
    box: "0 0 9 26",
    w: 9.0,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="er-rubber" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="9" y2="0">
      <stop offset="0" stopColor="#bcc0c6"/>
      <stop offset="0.06" stopColor="#e4e6ea"/>
      <stop offset="0.22" stopColor="#fbfcfd"/>
      <stop offset="0.52" stopColor="#f1f2f5"/>
      <stop offset="0.8" stopColor="#ccd0d6"/>
      <stop offset="0.94" stopColor="#a9aeb6"/>
      <stop offset="1" stopColor="#868b93"/>
    </linearGradient>
    <linearGradient id="er-sleeve" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="9" y2="0">
      <stop offset="0" stopColor="#1b4374"/>
      <stop offset="0.08" stopColor="#3c74b8"/>
      <stop offset="0.26" stopColor="#7aa9e2"/>
      <stop offset="0.42" stopColor="#4f89cd"/>
      <stop offset="0.72" stopColor="#2b5c9e"/>
      <stop offset="0.92" stopColor="#1b4076"/>
      <stop offset="1" stopColor="#0e2746"/>
    </linearGradient>
  </defs>
  <path d="M2.2 0 L6.8 0 Q9 0 9 2.2 L9 27.6 L0 27.6 L0 2.2 Q0 0 2.2 0 Z" fill="url(#er-rubber)"/>
  <rect x="0" y="17.1" width="9" height="4.5" fill="url(#er-sleeve)"/>
  <rect x="0" y="17.1" width="9" height="0.28" fill="#ffffff" opacity="0.35"/>
  <rect x="0" y="21.32" width="9" height="0.28" fill="#071627" opacity="0.45"/>
      </>
    ),
  },
  lasso: {
    box: "0 0 12.6 26",
    w: 12.6,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="ls-cord" gradientUnits="userSpaceOnUse" x1="0.5" y1="0" x2="12" y2="26">
      <stop offset="0" stopColor="#ffffff"/>
      <stop offset="0.22" stopColor="#eceef1"/>
      <stop offset="0.48" stopColor="#c2c7cd"/>
      <stop offset="0.72" stopColor="#98a0a8"/>
      <stop offset="1" stopColor="#ccd1d7"/>
    </linearGradient>
    <linearGradient id="ls-knot" gradientUnits="userSpaceOnUse" x1="4.7" y1="12.8" x2="7.9" y2="16.4">
      <stop offset="0" stopColor="#f4f5f7"/>
      <stop offset="0.45" stopColor="#d3d7dc"/>
      <stop offset="1" stopColor="#868d95"/>
    </linearGradient>
  </defs>
  <ellipse cx="6.3" cy="7.5" rx="5.3" ry="6.5" stroke="url(#ls-cord)" strokeWidth="2"/>
  <ellipse cx="6.3" cy="7.5" rx="5.03" ry="6.23" stroke="#ffffff" strokeWidth="0.32" opacity="0.42"
           strokeDasharray="0.38 1.22"/>
  <path d="M6.1 15 C5.7 19 5.15 24 5.05 27.6" stroke="url(#ls-cord)" strokeWidth="1.85"/>
  <path d="M6.5 15 C6.9 19 7.45 24 7.55 27.6" stroke="url(#ls-cord)" strokeWidth="1.85"/>
  <path d="M5.55 13.9 L7.05 15.8" stroke="url(#ls-knot)" strokeWidth="1.65" strokeLinecap="round"/>
  <path d="M7.05 13.9 L5.55 15.8" stroke="url(#ls-knot)" strokeWidth="1.65" strokeLinecap="round"/>
      </>
    ),
  },
  ruler: {
    box: "0 0 5.2 26",
    w: 5.2,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="ru-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="5.2" y2="0">
      <stop offset="0" stopColor="#bfc3ca"/>
      <stop offset="0.08" stopColor="#eef0f4"/>
      <stop offset="0.26" stopColor="#fdfeff"/>
      <stop offset="0.6" stopColor="#f0f2f6"/>
      <stop offset="0.86" stopColor="#d8dce3"/>
      <stop offset="1" stopColor="#a5aab2"/>
    </linearGradient>
  </defs>
  <path d="M0 -8 L5.2 -8 L5.2 27.6 L0 27.6 Z" fill="url(#ru-body)"/>
  <g stroke="#585d66" strokeWidth="0.44" strokeLinecap="butt"><path d="M0 -8.00 h1.95"/><path d="M0 -6.40 h1.05"/><path d="M0 -4.80 h1.05"/><path d="M0 -3.20 h1.05"/><path d="M0 -1.60 h1.05"/><path d="M0 -0.00 h1.95"/><path d="M0 1.60 h1.05"/><path d="M0 3.20 h1.05"/><path d="M0 4.80 h1.05"/><path d="M0 6.40 h1.05"/><path d="M0 8.00 h1.95"/><path d="M0 9.60 h1.05"/><path d="M0 11.20 h1.05"/><path d="M0 12.80 h1.05"/><path d="M0 14.40 h1.05"/><path d="M0 16.00 h1.95"/><path d="M0 17.60 h1.05"/><path d="M0 19.20 h1.05"/><path d="M0 20.80 h1.05"/><path d="M0 22.40 h1.05"/><path d="M0 24.00 h1.95"/><path d="M0 25.60 h1.05"/><path d="M0 27.20 h1.05"/></g>
  <rect x="4.86" y="-8" width="0.34" height="35.6" fill="#ffffff" opacity="0.45"/>
      </>
    ),
  },
  pencil: {
    box: "0 0 4.6 26",
    w: 4.6,
    h: 26.0,
    body: (
      <>
<defs>
    <linearGradient id="pc-body" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.6" y2="0">
      <stop offset="0" stopColor="#8a4410"/>
      <stop offset="0.07" stopColor="#c9741f"/>
      <stop offset="0.2" stopColor="#e79b3c"/>
      <stop offset="0.32" stopColor="#f8c877"/>
      <stop offset="0.44" stopColor="#eda844"/>
      <stop offset="0.63" stopColor="#c47a26"/>
      <stop offset="0.84" stopColor="#8a4a0c"/>
      <stop offset="1" stopColor="#592d05"/>
    </linearGradient>
    <linearGradient id="pc-wood" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="4.6" y2="0">
      <stop offset="0" stopColor="#96703f"/>
      <stop offset="0.14" stopColor="#d8b98c"/>
      <stop offset="0.34" stopColor="#f3e0c3"/>
      <stop offset="0.6" stopColor="#d3b287"/>
      <stop offset="0.86" stopColor="#a8825a"/>
      <stop offset="1" stopColor="#6a4928"/>
    </linearGradient>
    <linearGradient id="pc-graphite" gradientUnits="userSpaceOnUse" x1="1.6" y1="4.1" x2="3" y2="0">
      <stop offset="0" stopColor="#000000" stopOpacity="0.35"/>
      <stop offset="0.6" stopColor="#ffffff" stopOpacity="0.05"/>
      <stop offset="1" stopColor="#ffffff" stopOpacity="0.36"/>
    </linearGradient>
  </defs>
  <path d="M1.6 4.1 L3 4.1 L2.55 0 L2.05 0 Z" fill="currentColor"/>
  <path d="M1.6 4.1 L3 4.1 L2.55 0 L2.05 0 Z" fill="url(#pc-graphite)"/>
  <path d="M0 10.2 L4.6 10.2 L3 4.1 L1.6 4.1 Z" fill="url(#pc-wood)"/>
  <path d="M0 10.2 L1.15 9.9 L2.3 10.2 L3.45 9.9 L4.6 10.2 L4.6 27.6 L0 27.6 Z" fill="url(#pc-body)"/>
  <rect x="0.9" y="10.6" width="0.12" height="17" fill="#ffe3ae" opacity="0.26"/>
  <rect x="1.85" y="10.6" width="0.16" height="17" fill="#ffffff" opacity="0.15"/>
  <rect x="3.1" y="10.6" width="0.12" height="17" fill="#4d2604" opacity="0.26"/>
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
