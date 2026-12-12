"use client";

/**
 * The marks this document carries, in one list.
 *
 * Undo only reaches the last thing done and the eraser only reaches what is
 * under the nib, so without a list the only way to take a stroke off page nine
 * is to scroll to page nine and find it. This panel is that list: every mark in
 * the document, newest page order, with the page it sits on, what it was drawn
 * over, and the two things a student wants from a list of their own marks, go
 * there and take it away.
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
  open: boolean;
  onToggle: () => void;
  onJump: (page: number) => void;
  onDelete: (id: string) => void;
  labels: {
    title: string;
    empty: string;
    page: string;
    ink: string;
    highlight: string;
    go: string;
    remove: string;
    close: string;
  };
}

export function MarksPanel({ rows, open, onToggle, onJump, onDelete, labels }: MarksPanelProps) {
  const count = rows.length;
  return (
    <div className="pointer-events-none absolute inset-y-3 right-3 z-20 flex flex-col items-end gap-2">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="pointer-events-auto flex items-center gap-1.5 rounded-full bg-[rgba(28,34,43,.9)] px-3 py-1.5 text-xs font-medium text-[#cfe0ff] shadow-[0_8px_24px_rgba(0,0,0,.35)] backdrop-blur"
      >
        {labels.title}
        <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-[10px] tabular-nums text-white/70">
          {count}
        </span>
      </button>
      {open && (
        <div className="pointer-events-auto flex max-h-[70vh] w-64 flex-col overflow-hidden rounded-2xl bg-[rgba(28,34,43,.96)] shadow-[0_14px_34px_rgba(0,0,0,.45)] backdrop-blur">
          <div className="flex items-center justify-between px-3 py-2">
            <span className="text-[11px] font-medium uppercase tracking-wide text-white/45">
              {labels.title}
            </span>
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
          {count === 0 ? (
            <p className="px-3 pb-3 text-[11px] text-white/45">{labels.empty}</p>
          ) : (
            <ul className="flex flex-col overflow-y-auto px-1 pb-2 [scrollbar-width:thin]">
              {rows.map((row) => (
                <li key={`${row.kind}:${row.id}`} className="group flex items-start gap-2 rounded-xl px-2 py-1.5 hover:bg-white/5">
                  <span
                    className="mt-1 size-2.5 shrink-0 rounded-full"
                    style={{ background: row.colour }}
                    aria-hidden
                  />
                  <button
                    type="button"
                    onClick={() => onJump(row.page)}
                    title={labels.go}
                    className="min-w-0 flex-1 text-left"
                  >
                    <span className="block text-[11px] tabular-nums text-white/50">
                      {labels.page.replace("{page}", String(row.page))}
                    </span>
                    <span className="block truncate text-xs text-white/85">
                      {row.quote || (row.kind === "ink" ? labels.ink : labels.highlight)}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onDelete(row.id)}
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
