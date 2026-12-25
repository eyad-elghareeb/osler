"use client";

import { isAdminRole } from "@/lib/osler/roles";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import { useAdminSettings } from "@/components/osler/admin/admin-settings-context";
import { LoadingState } from "@/components/osler/ui-primitives";

/** Every admin route that exists. A stale Settings value (or a hand-edited
 *  localStorage entry) that names none of these used to build
 *  `/admin/<garbage>` — a blank page with no recovery. Unknown values fall
 *  back to the role default. */
const KNOWN_LANDINGS = new Set(["dashboard", "content", "review", "audit", "tickets", "users", "analytics", "notifications", "email", "settings"]);

/** Landing pages only a super-admin can actually open. A `content_admin`
 *  saved one of these in Settings, or inherited the default, and landed on
 *  an Access Denied screen that bounced them to /admin/content — a two-hop
 *  round trip that looked like a broken login. */
const SUPER_ADMIN_ONLY = new Set(["dashboard", "audit", "tickets", "analytics", "notifications", "email"]);
const BATCH_ADMIN_OK = new Set(["review", "users"]);

export function AdminHomeRedirect() {
  const router = useRouter();
  const identity = useAdminIdentity();
  const { settings } = useAdminSettings();

  useEffect(() => {
    const caps = identity.capabilities;
    const isSuper = caps.manageInstance ?? isAdminRole(identity.user.role);
    const isBatch = isSuper || caps.manageUsers === true;
    const saved = KNOWN_LANDINGS.has(settings.defaultLanding) ? settings.defaultLanding : (isSuper ? "dashboard" : "content");
    const landing = isSuper || !SUPER_ADMIN_ONLY.has(saved) && (isBatch || !BATCH_ADMIN_OK.has(saved)) ? saved : "content";
    const target = `/admin/${landing}`;
    router.replace(target);
  }, [identity, router, settings.defaultLanding]);

  return <LoadingState />;
}
