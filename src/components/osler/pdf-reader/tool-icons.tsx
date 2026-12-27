"use client";

import type { ReactNode } from "react";

/**
 * The PDF reader's icon set, drawn from scratch for this surface.
 *
 * One grid (24), one stroke (1.8), round caps and joins everywhere, and
 * one optical size: every tool fills the same 4..20 box, so a pen, a
 * hand and an eraser read as one family at any size and in either
 * theme. Each tool is a different silhouette first and a drawing
 * second — a nib, a chisel band, a block, a T, an open hand — because
 * at 23px on a floating bar the silhouette is what the eye picks.
 * Colour comes from `currentColor`; the one accent in a drawing (the
 * pen's ink line, the marker's band) takes `--osler-ink`, which the bar
 * sets to the armed colour, so the tool in the hand shows the ink it
 * will lay down. No gradients, no materials, no emoji.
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

const INK = "var(--osler-ink, currentColor)";

/** Stroke-only drawings; accents opt into fill explicitly. */
const ART: Record<ReaderIconName, ReactNode> = {
  // A nib on the diagonal, one ink line under the tip. Nothing else:
  // at bar size the earlier pooled-ink dot and collar read as noise.
  pen: (
    <>
      <path d="M15.5 4.5l4 4L10 18l-4.8 1.2L6.4 14.4z" />
      <path d="M13.4 6.6l4 4" />
      <path d="M4 21h8" stroke={INK} />
    </>
  ),
  // The same pen, slimmer, for the legacy tools old marks may name.
  chisel: (
    <>
      <path d="M15 3.5l5.5 5.5L11 18.5H6.5V14z" />
      <path d="M13.2 5.3l5.5 5.5" />
      <path d="M4 21.2h9" stroke={INK} />
    </>
  ),
  mono: (
    <>
      <path d="M16.5 3l4.5 4.5L10 18.5l-4.8 1.3L6.5 15z" />
      <circle cx="9.4" cy="14.6" r="1" fill={INK} stroke="none" />
    </>
  ),
  pencil: (
    <>
      <path d="M14.8 4.2l5 5L9.5 19.5H4.5v-5z" />
      <path d="M13 6l5 5" />
      <path d="M4.5 19.5l2.2-2.2" />
    </>
  ),
  // A highlighter: a wide chisel tip and the translucent band it lays,
  // wider and flatter than the pen so the two never read as one tool.
  marker: (
    <>
      <path d="M14.5 4l5.5 5.5-4.6 4.6-5.5-5.5z" />
      <path d="M9.9 8.6L5 14.5l4.5 4.5 5.9-4.9" />
      <path d="M3.5 21h11" stroke={INK} strokeWidth="3.4" opacity="0.45" />
    </>
  ),
  // A block eraser, one diagonal split, resting on its line.
  eraser: (
    <>
      <path d="M6.5 20.5h13" />
      <path d="M5 15.5L14.6 4.9a2 2 0 0 1 2.8-.2l1.9 1.7a2 2 0 0 1 .2 2.8L13 17.5a2 2 0 0 1-1.6.8H7.6a2 2 0 0 1-1.5-.7L5 16.4a1.6 1.6 0 0 1 0-1.5z" />
      <path d="M9 18.3l6.5-8.9" />
    </>
  ),
  lasso: (
    <>
      <ellipse cx="10.5" cy="9" rx="7" ry="5.5" strokeDasharray="3.2 2.6" />
      <path d="M15.5 13.5c2 2.2 1 4.8 2.6 7" />
    </>
  ),
  ruler: (
    <>
      <rect x="3" y="8" width="18" height="8" rx="1.6" />
      <path d="M7 8v3M11 8v4M15 8v3M19 8v4" />
    </>
  ),
  // An open hand, palm to the page: the tool that moves it. Four
  // fingers and a thumb, no cuff — a cuff made it read as a glove.
  pan: (
    <path d="M9 11.2V5.4a1.5 1.5 0 0 1 3 0v4.8V4.6a1.5 1.5 0 0 1 3 0v5.6V5.8a1.5 1.5 0 0 1 3 0v7.4c0 4.2-2.5 6.8-6 6.8-2.8 0-4.3-1.3-5.9-4.1L4 12.6c-.5-.9 0-1.9.9-2.2.8-.2 1.5.1 2 1l2.1 2.8" />
  ),
  // A T, alone. The dashed box around it made it the busiest icon in
  // the bar and the hardest to tell from the others at a glance.
  text: <path d="M5 5.5h14M12 5.5V19M9 19h6" />,
  undo: (
    <>
      <path d="M8.5 5.5L4.5 9.5l4 4" />
      <path d="M4.8 9.5H15a4.8 4.8 0 0 1 0 9.6h-4" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  more: (
    <>
      <circle cx="5" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="19" cy="12" r="1.3" fill="currentColor" stroke="none" />
    </>
  ),
  check: <path d="M4.5 12.5l5 5L19.5 7" />,
  marks: (
    <>
      <path d="M9 6h11M9 12h11M9 18h11" />
      <circle cx="4.6" cy="6" r="1.2" fill={INK} stroke="none" />
      <circle cx="4.6" cy="12" r="1.2" fill={INK} stroke="none" />
      <circle cx="4.6" cy="18" r="1.2" fill={INK} stroke="none" />
    </>
  ),
  outline: (
    <>
      <path d="M8 5.5h12M8 12h12M8 18.5h12" />
      <path d="M3.8 5.5h.01M3.8 12h.01M3.8 18.5h.01" strokeWidth="2.6" />
    </>
  ),
  pages: (
    <>
      <rect x="4" y="4" width="7" height="7" rx="1.8" />
      <rect x="13" y="4" width="7" height="7" rx="1.8" />
      <rect x="4" y="13" width="7" height="7" rx="1.8" />
      <rect x="13" y="13" width="7" height="7" rx="1.8" />
    </>
  ),
  search: (
    <>
      <circle cx="10.8" cy="10.8" r="6.3" />
      <path d="M15.5 15.5L20.5 20.5" />
    </>
  ),
  // Fit-to-width: the page, with arrows meeting its edges.
  fit: (
    <>
      <path d="M9 4.5H6.5A1.5 1.5 0 0 0 5 6v12a1.5 1.5 0 0 0 1.5 1.5H9M15 4.5h2.5A1.5 1.5 0 0 1 19 6v12a1.5 1.5 0 0 1-1.5 1.5H15" />
      <path d="M8.5 12h7M10.2 9.8L8 12l2.2 2.2M13.8 9.8L16 12l-2.2 2.2" />
    </>
  ),
  close: <path d="M6 6l12 12M18 6L6 18" />,
  back: <path d="M14.5 5L8 12l6.5 7" />,
  download: (
    <>
      <path d="M12 4v11M7.5 11L12 15.5L16.5 11" />
      <path d="M4.5 19.5h15" />
    </>
  ),
  external: (
    <>
      <path d="M10 5H6.5A1.5 1.5 0 0 0 5 6.5v11A1.5 1.5 0 0 0 6.5 19h11a1.5 1.5 0 0 0 1.5-1.5V14" />
      <path d="M13.5 4.5H19.5v6M19.2 4.8L11.5 12.5" />
    </>
  ),
  "chevron-up": <path d="M5.5 14.5L12 8l6.5 6.5" />,
  "chevron-down": <path d="M5.5 9.5L12 16l6.5-6.5" />,
  minimise: <path d="M5.5 9.5L12 16l6.5-6.5" />,
  expand: <path d="M5.5 14.5L12 8l6.5 6.5" />,
  // A page with its marks swept off: the sheet, and the cross that
  // clears it. Not a bin — the page stays, the marks go.
  "clear-page": (
    <>
      <path d="M7 3.5h7l4 4v13H7z" />
      <path d="M14 3.5v4h4" />
      <path d="M10 12l4.5 4.5M14.5 12L10 16.5" />
    </>
  ),
  // Pencil-only input: the pencil, upright, writing its line.
  "input-pencil": (
    <>
      <path d="M15.8 4.2l4 4L10 18l-4.8 1.2L6.4 14.4z" />
      <path d="M13.7 6.3l4 4" />
    </>
  ),
  // The drag grip: six dots, the handle every dock wears.
  grip: (
    <>
      <circle cx="9" cy="6" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="15" cy="6" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="9" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="15" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="9" cy="18" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="15" cy="18" r="1.3" fill="currentColor" stroke="none" />
    </>
  ),
  // Touch input: a fingertip meeting the page, rings where it lands.
  // A square and a circle, the shapes a held stroke snaps to.
  "smart-shapes": (
    <>
      <rect x="3.5" y="3.5" width="11" height="11" rx="1.6" />
      <circle cx="15" cy="15" r="5.5" />
    </>
  ),
  "input-touch": (
    <>
      <path d="M10.2 20.5v-8.7a1.8 1.8 0 0 1 3.6 0v8.7" />
      <path d="M7.2 20.5h9.6" />
      <path d="M6.4 12.6a6.4 6.4 0 0 1 11.2 0" opacity="0.55" />
      <path d="M8.6 9.4a4.2 4.2 0 0 1 6.8 0" opacity="0.55" />
    </>
  ),
};

export function ReaderIcon({
  name,
  size = 22,
  className,
}: {
  name: ReaderIconName;
  size?: number;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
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
