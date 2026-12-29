"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { LoadingState } from "@/components/osler/ui-primitives";
import { useI18n } from "@/components/osler/i18n-provider";
import { RouteReady } from "@/components/osler/route-ready";

/**
 * There is no Paid tab any more (Eyad, 2026-12-29): a pack's lock, price
 * and copy protection live on the pack in Content, unlocking a student
 * lives in Users, and plans live in Settings. This route stays as the
 * back-compatible door for old bookmarks and lands on Content, where the
 * paid controls now are. The workspace cohort rides along via the shell.
 */
export default function AdminBillingPage() {
  return (
    <AdminRouteGuard requireBatchAdmin>
      <RouteReady />
      <BillingRedirect />
    </AdminRouteGuard>
  );
}

function BillingRedirect() {
  const router = useRouter();
  const { t } = useI18n();
  React.useEffect(() => {
    const cohort = new URLSearchParams(window.location.search).get("cohort");
    router.replace(cohort ? `/admin/content?cohort=${encodeURIComponent(cohort)}` : "/admin/content");
  }, [router]);
  return <LoadingState label={t("admin.billing.loading")} />;
}
