"use client";

/**
 * The workspace overview: what this batch is, and its six doors.
 * Every number here is read inside the workspace scope (the seam-bound
 * transport), so a stat can never quietly be another batch's — or every
 * batch's. Instance-wide numbers live in their own labelled section on
 * the dashboard, super admin only.
 */
import * as React from "react";
import Link from "next/link";
import { ClipboardList, CreditCard, FileBadge, FileText, GraduationCap, Settings as SettingsIcon, Users } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { adminApi } from "@/components/osler/admin/admin-api";
import { withCohortParam } from "@/components/osler/admin/admin-api/cohort";
import { useCohortWorkspace } from "@/components/osler/admin/cohort-workspace";
import { Skeleton } from "@/components/ui/skeleton";

const DOORS = [
  { href: "/admin/content", icon: FileText, labelKey: "admin.workspace.content", descKey: "admin.workspace.contentDesc" },
  { href: "/admin/users", icon: Users, labelKey: "admin.workspace.students", descKey: "admin.workspace.studentsDesc" },
  { href: "/admin/billing", icon: CreditCard, labelKey: "admin.workspace.paid", descKey: "admin.workspace.paidDesc" },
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
      className="flex min-h-11 flex-col justify-center rounded-xl border border-border bg-card px-4 py-3 outline-none transition-colors hover:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-ring/50"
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

  return (
    <div className="space-y-6">
      <section aria-label={t("admin.workspace.overview")} className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="flex min-h-11 flex-col justify-center rounded-xl border border-border bg-card px-4 py-3">
          <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Users className="size-3.5" aria-hidden="true" />
            {t("admin.workspace.members")}
          </span>
          <span className="mt-0.5 text-2xl font-bold tabular-nums">{entry?.memberCount ?? 0}</span>
        </div>
        {stat("admin.workspace.pendingReview", pending, "/admin/review")}
        {stat("admin.workspace.examsCount", exams, "/admin/exams")}
        <div className="flex min-h-11 flex-col justify-center rounded-xl border border-border bg-card px-4 py-3">
          <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <GraduationCap className="size-3.5" aria-hidden="true" />
            {t("admin.workspace.semesters")}
          </span>
          {entry && entry.semesters.length > 0 ? (
            <span dir="auto" className="mt-1 truncate text-sm font-medium">
              {entry.semesters.map((s) => s.label).join(" · ")}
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

      <nav aria-label={t("admin.workspace.label")} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {DOORS.map((door) => {
          const Icon = door.icon;
          return (
            <Link
              key={door.href}
              href={withCohortParam(door.href, selected)}
              onClick={() => haptic("selection")}
              className={cn(
                "group flex min-h-11 items-start gap-3 rounded-xl border border-border bg-card px-4 py-4 outline-none transition-colors",
                "hover:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-ring/50",
              )}
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary-soft">
                <Icon className="size-5 text-primary" aria-hidden="true" />
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-semibold">{t(door.labelKey as never)}</span>
                <span className="mt-0.5 block text-sm text-muted-foreground">{t(door.descKey as never)}</span>
              </span>
            </Link>
          );
        })}
        <Link
          href={withCohortParam("/admin/review", selected)}
          onClick={() => haptic("selection")}
          className="group flex min-h-11 items-start gap-3 rounded-xl border border-border bg-card px-4 py-4 outline-none transition-colors hover:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-warning-soft">
            <ClipboardList className="size-5 text-warning" aria-hidden="true" />
          </span>
          <span className="min-w-0">
            <span className="block text-sm font-semibold">{t("admin.nav.review")}</span>
            <span className="mt-0.5 block text-sm text-muted-foreground">
              {pending.value != null
                ? `${t("admin.workspace.pendingReview")}: ${pending.value}`
                : t("admin.workspace.overviewSubtitle", { cohort: workspace.label ?? "" })}
            </span>
          </span>
        </Link>
      </nav>
    </div>
  );
}
