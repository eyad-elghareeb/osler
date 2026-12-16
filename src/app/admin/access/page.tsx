"use client";

import { KeyRound } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { AccessPanel } from "@/components/osler/admin/access-panel";
import { RouteReady } from "@/components/osler/route-ready";

/**
 * Access — invite-only mode.
 *
 * Admin-only, like the other surfaces that change who may be on the instance:
 * the worker refuses /v1/admin/invites and /v1/admin/access/* to anyone but an
 * admin, and the guard here keeps a content_admin from opening a page that
 * would only 403.
 */
export default function AdminAccessPage() {
  const { t } = useI18n();

  return (
    <AdminRouteGuard requireSuperAdmin>
      <RouteReady />
      <AdminPageFrame title={t("admin.nav.access")} subtitle={t("admin.access.subtitle")} inlineIcon={KeyRound}>
        <AccessPanel />
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}
