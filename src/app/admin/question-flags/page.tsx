"use client";

import { Flag } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { QuestionFlagsPanel } from "@/components/osler/admin/question-flags-panel";
import { RouteReady } from "@/components/osler/route-ready";

export default function AdminQuestionFlagsPage() {
  const { t } = useI18n();

  return (
    <AdminRouteGuard>
      <RouteReady />
      <AdminPageFrame
        title={t("admin.nav.questionFlags")}
        subtitle={t("admin.questionFlags.subtitle")}
        inlineIcon={Flag}
      >
        <QuestionFlagsPanel />
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}
