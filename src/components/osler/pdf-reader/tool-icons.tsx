"use client";

import type { ReactNode } from "react";

/**
 * The artwork for one tool in the mark-up bar.
 *
 * This file is the only place the drawings live. Every slot in the bar is a
 * fixed square box, and the artwork inside it is scaled to fit, so swapping the
 * set — for traced images, a commissioned set, anything — touches this file and
 * nothing else. The bar's geometry does not depend on what is drawn here.
 *
 * The current drawings are placeholders: our own vector sketches of a nib, a
 * technical pen, a chisel marker, a rubber eraser, a lasso, a ruler and a
 * pencil. They will be replaced wholesale.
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

const ART: Record<ToolName, ReactNode> = {
  pen: (
    <svg viewBox="0 0 28 52" className="osler-tool-art" width="100%" height="100%" preserveAspectRatio="xMidYMid meet">
<ellipse cx="14" cy="49.2" rx="5.8" ry="1.3" fill="#0b0f14" opacity="0.5" filter="url(#soft)"/>
<path d="M10.4 29.4 L17.6 29.4 L17.4 43.6 C17.4 45.3 16 46.4 14 46.4 C12 46.4 10.6 45.3 10.6 43.6 Z" fill="url(#blackBody)"/>
<rect x="9.8" y="26.6" width="8.4" height="3.4" rx="1.1" fill="url(#metDark)"/>
<rect x="10.9" y="30.6" width="1.5" height="12" rx=".75" fill="#ffffff" opacity=".28"/>
<path d="M14 2.2 C15.5 10 17.1 20.4 17.8 27.2 L10.2 27.2 C10.9 20.4 12.5 10 14 2.2 Z" fill="url(#ink)"/>
<path d="M13.3 4.8 C12.5 12.4 11.6 20.4 11.2 26.8 L10.5 26.8 C11 20.4 11.9 12.4 12.7 4.8 Z" fill="#ffffff" opacity=".5"/>
<path d="M15.3 5.2 C16.1 12.6 17 20.6 17.4 26.8 L17.7 26.8 C17.2 20.6 16.3 12.6 15.5 5.2 Z" fill="#000000" opacity=".3"/>
<path d="M14 4.4 L14 25.6" stroke="#0d1116" strokeWidth=".9" opacity=".7"/>
<circle cx="14" cy="13.4" r="1.5" fill="#0d1116" opacity=".7"/>
<circle cx="13.6" cy="12.9" r=".5" fill="#ffffff" opacity=".35"/>
</svg>
  ),
  // The chisel has to be unmistakable next to the round pen at 26px: a short,
  // wide body and a flat blade held at an angle, not another slim nib.
  chisel: (
    <svg viewBox="0 0 28 52" className="osler-tool-art" width="100%" height="100%" preserveAspectRatio="xMidYMid meet">
<ellipse cx="14" cy="49" rx="7" ry="1.5" fill="#0b0f14" opacity="0.5" filter="url(#soft)"/>
<path d="M8.6 22.6 L19.4 22.6 L18.8 43.4 C18.8 45.4 16.8 46.6 14 46.6 C11.2 46.6 9.2 45.4 9.2 43.4 Z" fill="url(#inkBody)"/>
<rect x="8.4" y="20.4" width="11.2" height="3.2" rx="1" fill="url(#metDark)"/>
<rect x="9.6" y="24" width="1.6" height="16" rx=".8" fill="#ffffff" opacity=".26"/>
<path d="M6.6 5.4 L21.4 11.2 L21.4 20.2 L6.6 20.2 Z" fill="url(#ink)"/>
<path d="M6.6 5.4 L21.4 11.2 L21.4 13.2 L6.6 7.6 Z" fill="#ffffff" opacity=".45"/>
<path d="M6.6 20.2 L21.4 20.2 L21.4 22.4 L6.6 22.4 Z" fill="url(#metDark)"/>
<path d="M21.4 11.2 L21.4 20.2 L18.9 20.2 L18.9 12.2 Z" fill="#000000" opacity=".28"/>
</svg>
  ),
  mono: (
    <svg viewBox="0 0 28 52" className="osler-tool-art" width="100%" height="100%" preserveAspectRatio="xMidYMid meet">
<ellipse cx="14" cy="49.2" rx="5.4" ry="1.2" fill="#0b0f14" opacity="0.5" filter="url(#soft)"/>
<path d="M13.7 2.8 L14.3 2.8 L14.3 10.6 L13.7 10.6 Z" fill="url(#ink)"/>
<path d="M13.7 2.8 L14 2.8 L14 10.6 L13.7 10.6 Z" fill="#ffffff" opacity=".45"/>
<rect x="12.5" y="10.4" width="3" height="3.6" rx=".8" fill="url(#metDark)"/>
<path d="M11.2 13.8 L16.8 13.8 L16.4 44.2 C16.4 45.7 15.4 46.5 14 46.5 C12.6 46.5 11.6 45.7 11.6 44.2 Z" fill="url(#blackBody)"/>
<rect x="11.3" y="16.2" width="5.4" height="2.8" rx=".4" fill="url(#inkBody)"/>
<rect x="12.2" y="20" width="1.2" height="23.4" rx=".6" fill="#ffffff" opacity=".3"/>
<rect x="15.4" y="20" width=".8" height="23.4" fill="#000000" opacity=".3"/>
</svg>
  ),
  marker: (
    <svg viewBox="0 0 28 52" className="osler-tool-art" width="100%" height="100%" preserveAspectRatio="xMidYMid meet">
<ellipse cx="14" cy="49.2" rx="6.2" ry="1.4" fill="#0b0f14" opacity="0.5" filter="url(#soft)"/>
<path d="M9.8 4.4 L18.2 4.4 L17.1 13.4 L10.9 13.4 Z" fill="url(#blackBody)"/>
<path d="M10.9 4.4 L17.1 4.4 L16.5 7.4 L11.5 7.4 Z" fill="url(#ink)"/>
<path d="M10.9 4.4 L17.1 4.4 L16.9 5.6 L11.1 5.6 Z" fill="#ffffff" opacity=".3"/>
<path d="M10.7 13.2 L17.3 13.2 L17 43.8 C17 45.5 15.8 46.5 14 46.5 C12.2 46.5 11 45.5 11 43.8 Z" fill="url(#inkBody)"/>
<path d="M10.7 13.2 L17.3 13.2 L17.2 16.4 L10.8 16.4 Z" fill="#000000" opacity=".18"/>
<rect x="11.8" y="14.4" width="1.7" height="27" rx=".85" fill="#ffffff" opacity=".5"/>
<rect x="15.6" y="14.4" width="1" height="27" fill="#000000" opacity=".22"/>
<path d="M11.2 42.4 L16.8 42.4 L16.7 44.4 C16.7 45.6 15.6 46.5 14 46.5 C12.4 46.5 11.3 45.6 11.3 44.4 Z" fill="#20252c"/>
</svg>
  ),
  eraser: (
    <svg viewBox="0 0 28 52" className="osler-tool-art" width="100%" height="100%" preserveAspectRatio="xMidYMid meet">
<ellipse cx="14" cy="48.8" rx="6.4" ry="1.5" fill="#0b0f14" opacity="0.5" filter="url(#soft)"/>
<g transform="rotate(-7 14 27)">
  <rect x="9.2" y="11.4" width="9.6" height="33" rx="4.4" fill="url(#rubber)"/>
  <rect x="9.2" y="18.4" width="9.6" height="8.8" fill="url(#sleeve)"/>
  <rect x="9.2" y="18.4" width="9.6" height=".8" fill="#6f7781" opacity=".45"/>
  <rect x="9.2" y="26.4" width="9.6" height=".8" fill="#6f7781" opacity=".45"/>
  <rect x="10.7" y="12.4" width="1.9" height="31" rx=".95" fill="#ffffff" opacity=".5"/>
  <rect x="16.4" y="12.4" width="1.1" height="31" rx=".55" fill="#6f7781" opacity=".3"/>
</g>
</svg>
  ),
  lasso: (
    <svg viewBox="0 0 28 52" className="osler-tool-art" width="100%" height="100%" preserveAspectRatio="xMidYMid meet">
<path d="M14 8.4 c6.4 0 9.6 5.2 9.6 11.6 s-4.3 12.4 -9.6 12.4 -9.6 -5.9 -9.6 -12.4 3.2 -11.6 9.6 -11.6 Z"
      fill="none" stroke="currentColor" strokeWidth="1.7" strokeDasharray="3.2 2.2"/>
<path d="M14 32.4 c0 7.4 -5.2 7.4 -5.2 12.2" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/>
</svg>
  ),
  ruler: (
    <svg viewBox="0 0 28 52" className="osler-tool-art" width="100%" height="100%" preserveAspectRatio="xMidYMid meet">
<rect x="10.5" y="4.2" width="7" height="42.8" rx="1.1" fill="#e9eef4" fillOpacity=".62" stroke="#ffffff" strokeOpacity=".9" strokeWidth=".7"/>
<rect x="11.2" y="5.2" width=".9" height="40.6" fill="#ffffff" opacity=".95"/>
<rect x="16.3" y="5.2" width=".7" height="40.6" fill="#ffffff" opacity=".45"/>
<g stroke="#4c545f" strokeWidth=".6" opacity=".8"><path d="M10.5 8.0 h3.6"/><path d="M10.5 10.6 h2.1"/><path d="M10.5 13.2 h2.1"/><path d="M10.5 15.8 h2.1"/><path d="M10.5 18.4 h3.6"/><path d="M10.5 21.0 h2.1"/><path d="M10.5 23.6 h2.1"/><path d="M10.5 26.2 h2.1"/><path d="M10.5 28.8 h3.6"/><path d="M10.5 31.4 h2.1"/><path d="M10.5 34.0 h2.1"/><path d="M10.5 36.6 h2.1"/><path d="M10.5 39.2 h3.6"/><path d="M10.5 41.8 h2.1"/><path d="M10.5 44.4 h2.1"/></g>
</svg>
  ),
  pencil: (
    <svg viewBox="0 0 28 52" className="osler-tool-art" width="100%" height="100%" preserveAspectRatio="xMidYMid meet">
<ellipse cx="14" cy="49" rx="6.2" ry="1.4" fill="#0b0f14" opacity="0.5" filter="url(#soft)"/>
<path d="M14 3.2 L17.7 12.4 L10.3 12.4 Z" fill="#f6dcb8"/>
<path d="M14 3.2 L15.2 6.6 L12.8 6.6 Z" fill="#2b3138"/>
<rect x="9.7" y="11.8" width="8.6" height="27.4" rx="1.1" fill="url(#wood)"/>
<path d="M12.4 12.4 v26.4" stroke="#8a5a22" strokeWidth=".7" opacity=".45"/>
<path d="M15.7 12.4 v26.4" stroke="#8a5a22" strokeWidth=".7" opacity=".45"/>
<rect x="11.1" y="12.6" width="1.2" height="26" fill="#ffffff" opacity=".45"/>
<rect x="9.7" y="39" width="8.6" height="3.2" fill="url(#metDark)"/>
<rect x="9.7" y="42" width="8.6" height="5.2" rx="2.4" fill="#f0a6a0"/>
<rect x="10.6" y="42.8" width="1.5" height="3.6" rx=".75" fill="#ffffff" opacity=".45"/>
</svg>
  ),
};

export function ToolArt({ name, size = 26 }: { name: ToolName; size?: number }) {
  return (
    <span
      className="osler-tool-slot"
      aria-hidden
      style={{ width: size, height: size }}
    >
      {ART[name]}
    </span>
  );
}

/** The shared gradients the drawings reference. Mounted once per bar. */
export function ToolArtDefs() {
  return (
    <svg width="0" height="0" aria-hidden style={{ position: "absolute" }}>
<defs>
  <linearGradient id="met" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stopColor="#59606b"/><stop offset=".14" stopColor="#c6cdd7"/>
    <stop offset=".32" stopColor="#fbfcfd"/><stop offset=".58" stopColor="#c2c9d3"/>
    <stop offset=".84" stopColor="#7b838f"/><stop offset="1" stopColor="#474e58"/>
  </linearGradient>
  <linearGradient id="metDark" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stopColor="#343b44"/><stop offset=".28" stopColor="#9aa2ad"/>
    <stop offset=".55" stopColor="#c8cfd8"/><stop offset="1" stopColor="#2f353d"/>
  </linearGradient>
  <linearGradient id="whiteBody" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stopColor="#b3bbc6"/><stop offset=".2" stopColor="#ffffff"/>
    <stop offset=".6" stopColor="#e9edf2"/><stop offset="1" stopColor="#98a0ab"/>
  </linearGradient>
  <linearGradient id="ink" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stopColor="var(--osler-ink-dark, #204ba1)"/><stop offset=".3" stopColor="var(--osler-ink-light, #86abf5)"/>
    <stop offset=".66" stopColor="var(--osler-ink, #2f6fed)"/><stop offset="1" stopColor="var(--osler-ink-dark, #204ba1)"/>
  </linearGradient>
  <linearGradient id="inkBody" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stopColor="var(--osler-ink-dark, #1a3c80)"/><stop offset=".28" stopColor="var(--osler-ink-light, #7fa7f6)"/>
    <stop offset=".7" stopColor="var(--osler-ink, #2f6fed)"/><stop offset="1" stopColor="var(--osler-ink-dark, #183a7b)"/>
  </linearGradient>
  <linearGradient id="wood" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stopColor="#a8722f"/><stop offset=".24" stopColor="#f6d8a8"/>
    <stop offset=".58" stopColor="#e0b071"/><stop offset="1" stopColor="#94601f"/>
  </linearGradient>
  <linearGradient id="glass" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stopColor="#ffffff" stopOpacity=".30"/><stop offset=".26" stopColor="#ffffff" stopOpacity=".85"/>
    <stop offset=".62" stopColor="#ffffff" stopOpacity=".42"/><stop offset="1" stopColor="#ffffff" stopOpacity=".22"/>
  </linearGradient>
  <linearGradient id="blackBody" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stopColor="#1b1f25"/><stop offset=".22" stopColor="#5c636e"/>
    <stop offset=".4" stopColor="#8b929c"/><stop offset=".7" stopColor="#33383f"/><stop offset="1" stopColor="#15181d"/>
  </linearGradient>
  <linearGradient id="rubber" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stopColor="#b9c0ca"/><stop offset=".2" stopColor="#fdfefe"/>
    <stop offset=".62" stopColor="#e6eaef"/><stop offset="1" stopColor="#aeb6c0"/>
  </linearGradient>
  <linearGradient id="sleeve" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stopColor="#7c848f"/><stop offset=".24" stopColor="#d6dbe2"/>
    <stop offset=".66" stopColor="#b6bdc6"/><stop offset="1" stopColor="#737b86"/>
  </linearGradient>
  <filter id="soft" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation=".9"/></filter>
</defs>
    </svg>
  );
}
