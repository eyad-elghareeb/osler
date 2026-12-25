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
import { X } from "lucide-react";

import type { MarkRow } from "@/lib/osler/annotation-marks";
import { BAR_MATERIAL } from "./annotations-bar";
import { cn } from "@/lib/utils";

export type { MarkRow };

export interface MarksPanelProps {
  rows: MarkRow[];
  /** False until this document's marks have been read off the disk, so the chip
   *  does not say "0" for the second or two a big document takes to load. */
  ready: boolean;
  open: boolean;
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

export function MarksPanel({ rows, ready, open, onToggle, onJump, onDelete, onNote, onExport, labels }: MarksPanelProps) {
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

  const startNote = (row: MarkRow) => {
    setEditing(row.recordId);
    setDraft(row.note ?? "");
  };
  const saveNote = (row: MarkRow) => {
    onNote(row.recordId, draft.trim());
    setEditing(null);
    setDraft("");
  };

  return (
    <div className="pointer-events-none absolute bottom-3 end-3 top-16 z-20 flex flex-col items-end gap-2">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className={cn(BAR_MATERIAL, "pointer-events-auto flex items-center gap-1.5 rounded-full px-3.5 py-2 text-[13px] font-medium text-foreground/80 outline-none transition-transform duration-150 focus-visible:ring-2 focus-visible:ring-ring active:scale-95 motion-reduce:transition-none")}
      >
        {labels.title}
        {ready ? (
          <span className="rounded-full bg-foreground/10 px-1.5 py-0.5 text-[11px] tabular-nums text-foreground/70">
            {count}
          </span>
        ) : (
          <span className="h-1 w-4 animate-pulse rounded-full bg-foreground/20" aria-hidden />
        )}
      </button>
      {open && (
        <div className={cn(BAR_MATERIAL, "pointer-events-auto flex max-h-[70vh] w-72 max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-[20px]")}>
          <div className="flex items-center justify-between px-3 py-2">
            <span className="text-xs font-semibold uppercase tracking-wide text-foreground/50">
              {labels.title}
            </span>
            <div className="flex items-center gap-1">
              {count > 0 && (
                <button
                  type="button"
                  onClick={onExport}
                  className="rounded-lg px-2 py-1 text-xs font-medium text-foreground/60 outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {labels.export}
                </button>
              )}
              <button
                type="button"
                onClick={onToggle}
                aria-label={labels.close}
                title={labels.close}
                className="grid size-7 place-items-center rounded-lg text-foreground/50 outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-3.5" />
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
                            onClick={() => { setEditing(null); setDraft(""); }}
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
                    onClick={() => onDelete(row)}
                    aria-label={labels.remove}
                    title={labels.remove}
                    className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg text-foreground/40 outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground/80 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <X className="size-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
