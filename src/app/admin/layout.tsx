"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { CloudOff } from "lucide-react";
import { AdminShell } from "@/components/osler/admin/admin-shell";
import { AdminAssistantProvider } from "@/components/osler/admin/admin-assistant-provider";
import { AdminAssistantWindow } from "@/components/osler/admin/admin-assistant-window";
import { LoadingState } from "@/components/osler/ui-primitives";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import { cloudEnabled } from "@/lib/osler/cloud";
import { ensureAdminStrings } from "@/lib/osler/i18n";

/**
 * Admin layout — static-export compatible.
 *
 * The old version used `next/headers` (server-side) to read the
 * `CF-Access-Authenticated-User-Email` header injected by Cloudflare Access.
 * Static export has no server runtime, so we can't read headers server-side.
 *
 * Instead, the AdminShell fetches the CF Access email client-side via the
 * Worker endpoint `GET /v1/admin/access`. The Worker reads the
 * `CF-Access-Authenticated-User-Email` request header and returns it. This
 * requires Cloudflare Access to be configured to protect BOTH:
 *   - `your-app.pages.dev/admin*` (the Pages site)
 *   - `your-worker.workers.dev/v1/admin/*` (the Worker)
 *
 * Same Access app, multiple hostnames. See docs/cloudflare-backend.md.
 *
 * Admin auth itself (the bearer token + role check) is unchanged — the
 * client reads it from sessionStorage and calls `/v1/admin/me` to verify.
 *
 * Route gating: the admin panel is a cloud-only surface — it talks to the
 * Worker's `/v1/admin/*` endpoints and drives R2 content. On a non-cloud
 * instance there is NO admin route: the layout redirects to the app root
 * instead of rendering any admin UI.
 */
export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const { t, lang } = useI18n();
  // Admin surfaces are the only readers of the admin.* string namespace, so
  // they own its dictionary load — chunked per language, merged into the
  // active table in place (see ensureAdminStrings).
  React.useEffect(() => {
    void ensureAdminStrings(lang);
  }, [lang]);
  // `null` = still resolving, `false` = no Worker, `"error"` = the check
  // itself failed. A boolean alone left the last case spinning forever.
  const [cloudOn, setCloudOn] = React.useState<boolean | "error" | null>(null);
  const [retries, setRetries] = React.useState(0);

  React.useEffect(() => {
    let cancelled = false;
    setCloudOn(null);
    void cloudEnabled()
      .then((enabled) => {
        if (cancelled) return;
        if (enabled) setCloudOn(true);
        else {
          setCloudOn(false);
          router.replace("/");
        }
      })
      .catch(() => {
        if (!cancelled) setCloudOn("error");
      });
    return () => { cancelled = true; };
  }, [router, retries]);

  if (cloudOn === "error") {
    return (
      <div className="flex h-screen supports-[height:100dvh]:h-[100dvh] items-center justify-center bg-background p-6">
        <div className="flex max-w-md flex-col items-center gap-4 text-center">
          <div className="osler-empty__icon">
            <CloudOff className="size-6" />
          </div>
          <div>
            <h1 className="osler-empty__title">{t("admin.cloudRequired.title")}</h1>
            <p className="osler-empty__body">{t("admin.cloudRequired.body")}</p>
          </div>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => setRetries((n) => n + 1)}>
              {t("admin.loadFailed.retry")}
            </Button>
            <Button size="sm" onClick={() => router.replace("/")}>
              {t("admin.cloudRequired.back")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (cloudOn !== true) {
    return (
      <div className="flex h-screen supports-[height:100dvh]:h-[100dvh] items-center justify-center bg-background">
        <LoadingState />
      </div>
    );
  }

  // The assistant lives here, beside the pages rather than inside one: a route
  // change swaps `children` and leaves the provider and its window mounted, so
  // the conversation survives navigation.
  return (
    <AdminShell>
      <AdminAssistantProvider>
        <AdminAssistantWindow />
        {children}
      </AdminAssistantProvider>
    </AdminShell>
  );
}

