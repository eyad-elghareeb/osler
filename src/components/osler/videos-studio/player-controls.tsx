"use client";

import * as React from "react";
import { CheckCircle2, ListVideo, ExternalLink, Minus, Plus, ChevronDown, Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { fmtRate } from "@/lib/osler/videos/playback";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { useI18n } from "../i18n-provider";

/* ── Playback rates ───────────────────────────────────────────────── */

/**
 * Speeds offered in the Plyr settings menu and the quick preset list.
 * Direct-file backends (mp4 / hls / r2 via Plyr) honor the full 0.25-4x
 * range through video.playbackRate. YouTube caps at 2x, so the YouTube
 * backend gets the capped subset — users never see a preset the player
 * cannot honor.
 */
export const PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4];
export const YT_MAX_RATE = 2;
export const YT_PLAYBACK_RATES = PLAYBACK_RATES.filter((r) => r <= YT_MAX_RATE);
export const SPEED_STEP = 0.1;

export function PlayerWatchedToggle({
  watched,
  onToggle,
  labelClassName,
  className,
}: {
  watched: boolean;
  onToggle: () => void;
  labelClassName?: string;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={watched}
      className={cn(
        "px-2.5 h-8 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors border",
        watched
          ? "bg-success-soft text-success border-success/30"
          : "text-muted-foreground hover:text-foreground hover:bg-muted/60 border-border",
        className,
      )}
      title={watched ? t("videos.markUnwatched") : t("videos.markWatched")}
    >
      <CheckCircle2 className="size-3.5" />
      <span className={labelClassName}>{t("videos.watched")}</span>
    </button>
  );
}

export function PlayerAutoplayToggle({
  autoplay,
  onToggle,
  labelClassName,
  className,
}: {
  autoplay: boolean;
  onToggle: () => void;
  labelClassName?: string;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={autoplay}
      className={cn(
        "px-2.5 h-8 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors border",
        autoplay
          ? "bg-primary/10 text-primary-bright border-primary/30"
          : "text-muted-foreground hover:text-foreground hover:bg-muted/60 border-border",
        className,
      )}
      title={t("videos.autoplay")}
    >
      <ListVideo className="size-3.5" />
      <span className={labelClassName}>{t("videos.autoplay")}</span>
    </button>
  );
}

/* ── Playback-speed quick control (−0.1 / rate / +0.1 + presets) ──
 *
 * One control drives both live backends, but each backend declares its own
 * ceiling via `presets`: Plyr offers the full 0.25–4× range, YouTube only
 * up to 2× (with a footnote saying so — the menu never implies a rate the
 * player can't honor). The center badge shows the current rate and resets
 * to the default (1×) on tap. Disabled (with an explanatory tooltip) in alt-host mode,
 * whose iframe exposes no live speed API — the saved rate is still passed
 * to its embed as `&speed=` on (re)load.
 */
export function PlayerSpeedControl({
  rate,
  presets,
  capNote,
  onStep,
  onReset,
  onPreset,
  disabled,
  disabledTitle,
  className,
}: {
  rate: number;
  presets: number[];
  capNote?: string;
  onStep: (delta: number) => void;
  onReset: () => void;
  onPreset: (rate: number) => void;
  disabled?: boolean;
  disabledTitle?: string;
  className?: string;
}) {
  const { t } = useI18n();
  const stepClass = cn(
    "size-7 rounded-xs flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/60 active:bg-muted/80 transition-colors",
    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
    "disabled:pointer-events-none disabled:opacity-50",
  );
  return (
    <div
      role="group"
      aria-label={t("videos.speed")}
      title={disabled ? disabledTitle : undefined}
      className={cn(
        "flex items-center gap-0.5 rounded-md border border-border h-8 px-0.5 bg-card",
        disabled && "opacity-60",
        className,
      )}
    >
      <button
        type="button"
        onClick={() => { haptic("selection"); onStep(-SPEED_STEP); }}
        disabled={disabled}
        aria-label={t("videos.speedDown")}
        title={t("videos.speedDown")}
        className={stepClass}
      >
        <Minus className="size-3.5" />
      </button>
      <button
        type="button"
        onClick={() => { haptic("light"); onReset(); }}
        disabled={disabled}
        aria-label={t("videos.speedReset")}
        title={t("videos.speedReset")}
        className="min-w-11 px-1 h-7 rounded-xs text-xs font-bold tabular-nums text-foreground hover:bg-muted/60 active:bg-muted/80 transition-colors disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        {fmtRate(rate)}
      </button>
      <button
        type="button"
        onClick={() => { haptic("selection"); onStep(SPEED_STEP); }}
        disabled={disabled}
        aria-label={t("videos.speedUp")}
        title={t("videos.speedUp")}
        className={stepClass}
      >
        <Plus className="size-3.5" />
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            aria-label={t("videos.speedPresets")}
            title={t("videos.speedPresets")}
            className={cn(stepClass)}
          >
            <ChevronDown className="size-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" aria-label={t("videos.speed")}>
          {presets.map((preset) => (
            <DropdownMenuItem key={preset} onClick={() => { haptic("selection"); onPreset(preset); }}>
              {fmtRate(preset)}
              {Math.abs(preset - rate) < 0.001 && <Check className="size-3.5 ms-auto" />}
            </DropdownMenuItem>
          ))}
          {capNote && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="max-w-48 whitespace-normal text-xs font-normal leading-snug text-muted-foreground">
                {capNote}
              </DropdownMenuLabel>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

export function PlayerSourceToggle({
  invidiousMode,
  onToggle,
  labelClassName,
  className,
}: {
  invidiousMode: boolean;
  onToggle: () => void;
  labelClassName?: string;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={invidiousMode}
      className={cn(
        "px-2.5 h-8 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors border",
        invidiousMode
          ? "bg-primary text-primary-foreground border-primary"
          : "text-muted-foreground hover:text-foreground hover:bg-muted/60 border-border",
        className,
      )}
      title={t("videos.switchPlayer")}
    >
      <ExternalLink className="size-3.5" />
      <span className={labelClassName}>{invidiousMode ? t("videos.altHost") : t("videos.standard")}</span>
    </button>
  );
}
