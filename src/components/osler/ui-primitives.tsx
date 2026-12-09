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








export { AnimatedDisclosure, PackSheetHeader, PackSheetFooter } from "./ui-primitives/overlays";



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
