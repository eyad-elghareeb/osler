"use client";

/**
 * The hub next-action strip — "you left off here, one tap resumes".
 *
 * Born as the Q-Bank hub's resume strip (in-progress session above the
 * catalogue); the library and video hubs render the same shell so every
 * hub greets a returning student with their next action instead of a
 * catalogue. Callers own the data and the resume target; this owns the
 * shape: warning-tinted card, eyebrow, truncated title, optional progress
 * bar + meta line, and a 44px action that answers on press and stays
 * still under reduced motion. On a phone the action drops to its own
 * full-width row — side by side, the button starves the title and meta
 * into ellipses, which defeats the strip's one job of naming the place.
 */

import * as React from "react";
import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MetricBar } from "@/components/osler/ui-primitives";
import { cn } from "@/lib/utils";

interface ResumeStripProps {
  icon: LucideIcon;
  /** Small caps status line, e.g. "In progress". */
  eyebrow: string;
  /** Content title (book / video) — truncated; alignment stays at the UI's
   *  inline start and the title's own runs are bidi-isolated, so an English
   *  title in the Arabic UI sits under its eyebrow instead of jumping to
   *  the opposite edge (the `dir="auto"`-on-the-paragraph trap). */
  title: string;
  /** Chapter / resume-point line under the title. */
  meta?: React.ReactNode;
  /** 0–100 progress for the bar; omit when the saved record has none
   *  (a legacy position) rather than showing a fabricated value. */
  percent?: number;
  /** Accessible name for the progress bar, e.g. "42% read". */
  percentLabel?: string;
  actionLabel: string;
  /** Accessible name for the action, naming the target it resumes. */
  actionAriaLabel: string;
  actionIcon: LucideIcon;
  onAction: () => void;
  className?: string;
}

export function ResumeStrip({
  icon: Icon,
  eyebrow,
  title,
  meta,
  percent,
  percentLabel,
  actionLabel,
  actionAriaLabel,
  actionIcon: ActionIcon,
  onAction,
  className,
}: ResumeStripProps) {
  return (
    <section
      aria-label={`${eyebrow}: ${title}`}
      className={cn(
        "flex flex-col gap-3 rounded-xl border border-warning/30 bg-warning/5 px-3.5 py-3 sm:flex-row sm:items-center",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <div
          aria-hidden="true"
          className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-warning/15 text-warning"
        >
          <Icon className="size-5" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-2xs font-semibold uppercase tracking-wider text-warning">{eyebrow}</p>
          <p className="truncate text-sm font-semibold text-foreground" title={title}>
            {/* Isolated run: the title keeps its own direction internally
                while the paragraph aligns to the UI's inline start. */}
            <span dir="auto" className="[unicode-bidi:isolate]">
              {title}
            </span>
          </p>
          {(meta || percent !== undefined) && (
            <div className="mt-1.5 flex items-center gap-2.5">
              {percent !== undefined && (
                <MetricBar
                  value={percent}
                  color="warning"
                  label={percentLabel ?? eyebrow}
                  className="w-20 shrink-0 sm:w-40"
                />
              )}
              {meta && (
                <span className="min-w-0 truncate text-2xs tabular-nums text-muted-foreground">
                  <span dir="auto" className="[unicode-bidi:isolate]">
                    {meta}
                  </span>
                </span>
              )}
            </div>
          )}
        </div>
      </div>
      <Button
        size="sm"
        aria-label={actionAriaLabel}
        className="min-h-11 w-full shrink-0 rounded-xl px-3.5 transition-transform motion-safe:active:scale-[0.97] sm:w-auto"
        onClick={onAction}
      >
        <ActionIcon aria-hidden="true" className="me-1.5 size-4" /> {actionLabel}
      </Button>
    </section>
  );
}
