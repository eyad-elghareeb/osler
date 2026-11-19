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
import { ToggleSwitch } from "@/components/osler/settings/backup-native-section";

export function PrivacySettingsSection() {
  const { t } = useI18n();
  const [optedOut, setOptedOut] = React.useState(false);
  const [reason, setReason] = React.useState<string | null>(null);

  React.useEffect(() => {
    setReason(analyticsDisabledReason());
    setOptedOut(analyticsDisabledReason() === "user-opt-out");
  }, []);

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

      <Card className="flex items-start gap-3 p-5">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <BarChart3 className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold">{t("settings.privacy.title")}</h3>
          <p className="mt-1 text-xs text-muted-foreground">{t("settings.privacy.desc")}</p>
          <div className="mt-3 flex items-center justify-between gap-3">
            <span className="text-sm font-medium">
              {optedOut ? t("settings.privacy.disabled") : t("settings.privacy.enabled")}
            </span>
            <ToggleSwitch
              checked={!optedOut}
              label={t("settings.privacy.toggle")}
              onChange={() => {
                const next = !optedOut;
                setAnalyticsOptOut(next);
                setOptedOut(next);
                setReason(analyticsDisabledReason());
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
