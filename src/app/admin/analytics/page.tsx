"use client";

import dynamic from "next/dynamic";
import { BarChart3 } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { HubSkeleton } from "@/components/osler/ui-primitives";
import { RouteReady } from "@/components/osler/route-ready";
import { StatsOverview } from "@/components/osler/admin/stats-overview";
import { HealthPanel } from "@/components/osler/admin/health-panel";
import { ContentInventory } from "@/components/osler/admin/content-inventory";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * The analytics dashboard pulls in Recharts plus nine panels — the heaviest
 * chunk in the admin app. It loads lazily behind a structural skeleton so
 * the page frame (title, filters) paints first and stays interactive while
 * the chart code downloads.
 */
/** The 24h digest, moved here from the batch dashboard: instance
 *  numbers belong to System, not inside a batch workspace. */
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

const AnalyticsDashboard = dynamic(
  () =>
    import("@/components/osler/admin/analytics/analytics-dashboard").then(
      (m) => m.AnalyticsDashboard,
    ),
  {
    ssr: false,
    // `bare`: AdminPageFrame already supplies the page scroller and header,
    // so a second `.osler-page` here would nest a scroll region inside it.
    // `delayMs={0}`: chunk-load path — paint the skeleton immediately.
    loading: () => <HubSkeleton statCount={0} cardCount={3} header={false} bare delayMs={0} />,
  },
);

export default function AdminAnalyticsPage() {
  const { t } = useI18n();

  return (
    <AdminRouteGuard requireSuperAdmin>
      <RouteReady />
      <AdminPageFrame
        scope="instance"
        title={t("admin.analytics.title")}
        subtitle={t("admin.analytics.subtitle")}
        inlineIcon={BarChart3}
      >
        <div className="space-y-5">
          <StatsOverview />
          <HealthPanel />
          <ContentInventory />
          <DashboardAnalyticsPreview />
          <AnalyticsDashboard />
        </div>
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}
