"use client";

import { Share2 } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { CardStudio } from "@/components/osler/admin/cards/card-studio";
import { RouteReady } from "@/components/osler/route-ready";

export default function AdminCardsPage() {
  const { t } = useI18n();

  return (
    <AdminRouteGuard>
      <RouteReady />
      <AdminPageFrame
        title={t("admin.cards.title")}
        subtitle={t("admin.cards.subtitle")}
        inlineIcon={Share2}
      >
        <CardStudio />
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}
