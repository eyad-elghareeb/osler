"use client";

import { useRouter } from "next/navigation";
import { ShieldOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import { LoadingState } from "@/components/osler/ui-primitives";

interface AdminRouteGuardProps {
  /** When true, only users with role `admin` may view this page. */
  requireSuperAdmin?: boolean;
  children: React.ReactNode;
}

export function AdminRouteGuard({
  requireSuperAdmin = false,
  children,
}: AdminRouteGuardProps) {
  const { t } = useI18n();
  const router = useRouter();
  const identity = useAdminIdentity();
  const allowed = !requireSuperAdmin || identity.user.role === "admin";

  if (!allowed) {
    // Redirect from render, not from an effect. The previous version let the
    // deny screen paint first and replaced it on the next tick, so every
    // direct visit to a super-admin route flashed a red "Access denied" at a
    // content_admin who was simply sent to the wrong URL. The deny card is
    // now only reachable when a link is clicked *and* navigation is blocked
    // (e.g. a no-op router), where it explains what happened.
    router.replace("/admin/content");
    return <LoadingState label={t("common.loading")} />;
  }

  return children;
}

/**
 * Deny card for a user who is signed in but holds no admin role.
 *
 * Distinct from the guard above: the guard redirects a role that *is* an
 * admin but lacks super-admin rights (a content_admin hitting /admin/users),
 * because the fix is "go to a page you can use". This one is a real dead end
 * - there is no admin page this user may see - so it explains itself and
 * offers the only way forward, which is signing out.
 */
export function AdminAccessDenied({ onSignOut }: { onSignOut: () => void }) {
  const { t } = useI18n();
  return (
    <div className="flex h-screen items-center justify-center bg-background p-6 text-center">
      <div className="flex flex-col items-center gap-3">
        <div className="osler-empty__icon">
          <ShieldOff className="size-6" />
        </div>
        <h1 className="osler-empty__title">{t("admin.access.denied")}</h1>
        <p className="osler-empty__body">{t("admin.access.deniedDesc")}</p>
        <Button variant="outline" size="sm" onClick={onSignOut}>
          {t("admin.nav.signOut")}
        </Button>
      </div>
    </div>
  );
}
