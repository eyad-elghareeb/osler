"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import { LoadingState } from "@/components/osler/ui-primitives";
import { RouteReady } from "@/components/osler/route-ready";

/**
 * Health used to be a tab of its own; it is a section of the System
 * analytics page now (instance-wide, outside the batch workspace). This route stays as the back-compatible door: bookmarks,
 * docs and muscle memory that name /admin/health land on the System analytics page's
 * health section, primed and scrolled into view by its #health hash.
 *
 * The redirect lives inside the guard: a cohort/content admin following
 * an old link is refused here (toast + a page they can use) instead of
 * being bounced through the System analytics route first.
 */
export default function AdminHealthPage() {
  return (
    <AdminRouteGuard requireSuperAdmin>
      <RouteReady />
      <HealthRedirect />
    </AdminRouteGuard>
  );
}

function HealthRedirect() {
  const router = useRouter();

  React.useEffect(() => {
    router.replace("/admin/analytics#health");
  }, [router]);

  return <LoadingState />;
}
