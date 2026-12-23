"use client";

import * as React from "react";
import type { LucideIcon } from "lucide-react";
import { Play } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { MetricBar } from "@/components/osler/ui-primitives";
import { haptic } from "@/lib/osler/native";

/**
 * The hub "next action" strip: one resumable/due thing, named, with the
 * button that starts it — the same recipe as the QBank resume strip
 * (home-view.tsx), shared so the flashcard and OSCE hubs greet a returning
 * student with the next step instead of a catalogue. In-flow (never a
 * floating bar), so the page's own safe-area padding owns the insets; the
 * only motion is the press scale, dropped under reduced-motion.
 */
export function NextActionStrip({
  icon: Icon,
  eyebrow,
  title,
  titleLang,
  description,
  progress,
  actionLabel,
  actionAriaLabel,
  onAction,
  tone = "warning",
  className,
}: {
  icon: LucideIcon;
  /** Small uppercase kicker naming the kind of next action. */
  eyebrow: string;
  title: string;
  /** Language of the title when it is content, not UI copy. Alignment stays
   *  at the UI's inline start; unicode-bidi plaintext orders the title's own
   *  runs, so an English pack name in the Arabic UI sits under its eyebrow
   *  instead of jumping to the opposite edge. */
  titleLang?: string;
  description?: string;
  /** Optional completion meter (value 0–100) with its spoken label + detail. */
  progress?: { value: number; label: string; detail: string };
  actionLabel: string;
  /** Full spoken name for the button when the visible label is terse. */
  actionAriaLabel?: string;
  onAction: () => void;
  tone?: "warning" | "primary";
  className?: string;
}) {
  const warning = tone === "warning";
  return (
    <section
      aria-label={`${eyebrow}: ${title}`}
      className={cn(
        "flex flex-wrap items-center gap-3 rounded-xl border px-3.5 py-3",
        warning ? "border-warning/30 bg-warning/5" : "border-primary/30 bg-primary/5",
        className,
      )}
    >
      <div
        aria-hidden
        className={cn(
          "flex size-10 shrink-0 items-center justify-center rounded-xl",
          warning ? "bg-warning/15 text-warning" : "bg-primary/10 text-primary",
        )}
      >
        <Icon className="size-5" />
      </div>
      <div className="min-w-48 flex-1">
        <p
          className={cn(
            "text-2xs font-semibold uppercase tracking-wider",
            warning ? "text-warning" : "text-primary-bright",
          )}
        >
          {eyebrow}
        </p>
        <p className="truncate text-sm font-semibold text-foreground" title={title}>
          {/* Isolated run: the title keeps its own direction internally while
              the paragraph aligns to the UI's inline start. */}
          <span dir="auto" lang={titleLang} className="[unicode-bidi:isolate]">
            {title}
          </span>
        </p>
        {description && (
          <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">{description}</p>
        )}
        {progress && (
          <div className="mt-1.5 flex items-center gap-2.5">
            <MetricBar
              value={progress.value}
              color={warning ? "warning" : "primary"}
              label={progress.label}
              className="flex-1"
            />
            <span className="whitespace-nowrap text-2xs tabular-nums text-muted-foreground">
              {progress.detail}
            </span>
          </div>
        )}
      </div>
      <Button
        size="lg"
        aria-label={actionAriaLabel ?? actionLabel}
        className="min-h-11 w-full shrink-0 rounded-xl transition-transform active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 sm:w-auto"
        onClick={() => {
          haptic("selection");
          onAction();
        }}
      >
        <Play aria-hidden className="me-1.5 size-4" />
        {actionLabel}
      </Button>
    </section>
  );
}
