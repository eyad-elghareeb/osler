"use client";

/**
 * Overlays and sheet chrome — AnimatedDisclosure, PackSheetHeader and
 * PackSheetFooter, split out of ui-primitives.tsx (verbatim, no behaviour
 * change).
 *
 * The last primitives that were still declared in the entry point: the
 * height-animated disclosure and the pack sheet's header/footer rows.
 * `ui-primitives.tsx` re-exports them, so every existing import keeps working.
 */

import * as React from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";
import { m as Motion, AnimatePresence } from "framer-motion";
import { cn } from "@/lib/utils";
import { MOTION_TRANSITION, disclosureVariants } from "@/lib/osler/motion";
import { useI18n } from "@/components/osler/i18n-provider";

/* ─── AnimatedDisclosure (Motion Primitives pattern) ──────────────────
 * Adapts the Motion Primitives "disclosure" pattern: an inline header
 * button that toggles a smooth height + opacity transition on the body.
 * Use for Settings sections, QBank explanation panels, and any
 * expandable content where Accordion (which is one-of-many) is too
 * restrictive.
 *
 * Pattern source: `docs/design-library-roadmap.md` § "Establish an
 * interaction layer" — disclosure is listed as a high-value first
 * candidate.
 */

interface AnimatedDisclosureProps {
  /** Visible label for the trigger. */
  label: React.ReactNode;
  /** Optional icon rendered before the label. */
  icon?: LucideIcon;
  /** Controlled open state. When omitted, the component is uncontrolled. */
  open?: boolean;
  /** Initial open state for uncontrolled usage. Defaults to false. */
  defaultOpen?: boolean;
  /** Called when the open state changes. */
  onOpenChange?: (open: boolean) => void;
  /** Optional right-aligned actions rendered in the header (e.g. a "Edit" button). */
  actions?: React.ReactNode;
  /** The expandable content. */
  children: React.ReactNode;
  className?: string;
}

export function AnimatedDisclosure({
  label,
  icon: Icon,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  actions,
  children,
  className,
}: AnimatedDisclosureProps) {
  const { rtl } = useI18n();
  const regionId = `disclosure-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [internalOpen, setInternalOpen] = React.useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : internalOpen;

  const toggle = React.useCallback(() => {
    const next = !open;
    if (!isControlled) setInternalOpen(next);
    onOpenChange?.(next);
  }, [open, isControlled, onOpenChange]);

  return (
    <div className={cn("osler-card--default", className)}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          aria-controls={open ? regionId : undefined}
          className="flex items-center gap-2 flex-1 min-w-0 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-md"
        >
          {Icon && <Icon className="size-4 text-muted-foreground shrink-0" />}
          <span className="text-sm font-semibold truncate">{label}</span>
          {/* Closed points along the reading direction (right in English,
              left in Arabic); open points down in both. The icon mirrors
              with rtl-flip-x, so the wrapper rotation must reverse too —
              flipping the icon alone under a +90 wrapper points it up. */}
          <Motion.span
            animate={{ rotate: open ? (rtl ? -90 : 90) : 0 }}
            transition={MOTION_TRANSITION.quick}
            className="ms-auto text-muted-foreground shrink-0"
            aria-hidden
          >
            <ChevronRight className="size-4 rtl-flip-x" />
          </Motion.span>
        </button>
        {actions && <div className="flex items-center gap-1 shrink-0">{actions}</div>}
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <Motion.div
            id={regionId}
            key="content"
            variants={disclosureVariants}
            initial="hidden"
            animate="visible"
            exit="exit"
            className="overflow-hidden"
          >
            <div className="mt-3 pt-3 border-t border-border">{children}</div>
          </Motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}





/* ─── PackSheetHeader / PackSheetFooter ───────────────────────────────
 * Shared chrome for the right-side sheets that show pack-scoped content
 * (TrackerPreviewSheet, SessionsSheet, future Wrong-Only review sheet).
 * Renders the canonical sticky header with optional icon chip + count
 * badges, and an optional sticky footer with actions. Both use the same
 * `bg-card/60 backdrop-blur-md` recipe so the sheet reads as one surface.
 */

interface PackSheetHeaderProps {
  icon?: LucideIcon;
  iconColor?: string;
  title: React.ReactNode;
  meta?: React.ReactNode;
  badges?: React.ReactNode;
  className?: string;
}

export function PackSheetHeader({ icon: Icon, iconColor, title, meta, badges, className }: PackSheetHeaderProps) {
  return (
    <header className={cn("safe-pt flex h-[calc(3rem+var(--osler-top-inset,0px))] shrink-0 items-center gap-2 border-b border-border bg-card/60 px-4 pe-12 backdrop-blur-md", className)}>
      {/* Height grows with the notch (content row stays 48px): side sheets
          reach the viewport top on phones, and h-12 + safe-pt alone would
          crush the header on notched iPhones. */}
      {Icon && (
        <span
          className="flex size-7 shrink-0 items-center justify-center rounded-lg"
          style={{
            backgroundColor: iconColor ? `color-mix(in oklch, ${iconColor} 12%, transparent)` : "color-mix(in oklch, var(--primary) 12%, transparent)",
            color: iconColor ?? "var(--primary)",
          }}
        >
          <Icon className="size-3.5" />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-sm font-semibold">{title}</h2>
        {meta && <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">{meta}</div>}
      </div>
      {badges && <div className="flex shrink-0 items-center gap-1.5">{badges}</div>}
    </header>
  );
}

interface PackSheetFooterProps {
  children: React.ReactNode;
  className?: string;
}

export function PackSheetFooter({ children, className }: PackSheetFooterProps) {
  return (
    <footer className={cn("shrink-0 border-t border-border bg-card/60 p-4 pb-[min(max(env(safe-area-inset-bottom),1rem),2.5rem)] backdrop-blur-md", className)}>
      {children}
    </footer>
  );
}
