"use client";

/**
 * Whole-surface states — FormNotice, ContentUnavailableState, EmptyState,
 * ComingSoonState and LoadingState, split out of ui-primitives.tsx (verbatim,
 * no behaviour change).
 *
 * These are the screens a hub shows instead of content: a form notice, a fetch
 * that failed, nothing there yet, not built yet, and still loading.
 * `ui-primitives.tsx` re-exports them, so every existing import keeps working.
 */

import * as React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  CloudOff,
  Construction,
  Info,
  Loader2,
  RefreshCw,
  type LucideIcon,
} from "lucide-react";
import { m as Motion } from "framer-motion";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";
import { MOTION_SPRING, MOTION_TRANSITION } from "@/lib/osler/motion";
import { useI18n } from "../i18n-provider";
import Link from "next/link";
import { useOslerSession } from "@/lib/osler/session-context";
import { useDelayedShow } from "./loading-delay";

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
      role="alert"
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

/**
 * The list on screen is this device's local copy because refreshing it from
 * the server failed (the loader recorded the substitution — see
 * `getCategoryTreeFallback`). Non-blocking by design: studying continues
 * offline-first, but the local list must never pass as fresh, so every hub
 * names it the same way and offers a retry that forces a real refresh.
 * A remote 404 never reaches here: "not published here" is an answer, and
 * the bundled list is then the content by design.
 */
export function StaleTreeBanner({
  testId,
  onRetry,
  retrying = false,
  className,
}: {
  /** Per-hub test id, e.g. "flashcards-stale-banner". */
  testId: string;
  /** Forces a real manifest refresh past the session cache. */
  onRetry: () => void;
  retrying?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <div
      role="status"
      data-testid={testId}
      className={cn(
        "flex items-start gap-3 rounded-xl border border-warning/30 bg-warning-soft p-3",
        className,
      )}
    >
      <CloudOff className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-foreground">{t("content.staleTitle")}</p>
        <p className="text-xs text-foreground/80">{t("content.staleBody")}</p>
      </div>
      <Button
        size="sm"
        variant="outline"
        className="shrink-0 gap-1.5"
        loading={retrying}
        onClick={() => {
          haptic("light");
          onRetry();
        }}
      >
        {!retrying && <RefreshCw className="size-3.5" aria-hidden="true" />}
        {t("common.retry")}
      </Button>
    </div>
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
  /** Live-region role for states that replace expected content (a failed
   *  load). Plain "nothing here yet" stays unannounced. */
  role?: "alert" | "status";
}

export function EmptyState({ icon: Icon, title, description, actions, className, role }: EmptyStateProps) {
  return (
    <Motion.div
      role={role}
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
          <Icon className="size-6" aria-hidden />
        </Motion.div>
      )}
      {/* h2, not h3: an empty state is usually the first thing under the
          page h1 (a hub with nothing in it, an admin load-data gate), so
          h3 skipped a level in the outline on most surfaces that show one. */}
      <Motion.h2
        className="osler-empty__title"
        variants={{
          hidden: { opacity: 0, y: 4 },
          visible: { opacity: 1, y: 0, transition: MOTION_TRANSITION.base },
        }}
      >
        {title}
      </Motion.h2>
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

/* ─── InstanceEmptyState ────────────────────────────────────────────── */

/**
 * InstanceEmptyState — a hub whose instance has published nothing yet.
 *
 * This is the first screen a new instance shows, so "Coming soon" alone
 * strands both audiences: a student cannot tell whether the instance is
 * broken or simply empty, and the admin who could fix it gets no next
 * step. Staff roles (admin / content_admin on the cloud session) get
 * the publish path and a link into the content admin; everyone else —
 * students, guests, local mode — gets the honest wait message. Scoped
 * staff-grant holders may carry the plain student role (the Worker
 * computes their capability), so they see the student copy here rather
 * than this component guessing at grants it cannot read.
 */
export function InstanceEmptyState({
  icon,
  title,
  className,
}: {
  icon?: LucideIcon;
  /** Hub-specific title, already localized by the caller. */
  title: React.ReactNode;
  className?: string;
}) {
  const { t } = useI18n();
  const { cloudSession } = useOslerSession();
  const role = cloudSession?.user.role;
  const isStaff = role === "admin" || role === "content_admin";
  return (
    <EmptyState
      icon={icon}
      title={title}
      description={t(isStaff ? "content.emptyInstance.adminBody" : "content.emptyInstance.studentBody")}
      className={className}
      actions={
        isStaff ? (
          <Button asChild variant="outline" onClick={() => haptic("selection")}>
            <Link href="/admin/content" prefetch={false}>
              {t("content.emptyInstance.adminAction")}
            </Link>
          </Button>
        ) : undefined
      }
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
  const { t } = useI18n();
  const show = useDelayedShow(delayMs);
  if (!show) return null;
  const sz = size === "sm" ? "size-5" : size === "lg" ? "size-7" : "size-6";
  return (
    <Motion.div
      role="status"
      aria-live="polite"
      aria-label={label ? undefined : t("common.loading")}
      className={cn("osler-loading", className)}
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={MOTION_TRANSITION.base}
    >
      <Loader2 aria-hidden className={cn(sz, "animate-spin text-muted-foreground")} />
      {label && <span className="text-sm text-muted-foreground">{label}</span>}
    </Motion.div>
  );
}
