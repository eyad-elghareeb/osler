"use client";

import { useRouter } from "next/navigation";
import { AlertTriangle } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { EmptyState } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";

/**
 * Route-level error boundary for the whole admin surface.
 *
 * With `output: "export"` there is no server error overlay to fall back on —
 * a render throw in any admin subtree previously blanked the panel with no
 * message and no way out but the browser back button. This catches it, says
 * what happened, and offers both a retry and a route back to a page that is
 * known to work.
 */
export default function AdminError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const { t } = useI18n();
  const router = useRouter();
  return (
    <div className="flex h-full items-center justify-center p-6">
      <EmptyState
        icon={AlertTriangle}
        title={t("admin.loadFailed.title")}
        // The digest is the only handle support has on a minified static
        // bundle, so surface it rather than guessing at the cause.
        description={error.digest ? `${t("admin.loadFailed.body")} (${error.digest})` : t("admin.loadFailed.body")}
        actions={
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button size="sm" onClick={reset}>
              {t("admin.loadFailed.retry")}
            </Button>
            <Button size="sm" variant="outline" onClick={() => router.push("/admin/dashboard")}>
              {t("admin.loadFailed.goHome")}
            </Button>
          </div>
        }
      />
    </div>
  );
}
