"use client";

import { Activity } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { HealthPanel } from "@/components/osler/admin/health-panel";
import { RouteReady } from "@/components/osler/route-ready";

/**
 * Health — what the instance says about itself.
 *
 * Admin-only: the worker answers /v1/admin/health for an admin session and
 * refuses everyone else, so the guard here keeps a content_admin from opening a
 * page that would only 403.
 */
export default function AdminHealthPage() {
  const { t } = useI18n();

  return (
    <AdminRouteGuard requireSuperAdmin>
      <RouteReady />
      <AdminPageFrame title={t("admin.nav.health")} subtitle={t("admin.health.subtitle")} inlineIcon={Activity}>
        <HealthPanel />
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}
