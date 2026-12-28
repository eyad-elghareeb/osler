"use client";

import dynamic from "next/dynamic";
import { LayoutDashboard } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import { StatsOverview } from "@/components/osler/admin/stats-overview";
import { ContentInventory } from "@/components/osler/admin/content-inventory";
import { AdminQuickActions } from "@/components/osler/admin/admin-quick-actions";
import { HealthPanel } from "@/components/osler/admin/health-panel";
import { Skeleton } from "@/components/ui/skeleton";
import { RouteReady } from "@/components/osler/route-ready";
import { FadeIn } from "@/components/osler/motion-primitives";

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
  // Analytics events carry no cohort, so the digest stays an instance
  // surface; a batch_admin's dashboard is their scoped stats instead.
  const instanceAdmin = identity.capabilities.manageInstance ?? identity.capabilities.manageUsers ?? false;

  return (
    <AdminRouteGuard requireBatchAdmin>
      <RouteReady />
      <AdminPageFrame
        title={t("admin.nav.dashboard")}
        subtitle={t("admin.dashboard.subtitle")}
        inlineIcon={LayoutDashboard}
        eyebrow={t("admin.shell.brandAdmin")}
      >
        <div className="space-y-6">
          {/* Each block fades in on its own beat — the page never blanks, and
              the hierarchy reads in order: decisions → context → trend → tools. */}
          <FadeIn y={8}>
            {/* Renders its own grouped skeleton tiles while the fetch is in
                flight, so the layout is stable from the first paint. */}
            <StatsOverview />
          </FadeIn>
          <FadeIn y={8} delay={0.05}>
            {/* Instance health lives here, not in a tab of its own; the old
                /admin/health route redirects to this section's anchor. */}
            <HealthPanel />
          </FadeIn>
          <FadeIn y={8} delay={0.08}>
            <ContentInventory />
          </FadeIn>
          {instanceAdmin ? (
            <FadeIn y={8} delay={0.1}>
              <DashboardAnalyticsPreview />
            </FadeIn>
          ) : null}
          <FadeIn y={8} delay={0.15}>
            <AdminQuickActions />
          </FadeIn>
        </div>
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}
