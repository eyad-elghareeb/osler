"use client";

/**
 * Host-rendered plugin page (/plugins/?plugin=&page=). Declarative blocks
 * only — text, lists and declared-domain links rendered with Osler UI.
 * No plugin HTML/CSS/JS ever reaches this surface.
 */

import * as React from "react";
import { useSearchParams } from "next/navigation";
import { Blocks } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useOslerRouter } from "@/lib/osler/navigation";
import { getPluginsState } from "@/lib/osler/plugins/api";
import { localizedText } from "@/lib/osler/plugins/surfaces";
import type { PluginPage as PluginPageData } from "@/lib/osler/plugins/types";
import { haptic } from "@/lib/osler/native";
import { CALCULATOR_PLUGIN_ID } from "@/lib/osler/plugins/calculator";
import { CalculatorSurface } from "@/components/osler/plugins/calculator-surface";
import { useCalculatorInstall } from "@/components/osler/plugins/calculator-install";

export function PluginPageView() {
  const calculatorInstall = useCalculatorInstall();
  const params = useSearchParams();
  const pluginId = params.get("plugin") ?? "";
  const pageId = params.get("page") ?? "";
  const { t, lang } = useI18n();
  const { navigate } = useOslerRouter();
  const [page, setPage] = React.useState<PluginPageData | null>(null);
  const [pluginName, setPluginName] = React.useState("");
  const [loaded, setLoaded] = React.useState(false);

  React.useEffect(() => {
    let alive = true;
    void getPluginsState()
      .then((state) => {
        if (!alive) return;
        const install = state.installs.find(
          (i) => i.pluginId === pluginId && i.effectiveEnabled,
        );
        const found = install?.manifest?.contributes.pages.find((pg) => pg.id === pageId);
        setPage(found ?? null);
        setPluginName(install?.manifest ? localizedText(install.manifest.name, lang) : "");
      })
      .catch(() => { if (alive) setPage(null); })
      .finally(() => { if (alive) setLoaded(true); });
    return () => { alive = false; };
  }, [pluginId, pageId, lang]);

  // The scientific calculator's page is the calculator body itself,
  // not declarative blocks (host surface, like Excalidraw in Notes).
  if (pluginId === CALCULATOR_PLUGIN_ID && calculatorInstall) {
    return (
      <div className="flex flex-1 min-h-0 items-start justify-center overflow-y-auto p-4">
        <div className="w-full drop-shadow-[0_24px_40px_rgba(0,0,0,.45)]"
          style={{ maxWidth: "min(380px, 92vw, calc((100dvh - 190px) / 1.9))" }}>
          <CalculatorSurface settings={calculatorInstall.settings} autoFocus />
        </div>
      </div>
    );
  }

  return (
    <div className="osler-page flex-1 min-h-0">
      <div className="osler-page__inner flex flex-col gap-4 py-6">
        {page ? (
          <>
            <div>
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Blocks className="size-3.5" /> {pluginName}
              </p>
              <h1 className="mt-1 text-xl font-bold tracking-tight">
                {localizedText(page.label, lang)}
              </h1>
              {page.description ? (
                <p className="mt-1 text-sm text-muted-foreground">
                  {localizedText(page.description, lang)}
                </p>
              ) : null}
            </div>
            <Card className="space-y-4 p-4 sm:p-5">
              {page.blocks.map((block, index) => (
                <div key={index} className="space-y-1.5">
                  {block.title ? (
                    <div className="font-semibold">{localizedText(block.title, lang)}</div>
                  ) : null}
                  {block.body ? (
                    <p className="text-sm leading-relaxed text-muted-foreground">
                      {localizedText(block.body, lang)}
                    </p>
                  ) : null}
                  {block.type === "list" && block.items ? (
                    <ul className="list-disc space-y-1 ps-5 text-sm text-muted-foreground">
                      {block.items.map((item, i) => (
                        <li key={i}>{localizedText(item, lang)}</li>
                      ))}
                    </ul>
                  ) : null}
                  {block.type === "link" && block.href ? (
                    <a
                      className="text-sm text-primary-bright underline"
                      href={block.href}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {block.title ? localizedText(block.title, lang) : block.href}
                    </a>
                  ) : null}
                </div>
              ))}
            </Card>
          </>
        ) : loaded ? (
          <Card className="space-y-3 p-5">
            <p className="text-sm text-muted-foreground">{t("plugins.pageNotFound")}</p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => { haptic("light"); navigate("settings", { section: "plugins" }); }}
            >
              {t("plugins.pageOpenSettings")}
            </Button>
          </Card>
        ) : null}
      </div>
    </div>
  );
}
