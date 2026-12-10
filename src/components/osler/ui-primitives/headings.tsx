"use client";

/**
 * Headings and page chrome — PageHeader, SectionHeading and SectionLabel, split
 * out of ui-primitives.tsx (verbatim, no behaviour change).
 *
 * These are the top of every screen: the page title block, the section heading
 * with an optional action, and the small uppercase label.
 * `ui-primitives.tsx` re-exports them, so every existing import keeps working.
 */

import * as React from "react";
import { type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/* ─── PageHeader ─────────────────────────────────────────────────────── */

interface PageHeaderProps {
  /** Small uppercase label above the title. Optional. */
  eyebrow?: React.ReactNode;
  /** Optional icon rendered inside the eyebrow (typically a tiny lucide icon). */
  eyebrowIcon?: LucideIcon;
  /** The page H1. Required. */
  title: React.ReactNode;
  /** One-line muted subtitle below the title. Optional. */
  subtitle?: React.ReactNode;
  /** Inline variant: icon chip + title + subtitle in a row instead of stacked. */
  inline?: boolean;
  /** Icon chip rendered to the start of the inline header. Ignored when not inline. */
  inlineIcon?: LucideIcon;
  /** Accent color for the inline icon chip (CSS color string). Defaults to `var(--primary)`. */
  inlineIconColor?: string;
  /** Optional right-aligned actions (buttons, badges, etc.). */
  actions?: React.ReactNode;
  /** Inline variant only: on phones (<640px) the actions drop to their own row
   *  below the title so a wide button set never squeezes the heading. */
  stackActions?: boolean;
  className?: string;
}

export function PageHeader({
  eyebrow,
  eyebrowIcon: EyebrowIcon,
  title,
  subtitle,
  inline = false,
  inlineIcon: InlineIcon,
  inlineIconColor,
  actions,
  stackActions = false,
  className,
}: PageHeaderProps) {
  if (inline) {
    return (
      <div
        className={cn(
          "osler-page-header--inline",
          stackActions && "osler-page-header--inline--stack",
          className
        )}
      >
        {InlineIcon && (
          <div
            className="size-10 rounded-xl flex items-center justify-center shrink-0 border"
            style={{
              backgroundColor: `color-mix(in oklch, ${inlineIconColor ?? "var(--primary)"} 12%, transparent)`,
              borderColor: `color-mix(in oklch, ${inlineIconColor ?? "var(--primary)"} 30%, transparent)`,
              color: inlineIconColor ?? "var(--primary)",
            }}
          >
            <InlineIcon className="size-5" />
          </div>
        )}
        <div className="min-w-0 flex-1">
          {eyebrow && (
            <p className="osler-page-header__eyebrow">
              {EyebrowIcon && <EyebrowIcon className="size-3" />}
              {eyebrow}
            </p>
          )}
          <h1 className="osler-page-header__title">{title}</h1>
          {subtitle && <p className="osler-page-header__subtitle">{subtitle}</p>}
        </div>
        {actions && (
          <div
            className={cn(
              "osler-page-header__actions",
              stackActions && "osler-page-header__actions--stack"
            )}
          >
            {actions}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className={cn("osler-page-header", className)}>
      {eyebrow && (
        <p className="osler-page-header__eyebrow">
          {EyebrowIcon && <EyebrowIcon className="size-3" />}
          {eyebrow}
        </p>
      )}
      <h1 className="osler-page-header__title">{title}</h1>
      {subtitle && <p className="osler-page-header__subtitle">{subtitle}</p>}
      {actions && <div className="flex items-center gap-2 mt-3">{actions}</div>}
    </div>
  );
}

/* ─── SectionHeading ────────────────────────────────────────────────── */

interface SectionHeadingProps {
  /** Optional icon rendered before the label. */
  icon?: LucideIcon;
  children: React.ReactNode;
  /** Optional right-aligned actions (e.g. "View all" link). */
  actions?: React.ReactNode;
  /** Optional numbered circle (1, 2, 3…) shown before the label. Renders a
   *  small `size-5 rounded-full bg-primary/10 text-primary` chip. Use for
   *  stepped flows where the order matters (Create Test, onboarding). */
  number?: number;
  /** Optional muted description shown below the label. */
  description?: React.ReactNode;
  className?: string;
}

export function SectionHeading({ icon: Icon, children, actions, number, description, className }: SectionHeadingProps) {
  const label = (
    <h2 className="osler-section-heading mb-0 flex items-center gap-2">
      {typeof number === "number" && (
        <span className="inline-flex size-5 items-center justify-center rounded-full bg-primary/10 text-2xs font-bold tabular-nums text-primary shrink-0">
          {number}
        </span>
      )}
      {Icon && <Icon className="size-4" />}
      <span>{children}</span>
    </h2>
  );
  const block = description ? (
    <div>
      {label}
      <p className="text-xs text-muted-foreground mt-1">{description}</p>
    </div>
  ) : label;

  if (actions) {
    return (
      <div className={cn("flex items-center justify-between mb-3 gap-3", className)}>
        {block}
        {actions}
      </div>
    );
  }
  return (
    <div className={cn(description ? "mb-3" : void 0, className)}>
      {block}
    </div>
  );
}

/* ─── SectionLabel ────────────────────────────────────────────────────
 * Tiny uppercase label used inside cards/dialogs where a full SectionHeading
 * is too heavy. Replaces ad-hoc `<div className="mb-2 flex items-center gap-1.5
 * text-xs font-semibold uppercase tracking-wider text-muted-foreground">`
 * strings scattered across the app.
 */

interface SectionLabelProps {
  icon?: LucideIcon;
  children: React.ReactNode;
  className?: string;
}

export function SectionLabel({ icon: Icon, children, className }: SectionLabelProps) {
  return (
    <div className={cn("mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground", className)}>
      {Icon && <Icon className="size-3.5 text-primary" />}
      {children}
    </div>
  );
}
