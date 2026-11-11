"use client";

import { FileDown } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { AdvancedExport } from "@/components/osler/admin/export/advanced-export";
import { RouteReady } from "@/components/osler/route-ready";

export default function AdminExportPage() {
  const { t } = useI18n();

  return (
    <AdminRouteGuard>
      <RouteReady />
      <AdminPageFrame
        title={t("admin.export.title")}
        subtitle={t("admin.export.subtitle")}
        inlineIcon={FileDown}
      >
        <AdvancedExport />
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}
