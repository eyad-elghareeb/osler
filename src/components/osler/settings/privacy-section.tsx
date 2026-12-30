"use client";

/**
 * Privacy / Analytics settings — the student-facing analytics opt-out.
 *
 * The preference itself lives in analytics.ts (a local flag + DNT/GPC), so
 * this surface only reads the resolved reason and calls setAnalyticsOptOut.
 * No tracking state is duplicated here.
 */

import * as React from "react";
import { BarChart3, FileText, ShieldCheck, EyeOff } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { analyticsDisabledReason, setAnalyticsOptOut } from "@/lib/osler/analytics";
import { loadConfig } from "@/lib/osler/config";
import { ToggleSwitch } from "@/components/osler/settings/backup-native-section";

export function PrivacySettingsSection() {
  const { t } = useI18n();
  // Initialize from the synchronous signals so the first paint never claims
  // "enabled" for a DNT / dev / no-cloud session before the effect corrects it.
  const initialReason = typeof window === "undefined" ? "ssr" : analyticsDisabledReason();
  const [optedOut, setOptedOut] = React.useState(initialReason === "user-opt-out");
  const [reason, setReason] = React.useState<string | null>(initialReason);

  const refresh = React.useCallback(() => {
    // analyticsDisabledReason also reads the async cloud config — re-check
    // once loadConfig resolves so a section opened during boot isn't stale.
    const current = analyticsDisabledReason();
    setReason(current);
    setOptedOut(current === "user-opt-out");
  }, []);

  React.useEffect(() => {
    let alive = true;
    refresh();
    void loadConfig().then(() => { if (alive) refresh(); }).catch(() => {});
    return () => { alive = false; };
  }, [refresh]);

  // The toggle shows the stored preference, but the STATUS must reflect the
  // effective state: DNT, dev builds and no-cloud all disable collection
  // regardless of what the switch says.
  const effectiveDisabled = reason !== null;
  const reasonKey = reason && reason !== "user-opt-out"
    ? `settings.privacy.reason.${reason}` as Parameters<typeof t>[0]
    : null;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 mb-2">
        <ShieldCheck className="size-5 text-primary" />
        <div>
          <h2 className="text-base font-semibold">{t("settings.section.privacy")}</h2>
          <p className="text-xs text-muted-foreground">{t("settings.section.privacy.desc")}</p>
        </div>
      </div>

      <Card className="flex flex-row items-start gap-3 p-5">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <BarChart3 className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold">{t("settings.privacy.title")}</h3>
          <p className="mt-1 text-xs text-muted-foreground">{t("settings.privacy.desc")}</p>
          <div className="mt-3 flex items-center justify-between gap-3">
            <span className="text-sm font-medium">
              {effectiveDisabled ? t("settings.privacy.disabled") : t("settings.privacy.enabled")}
            </span>
            <ToggleSwitch
              checked={!effectiveDisabled && !optedOut}
              disabled={reason !== null && reason !== "user-opt-out"}
              label={t("settings.privacy.toggle")}
              onChange={() => {
                const next = !optedOut;
                setAnalyticsOptOut(next);
                refresh();
                haptic(next ? "light" : "success");
              }}
            />
          </div>
          {reasonKey && (
            <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
              <EyeOff className="size-3.5" />
              {t(reasonKey)}
            </p>
          )}
        </div>
      </Card>

      <Button
        variant="outline"
        size="sm"
        className="gap-1.5"
        onClick={() => {
          haptic("selection");
          window.open("/docs/privacy-policy.md", "_blank", "noopener,noreferrer");
        }}
      >
        <FileText className="size-3.5" />
        {t("settings.privacy.openPolicy")}
      </Button>
    </div>
  );
}
