"use client";

import { Mail } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { EmailAdmin } from "@/components/osler/admin/email-admin";
import { RouteReady } from "@/components/osler/route-ready";

export default function AdminEmailPage() {
  const { t } = useI18n();

  return (
    <AdminRouteGuard requireSuperAdmin>
      <RouteReady />
      <AdminPageFrame
        scope="instance"
        title={t("admin.nav.email")}
        subtitle={t("admin.email.subtitle")}
        inlineIcon={Mail}
      >
        <EmailAdmin />
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}
