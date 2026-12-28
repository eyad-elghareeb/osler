"use client";

/**
 * The marks this document carries, in one list.
 *
 * Undo only reaches the last thing done and the eraser only reaches what is
 * under the nib, so without a list the only way to take a stroke off page nine
 * is to scroll to page nine and find it. This panel is that list: every mark in
 * the document, in page order, with the page it sits on, what it was drawn
 * over, the note the student wrote about it, and the three things they want
 * from a list of their own marks: read it, go there, take it away.
 *
 * It is deliberately outside the tool bar: the bar is what draws, this is what
 * has been drawn, and they should not be able to be confused for each other.
 */

import * as React from "react";
import { ReaderIcon } from "./tool-icons";

import type { MarkRow } from "@/lib/osler/annotation-marks";
import { isVerticalDock, marksPanelStyle, type ToolbarDock } from "@/lib/osler/pdf-toolbar-dock";
import { useEscapeLayer } from "@/lib/osler/escape-stack";
import { haptic } from "@/lib/osler/native";
import { BAR_MATERIAL } from "./annotations-bar";
import { cn } from "@/lib/utils";

export type { MarkRow };

export interface MarksPanelProps {
  rows: MarkRow[];
  open: boolean;
  /** Where the mark-up bar is docked: the panel anchors toward the page
   *  from that edge, clear of the bar, wherever the hand put it. */
  dock: ToolbarDock;
  onToggle: () => void;
  onJump: (page: number) => void;
  onDelete: (row: MarkRow) => void;
  /** Write the note on a mark's own record. An empty string clears it. */
  onNote: (recordId: string, note: string) => void;
  /** Write the document's marks out as a text file the student keeps. */
  onExport: () => void;
  labels: {
    title: string;
    empty: string;
    page: string;
    ink: string;
    highlight: string;
    go: string;
    remove: string;
    close: string;
    note: string;
    noteSave: string;
    noteCancel: string;
    notePlaceholder: string;
    export: string;
  };
}

export const MarksPanel = React.memo(function MarksPanel({ rows, open, dock, onToggle, onJump, onDelete, onNote, onExport, labels }: MarksPanelProps) {
  // Which row's note is being written, and what has been typed so far. Only one
  // at a time: two open fields on a list this short is a way to lose a sentence.
  const [editing, setEditing] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState("");
  const count = rows.length;

  // A long document can carry a thousand marks, and mounting every row at once
  // holds the panel blank for most of a second before anything is on screen.
  // The first screenful mounts on the click and the rest lands on the next
  // frame, so the list opens at once and fills in behind the finger. Nothing is
  // dropped: every mark ends up in the list, in page order.
  const FIRST = 120;
  const [budget, setBudget] = React.useState(FIRST);
  React.useEffect(() => {
    if (!open) {
      setBudget(FIRST);
      return;
    }
    if (budget >= count) return;
    const frame = requestAnimationFrame(() => setBudget(count));
    return () => cancelAnimationFrame(frame);
  }, [open, budget, count]);
  const shown = budget >= count ? rows : rows.slice(0, budget);

  // Focus, the way the clear-page confirm does it: into the panel when it
  // opens, back to the bar's More button when it closes. Opening unmounts
  // the menu row that was focused, and closing unmounts the panel, so
  // without this a keyboard student lands on <body> at both ends.
  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const returnFocusRef = React.useRef<HTMLElement | null>(null);
  const wasOpenRef = React.useRef(false);
  React.useEffect(() => {
    if (open && !wasOpenRef.current) {
      const active = document.activeElement as HTMLElement | null;
      returnFocusRef.current =
        active && active !== document.body && !panelRef.current?.contains(active)
          ? active
          : panelRef.current
              ?.closest(".osler-pdf-reader")
              ?.querySelector<HTMLElement>("[data-osler-bar-more]") ?? null;
      panelRef.current?.focus();
    } else if (!open && wasOpenRef.current) {
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      // Only hand focus back when closing stranded it; a student who has
      // already clicked into the page keeps the place they chose.
      const active = document.activeElement;
      if (!active || active === document.body) {
        const fallback = document.querySelector<HTMLElement>(
          ".osler-pdf-reader [data-osler-bar-more]",
        );
        (target?.isConnected ? target : fallback)?.focus();
      }
    }
    wasOpenRef.current = open;
  }, [open]);

  // Escape closes through the shared stack, so it peels this panel and
  // nothing under it — the studio's own Escape leaves the reader, and
  // without the layer one press did both. Unless the bar has a panel of
  // its own up: that panel is on top and takes the key first. While a
  // note is being written, Escape puts the note down instead of the
  // whole list.
  useEscapeLayer(open, (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("[data-osler-bar-ui]")) return false;
    if (editing) {
      setEditing(null);
      setDraft("");
      panelRef.current?.focus();
      return true;
    }
    onToggle();
    return true;
  }, panelRef);

  // Removing a row, or saving/cancelling its note, unmounts the button
  // that was pressed; if that stranded focus on <body>, bring it back
  // into the panel rather than leaving the keyboard nowhere.
  const refocusIfStranded = React.useCallback(() => {
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) panelRef.current?.focus();
    });
  }, []);

  const startNote = (row: MarkRow) => {
    setEditing(row.recordId);
    setDraft(row.note ?? "");
  };
  const saveNote = (row: MarkRow) => {
    onNote(row.recordId, draft.trim());
    setEditing(null);
    setDraft("");
    refocusIfStranded();
  };

  // No chip of its own: the bar's more menu opens this, and a permanent
  // "Marks 0" pill over the page was chrome the page paid for. The panel
  // floats toward the page from whichever edge the bar is docked to,
  // clear of the bar itself (marksPanelStyle owns the geometry).
  if (!open) return null;
  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="false"
      aria-label={labels.title}
      tabIndex={-1}
      data-osler-chrome=""
      data-osler-marks-panel=""
      style={marksPanelStyle(dock)}
      className={cn(
        BAR_MATERIAL,
        "absolute z-10 flex max-h-[70dvh] w-72 flex-col overflow-hidden rounded-[20px] outline-none focus-visible:ring-2 focus-visible:ring-ring",
        // Beside a side-docked bar the panel gives up the bar's width
        // too, or a phone screen cannot hold both.
        isVerticalDock(dock) ? "max-w-[calc(100vw-5.75rem)]" : "max-w-[calc(100vw-1.5rem)]",
      )}
    >
      <div className="flex items-center justify-between px-2 py-1.5">
        <span className="ps-2 text-xs font-semibold uppercase tracking-wide text-foreground/50">
          {labels.title}
        </span>
        <div className="flex items-center gap-1">
          {count > 0 && (
            <button
              type="button"
              onClick={onExport}
              className="min-h-11 rounded-lg px-2.5 text-xs font-medium text-foreground/60 outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              {labels.export}
            </button>
          )}
          <button
            type="button"
            onClick={() => { haptic("light"); onToggle(); }}
            aria-label={labels.close}
            title={labels.close}
            className="grid size-11 shrink-0 place-items-center rounded-lg text-foreground/50 outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ReaderIcon name="close" size={18} />
          </button>
        </div>
      </div>
      {count === 0 ? (
        <p className="px-3 pb-3 text-xs leading-relaxed text-foreground/55">{labels.empty}</p>
      ) : (
        <ul className="flex flex-col overflow-y-auto px-1 pb-2 [scrollbar-width:thin]">
          {shown.map((row) => (
            <li
              key={`${row.kind}:${row.id}`}
              className="group flex items-start gap-2 rounded-xl px-2 py-2 hover:bg-foreground/[0.05]"
            >
              <span
                className="mt-1 size-2.5 shrink-0 rounded-full"
                style={{ background: row.colour }}
                aria-hidden
              />
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => onJump(row.page)}
                  title={labels.go}
                  className="block w-full text-start"
                >
                  <span className="block text-xs tabular-nums text-foreground/55">
                    {labels.page.replace("{page}", String(row.page))}
                  </span>
                  <span className="block truncate text-[13px] text-foreground/90">
                    {row.quote || (row.kind === "ink" ? labels.ink : labels.highlight)}
                  </span>
                </button>
                {editing === row.recordId ? (
                  <div className="mt-1 flex flex-col gap-1">
                    <textarea aria-label={labels.notePlaceholder}
                      value={draft}
                      onChange={(event) => setDraft(event.target.value)}
                      placeholder={labels.notePlaceholder}
                      rows={2}
                      autoFocus
                      className="w-full resize-none rounded-lg bg-foreground/[0.06] px-2.5 py-1.5 text-[13px] text-foreground outline-none placeholder:text-foreground/40 focus-visible:ring-2 focus-visible:ring-ring"
                    />
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => saveNote(row)}
                        className="rounded-lg bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground outline-none transition-transform focus-visible:ring-2 focus-visible:ring-ring active:scale-95"
                      >
                        {labels.noteSave}
                      </button>
                      <button
                        type="button"
                        onClick={() => { setEditing(null); setDraft(""); refocusIfStranded(); }}
                        className="rounded-lg px-2.5 py-1 text-xs font-medium text-foreground/60 outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {labels.noteCancel}
                      </button>
                    </div>
                  </div>
                ) : row.note ? (
                  <button
                    type="button"
                    onClick={() => startNote(row)}
                    className="mt-0.5 block w-full truncate text-start text-xs italic text-foreground/65"
                  >
                    {row.note}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => startNote(row)}
                    className="mt-0.5 text-xs text-foreground/45 outline-none transition-colors hover:text-foreground/75 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {labels.note}
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => { haptic("warning"); onDelete(row); refocusIfStranded(); }}
                aria-label={labels.remove}
                title={labels.remove}
                className="-me-1 grid size-11 shrink-0 place-items-center rounded-lg text-foreground/40 outline-none transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ReaderIcon name="trash" size={18} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});
