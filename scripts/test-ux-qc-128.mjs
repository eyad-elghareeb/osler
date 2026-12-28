#!/usr/bin/env node
/** UX/QC round 128 regressions, from a real-browser review at 390x844:
 * the PDF marks panel was hard-anchored to the bottom inline-end corner
 * whatever edge the mark-up bar was docked to, so a right-docked bar
 * overlapped it by 54x126px and hid row text, colour dots and the
 * remove buttons. Its close and remove buttons were the same 28px
 * cross, opening and closing dropped keyboard focus on <body>, and the
 * panel had no role and no Escape.
 * CLAIM: source: the component text named below, read from the working
 * tree; the anchor geometry itself is executed in
 * test-pdf-toolbar-dock, and the browser measurements are in the PR. */
const CLAIM = "source: the component text named below, read from the working tree";
void CLAIM;
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const failures = [];
const has = (path, needle, label) => {
  if (!read(path).includes(needle)) failures.push(`${label}: ${path} is missing ${JSON.stringify(needle)}`);
};
const lacks = (path, needle, label) => {
  if (read(path).includes(needle)) failures.push(`${label}: ${path} still contains ${JSON.stringify(needle)}`);
};

const panel = "src/components/osler/pdf-reader/marks-panel.tsx";
const bar = "src/components/osler/pdf-reader/annotations-bar.tsx";
const reader = "src/components/osler/pdf-reader/pdf-reader.tsx";
const icons = "src/components/osler/pdf-reader/tool-icons.tsx";

/* The panel anchors from the dock, not from a fixed corner. */
lacks(panel, "bottom-20 end-2", "marks panel fixed corner");
has(panel, "dock: ToolbarDock", "marks panel takes the dock");
has(panel, "style={marksPanelStyle(dock)}", "marks panel anchors clear of the bar");
has(panel, "isVerticalDock(dock) ? \"max-w-[calc(100vw-5.75rem)]\"", "marks panel fits beside a side bar");
has(reader, "dock={toolbarDock}", "reader hands the dock to the marks panel");
/* The bar and the panel read the same offsets, so they cannot drift. */
has(bar, "BAR_BOTTOM_OFFSET", "bar offset shared");
has(bar, "BAR_TOP_OFFSET", "bar offset shared");
has(bar, "BAR_EDGE_OFFSET", "bar offset shared");

/* Close and remove are finger-sized and wear different glyphs: a cross
 * closes the list, a bin removes the mark. */
lacks(panel, "size-7", "marks panel 28px targets");
has(panel, "grid size-11 shrink-0 place-items-center rounded-lg text-foreground/50", "marks close is 44px");
has(panel, "-me-1 grid size-11 shrink-0 place-items-center", "marks remove is 44px");
has(panel, "<ReaderIcon name=\"close\" size={18} />", "marks close glyph");
has(panel, "<ReaderIcon name=\"trash\" size={18} />", "marks remove glyph");
has(icons, "| \"trash\"", "trash icon exists");

/* A named dialog, focus in on open, Escape to close, focus back to the
 * bar's More button on close — the clear-page confirm's pattern. */
has(panel, "role=\"dialog\"", "marks panel role");
has(panel, "aria-label={labels.title}", "marks panel label");
has(panel, "tabIndex={-1}", "marks panel focusable");
has(panel, "panelRef.current?.focus()", "marks panel takes focus on open");
has(panel, "useEscapeLayer(open,", "marks panel Escape layer");
has("src/components/osler/pdfs-studio.tsx", "!event.defaultPrevented", "studio Escape stands down for a consumed press");
has(bar, "event.preventDefault();", "bar Escape consumes the press");
has(panel, "[data-osler-bar-more]", "marks panel returns focus to More");
has(bar, "data-osler-bar-more=\"\"", "More button is the return target");
has(panel, "refocusIfStranded", "marks panel refocuses after a row unmounts");

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("ux-qc-128: ok");
