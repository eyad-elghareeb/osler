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
import { readPluginProgress } from "@/lib/osler/plugins/api";
import { localizedText, runSurfaceAction } from "@/lib/osler/plugins/surfaces";
import type { PluginAction, PluginDashboardCard } from "@/lib/osler/plugins/types";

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

  React.useEffect(() => {
    if (card.source !== "progress-summary" || !card.pluginId) return;
    let alive = true;
    void readPluginProgress(card.pluginId)
      .then((result) => {
        if (alive) setSummary(t("plugins.progressSummary", { ...result.summary }));
      })
      .catch(() => { if (alive) setSummary(null); });
    return () => { alive = false; };
  }, [card.source, card.pluginId, t]);

  const run = async () => {
    if (!card.pluginId || !card.actionId) return;
    haptic("light");
    setBusy(true);
    try {
      const result = await runSurfaceAction(card.pluginId, card.actionId, {
        surface: "dashboard",
        confirm: action?.destructive === true,
      });
      if (result.kind === "page") navigate("plugin-page", { plugin: result.pluginId, pluginPage: result.pageId });
      else if (result.kind === "link") window.open(result.href, "_blank", "noopener,noreferrer");
      else toast({ title: t(result.kind === "progress" ? "plugins.progressDone" : "plugins.actionQueued") });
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
        <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">
          {localizedText(card.title, lang)}
        </h3>
        <span className="shrink-0 text-xs text-muted-foreground">
          {localizedText(card.pluginName, lang)}
        </span>
      </div>
      {card.body ? (
        <p className="text-sm text-muted-foreground">{localizedText(card.body, lang)}</p>
      ) : null}
      {card.items?.length ? (
        <ul className="list-disc space-y-1 ps-5 text-sm text-muted-foreground">
          {card.items.map((item, i) => <li key={i}>{localizedText(item, lang)}</li>)}
        </ul>
      ) : null}
      {summary ? <p className="text-sm font-medium">{summary}</p> : null}
      {card.actionId && action ? (
        <Button size="sm" variant="outline" loading={busy} onClick={() => void run()}>
          {localizedText(action.label, lang)}
        </Button>
      ) : null}
    </Card>
  );
}
