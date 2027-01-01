"use client";

/**
 * Host-rendered plugin dashboard card. Static declared text/list, an
 * optional declarative action button, and — only with progress.read —
 * the student's own live progress totals computed by the host. No maker
 * call happens on render.
 */

import * as React from "react";
import { Blocks } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { useOslerRouter } from "@/lib/osler/navigation";
import { ACCOUNT_SCOPE_EVENT, readPluginProgress } from "@plugins/_host/api";
import { currentCloudUserId } from "@/lib/osler/cloud/session-store";
import { localizedText, runSurfaceAction, surfaceActionHost } from "@plugins/_host/surfaces";
import type { PluginAction, PluginDashboardCard } from "@plugins/_host/types";

export function PluginDashboardCardView({
  card,
  action,
}: {
  card: PluginDashboardCard;
  action?: PluginAction;
}) {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const { navigate } = useOslerRouter();
  const [summary, setSummary] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [confirming, setConfirming] = React.useState(false);

  const [accountId, setAccountId] = React.useState<string | null>(() => currentCloudUserId());
  React.useEffect(() => {
    const onAccountScope = () => {
      // The previous student's totals (and any open confirm) go now.
      setSummary(null);
      setConfirming(false);
      setAccountId(currentCloudUserId());
    };
    window.addEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    return () => window.removeEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
  }, []);
  React.useEffect(() => {
    if (card.source !== "progress-summary" || !card.pluginId) return;
    let alive = true;
    setSummary(null);
    void readPluginProgress(card.pluginId)
      .then((result) => {
        if (alive && currentCloudUserId() === accountId) {
          setSummary(t("plugins.progressSummary", { ...result.summary }));
        }
      })
      .catch(() => { if (alive) setSummary(null); });
    return () => { alive = false; };
  }, [card.source, card.pluginId, t, accountId]);

  const needsConfirm = !!action && action.kind !== "widget" && action.kind !== "page" && action.kind !== "anki-export";
  const actionHost = surfaceActionHost(action) ?? null;
  const run = async (confirmed = false) => {
    if (!card.pluginId || !card.actionId) return;
    // Destructive/progress/link/webhook actions get an explicit
    // confirm row naming the plugin — confirm is never derived from
    // action.destructive itself.
    if (needsConfirm && !confirmed) { setConfirming(true); return; }
    haptic("light");
    setBusy(true);
    setConfirming(false);
    try {
      const result = await runSurfaceAction(card.pluginId, card.actionId, {
        surface: "dashboard",
        confirm: confirmed,
      });
      if (result.kind === "page") navigate("plugin-page", { plugin: result.pluginId, pluginPage: result.pageId });
      else if (result.kind === "link") window.open(result.href, "_blank", "noopener,noreferrer");
      else if (result.kind === "widget") { /* opened by runSurfaceAction */ }
      else if (result.kind === "progress") {
        toast({ title: t(result.written > 0 ? "plugins.progressDone" : "plugins.nothingQueued") });
      } else {
        toast({ title: t(result.queued > 0 ? "plugins.actionQueued" : "plugins.nothingQueued") });
      }
    } catch {
      toast({ title: t("plugins.failed"), variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="mb-6 space-y-2 p-4">
      <div className="flex items-center gap-2">
        <Blocks className="size-4 shrink-0 text-muted-foreground" />
        <h3 dir="auto" className="min-w-0 flex-1 break-words text-sm font-semibold">
          {localizedText(card.title, lang)}
        </h3>
        <span dir="auto" className="shrink-0 break-words text-xs text-muted-foreground">
          {localizedText(card.pluginName, lang)}
        </span>
      </div>
      {card.body ? (
        <p dir="auto" className="break-words text-sm text-muted-foreground">{localizedText(card.body, lang)}</p>
      ) : null}
      {card.items?.length ? (
        <ul className="list-disc space-y-1 ps-5 text-sm text-muted-foreground">
          {card.items.map((item, i) => <li key={i} dir="auto" className="break-words">{localizedText(item, lang)}</li>)}
        </ul>
      ) : null}
      {summary ? <p className="text-sm font-medium">{summary}</p> : null}
      {card.actionId && action && confirming ? (
        <div className="space-y-2 rounded-lg bg-warning-soft p-3 text-sm">
          <p dir="auto" className="break-words">
            {t("plugins.actionConfirm", {
              action: localizedText(action.label, lang),
              name: localizedText(card.pluginName, lang) || card.pluginId || "",
            })}
          </p>
          {actionHost ? (
            <p dir="ltr" className="break-all text-xs text-muted-foreground">
              {t("plugins.actionDestination", { host: actionHost })}
            </p>
          ) : null}
          <div className="flex gap-2">
            <Button size="sm" variant={action.destructive ? "destructive" : "default"}
              loading={busy} onClick={() => void run(true)}>
              {t("plugins.confirmAction")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
              {t("plugins.cancel")}
            </Button>
          </div>
        </div>
      ) : card.actionId && action ? (
        <Button size="sm" variant="outline" loading={busy} onClick={() => void run()}>
          <span dir="auto" className="break-words">{localizedText(action.label, lang)}</span>
        </Button>
      ) : null}
    </Card>
  );
}
