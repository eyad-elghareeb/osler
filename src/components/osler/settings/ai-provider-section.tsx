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
// The settings live in the `ai` section of the instance config document, which
// the admin API replaces wholesale — so the whole document is read first and
// written back with one section changed. The instance key never goes in there:
// it is stored encrypted by the AI worker and reaches it through the Worker.

import * as React from "react";
import { ArrowDown, ArrowUp, Bot, Check, Loader2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useI18n } from "@/components/osler/i18n-provider";
import { FormField } from "@/components/osler/ui-primitives";
import { aiApi, type AiCapsState } from "@/components/osler/admin/admin-api";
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

/** The chat models in the built-in fallback catalog, for anything that
 *  needs the ids without a fetch. The panel itself asks
 *  `GET /v1/admin/ai/models` and only falls back to this list when the
 *  route cannot answer (no AI binding: 200 with `models: []`). */
export const AI_MODELS = FALLBACK_AI_CATALOG.filter((model) => model.kind === "chat").map((model) => model.id);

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
  /** Ordered fallback model ids, tried in order under the same funding
   *  source as the primary. Absent means no fallback. */
  fallback?: string[];
  cache?: boolean;
  prompt?: string;
};
type AiConfig = {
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
 *  id the config stores, and what a million tokens cost when priced. */
function ModelOption({ model }: { model: AiCatalogModel }) {
  const { t } = useI18n();
  return (
    <span className="flex min-w-0 flex-col">
      <span className="truncate">
        <bdi dir="ltr">{model.label}</bdi>
      </span>
      <span className="truncate text-[11px] text-muted-foreground">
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
  const { t } = useI18n();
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
  /** The fallback model each feature's add-row currently points at. */
  const [fallbackDraft, setFallbackDraft] = React.useState<Record<string, string>>({});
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
        setInstanceKeysFailed(!keys.ok);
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
  const providerRows = [...new Set<string>([...AI_PROVIDERS, ...catalog.map((model) => model.provider), ...order])];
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
      await aiApi.putConfig(updated);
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

  if (loading) {
    return <Card className="p-6"><div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{t("admin.ai.loading")}</div></Card>;
  }

  return (
    <div className="space-y-4">
      <Card className="p-6 space-y-4">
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
              <label key={provider} className="flex items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2">
                <span className="text-sm">{providerLabel(provider)}</span>
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-current"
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
      </Card>

      <Card className="p-6 space-y-4">
        <h3 className="text-sm font-semibold">{t("admin.ai.features.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("admin.ai.features.desc")}</p>
        {catalogFallback ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning">
            <span>{t("admin.ai.catalog.unavailable")}</span>
            <Button variant="outline" size="sm" onClick={() => setReloadKey((k) => k + 1)} className="gap-1.5 text-xs">
              <RefreshCw className="size-3.5" />
              {t("common.retry")}
            </Button>
          </div>
        ) : null}
        {FEATURES.map(({ name: feature, kind, defaultModel }) => {
          const current = ai.features?.[feature] ?? {};
          const model = current.model ?? defaultModel;
          const { models, inCatalog } = modelsForKind(catalog, kind, model);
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
          return (
            <div key={feature} className="space-y-2 rounded-lg border border-border/60 p-3">
              <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
                <div className="space-y-1">
                  <div className="text-sm font-medium">{t(`admin.ai.feature.${feature}`)}</div>
                  <FundingBadge source={funding} />
                </div>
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
                    <SelectTrigger className="w-full min-w-0"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {models.map((entry) => (
                        <SelectItem key={entry.id} value={entry.id}><ModelOption model={entry} /></SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {!inCatalog ? (
                    <p className="mt-1 text-[11px] text-warning">{t("admin.ai.feature.modelNotInCatalog")}</p>
                  ) : null}
                </div>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    className="h-4 w-4"
                    checked={current.enabled !== false}
                    onChange={(event) => setFeature(feature, { enabled: event.target.checked })}
                  />
                  {t("admin.ai.feature.enabled")}
                </label>
              </div>
              {feature === "decisions" ? (
                <p className="text-[11px] text-muted-foreground">{t("admin.ai.feature.decisionsNote")}</p>
              ) : null}
              <div className="space-y-1.5">
                <div className="text-xs font-medium">{t("admin.ai.feature.fallback.title")}</div>
                <p className="text-[11px] text-muted-foreground">{t("admin.ai.feature.fallback.desc")}</p>
                {fallback.length === 0 ? (
                  <p className="text-[11px] text-muted-foreground">{t("admin.ai.feature.fallback.none")}</p>
                ) : (
                  <ol className="space-y-1.5">
                    {fallback.map((id, index) => {
                      const entry = catalog.find((candidate) => candidate.id === id);
                      return (
                        <li key={id} className="flex items-center gap-2 rounded-md border border-border/60 px-2 py-1.5">
                          <span className="text-[11px] font-medium tabular-nums text-muted-foreground">{index + 1}</span>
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
                            className="size-7 shrink-0"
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
                            className="size-7 shrink-0"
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
                            className="size-7 shrink-0 text-muted-foreground hover:text-destructive"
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
                  <p className="text-[11px] text-muted-foreground">{t("admin.ai.feature.fallback.noCandidates")}</p>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <Select
                      aria-label={t("admin.ai.feature.fallback.add")}
                      value={draft}
                      onValueChange={(value) => setFallbackDraft((prev) => ({ ...prev, [feature]: value }))}
                    >
                      <SelectTrigger className="min-w-0 flex-1 sm:max-w-xs"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {candidates.map((entry) => (
                          <SelectItem key={entry.id} value={entry.id}><ModelOption model={entry} /></SelectItem>
                        ))}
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
                      className="gap-1.5 text-xs"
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
                      placeholder={t("admin.ai.feature.promptPlaceholder")}
                      onChange={(event) => setFeature(feature, { prompt: event.target.value })}
                    />
                  </FormField>
                  <p className="mt-1 text-[11px] text-muted-foreground">{t("admin.ai.feature.promptNote")}</p>
                </div>
              ) : null}
            </div>
          );
        })}
      </Card>

      <Card className="p-6 space-y-4">
        <h3 className="text-sm font-semibold">{t("admin.ai.allowance.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("admin.ai.allowance.desc")}</p>
        <div className="grid gap-3 sm:grid-cols-2">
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

      <Card className="p-6 space-y-4">
        {usageFailed ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
            <span>{t("admin.ai.usage.loadFailed")}</span>
            <Button variant="outline" size="sm" onClick={() => setReloadKey((k) => k + 1)} className="gap-1.5 text-xs">
              <RefreshCw className="size-3.5" />
              {t("common.retry")}
            </Button>
          </div>
        ) : (
          <AiUsageChart days={usageDays} capUsdPerDay={usageCap} />
        )}
      </Card>

      <Card className="@container p-6 space-y-4">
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
                <p className="text-[11px] leading-snug text-muted-foreground">{t(noteKey)}</p>
                {typeof spent === "number" && value ? (
                  <p className="text-[11px] font-medium tabular-nums">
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

      <Card className="@container p-6 space-y-4">
        <h3 className="text-sm font-semibold">{t("admin.ai.voice.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("admin.ai.voice.desc")}</p>
        {voiceModelsFailed ? (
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
                  <p className="text-[11px] tabular-nums text-muted-foreground">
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
                <p className="text-[11px] text-muted-foreground">{t("admin.ai.voice.offNote")}</p>
              </>
            );
          })()
        )}
      </Card>

      <Card className="p-6 space-y-4">
        <h3 className="text-sm font-semibold">{t("admin.ai.key.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("admin.ai.key.desc")}</p>
        {instanceKeysFailed ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
            <span>{t("admin.ai.key.loadFailed")}</span>
            <Button variant="outline" size="sm" onClick={() => setReloadKey((k) => k + 1)} className="gap-1.5 text-xs">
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
                {providerLabel(provider)}
                <button
                  type="button"
                  aria-label={t("admin.ai.key.clear")}
                  className="text-muted-foreground hover:text-foreground"
                  onClick={() => clearInstanceKey(provider)}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </span>
            ))}
        </div>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,160px)_1fr_auto] sm:items-end">
          <FormField label={t("admin.ai.key.provider")} htmlFor="ai-key-provider">
            <Select value={keyProvider} onValueChange={setKeyProvider}>
              <SelectTrigger id="ai-key-provider"><SelectValue /></SelectTrigger>
              <SelectContent>
                {AI_PROVIDERS.map((provider) => (
                  <SelectItem key={provider} value={provider}>{providerLabel(provider)}</SelectItem>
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
          <Button onClick={saveInstanceKey} disabled={keyBusy || !keyDraft.trim()}>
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
        <Button onClick={save} disabled={saving} className="w-full sm:w-auto">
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
  const [keys, setKeys] = React.useState<{ providers: string[]; instanceProviders: string[] }>({ providers: [], instanceProviders: [] });
  const [usage, setUsage] = React.useState<{
    today: { tokens: number; instanceTokens: number; ownTokens: number; instanceCostUsd: number; ownCalls: number };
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
      setKeys({ providers: keyState.value.providers ?? [], instanceProviders: keyState.value.instanceProviders ?? [] });
    }
    if (usageState.ok) {
      const value = usageState.value;
      setUsage({
        today: value.today,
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
      toast({ title: t("settings.aiKeys.removed"), description: providerLabel(name) });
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
        <div className="grid grid-cols-2 gap-3 text-sm">
          <div>
            <div className="text-xs text-muted-foreground">{t("settings.aiKeys.tokensToday")}</div>
            <div className="font-semibold tabular-nums">{usage?.today.tokens ?? 0}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t("settings.aiKeys.callsToday")}</div>
            <div className="font-semibold tabular-nums">{(usage?.today.ownCalls ?? 0)}</div>
          </div>
        </div>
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
                {providerLabel(name)}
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
                <span className="text-sm">{providerLabel(name)}</span>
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
                {AI_PROVIDERS.map((name) => (
                  <SelectItem key={name} value={name}>{providerLabel(name)}</SelectItem>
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
