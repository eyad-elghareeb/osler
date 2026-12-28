"use client";

// The Cloudflare plan switch.
//
// The Worker sizes every budget it has (daily write caps, the subrequest
// ledger, per-IP rate limits) for Cloudflare's free tier by default, because a
// free account hard-fails queries once it crosses its row budget rather than
// slowing down. An instance on a paid account carries roughly ten times the
// budget, and this switch is the one thing that tells it so: it writes
// `worker.paidPlan` into the instance config, which the Worker reads within a
// minute (its config cache is 60 seconds per isolate). No redeploy.
//
// The save is a section patch (`worker.paidPlan` only), merged onto the
// current document by the Worker — it cannot restore a stale copy of any
// other section the way the old read-whole/write-whole flow could.

import * as React from "react";
import { Gauge, Loader2, TriangleAlert } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { toast } from "@/hooks/use-toast";
import { OslerCard } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { adminApi } from "@/components/osler/admin/admin-api";

type InstanceConfig = Record<string, unknown>;

function workerSection(config: InstanceConfig): Record<string, unknown> {
  const worker = config.worker;
  if (!worker || typeof worker !== "object" || Array.isArray(worker)) return {};
  return { ...(worker as Record<string, unknown>) };
}

export function PlanSettingsSection() {
  const { t } = useI18n();
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [paid, setPaid] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const configRef = React.useRef<InstanceConfig | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const config = await adminApi.getSiteConfig();
        if (cancelled) return;
        configRef.current = config;
        // Only a literal true counts as paid — the Worker reads it the same
        // way, so the switch shows what the Worker will actually do.
        setPaid(workerSection(config).paidPlan === true);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const save = async (next: boolean) => {
    const config = configRef.current;
    if (!config) return;
    setSaving(true);
    setError(null);
    const updated: InstanceConfig = {
      ...config,
      worker: { ...workerSection(config), paidPlan: next },
    };
    try {
      await adminApi.patchSiteConfig({ worker: { paidPlan: next } });
      configRef.current = updated;
      setPaid(next);
      haptic("success");
      toast({ title: t("admin.plan.saved.title"), description: t(next ? "admin.plan.saved.paid" : "admin.plan.saved.free") });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      toast({ title: t("admin.plan.saved.failed"), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <OslerCard className="p-6">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Gauge className="h-4 w-4 text-muted-foreground" />
              <Label htmlFor="paid-plan" className="text-base font-semibold">
                {t("admin.plan.title")}
              </Label>
            </div>
            <p className="text-sm text-muted-foreground">{t("admin.plan.description")}</p>
          </div>
          {loading ? (
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          ) : (
            <Switch
              id="paid-plan"
              checked={paid}
              disabled={saving || !!error}
              onCheckedChange={(next) => void save(next)}
              aria-label={t("admin.plan.title")}
            />
          )}
        </div>

        <div className="mt-4 space-y-2 text-sm text-muted-foreground">
          <p>{t("admin.plan.whatChanges")}</p>
          <ul className="list-disc space-y-1 ps-5">
            <li>{t("admin.plan.change.writes")}</li>
            <li>{t("admin.plan.change.subrequests")}</li>
            <li>{t("admin.plan.change.rateLimits")}</li>
          </ul>
          <p>{t("admin.plan.applies")}</p>
        </div>

        {error ? (
          <div className="mt-4 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{t("admin.plan.error")}</span>
          </div>
        ) : null}

        <div className="mt-4 flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">{t("admin.plan.defaultHint")}</p>
          <Button variant="outline" size="sm" disabled={loading || saving} onClick={() => void save(paid)}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : t("admin.plan.refresh")}
          </Button>
        </div>
      </OslerCard>
    </div>
  );
}
