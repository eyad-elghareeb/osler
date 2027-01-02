"use client";

import { LayoutDashboard } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { useCohortWorkspace } from "@/components/osler/admin/cohort-workspace";
import { WorkspaceOverview } from "@/components/osler/admin/workspace-overview";
import { RouteReady } from "@/components/osler/route-ready";

/**
 * The batch workspace overview — this batch only. Instance-wide
 * surfaces (stats, health, analytics, AI/System settings) live outside
 * the workspace under the System door, super admin only, so no number
 * here can be mistaken for another batch's or every batch's.
 */
export default function AdminDashboardPage() {
  const { t } = useI18n();
  const workspace = useCohortWorkspace();
  const batch = workspace.label ?? t("admin.workspace.label");

  return (
    <AdminRouteGuard requireBatchAdmin>
      <RouteReady />
      <AdminPageFrame
        title={t("admin.workspace.overviewTitle", { cohort: batch })}
        inlineIcon={LayoutDashboard}
      >
        <WorkspaceOverview />
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}
