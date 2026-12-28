"use client";

import { isAdminRole } from "@/lib/osler/roles";
import * as React from "react";
import { useRouter } from "next/navigation";
import { ShieldOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import { useToast } from "@/hooks/use-toast";
import { LoadingState } from "@/components/osler/ui-primitives";

interface AdminRouteGuardProps {
  /** Instance-admin surfaces only (capabilities.manageInstance). */
  requireSuperAdmin?: boolean;
  /** Instance or batch_admin surfaces (capabilities.manageUsers); the Worker
   *  confines a batch_admin to their batches on every read/write. */
  requireBatchAdmin?: boolean;
  children: React.ReactNode;
}

export function AdminRouteGuard({
  requireSuperAdmin = false,
  requireBatchAdmin = false,
  children,
}: AdminRouteGuardProps) {
  const { t } = useI18n();
  const router = useRouter();
  const { toast } = useToast();
  const identity = useAdminIdentity();
  const caps = identity.capabilities;
  // A cohort-bound scope is never instance admin, whatever else the
  // capability map says: System surfaces are super admin only.
  const instanceAdmin = identity.scope?.global
    ?? caps.manageInstance
    ?? (caps.manageUsers && isAdminRole(identity.user.role));
  const allowed =
    (!requireSuperAdmin || instanceAdmin) &&
    (!requireBatchAdmin || instanceAdmin || caps.manageUsers === true);

  // Redirect from an effect, not from render: side-effects during render
  // double-fire under StrictMode dev and warn in concurrent mode. The deny
  // screen is intentionally never painted here — a content_admin on a
  // super-admin route is sent to a page they can use, with a toast saying
  // why instead of a silent teleport.
  const toastedRef = React.useRef(false);
  React.useEffect(() => {
    if (!allowed) {
      if (!toastedRef.current) {
        toastedRef.current = true;
        toast({ title: t("admin.access.redirected") });
      }
      router.replace("/admin/content");
    }
  }, [allowed, router, toast, t]);

  if (!allowed) {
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
    <main className="flex h-screen supports-[height:100dvh]:h-[100dvh] items-center justify-center bg-background p-6 text-center">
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
    </main>
  );
}

