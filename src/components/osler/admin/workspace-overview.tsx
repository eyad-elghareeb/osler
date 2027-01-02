"use client";

/**
 * The workspace overview: what this batch is, and its doors.
 * Every number here is read inside the workspace scope (the seam-bound
 * transport), so a stat can never quietly be another batch's — or every
 * batch's. Instance-wide numbers live in their own labelled section on
 * the dashboard, super admin only.
 */
import * as React from "react";
import Link from "next/link";
import { ChevronRight, ClipboardList, FileBadge, FileText, Settings as SettingsIcon, Users } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { adminApi } from "@/components/osler/admin/admin-api";
import { withCohortParam } from "@/components/osler/admin/admin-api/cohort";
import { useCohortWorkspace } from "@/components/osler/admin/cohort-workspace";
import { Skeleton } from "@/components/ui/skeleton";

const DOORS = [
  { href: "/admin/content", icon: FileText, labelKey: "admin.workspace.content", descKey: "admin.workspace.contentDesc" },
  { href: "/admin/users", icon: Users, labelKey: "admin.workspace.students", descKey: "admin.workspace.studentsDesc" },
  { href: "/admin/exams", icon: FileBadge, labelKey: "admin.workspace.exams", descKey: "admin.workspace.examsDesc" },
  { href: "/admin/cohorts", icon: SettingsIcon, labelKey: "admin.workspace.settings", descKey: "admin.workspace.settingsDesc" },
] as const;

type StatState = { value: number | null; failed: boolean };

export function WorkspaceOverview() {
  const { t } = useI18n();
  const workspace = useCohortWorkspace();
  const selected = workspace.selected;
  const entry = workspace.selectedEntry;
  const [pending, setPending] = React.useState<StatState>({ value: null, failed: false });
  const [exams, setExams] = React.useState<StatState>({ value: null, failed: false });
  const [nonce, setNonce] = React.useState(0);

  React.useEffect(() => {
    if (!selected) return;
    let cancelled = false;
    setPending({ value: null, failed: false });
    setExams({ value: null, failed: false });
    adminApi
      .badges(true)
      .then((r) => { if (!cancelled) setPending({ value: r.pendingCount, failed: false }); })
      .catch(() => { if (!cancelled) setPending({ value: null, failed: true }); });
    adminApi
      .listExams()
      .then((r) => { if (!cancelled) setExams({ value: r.exams?.length ?? 0, failed: false }); })
      .catch(() => { if (!cancelled) setExams({ value: null, failed: true }); });
    return () => { cancelled = true; };
  }, [selected, nonce]);

  const retry = () => {
    haptic("selection");
    setNonce((n) => n + 1);
  };

  const stat = (labelKey: string, state: StatState, href: string) => (
    <Link
      href={withCohortParam(href, selected)}
      onClick={() => haptic("selection")}
      className="flex min-h-11 flex-col justify-center px-3.5 py-2.5 outline-none transition-colors hover:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      <span className="text-xs font-medium text-muted-foreground">{t(labelKey as never)}</span>
      {state.failed ? (
        <span className="mt-1 text-sm text-destructive">{t("admin.workspace.statFailed")}</span>
      ) : state.value == null ? (
        <Skeleton className="mt-2 h-6 w-12" />
      ) : (
        <span className="mt-0.5 text-2xl font-bold tabular-nums">{state.value}</span>
      )}
    </Link>
  );

  const reviewRow = (
    <Link
      href={withCohortParam("/admin/review", selected)}
      onClick={() => haptic("selection")}
      className="flex min-h-11 items-center gap-3 px-3.5 py-2.5 outline-none transition-colors hover:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      <ClipboardList className="size-4 shrink-0 text-warning" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{t("admin.nav.review")}</span>
        <span className="block truncate text-xs text-muted-foreground">
          {pending.value != null
            ? `${t("admin.workspace.pendingReview")}: ${pending.value}`
            : t("admin.workspace.overviewSubtitle", { cohort: workspace.label ?? "" })}
        </span>
      </span>
      {pending.value != null && pending.value > 0 && (
        <span className="shrink-0 rounded-full bg-warning-soft px-2 py-0.5 text-xs font-semibold tabular-nums text-warning">
          {pending.value}
        </span>
      )}
      <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl-flip-x" aria-hidden="true" />
    </Link>
  );

  return (
    <div className="space-y-4">
      {/* One grouped stat strip: spacing and dividers group the numbers,
          four separate cards only repeated the same border. */}
      <section
        aria-label={t("admin.workspace.overview")}
        className="grid grid-cols-2 divide-border overflow-hidden rounded-xl border border-border bg-card max-lg:[&>*:nth-child(odd)]:border-e max-lg:[&>*:nth-child(-n+2)]:border-b lg:grid-cols-4 lg:divide-x lg:rtl:divide-x-reverse"
      >
        <div className="flex min-h-11 flex-col justify-center px-3.5 py-2.5">
          <span className="text-xs font-medium text-muted-foreground">{t("admin.workspace.members")}</span>
          <span className="mt-0.5 text-2xl font-bold tabular-nums">{entry?.memberCount ?? 0}</span>
        </div>
        {stat("admin.workspace.pendingReview", pending, "/admin/review")}
        {stat("admin.workspace.examsCount", exams, "/admin/exams")}
        <div className="flex min-h-11 flex-col justify-center px-3.5 py-2.5">
          <span className="text-xs font-medium text-muted-foreground">{t("admin.workspace.semesters")}</span>
          {entry && entry.semesters.length > 0 ? (
            <span dir="auto" className="mt-1 truncate text-sm font-medium">
              {entry.semesters.map((sem) => sem.label).join(" · ")}
            </span>
          ) : (
            <span className="mt-1 text-sm text-muted-foreground">{t("admin.workspace.noSemesters")}</span>
          )}
        </div>
      </section>

      {(pending.failed || exams.failed) && (
        <button
          type="button"
          onClick={retry}
          className="inline-flex min-h-11 items-center rounded-md border border-border px-4 text-sm font-medium outline-none hover:bg-muted/60 focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          {t("admin.workspace.retry")}
        </button>
      )}

      {/* Task rows in one divided surface instead of a second sidebar made
          of door cards. Review leads when work is actually waiting; the
          rest keep sidebar order so the two never disagree. */}
      <nav aria-label={t("admin.workspace.label")} className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
        {pending.value != null && pending.value > 0 && reviewRow}
        {DOORS.map((door) => {
          const Icon = door.icon;
          return (
            <Link
              key={door.href}
              href={withCohortParam(door.href, selected)}
              onClick={() => haptic("selection")}
              className="flex min-h-11 items-center gap-3 px-3.5 py-2.5 outline-none transition-colors hover:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-ring/50"
            >
              <Icon className="size-4 shrink-0 text-primary" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{t(door.labelKey as never)}</span>
                <span className="block truncate text-xs text-muted-foreground">{t(door.descKey as never)}</span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl-flip-x" aria-hidden="true" />
            </Link>
          );
        })}
        {!(pending.value != null && pending.value > 0) && reviewRow}
      </nav>
    </div>
  );
}
