"use client";

import { CreditCard } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { BillingPanel } from "@/components/osler/admin/billing-panel";
import { RouteReady } from "@/components/osler/route-ready";

/**
 * Paid access — what this instance sells, and who has been given it.
 *
 * Admin-only, like the other surfaces that decide who may read what: the Worker
 * refuses /v1/admin/billing/* and /v1/admin/entitlements to anyone but an
 * admin, and the guard here keeps a content_admin off a page that would only
 * 403. A grant is a money path, so it is not a content admin's to make.
 */
export default function AdminBillingPage() {
  const { t } = useI18n();

  return (
    <AdminRouteGuard requireSuperAdmin>
      <RouteReady />
      <AdminPageFrame title={t("admin.nav.billing")} subtitle={t("admin.billing.subtitle")} inlineIcon={CreditCard}>
        <BillingPanel />
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}
