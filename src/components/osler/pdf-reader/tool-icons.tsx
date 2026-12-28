"use client";

import type { ReactNode } from "react";

/**
 * The PDF reader's icon set, drawn from scratch for this surface
 * and kept as simple as a drawing can be while staying itself —
 * Eyad's direction, superseding the filled, coloured set: one
 * monochrome stroke drawing per tool, no fills, no second colour,
 * nothing that turns to mush at the bar's 20–23px. The pen family
 * is told apart by tip alone — slim mono, round pen, flat chisel,
 * chunky marker — and wears the ink it will lay down
 * (`--osler-ink`, set by the bar per tool and per extra-pen
 * preset); everything else takes the surrounding text colour.
 * Directional drawings (undo, back, external) mirror in RTL via
 * `.rtl-flip-x`; there is no redo, by Eyad's decision.
 *
 * This file is the one deliberate exception to the lucide-only
 * rule: the reader's tools are product drawings (a chisel nib, a
 * lasso, a smart-inking sparkle), not generic UI glyphs.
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
  | "trash"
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
  | "grip";

const INK = "var(--osler-ink, currentColor)";

/** Smart inking: a rough square snapping clean, one sparkle. */
const SMART_ART: ReactNode = (
  <>
    <rect x="3.5" y="9" width="11" height="11" rx="1.5" />
    <path d="M17.5 3l.9 2.6L21 6.5l-2.6.9-.9 2.6-.9-2.6L14 6.5l2.6-.9z" />
  </>
);

const ART: Record<ReaderIconName, ReactNode> = {
  // Round pen: one body, one band near the tip.
  pen: (
    <g stroke={INK}>
      <path d="M4 20l1.2-4.2L16.6 4.4a2.12 2.12 0 0 1 3 3L8.2 18.8z" />
      <path d="M14.5 6.5l3 3" />
    </g>
  ),
  // Chisel: same body, ending in a flat edge instead of a point.
  chisel: (
    <g stroke={INK}>
      <path d="M3.5 15.5L14.8 4.2a2.12 2.12 0 0 1 3 0l1.7 1.7a2.12 2.12 0 0 1 0 3L8.2 20.2z" />
      <path d="M3.5 15.5l4.7 4.7" />
    </g>
  ),
  // Mono: the slim pen, long fine point.
  mono: (
    <g stroke={INK}>
      <path d="M4.5 19.5l.8-3.3L17.2 4.3a1.6 1.6 0 0 1 2.3 0l.2.2a1.6 1.6 0 0 1 0 2.3L7.8 18.7z" />
      <path d="M15.6 5.9l2.5 2.5" />
    </g>
  ),
  // Pencil: pen body with a cap line at the top.
  pencil: (
    <>
      <path d="M4 20l1.2-4.2L16.6 4.4a2.12 2.12 0 0 1 3 3L8.2 18.8z" />
      <path d="M14.5 6.5l3 3M6.8 13.6l3.6 3.6" />
    </>
  ),
  // Marker: short chunky body, wide flat tip.
  marker: (
    <g stroke={INK}>
      <path d="M4.5 15l2-5.8L14.6 5.1a2.4 2.4 0 0 1 3.4 0l1 1a2.4 2.4 0 0 1 0 3.4l-8.1 8.1z" />
      <path d="M4.5 15l4.5 4.5" />
    </g>
  ),
  // Eraser: one tilted block, one sleeve line.
  eraser: (
    <g transform="rotate(-30 12 12)">
      <rect x="3.5" y="8" width="17" height="8" rx="2" />
      <path d="M14.5 8v8" />
    </g>
  ),
  // Lasso: one dashed loop, one bead.
  lasso: (
    <>
      <ellipse cx="11" cy="10.5" rx="7.5" ry="6" strokeDasharray="3.5 3" />
      <circle cx="18.5" cy="18.5" r="1.6" fill="currentColor" stroke="none" />
    </>
  ),
  // Ruler: one bar, three ticks.
  ruler: (
    <>
      <rect x="3" y="8.5" width="18" height="7" rx="1.5" />
      <path d="M8 8.5v3M12 8.5v4M16 8.5v3" />
    </>
  ),
  // Pan: move arrows, nothing else.
  pan: <path d="M12 3.5v17M3.5 12h17M9 6l3-2.5L15 6M9 18l3 2.5L15 18M6 9L3.5 12 6 15M18 9l2.5 3L18 15" />,
  // Text: one T.
  text: <path d="M5 5h14M12 5v14" />,
  smart: SMART_ART,
  "smart-shapes": SMART_ART,
  // Colours: a disc with three dots.
  palette: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="9" cy="9.5" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="14.5" cy="8.5" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="15" cy="14" r="1.3" fill="currentColor" stroke="none" />
    </>
  ),
  // Add a pen: the pen, a plus.
  "add-pen": (
    <>
      <path d="M3.5 20.5l1-3.6L14.3 7.1a2 2 0 0 1 2.8 0l.2.2a2 2 0 0 1 0 2.8L7.5 20z" />
      <path d="M18.5 14.5v6M15.5 17.5h6" />
    </>
  ),
  undo: <path d="M8.5 6.5L4.5 10l4 3.5M4.5 10H14a5.5 5.5 0 0 1 0 11h-3" />,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  more: (
    <>
      <circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </>
  ),
  check: <path d="M4.5 12.5l5 5L19.5 6.5" />,
  marks: <path d="M4 6.5h16M4 12h16M4 17.5h16" />,
  outline: <path d="M4 6.5h16M7 12h13M10 17.5h10" />,
  pages: (
    <>
      <rect x="4" y="4" width="7" height="7" rx="1.5" />
      <rect x="13" y="4" width="7" height="7" rx="1.5" />
      <rect x="4" y="13" width="7" height="7" rx="1.5" />
      <rect x="13" y="13" width="7" height="7" rx="1.5" />
    </>
  ),
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="M15.5 15.5L20.5 20.5" />
    </>
  ),
  fit: <path d="M9 4H5.5A1.5 1.5 0 0 0 4 5.5v13A1.5 1.5 0 0 0 5.5 20H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5H15" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  // A bin: lid, body, one rib. Removing a mark is not closing a panel,
  // and the two must not wear the same cross.
  trash: (
    <>
      <path d="M4.5 6.5h15M9.5 6.5v-2h5v2M6.5 6.5l1 13h9l1-13" />
      <path d="M12 10v6" />
    </>
  ),
  back: <path d="M14.5 4.5L7 12l7.5 7.5" />,
  download: <path d="M12 4v11M7 10.5l5 5 5-5M4.5 20h15" />,
  external: <path d="M10 5H6a1.5 1.5 0 0 0-1.5 1.5v11A1.5 1.5 0 0 0 6 19h11a1.5 1.5 0 0 0 1.5-1.5V14M13.5 4H20v6.5M20 4l-7 7" />,
  "chevron-up": <path d="M5 15l7-7 7 7" />,
  "chevron-down": <path d="M5 9l7 7 7-7" />,
  minimise: <path d="M5 9l7 7 7-7" />,
  expand: <path d="M5 15l7-7 7 7" />,
  // A page, crossed out.
  "clear-page": (
    <>
      <path d="M6.5 3.5h7l4 4v13h-11z" />
      <path d="M13.5 3.5v4h4M9.5 12.5l5 5M14.5 12.5l-5 5" />
    </>
  ),
  "input-pencil": (
    <>
      <path d="M4 20l1.2-4.2L16.6 4.4a2.12 2.12 0 0 1 3 3L8.2 18.8z" />
      <path d="M14.5 6.5l3 3" />
    </>
  ),
  // One finger, one ripple.
  "input-touch": (
    <>
      <path d="M5.5 12.5a7 7 0 0 1 13 0" />
      <path d="M10 10.5v7a2 2 0 0 0 4 0v-7" />
    </>
  ),
  grip: (
    <>
      {[6, 12, 18].map((cy) =>
        [9, 15].map((cx) => (
          <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1.4" fill="currentColor" stroke="none" />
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
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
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
