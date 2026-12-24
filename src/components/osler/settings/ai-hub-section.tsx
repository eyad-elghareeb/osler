"use client";

/**
 * AI settings — one section, three tabs.
 *
 * Voice/OSCE (the student's own Gemini key, used direct from the device),
 * provider keys + usage (billed through the instance or the student's own
 * provider key), and connected agents (MCP tokens) used to be three
 * separate entries in the settings rail, which read as three unrelated
 * features and pushed every other section down the list. They are one
 * topic, so they are one section now; each pane keeps its own component
 * and its own lazy chunk, loaded when its tab is first opened.
 *
 * The old deep links keep working: `?section=aiKeys` and
 * `?section=agents` resolve to this section with the matching tab open
 * (see `resolveSettingsSection` in the settings hub).
 */

import * as React from "react";
import dynamic from "next/dynamic";
import { Bot, KeyRound, Loader2, Sparkles } from "lucide-react";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useI18n } from "@/components/osler/i18n-provider";
import { type StringKey } from "@/lib/osler/i18n";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { resilientImport } from "@/lib/osler/dynamic-import";
import { withChunkBoundary } from "@/components/osler/lazy-tools";

export type AiSettingsTab = "voice" | "providers" | "agents";

const PaneFallback = (
  <div className="py-16 flex items-center justify-center">
    <Loader2 className="size-6 animate-spin text-muted-foreground" />
  </div>
);
const mkPane = (
  loader: () => Promise<{ default: React.ComponentType<Record<string, unknown>> }>,
) => withChunkBoundary(dynamic(() => resilientImport(loader), { ssr: false, loading: () => PaneFallback }));

const VoicePane = mkPane(() => import("@/components/osler/settings/ai-section").then((m) => ({ default: m.AiSettingsSection })));
const ProvidersPane = mkPane(() => import("@/components/osler/settings/ai-provider-section").then((m) => ({ default: m.AiKeySettingsSection })));
const AgentsPane = mkPane(() => import("@/components/osler/settings/self-api-tokens-section").then((m) => ({ default: m.SelfApiTokensSection })));

const AI_TABS: { id: AiSettingsTab; labelKey: StringKey; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: "voice", labelKey: "settings.ai.tab.voice", icon: Sparkles },
  { id: "providers", labelKey: "settings.ai.tab.providers", icon: KeyRound },
  { id: "agents", labelKey: "settings.ai.tab.agents", icon: Bot },
];

export function AiHubSettingsSection({ initialTab = "voice" }: { initialTab?: AiSettingsTab }) {
  const { t } = useI18n();
  const [tab, setTab] = React.useState<AiSettingsTab>(initialTab);

  // A deep link (or a global-search pick) can name a tab while this section
  // is already open; follow it instead of staying on the previous tab.
  const prevInitialRef = React.useRef(initialTab);
  React.useEffect(() => {
    if (prevInitialRef.current === initialTab) return;
    prevInitialRef.current = initialTab;
    setTab(initialTab);
  }, [initialTab]);

  const pickTab = (next: string) => {
    haptic("selection");
    setTab(next as AiSettingsTab);
  };

  return (
    <Tabs value={tab} onValueChange={pickTab} className="gap-4">
      {/* Flush underline strip, no capsule: the tab bar sits on the surface
          like the desktop shell tabs, with the active tab outlined by its
          underline rather than lifted in a pill. */}
      <TabsList
        aria-label={t("settings.section.ai")}
        className="h-auto w-full justify-start gap-1 rounded-none border-b border-border bg-transparent p-0 text-muted-foreground"
      >
        {AI_TABS.map(({ id, labelKey, icon: Icon }) => (
          <TabsTrigger
            key={id}
            value={id}
            className={cn(
              "min-h-11 flex-none rounded-none border-0 border-b-2 border-transparent px-3 py-2 text-sm shadow-none",
              "data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:text-foreground data-[state=active]:shadow-none",
              "dark:data-[state=active]:border-primary dark:data-[state=active]:bg-transparent",
            )}
          >
            <Icon className="size-4" />
            {t(labelKey)}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value="voice">
        <VoicePane />
      </TabsContent>
      <TabsContent value="providers">
        <ProvidersPane />
      </TabsContent>
      <TabsContent value="agents">
        <AgentsPane />
      </TabsContent>
    </Tabs>
  );
}
