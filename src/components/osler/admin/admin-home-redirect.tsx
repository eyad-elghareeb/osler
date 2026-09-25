"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import { useAdminSettings } from "@/components/osler/admin/admin-settings-context";
import { LoadingState } from "@/components/osler/ui-primitives";

/** Landing pages only a super-admin can actually open. A `content_admin`
 *  saved one of these in Settings, or inherited the default, and landed on
 *  an Access Denied screen that bounced them to /admin/content — a two-hop
 *  round trip that looked like a broken login. */
const SUPER_ADMIN_ONLY = new Set(["dashboard", "review", "audit", "tickets", "users", "analytics", "notifications"]);

export function AdminHomeRedirect() {
  const router = useRouter();
  const identity = useAdminIdentity();
  const { settings } = useAdminSettings();

  useEffect(() => {
    const isSuper = identity.user.role === "admin";
    const saved = settings.defaultLanding;
    const landing = isSuper || !SUPER_ADMIN_ONLY.has(saved) ? saved : "content";
    const target = `/admin/${landing}`;
    router.replace(target);
  }, [identity, router, settings.defaultLanding]);

  return <LoadingState />;
}
