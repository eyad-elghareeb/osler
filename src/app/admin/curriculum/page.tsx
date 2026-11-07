"use client";

import { GraduationCap } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { CurriculumAdmin } from "@/components/osler/admin/curriculum-admin";
import { RouteReady } from "@/components/osler/route-ready";

export default function AdminCurriculumPage() {
  const { t } = useI18n();

  return (
    <AdminRouteGuard requireSuperAdmin>
      <RouteReady />
      <AdminPageFrame
        title={t("admin.curriculum.title")}
        subtitle={t("admin.curriculum.subtitle")}
        inlineIcon={GraduationCap}
      >
        <CurriculumAdmin />
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}
