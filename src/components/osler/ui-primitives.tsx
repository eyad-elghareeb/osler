"use client";

/**
 * Osler shared UI primitives — the canonical building blocks for hub views.
 *
 * These components encode the design rules documented in `AGENTS.md →
 * Design System` and the adoption playbook in `docs/design-library-roadmap.md`.
 * Always prefer these over re-rolling the same Tailwind string in every
 * component.
 *
 * Components exposed:
 *   - <PageHeader>           eyebrow + title + subtitle (block or inline)
 *   - <SectionHeading>       small uppercase label that introduces a section
 *   - <EmptyState>           centered icon + title + body + optional actions
 *   - <LoadingState>         centered spinner + optional caption
 *   - <StatTile>             label + big value + optional icon, semantic colors
 *   - <Card> / <InteractiveCard>  thin wrappers that pin the canonical card recipe
 *   - <SegmentedControl>     Origin/Coss UI pattern — animated option toggle
 *   - <FormField>            Origin UI grouped field — label + control + hint/error
 *   - <Combobox>             Coss UI pattern — searchable select on existing Popover+Command
 *   - <PopoverForm>          Cult UI pattern — single/two-field inline form, no full dialog
 *   - <MetricBar>            compact labelled progress bar
 *   - <ChartCard>            wrapper for Recharts/TanStack chart surfaces
 *   - <ContentUnavailableState>  honest "couldn't load" surface for content hubs
 *   - <FormNotice>           inline error / warning / success line, with ARIA
 *
 * Why a separate file: every hub view (Dashboard, Learn, QBank, Flashcards,
 * OSCE, Videos, Profile, Settings) used to hand-roll its own version of
 * these patterns with slightly different padding / radius / typography.
 * Centralising them here makes future drift impossible.
 */

import * as React from "react";
import { Loader2, ChevronRight, Check, ChevronsUpDown, Construction, CloudOff, AlertTriangle, CheckCircle2, Info, type LucideIcon } from "lucide-react";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { m as Motion, AnimatePresence } from "framer-motion";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import {
  MOTION_TRANSITION,
  MOTION_SPRING,
  disclosureVariants,
  fadeUp,
  staggerContainer,
  pressFeedback,
} from "@/lib/osler/motion";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "./i18n-provider";
import { useDelayedShow } from "./ui-primitives/loading-delay";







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
          className="flex items-center gap-2 flex-1 min-w-0 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-md"
        >
          {Icon && <Icon className="size-4 text-muted-foreground shrink-0" />}
          <span className="text-sm font-semibold truncate">{label}</span>
          <Motion.span
            animate={{ rotate: open ? 90 : 0 }}
            transition={MOTION_TRANSITION.quick}
            className="ms-auto text-muted-foreground shrink-0"
            aria-hidden
          >
            <ChevronRight className="size-4" />
          </Motion.span>
        </button>
        {actions && <div className="flex items-center gap-1 shrink-0">{actions}</div>}
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <Motion.div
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


/* The swipeable sheets live in their own module — they carry their own
 * gesture state machine. Re-exported so every existing import works. */
export {
  SegmentedControl,
  type SegmentedOption,
  SelectableCard,
  Pill,
  ToolButton,
} from "./ui-primitives/controls";

export { PageHeader, SectionHeading, SectionLabel } from "./ui-primitives/headings";

export { SectionList, SectionItem } from "./ui-primitives/sections";

export { SwipeableSheetContent, SwipeableSideSheetContent } from "./ui-primitives/sheets";


/* Loading skeletons live in their own module; re-exported so every
 * existing import keeps working. */
export { SkeletonText, SkeletonCard, HubSkeleton } from "./ui-primitives/skeletons";


/* Form primitives live in their own module; re-exported so every
 * existing import keeps working. */
export { FormField, PopoverForm } from "./ui-primitives/forms";


/* Stat and card surfaces live in their own module; re-exported so every
 * existing import keeps working. */
export { StatTile, type StatTileProps, OslerCard, InteractiveCard } from "./ui-primitives/cards";


/* Data-display primitives live in their own module; re-exported so every
 * existing import keeps working. */
export { MetricBar, ChartCard } from "./ui-primitives/charts";

/* Whole-surface states live in their own module; re-exported so every
 * existing import keeps working. */
export {
  FormNotice,
  ContentUnavailableState,
  EmptyState,
  ComingSoonState,
  LoadingState,
} from "./ui-primitives/states";
