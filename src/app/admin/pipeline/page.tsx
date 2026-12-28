"use client";

import { GitBranch } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { PipelinePanel } from "@/components/osler/admin/pipeline-panel";
import { RouteReady } from "@/components/osler/route-ready";

/**
 * Pipeline — the safe publish loop: dry run, publish the batch, undo it.
 *
 * Publish-tier: /v1/admin/content/publish-batch and the undo endpoint run
 * inside the resolved cohort's bucket prefix, so a batch_admin publishes
 * their own batch and a content_admin is refused — the guard keeps that
 * person off a page that would only 403.
 */
export default function AdminPipelinePage() {
  const { t } = useI18n();

  return (
    <AdminRouteGuard requireBatchAdmin>
      <RouteReady />
      <AdminPageFrame title={t("admin.nav.pipeline")} subtitle={t("admin.pipeline.subtitle")} inlineIcon={GitBranch}>
        <PipelinePanel />
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}
