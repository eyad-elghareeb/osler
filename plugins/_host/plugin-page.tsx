"use client";

/**
 * Host-rendered plugin page (/plugins/?plugin=&page=). Declarative blocks
 * only — text, lists and declared-domain links rendered with Osler UI.
 * No plugin HTML/CSS/JS ever reaches this surface.
 */

import * as React from "react";
import { useSearchParams } from "next/navigation";
import { Blocks, Loader2 } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useOslerRouter } from "@/lib/osler/navigation";
import { ACCOUNT_SCOPE_EVENT, getPluginsState } from "@plugins/_host/api";
import { currentCloudUserId } from "@/lib/osler/cloud/session-store";
import { localizedText } from "@plugins/_host/surfaces";
import type { PluginPage as PluginPageData } from "@plugins/_host/types";
import { haptic } from "@/lib/osler/native";
import { FIRST_PARTY_PLUGIN_PAGES } from "@plugins/_host/first-party-pages";
import { useOfficialPluginPage } from "@plugins/_host/official-pages";

export function PluginPageView() {
  const params = useSearchParams();
  const pluginId = params.get("plugin") ?? "";
  const pageId = params.get("page") ?? "";
  const officialPage = useOfficialPluginPage(pluginId, pageId, params.get("item"));
  const { t, lang } = useI18n();
  const { navigate } = useOslerRouter();
  const [page, setPage] = React.useState<PluginPageData | null>(null);
  const [pluginName, setPluginName] = React.useState("");
  const [loaded, setLoaded] = React.useState(false);
  const [loadError, setLoadError] = React.useState(false);
  const [retrySeq, setRetrySeq] = React.useState(0);
  const [accountId, setAccountId] = React.useState<string | null>(() => currentCloudUserId());
  React.useEffect(() => {
    const onAccountScope = () => setAccountId(currentCloudUserId());
    window.addEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    return () => window.removeEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
  }, []);

  React.useEffect(() => {
    let alive = true;
    // Reset on param change: never flash the previous plugin's page
    // (or its name) under the new route.
    setPage(null);
    setPluginName("");
    setLoaded(false);
    setLoadError(false);
    void getPluginsState()
      .then((state) => {
        if (!alive || currentCloudUserId() !== accountId) return;
        const install = state.installs.find(
          (i) => i.pluginId === pluginId && i.effectiveEnabled,
        );
        const found = install?.manifest?.contributes.pages.find((pg) => pg.id === pageId);
        setPage(found ?? null);
        setPluginName(install?.manifest ? localizedText(install.manifest.name, lang) : "");
      })
      .catch(() => { if (alive) { setPage(null); setLoadError(true); } })
      .finally(() => { if (alive) setLoaded(true); });
    return () => { alive = false; };
  }, [pluginId, pageId, lang, retrySeq, accountId]);

  const genericPage = (
    <div className="osler-page flex-1 min-h-0">
      <div className="osler-page__inner flex flex-col gap-4">
        {page ? (
          <>
            <div>
              <p dir="auto" className="flex items-center gap-1.5 break-words text-xs text-muted-foreground">
                <Blocks className="size-3.5" /> {pluginName}
              </p>
              <h1 dir="auto" className="mt-1 break-words text-xl font-bold tracking-tight">
                {localizedText(page.label, lang)}
              </h1>
              {page.description ? (
                <p dir="auto" className="mt-1 break-words text-sm text-muted-foreground">
                  {localizedText(page.description, lang)}
                </p>
              ) : null}
            </div>
            <Card className="space-y-4 p-4 sm:p-5">
              {page.blocks.map((block, index) => (
                <div key={index} className="space-y-1.5">
                  {block.title ? (
                    <div dir="auto" className="break-words font-semibold">{localizedText(block.title, lang)}</div>
                  ) : null}
                  {block.body ? (
                    <p dir="auto" className="break-words text-sm leading-relaxed text-muted-foreground">
                      {localizedText(block.body, lang)}
                    </p>
                  ) : null}
                  {block.type === "list" && block.items ? (
                    <ul className="list-disc space-y-1 ps-5 text-sm text-muted-foreground">
                      {block.items.map((item, i) => (
                        <li key={i} dir="auto" className="break-words">{localizedText(item, lang)}</li>
                      ))}
                    </ul>
                  ) : null}
                  {block.type === "link" && block.href ? (
                    <a
                      className="break-all text-sm text-primary-bright underline"
                      href={block.href}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <span dir="auto">{block.title ? localizedText(block.title, lang) : block.href}</span>
                      {" "}
                      <span dir="ltr" className="text-xs text-muted-foreground">
                        ({(() => { try { return new URL(block.href).host; } catch { return block.href; } })()})
                      </span>
                    </a>
                  ) : null}
                </div>
              ))}
            </Card>
          </>
        ) : !loaded ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
            <Loader2 className="size-5 animate-spin" /> {t("common.loading")}
          </div>
        ) : loadError ? (
          <Card className="space-y-3 p-5">
            <p className="text-sm text-destructive">{t("plugins.pageLoadFailed")}</p>
            <Button size="sm" variant="outline"
              onClick={() => { haptic("light"); setRetrySeq((n) => n + 1); }}>
              {t("common.retry")}
            </Button>
          </Card>
        ) : (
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
        )}
      </div>
    </div>
  );

  // First-party surfaces (e.g. the scientific calculator body) are
  // plugin-owned gates registered in first-party-pages.tsx; the host
  // only dispatches by declared plugin/page id and supplies the
  // generic page as the not-installed fallback.
  const FirstPartyPage = FIRST_PARTY_PLUGIN_PAGES[`${pluginId}:${pageId}`];
  if (FirstPartyPage) return <FirstPartyPage fallback={genericPage} />;
  // Official component pages (Upsilon, My Content): shape and gate
  // live in each plugin folder, connected by official-pages.tsx. A
  // disabled state returns null and falls through to the generic page.
  if (officialPage) return <>{officialPage}</>;
  return genericPage;
}
