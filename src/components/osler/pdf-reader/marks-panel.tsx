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
    <div className="pointer-events-none absolute inset-y-3 end-3 z-20 flex flex-col items-end gap-2">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="pointer-events-auto flex items-center gap-1.5 rounded-full bg-[rgba(28,34,43,.9)] px-3 py-1.5 text-xs font-medium text-[#cfe0ff] shadow-[0_8px_24px_rgba(0,0,0,.35)] backdrop-blur"
      >
        {labels.title}
        {ready ? (
          <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-[10px] tabular-nums text-white/70">
            {count}
          </span>
        ) : (
          <span className="h-1 w-4 animate-pulse rounded-full bg-white/20" aria-hidden />
        )}
      </button>
      {open && (
        <div className="pointer-events-auto flex max-h-[70vh] w-72 flex-col overflow-hidden rounded-2xl bg-[rgba(28,34,43,.96)] shadow-[0_14px_34px_rgba(0,0,0,.45)] backdrop-blur">
          <div className="flex items-center justify-between px-3 py-2">
            <span className="text-[11px] font-medium uppercase tracking-wide text-white/45">
              {labels.title}
            </span>
            <div className="flex items-center gap-1">
              {count > 0 && (
                <button
                  type="button"
                  onClick={onExport}
                  className="rounded-lg px-1.5 py-0.5 text-[10px] text-white/45 hover:text-white/80"
                >
                  {labels.export}
                </button>
              )}
              <button
                type="button"
                onClick={onToggle}
                aria-label={labels.close}
                title={labels.close}
                className="grid size-6 place-items-center rounded-lg text-white/45"
              >
                <X className="size-3.5" />
              </button>
            </div>
          </div>
          {count === 0 ? (
            <p className="px-3 pb-3 text-[11px] text-white/45">{labels.empty}</p>
          ) : (
            <ul className="flex flex-col overflow-y-auto px-1 pb-2 [scrollbar-width:thin]">
              {shown.map((row) => (
                <li
                  key={`${row.kind}:${row.id}`}
                  className="group flex items-start gap-2 rounded-xl px-2 py-1.5 hover:bg-white/5"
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
                      <span className="block text-[11px] tabular-nums text-white/50">
                        {labels.page.replace("{page}", String(row.page))}
                      </span>
                      <span className="block truncate text-xs text-white/85">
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
                          className="w-full resize-none rounded-lg bg-white/10 px-2 py-1 text-[11px] text-white/90 placeholder:text-white/30"
                        />
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => saveNote(row)}
                            className="rounded-lg bg-[#4f8cff] px-2 py-0.5 text-[10px] font-medium text-white"
                          >
                            {labels.noteSave}
                          </button>
                          <button
                            type="button"
                            onClick={() => { setEditing(null); setDraft(""); }}
                            className="rounded-lg px-2 py-0.5 text-[10px] text-white/50"
                          >
                            {labels.noteCancel}
                          </button>
                        </div>
                      </div>
                    ) : row.note ? (
                      <button
                        type="button"
                        onClick={() => startNote(row)}
                        className="mt-0.5 block w-full truncate text-start text-[11px] italic text-white/60"
                      >
                        {row.note}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => startNote(row)}
                        className="mt-0.5 text-[10px] text-white/30 hover:text-white/60"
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
                    className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-lg text-white/30 hover:text-white/70"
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
