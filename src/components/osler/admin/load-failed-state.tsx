"use client";

/**
 * Shared failure state for admin data fetches.
 *
 * Several admin surfaces previously returned `null` when a load failed, which
 * left a blank page behind a toast that had already scrolled away — the admin
 * couldn't tell a broken request from a rendering bug, and the only way out
 * was the browser back button. This gives every fetch one consistent
 * not-ok state: what failed, a retry that re-runs the same loader, and a way
 * back to a known-good route.
 */

import { useRouter } from "next/navigation";
import { CloudOff, FileWarning } from "lucide-react";
import { EmptyState } from "@/components/osler/ui-primitives";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";

export function LoadFailedState({
  onRetry,
  backHref,
  icon: Icon = FileWarning,
  detail,
}: {
  /** Re-runs the caller's loader. Omit to hide the retry affordance. */
  onRetry?: () => void;
  /** Where "go back" leads. Defaults to the admin dashboard. */
  backHref?: string;
  icon?: typeof FileWarning;
  /** Underlying error text, shown small so the cause is diagnosable. */
  detail?: string | null;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const href = backHref ?? "/admin/dashboard";
  return (
    <EmptyState
      icon={Icon}
      title={t("admin.loadFailed.title")}
      description={detail ? `${t("admin.loadFailed.body")} — ${detail}` : t("admin.loadFailed.body")}
      actions={
        <div className="flex flex-wrap items-center justify-center gap-2">
          {onRetry && (
            <Button size="sm" onClick={onRetry}>
              {t("admin.loadFailed.retry")}
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={() => router.push(href)}>
            {t("admin.loadFailed.goHome")}
          </Button>
        </div>
      }
    />
  );
}

/** Cloud-bound fetch that failed because there is no Worker. */
export function CloudUnavailableState({ onRetry }: { onRetry?: () => void }) {
  const { t } = useI18n();
  const router = useRouter();
  return (
    <EmptyState
      icon={CloudOff}
      title={t("admin.cloudRequired.title")}
      description={t("admin.cloudRequired.body")}
      actions={
        <div className="flex flex-wrap items-center justify-center gap-2">
          {onRetry && (
            <Button size="sm" variant="outline" onClick={onRetry}>
              {t("admin.loadFailed.retry")}
            </Button>
          )}
          <Button size="sm" onClick={() => router.replace("/")}>
            {t("admin.cloudRequired.back")}
          </Button>
        </div>
      }
    />
  );
}
