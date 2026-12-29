"use client";

/**
 * Controls — SegmentedControl, SelectableCard, Pill and ToolButton, split out
 * of ui-primitives.tsx (verbatim, no behaviour change).
 *
 * The small interactive pieces: an animated option toggle, a card that behaves
 * like a radio, a status pill, and the square tool button.
 * `ui-primitives.tsx` re-exports them, so every existing import keeps working.
 */

import * as React from "react";
import { type LucideIcon } from "lucide-react";
import { m as Motion } from "framer-motion";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { MOTION_SPRING, pressFeedback } from "@/lib/osler/motion";
import { rovingKeyDown } from "@/lib/osler/roving-focus";

/* ─── SegmentedControl ────────────────────────────────────────────────
 * Origin/Coss UI pattern, adapted to Osler tokens. A compact option
 * toggle with a sliding thumb driven by Framer Motion `layout`. Use for
 * 2–4 mutually exclusive options in Settings, QBank setup, and Profile.
 * Pattern source: docs/design-library-roadmap.md § "Upgrade form ergonomics"
 */

export interface SegmentedOption<T extends string = string> {
  /** Unique value for this option. */
  value: T;
  /** Visible label. */
  label: React.ReactNode;
  /** Optional icon rendered before the label. */
  icon?: LucideIcon;
  /** Disable this option. */
  disabled?: boolean;
}

interface SegmentedControlProps<T extends string = string> {
  /** Available options. */
  options: SegmentedOption<T>[];
  /** Currently selected value. */
  value: T;
  /** Called when the user picks an option. */
  onChange: (value: T) => void;
  /** Optional accessible label for the group. */
  label?: string;
  /** Stretch to fill the parent width. */
  fullWidth?: boolean;
  className?: string;
}

export function SegmentedControl<T extends string = string>({
  options,
  value,
  onChange,
  label,
  fullWidth = false,
  className,
}: SegmentedControlProps<T>) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      onKeyDown={rovingKeyDown('[role="radio"]')}
      className={cn("osler-segmented relative w-fit max-w-full flex-none", fullWidth && "w-full flex-auto", className)}
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        const Icon = opt.icon;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            disabled={opt.disabled}
            onClick={() => !opt.disabled && onChange(opt.value)}
            className={cn(
              "osler-segmented__item relative z-10",
              fullWidth && "flex-1",
            )}
          >
            {selected && (
              <Motion.span
                layoutId={`seg-thumb-${label ?? "anon"}`}
                className="osler-segmented__thumb"
                transition={MOTION_SPRING.push}
              />
            )}
            {Icon && <Icon className="size-3.5" />}
            <span>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/* ─── SelectableCard ──────────────────────────────────────────────────
 * The single canonical "selectable card" pattern. Replaces ChoiceCard,
 * ModeCard, LayoutOption, theme buttons, and the inline mode toggle —
 * every "card you tap to pick an option" in the app.
 *
 * Active state: border-primary + bg-primary/5 + shadow-e1 (subtle lift).
 * Inactive state: border-border + bg-card + hover:border-primary/40.
 * Press feedback: scale 0.98 on tap (respects reduced motion via framer).
 */

interface SelectableCardProps {
  active: boolean;
  onClick: () => void;
  /** Optional lucide icon rendered in a leading chip. */
  icon?: LucideIcon;
  /** Card title. */
  label: React.ReactNode;
  /** Optional muted description. */
  description?: React.ReactNode;
  /** Optional leading content rendered in place of the icon chip (e.g. a
   *  preview swatch). */
  leading?: React.ReactNode;
  /** Optional trailing content (e.g. a checkmark or count). */
  trailing?: React.ReactNode;
  /** Disable the card. */
  disabled?: boolean;
  /** Stretch to fill the parent width. */
  fullWidth?: boolean;
  className?: string;
  "aria-label"?: string;
}

export function SelectableCard({
  active,
  onClick,
  icon: Icon,
  label,
  description,
  leading,
  trailing,
  disabled,
  fullWidth,
  className,
  ...rest
}: SelectableCardProps) {
  return (
    <Motion.button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
      variants={pressFeedback}
      initial="rest"
      whileTap="press"
      className={cn(
        "flex items-start gap-2.5 rounded-xl border p-3 text-start transition-[border-color,box-shadow,background-color,transform,width] duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
        fullWidth && "w-full",
        active
          ? "border-primary bg-primary/5 shadow-e1"
          : "border-border bg-card hover:border-primary/40 hover:bg-primary/[0.02] hover:shadow-e1",
        disabled && "opacity-50 pointer-events-none",
        className,
      )}
      {...rest}
    >
      {leading}
      {Icon && !leading && (
        <span
          className={cn(
            "flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors duration-200",
            active ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground",
          )}
        >
          <Icon className="size-4" />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block text-xs font-semibold">{label}</span>
        {description && (
          <span className="mt-0.5 block text-2xs leading-snug text-muted-foreground">{description}</span>
        )}
      </span>
      {trailing}
    </Motion.button>
  );
}

/* ─── Pill ────────────────────────────────────────────────────────────
 * The single canonical "selectable pill" pattern. Replaces the tag pills,
 * only-mode pills, font buttons, alignment buttons, and every other
 * `inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border`
 * variant in the app.
 *
 * Active: border-primary + bg-primary/10 + text-primary.
 * Inactive: border-border + bg-card + hover:border-primary/40.
 */

interface PillProps {
  active: boolean;
  onClick: () => void;
  icon?: LucideIcon;
  children: React.ReactNode;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}

export function Pill({ active, onClick, icon: Icon, children, disabled, className, ...rest }: PillProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-[border-color,box-shadow,background-color,transform,width] duration-150 active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
        active
          ? "border-primary bg-primary/10 text-primary-bright"
          : "border-border bg-card text-foreground hover:border-primary/40",
        disabled && "opacity-50 pointer-events-none",
        className,
      )}
      {...rest}
    >
      {Icon && <Icon className="size-3.5" />}
      {children}
    </button>
  );
}

/* ─── ToolButton ──────────────────────────────────────────────────────
 * Unified icon-button for the session action bars and tool menus. Active
 * state is always `border-primary bg-primary/10 text-primary`; inactive is
 * `border-border hover:bg-muted/60`. Stops the three-way split between
 * desktop outline buttons, header primary-foreground buttons, and the
 * SessionToolRow check-mark pattern.
 */

interface ToolButtonProps {
  onClick: () => void;
  icon: LucideIcon;
  active?: boolean;
  title?: string;
  "aria-label"?: string;
  "aria-pressed"?: boolean;
  disabled?: boolean;
  size?: "sm" | "icon" | "iconSm";
  variant?: "outline" | "ghost";
  className?: string;
}

export function ToolButton({
  onClick,
  icon: Icon,
  active,
  title,
  disabled,
  size = "sm",
  variant = "outline",
  className,
  ...rest
}: ToolButtonProps) {
  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={cn(
        "h-9 w-9 shrink-0 rounded-lg px-0 flex items-center justify-center transition-colors",
        active && "border-primary bg-primary/10 text-primary-bright hover:bg-primary/15 hover:text-primary-bright",
        className,
      )}
      {...rest}
    >
      <Icon className="size-4" />
    </Button>
  );
}
