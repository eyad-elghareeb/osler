"use client";

/**
 * Admin AI settings — one section, four tabs, mirroring the student AI
 * hub. Voice & OSCE (the admin's own Gemini key), providers & usage
 * (their own provider keys and today's token split), the instance tab
 * (providers, custom OpenAI-compatible providers, model per feature,
 * limits and caps, voice ceilings, the instance key — super-admin
 * only), and agents (MCP tokens) used to be three rail entries in
 * three places, which read as three unrelated features. They are one
 * topic, so they are one section now; each pane keeps its own
 * component and lazy chunk.
 *
 * Scoped-admin safety: the instance tab is offered only to a full
 * admin, and the routes behind it refuse everyone else regardless —
 * the tab's absence is presentation, not the guard.
 *
 * Deep links: `?section=aiProviders` opens the instance tab and
 * `?section=apiTokens` the agents tab (see the settings page aliases);
 * `?section=ai&tab=<tab>` names a tab directly.
 */

import * as React from "react";
import dynamic from "next/dynamic";
import { Bot, KeyRound, Loader2, Server, Sparkles } from "lucide-react";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useI18n } from "@/components/osler/i18n-provider";
import { type StringKey } from "@/lib/osler/i18n";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { resilientImport } from "@/lib/osler/dynamic-import";
import { withChunkBoundary } from "@/components/osler/lazy-tools";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import { isAdminRole } from "@/lib/osler/roles";

export type AdminAiTab = "voice" | "providers" | "instance" | "agents";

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
const InstancePane = mkPane(() => import("@/components/osler/settings/ai-provider-section").then((m) => ({ default: m.AiProviderSettingsSection })));
const AgentsPane = mkPane(() => import("@/components/osler/settings/api-tokens-section").then((m) => ({ default: m.ApiTokensSection })));

const AI_TABS: { id: AdminAiTab; labelKey: StringKey; icon: React.ComponentType<{ className?: string }>; adminOnly?: boolean }[] = [
  { id: "voice", labelKey: "settings.ai.tab.voice", icon: Sparkles },
  { id: "providers", labelKey: "settings.ai.tab.providers", icon: KeyRound },
  { id: "instance", labelKey: "admin.ai.tab.instance", icon: Server, adminOnly: true },
  { id: "agents", labelKey: "settings.ai.tab.agents", icon: Bot },
];

export function AdminAiHubSection({ initialTab }: { initialTab?: AdminAiTab }) {
  const { t } = useI18n();
  const identity = useAdminIdentity();
  const isAdmin = isAdminRole(identity.user.role);
  const tabs = AI_TABS.filter((tab) => !tab.adminOnly || isAdmin);
  // A full admin lands on the instance tab - that is the screen they
  // came for; everyone else on voice, like the student hub.
  const fallback: AdminAiTab = isAdmin ? "instance" : "voice";
  const [tab, setTab] = React.useState<AdminAiTab>(
    initialTab && tabs.some((entry) => entry.id === initialTab) ? initialTab : fallback,
  );

  const prevInitialRef = React.useRef(initialTab);
  React.useEffect(() => {
    if (prevInitialRef.current === initialTab) return;
    prevInitialRef.current = initialTab;
    if (initialTab && tabs.some((entry) => entry.id === initialTab)) setTab(initialTab);
    // tabs identity changes per render; the initialTab change is the signal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialTab]);

  const pickTab = (next: string) => {
    haptic("selection");
    setTab(next as AdminAiTab);
  };

  return (
    <Tabs value={tab} onValueChange={pickTab} className="gap-4">
      <TabsList
        aria-label={t("admin.settings.section.ai")}
        className="h-auto w-full flex-wrap justify-start gap-1 rounded-none border-b border-border bg-transparent p-0 text-muted-foreground"
      >
        {tabs.map(({ id, labelKey, icon: Icon }) => (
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
      {isAdmin ? (
        <TabsContent value="instance">
          <InstancePane />
        </TabsContent>
      ) : null}
      <TabsContent value="agents">
        <AgentsPane />
      </TabsContent>
    </Tabs>
  );
}
