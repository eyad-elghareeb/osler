"use client";

import { GraduationCap } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { CohortsPanel } from "@/components/osler/admin/cohorts-panel";
import { RouteReady } from "@/components/osler/route-ready";

/**
 * Batches & semesters — creating and editing cohorts.
 *
 * Admin-only: the worker refuses /v1/admin/cohorts writes to anyone but an
 * admin, and the guard keeps a content_admin from opening a page that
 * would only 403.
 */
export default function AdminCohortsPage() {
  const { t } = useI18n();

  return (
    <AdminRouteGuard requireSuperAdmin>
      <RouteReady />
      <AdminPageFrame title={t("admin.nav.cohorts")} subtitle={t("admin.cohorts.subtitle")} inlineIcon={GraduationCap}>
        <CohortsPanel />
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}
