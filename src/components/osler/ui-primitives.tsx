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
import { Loader2, ChevronRight, Check, ChevronsUpDown, Construction, CloudOff, X as XIcon, AlertTriangle, CheckCircle2, Info, type LucideIcon } from "lucide-react";
import * as SheetPrimitive from "@radix-ui/react-dialog";
import { SheetOverlay, SheetPortal } from "@/components/ui/sheet";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import {
  Command,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
} from "@/components/ui/command";
import { m as Motion, AnimatePresence, useMotionValue, useReducedMotion } from "framer-motion";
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
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "./i18n-provider";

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
        <span className="inline-flex size-5 items-center justify-center rounded-full bg-primary/10 text-[11px] font-bold tabular-nums text-primary shrink-0">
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

/* ─── ContentUnavailableState ───────────────────────────────────────── */

/**
 * What a content hub shows when its manifest fetch FAILED, as opposed to
 * legitimately having no content.
 *
 * These two states used to be indistinguishable: a failed fetch left the tree
 * empty, so QBank / Flashcards / OSCE / Videos painted the same "nothing here
 * yet" empty state a brand-new instance paints. On a flaky connection that read
 * as a broken, blank page with no way to tell what went wrong — the reported
 * "navigate and get an empty page" symptom. This surface names the failure and
 * offers the one action that can fix it.
 *
 * The copy deliberately does not branch on `navigator.onLine`: that boolean
 * lies on iOS after sleep and network switches, so a message chosen from it
 * can contradict what just happened.
 */
/**
 * One inline status line for a form: error, warning, success or info.
 *
 * Every failure surface used to hand-roll this, and they were all bare 12px
 * coloured text — no icon, no container, and no ARIA. So a failed sign-in, a
 * rejected account deletion and a revoked session all looked like a footnote,
 * and a screen reader announced none of them. Four sites, four slightly
 * different renderings.
 *
 * `role="alert"` on the error so it is announced the moment it renders;
 * `aria-live="polite"` on the softer tones, which are confirmations rather than
 * interruptions. The label is the status colour on that colour's own soft tint
 * — the documented badge pairing, not a fill.
 */
export function FormNotice({
  tone,
  message,
  className,
}: {
  tone: "error" | "warning" | "success" | "info";
  message: React.ReactNode;
  className?: string;
}) {
  if (!message) return null;
  const Icon =
    tone === "error" ? AlertTriangle : tone === "warning" ? AlertTriangle : tone === "success" ? CheckCircle2 : Info;
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      aria-live={tone === "error" ? "assertive" : "polite"}
      className={cn(
        "flex items-start gap-2 rounded-lg border px-3 py-2 text-xs",
        tone === "error" && "border-destructive/30 bg-destructive-soft text-destructive",
        tone === "warning" && "border-warning/30 bg-warning-soft text-warning",
        tone === "success" && "border-success/30 bg-success-soft text-success",
        tone === "info" && "border-info/30 bg-info-soft text-info",
        className,
      )}
    >
      <Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0">{message}</span>
    </div>
  );
}

export function ContentUnavailableState({
  onRetry,
  className,
}: {
  /** Re-runs the hub's own loader. Omit to hide the retry action. */
  onRetry?: () => void;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <EmptyState
      icon={CloudOff}
      title={t("content.unavailable.title")}
      description={t("content.unavailable.body")}
      className={className}
      actions={
        onRetry ? (
          <Button
            variant="outline"
            onClick={() => {
              haptic("light");
              onRetry();
            }}
          >
            {t("common.retry")}
          </Button>
        ) : undefined
      }
    />
  );
}

/* ─── EmptyState ────────────────────────────────────────────────────── */
interface EmptyStateProps {
  /** Lucide icon component shown inside the muted circle. */
  icon?: LucideIcon;
  /** Bold one-line title. */
  title: React.ReactNode;
  /** Optional muted body text. */
  description?: React.ReactNode;
  /** Optional call-to-action rendered below the body. */
  actions?: React.ReactNode;
  className?: string;
}

export function EmptyState({ icon: Icon, title, description, actions, className }: EmptyStateProps) {
  return (
    <Motion.div
      className={cn("osler-empty", className)}
      initial="hidden"
      animate="visible"
      variants={{
        hidden: {},
        visible: { transition: { staggerChildren: 0.06, delayChildren: 0.04 } },
      }}
    >
      {Icon && (
        <Motion.div
          className="osler-empty__icon"
          variants={{
            hidden: { opacity: 0, scale: 0.85, y: 4 },
            visible: {
              opacity: 1,
              scale: 1,
              y: 0,
              transition: MOTION_SPRING.push,
            },
          }}
        >
          <Icon className="size-6" />
        </Motion.div>
      )}
      <Motion.h3
        className="osler-empty__title"
        variants={{
          hidden: { opacity: 0, y: 4 },
          visible: { opacity: 1, y: 0, transition: MOTION_TRANSITION.base },
        }}
      >
        {title}
      </Motion.h3>
      {description && (
        <Motion.p
          className="osler-empty__body"
          variants={{
            hidden: { opacity: 0, y: 4 },
            visible: { opacity: 1, y: 0, transition: MOTION_TRANSITION.base },
          }}
        >
          {description}
        </Motion.p>
      )}
      {actions && (
        <Motion.div
          className="flex items-center gap-2 mt-2"
          variants={{
            hidden: { opacity: 0, y: 4 },
            visible: { opacity: 1, y: 0, transition: MOTION_TRANSITION.base },
          }}
        >
          {actions}
        </Motion.div>
      )}
    </Motion.div>
  );
}

/* ─── ComingSoonState ───────────────────────────────────────────────── */

interface ComingSoonStateProps {
  /** Optional lucide icon override (defaults to Construction). */
  icon?: LucideIcon;
  /** Optional title override (defaults to the shared "Coming soon" label). */
  title?: React.ReactNode;
  /** Optional description override. */
  description?: React.ReactNode;
  className?: string;
}

/**
 * ComingSoonState — the canonical empty state for modules/sections whose
 * content has not been published yet. Distinguishes "this space is empty
 * because nothing ships here yet" from the user-facing "no results" case
 * handled by <EmptyState>.
 */
export function ComingSoonState({ icon: Icon = Construction, title, description, className }: ComingSoonStateProps) {
  const { t } = useI18n();
  return (
    <EmptyState
      icon={Icon}
      title={title ?? t("common.comingSoon")}
      description={description ?? t("common.comingSoonDesc")}
      className={className}
    />
  );
}

/* ─── LoadingState ──────────────────────────────────────────────────── */

/**
 * Suppress sub-threshold loading flashes: hub data usually resolves from the
 * in-memory tree cache or the service worker in milliseconds, and mounting a
 * spinner/skeleton for a single frame reads as flickering on every route
 * switch. When `delayMs` elapses before the parent unmounts us, we render;
 * genuine loads are unaffected (120ms is imperceptible there).
 */
function useDelayedShow(delayMs: number): boolean {
  const [show, setShow] = React.useState(delayMs <= 0);
  React.useEffect(() => {
    if (delayMs <= 0) {
      setShow(true);
      return;
    }
    setShow(false);
    const t = setTimeout(() => setShow(true), delayMs);
    return () => clearTimeout(t);
  }, [delayMs]);
  return show;
}

interface LoadingStateProps {
  /** Optional caption shown below the spinner. */
  label?: React.ReactNode;
  /** Spinner size in pixels. Defaults to 24 (size-6). */
  size?: "sm" | "md" | "lg";
  className?: string;
  /**
   * Milliseconds to wait before painting. Defaults to 120 so cache-speed
   * loads never flash a spinner on route switches. Pass 0 to show immediately.
   */
  delayMs?: number;
}

export function LoadingState({ label, size = "md", className, delayMs = 120 }: LoadingStateProps) {
  const show = useDelayedShow(delayMs);
  if (!show) return null;
  const sz = size === "sm" ? "size-5" : size === "lg" ? "size-7" : "size-6";
  return (
    <Motion.div
      className={cn("osler-loading", className)}
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={MOTION_TRANSITION.base}
    >
      <Loader2 className={cn(sz, "animate-spin text-muted-foreground")} />
      {label && <span className="text-sm text-muted-foreground">{label}</span>}
    </Motion.div>
  );
}

/* ─── StatTile ──────────────────────────────────────────────────────── */

export interface StatTileProps {
  label: React.ReactNode;
  value: React.ReactNode;
  icon?: LucideIcon;
  /** Semantic accent color for the icon. Defaults to `text-primary`. */
  color?: "primary" | "success" | "warning" | "destructive" | "info";
  /** Compact variant — use in 3-column dense grids (QBank/Flashcard hubs). */
  compact?: boolean;
  /**
   * Optional trend indicator rendered beside the value — typically a
   * `<SparkTrend>` from `analytics-spark.tsx`. Omit entirely rather
   * than passing one for a tile that has no time-series backing it; this
   * is additive polish, not a required part of the tile.
   */
  trend?: React.ReactNode;
  /** Optional content pinned below the value row (e.g. a `<MetricBar>`). */
  footer?: React.ReactNode;
  onClick?: () => void;
  className?: string;
  /**
   * When set, the enter animation plays only the first time this key mounts
   * per page load; revisits mount settled. Use for hub stat grids that
   * remount on every tab switch — replaying the fade on each visit reads
   * as flashing. One-time reveals omit it and always play.
   */
  playOnceKey?: string;
}

/** Keys whose tile entrance already played this page load. */
const playedTileKeys = new Set<string>();

const STAT_TILE_COLOR: Record<NonNullable<StatTileProps["color"]>, string> = {
  primary: "text-primary",
  success: "text-success",
  warning: "text-warning",
  destructive: "text-destructive",
  info: "text-info",
};

export function StatTile({
  label,
  value,
  icon: Icon,
  color = "primary",
  compact = false,
  trend,
  footer,
  onClick,
  className,
  playOnceKey,
}: StatTileProps) {
  const Container = onClick ? Motion.button : Motion.div;
  // Registering a one-shot key during render can be poisoned by a discarded
  // concurrent render. Do it in an effect so only a committed mount counts.
  const playedRef = React.useRef(false);
  if (!playedRef.current && playOnceKey && playedTileKeys.has(playOnceKey)) playedRef.current = true;
  React.useEffect(() => {
    if (!playOnceKey || playedRef.current) return;
    playedRef.current = true;
    playedTileKeys.add(playOnceKey);
  }, [playOnceKey]);
  return (
    <Container
      type={onClick ? "button" : undefined}
      onClick={onClick}
      initial={playedRef.current ? false : { opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={MOTION_TRANSITION.base}
      whileHover="hover"
      whileTap={onClick ? { scale: 0.98 } : undefined}
      className={cn(
        "text-left",
        compact ? "osler-stat-tile--compact" : "osler-stat-tile",
        onClick && "w-full cursor-pointer osler-motion-card",
        className,
      )}
    >
      <div className="flex items-center justify-between mb-2">
        <span className="osler-stat-tile__label">{label}</span>
        {Icon && (
          <Motion.span
            className="inline-flex"
            variants={{ hover: { scale: 1.08 } }}
            transition={MOTION_SPRING.push}
          >
            <Icon className={cn("size-4", STAT_TILE_COLOR[color])} />
          </Motion.span>
        )}
      </div>
      <div className="osler-stat-tile__row">
        <div className="osler-stat-tile__value min-w-0">{value}</div>
        {trend && <div className="shrink-0 pb-0.5">{trend}</div>}
      </div>
      {footer}
    </Container>
  );
}

/* ─── Card / InteractiveCard ────────────────────────────────────────── */

interface CardProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Card padding scale. `default` = p-4, `compact` = p-3, `roomy` = p-5 md:p-6. */
  padding?: "compact" | "default" | "roomy";
}

export function OslerCard({ padding = "default", className, ...props }: CardProps) {
  return (
    <div
      className={cn(
        padding === "compact" && "osler-card--compact",
        padding === "default" && "osler-card--default",
        padding === "roomy" && "osler-card--roomy",
        className,
      )}
      {...props}
    />
  );
}

interface InteractiveCardProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Optional animation delay (ms) for the osler-fade-in mount animation. */
  animationDelay?: number;
  /** Disable the mount animation. */
  noAnimation?: boolean;
}

export function InteractiveCard({
  animationDelay,
  noAnimation,
  className,
  ...props
}: InteractiveCardProps) {
  return (
    <div
      className={cn(
        "osler-card--interactive",
        !noAnimation && "osler-fade-in",
        className,
      )}
      style={animationDelay !== undefined ? { animationDelay: `${animationDelay}ms` } : undefined}
      {...props}
    />
  );
}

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
      className={cn("osler-segmented relative", fullWidth && "w-full", className)}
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

/* ─── FormField ───────────────────────────────────────────────────────
 * Origin UI grouped field pattern. Wraps a label + control + optional
 * description / error / hint with consistent vertical rhythm. The inner
 * control can be any input / select / textarea — FormField just provides
 * the layout and a `htmlFor` link.
 *
 * Pattern source: docs/design-library-roadmap.md § "Upgrade form ergonomics"
 */

interface FormFieldProps {
  /** `id` of the input control this label is for. Required for a11y. */
  htmlFor?: string;
  /** Visible label text. */
  label: React.ReactNode;
  /** Optional lucide icon rendered before the label. */
  icon?: LucideIcon;
  /** Optional muted description shown between label and control. */
  description?: React.ReactNode;
  /** When set, the field is marked invalid and the message is shown. */
  error?: React.ReactNode;
  /** Optional muted hint shown below the control (e.g. "12 characters minimum"). */
  hint?: React.ReactNode;
  /** Mark the label with a required asterisk. */
  required?: boolean;
  /** The control element. */
  children: React.ReactNode;
  className?: string;
}

export function FormField({
  htmlFor,
  label,
  icon: Icon,
  description,
  error,
  hint,
  required = false,
  children,
  className,
}: FormFieldProps) {
  return (
    <div className={cn("osler-form-field", className)}>
      <label htmlFor={htmlFor} className="osler-form-field__label">
        {Icon && <Icon className="size-3.5 text-muted-foreground" />}
        <span>{label}</span>
        {required && <span className="text-destructive">*</span>}
      </label>
      {description && <p className="osler-form-field__description">{description}</p>}
      {children}
      {error ? (
        <p className="osler-form-field__error">{error}</p>
      ) : hint ? (
        <p className="osler-form-field__hint">{hint}</p>
      ) : null}
    </div>
  );
}

/* ─── Combobox ────────────────────────────────────────────────────────
 * Searchable single-select. Pattern reference: Coss UI's `Combobox`
 * (`docs/design-library-roadmap.md` § "Next-wave candidate additions").
 * Coss UI's own version is built on Base UI; per the roadmap's guardrail
 * to port the pattern rather than the dependency, this composes Osler's
 * *existing* Radix-based `Popover` + `Command` (cmdk) primitives instead
 * — no new dependency, same interaction shape (type-to-filter, keyboard
 * nav, empty state).
 *
 * Use this over a plain `<select>` once a list is long enough, or its
 * option labels long enough, that scanning beats native `<select>` UX —
 * e.g. the AI-assistant model picker. For a handful of short, stable
 * options (2–4 items), a `<SegmentedControl>` or plain popover list is
 * still the right, lighter-weight choice.
 */

export interface ComboboxOption {
  value: string;
  label: string;
  /** Optional secondary line shown under the label, e.g. a model description. */
  description?: string;
}

interface ComboboxProps {
  options: ComboboxOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  /** Accessible label for the trigger button. */
  "aria-label"?: string;
  className?: string;
  disabled?: boolean;
}

export function Combobox({
  options,
  value,
  onChange,
  placeholder = "Select…",
  searchPlaceholder = "Search…",
  emptyText = "No results found.",
  className,
  disabled,
  ...rest
}: ComboboxProps) {
  const [open, setOpen] = React.useState(false);
  const selected = options.find((o) => o.value === value);
  const listId = React.useId();

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-label={rest["aria-label"]}
          disabled={disabled}
          className={cn(
            "w-full h-9 rounded-lg border border-border bg-card px-3 text-sm",
            "flex items-center justify-between gap-2 transition-colors",
            "hover:border-primary/40 focus:outline-none focus-visible:border-primary",
            "disabled:opacity-50 disabled:pointer-events-none",
            className,
          )}
        >
          <span className={cn("truncate text-start", !selected && "text-muted-foreground")}>
            {selected ? selected.label : placeholder}
          </span>
          <ChevronsUpDown className="size-3.5 text-muted-foreground shrink-0" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="p-0 w-[--radix-popover-trigger-width]" align="start">
        <Command>
          <CommandInput placeholder={searchPlaceholder} className="text-sm" />
          <CommandList id={listId}>
            <CommandEmpty className="py-4 text-center text-xs text-muted-foreground">
              {emptyText}
            </CommandEmpty>
            <CommandGroup>
              {options.map((opt) => (
                <CommandItem
                  key={opt.value}
                  value={`${opt.label} ${opt.description ?? ""}`}
                  onSelect={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                  className="flex items-start gap-2"
                >
                  <Check
                    className={cn(
                      "size-3.5 mt-0.5 shrink-0",
                      opt.value === value ? "opacity-100 text-primary" : "opacity-0",
                    )}
                  />
                  <span className="min-w-0">
                    <span className="block truncate">{opt.label}</span>
                    {opt.description && (
                      <span className="block truncate text-xs text-muted-foreground">
                        {opt.description}
                      </span>
                    )}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/* ─── PopoverForm ─────────────────────────────────────────────────────
 * Cult UI's "Popover Form" pattern — a single/two-field create/edit form
 * that lives inside a Popover instead of a full modal Dialog. Reserved
 * for genuinely small forms (per the roadmap guardrail: 1–2 fields max;
 * escalate to a real Dialog past that, since a Popover has no true focus
 * trap or backdrop and shouldn't carry a large form's weight).
 *
 * Good fit: "New folder", "New file", quick single-field rename — actions
 * currently anchored to a stable toolbar button. Not a fit for anything
 * triggered from a context menu without a persistent anchor element, or
 * for multi-field forms — those stay as Dialogs.
 *
 * Pattern source: docs/design-library-roadmap.md § "Next-wave candidate
 * additions" (Cult UI). Built on Osler's existing Popover primitive, no
 * new dependency.
 */

interface PopoverFormProps {
  /** Trigger element — typically the existing toolbar button. Rendered with `asChild`. */
  trigger: React.ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  onSubmit: () => void;
  submitLabel: React.ReactNode;
  submitIcon?: LucideIcon;
  submitDisabled?: boolean;
  submitPending?: boolean;
  cancelLabel?: React.ReactNode;
  /** Form field(s) — keep to 1–2 for this pattern; use a Dialog beyond that. */
  children: React.ReactNode;
  align?: "start" | "center" | "end";
  className?: string;
}

export function PopoverForm({
  trigger,
  open,
  onOpenChange,
  title,
  description,
  onSubmit,
  submitLabel,
  submitIcon: SubmitIcon,
  submitDisabled = false,
  submitPending = false,
  cancelLabel = "Cancel",
  children,
  align = "start",
  className,
}: PopoverFormProps) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align={align} className={cn("w-80 p-4", className)}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!submitDisabled && !submitPending) onSubmit();
          }}
          className="space-y-3"
        >
          <div>
            <h3 className="text-sm font-semibold">{title}</h3>
            {description && (
              <p className="text-xs text-muted-foreground mt-0.5">{description}</p>
            )}
          </div>
          {children}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="h-8 px-3 rounded-md text-xs font-medium text-muted-foreground hover:bg-muted/60 transition-colors"
            >
              {cancelLabel}
            </button>
            <button
              type="submit"
              disabled={submitDisabled || submitPending}
              className={cn(
                "h-8 px-3 rounded-md text-xs font-medium inline-flex items-center gap-1.5",
                "bg-primary text-primary-foreground hover:bg-primary/90 transition-colors",
                "disabled:opacity-50 disabled:pointer-events-none",
              )}
            >
              {submitPending ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                SubmitIcon && <SubmitIcon className="size-3.5" />
              )}
              {submitLabel}
            </button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

/* ─── MetricBar ───────────────────────────────────────────────────────
 * Compact labelled progress bar. Use inside StatTile-like surfaces to
 * show a percentage or ratio without taking the room of a full chart.
 */

interface MetricBarProps {
  /** Current value (0..max). */
  value: number;
  /** Max value. Defaults to 100. */
  max?: number;
  /** Semantic color for the fill. Defaults to primary. */
  color?: "primary" | "success" | "warning" | "destructive" | "info";
  /** Optional accessible label. */
  label?: string;
  className?: string;
}

const METRIC_BAR_COLOR: Record<NonNullable<MetricBarProps["color"]>, string> = {
  primary: "bg-primary",
  success: "bg-success",
  warning: "bg-warning",
  destructive: "bg-destructive",
  info: "bg-info",
};

export function MetricBar({
  value,
  max = 100,
  color = "primary",
  label,
  className,
}: MetricBarProps) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  return (
    <div
      role="progressbar"
      aria-valuenow={value}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-label={label}
      className={cn("osler-metric-bar", className)}
    >
      <div
        className={cn("osler-metric-bar__fill", METRIC_BAR_COLOR[color])}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

/* ─── ChartCard ───────────────────────────────────────────────────────
 * Shared analytics surface — see analytics-primitives.tsx for the full
 * chart vocabulary (ChartContainer, ChartTooltip, ChartEmpty, etc.).
 * ChartCard is the lightweight wrapper for embedding a chart + title
 * + optional actions in any hub view.
 */

interface ChartCardProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  /** Compact variant — smaller padding for dense dashboards. */
  compact?: boolean;
}

export function ChartCard({
  title,
  subtitle,
  actions,
  compact = false,
  className,
  children,
  ...props
}: ChartCardProps) {
  return (
    <div
      className={cn("osler-chart-card", compact && "p-3", className)}
      {...props}
    >
      {(title || actions) && (
        <div className="osler-chart-card__header">
          <div className="min-w-0">
            {title && <h3 className="osler-chart-card__title truncate">{title}</h3>}
            {subtitle && <p className="osler-chart-card__subtitle truncate">{subtitle}</p>}
          </div>
          {actions && <div className="flex items-center gap-1.5 shrink-0">{actions}</div>}
        </div>
      )}
      <div className="osler-chart-card__body">{children}</div>
    </div>
  );
}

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

/* ─── SkeletonText / SkeletonCard (21st.dev-inspired) ─────────────────
 * Composed skeleton patterns for the most common loading layouts:
 * a paragraph of varied-width lines, and a card with header + body.
 * Saves every view from re-rolling the same skeleton recipe.
 */

interface SkeletonTextProps {
  /** Number of lines. Defaults to 3. */
  lines?: number;
  className?: string;
}

export function SkeletonText({ lines = 3, className }: SkeletonTextProps) {
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      {Array.from({ length: lines }).map((_, i) => (
        <Skeleton
          key={i}
          className="h-3"
          style={{ width: i === lines - 1 ? "60%" : "100%" }}
        />
      ))}
    </div>
  );
}

interface SkeletonCardProps {
  /** Show the header icon + title placeholder. Defaults to true. */
  header?: boolean;
  /** Number of body lines. Defaults to 3. Set to 0 for header-only. */
  lines?: number;
  className?: string;
}

export function SkeletonCard({ header = true, lines = 2, className }: SkeletonCardProps) {
  return (
    <div className={cn("osler-card--roomy min-h-[168px] flex flex-col justify-between", className)}>
      <div>
        {header && (
          <div className="flex items-center gap-3.5 mb-3">
            <Skeleton className="size-12 rounded-xl shrink-0" />
            <div className="flex flex-col gap-2 flex-1 min-w-0">
              <Skeleton className="h-4 w-3/5 max-w-[180px]" />
              <Skeleton className="h-3 w-2/5 max-w-[100px]" />
            </div>
          </div>
        )}
        {lines > 0 && <SkeletonText lines={lines} />}
      </div>
      <div className="pt-3 border-t border-border flex items-center justify-between">
        <Skeleton className="h-3 w-1/4 max-w-[80px]" />
        <Skeleton className="size-4 rounded shrink-0" />
      </div>
    </div>
  );
}

/* ─── HubSkeleton ─────────────────────────────────────────────────────
 * Premium loading state for hub views (Dashboard, Learn, QBank, etc.).
 * Replaces the centered spinner with a structural skeleton that mirrors
 * the real layout: page header, stat tile row, section heading, and a
 * grid of skeleton cards. Reads as "content arriving" instead of "loading".
 *
 * Pattern source: 21st.dev-inspired shimmer + the Osler hub layout
 * structure documented in `AGENTS.md → Page layout`.
 */

interface HubSkeletonProps {
  /** Number of stat tiles in the top row. Defaults to 4. */
  statCount?: number;
  /** Number of cards in the main grid. Defaults to 3. */
  cardCount?: number;
  /** Show a hero card above the stats row (e.g. "continue learning"). */
  hero?: boolean;
  /** Page header eyebrow + title skeleton. Defaults to true. */
  header?: boolean;
  /**
   * Render only the body — no `.osler-page` / `.osler-page__inner` wrapper.
   * Set this when the skeleton is a `dynamic()` fallback inside a page that
   * already supplies its own frame (`AdminPageFrame`): the wrapper is itself
   * a full-height scroller, so nesting a second one leaves an inner scroll
   * region that swallows wheel events over the outer page.
   */
  bare?: boolean;
  className?: string;
  /**
   * Milliseconds to wait before painting (see useDelayedShow). Defaults to
   * 120 so cache-speed hub loads never flash a skeleton on route switches.
   */
  delayMs?: number;
}

export function HubSkeleton({
  statCount = 4,
  cardCount = 3,
  hero = false,
  header = true,
  bare = false,
  className,
  delayMs = 120,
}: HubSkeletonProps) {
  const show = useDelayedShow(delayMs);
  if (!show) return null;
  // Column count maps to responsive classes (Tailwind can't JIT-compile
  // dynamic `md:grid-cols-${n}`, so enumerate the handful of shapes used).
  const statCols =
    statCount >= 4
      ? "grid-cols-2 md:grid-cols-4"
      : statCount === 3
        ? "grid-cols-2 md:grid-cols-3"
        : statCount === 2
          ? "grid-cols-2"
          : "grid-cols-1";
  const Frame = bare ? React.Fragment : "div";
  return (
    <Frame {...(bare ? {} : { className: cn("osler-page", className) })}>
      <div className={bare ? className : "osler-page__inner--wide w-full"}>
        {header && (
          <div className="mb-6 md:mb-8">
            <Skeleton className="h-3 w-24 mb-2" />
            <Skeleton className="h-8 w-64 mb-2" />
            <Skeleton className="h-4 w-96 max-w-full" />
          </div>
        )}
        {hero && (
          <Skeleton className="h-36 w-full rounded-xl mb-6" />
        )}
        {statCount > 0 && (
          <div className={cn("grid gap-3 mb-6", statCols)}>
            {Array.from({ length: statCount }).map((_, i) => (
              <div key={i} className="osler-stat-tile flex flex-col justify-between">
                <div className="flex items-center justify-between mb-2">
                  <Skeleton className="h-3 w-3/4 max-w-16" />
                  <Skeleton className="size-4 rounded shrink-0" />
                </div>
                <Skeleton className="h-7 w-1/2 max-w-20" />
              </div>
            ))}
          </div>
        )}
        {cardCount > 0 && (
          <>
            <Skeleton className="h-4 w-32 mb-3" />
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {Array.from({ length: cardCount }).map((_, i) => (
                <SkeletonCard key={i} lines={2} />
              ))}
            </div>
          </>
        )}
      </div>
    </Frame>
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
          <span className="mt-0.5 block text-[11px] leading-snug text-muted-foreground">{description}</span>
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
          ? "border-primary bg-primary/10 text-primary"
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
        active && "border-primary bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary",
        className,
      )}
      {...rest}
    >
      <Icon className="size-4" />
    </Button>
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
        {meta && <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">{meta}</div>}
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

/* ─── SectionList ─────────────────────────────────────────────────────
 * Stagger-animated list wrapper. Renders `<Motion.div variants={staggerContainer}
 * initial="hidden" animate="visible">` and lets children opt in via
 * `variants={fadeUp}`. Use for grids of cards, recent-session lists, etc.
 * — replaces the hand-rolled `osler-fade-in` + `animationDelay` pattern.
 */

interface SectionListProps {
  children: React.ReactNode;
  className?: string;
}

export function SectionList({ children, className }: SectionListProps) {
  return (
    <Motion.div
      variants={staggerContainer}
      initial="hidden"
      animate="visible"
      className={className}
    >
      {children}
    </Motion.div>
  );
}

/* ─── SectionItem ─────────────────────────────────────────────────────
 * Pair with `<SectionList>` — renders a `<Motion.div variants={fadeUp}>`
 * that fades + lifts into place as part of a staggered list.
 */

interface SectionItemProps {
  children: React.ReactNode;
  className?: string;
}

export function SectionItem({ children, className }: SectionItemProps) {
  return (
    <Motion.div variants={fadeUp} className={className}>
      {children}
    </Motion.div>
  );
}

/* ─── SwipeableSheetContent ───────────────────────────────────────────
 * Bottom sheet whose ENTIRE surface — background, border, radius, close
 * button and content — tracks the finger. It renders the sheet shell
 * itself on a motion element (Motion.create on Radix's Dialog Content)
 * instead of nesting a drag wrapper inside <SheetContent>: a body-only
 * wrapper leaves the shell parked while its children slide out of it.
 *
 * iOS sheet physics: a 44px full-width grab strip arms the gesture
 * (dragControls — the scrollable body below keeps native scrolling since
 * dragListener is false), downward travel is free and upward is locked,
 * a fast flick commits the dismiss regardless of distance, and a release
 * below the threshold springs back with the release velocity handed off.
 * The Radix overlay scrim tracks the drag (brightens as the sheet travels
 * down) and brightens back in lockstep on release. A committed dismiss just
 * calls onClose(): Radix's own exit animation (slide-out-to-bottom)
 * continues from the current drag offset, so there is no seam between the
 * gesture and the close.
 *
 * Reopen safety: Radix REUSES this element when the sheet is reopened
 * before the exit animation finishes (and keeps it mounted indefinitely if
 * that animation never completes — backgrounded tab). A committed dismiss
 * leaves the drag offset at the sheet's full height, so a reused instance
 * would remount off-screen behind the dimmed overlay with a dead grab
 * handle. The data-state watcher below re-synchronizes the whole gesture
 * surface whenever the sheet reports "open" again.
 *
 * Usage instead of <SheetContent side="bottom">:
 *   <SwipeableSheetContent onClose={() => setOpen(false)}>
 *     ...sheet content...
 *   </SwipeableSheetContent>
 */

// Radix's Content re-declares React's DOM onDrag*/onAnimationStart handlers,
// which collide with framer-motion's same-named gesture/animation props on the
// merged component type — omitting them lets framer's signatures win.
type SheetContentProps = Omit<
  React.ComponentProps<typeof SheetPrimitive.Content>,
  "onDrag" | "onDragStart" | "onDragEnd" | "onAnimationStart"
>;
const MotionSheetContent = Motion.create(
  SheetPrimitive.Content as React.ForwardRefExoticComponent<
    SheetContentProps & React.RefAttributes<HTMLDivElement>
  >,
);

// Mirrors the side="bottom" recipe in @/components/ui/sheet — keep in sync.
// Two deliberate deviations: `transition` is dropped because Tailwind's
// transition-property includes `transform`, which would lag framer's
// per-frame drag updates behind the finger; and `fill-mode-both` is
// scoped to the closed state, because a forwards-filling ENTER animation
// keeps claiming `transform` while open and would mask the drag offset.
const SWIPEABLE_SHEET_CLASSES = cn(
  "bg-card data-[state=open]:animate-in data-[state=closed]:animate-out fixed inset-x-0 bottom-0 z-50 flex flex-col gap-4 rounded-t-2xl border-t shadow-e3 overflow-hidden",
  "data-[state=open]:slide-in-from-bottom data-[state=open]:duration-[280ms]",
  "data-[state=closed]:slide-out-to-bottom data-[state=closed]:duration-200 data-[state=closed]:[animation-fill-mode:both]",
);

/** Dismiss commits past this drag distance (px) or downward velocity (px/s). */
const SHEET_DISMISS_DISTANCE = 96;
const SHEET_DISMISS_VELOCITY = 500;

type SwipeableSheetContentProps = SheetContentProps & {
  /** Called when the user drags or flicks far enough to close the sheet. */
  onClose: () => void;
};

export function SwipeableSheetContent({ onClose, className, children, ...props }: SwipeableSheetContentProps) {
  const { t } = useI18n();
  const contentRef = React.useRef<HTMLDivElement>(null);
  // Direct motion value, written 1:1 from pointermove — no framer drag
  // machinery (dragConstraints/dragElastic/dragControls) in the hot path,
  // so the sheet mirrors the finger exactly on every frame. Framer's
  // `animate()` takes over only on release, for the smooth settle/exit.
  const y = useMotionValue(0);
  // Scrim opacity rides the same gesture (1 → 0.3 at full travel) — the iOS
  // cue that the page behind is "letting go". Applied to the Radix overlay
  // (the content's previous sibling in the portal) through the change
  // listener below; reaching 1 clears the inline style so the stylesheet
  // owns the resting state again.
  const scrim = useMotionValue(1);
  const scrimElRef = React.useRef<HTMLElement | null>(null);
  const reduceMotion = useReducedMotion();
  // Locks re-grabs while the dismiss fly-out is in flight — stopping that
  // animation resolves its promise, which would fire onClose under the
  // user's finger if they caught the sheet mid-exit.
  const dismissLock = React.useRef(false);
  // Cancels the dismiss fly-out's onClose callback — stopping the spring
  // (reopen-restore) resolves its promise, and that stale close must not
  // re-close a sheet the user just reopened.
  const dismissCancelRef = React.useRef<(() => void) | null>(null);
  const gesture = React.useRef<{ startY: number; startOffset: number; current: number; height: number; samples: { t: number; y: number }[] } | null>(null);
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;

  // During the drag the transform is written STRAIGHT to the DOM inside the
  // pointer event — the paint lands in that frame with zero scheduler hop.
  // (Framer's y.set() rides its frame loop, which costs one frame of lag.)
  const applyY = (px: number) => {
    const el = contentRef.current;
    if (el) el.style.transform = `translateY(${px}px)`;
  };

  // The overlay is rendered immediately before the content in the portal.
  const findScrim = (): HTMLElement | null => {
    if (scrimElRef.current?.isConnected) return scrimElRef.current;
    const sib = contentRef.current?.previousElementSibling as HTMLElement | null;
    if (sib?.dataset.slot === "sheet-overlay") scrimElRef.current = sib;
    return scrimElRef.current;
  };

  // Reopen restore — see the component doc comment. Runs once on mount
  // (fresh mount while open) and again whenever data-state flips back to
  // "open" (Radix element reuse on a quick reopen). Must run in layout
  // phase BEFORE the browser paints the enter animation: the CSS slide
  // keyframe's implicit end is the element's current inline transform, so
  // a stale `translateY(<height>px)` from the dismissed gesture would make
  // the re-enter animate to off-screen and stick there (the bug in Variant
  // B — a fresh mount whose DOM node was reused still carried 560px). An
  // after-paint effect is too late — the animation already snapshotted its
  // end state. Clearing the direct inline transform + motion value before
  // paint, and stopping the in-flight dismiss spring, keeps the enter at 0.
  // Reopen detection must survive both mount styles Radix uses:
  // - fresh mount after full unmount (new DOM node, new component instance)
  // - element reuse when reopening before the exit animation finishes
  // A per-element observer attached once at mount misses the second mount
  // when the component instance is reused (effect with [] doesn't re-run and
  // the old node is detached). Observing the portal subtree catches every
  // data-state flip regardless of which instance or DOM node carries it, and
  // the initial poll handles the case where data-state is already "open"
  // before the observer attaches.
  React.useLayoutEffect(() => {
    if (typeof MutationObserver === "undefined") return;
    let mo: MutationObserver | null = null;
    let rafId = 0;
    let cancelled = false;
    const restore = (target: HTMLElement) => {
      dismissCancelRef.current?.();
      dismissCancelRef.current = null;
      dismissLock.current = false;
      y.stop();
      y.set(0);
      target.style.transform = "";
      if (contentRef.current) contentRef.current.style.transform = "";
      scrim.set(1);
      const overlay = findScrim();
      if (overlay) overlay.style.opacity = "";
    };
    const checkNode = (node: HTMLElement | null) => {
      if (!node || node.getAttribute("data-state") !== "open") return;
      const stale = !!node.style.transform && node.style.transform !== "" && node.style.transform !== "none";
      const offY = y.get() > 20;
      if (stale || offY) restore(node);
    };
    const poll = () => {
      if (cancelled) return;
      const node = contentRef.current ?? (document.querySelector('[data-slot="sheet-content"]') as HTMLElement | null);
      if (node) {
        checkNode(node);
      } else {
        rafId = requestAnimationFrame(poll) as unknown as number;
        return;
      }
      mo = new MutationObserver((mutants) => {
        for (const m of mutants) {
          const t = m.target as HTMLElement;
          if (m.type === "attributes" && t.getAttribute?.("data-slot") === "sheet-content") {
            checkNode(t);
          }
          if (m.type === "childList") {
            for (const n of Array.from(m.addedNodes)) {
              const el = n as HTMLElement;
              if (el?.getAttribute?.("data-slot") === "sheet-content") checkNode(el);
              const inner = el?.querySelector?.('[data-slot="sheet-content"]') as HTMLElement | null;
              if (inner) checkNode(inner);
            }
          }
        }
      });
      mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-state"] });
    };
    poll();
    return () => {
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
      mo?.disconnect();
      dismissCancelRef.current?.();
      dismissCancelRef.current = null;
    };
  }, []);

  React.useEffect(
    () =>
      scrim.on("change", (v) => {
        const el = findScrim();
        if (el) el.style.opacity = v >= 1 ? "" : v.toFixed(3);
      }),
    // Runs once per mount — deps are refs + stable motion values.
    [],
  );

  // Release velocity from ~100-140ms of recent pointer samples (px/s, +down).
  // Time-based, not frame-based — pointermove can fire at 120-240Hz, where a
  // fixed sample count spans too little time and produces noisy velocities.
  const releaseVelocity = () => {
    const g = gesture.current;
    if (!g || g.samples.length === 0) return 0;
    const last = g.samples[g.samples.length - 1];
    const ref = g.samples.find((s) => last.t - s.t > 100) ?? g.samples[0];
    const dt = last.t - ref.t;
    return dt > 0 ? ((last.y - ref.y) / dt) * 1000 : 0;
  };

  const endGesture = (e: React.PointerEvent) => {
    const g = gesture.current;
    gesture.current = null;
    if (!g) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
    const offset = g.current;
    const velocity = releaseVelocity();
    const el = contentRef.current;
    const overlay = findScrim();
    // Sync motion values for the restore guard (stale check uses y.get()).
    const progress = g.height > 0 ? Math.max(0, Math.min(offset / g.height, 1)) : 0;
    y.jump(offset);
    scrim.jump(1 - progress * 0.7);
    if (offset > SHEET_DISMISS_DISTANCE || velocity > SHEET_DISMISS_VELOCITY) {
      haptic("light");
      dismissLock.current = true;
      // vaul/21st.dev use a single 0.22-0.3s cubic-bezier(.32,.72,0,1)
      // for both directions — no spring mass, so small drags don't feel
      // heavy. Dismiss keeps the dragged overlay opacity and lets Radix
      // exit fade take over; we just slide the sheet out.
      if (el) {
        el.style.transition = "transform 0.22s cubic-bezier(0.32, 0.72, 0, 1)";
        el.style.transform = `translateY(${g.height}px)`;
        y.set(g.height);
      }
      let cancelled = false;
      dismissCancelRef.current = () => {
        cancelled = true;
        if (el) el.style.transition = "";
      };
      const done = () => {
        dismissCancelRef.current = null;
        if (!cancelled) onCloseRef.current();
      };
      if (el) el.addEventListener("transitionend", done, { once: true });
      else done();
      // Fallback if transitionend never fires (e.g. display:none)
      setTimeout(done, 260);
    } else if (reduceMotion) {
      if (el) {
        el.style.transition = "none";
        el.style.transform = "";
      }
      y.set(0);
      scrim.set(1);
      if (overlay) {
        overlay.style.transition = "none";
        overlay.style.opacity = "";
      }
    } else {
      // Fluid return — same curve as vaul, short enough that a 10px
      // nudge snaps back instantly instead of lingering.
      if (el) {
        el.style.transition = "transform 0.22s cubic-bezier(0.32, 0.72, 0, 1)";
        el.style.transform = "translateY(0px)";
        y.set(0);
      }
      if (overlay) {
        overlay.style.transition = "opacity 0.22s cubic-bezier(0.32, 0.72, 0, 1)";
        overlay.style.opacity = "";
      }
      scrim.set(1);
      const clearTransition = () => {
        if (el) {
          el.style.transition = "";
          // At rest, drop the identity transform entirely — a lingering
          // translateY(0px) keeps the sheet composited (floating iPad
          // keyboard inside editors).
          if (y.get() === 0) el.style.transform = "";
        }
        if (overlay) overlay.style.transition = "";
      };
      if (el) el.addEventListener("transitionend", clearTransition, { once: true });
      setTimeout(clearTransition, 260);
    }
  };

  return (
    <SheetPortal>
      <SheetOverlay />
      <MotionSheetContent
        ref={contentRef}
        data-slot="sheet-content"
        // No permanent will-change: a permanently promoted layer around an
        // editor makes iPadOS float the keyboard instead of docking it.
        // Motion promotes the layer while the drag/spring actually runs.
        style={{ y }}
        className={cn(SWIPEABLE_SHEET_CLASSES, className)}
        {...props}
      >
        <div
          aria-hidden
          onPointerDown={(e) => {
            if (dismissLock.current) return; // the sheet is already leaving
            e.currentTarget.setPointerCapture(e.pointerId);
            y.stop(); // a settling spring must never fight the finger
            // Kill any in-flight CSS transition so the next pointermove lands 1:1.
            if (contentRef.current) contentRef.current.style.transition = "none";
            const _overlay = findScrim();
            if (_overlay) _overlay.style.transition = "none";
            // "Catch" the sheet mid-enter: a running CSS animation claims
            // transform and would eat the drag. Read its LIVE translateY and
            // seed the gesture from there instead of finish()ing (which
            // teleports the sheet to rest under the finger).
            let seed = y.get();
            const anims = contentRef.current?.getAnimations() ?? [];
            if (anims.length) {
              try {
                const m42 = new DOMMatrix(getComputedStyle(contentRef.current!).transform).m42;
                if (Number.isFinite(m42)) seed = Math.max(0, m42);
              } catch {
                // transform "none" or unsupported matrix — seed stays at y
              }
              anims.forEach((a) => a.finish());
              y.jump(seed);
              applyY(seed);
            }
            gesture.current = {
              startY: e.clientY,
              startOffset: seed,
              current: seed,
              height: contentRef.current?.offsetHeight ?? 0,
              samples: [{ t: performance.now(), y: seed }],
            };
            haptic("selection");
          }}
          onPointerMove={(e) => {
            const g = gesture.current;
            if (!g) return;
            const raw = g.startOffset + e.clientY - g.startY;
            // Upward travel meets resistance (⅓ rubber-band) instead of a
            // dead stop — release springs the overshoot back to rest.
            const next = raw < 0 ? raw / 3 : raw;
            g.current = next;
            // 1:1 direct DOM write — no framer batch, no next-frame lag.
            // `y` is left untouched until release so its style prop doesn't
            // fight the direct transform mid-gesture (vaul does the same:
            // `transition: none` + direct `translate3d` during drag).
            applyY(next);
            const progress = g.height > 0 ? Math.max(0, Math.min(next / g.height, 1)) : 0;
            const overlay = findScrim();
            if (overlay) overlay.style.opacity = (1 - progress * 0.7).toFixed(3);
            g.samples.push({ t: performance.now(), y: next });
            if (g.samples.length > 14) g.samples.shift();
          }}
          onPointerUp={endGesture}
          onPointerCancel={endGesture}
          className="flex h-11 w-full shrink-0 touch-none cursor-grab items-center justify-center select-none active:cursor-grabbing"
        >
          <div className="h-1.5 w-12 rounded-full bg-muted-foreground/40" />
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-4">{children}</div>
        <SheetPrimitive.Close className="ring-offset-background focus:ring-ring data-[state=open]:bg-secondary absolute top-4 right-4 rounded-xs opacity-70 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none">
          <XIcon className="size-4" />
          <span className="sr-only">{t("common.close")}</span>
        </SheetPrimitive.Close>
      </MotionSheetContent>
    </SheetPortal>
  );
}

/* ─── SwipeableSideSheetContent ───────────────────────────────────────
 * Whole-shell side sheet (left/right) with the AI-assistant swipe: the
 * ENTIRE panel — border, shadow, close button and content — follows the
 * finger. Replaces a wrapper that dragged only the inner content out of a
 * parked shell, which read as broken (the shell, its shadow and its close
 * button stayed put while the body slid away).
 *
 * Mirrors the side recipes in @/components/ui/sheet — keep in sync. Two
 * deliberate deviations, same as SwipeableSheetContent: `transition` is
 * dropped (Tailwind's transition-property includes `transform`, which
 * would lag framer's per-frame drag updates behind the finger) and
 * `fill-mode-both` is scoped to the closed state (a forwards-filling
 * ENTER animation keeps claiming `transform` while open and would mask
 * the drag offset).
 *
 * Usage instead of <SheetContent side="right">:
 *   <SwipeableSideSheetContent side="right" onClose={() => setOpen(false)} rtl={rtl}>
 *     ...sheet body...
 *   </SwipeableSideSheetContent>
 * (Render inside <Sheet open onOpenChange> like any sheet content.)
 */

const MotionSideSheetContent = Motion.create(
  SheetPrimitive.Content as React.ForwardRefExoticComponent<
    SheetContentProps & React.RefAttributes<HTMLDivElement>
  >,
);

function swipeableSideSheetClasses(side: "left" | "right"): string {
  return cn(
    "bg-card data-[state=open]:animate-in data-[state=closed]:animate-out fixed z-50 flex flex-col shadow-e3",
    "data-[state=open]:duration-[280ms] data-[state=closed]:duration-200 data-[state=closed]:[animation-fill-mode:both]",
    side === "right"
      ? "data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right inset-y-0 right-0 h-full w-3/4 border-l sm:max-w-sm"
      : "data-[state=closed]:slide-out-to-left data-[state=open]:slide-in-from-left inset-y-0 left-0 h-full w-3/4 border-r sm:max-w-sm",
  );
}

interface SwipeableSideSheetContentProps extends SheetContentProps {
  side?: "left" | "right";
  /** Called when the user drags or flicks far enough to close the sheet. */
  onClose: () => void;
  rtl?: boolean;
}

export function SwipeableSideSheetContent({
  side = "right",
  onClose,
  rtl = false,
  className,
  children,
  ...props
}: SwipeableSideSheetContentProps) {
  const { t } = useI18n();
  const dismiss = useSwipeBackDismiss({
    onDismiss: onClose,
    direction: "horizontal",
    rtl,
  });

  return (
    <SheetPortal>
      <SheetOverlay />
      <MotionSideSheetContent
        data-slot="sheet-content"
        className={cn(swipeableSideSheetClasses(side), className)}
        {...dismiss}
        {...props}
      >
        {children}
        <SheetPrimitive.Close className="ring-offset-background focus:ring-ring data-[state=open]:bg-secondary absolute top-4 right-4 rounded-xs opacity-70 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none">
          <XIcon className="size-4" />
          <span className="sr-only">{t("common.close")}</span>
        </SheetPrimitive.Close>
      </MotionSideSheetContent>
    </SheetPortal>
  );
}

