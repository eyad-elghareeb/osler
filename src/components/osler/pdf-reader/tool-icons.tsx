"use client";

import type { ReactNode } from "react";

/**
 * The PDF reader's icon set, drawn from scratch for this surface.
 *
 * One grid (24), one stroke (1.8), round caps and joins everywhere, so a
 * pen, an eraser and a zoom button read as one family at any size and in
 * either theme. Colour comes from `currentColor`; the one accent in a
 * drawing (the pen's ink, the marker's band) takes `--osler-ink`, which
 * the bar sets to the armed colour, so the tool in the hand shows the ink
 * it will lay down. No gradients, no materials, no emoji: the previous
 * tray of shaded pens read as clip-art next to Osler's flat chrome and
 * each tool was a different visual weight.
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
  | "expand";

const INK = "var(--osler-ink, currentColor)";

/** Stroke-only drawings; accents opt into fill explicitly. */
const ART: Record<ReaderIconName, ReactNode> = {
  // A fountain nib on the diagonal, ink pooled at the tip, and the line
  // it just drew underneath.
  pen: (
    <>
      <path d="M14.5 3.5l6 6L11 19l-4.6 1.1L7.5 15.5z" />
      <path d="M12.8 5.2l6 6" />
      <circle cx="10.6" cy="13.4" r="1.15" fill={INK} stroke="none" />
      <path d="M4 21.2c2.8-1 5.6-1 8.4 0" stroke={INK} />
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
  // A highlighter: chisel tip, barrel, and the translucent band it lays.
  marker: (
    <>
      <path d="M13.5 3.8l6.7 6.7-5.4 5.4-6.7-6.7z" />
      <path d="M11 6.3l6.7 6.7" />
      <path d="M8.1 9.2L4.6 15l3.9 3.9 2.5-3.5" />
      <path d="M3.5 21.3h10" stroke={INK} strokeWidth="3.2" opacity="0.45" />
    </>
  ),
  // A block eraser, tilted, with the line it is about to take away.
  eraser: (
    <>
      <path d="M7.2 20.5h13.3" />
      <path d="M5.6 15.6L14.9 4.4a2 2 0 0 1 2.8-.3l2.4 2a2 2 0 0 1 .3 2.8l-6.9 9.6a2 2 0 0 1-1.6.8H8.2a2 2 0 0 1-1.6-.8l-1-1.3a2 2 0 0 1 0-1.6z" />
      <path d="M9.4 18.5l6.9-9.6" />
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
  pan: (
    <>
      <path d="M8.5 11.5V6a1.6 1.6 0 0 1 3.2 0v4.5V4.8a1.6 1.6 0 0 1 3.2 0v5.7V6a1.6 1.6 0 0 1 3.2 0v6.5c0 4.4-2.6 7.5-6.4 7.5-3 0-4.6-1.4-6.3-4.4L3.7 12c-.5-1 .1-2 1-2.3.8-.2 1.6.2 2.1 1l1.7 2.3" />
    </>
  ),
  // A text box: the T, and the box it will sit in.
  text: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" strokeDasharray="3.4 2.8" opacity="0.55" />
      <path d="M8 8.5h8M12 8.5V16M9.8 16h4.4" />
    </>
  ),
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
