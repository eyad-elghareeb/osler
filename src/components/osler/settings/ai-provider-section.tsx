"use client";

// AI provider settings.
//
// Two surfaces, one file, because they are two halves of the same rule:
//   AiProviderSettingsSection — admin. Which providers this instance offers,
//     their fallback order, the model each feature uses, the per-student daily
//     allowance for instance-funded calls, and the instance's own provider
//     keys (write-only: the panel can set one and see that it exists, never
//     read it back).
//   AiKeySettingsSection — student. Which providers they have attached, and
//     what they have used today. Attaching a key is always allowed; whether
//     the instance also offers its own is the admin's business.
//
// The settings live in the `ai` section of the instance config document.
// Saving sends the minimal patch for that section (what changed, with
// removed keys as deletions), merged onto the current document by the
// Worker — never a whole-document echo that could restore stale sections.
// The instance key never goes in there:
// it is stored encrypted by the AI worker and reaches it through the Worker.

import * as React from "react";
import { ArrowDown, ArrowUp, Bot, Check, ChevronDown, Loader2, Plus, RefreshCw, Search, Trash2, Unplug } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { formatNumber } from "@/lib/number-format";
import { useI18n } from "@/components/osler/i18n-provider";
import { dateLocale } from "@/lib/osler/i18n";
import { FormField } from "@/components/osler/ui-primitives";
import { aiApi, configSectionPatch, type AiCapsState } from "@/components/osler/admin/admin-api";
import { formatUsd, voiceBudgetSentence, voiceBudgetView, type VoiceModelRow } from "@/lib/osler/voice-budget";
import { AiUsageChart, type UsageDay } from "@/components/osler/admin/ai-usage-chart";
import { resetInstanceAiAvailability } from "@/lib/osler/ai-instance";
import {
  FALLBACK_AI_CATALOG,
  fundingSource,
  modelsForKind,
  normalizeAiCatalog,
  type AiCatalogModel,
  type AiFundingSource,
  type AiModelKind,
} from "@/lib/osler/ai-instance-protocol";
import { haptic } from "@/lib/osler/native";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

export const AI_PROVIDERS = ["google", "deepseek", "openai", "workers-ai"] as const;

/** Every feature the admin picks a model for. `decisions` grades written
 *  answers through the Decisions endpoint, so it selects from the
 *  catalog's decision rows only — a chat model cannot answer it, and the
 *  decision model cannot chat. Defaults mirror the worker's
 *  DEFAULT_FEATURES, shown until the config names a model. */
const FEATURES: ReadonlyArray<{
  name: "tutor" | "explain" | "grade" | "decisions" | "osce" | "admin";
  kind: AiModelKind;
  defaultModel: string;
}> = [
  { name: "tutor", kind: "chat", defaultModel: "google/gemini-3.5-flash-lite" },
  { name: "explain", kind: "chat", defaultModel: "google/gemini-3.5-flash-lite" },
  { name: "grade", kind: "chat", defaultModel: "google/gemini-3.5-flash-lite" },
  { name: "decisions", kind: "decision", defaultModel: "google/gemini-decision-2" },
  { name: "osce", kind: "chat", defaultModel: "google/gemini-3.5-flash-lite" },
  { name: "admin", kind: "chat", defaultModel: "google/gemini-3.5-flash-lite" },
];

/** Providers a student key may point at when the config does not say,
 *  mirroring the worker's default. */
const DEFAULT_STUDENT_KEY_PROVIDERS = ["deepseek", "openai", "google", "workers-ai"];

type InstanceConfig = Record<string, unknown>;
type FeatureSettings = {
  enabled?: boolean;
  model?: string;
  /** This feature's own daily ceiling on instance-funded calls, counted
   *  against this feature's spend. Absent inherits the global allowance
   *  as its only ceiling. */
  allowance?: { tokensPerDay?: number; usdPerDay?: number };
  /** Ordered fallback model ids, tried in order under the same funding
   *  source as the primary. Absent means no fallback. */
  fallback?: string[];
  cache?: boolean;
  prompt?: string;
};
type CustomModel = {
  model: string;
  label?: string;
  priceIn: number;
  priceOut: number;
  priceCachedIn?: number;
  contextTokens?: number;
  maxOutputTokens?: number;
};
type CustomProvider = {
  id: string;
  label?: string;
  baseUrl: string;
  models: CustomModel[];
};
type AiConfig = {
  customProviders?: CustomProvider[];
  providers?: string[];
  features?: Record<string, FeatureSettings>;
  defaultAllowance?: { tokensPerDay?: number; usdPerDay?: number };
  caps?: { instanceUsdPerDay?: number | null; instanceUsdPerMonth?: number | null; studentUsdPerDay?: number | null };
  studentKeyProviders?: string[];
  studentKeyRateLimitPerMin?: number;
  logPayloads?: boolean;
  voice?: VoiceConfig;
};

type VoiceConfig = {
  enabled?: boolean;
  model?: string;
  maxSecondsPerSession?: number;
  minutesPerDayPerStudent?: number | null;
  usdPerDayPerStudent?: number | null;
  usdPerDay?: number | null;
  priceMicrosPerMin?: number;
};

function aiSection(config: InstanceConfig): AiConfig {
  const ai = config.ai;
  if (!ai || typeof ai !== "object" || Array.isArray(ai)) return {};
  return { ...(ai as AiConfig) };
}

function providerLabel(provider: string): string {
  switch (provider) {
    case "deepseek": return "DeepSeek";
    case "openai": return "OpenAI";
    case "google": return "Google";
    case "workers-ai": return "Workers AI";
    default: return provider;
  }
}

/**
 * The same object, key order and all.
 *
 * `ai` is rebuilt by patches (`{...prev.voice, ...patch}`), so its keys can come
 * back in a different order than the object the server sent. A plain
 * JSON.stringify comparison would then call an untouched screen dirty and light
 * the Save for a change nobody made.
 */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)));
  });
}

/** Dollars, at the precision a cap is written in. */
function money(value: number): string {
  return `$${value.toFixed(2)}`;
}

/** Who pays for a feature, as a badge the admin can scan down the list.
 *  `unknown` is its own state: the instance-keys read failed, and calling
 *  that "off" would describe a different instance than the one billing. */
function FundingBadge({ source }: { source: AiFundingSource | "unknown" }) {
  const { t } = useI18n();
  const label =
    source === "student-then-instance"
      ? t("admin.ai.funding.studentThenInstance")
      : source === "student-only"
        ? t("admin.ai.funding.studentOnly")
        : source === "instance"
          ? t("admin.ai.funding.instance")
          : source === "unknown"
            ? t("admin.ai.funding.unknown")
            : t("admin.ai.funding.off");
  return (
    <Badge
      variant="outline"
      className={cn(
        "whitespace-normal text-start",
        source === "off" && "border-destructive/40 bg-destructive-soft text-destructive",
        source === "unknown" && "border-warning/40 bg-warning-soft text-warning",
        source !== "off" && source !== "unknown" && "border-success/40 bg-success-soft text-success",
      )}
    >
      {label}
    </Badge>
  );
}

/** One catalog row in a model select: the label an admin recognises, the
 *  id the config stores, and what a million tokens cost when priced.
 *  The same node renders inside the closed trigger (Radix shows the
 *  selected item's content there), so it must be able to shrink below
 *  its text: `min-w-0` on every level plus `overflow-hidden`, or the
 *  id-and-price line forces the row wider than the trigger and pushes
 *  the chevron off the card — measured at 390, 820 and 1280px. */
function ModelOption({ model }: { model: AiCatalogModel }) {
  const { t } = useI18n();
  return (
    <span className="flex min-w-0 flex-1 flex-col overflow-hidden text-start">
      <span className="min-w-0 truncate">
        <bdi dir="ltr">{model.label}</bdi>
      </span>
      <span className="model-option-meta min-w-0 truncate text-2xs text-muted-foreground">
        <bdi dir="ltr">{model.id}</bdi>
        {model.priceIn !== undefined && model.priceOut !== undefined
          ? ` · ${t("admin.ai.model.price", { input: money(model.priceIn), output: money(model.priceOut) })}`
          : null}
      </span>
    </span>
  );
}

/* ── Admin ─────────────────────────────────────────────────────────────── */

export function AiProviderSettingsSection() {
  const { t, lang } = useI18n();
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [config, setConfig] = React.useState<InstanceConfig | null>(null);
  const [ai, setAi] = React.useState<AiConfig>({});
  const [instanceProviders, setInstanceProviders] = React.useState<string[]>([]);
  const [capState, setCapState] = React.useState<AiCapsState | null>(null);
  const [usageDays, setUsageDays] = React.useState<UsageDay[]>([]);
  const [usageCap, setUsageCap] = React.useState<number | null>(null);
  /** A failed read is not "no keys" and not "no usage in 14 days". */
  const [instanceKeysFailed, setInstanceKeysFailed] = React.useState(false);
  const [usageFailed, setUsageFailed] = React.useState(false);
  const [reloadKey, setReloadKey] = React.useState(0);
  const [keyProvider, setKeyProvider] = React.useState<string>("google");
  const [keyDraft, setKeyDraft] = React.useState("");
  const [keyBusy, setKeyBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [voiceModels, setVoiceModels] = React.useState<VoiceModelRow[]>([]);
  const [voiceModelsFailed, setVoiceModelsFailed] = React.useState(false);
  /** The model catalog from the server; the built-in list until it answers,
   *  and again if it cannot (no binding answers `models: []`). */
  const [catalog, setCatalog] = React.useState<readonly AiCatalogModel[]>(FALLBACK_AI_CATALOG);
  const [catalogFallback, setCatalogFallback] = React.useState(false);
  const [catalogUpdatedAt, setCatalogUpdatedAt] = React.useState<Date | null>(null);
  const [catalogRefreshing, setCatalogRefreshing] = React.useState(false);
  /** Whether an AI worker is bound at all. `not-configured` is a setup
   *  state the server names (`binding: false`), not a load failure: no
   *  catalog and no instance keys exist to load, so the screen says that
   *  once, up top, instead of repeating "unknown / did not load" per row.
   *  `unreachable` is the genuine failure, and keeps its retry. */
  const [aiService, setAiService] = React.useState<"connected" | "not-configured" | "unreachable">("connected");
  /** Features whose advanced block (allowance, fallback, prompt) is open.
   *  Closed by default: six features each showing every knob at once was
   *  the crowding admins reported; the model and who pays stay visible. */
  const [openFeatures, setOpenFeatures] = React.useState<ReadonlySet<string>>(new Set());
  /** The fallback model each feature's add-row currently points at. */
  const [fallbackDraft, setFallbackDraft] = React.useState<Record<string, string>>({});
  /** One search across every feature's model list: with a custom
   *  provider's discovered models added, the list is long enough that
   *  scrolling it per feature is the slow path. */
  const [modelSearch, setModelSearch] = React.useState("");
  const [discovered, setDiscovered] = React.useState<Record<string, CustomModel[]>>({});
  const [discoverBusy, setDiscoverBusy] = React.useState<string | null>(null);
  const [discoverError, setDiscoverError] = React.useState<Record<string, string>>({});
  const [discoverSearch, setDiscoverSearch] = React.useState<Record<string, string>>({});
  const [newProvider, setNewProvider] = React.useState({ id: "", label: "", baseUrl: "" });
  /** The ai section as the server last confirmed it, for the dirty check. */
  const [baseline, setBaseline] = React.useState<string>("");

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [cfg, keys, capsState, daily, voiceCatalog, modelCatalog] = await Promise.all([
          aiApi.getConfig(),
          aiApi.instanceKeys().then((value) => ({ ok: true as const, value })).catch(() => ({ ok: false as const })),
          aiApi.caps().catch(() => null),
          aiApi.usageDaily(14).then((value) => ({ ok: true as const, value })).catch(() => ({ ok: false as const })),
          aiApi.voice().then((value) => ({ ok: true as const, value })).catch(() => ({ ok: false as const })),
          aiApi.models().then((value) => ({ ok: true as const, value })).catch(() => ({ ok: false as const })),
        ]);
        if (cancelled) return;
        setConfig(cfg);
        const section = aiSection(cfg);
        // Show the values that will actually be used: a config with no voice
        // section runs on the server's defaults, and a screen of empty boxes
        // would describe a different instance than the one that bills.
        setAi(
          section.voice || !voiceCatalog.ok
            ? section
            : { ...section, voice: { ...voiceCatalog.value.settings } },
        );
        const loaded = section.voice || !voiceCatalog.ok
          ? section
          : { ...section, voice: { ...voiceCatalog.value.settings } };
        setBaseline(stableJson(loaded));
        if (voiceCatalog.ok) setVoiceModels(voiceCatalog.value.models ?? []);
        setVoiceModelsFailed(!voiceCatalog.ok);
        const liveCatalog = modelCatalog.ok ? normalizeAiCatalog(modelCatalog.value.models) : [];
        setCatalog(liveCatalog.length ? liveCatalog : FALLBACK_AI_CATALOG);
        setCatalogFallback(liveCatalog.length === 0);
        if (liveCatalog.length) setCatalogUpdatedAt(new Date());
        const notConfigured =
          (modelCatalog.ok && modelCatalog.value.binding === false) ||
          (keys.ok && keys.value.binding === false);
        setAiService(notConfigured ? "not-configured" : modelCatalog.ok ? "connected" : "unreachable");
        // No binding is not a failed keys read: funding resolves from the
        // empty provider list (student key or off), never "unknown".
        setInstanceKeysFailed(!keys.ok && !notConfigured);
        if (keys.ok) setInstanceProviders(keys.value.providers ?? []);
        setCapState(capsState);
        setUsageFailed(!daily.ok);
        if (daily.ok) {
          setUsageDays(daily.value.days ?? []);
          setUsageCap(daily.value.capUsdPerDay ?? null);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [reloadKey]);

  const order = ai.providers?.length ? ai.providers : ["google"];
  /** Every provider the panel can name: the known four, plus any the live
   *  catalog or the saved config carries that this build predates. */
  const customProviders = ai.customProviders ?? [];
  const providerRows = [...new Set<string>([
    ...AI_PROVIDERS,
    ...customProviders.map((provider) => provider.id),
    ...catalog.map((model) => model.provider),
    ...order,
  ])];
  const labelFor = (provider: string) =>
    customProviders.find((entry) => entry.id === provider)?.label?.trim() || providerLabel(provider);
  // The catalog the selects render: the server's list plus this screen's
  // custom models, so a model added a second ago is selectable before
  // the save that persists it.
  const effectiveCatalog: AiCatalogModel[] = [
    ...catalog,
    ...customProviders.flatMap((provider) =>
      provider.models
        .map((model) => ({
          id: `${provider.id}/${model.model}`,
          provider: provider.id,
          label: model.label?.trim() || model.model,
          kind: "chat" as const,
          priceIn: model.priceIn,
          priceOut: model.priceOut,
        }))
        .filter((entry) => !catalog.some((existing) => existing.id === entry.id)),
    ),
  ];
  const studentKeyProviders = ai.studentKeyProviders?.length ? ai.studentKeyProviders : DEFAULT_STUDENT_KEY_PROVIDERS;
  /** True when the screen holds something the server has not confirmed. */
  const dirty = baseline !== "" && stableJson(ai) !== baseline;

  const setFeature = (feature: string, patch: FeatureSettings) => {
    setAi((prev) => ({
      ...prev,
      features: { ...(prev.features ?? {}), [feature]: { ...(prev.features?.[feature] ?? {}), ...patch } },
    }));
  };

  const save = async () => {
    if (!config) return;
    haptic("light");
    setSaving(true);
    setError(null);
    const updated: InstanceConfig = { ...config, ai };
    try {
      const patch = configSectionPatch(aiSection(config), ai);
      if (patch !== undefined) await aiApi.patchConfig({ ai: patch });
      haptic("success");
      setConfig(updated);
      setBaseline(stableJson(ai));
      toast({ title: t("admin.ai.saved") });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const saveInstanceKey = async () => {
    const key = keyDraft.trim();
    if (!key) return;
    setKeyBusy(true);
    setError(null);
    try {
      const result = await aiApi.saveInstanceKey(keyProvider, key);
      setInstanceProviders(result.providers ?? []);
      // The field is cleared the moment the server confirms: the panel has no
      // reason to keep a provider key in memory or on screen.
      setKeyDraft("");
      toast({ title: t("admin.ai.keySaved"), description: providerLabel(keyProvider) });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setKeyBusy(false);
    }
  };

  const clearInstanceKey = async (provider: string) => {
    setKeyBusy(true);
    try {
      const result = await aiApi.clearInstanceKey(provider);
      setInstanceProviders(result.providers ?? []);
      toast({ title: t("admin.ai.keyCleared"), description: providerLabel(provider) });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setKeyBusy(false);
    }
  };


  const setCustomProviders = (next: CustomProvider[]) =>
    setAi((prev) => ({ ...prev, customProviders: next.length ? next : undefined }));

  const discoverModels = async (provider: CustomProvider) => {
    haptic("light");
    setDiscoverBusy(provider.id);
    setDiscoverError((prev) => ({ ...prev, [provider.id]: "" }));
    try {
      const result = await aiApi.discover(provider.id, provider.baseUrl);
      setDiscovered((prev) => ({ ...prev, [provider.id]: result.models ?? [] }));
      if (!result.models?.length) {
        setDiscoverError((prev) => ({ ...prev, [provider.id]: t("admin.ai.custom.discoverEmpty") }));
      }
    } catch (err) {
      // A failed discovery keeps the models already configured: the list
      // below is the fallback, and manual adding still works.
      setDiscoverError((prev) => ({
        ...prev,
        [provider.id]: err instanceof Error ? err.message : t("admin.ai.custom.discoverFailed"),
      }));
    } finally {
      setDiscoverBusy(null);
    }
  };

  /** Re-pull the models list live: the AI worker catalog, the voice
   *  catalog, and every custom provider's discovery. This is the admin's
   *  Refresh — automatic on press, no deploy, and the list below shows
   *  exactly what came back (or says it is the built-in fallback). */
  const refreshModels = async () => {
    haptic("light");
    setCatalogRefreshing(true);
    try {
      const [modelCatalog, voiceCatalog] = await Promise.all([
        aiApi.models(),
        aiApi.voice().catch(() => null),
      ]);
      const live = normalizeAiCatalog(modelCatalog.models);
      setCatalog(live.length ? live : FALLBACK_AI_CATALOG);
      setCatalogFallback(live.length === 0);
      setAiService(modelCatalog.binding === false ? "not-configured" : "connected");
      if (voiceCatalog) {
        setVoiceModels(voiceCatalog.models ?? []);
        setVoiceModelsFailed(false);
      }
      await Promise.all(customProviders.map((provider) => discoverModels(provider)));
      setCatalogUpdatedAt(new Date());
      toast({ title: t("admin.ai.models.refreshed", { count: String(live.length || FALLBACK_AI_CATALOG.length) }) });
    } catch {
      setAiService("unreachable");
      toast({ title: t("admin.ai.models.refreshFailed"), variant: "destructive" });
    } finally {
      setCatalogRefreshing(false);
    }
  };

  const addCustomProvider = () => {
    const id = newProvider.id.trim().toLowerCase();
    const baseUrl = newProvider.baseUrl.trim().replace(/\/+$/, "");
    if (!/^[a-z][a-z0-9-]{1,31}$/.test(id) || !baseUrl) return;
    if ((AI_PROVIDERS as readonly string[]).includes(id)) return;
    if (customProviders.some((provider) => provider.id === id)) return;
    haptic("light");
    setCustomProviders([
      ...customProviders,
      { id, label: newProvider.label.trim() || id, baseUrl, models: [] },
    ]);
    // A new provider starts enabled for instance calls and open to
    // student keys; both are one checkbox away in the card above.
    setAi((prev) => ({
      ...prev,
      providers: [...new Set([...(prev.providers?.length ? prev.providers : ["google"]), id])],
      studentKeyProviders: [
        ...new Set([...(prev.studentKeyProviders?.length ? prev.studentKeyProviders : DEFAULT_STUDENT_KEY_PROVIDERS), id]),
      ],
    }));
    setNewProvider({ id: "", label: "", baseUrl: "" });
  };

  /** Model options grouped by provider, filtered by the search box.
   *  The current value always survives the filter, or the select would
   *  show blank for a configured model the search happens to exclude. */
  const groupedModelOptions = (models: AiCatalogModel[], current: string) => {
    const query = modelSearch.trim().toLowerCase();
    const visible = models.filter(
      (entry) =>
        entry.id === current ||
        !query ||
        (entry.label ?? "").toLowerCase().includes(query) ||
        entry.id.toLowerCase().includes(query),
    );
    const groups = new Map<string, AiCatalogModel[]>();
    for (const entry of visible) {
      groups.set(entry.provider, [...(groups.get(entry.provider) ?? []), entry]);
    }
    return [...groups.entries()].map(([provider, entries]) => (
      <SelectGroup key={provider}>
        <SelectLabel>{labelFor(provider)}</SelectLabel>
        {entries.map((entry) => (
          <SelectItem key={entry.id} value={entry.id}><ModelOption model={entry} /></SelectItem>
        ))}
      </SelectGroup>
    ));
  };

  if (loading) {
    return <Card className="p-6"><div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{t("admin.ai.loading")}</div></Card>;
  }

  return (
    <div className="space-y-4">
      {aiService === "not-configured" ? (
        <div className="flex flex-wrap items-start gap-3 rounded-xl border border-warning/40 bg-warning-soft p-4 text-warning">
          <Unplug className="mt-0.5 size-5 shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-sm font-semibold">{t("admin.ai.service.notConfigured.title")}</p>
            <p className="text-xs leading-relaxed">{t("admin.ai.service.notConfigured.desc")}</p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => { haptic("light"); setReloadKey((k) => k + 1); }}
            className="min-h-11 gap-1.5 text-xs"
          >
            <RefreshCw className="size-3.5" />
            {t("common.retry")}
          </Button>
        </div>
      ) : null}
      <Card className="@container space-y-4 p-4 sm:p-6">
        <div className="flex items-center gap-2">
          <Bot className="h-4 w-4" />
          <h3 className="text-sm font-semibold">{t("admin.ai.providers.title")}</h3>
        </div>
        <p className="text-xs text-muted-foreground">{t("admin.ai.providers.desc")}</p>
        <div className="space-y-2">
          <Label>{t("admin.ai.providers.order")}</Label>
          {providerRows.map((provider) => {
            const enabled = order.includes(provider);
            return (
              <label key={provider} className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2 md:min-h-9 md:py-1.5">
                <span className="text-sm">{labelFor(provider)}</span>
                <input
                  type="checkbox"
                  className="size-5 shrink-0 accent-current"
                  checked={enabled}
                  onChange={(event) => {
                    const next = event.target.checked
                      ? [...order, provider]
                      : order.filter((entry) => entry !== provider);
                    setAi((prev) => ({ ...prev, providers: next.length ? next : ["google"] }));
                  }}
                />
              </label>
            );
          })}
        </div>
        <div className="space-y-2">
          <Label>{t("admin.ai.studentKeys.title")}</Label>
          <p className="text-xs text-muted-foreground">{t("admin.ai.studentKeys.desc")}</p>
          {providerRows.map((provider) => {
            const allowed = studentKeyProviders.includes(provider);
            return (
              <label key={provider} className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2 md:min-h-9 md:py-1.5">
                <span className="text-sm">{labelFor(provider)}</span>
                <input
                  type="checkbox"
                  className="size-5 shrink-0 accent-current"
                  checked={allowed}
                  onChange={(event) => {
                    const next = event.target.checked
                      ? [...studentKeyProviders, provider]
                      : studentKeyProviders.filter((entry) => entry !== provider);
                    // An empty list reads back as "every provider", so the
                    // last one cannot be unchecked here.
                    if (!next.length) return;
                    setAi((prev) => ({ ...prev, studentKeyProviders: next }));
                  }}
                />
              </label>
            );
          })}
          <div className="grid gap-3 @min-[28rem]:grid-cols-2">
            <FormField label={t("admin.ai.studentKeys.rateLimit")} hint={t("admin.ai.studentKeys.rateLimitHint")} htmlFor="ai-student-key-rate">
              <Input
                id="ai-student-key-rate"
                type="number"
                min={1}
                value={String(ai.studentKeyRateLimitPerMin ?? 20)}
                onChange={(event) =>
                  setAi((prev) => ({ ...prev, studentKeyRateLimitPerMin: Math.max(1, Number(event.target.value) || 1) }))
                }
              />
            </FormField>
            <FormField label={t("admin.ai.logPayloads")} hint={t("admin.ai.logPayloadsHint")} htmlFor="ai-log-payloads">
              <Select
                value={ai.logPayloads ? "on" : "off"}
                onValueChange={(value) => setAi((prev) => ({ ...prev, logPayloads: value === "on" }))}
              >
                <SelectTrigger id="ai-log-payloads" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="off">{t("admin.ai.voice.off")}</SelectItem>
                  <SelectItem value="on">{t("admin.ai.voice.on")}</SelectItem>
                </SelectContent>
              </Select>
            </FormField>
          </div>
        </div>
      </Card>

      <Card className="@container space-y-4 p-4 sm:p-6">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold">{t("admin.ai.custom.title")}</h3>
          <p className="text-xs leading-relaxed text-muted-foreground">{t("admin.ai.custom.desc")}</p>
        </div>
        {customProviders.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
            {t("admin.ai.custom.empty")}
          </p>
        ) : null}
        {customProviders.map((provider) => {
          const found = discovered[provider.id] ?? [];
          const query = (discoverSearch[provider.id] ?? "").trim().toLowerCase();
          const visible = found.filter(
            (entry) =>
              !query ||
              (entry.label ?? "").toLowerCase().includes(query) ||
              entry.model.toLowerCase().includes(query),
          );
          const updateProvider = (patch: Partial<CustomProvider>) =>
            setCustomProviders(customProviders.map((entry) => (entry.id === provider.id ? { ...entry, ...patch } : entry)));
          return (
            <div key={provider.id} className="space-y-3 rounded-lg border border-border/60 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-sm font-medium">{labelFor(provider.id)}</div>
                  <div className="truncate text-2xs text-muted-foreground">
                    <bdi dir="ltr">{provider.id}</bdi> · <bdi dir="ltr">{provider.baseUrl}</bdi>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={discoverBusy === provider.id || aiService === "not-configured"}
                    onClick={() => void discoverModels(provider)}
                    className="min-h-11 gap-1.5 text-xs"
                  >
                    {discoverBusy === provider.id ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
                    {t("admin.ai.custom.discover")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-11 text-muted-foreground hover:text-destructive"
                    aria-label={t("admin.ai.custom.removeProvider")}
                    onClick={() => {
                      haptic("light");
                      setCustomProviders(customProviders.filter((entry) => entry.id !== provider.id));
                    }}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </div>
              {aiService === "not-configured" ? (
                <p className="rounded-lg border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning">
                  {t("admin.ai.custom.discoverNotConfigured")}
                </p>
              ) : null}
              {discoverError[provider.id] ? (
                <p className="rounded-lg border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning">
                  {discoverError[provider.id]} {t("admin.ai.custom.discoverFallback")}
                </p>
              ) : null}
              <div className="space-y-1.5">
                <div className="text-xs font-medium">{t("admin.ai.custom.models")}</div>
                {provider.models.length === 0 ? (
                  <p className="text-2xs text-muted-foreground">{t("admin.ai.custom.noModels")}</p>
                ) : (
                  provider.models.map((model) => (
                    <div key={model.model} className="flex min-h-11 flex-wrap items-center gap-2 rounded-md border border-border/60 px-2 py-1.5 md:min-h-9">
                      <span className="min-w-0 flex-1 truncate text-xs">
                        <bdi dir="ltr">{model.label || model.model}</bdi>
                        <span className="text-muted-foreground"> · <bdi dir="ltr">{provider.id}/{model.model}</bdi></span>
                      </span>
                      <span className="text-2xs tabular-nums text-muted-foreground">
                        {t("admin.ai.model.price", { input: money(model.priceIn), output: money(model.priceOut) })}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-11 shrink-0 text-muted-foreground hover:text-destructive"
                        aria-label={t("admin.ai.custom.removeModel")}
                        onClick={() =>
                          updateProvider({ models: provider.models.filter((entry) => entry.model !== model.model) })
                        }
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  ))
                )}
              </div>
              {found.length ? (
                <div className="space-y-2">
                  <div className="relative">
                    <Search className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      value={discoverSearch[provider.id] ?? ""}
                      onChange={(event) =>
                        setDiscoverSearch((prev) => ({ ...prev, [provider.id]: event.target.value }))
                      }
                      placeholder={t("admin.ai.custom.searchDiscovered", { count: found.length })}
                      aria-label={t("admin.ai.custom.searchDiscovered", { count: found.length })}
                      className="ps-9"
                    />
                  </div>
                  <div className="max-h-64 space-y-1 overflow-y-auto pe-1">
                    {visible.slice(0, 60).map((entry) => {
                      const added = provider.models.some((model) => model.model === entry.model);
                      return (
                        <div key={entry.model} className="flex min-h-11 flex-wrap items-center gap-2 rounded-md border border-border/60 px-2 py-1.5 md:min-h-9">
                          <span className="min-w-0 flex-1 truncate text-xs">
                            <bdi dir="ltr">{entry.label}</bdi>
                            <span className="text-muted-foreground"> · <bdi dir="ltr">{entry.model}</bdi></span>
                          </span>
                          <span className="text-2xs tabular-nums text-muted-foreground">
                            {t("admin.ai.model.price", { input: money(entry.priceIn), output: money(entry.priceOut) })}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={added}
                            onClick={() => {
                              haptic("light");
                              updateProvider({ models: [...provider.models, entry] });
                            }}
                            className="min-h-11 gap-1 text-xs"
                          >
                            {added ? <Check className="size-3.5" /> : <Plus className="size-3.5" />}
                            {added ? t("admin.ai.custom.added") : t("admin.ai.custom.addModel")}
                          </Button>
                        </div>
                      );
                    })}
                    {visible.length > 60 ? (
                      <p className="text-2xs text-muted-foreground">
                        {t("admin.ai.custom.moreModels", { count: visible.length - 60 })}
                      </p>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
        {/* items-start, not items-end: fields with a hint are taller, so
            bottom-aligning pushed their inputs up and the button down.
            Labels, inputs and hints now share one rhythm; the button is
            offset by the label row so it sits on the input line. */}
        <div className="grid items-start gap-3 rounded-xl border border-border/60 bg-muted/30 p-3 @min-[40rem]:grid-cols-[minmax(0,140px)_minmax(0,160px)_minmax(0,1fr)_auto]">
          <FormField label={t("admin.ai.custom.id")} hint={t("admin.ai.custom.idHint")} htmlFor="ai-custom-id">
            <Input
              id="ai-custom-id"
              value={newProvider.id}
              onChange={(event) => setNewProvider((prev) => ({ ...prev, id: event.target.value }))}
              placeholder="openrouter"
              dir="ltr"
            />
          </FormField>
          <FormField label={t("admin.ai.custom.label")} hint={"\u00a0"} htmlFor="ai-custom-label">
            <Input
              id="ai-custom-label"
              value={newProvider.label}
              onChange={(event) => setNewProvider((prev) => ({ ...prev, label: event.target.value }))}
              placeholder="OpenRouter"
            />
          </FormField>
          <FormField label={t("admin.ai.custom.baseUrl")} hint={t("admin.ai.custom.baseUrlHint")} htmlFor="ai-custom-base">
            <Input
              id="ai-custom-base"
              value={newProvider.baseUrl}
              onChange={(event) => setNewProvider((prev) => ({ ...prev, baseUrl: event.target.value }))}
              placeholder="https://openrouter.ai/api/v1"
              dir="ltr"
            />
          </FormField>
          <Button
            type="button"
            variant="outline"
            disabled={!newProvider.id.trim() || !newProvider.baseUrl.trim()}
            onClick={addCustomProvider}
            className="min-h-11 gap-1.5 text-xs @min-[40rem]:mt-[1.625rem]"
          >
            <Plus className="size-3.5" />
            {t("admin.ai.custom.addProvider")}
          </Button>
        </div>
        <p className="text-2xs text-muted-foreground">{t("admin.ai.custom.example")}</p>
      </Card>

      {/* The models list itself, visible without opening a dropdown
          (Eyad, 2026-12-29: "models list still not visible" — it only
          lived inside per-feature selects). Grouped by provider, with
          its source named and a Refresh that re-pulls live. */}
      <Card className="@container space-y-3 p-4 sm:p-6" data-ai-models-list>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h3 className="text-sm font-semibold">{t("admin.ai.models.title")}</h3>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t("admin.ai.models.desc", { count: String(effectiveCatalog.length + voiceModels.length) })}
            </p>
            <p className="text-2xs text-muted-foreground">
              {catalogFallback ? t("admin.ai.models.fallback") : t("admin.ai.models.live")}
              {catalogUpdatedAt
                ? ` · ${t("admin.ai.models.updated", { time: catalogUpdatedAt.toLocaleTimeString(dateLocale(lang)) })}`
                : ""}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={catalogRefreshing}
            onClick={() => void refreshModels()}
            className="min-h-11 gap-1.5 text-xs md:min-h-9"
          >
            {catalogRefreshing ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            {t("admin.ai.models.refresh")}
          </Button>
        </div>
        <div className="space-y-3">
          {[...new Set(effectiveCatalog.map((model) => model.provider))].map((provider) => (
            <div key={provider} className="space-y-1">
              <div className="text-xs font-semibold text-muted-foreground">
                {labelFor(provider)}
                {customProviders.some((entry) => entry.id === provider)
                  ? ` · ${t("admin.ai.models.custom")}`
                  : ""}
              </div>
              {effectiveCatalog
                .filter((model) => model.provider === provider)
                .map((model) => (
                  <div
                    key={model.id}
                    className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md border border-border/60 px-2.5 py-1.5"
                  >
                    <span className="min-w-0 flex-1 truncate text-xs font-medium">
                      <bdi dir="ltr">{model.label}</bdi>
                      <span className="font-normal text-muted-foreground"> · <bdi dir="ltr">{model.id}</bdi></span>
                    </span>
                    <Badge variant="outline" className="shrink-0 text-2xs">
                      {t(model.kind === "decision" ? "admin.ai.models.kind.decision" : "admin.ai.models.kind.chat")}
                    </Badge>
                    {model.priceIn !== undefined && model.priceOut !== undefined ? (
                      <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                        {t("admin.ai.model.price", { input: money(model.priceIn), output: money(model.priceOut) })}
                      </span>
                    ) : null}
                  </div>
                ))}
            </div>
          ))}
          {voiceModels.length ? (
            <div className="space-y-1">
              <div className="text-xs font-semibold text-muted-foreground">{t("admin.ai.models.kind.voice")}</div>
              {voiceModels.map((model) => (
                <div
                  key={model.id}
                  className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md border border-border/60 px-2.5 py-1.5"
                >
                  <span className="min-w-0 flex-1 truncate text-xs font-medium">
                    <bdi dir="ltr">{model.label}</bdi>
                    <span className="font-normal text-muted-foreground"> · <bdi dir="ltr">{model.id}</bdi></span>
                  </span>
                  <Badge variant="outline" className="shrink-0 text-2xs">{t("admin.ai.models.kind.voice")}</Badge>
                  {model.priceMicrosPerMin != null ? (
                    <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                      {t("admin.ai.models.voicePrice", { price: money(model.priceMicrosPerMin / 1_000_000) })}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </Card>

      <Card className="@container space-y-4 p-4 sm:p-6">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold">{t("admin.ai.features.title")}</h3>
          <p className="text-xs leading-relaxed text-muted-foreground">{t("admin.ai.features.desc")}</p>
        </div>
        <div className="relative">
          <Search className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={modelSearch}
            onChange={(event) => setModelSearch(event.target.value)}
            placeholder={t("admin.ai.features.search")}
            aria-label={t("admin.ai.features.search")}
            className="ps-9"
          />
        </div>
        {catalogFallback && aiService === "unreachable" ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning">
            <span className="min-w-0 flex-1">{t("admin.ai.catalog.unavailable")}</span>
            <Button variant="outline" size="sm" onClick={() => setReloadKey((k) => k + 1)} className="min-h-11 gap-1.5 text-xs">
              <RefreshCw className="size-3.5" />
              {t("common.retry")}
            </Button>
          </div>
        ) : null}
        {FEATURES.map(({ name: feature, kind, defaultModel }) => {
          const current = ai.features?.[feature] ?? {};
          const model = current.model ?? defaultModel;
          const { models, inCatalog } = modelsForKind(effectiveCatalog, kind, model);
          const fallback = (current.fallback ?? []).filter((id) => id !== model);
          const candidates = models.filter((entry) => entry.id !== model && !fallback.includes(entry.id));
          const draft = candidates.some((entry) => entry.id === fallbackDraft[feature])
            ? fallbackDraft[feature]
            : (candidates[0]?.id ?? "");
          const setFallback = (next: string[]) =>
            setFeature(feature, { fallback: next.length ? next : undefined });
          const moveFallback = (index: number, delta: number) => {
            const next = [...fallback];
            const [moved] = next.splice(index, 1);
            next.splice(index + delta, 0, moved);
            haptic("selection");
            setFallback(next);
          };
          const funding = instanceKeysFailed
            ? ("unknown" as const)
            : fundingSource({
                enabled: current.enabled !== false,
                provider: model.slice(0, model.indexOf("/")),
                enabledProviders: order,
                studentKeyProviders,
                instanceProviders,
              });
          const advancedOpen = openFeatures.has(feature);
          return (
            <div key={feature} className="space-y-3 rounded-xl border border-border/60 p-3 sm:p-4">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <div className="min-w-0 flex-1 text-sm font-medium">{t(`admin.ai.feature.${feature}`)}</div>
                <FundingBadge source={funding} />
                <label className="flex min-h-11 cursor-pointer items-center gap-2 px-1 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    className="size-5 shrink-0 accent-current"
                    checked={current.enabled !== false}
                    onChange={(event) => setFeature(feature, { enabled: event.target.checked })}
                  />
                  {t("admin.ai.feature.enabled")}
                </label>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`ai-feature-model-${feature}`}>{t("admin.ai.feature.model")}</Label>
                <div className="min-w-0">
                  <Select
                    aria-label={t(`admin.ai.feature.${feature}`)}
                    value={model}
                    onValueChange={(value) => {
                      haptic("selection");
                      // A model cannot fall back to itself; the router
                      // dedupes, but the list here should not claim it does.
                      setFeature(feature, {
                        model: value,
                        fallback: fallback.filter((id) => id !== value).length
                          ? fallback.filter((id) => id !== value)
                          : undefined,
                      });
                    }}
                  >
                    <SelectTrigger id={`ai-feature-model-${feature}`} className="min-h-11 w-full min-w-0 data-[size=default]:h-auto [&_.model-option-meta]:hidden"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {groupedModelOptions(models, model)}
                    </SelectContent>
                  </Select>
                  {!inCatalog ? (
                    <p className="mt-1 text-2xs text-warning">{t("admin.ai.feature.modelNotInCatalog")}</p>
                  ) : null}
                </div>
              </div>
              {feature === "decisions" ? (
                <p className="text-2xs leading-relaxed text-muted-foreground">{t("admin.ai.feature.decisionsNote")}</p>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                aria-expanded={advancedOpen}
                aria-controls={advancedOpen ? `ai-feature-advanced-${feature}` : undefined}
                onClick={() => {
                  haptic("selection");
                  setOpenFeatures((prev) => {
                    const next = new Set(prev);
                    if (next.has(feature)) next.delete(feature);
                    else next.add(feature);
                    return next;
                  });
                }}
                className="min-h-11 w-full justify-between gap-2 px-2 text-xs text-muted-foreground"
              >
                <span>{t("admin.ai.feature.advanced")}</span>
                <ChevronDown className={cn("size-4 shrink-0 transition-transform", advancedOpen && "rotate-180")} />
              </Button>
              {advancedOpen ? (
              <div id={`ai-feature-advanced-${feature}`} className="space-y-4 border-t border-border/60 pt-3">
              <div className="grid gap-3 @min-[36rem]:grid-cols-3">
                <FormField
                  label={t("admin.ai.feature.allowanceTokens")}
                  hint={t("admin.ai.feature.allowanceHint")}
                  htmlFor={`ai-feature-allowance-tokens-${feature}`}
                >
                  <Input
                    id={`ai-feature-allowance-tokens-${feature}`}
                    type="number"
                    min={0}
                    placeholder={t("admin.ai.feature.allowanceInherit")}
                    value={current.allowance?.tokensPerDay === undefined ? "" : String(current.allowance.tokensPerDay)}
                    onChange={(event) => {
                      const raw = event.target.value.trim();
                      const allowance = { ...(current.allowance ?? {}) };
                      if (raw === "") delete allowance.tokensPerDay;
                      else allowance.tokensPerDay = Math.max(0, Math.floor(Number(raw) || 0));
                      setFeature(feature, {
                        allowance: Object.keys(allowance).length ? allowance : undefined,
                      });
                    }}
                  />
                </FormField>
                <FormField
                  label={t("admin.ai.feature.allowanceUsd")}
                  hint={t("admin.ai.feature.allowanceHint")}
                  htmlFor={`ai-feature-allowance-usd-${feature}`}
                >
                  <Input
                    id={`ai-feature-allowance-usd-${feature}`}
                    type="number"
                    min={0}
                    step="0.01"
                    placeholder={t("admin.ai.feature.allowanceInherit")}
                    value={current.allowance?.usdPerDay === undefined ? "" : String(current.allowance.usdPerDay)}
                    onChange={(event) => {
                      const raw = event.target.value.trim();
                      const allowance = { ...(current.allowance ?? {}) };
                      if (raw === "") delete allowance.usdPerDay;
                      else allowance.usdPerDay = Math.max(0, Number(raw) || 0);
                      setFeature(feature, {
                        allowance: Object.keys(allowance).length ? allowance : undefined,
                      });
                    }}
                  />
                </FormField>
                {kind === "chat" ? (
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      className="size-5 shrink-0 accent-current"
                      checked={current.cache === true}
                      onChange={(event) => setFeature(feature, { cache: event.target.checked })}
                    />
                    <span>
                      {t("admin.ai.feature.cache")}
                      <span className="block text-2xs">{t("admin.ai.feature.cacheHint")}</span>
                    </span>
                  </label>
                ) : null}
              </div>
              <div className="space-y-1.5">
                <div className="text-xs font-medium">{t("admin.ai.feature.fallback.title")}</div>
                <p className="text-2xs text-muted-foreground">{t("admin.ai.feature.fallback.desc")}</p>
                {fallback.length === 0 ? (
                  <p className="text-2xs text-muted-foreground">{t("admin.ai.feature.fallback.none")}</p>
                ) : (
                  <ol className="space-y-1.5">
                    {fallback.map((id, index) => {
                      const entry = effectiveCatalog.find((candidate) => candidate.id === id);
                      return (
                        <li key={id} className="flex items-center gap-2 rounded-md border border-border/60 px-2 py-1.5">
                          <span className="text-2xs font-medium tabular-nums text-muted-foreground">{index + 1}</span>
                          <span className="min-w-0 flex-1 truncate text-xs">
                            <bdi dir="ltr">{entry?.label ?? id}</bdi>
                            {entry && entry.label !== id ? (
                              <span className="text-muted-foreground"> · <bdi dir="ltr">{id}</bdi></span>
                            ) : null}
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-11 shrink-0"
                            disabled={index === 0}
                            aria-label={t("admin.ai.feature.fallback.moveUp")}
                            onClick={() => moveFallback(index, -1)}
                          >
                            <ArrowUp className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-11 shrink-0"
                            disabled={index === fallback.length - 1}
                            aria-label={t("admin.ai.feature.fallback.moveDown")}
                            onClick={() => moveFallback(index, 1)}
                          >
                            <ArrowDown className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-11 shrink-0 text-muted-foreground hover:text-destructive"
                            aria-label={t("admin.ai.feature.fallback.remove")}
                            onClick={() => {
                              haptic("light");
                              setFallback(fallback.filter((entryId) => entryId !== id));
                            }}
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </li>
                      );
                    })}
                  </ol>
                )}
                {candidates.length === 0 ? (
                  <p className="text-2xs text-muted-foreground">{t("admin.ai.feature.fallback.noCandidates")}</p>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <Select
                      aria-label={t("admin.ai.feature.fallback.add")}
                      value={draft}
                      onValueChange={(value) => setFallbackDraft((prev) => ({ ...prev, [feature]: value }))}
                    >
                      <SelectTrigger className="min-h-11 min-w-0 flex-1 data-[size=default]:h-auto @min-[28rem]:max-w-xs [&_.model-option-meta]:hidden"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {groupedModelOptions(candidates, draft)}
                      </SelectContent>
                    </Select>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!draft}
                      onClick={() => {
                        haptic("light");
                        setFallback([...fallback, draft]);
                      }}
                      className="min-h-11 gap-1.5 text-xs"
                    >
                      <Plus className="size-3.5" />
                      {t("admin.ai.feature.fallback.add")}
                    </Button>
                  </div>
                )}
              </div>
              {kind === "chat" ? (
                <div>
                  <FormField label={t("admin.ai.feature.prompt")} htmlFor={`ai-feature-prompt-${feature}`}>
                    <textarea
                      id={`ai-feature-prompt-${feature}`}
                      className="min-h-[64px] w-full rounded-md border border-input bg-background p-2 text-sm"
                      dir="auto"
                      value={current.prompt ?? ""}
                      maxLength={4000}
                      placeholder={t("admin.ai.feature.promptPlaceholder")}
                      onChange={(event) => setFeature(feature, { prompt: event.target.value })}
                    />
                  </FormField>
                  <p className="mt-1 text-2xs text-muted-foreground">{t("admin.ai.feature.promptNote")}</p>
                </div>
              ) : null}
              </div>
              ) : null}
            </div>
          );
        })}
      </Card>

      <Card className="@container space-y-4 p-4 sm:p-6">
        <h3 className="text-sm font-semibold">{t("admin.ai.allowance.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("admin.ai.allowance.desc")}</p>
        <div className="grid gap-3 @min-[28rem]:grid-cols-2">
          <FormField label={t("admin.ai.allowance.tokens")} htmlFor="ai-allowance-tokens">
            <Input
              id="ai-allowance-tokens"
              type="number"
              min={0}
              value={String(ai.defaultAllowance?.tokensPerDay ?? 60000)}
              onChange={(event) => setAi((prev) => ({
                ...prev,
                defaultAllowance: { ...(prev.defaultAllowance ?? {}), tokensPerDay: Number(event.target.value) || 0 },
              }))}
            />
          </FormField>
          <FormField label={t("admin.ai.allowance.usd")} htmlFor="ai-allowance-usd">
            <Input
              id="ai-allowance-usd"
              type="number"
              min={0}
              step="0.01"
              value={String(ai.defaultAllowance?.usdPerDay ?? 0.25)}
              onChange={(event) => setAi((prev) => ({
                ...prev,
                defaultAllowance: { ...(prev.defaultAllowance ?? {}), usdPerDay: Number(event.target.value) || 0 },
              }))}
            />
          </FormField>
        </div>
      </Card>

      <Card className="@container space-y-4 p-4 sm:p-6">
        {usageFailed ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
            <span>{t("admin.ai.usage.loadFailed")}</span>
            <Button variant="outline" size="sm" onClick={() => setReloadKey((k) => k + 1)} className="min-h-11 gap-1.5 text-xs">
              <RefreshCw className="size-3.5" />
              {t("common.retry")}
            </Button>
          </div>
        ) : (
          <AiUsageChart days={usageDays} capUsdPerDay={usageCap} />
        )}
      </Card>

      <Card className="@container space-y-4 p-4 sm:p-6">
        <h3 className="text-sm font-semibold">{t("admin.ai.caps.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("admin.ai.caps.desc")}</p>
        {/* Columns key off the card's own width (the @container above),
            not the viewport: this card sits inside two sidebars - the
            admin shell's 240px from md and settings' 220px at md,
            widening to 260px at lg where the page padding also grows -
            so viewport breakpoints kept landing wrong. At 768px the
            card content is ~186px and two columns left each field
            ~87px; at 820px three columns left ~72px; at 1024px fields
            dropped from ~215px to ~121px in a single pixel. The
            thresholds are the card widths at which a field reaches
            ~110px: two columns from 14.5rem (232px), three from
            22.5rem (360px). */}
        <div className="grid gap-3 @min-[14.5rem]:grid-cols-2 @min-[22.5rem]:grid-cols-3">
          {([
            ["instanceUsdPerDay", "admin.ai.caps.instanceDay", "admin.ai.caps.atDay", capState?.spend.instanceUsdToday],
            ["instanceUsdPerMonth", "admin.ai.caps.instanceMonth", "admin.ai.caps.atMonth", capState?.spend.instanceUsdThisMonth],
            ["studentUsdPerDay", "admin.ai.caps.studentDay", "admin.ai.caps.atStudent", undefined],
          ] as const).map(([field, labelKey, noteKey, spent]) => {
            const value = ai.caps?.[field];
            return (
              <div key={field} className="space-y-1">
                <FormField label={t(labelKey)} htmlFor={`ai-caps-${field}`}>
                  <Input
                    id={`ai-caps-${field}`}
                    type="number"
                    min={0}
                    step="0.01"
                    placeholder={t("admin.ai.caps.noCap")}
                    value={value === null || value === undefined ? "" : String(value)}
                    onChange={(event) => {
                      const raw = event.target.value.trim();
                      setAi((prev) => ({
                        ...prev,
                        caps: { ...(prev.caps ?? {}), [field]: raw === "" ? null : Number(raw) },
                      }));
                    }}
                  />
                </FormField>
                <p className="text-2xs leading-snug text-muted-foreground">{t(noteKey)}</p>
                {typeof spent === "number" && value ? (
                  <p className="text-2xs font-medium tabular-nums">
                    {t("admin.ai.caps.spend", { used: money(spent), cap: money(value) })}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">{t("admin.ai.caps.studentKeyNote")}</p>
        <p className="text-xs text-muted-foreground">{t("admin.ai.caps.resetNote")}</p>
      </Card>

      <Card className="@container space-y-4 p-4 sm:p-6">
        <h3 className="text-sm font-semibold">{t("admin.ai.voice.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("admin.ai.voice.desc")}</p>
        {aiService === "not-configured" ? (
          <p className="rounded-lg border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning">
            {t("admin.ai.voice.notConfigured")}
          </p>
        ) : voiceModelsFailed ? (
          <p className="text-xs text-destructive">{t("admin.ai.voice.loadFailed")}</p>
        ) : (
          (() => {
            const voice = ai.voice ?? {};
            const selected = voiceModels.find((m) => m.id === (voice.model ?? "")) ?? null;
            // The rate is the number the instance will meter at. Picking a model
            // writes it from the catalog, so the two cannot drift by accident;
            // if they are made to differ, the screen says what that costs.
            const metered = voice.priceMicrosPerMin ?? selected?.priceMicrosPerMin ?? 0;
            const view = voiceBudgetView({
              priceMicrosPerMin: metered,
              catalogPriceMicrosPerMin: selected?.priceMicrosPerMin ?? null,
              maxSecondsPerSession: voice.maxSecondsPerSession ?? 600,
              minutesPerDayPerStudent: voice.minutesPerDayPerStudent ?? null,
              usdPerDayPerStudent: voice.usdPerDayPerStudent ?? null,
              usdPerDay: voice.usdPerDay ?? null,
            });
            const setVoice = (patch: VoiceConfig) =>
              setAi((prev) => ({ ...prev, voice: { ...(prev.voice ?? {}), ...patch } }));
            const numberOrNull = (raw: string): number | null => (raw.trim() === "" ? null : Number(raw));
            return (
              <>
                {/* The two-field voice rows key off the card width too,
                    like the caps/budget grids: `sm:grid-cols-2` is a
                    viewport breakpoint, and inside the admin (240px) and
                    settings (220px at md, 260px at lg) sidebars the card
                    content is only ~186px at a 768px viewport, so each
                    field was ~87px and the metered rate clipped; 820px
                    gives ~238px of card (~113px fields), 1024px ~386px
                    (~187px), 1280px ~642px (~315px). Two columns from
                    14.5rem (232px) keeps every field at ~110px or wider;
                    below that the fields stack full-width. The triggers
                    are w-full because SelectTrigger defaults to w-fit:
                    the model name sized the control past its column and
                    painted over the rate label beside it. */}
                <div className="grid gap-3 @min-[14.5rem]:grid-cols-2">
                  <FormField label={t("admin.ai.voice.model")} htmlFor="ai-voice-model" className="min-w-0">
                    <Select
                      value={voice.model ?? ""}
                      onValueChange={(id) => {
                        const model = voiceModels.find((m) => m.id === id) ?? null;
                        setVoice({
                          model: id,
                          ...(model?.priceMicrosPerMin != null ? { priceMicrosPerMin: model.priceMicrosPerMin } : {}),
                        });
                      }}
                    >
                      <SelectTrigger id="ai-voice-model" className="w-full min-w-0"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {voiceModels.map((model) => (
                          <SelectItem key={model.id} value={model.id}><bdi dir="ltr">{model.label}</bdi></SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </FormField>
                  <FormField label={t("admin.ai.voice.rate")} hint={t("admin.ai.voice.rateHint")} htmlFor="ai-voice-rate" className="min-w-0">
                    <Input
                      id="ai-voice-rate"
                      type="number"
                      min={0}
                      step="1000"
                      value={String(metered)}
                      onChange={(event) => setVoice({ priceMicrosPerMin: Number(event.target.value) || 0 })}
                    />
                  </FormField>
                </div>

                <p className="text-xs font-medium tabular-nums">
                  {t("admin.ai.voice.station", {
                    minutes: view.stationMinutes,
                    cost: formatUsd(view.stationCostUsd),
                  })}
                </p>

                {view.rateOverridden && selected ? (
                  <p className="rounded-lg border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning">
                    {t("admin.ai.voice.override", {
                      metered: formatUsd(metered / 1_000_000),
                      catalog: formatUsd((selected.priceMicrosPerMin ?? 0) / 1_000_000),
                      model: selected.label,
                      meteredStation: formatUsd(view.stationCostUsd),
                      catalogStation: formatUsd(view.catalogStationCostUsd ?? 0),
                    })}
                  </p>
                ) : null}

                {/* Same card-width step as the model/rate row above. */}
                <div className="grid gap-3 @min-[14.5rem]:grid-cols-2">
                  <FormField label={t("admin.ai.voice.ceiling")} htmlFor="ai-voice-ceiling" className="min-w-0">
                    <Input
                      id="ai-voice-ceiling"
                      type="number"
                      min={30}
                      step="30"
                      value={String(voice.maxSecondsPerSession ?? 600)}
                      onChange={(event) => setVoice({ maxSecondsPerSession: Number(event.target.value) || 600 })}
                    />
                  </FormField>
                  <FormField label={t("admin.ai.voice.enabled")} htmlFor="ai-voice-enabled" className="min-w-0">
                    <Select
                      value={voice.enabled === false ? "off" : "on"}
                      onValueChange={(value) => setVoice({ enabled: value === "on" })}
                    >
                      <SelectTrigger id="ai-voice-enabled" className="w-full min-w-0"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="on">{t("admin.ai.voice.on")}</SelectItem>
                        <SelectItem value="off">{t("admin.ai.voice.off")}</SelectItem>
                      </SelectContent>
                    </Select>
                  </FormField>
                </div>

                {/* Same card-width steps as the caps grid above (this
                    card is a container too): viewport breakpoints
                    clipped these budget values at tablet widths. */}
                <div className="grid gap-3 @min-[14.5rem]:grid-cols-2 @min-[22.5rem]:grid-cols-3">
                  <FormField label={t("admin.ai.voice.minutes")} htmlFor="ai-voice-minutes">
                    <Input
                      id="ai-voice-minutes"
                      type="number"
                      min={0}
                      placeholder={t("admin.ai.voice.noCap")}
                      value={voice.minutesPerDayPerStudent === null || voice.minutesPerDayPerStudent === undefined ? "" : String(voice.minutesPerDayPerStudent)}
                      onChange={(event) => setVoice({ minutesPerDayPerStudent: numberOrNull(event.target.value) })}
                    />
                  </FormField>
                  <FormField label={t("admin.ai.voice.studentUsd")} htmlFor="ai-voice-student-usd">
                    <Input
                      id="ai-voice-student-usd"
                      type="number"
                      min={0}
                      step="0.01"
                      placeholder={t("admin.ai.voice.noCap")}
                      value={voice.usdPerDayPerStudent === null || voice.usdPerDayPerStudent === undefined ? "" : String(voice.usdPerDayPerStudent)}
                      onChange={(event) => setVoice({ usdPerDayPerStudent: numberOrNull(event.target.value) })}
                    />
                  </FormField>
                  <FormField label={t("admin.ai.voice.instanceUsd")} htmlFor="ai-voice-instance-usd">
                    <Input
                      id="ai-voice-instance-usd"
                      type="number"
                      min={0}
                      step="0.01"
                      placeholder={t("admin.ai.voice.noCap")}
                      value={voice.usdPerDay === null || voice.usdPerDay === undefined ? "" : String(voice.usdPerDay)}
                      onChange={(event) => setVoice({ usdPerDay: numberOrNull(event.target.value) })}
                    />
                  </FormField>
                </div>

                <div className="space-y-1">
                  {/* Translated here, never a finished English sentence from
                      the arithmetic module: in the Arabic panel that sentence
                      rendered reordered by the bidi algorithm. The count and
                      the ceiling name go through t() params, which isolate
                      them inside the sentence. */}
                  <p className="text-xs font-medium">
                    {(() => {
                      const sentence = voiceBudgetSentence(view);
                      if (sentence.kind === "cannotStart") return t("admin.ai.voice.budget.cannotStart");
                      if (sentence.kind === "noCeiling") return t("admin.ai.voice.budget.noCeiling");
                      const ceiling = t(
                        sentence.bindsFirst === "minutes"
                          ? "admin.ai.voice.budget.ceiling.minutes"
                          : sentence.bindsFirst === "student_money"
                            ? "admin.ai.voice.budget.ceiling.student"
                            : "admin.ai.voice.budget.ceiling.instance",
                      );
                      return sentence.count === 1
                        ? t("admin.ai.voice.budget.stationsOne", { ceiling })
                        : t("admin.ai.voice.budget.stations", { count: sentence.count, ceiling });
                    })()}
                  </p>
                  {/* Each fragment is its own <bdi>: joined into one string,
                      the neutral separator let neighbouring fragments
                      reorder around each other in RTL. */}
                  <p className="text-2xs tabular-nums text-muted-foreground">
                    {[
                      view.stationsByMinutes === null ? null : t("admin.ai.voice.byMinutes", { count: view.stationsByMinutes }),
                      view.stationsByStudentMoney === null ? null : t("admin.ai.voice.byStudent", { count: view.stationsByStudentMoney }),
                      view.stationsByInstanceMoney === null ? null : t("admin.ai.voice.byInstance", { count: view.stationsByInstanceMoney }),
                    ]
                      .filter((fragment): fragment is string => fragment !== null)
                      .map((fragment, index) => (
                        <span key={fragment}>
                          {index > 0 ? <span aria-hidden="true">{"  ·  "}</span> : null}
                          <bdi>{fragment}</bdi>
                        </span>
                      ))}
                  </p>
                  {view.cannotStart ? (
                    <p className="rounded-lg border border-destructive/40 bg-destructive-soft px-3 py-2 text-xs text-destructive">
                      {t("admin.ai.voice.cannotStart")}
                    </p>
                  ) : null}
                </div>
                <p className="text-2xs text-muted-foreground">{t("admin.ai.voice.offNote")}</p>
              </>
            );
          })()
        )}
      </Card>

      <Card className="@container space-y-4 p-4 sm:p-6">
        <h3 className="text-sm font-semibold">{t("admin.ai.key.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("admin.ai.key.desc")}</p>
        {aiService === "not-configured" ? (
          <p className="rounded-lg border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning">
            {t("admin.ai.key.notConfigured")}
          </p>
        ) : instanceKeysFailed ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
            <span>{t("admin.ai.key.loadFailed")}</span>
            <Button variant="outline" size="sm" onClick={() => setReloadKey((k) => k + 1)} className="min-h-11 gap-1.5 text-xs">
              <RefreshCw className="size-3.5" />
              {t("common.retry")}
            </Button>
          </div>
        ) : (
        <>
        <div className="flex flex-wrap gap-2">
          {instanceProviders.length === 0
            ? <span className="text-xs text-muted-foreground">{t("admin.ai.key.none")}</span>
            : instanceProviders.map((provider) => (
              <span key={provider} className="inline-flex items-center gap-2 rounded-full border border-border/60 px-3 py-1 text-xs">
                {labelFor(provider)}
                <button
                  type="button"
                  aria-label={t("admin.ai.key.clear")}
                  className="flex size-11 items-center justify-center text-muted-foreground hover:text-foreground"
                  onClick={() => clearInstanceKey(provider)}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </span>
            ))}
        </div>
        <div className="grid gap-3 @min-[36rem]:grid-cols-[minmax(0,160px)_minmax(0,1fr)_auto] @min-[36rem]:items-end">
          <FormField label={t("admin.ai.key.provider")} htmlFor="ai-key-provider">
            <Select value={keyProvider} onValueChange={setKeyProvider}>
              <SelectTrigger id="ai-key-provider" className="min-h-11 w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {providerRows.map((provider) => (
                  <SelectItem key={provider} value={provider}>{labelFor(provider)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormField>
          <FormField label={t("admin.ai.key.value")} htmlFor="ai-key-value">
            <Input
              id="ai-key-value"
              type="password"
              autoComplete="off"
              value={keyDraft}
              onChange={(event) => setKeyDraft(event.target.value)}
              placeholder="sk-…"
            />
          </FormField>
          <Button onClick={saveInstanceKey} disabled={keyBusy || !keyDraft.trim()} className="min-h-11">
            {keyBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            <span className={cn(keyBusy && "ms-2")}>{t("admin.ai.key.save")}</span>
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">{t("admin.ai.key.writeOnly")}</p>
        </>
        )}
      </Card>

      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      {/* One Save for one config object, at the end of the stack: that is where a
          person finishes reading the screen. It used to sit inside the allowance
          card, so editing a voice rate meant scrolling up past two cards to press
          a button that lived in a third. A second Save on the voice card would
          have been the wrong fix - two buttons writing one object, each looking
          authoritative for its own card while PUTting the whole thing. */}
      {/* A footer card, not a fixed bar. The "Ask the assistant" pill already
          floats on every screen, and a second fixed element competing with it
          is worse than a card you scroll to - and a sticky bar sits over the
          last field, which is exactly what he circled. Placement only: if he
          wants it back at the bottom of the viewport this is one className. */}
      <div className="mt-1 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-3 shadow-e1">
        <p className="text-xs text-muted-foreground">
          {dirty ? t("admin.ai.unsaved") : t("admin.ai.noChanges")}
        </p>
        {/* Never disabled for being clean. A Save that is unreachable whenever
            the dirty comparison is wrong turns a wrong comparison into an admin
            who cannot save at all, which is worse than a button that is always
            pressable. The comparison changes what the screen SAYS, never
            whether the change can be committed. */}
        <Button onClick={save} disabled={saving} className="min-h-11 w-full sm:w-auto">
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
          <span className="ms-2">{dirty ? t("admin.ai.saveChanges") : t("admin.ai.save")}</span>
        </Button>
      </div>

    </div>
  );
}

/* ── Student ───────────────────────────────────────────────────────────── */

export function AiKeySettingsSection() {
  const { t } = useI18n();
  const [loading, setLoading] = React.useState(true);
  const [keys, setKeys] = React.useState<{
    providers: string[];
    instanceProviders: string[];
    studentKeyProviders: string[];
    providerLabels: Record<string, string>;
  }>({ providers: [], instanceProviders: [], studentKeyProviders: [], providerLabels: {} });
  const [usage, setUsage] = React.useState<{
    today: {
      tokens: number;
      instanceTokens: number;
      ownTokens: number;
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
      instanceCostUsd: number;
      ownCalls: number;
      instanceCalls?: number;
      calls?: number;
    };
    features?: Array<{
      feature: string;
      instanceTokens: number;
      instanceCostUsd: number;
      ownTokens: number;
      allowance: { tokensPerDay: number; usdPerDay: number } | null;
    }>;
    allowance: { tokensPerDay: number; usdPerDay: number } | null;
    caps: { instanceUsdPerDay: number | null; instanceUsdPerMonth: number | null; studentUsdPerDay: number | null };
    spend: { studentUsdToday: number; instanceUsdToday: number; instanceUsdThisMonth: number };
    resetsAt: string;
  } | null>(null);
  const [provider, setProvider] = React.useState<string>("google");
  const [draft, setDraft] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  /** A failed keys call is not "no keys", and a failed usage call is not "0
   *  tokens": both used to be folded into an empty result, so a dropped
   *  request read as an empty account. */
  const [keysFailed, setKeysFailed] = React.useState(false);
  const [usageFailed, setUsageFailed] = React.useState(false);

  const refresh = React.useCallback(async () => {
    const [keyState, usageState] = await Promise.all([
      aiApi.keys().then((value) => ({ ok: true as const, value })).catch(() => ({ ok: false as const })),
      aiApi.usage().then((value) => ({ ok: true as const, value })).catch(() => ({ ok: false as const })),
    ]);
    setKeysFailed(!keyState.ok);
    setUsageFailed(!usageState.ok);
    if (keyState.ok) {
      setKeys({
        providers: keyState.value.providers ?? [],
        instanceProviders: keyState.value.instanceProviders ?? [],
        studentKeyProviders: keyState.value.studentKeyProviders ?? [],
        providerLabels: keyState.value.providerLabels ?? {},
      });
    }
    if (usageState.ok) {
      const value = usageState.value;
      setUsage({
        today: value.today,
        features: value.features,
        allowance: value.allowance,
        caps: value.caps,
        spend: value.spend,
        resetsAt: value.resetsAt,
      });
    }
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await refresh();
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [refresh]);

  const attach = async () => {
    const key = draft.trim();
    if (!key) return;
    haptic("light");
    setBusy(true);
    setError(null);
    try {
      await aiApi.saveKey(provider, key);
      resetInstanceAiAvailability();
      setDraft("");
      await refresh();
      toast({ title: t("settings.aiKeys.attached"), description: providerLabel(provider) });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (name: string) => {
    setBusy(true);
    try {
      await aiApi.clearKey(name);
      resetInstanceAiAvailability();
      await refresh();
      toast({ title: t("settings.aiKeys.removed"), description: labelFor(name) });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return <Card className="p-6"><div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{t("settings.aiKeys.loading")}</div></Card>;
  }

  const allowance = usage?.allowance ?? null;
  const labelFor = (name: string) => keys.providerLabels[name] || providerLabel(name);
  const attachable = keys.studentKeyProviders.length ? keys.studentKeyProviders : [...AI_PROVIDERS];
  return (
    <div className="space-y-4">
      <Card className="p-6 space-y-3">
        <h3 className="text-sm font-semibold">{t("settings.aiKeys.usageTitle")}</h3>
        {usageFailed ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
            <span>{t("settings.aiKeys.usageLoadFailed")}</span>
            <Button variant="outline" size="sm" onClick={() => { void refresh(); }} className="gap-1.5 text-xs">
              <RefreshCw className="size-3.5" />
              {t("common.retry")}
            </Button>
          </div>
        ) : (
        <>
        <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
          <div>
            <div className="text-xs text-muted-foreground">{t("settings.aiKeys.tokensToday")}</div>
            <div className="font-semibold tabular-nums">{formatNumber(usage?.today.tokens ?? 0)}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t("settings.aiKeys.callsToday")}</div>
            <div className="font-semibold tabular-nums">
              {usage?.today.calls ?? (usage?.today.ownCalls ?? 0) + (usage?.today.instanceCalls ?? 0)}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t("settings.aiKeys.inputTokens")}</div>
            <div className="font-semibold tabular-nums">{formatNumber(usage?.today.inputTokens ?? 0)}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t("settings.aiKeys.outputTokens")}</div>
            <div className="font-semibold tabular-nums">{formatNumber(usage?.today.outputTokens ?? 0)}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t("settings.aiKeys.cachedTokens")}</div>
            <div className="font-semibold tabular-nums">{formatNumber(usage?.today.cachedInputTokens ?? 0)}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t("settings.aiKeys.fundingSplit")}</div>
            <div className="font-semibold tabular-nums">
              {t("settings.aiKeys.fundingSplitValue", {
                instance: formatNumber(usage?.today.instanceTokens ?? 0),
                own: formatNumber(usage?.today.ownTokens ?? 0),
              })}
            </div>
          </div>
        </div>
        {(usage?.features ?? []).some((entry) => entry.instanceTokens + entry.ownTokens > 0 || entry.allowance) ? (
          <div className="space-y-1.5">
            <div className="text-xs font-medium">{t("settings.aiKeys.byFeature")}</div>
            {(usage?.features ?? [])
              .filter((entry) => entry.instanceTokens + entry.ownTokens > 0 || entry.allowance)
              .map((entry) => (
                <div
                  key={entry.feature}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 px-3 py-2 text-xs"
                >
                  <span className="font-medium">{t(`settings.aiKeys.feature.${entry.feature}` as never)}</span>
                  <span className="tabular-nums text-muted-foreground">
                    {t("settings.aiKeys.featureTokens", {
                      tokens: formatNumber(entry.instanceTokens + entry.ownTokens),
                    })}
                    {entry.allowance
                      ? ` · ${t("settings.aiKeys.featureAllowance", {
                          used: formatNumber(entry.instanceTokens),
                          tokens: formatNumber(entry.allowance.tokensPerDay),
                        })}`
                      : ""}
                  </span>
                </div>
              ))}
          </div>
        ) : null}
        <p className="text-xs text-muted-foreground">
          {allowance
            ? t("settings.aiKeys.allowance", { tokens: String(allowance.tokensPerDay), usd: String(allowance.usdPerDay) })
            : t("settings.aiKeys.noAllowance")}
        </p>
        {usage && usage.caps?.studentUsdPerDay ? (
          <p className="text-xs font-medium tabular-nums">
            {t("settings.aiKeys.capLine", {
              used: money(usage.spend.studentUsdToday),
              cap: money(usage.caps.studentUsdPerDay),
            })}
          </p>
        ) : null}
        </>
        )}
        <p className="text-xs text-muted-foreground">{t("settings.aiKeys.fundingNote")}</p>
      </Card>

      <Card className="p-6 space-y-3">
        <h3 className="text-sm font-semibold">{t("settings.aiKeys.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("settings.aiKeys.desc")}</p>
        {keysFailed ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
            <span>{t("settings.aiKeys.keysLoadFailed")}</span>
            <Button variant="outline" size="sm" onClick={() => { void refresh(); }} className="gap-1.5 text-xs">
              <RefreshCw className="size-3.5" />
              {t("common.retry")}
            </Button>
          </div>
        ) : (
        <>
        <div className="flex flex-wrap gap-2">
          {keys.providers.length === 0
            ? <span className="text-xs text-muted-foreground">{t("settings.aiKeys.none")}</span>
            : keys.providers.map((name) => (
              <span key={name} className="inline-flex items-center gap-2 rounded-full border border-border/60 px-3 py-1 text-xs">
                {labelFor(name)}
                <button type="button" aria-label={t("settings.aiKeys.remove")} onClick={() => remove(name)} className="text-muted-foreground hover:text-foreground">
                  <Trash2 className="h-3 w-3" />
                </button>
              </span>
            ))}
        </div>
        {/* Who pays, per provider: the student's key is always tried first,
            the instance key only when they have none for that provider.
            Per-feature models are the admin's config and are not published
            to students, so this is as specific as the data allows. */}
        <div className="space-y-1.5">
          <div className="text-xs font-medium">{t("settings.aiKeys.fundingTitle")}</div>
          {[...new Set([...keys.providers, ...keys.instanceProviders])].length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("settings.aiKeys.fundingOff")}</p>
          ) : (
            [...new Set([...keys.providers, ...keys.instanceProviders])].map((name) => (
              <div key={name} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 px-3 py-2">
                <span className="text-sm">{labelFor(name)}</span>
                <Badge variant="outline" className="whitespace-normal border-success/40 bg-success-soft text-start text-success">
                  {keys.providers.includes(name)
                    ? keys.instanceProviders.includes(name)
                      ? t("settings.aiKeys.fundingStudentThenInstance")
                      : t("settings.aiKeys.fundingStudent")
                    : t("settings.aiKeys.fundingInstance")}
                </Badge>
              </div>
            ))
          )}
        </div>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,160px)_1fr_auto] sm:items-end">
          <FormField label={t("settings.aiKeys.provider")} htmlFor="ai-keys-provider">
            <Select value={provider} onValueChange={setProvider}>
              <SelectTrigger id="ai-keys-provider"><SelectValue /></SelectTrigger>
              <SelectContent>
                {attachable.map((name) => (
                  <SelectItem key={name} value={name}>{labelFor(name)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormField>
          <FormField label={t("settings.aiKeys.value")} htmlFor="ai-keys-value">
            <Input id="ai-keys-value" type="password" autoComplete="off" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="sk-…" />
          </FormField>
          <Button onClick={attach} disabled={busy || !draft.trim()}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            <span className={cn(busy && "ms-2")}>{t("settings.aiKeys.attach")}</span>
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">{t("settings.aiKeys.neverShown")}</p>
        </>
        )}
      </Card>

      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
