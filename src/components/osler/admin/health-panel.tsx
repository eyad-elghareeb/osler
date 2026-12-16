"use client";

import * as React from "react";
import { AlertTriangle, CheckCircle2, RefreshCw } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { adminApi, type AdminInstanceHealth } from "./admin-api";

/**
 * Instance health: what a running instance can say about itself in one call.
 *
 * Read-only on purpose. Every row is a fact the worker measured, and a red row
 * names the dependency that is down rather than saying "unhealthy", because the
 * next thing an operator does is go and look at that dependency.
 */
export function HealthPanel() {
  const { t } = useI18n();
  const [health, setHealth] = React.useState<AdminInstanceHealth | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [checkedAt, setCheckedAt] = React.useState<number | null>(null);

  const load = React.useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await adminApi.instanceHealth();
      setHealth(next);
      setCheckedAt(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  // The server stamps its own clock; a client whose clock is minutes off shows
  // up here before it shows up as "why is my streak wrong".
  const skewSec = health && checkedAt ? Math.round((checkedAt - health.now) / 1000) : null;

  const row = (label: string, ok: boolean, detail: React.ReactNode) => (
    <div className="flex items-start justify-between gap-3 border-b border-border py-2.5 last:border-0">
      <span className="text-sm text-muted-foreground">{label}</span>
      <span className="flex items-center gap-2 text-sm font-medium">
        {detail}
        {ok ? (
          <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
        ) : (
          <AlertTriangle className="size-4 shrink-0 text-destructive" />
        )}
      </span>
    </div>
  );

  return (
    <div className="space-y-4">
      {/* The page frame already prints the subtitle; this row is just the action. */}
      <div className="flex items-center justify-end gap-2">
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={busy}>
          <RefreshCw className={busy ? "size-4 animate-spin" : "size-4"} />
          {t("admin.health.refresh")}
        </Button>
      </div>

      {error ? (
        <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">{error}</div>
      ) : null}

      {health ? (
        <div className="rounded-lg border border-border p-3">
          {row(
            t("admin.health.build"),
            Boolean(health.version),
            <span dir="ltr" className="font-mono text-xs">
              {health.version ?? t("admin.health.buildUnknown")}
            </span>,
          )}
          {row(
            t("admin.health.database"),
            health.database.ok,
            <span dir="ltr" className="tabular-nums">
              {health.database.users === null ? t("admin.health.unavailable") : health.database.users}
              {" / "}
              {health.database.invites === null ? t("admin.health.unavailable") : health.database.invites}
            </span>,
          )}
          {row(
            t("admin.health.storage"),
            health.storage.ok,
            <Badge variant="outline">
              {health.storage.bound
                ? health.storage.ok
                  ? t("admin.health.storageOk")
                  : t("admin.health.storageRefused")
                : t("admin.health.storageUnbound")}
            </Badge>,
          )}
          {row(
            t("admin.health.clock"),
            skewSec !== null && Math.abs(skewSec) < 60,
            <span dir="ltr" className="tabular-nums">
              {skewSec === null ? t("admin.health.unavailable") : `${skewSec > 0 ? "+" : ""}${skewSec}s`}
            </span>,
          )}
        </div>
      ) : null}

      <p className="text-xs text-muted-foreground">{t("admin.health.readOnly")}</p>
    </div>
  );
}
