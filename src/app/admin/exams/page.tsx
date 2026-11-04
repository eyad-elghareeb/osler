"use client";

import { Suspense } from "react";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { ExamsAdmin, ExamsAdminNotConfigured } from "@/components/osler/admin/exams-admin";
import { RouteReady } from "@/components/osler/route-ready";
import { isEngineEnabled } from "@/lib/osler/config";

/**
 * Exams admin: schedule + scores panel. Admin-only (the worker's /v1/admin/exams
 * routes require the full admin role; a content_admin sees the guard's
 * "needs full admin" screen here). Gated by the exam plugin (engines.exam,
 * default off) — direct URLs render a dedicated state instead of the console.
 */
export default function AdminExamsPage() {
  return (
    <Suspense fallback={null}>
      <RouteReady />
      <AdminExamsView />
    </Suspense>
  );
}

function AdminExamsView() {
  if (!isEngineEnabled("exam")) return <ExamsAdminNotConfigured />;
  return (
    <AdminRouteGuard requireSuperAdmin>
      <ExamsAdmin />
    </AdminRouteGuard>
  );
}
