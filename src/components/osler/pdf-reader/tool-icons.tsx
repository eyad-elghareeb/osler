"use client";

import type { ReactNode } from "react";

/**
 * The PDF reader's icon set, drawn from scratch for this surface —
 * filled and coloured, at Eyad's direction: no monochrome outlines.
 *
 * One grid (24), one optical box (roughly 3..21), chunky silhouettes
 * that survive 20px, and two tones per drawing: a saturated body in
 * Osler's own ink palette (the bar colours — blue, violet, coral,
 * amber, green, teal) plus a white or amber detail cut into it, so
 * every tool is recognisable by shape AND colour before it is read.
 * The pen family wears the ink it will lay down (`--osler-ink`, set
 * by the bar per tool and per extra-pen preset), so a coral preset
 * is a coral pen, not a grey pen with a dot. A hairline edge in
 * `currentColor` at low opacity keeps a near-black ink body legible
 * on the dark popover and a pale custom colour legible on the light
 * one; the white details read in both themes because they sit on
 * saturated fills, never on the surface. Directional drawings
 * (undo, back, external) mirror in RTL via `.rtl-flip-x`.
 *
 * This file is the one deliberate exception to the lucide-only rule:
 * the reader's tools are product drawings (a chisel nib, a lasso, a
 * smart-inking sparkle), not generic UI glyphs.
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

export type ReaderIconName =
  | ToolName
  | "smart"
  | "smart-shapes"
  | "palette"
  | "add-pen"
  | "undo"
  | "plus"
  | "minus"
  | "more"
  | "check"
  | "marks"
  | "outline"
  | "pages"
  | "search"
  | "fit"
  | "close"
  | "back"
  | "download"
  | "external"
  | "chevron-up"
  | "chevron-down"
  | "minimise"
  | "expand"
  | "clear-page"
  | "input-pencil"
  | "input-touch"
  | "grip"
  | "smart-shapes";

const INK = "var(--osler-ink, #2f6fed)";
/** Ink lifted toward white so a near-black pen keeps its body on the
 *  dark popover; saturated inks stay themselves, just a step lighter. */
const INK_LIFT = "color-mix(in srgb, var(--osler-ink, #2f6fed) 78%, #ffffff)";
const BLUE = "#2f6fed";
const VIOLET = "#8b5cf6";
const CORAL = "#e2564b";
const AMBER = "#f2b01e";
const GREEN = "#1f9d55";
const TEAL = "#0e9bb5";
const PINK = "#f28bb4";
const SKIN = "#f0a04b";
const WOOD = "#f3d2a7";
const GRAPHITE = "#3a4150";
const PAPER = "#fff7e8";

/** Hairline definition so any ink colour keeps its silhouette. */
const EDGE = {
  stroke: "currentColor",
  strokeOpacity: 0.18,
  strokeWidth: 0.7,
  strokeLinejoin: "round",
} as const;

/** Smart inking: the pen, plus the sparkle that straightens what it draws. */
const SMART_ART: ReactNode = (
  <>
    <>
      <path d="M12.8 9.2l3.8 3.8-7.4 6.2-3.4-3.4z" fill={BLUE} {...EDGE} />
      <path d="M5.8 15.8l3.4 3.4-5.4 1.8z" fill={AMBER} {...EDGE} />
      <path d="M17.6 2.8l1.5 3.9 3.9 1.5-3.9 1.5-1.5 3.9-1.5-3.9-3.9-1.5 3.9-1.5z" fill={VIOLET} {...EDGE} />
      <path d="M20.9 13.6l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" fill={CORAL} />
    </>
  </>
);

const ART: Record<ReaderIconName, ReactNode> = {
  // Round pen: ink body, amber nib, the line it just laid.
  pen: (
    <>
      <path d="M14.2 2.8l7 7-10.4 8.8-5-5z" fill={INK_LIFT} {...EDGE} />
      <path d="M12.6 4.4l7 7-1.9 1.6-7-7z" fill="#ffffff" opacity="0.85" />
      <path d="M5.8 13.6l5 5-6.9 2.2z" fill={AMBER} {...EDGE} />
      <rect x="3.2" y="20.5" width="9.5" height="2" rx="1" fill={INK} />
    </>
  ),
  // Chisel: the same pen grown wider, ending in a flat amber edge —
  // the flat is the whole point of the tool, so it is the widest
  // part of the drawing.
  chisel: (
    <>
      <path d="M13.4 2.6l7.8 7.8-9 7.6-6.2-6.2z" fill={INK_LIFT} {...EDGE} />
      <path d="M11.8 4.2l7.8 7.8-1.8 1.5-7.8-7.8z" fill="#ffffff" opacity="0.85" />
      <path d="M6 11.8l6.2 6.2-3.6 3.1-5.6-5.6z" fill={AMBER} {...EDGE} />
      <rect x="3" y="20.4" width="11.5" height="2.2" rx="1.1" fill={INK} opacity="0.85" />
    </>
  ),
  // Mono: slim body, a fountain nib with its slit and breather hole.
  mono: (
    <>
      <path d="M15 2.8l6.2 6.2-9.9 9.1-4.4-4.4z" fill={INK_LIFT} {...EDGE} />
      <path d="M6.9 13.7l4.4 4.4-7.2 2.9c.7-2.9 1.7-5.3 2.8-7.3z" fill={AMBER} {...EDGE} />
      <path d="M5.6 18.6l3.2-3.2" stroke="#ffffff" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="9.6" cy="14.6" r="1" fill="#ffffff" />
    </>
  ),
  // Pencil: amber barrel, pink eraser, wood and graphite point —
  // the one pen whose colour is its identity, not its ink.
  pencil: (
    <>
      <path d="M14.7 5l4 4-7.8 7.8-4-4z" fill={AMBER} {...EDGE} />
      <path d="M14.7 5l1.7-1.7 4 4-1.7 1.7z" fill="#ffffff" />
      <path d="M16.4 3.3L18 1.7a1.9 1.9 0 0 1 2.7 0l.6.6a1.9 1.9 0 0 1 0 2.7L19.7 6.6z" fill={PINK} {...EDGE} />
      <path d="M6.9 12.8l4 4-6.3 3.2z" fill={WOOD} {...EDGE} />
      <path d="M6.4 16.1l1.7 1.7-3.3 1.7z" fill={GRAPHITE} />
    </>
  ),
  // Highlighter: the chunkiest body in the bar, a flat translucent
  // tip, and the wide pale band it leaves behind.
  marker: (
    <>
      <path d="M13 3l7.8 7.8-6.8 6.8-7.8-7.8z" fill={INK} {...EDGE} />
      <path d="M11.4 4.6l7.8 7.8-2 2-7.8-7.8z" fill="#ffffff" opacity="0.8" />
      <path d="M6.2 9.8l7.8 7.8-3.4 3.4-6.9-6.9z" fill={INK} opacity="0.72" {...EDGE} />
      <rect x="2.8" y="20.1" width="13.5" height="2.7" rx="1.35" fill={INK} opacity="0.55" />
    </>
  ),
  // Block eraser: pink rubber in a blue sleeve, resting on its line.
  eraser: (
    <>
      <g transform="rotate(-32 12 11.5)">
        <rect x="3.9" y="7.4" width="16.2" height="8.2" rx="2.4" fill={PINK} {...EDGE} />
        <rect x="11.6" y="7.4" width="5" height="8.2" fill={BLUE} />
        <rect x="12.9" y="7.4" width="1.4" height="8.2" fill="#ffffff" opacity="0.75" />
      </g>
      <rect x="4" y="19.9" width="16" height="2" rx="1" fill="currentColor" opacity="0.28" />
    </>
  ),
  // Lasso: a violet dashed loop with the coral bead on its tail.
  lasso: (
    <>
      <ellipse cx="10.6" cy="9.2" rx="7.3" ry="5.7" fill={VIOLET} opacity="0.14" />
      <ellipse
        cx="10.6"
        cy="9.2"
        rx="7.3"
        ry="5.7"
        fill="none"
        stroke={VIOLET}
        strokeWidth="2.7"
        strokeDasharray="3.6 2.9"
        strokeLinecap="round"
      />
      <path d="M15.9 13.7c2.1 2.1.9 4.3 3 6.4" fill="none" stroke={CORAL} strokeWidth="2.7" strokeLinecap="round" />
      <circle cx="19.3" cy="20.5" r="1.8" fill={CORAL} stroke="#ffffff" strokeWidth="1" />
    </>
  ),
  // Ruler: amber rule, teal edge, ticks cut in dark amber.
  ruler: (
    <>
      <rect x="2.8" y="8" width="18.4" height="8" rx="1.9" fill={AMBER} {...EDGE} />
      <rect x="3.6" y="13.9" width="16.8" height="1.5" rx="0.75" fill={TEAL} />
      <path d="M6.6 8.6v3M10.2 8.6v4.2M13.8 8.6v3M17.4 8.6v4.2" stroke="#92600a" strokeWidth="1.7" strokeLinecap="round" />
    </>
  ),
  // Open hand, palm to the page, blue cuff at the wrist.
  pan: (
    <>
      <rect x="7" y="5" width="3.1" height="8.6" rx="1.55" fill={SKIN} {...EDGE} />
      <rect x="10.6" y="3.8" width="3.1" height="9.8" rx="1.55" fill={SKIN} {...EDGE} />
      <rect x="14.2" y="4.8" width="3.1" height="8.8" rx="1.55" fill={SKIN} {...EDGE} />
      <rect x="3.6" y="10.2" width="3.3" height="7.8" rx="1.65" transform="rotate(40 5.2 14.1)" fill={SKIN} {...EDGE} />
      <path d="M7 11h10.3v4.2a4.6 4.6 0 0 1-4.6 4.6h-1.1A4.6 4.6 0 0 1 7 15.2z" fill={SKIN} />
      <path d="M10.45 6.4v5.2M14.05 6.2v5.4" stroke="#ffffff" strokeWidth="1" strokeLinecap="round" opacity="0.65" />
      <rect x="8" y="18.4" width="8.4" height="3.4" rx="1.5" fill={BLUE} {...EDGE} />
      <rect x="8" y="19.7" width="8.4" height="1" fill="#ffffff" opacity="0.8" />
    </>
  ),
  // Text: a bold violet T with the coral full stop it just typed.
  text: (
    <>
      <path d="M4.4 4.6h15.2v3.6h-5.7v10.2h-3.8V8.2H4.4z" fill={VIOLET} {...EDGE} />
      <circle cx="18.7" cy="18.7" r="2" fill={CORAL} {...EDGE} />
      <rect x="7.4" y="19.9" width="6.2" height="1.7" rx="0.85" fill={VIOLET} opacity="0.45" />
    </>
  ),
  smart: SMART_ART,
  // The smart-inking toggle's name for the same drawing.
  "smart-shapes": SMART_ART,
  // Colours: a palette with the bar's own dots on it.
  palette: (
    <>
      <circle cx="12" cy="12" r="8.7" fill={PAPER} {...EDGE} />
      <circle cx="8.2" cy="8.6" r="2.1" fill={CORAL} />
      <circle cx="13.4" cy="7.4" r="2.1" fill={AMBER} />
      <circle cx="16.9" cy="11.4" r="2.1" fill={GREEN} />
      <circle cx="9.4" cy="13.6" r="2.1" fill={BLUE} />
      <circle cx="14.8" cy="16.2" r="1.7" fill="currentColor" opacity="0.22" />
    </>
  ),
  // Add a pen: the pen with its green plus badge.
  "add-pen": (
    <>
      <path d="M13.6 3.6l5.4 5.4-8.8 7.4-4-4z" fill={BLUE} {...EDGE} />
      <path d="M6.2 12.4l4 4-5.6 1.8z" fill={AMBER} {...EDGE} />
      <circle cx="18" cy="18" r="4.7" fill={GREEN} stroke="#ffffff" strokeWidth="1.6" />
      <path d="M18 15.6v4.8M15.6 18h4.8" stroke="#ffffff" strokeWidth="2" strokeLinecap="round" />
    </>
  ),
  undo: (
    <>
      <path d="M9.8 9.6h5.4a5.2 5.2 0 0 1 0 10.4h-4.4" fill="none" stroke={GREEN} strokeWidth="3.5" strokeLinecap="round" />
      <path d="M3.4 9.6L10.2 3.8v11.6z" fill={GREEN} {...EDGE} />
    </>
  ),
  plus: (
    <>
      <rect x="10.4" y="4.4" width="3.2" height="15.2" rx="1.6" fill="currentColor" />
      <rect x="4.4" y="10.4" width="15.2" height="3.2" rx="1.6" fill="currentColor" />
    </>
  ),
  minus: <rect x="4.4" y="10.4" width="15.2" height="3.2" rx="1.6" fill="currentColor" />,
  more: (
    <>
      <circle cx="5" cy="12" r="2.45" fill={BLUE} {...EDGE} />
      <circle cx="12" cy="12" r="2.45" fill={VIOLET} {...EDGE} />
      <circle cx="19" cy="12" r="2.45" fill={CORAL} {...EDGE} />
    </>
  ),
  check: (
    <path d="M4.4 12.9l5.1 5.1L19.6 6.7" fill="none" stroke={GREEN} strokeWidth="3.7" strokeLinecap="round" strokeLinejoin="round" />
  ),
  marks: (
    <>
      <circle cx="4.8" cy="6" r="2" fill={BLUE} />
      <rect x="8.6" y="4.6" width="11.4" height="2.9" rx="1.45" fill={BLUE} />
      <circle cx="4.8" cy="12" r="2" fill={CORAL} />
      <rect x="8.6" y="10.6" width="11.4" height="2.9" rx="1.45" fill={CORAL} />
      <circle cx="4.8" cy="18" r="2" fill={GREEN} />
      <rect x="8.6" y="16.6" width="11.4" height="2.9" rx="1.45" fill={GREEN} />
    </>
  ),
  outline: (
    <>
      <rect x="8.6" y="4.6" width="11.4" height="2.9" rx="1.45" fill={TEAL} />
      <rect x="8.6" y="10.6" width="11.4" height="2.9" rx="1.45" fill={TEAL} opacity="0.65" />
      <rect x="8.6" y="16.6" width="11.4" height="2.9" rx="1.45" fill={TEAL} opacity="0.4" />
      <circle cx="4.8" cy="6" r="2" fill={TEAL} />
      <circle cx="4.8" cy="12" r="2" fill={TEAL} opacity="0.65" />
      <circle cx="4.8" cy="18" r="2" fill={TEAL} opacity="0.4" />
    </>
  ),
  pages: (
    <>
      <rect x="3.8" y="3.8" width="7.4" height="7.4" rx="2" fill={BLUE} {...EDGE} />
      <rect x="12.8" y="3.8" width="7.4" height="7.4" rx="2" fill={VIOLET} {...EDGE} />
      <rect x="3.8" y="12.8" width="7.4" height="7.4" rx="2" fill={CORAL} {...EDGE} />
      <rect x="12.8" y="12.8" width="7.4" height="7.4" rx="2" fill={AMBER} {...EDGE} />
    </>
  ),
  search: (
    <>
      <circle cx="10.6" cy="10.6" r="6.4" fill={BLUE} opacity="0.16" />
      <circle cx="10.6" cy="10.6" r="6.4" fill="none" stroke={BLUE} strokeWidth="3.3" />
      <path d="M15.4 15.4L20.6 20.6" stroke={CORAL} strokeWidth="3.9" strokeLinecap="round" />
    </>
  ),
  fit: (
    <>
      <path d="M9.2 4.2H6.6A1.8 1.8 0 0 0 4.8 6v12a1.8 1.8 0 0 0 1.8 1.8h2.6M14.8 4.2h2.6A1.8 1.8 0 0 1 19.2 6v12a1.8 1.8 0 0 1-1.8 1.8h-2.6" fill="none" stroke={TEAL} strokeWidth="3" strokeLinecap="round" />
      <path d="M7.6 12l3-3v6zM16.4 12l-3-3v6z" fill={TEAL} />
      <rect x="10.9" y="10.9" width="2.2" height="2.2" rx="0.7" fill={CORAL} />
    </>
  ),
  close: (
    <path d="M6.2 6.2l11.6 11.6M17.8 6.2L6.2 17.8" fill="none" stroke={CORAL} strokeWidth="3.7" strokeLinecap="round" />
  ),
  back: (
    <path d="M15 4.6L7.6 12 15 19.4" fill="none" stroke={BLUE} strokeWidth="3.7" strokeLinecap="round" strokeLinejoin="round" />
  ),
  download: (
    <>
      <path d="M10.2 3.6h3.6v6.4h3.4L12 16.6 6.8 10h3.4z" fill={GREEN} {...EDGE} />
      <rect x="4.2" y="18.6" width="15.6" height="2.6" rx="1.3" fill={BLUE} />
    </>
  ),
  external: (
    <>
      <path d="M10.4 5.2H6.8A1.8 1.8 0 0 0 5 7v10.2a1.8 1.8 0 0 0 1.8 1.8h10.2a1.8 1.8 0 0 0 1.8-1.8v-3.6" fill="none" stroke={BLUE} strokeWidth="3.1" strokeLinecap="round" />
      <path d="M13.4 4.4h6.2v6.2h-3V7.6l-5.4 5.4-2.1-2.1 5.4-5.4h-1.1z" fill={CORAL} {...EDGE} />
    </>
  ),
  "chevron-up": (
    <path d="M5.2 15L12 8.2 18.8 15" fill="none" stroke={VIOLET} strokeWidth="3.7" strokeLinecap="round" strokeLinejoin="round" />
  ),
  "chevron-down": (
    <path d="M5.2 9L12 15.8 18.8 9" fill="none" stroke={VIOLET} strokeWidth="3.7" strokeLinecap="round" strokeLinejoin="round" />
  ),
  minimise: (
    <path d="M5.2 9L12 15.8 18.8 9" fill="none" stroke={TEAL} strokeWidth="3.7" strokeLinecap="round" strokeLinejoin="round" />
  ),
  expand: (
    <path d="M5.2 15L12 8.2 18.8 15" fill="none" stroke={TEAL} strokeWidth="3.7" strokeLinecap="round" strokeLinejoin="round" />
  ),
  // A page with its marks swept off: the sheet stays, the cross clears.
  "clear-page": (
    <>
      <path d="M6.8 3.4h6.8l4 4v13.2H6.8z" fill={PAPER} {...EDGE} />
      <path d="M13.6 3.4v4h4z" fill={AMBER} {...EDGE} />
      <path d="M9.8 12.2l4.8 4.8M14.6 12.2l-4.8 4.8" fill="none" stroke={CORAL} strokeWidth="2.9" strokeLinecap="round" />
    </>
  ),
  "input-pencil": (
    <>
      <path d="M14.8 5.5l3.4 3.4-7.6 7.6-3.4-3.4z" fill={AMBER} {...EDGE} />
      <path d="M14.8 5.5l1.6-1.6 3.4 3.4-1.6 1.6z" fill={PINK} {...EDGE} />
      <path d="M7.2 13.1l3.4 3.4-5.8 2.9z" fill={WOOD} {...EDGE} />
      <rect x="3.4" y="20.3" width="10" height="2" rx="1" fill={BLUE} />
    </>
  ),
  "input-touch": (
    <>
      <path d="M6.2 12.4a6.6 6.6 0 0 1 11.6 0" fill="none" stroke={TEAL} strokeWidth="2.6" strokeLinecap="round" opacity="0.55" />
      <path d="M8.5 9.6a4.3 4.3 0 0 1 7 0" fill="none" stroke={CORAL} strokeWidth="2.6" strokeLinecap="round" opacity="0.8" />
      <rect x="10.1" y="10.4" width="3.8" height="9.4" rx="1.9" fill={SKIN} {...EDGE} />
      <rect x="6.4" y="19.9" width="11.2" height="2" rx="1" fill={BLUE} />
    </>
  ),
  grip: (
    <>
      {[6, 12, 18].map((cy) =>
        [9, 15].map((cx) => (
          <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1.75" fill="currentColor" opacity="0.55" />
        )),
      )}
    </>
  ),
};

/** Drawings whose meaning is a direction: they mirror in RTL. */
const DIRECTIONAL: ReadonlySet<ReaderIconName> = new Set(["undo", "back", "external"]);

export function ReaderIcon({
  name,
  size = 22,
  className,
}: {
  name: ReaderIconName;
  size?: number;
  className?: string;
}) {
  const flip = DIRECTIONAL.has(name) ? "rtl-flip-x" : undefined;
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      className={[flip, className].filter(Boolean).join(" ") || undefined}
      aria-hidden
      focusable="false"
    >
      {ART[name]}
    </svg>
  );
}

/** The tool in the bar, at the bar's one icon size. Kept as its own name
 *  because the bar thinks in tools, not icons. */
export function ToolArt({ name, size = 22 }: { name: ToolName; size?: number }) {
  return <ReaderIcon name={name} size={size} />;
}
