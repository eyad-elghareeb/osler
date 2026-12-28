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
 * The guard stays, so a content_admin who follows an old link gets the same
 * refusal the old page gave rather than a Dashboard they cannot open.
 */
export default function AdminHealthPage() {
  const router = useRouter();

  React.useEffect(() => {
    router.replace("/admin/analytics#health");
  }, [router]);

  return (
    <AdminRouteGuard requireSuperAdmin>
      <RouteReady />
      <LoadingState />
    </AdminRouteGuard>
  );
}
