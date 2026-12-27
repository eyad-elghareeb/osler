"use client";

import type { ReactNode } from "react";

/**
 * The PDF reader's icon set, drawn from scratch for this surface —
 * filled and coloured, at Eyad's direction: no monochrome outlines,
 * and as simple as a drawing can be while staying itself. One bold
 * silhouette per tool, at most two shapes, filling the 24 grid
 * (roughly 3..21) so it reads at the bar's 20–23px: no hairlines,
 * no stripes, no underlines, nothing that turns to mush small. The
 * pen family is told apart by width and tip alone — slim mono,
 * round pen, wide flat chisel, chunky marker — and wears the ink it
 * will lay down (`--osler-ink`, set by the bar per tool and per
 * extra-pen preset), lifted a step toward white so a near-black
 * ink keeps its body on the dark popover. Directional drawings
 * (undo, back, external) mirror in RTL via `.rtl-flip-x`; there is
 * no redo, by Eyad's decision.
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
const INK_LIFT = "color-mix(in srgb, var(--osler-ink, #2f6fed) 82%, #ffffff)";
const BLUE = "#2f6fed";
const VIOLET = "#8b5cf6";
const CORAL = "#e2564b";
const AMBER = "#f2b01e";
const GREEN = "#1f9d55";
const TEAL = "#0e9bb5";
const PINK = "#f28bb4";
const SKIN = "#f0a04b";
const WOOD = "#f3d2a7";

/** Smart inking: one pen, one sparkle. */
const SMART_ART: ReactNode = (
  <>
    <path d="M13.5 8.5l4 4-6.8 5.8-3.2-3.2z" fill={BLUE} />
    <path d="M7.5 15.1l3.2 3.2-5.2 1.7z" fill={AMBER} />
    <path d="M18 2.5l1.7 4.3 4.3 1.7-4.3 1.7L18 14.5l-1.7-4.3-4.3-1.7 4.3-1.7z" fill={VIOLET} />
  </>
);

const ART: Record<ReaderIconName, ReactNode> = {
  // Round pen: ink body, amber point. Nothing else.
  pen: (
    <>
      <path d="M14.5 3l6.5 6.5-9.8 8.3-5.2-5.2z" fill={INK_LIFT} />
      <path d="M6 12.6l5.2 5.2-7.7 2.5z" fill={AMBER} />
    </>
  ),
  // Chisel: the widest pen, ending in a flat amber edge.
  chisel: (
    <>
      <path d="M13 2.8l8.2 8.2-7.6 6.4-6.8-6.8z" fill={INK_LIFT} />
      <path d="M6.8 10.6l6.8 6.8-4 3.4-6.4-6.4z" fill={AMBER} />
    </>
  ),
  // Mono: the slim pen, mostly amber nib.
  mono: (
    <>
      <path d="M15.8 3l5.2 5.2-9.2 8.4-3.8-3.8z" fill={INK_LIFT} />
      <path d="M8 12.8l3.8 3.8-8.3 3.4c.9-3 2.4-5.4 4.5-7.2z" fill={AMBER} />
    </>
  ),
  // Pencil: amber barrel, pink eraser cap, wood point.
  pencil: (
    <>
      <path d="M14.2 6.2l3.6 3.6-7.6 7.6-3.6-3.6z" fill={AMBER} />
      <path d="M15.9 4.5l1.9-1.9a2.2 2.2 0 0 1 3.1 0l.6.6a2.2 2.2 0 0 1 0 3.1l-1.9 1.9z" fill={PINK} />
      <path d="M6.6 13.8l3.6 3.6-6.7 3.4z" fill={WOOD} />
    </>
  ),
  // Marker: short chunky body, wide pale tip.
  marker: (
    <>
      <path d="M12.6 3.2l8 8-6.2 6.2-8-8z" fill={INK_LIFT} />
      <path d="M6.4 9.4l8 8-3.8 3.8-7.4-7.4z" fill={INK} opacity="0.5" />
    </>
  ),
  // Eraser: pink block, blue sleeve.
  eraser: (
    <g transform="rotate(-30 12 12)">
      <rect x="3.4" y="7.6" width="17.2" height="8.8" rx="2.6" fill={PINK} />
      <rect x="12.4" y="7.6" width="5.2" height="8.8" fill={BLUE} />
    </g>
  ),
  // Lasso: one dashed loop, one bead.
  lasso: (
    <>
      <ellipse cx="11" cy="10" rx="7.6" ry="6.2" fill="none" stroke={VIOLET} strokeWidth="3" strokeDasharray="4 3.2" strokeLinecap="round" />
      <circle cx="18.6" cy="18.6" r="2.6" fill={CORAL} />
    </>
  ),
  // Ruler: amber bar, three ticks.
  ruler: (
    <>
      <rect x="2.6" y="7.8" width="18.8" height="8.4" rx="2" fill={AMBER} />
      <path d="M7 8.6v3.4M12 8.6v4.6M17 8.6v3.4" stroke="#92600a" strokeWidth="2" strokeLinecap="round" />
    </>
  ),
  // Pan: one open hand, blue cuff.
  pan: (
    <>
      <rect x="6.4" y="6.4" width="3.2" height="9" rx="1.6" fill={SKIN} />
      <rect x="10.4" y="4.4" width="3.2" height="11" rx="1.6" fill={SKIN} />
      <rect x="14.4" y="6" width="3.2" height="9.4" rx="1.6" fill={SKIN} />
      <path d="M6.4 12h11.2v3.4a5.6 5.6 0 0 1-5.6 5.6 5.6 5.6 0 0 1-5.6-5.6z" fill={SKIN} />
      <rect x="7" y="18.8" width="10" height="3.2" rx="1.6" fill={BLUE} />
    </>
  ),
  // Text: one bold T.
  text: <path d="M4 4.4h16v4h-6V20h-4V8.4H4z" fill={VIOLET} />,
  smart: SMART_ART,
  "smart-shapes": SMART_ART,
  // Colours: a disc with four dots.
  palette: (
    <>
      <circle cx="12" cy="12" r="9" fill="#f7d774" />
      <circle cx="8.4" cy="8.8" r="2.3" fill={CORAL} />
      <circle cx="14.6" cy="7.8" r="2.3" fill={AMBER} />
      <circle cx="16.6" cy="13.4" r="2.3" fill={GREEN} />
      <circle cx="9.6" cy="14.8" r="2.3" fill={BLUE} />
    </>
  ),
  // Add a pen: the pen, a green plus badge.
  "add-pen": (
    <>
      <path d="M13.8 3.4l5.8 5.8-8.6 7.3-4.6-4.6z" fill={BLUE} />
      <path d="M6.4 11.9l4.6 4.6-6.8 2.2z" fill={AMBER} />
      <circle cx="18" cy="18" r="4.8" fill={GREEN} />
      <path d="M18 15.4v5.2M15.4 18h5.2" stroke="#ffffff" strokeWidth="2.2" strokeLinecap="round" />
    </>
  ),
  undo: (
    <>
      <path d="M10.4 9.8h4.8a5.4 5.4 0 0 1 0 10.8h-4.6" fill="none" stroke={GREEN} strokeWidth="3.8" strokeLinecap="round" />
      <path d="M3.2 9.8L10.6 3.6v12.4z" fill={GREEN} />
    </>
  ),
  plus: (
    <>
      <rect x="10.2" y="4" width="3.6" height="16" rx="1.8" fill="currentColor" />
      <rect x="4" y="10.2" width="16" height="3.6" rx="1.8" fill="currentColor" />
    </>
  ),
  minus: <rect x="4" y="10.2" width="16" height="3.6" rx="1.8" fill="currentColor" />,
  more: (
    <>
      <circle cx="4.8" cy="12" r="2.7" fill={BLUE} />
      <circle cx="12" cy="12" r="2.7" fill={VIOLET} />
      <circle cx="19.2" cy="12" r="2.7" fill={CORAL} />
    </>
  ),
  check: (
    <path d="M4 13l5.4 5.4L20 6.4" fill="none" stroke={GREEN} strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
  ),
  marks: (
    <>
      <rect x="3.6" y="4.4" width="16.8" height="3.4" rx="1.7" fill={BLUE} />
      <rect x="3.6" y="10.3" width="16.8" height="3.4" rx="1.7" fill={CORAL} />
      <rect x="3.6" y="16.2" width="16.8" height="3.4" rx="1.7" fill={GREEN} />
    </>
  ),
  outline: (
    <>
      <rect x="3.6" y="4.4" width="16.8" height="3.4" rx="1.7" fill={TEAL} />
      <rect x="3.6" y="10.3" width="12.6" height="3.4" rx="1.7" fill={TEAL} opacity="0.65" />
      <rect x="3.6" y="16.2" width="8.4" height="3.4" rx="1.7" fill={TEAL} opacity="0.4" />
    </>
  ),
  pages: (
    <>
      <rect x="3.6" y="3.6" width="7.8" height="7.8" rx="2.2" fill={BLUE} />
      <rect x="12.6" y="3.6" width="7.8" height="7.8" rx="2.2" fill={VIOLET} />
      <rect x="3.6" y="12.6" width="7.8" height="7.8" rx="2.2" fill={CORAL} />
      <rect x="12.6" y="12.6" width="7.8" height="7.8" rx="2.2" fill={AMBER} />
    </>
  ),
  search: (
    <>
      <circle cx="10.4" cy="10.4" r="6.6" fill="none" stroke={BLUE} strokeWidth="3.6" />
      <path d="M15.4 15.4L20.8 20.8" stroke={CORAL} strokeWidth="4.2" strokeLinecap="round" />
    </>
  ),
  fit: (
    <>
      <path d="M9.4 3.8H6.4A1.8 1.8 0 0 0 4.6 5.6v12.8a1.8 1.8 0 0 0 1.8 1.8h3M14.6 3.8h3a1.8 1.8 0 0 1 1.8 1.8v12.8a1.8 1.8 0 0 1-1.8 1.8h-3" fill="none" stroke={TEAL} strokeWidth="3.2" strokeLinecap="round" />
      <rect x="10.2" y="10.2" width="3.6" height="3.6" rx="1" fill={CORAL} />
    </>
  ),
  close: (
    <path d="M5.8 5.8l12.4 12.4M18.2 5.8L5.8 18.2" fill="none" stroke={CORAL} strokeWidth="4" strokeLinecap="round" />
  ),
  back: (
    <path d="M15.4 4L7.4 12l8 8" fill="none" stroke={BLUE} strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
  ),
  download: (
    <>
      <path d="M10 3.4h4v6.8h3.8L12 17 6.2 10.2H10z" fill={GREEN} />
      <rect x="3.8" y="18.8" width="16.4" height="2.8" rx="1.4" fill={BLUE} />
    </>
  ),
  external: (
    <>
      <path d="M10.6 5H6.8A1.8 1.8 0 0 0 5 6.8v10.4A1.8 1.8 0 0 0 6.8 19h10.4a1.8 1.8 0 0 0 1.8-1.8v-3.8" fill="none" stroke={BLUE} strokeWidth="3.4" strokeLinecap="round" />
      <path d="M13.2 4h6.8v6.8h-3.4V7.4l-5.2 5.2-2.4-2.4 5.2-5.2h-1z" fill={CORAL} />
    </>
  ),
  "chevron-up": (
    <path d="M4.8 15.4L12 8.2l7.2 7.2" fill="none" stroke={VIOLET} strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
  ),
  "chevron-down": (
    <path d="M4.8 8.6L12 15.8l7.2-7.2" fill="none" stroke={VIOLET} strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
  ),
  minimise: (
    <path d="M4.8 8.6L12 15.8l7.2-7.2" fill="none" stroke={TEAL} strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
  ),
  expand: (
    <path d="M4.8 15.4L12 8.2l7.2 7.2" fill="none" stroke={TEAL} strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
  ),
  // A page, crossed out.
  "clear-page": (
    <>
      <path d="M6.6 3.2h7l4.2 4.2v13.4H6.6z" fill="#dbe7f7" />
      <path d="M13.6 3.2v4.2h4.2z" fill={AMBER} />
      <path d="M9.6 12.4l5.2 5.2M14.8 12.4l-5.2 5.2" fill="none" stroke={CORAL} strokeWidth="3" strokeLinecap="round" />
    </>
  ),
  "input-pencil": (
    <>
      <path d="M14.2 6.2l3.6 3.6-7.6 7.6-3.6-3.6z" fill={AMBER} />
      <path d="M15.9 4.5l1.9-1.9a2.2 2.2 0 0 1 3.1 0l.6.6a2.2 2.2 0 0 1 0 3.1l-1.9 1.9z" fill={PINK} />
      <path d="M6.6 13.8l3.6 3.6-6.7 3.4z" fill={WOOD} />
    </>
  ),
  // One finger, one ripple.
  "input-touch": (
    <>
      <path d="M5.4 13.4a7.4 7.4 0 0 1 13.2 0" fill="none" stroke={TEAL} strokeWidth="3" strokeLinecap="round" />
      <rect x="9.9" y="10.6" width="4.2" height="10" rx="2.1" fill={SKIN} />
    </>
  ),
  grip: (
    <>
      {[6, 12, 18].map((cy) =>
        [9, 15].map((cx) => (
          <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1.9" fill="currentColor" opacity="0.55" />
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
