"use client";

import * as React from "react";
import type { LucideIcon } from "lucide-react";
import { Loader2, Play } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { MetricBar } from "@/components/osler/ui-primitives";
import { haptic } from "@/lib/osler/native";

/**
 * The one hub "next action" strip: one resumable/due/suggested thing,
 * named, with the button that starts it. Every hub (Q-Bank, flashcards,
 * OSCE, library, video) renders it LAST, under its content — the
 * catalogue leads, the suggestion closes the page. Callers own the data
 * and the target;
 * this owns the shape. In-flow (never a floating bar), so the page's own
 * safe-area padding owns the insets; the only motion is the press scale,
 * dropped under reduced-motion. On a phone the action wraps to its own
 * full-width row — side by side, the button starves the title and meta
 * into ellipses, which defeats the strip's one job of naming the place.
 *
 * Tones: `warning` = work in progress / due, `primary` = a suggestion
 * with nothing started, `neutral` = a quieter suggestion card (weakest
 * topic) that must not out-shout the resume row above it.
 */
export function NextActionStrip({
  icon: Icon,
  eyebrow,
  eyebrowIcon: EyebrowIcon,
  title,
  titleLang,
  description,
  descriptionClassName,
  progress,
  actionLabel,
  actionAriaLabel,
  actionIcon: ActionIcon = Play,
  actionVariant = "default",
  actionBusy = false,
  actionDisabled = false,
  onAction,
  tone = "warning",
  className,
}: {
  icon: LucideIcon;
  /** Small uppercase kicker naming the kind of next action. */
  eyebrow: string;
  /** Optional glyph before the eyebrow (the weakest-topic target). */
  eyebrowIcon?: LucideIcon;
  title: string;
  /** Language of the title when it is content, not UI copy. Alignment stays
   *  at the UI's inline start; unicode-bidi plaintext orders the title's own
   *  runs, so an English pack name in the Arabic UI sits under its eyebrow
   *  instead of jumping to the opposite edge. */
  titleLang?: string;
  /** Meta line under the title (counts, chapter, accuracy…). Omit when the
   *  progress detail already says it. */
  description?: React.ReactNode;
  descriptionClassName?: string;
  /** Optional completion meter (value 0–100) with its spoken label + detail.
   *  Omit when the saved record has no honest percent (a legacy position)
   *  rather than showing a fabricated value. */
  progress?: { value: number; label: string; detail: React.ReactNode };
  actionLabel: string;
  /** Full spoken name for the button when the visible label is terse. */
  actionAriaLabel?: string;
  /** Glyph inside the action; `null` for a label-only action. */
  actionIcon?: LucideIcon | null;
  actionVariant?: "default" | "outline";
  /** Async start in flight: spinner replaces the glyph, button disabled. */
  actionBusy?: boolean;
  actionDisabled?: boolean;
  onAction: () => void;
  tone?: "warning" | "primary" | "neutral";
  className?: string;
}) {
  const warning = tone === "warning";
  const neutral = tone === "neutral";
  return (
    <section
      aria-label={`${eyebrow}: ${title}`}
      className={cn(
        "flex flex-wrap items-center gap-3 rounded-xl border px-3.5 py-3",
        warning
          ? "border-warning/30 bg-warning/5"
          : neutral
            ? "border-border bg-card"
            : "border-primary/30 bg-primary/5",
        className,
      )}
    >
      <div
        aria-hidden
        className={cn(
          "flex size-10 shrink-0 items-center justify-center rounded-xl",
          warning
            ? "bg-warning/15 text-warning"
            : neutral
              ? "bg-primary-soft text-primary"
              : "bg-primary/10 text-primary",
        )}
      >
        <Icon className="size-5" />
      </div>
      <div className="min-w-48 flex-1">
        <p
          className={cn(
            "flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider",
            warning ? "text-warning" : neutral ? "text-muted-foreground" : "text-primary-bright",
          )}
        >
          {EyebrowIcon && <EyebrowIcon aria-hidden className="size-3.5" />}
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
          <p
            className={cn(
              "mt-0.5 truncate text-xs tabular-nums text-muted-foreground",
              descriptionClassName,
            )}
          >
            <span dir="auto" className="[unicode-bidi:isolate]">
              {description}
            </span>
          </p>
        )}
        {progress && (
          <div className="mt-1.5 flex items-center gap-2.5">
            <MetricBar
              value={progress.value}
              color={warning ? "warning" : "primary"}
              label={progress.label}
              className="flex-1"
            />
            <span className="min-w-0 truncate text-2xs tabular-nums text-muted-foreground">
              <span dir="auto" className="[unicode-bidi:isolate]">
                {progress.detail}
              </span>
            </span>
          </div>
        )}
      </div>
      <Button
        size="lg"
        variant={actionVariant}
        disabled={actionDisabled || actionBusy}
        aria-busy={actionBusy || undefined}
        aria-label={actionAriaLabel ?? actionLabel}
        className="min-h-11 w-full shrink-0 rounded-xl transition-transform active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 sm:w-auto"
        onClick={() => {
          haptic("selection");
          onAction();
        }}
      >
        {actionBusy ? (
          <Loader2 aria-hidden className="me-1.5 size-4 animate-spin motion-reduce:animate-none" />
        ) : (
          ActionIcon && <ActionIcon aria-hidden className="me-1.5 size-4" />
        )}
        {actionLabel}
      </Button>
    </section>
  );
}
