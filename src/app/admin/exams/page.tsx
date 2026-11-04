"use client";

import { Suspense } from "react";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { ExamsAdmin } from "@/components/osler/admin/exams-admin";
import { RouteReady } from "@/components/osler/route-ready";

/**
 * Exams admin: schedule + scores panel. Admin-only (the worker's /v1/admin/exams
 * routes require the full admin role; a content_admin sees the guard's
 * "needs full admin" screen here).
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
  return (
    <AdminRouteGuard requireSuperAdmin>
      <ExamsAdmin />
    </AdminRouteGuard>
  );
}
