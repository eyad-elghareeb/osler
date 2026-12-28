"use client";

import dynamic from "next/dynamic";
import { LayoutDashboard } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import { useCohortWorkspace } from "@/components/osler/admin/cohort-workspace";
import { WorkspaceOverview } from "@/components/osler/admin/workspace-overview";
import { StatsOverview } from "@/components/osler/admin/stats-overview";
import { ContentInventory } from "@/components/osler/admin/content-inventory";
import { HealthPanel } from "@/components/osler/admin/health-panel";
import { Skeleton } from "@/components/ui/skeleton";
import { RouteReady } from "@/components/osler/route-ready";
import { FadeIn } from "@/components/osler/motion-primitives";
import { SectionHeading } from "@/components/osler/ui-primitives";

/**
 * The 24h analytics digest pulls in Recharts — the heaviest dependency in
 * the admin bundle. It loads lazily (own chunk + own skeleton) so the KPI
 * tiles and shortcut cards paint and stay interactive first; the chart
 * chunk and its Worker fetch follow right after.
 */
const DashboardAnalyticsPreview = dynamic(
  () =>
    import("@/components/osler/admin/dashboard-analytics").then(
      (m) => m.DashboardAnalyticsPreview,
    ),
  {
    ssr: false,
    loading: () => (
      <div className="space-y-4">
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="rounded-xl border border-border p-3.5 space-y-2">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-6 w-12" />
            </div>
          ))}
        </div>
        <Skeleton className="h-[200px] w-full rounded-lg" />
      </div>
    ),
  },
);

export default function AdminDashboardPage() {
  const { t } = useI18n();
  const identity = useAdminIdentity();
  const workspace = useCohortWorkspace();
  // Instance-wide surfaces (stats, health, analytics) aggregate every
  // batch, so they live below the workspace overview in their own
  // labelled section, super admin only — never mixed into the batch's
  // numbers, and never shown to a cohort admin.
  const instanceAdmin = identity.capabilities.manageInstance ?? identity.capabilities.manageUsers ?? false;
  const batch = workspace.label ?? t("admin.workspace.label");

  return (
    <AdminRouteGuard requireBatchAdmin>
      <RouteReady />
      <AdminPageFrame
        title={t("admin.workspace.overviewTitle", { cohort: batch })}
        subtitle={t("admin.workspace.overviewSubtitle", { cohort: batch })}
        inlineIcon={LayoutDashboard}
        breadcrumbs={[{ label: t("admin.workspace.overview") }]}
      >
        <div className="space-y-8">
          <FadeIn y={8}>
            <WorkspaceOverview />
          </FadeIn>
          {instanceAdmin ? (
            <section aria-label={t("admin.workspace.instance")} className="space-y-6 border-t border-border pt-6">
              <div>
                <SectionHeading>{t("admin.workspace.instance")}</SectionHeading>
                <p className="-mt-1 text-sm text-muted-foreground">
                  {t("admin.workspace.instanceNote", { cohort: batch })}
                </p>
              </div>
              <FadeIn y={8}>
                <StatsOverview />
              </FadeIn>
              <FadeIn y={8} delay={0.05}>
                {/* Instance health lives here, not in a tab of its own; the
                    old /admin/health route redirects to this section. */}
                <HealthPanel />
              </FadeIn>
              <FadeIn y={8} delay={0.08}>
                <ContentInventory />
              </FadeIn>
              <FadeIn y={8} delay={0.1}>
                <DashboardAnalyticsPreview />
              </FadeIn>
            </section>
          ) : null}
        </div>
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}
