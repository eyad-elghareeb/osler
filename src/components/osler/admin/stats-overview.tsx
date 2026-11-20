"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Users, Activity, FileText, ClipboardList, RefreshCw, Ticket, GraduationCap, Inbox, Layers, CheckCircle2, type LucideIcon } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { EmptyState, StatTile, SectionHeading } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { haptic } from "@/lib/osler/native";
import { adminApi, type AdminStats } from "@/components/osler/admin/admin-api";
import { isEngineEnabled } from "@/lib/osler/config";
import { OptInBlock, useAutoPrime } from "@/components/osler/admin/opt-in-data";

/**
 * StatsOverview — admin dashboard KPI row.
 *
 * Premium recipe: while the stats fetch is in flight, render a row of
 * skeleton stat tiles that mirror the real tile layout (label + value
 * + icon) so the transition to populated content is seamless. When the
 * stats land, tiles are split into "needs attention" and "overview" so the
 * numbers that ask for a decision are not buried among totals. Nothing
 * loads on page open: the row waits for an explicit click (OptInBlock) so
 * an idle dashboard visit costs the database nothing.
 */
export function StatsOverview() {
  const { t } = useI18n();
  const router = useRouter();
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [error, setError] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [primed, setPrimed] = useState(false);

  function go(href: string) {
    haptic("selection");
    router.push(href);
  }

  useEffect(() => {
    if (!primed) return;
    setError(false);
    setStats(null);
    adminApi.stats()
      .then(setStats)
      .catch(() => setError(true));
  }, [reloadSeq, primed]);

  useAutoPrime(() => setPrimed(true));
  if (!primed) {
    return (
      <OptInBlock
        icon={Activity}
        title={t("admin.stats.title")}
        onAction={() => setPrimed(true)}
      />
    );
  }

  if (error) {
    return (
      <EmptyState
        icon={Activity}
        title={t("admin.stats.loadFailed")}
        description={t("admin.stats.loadFailedDesc")}
        actions={
          <Button size="sm" variant="outline" onClick={() => { haptic("selection"); setReloadSeq((n) => n + 1); }}>
            <RefreshCw className="me-1.5 size-3.5" />
            {t("common.refresh")}
          </Button>
        }
      />
    );
  }

  // Loading skeleton — mirrors the two grouped rows of real tiles.
  if (!stats) {
    return (
      <div className="space-y-5">
        {[0, 1].map((group) => (
          <div key={group} className="space-y-3">
            <Skeleton className="h-3 w-28" />
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {[0, 1, 2].map((i) => (
                <div key={i} className="osler-stat-tile">
                  <div className="flex items-center justify-between mb-2">
                    <Skeleton className="h-3 w-20" />
                    <Skeleton className="size-4 rounded" />
                  </div>
                  <Skeleton className="h-7 w-16" />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    );
  }

  const tiles: Array<{
    label: string;
    value: number;
    icon: LucideIcon;
    color: "primary" | "success" | "warning" | "destructive" | "info";
    footerNote?: string;
    href: string;
    /** True only when the count is an outstanding action, not a total. */
    attention?: boolean;
  }> = [    {
      label: t("admin.stats.users"),
      value: stats.userCount,
      icon: Users,
      color: "primary",
      // Local-only guests have no account row — surface their count under
      // the users tile so the KPI row counts every learner.
      footerNote: (stats.guestCount ?? 0) > 0
        ? t("admin.users.guestsCount", { n: String(stats.guestCount) })
        : undefined,
      href: "/admin/users",
    },
    { label: t("admin.stats.sessions"), value: stats.sessionCount, icon: Activity, color: "info", href: "/admin/users" },
    {
      label: t("admin.stats.content"),
      value: stats.contentCount,
      icon: FileText,
      color: "success",
      // The object-count split the worker already returns: published vs
      // draft, so the tile states what the number is made of.
      footerNote: t("admin.stats.contentBreakdown", { published: String(stats.publishedCount), drafts: String(stats.draftCount) }),
      href: "/admin/content",
    },
    {
      label: t("admin.stats.pending"),
      value: stats.pendingCount,
      icon: ClipboardList,
      color: stats.pendingCount ? "warning" : "primary",
      attention: stats.pendingCount > 0,
      href: "/admin/review",
    },
    {
      label: t("admin.stats.tickets"),
      value: stats.ticketCount ?? 0,
      icon: Ticket,
      color: (stats.ticketCount ?? 0) ? "warning" : "primary",
      attention: (stats.ticketCount ?? 0) > 0,
      // Total non-deleted tickets, when it differs from the headline.
      footerNote: (stats.ticketTotalCount ?? 0) > (stats.ticketCount ?? 0)
        ? t("admin.stats.ticketTotal", { n: String(stats.ticketTotalCount ?? 0) })
        : undefined,
      href: "/admin/tickets",
    },
    // Exams tile only when the exam plugin is on (engines.exam) — the grid
    // below adapts its column count so the row never shows a gap.
    ...(isEngineEnabled("exam")
      ? [{
          label: t("admin.stats.exams"),
          value: stats.activeExams ?? 0,
          icon: GraduationCap,
          color: ((stats.pendingGrading ?? 0) > 0 ? "warning" : "primary") as "warning" | "primary",
          // Active exams are context, not work; only pending grading is an
          // outstanding action.
          attention: (stats.pendingGrading ?? 0) > 0,
          // Written answers still awaiting a grade — the number an admin
          // actually needs to act on next.
          footerNote: (stats.pendingGrading ?? 0) > 0
            ? t("admin.stats.examsGrading", { n: String(stats.pendingGrading ?? 0) })
            : undefined,
          href: "/admin/exams",
        }]
      : []),
  ];

  // Split by intent: only NON-ZERO outstanding work belongs under "needs
  // attention". A quiet instance must not claim there is work to do, and
  // active exams are context unless something is actually awaiting grading.
  const actionTiles = tiles.filter((tile) => tile.attention);
  const contextTiles = tiles.filter((tile) => !tile.attention);

  const renderTiles = (list: typeof tiles) => (
    <div className={cn("grid grid-cols-2 gap-3", list.length === 2 ? "sm:grid-cols-2" : "sm:grid-cols-3")}>
      {list.map((tile) => (
        <StatTile
          key={tile.label}
          label={tile.label}
          value={tile.value}
          icon={tile.icon}
          color={tile.color}
          onClick={() => go(tile.href)}
          footer={
            tile.footerNote ? (
              <p className="text-[11px] text-muted-foreground mt-1.5 tabular-nums">{tile.footerNote}</p>
            ) : undefined
          }
        />
      ))}
    </div>
  );

  return (
    <div className="space-y-5">
      <section className="space-y-3">
        <SectionHeading icon={Inbox}>{t("admin.dashboard.attention")}</SectionHeading>
        {actionTiles.length > 0 ? renderTiles(actionTiles) : (
          <div className="osler-card--compact flex items-center gap-2 text-sm text-muted-foreground">
            <CheckCircle2 className="size-4 text-success shrink-0" aria-hidden="true" />
            {t("admin.dashboard.allClear")}
          </div>
        )}
      </section>
      <section className="space-y-3">
        <SectionHeading icon={Layers}>{t("admin.dashboard.overview")}</SectionHeading>
        {renderTiles(contextTiles)}
      </section>
    </div>
  );
}
