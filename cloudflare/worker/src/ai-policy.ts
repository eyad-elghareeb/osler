// The funding and quota rules, as pure functions.
//
// These decide three things and nothing else: who pays for a call, what the
// ceiling is when the instance pays, and whether the answer may be cached.
// Keeping them pure is what lets the acceptance tests below prove the rules
// without a database, a network or a provider.

import { validGatewayBaseUrl } from "./webhook-url";

export type Funding = "student" | "instance";
/** `off` is a real outcome, not an error: no key anywhere means the feature
 *  does not exist for that student. */
export type FundingDecision = Funding | "off";

export interface AiAllowance {
  tokensPerDay: number;
  usdPerDay: number;
}

/** Hard spending ceilings, in dollars. `null` means no cap: an admin who
 *  leaves a field empty is saying "spend what it takes", and 0 would be a cap
 *  that blocks every call, which is never what an empty box means. */
export interface AiCaps {
  /** What the instance may pay in one UTC day. */
  instanceUsdPerDay: number | null;
  /** What the instance may pay in one UTC month. */
  instanceUsdPerMonth: number | null;
  /** What one student may cost the instance in one UTC day. */
  studentUsdPerDay: number | null;
}

/** Placeholders, like DEFAULT_ALLOWANCE: the numbers are the admin's to set.
 *  They default to a cap rather than to no cap because an unset ceiling on
 *  somebody else's money is the failure mode worth avoiding. */
export const DEFAULT_CAPS: AiCaps = {
  instanceUsdPerDay: 8,
  instanceUsdPerMonth: 120,
  studentUsdPerDay: 0.25,
};

/** Voice is not a chat feature: it is a session with a duration, its own model
 *  and its own ceiling. Kept as its own section rather than an AiFeatureConfig
 *  row, because a feature row carries `maxTokens` and `temperature` and neither
 *  means anything to a live model. */
export interface VoiceSettings {
  enabled: boolean;
  /** `provider/model` from the AI worker's voice catalog. */
  model: string;
  /** One session's ceiling, in seconds. The credential is priced against it and
   *  the reported duration is clamped to it. */
  maxSecondsPerSession: number;
  /** Minutes one student may use per UTC day. */
  minutesPerDayPerStudent: number | null;
  /** Voice dollars for one student per UTC day. Separate from chat's caps on
   *  purpose: a station costs minutes, an explanation costs tokens, and one
   *  budget shared between them means each feature rations the other. */
  usdPerDayPerStudent: number | null;
  /** Voice dollars for the whole instance per UTC day. The second ceiling: the
   *  per-student one stops one student spending the instance's day, this one
   *  stops the cohort spending it between them. */
  usdPerDay: number | null;
  /** USD micros per minute, used to project a session before it starts and to
   *  price it when it closes. The admin owns this number; the catalog row's
   *  published rate is only its default. */
  priceMicrosPerMin: number;
}

/** Defaults are the numbers that hold today: voice on, the app's current voice
 *  model, a ten-minute station ceiling, and thirty minutes a day per student -
 *  which at the default rate is under a dollar, inside the per-student daily
 *  cap. Every one of them is a config field, not a constant in code. */
export const DEFAULT_VOICE: VoiceSettings = {
  enabled: true,
  model: "google/gemini-4-live",
  maxSecondsPerSession: 600,
  // Ten minutes a session at $0.023/min is $0.23, so 60 minutes is six
  // stations and $1.00 a day is about four of them. The money ceiling is meant
  // to bind before the minute one, because money is what the owner is spending.
  minutesPerDayPerStudent: 60,
  usdPerDayPerStudent: 1,
  usdPerDay: 10,
  priceMicrosPerMin: 23_000,
};

export const MIN_VOICE_SECONDS = 30;

/** Seconds a legacy live-token mint may reserve against the daily
 *  minutes cap: the session ceiling clamped to the minutes left
 *  (counting BOTH funding sides, as the voice route does), or 0 when
 *  what is left is below the session floor. The mint reserves this
 *  whole amount before the credential exists and re-checks after, so
 *  parallel mints serialize on the ledger instead of each passing the
 *  same pre-read and spending the day several times over. */
export function legacyVoiceSessionSeconds(
  usedMs: number,
  minutesPerDay: number | null,
  maxSecondsPerSession: number,
  minSeconds: number = MIN_VOICE_SECONDS,
): number {
  if (minutesPerDay === null) return maxSecondsPerSession;
  const remaining = Math.floor((minutesPerDay * 60_000 - usedMs) / 1000);
  const seconds = Math.min(maxSecondsPerSession, remaining);
  return seconds >= minSeconds ? seconds : 0;
}
export const MAX_VOICE_SECONDS = 30 * 60;

/** A dollar ceiling: an explicit null (or an empty box) means no ceiling, and a
 *  typo takes the default rather than becoming unlimited. */
function money(value: unknown, fallback: number | null): number | null {
  if (value === null) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  return fallback;
}

function seconds(value: unknown, fallback: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(MAX_VOICE_SECONDS, Math.max(MIN_VOICE_SECONDS, n));
}

/** Tolerant, like readCaps: a missing field takes its default rather than
 *  switching a ceiling off, and a typo never becomes an unlimited budget. */
export function readVoiceSettings(raw: unknown): VoiceSettings {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const minutes = source.minutesPerDayPerStudent;
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : DEFAULT_VOICE.enabled,
    model: typeof source.model === "string" && source.model.trim() ? source.model.trim() : DEFAULT_VOICE.model,
    maxSecondsPerSession: seconds(source.maxSecondsPerSession, DEFAULT_VOICE.maxSecondsPerSession),
    minutesPerDayPerStudent:
      minutes === null
        ? null
        : typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0
          ? Math.floor(minutes)
          : DEFAULT_VOICE.minutesPerDayPerStudent,
    usdPerDayPerStudent: money(source.usdPerDayPerStudent, DEFAULT_VOICE.usdPerDayPerStudent),
    usdPerDay: money(source.usdPerDay, DEFAULT_VOICE.usdPerDay),
    priceMicrosPerMin:
      typeof source.priceMicrosPerMin === "number" && Number.isFinite(source.priceMicrosPerMin) && source.priceMicrosPerMin > 0
        ? Math.round(source.priceMicrosPerMin)
        : DEFAULT_VOICE.priceMicrosPerMin,
  };
}

export interface AiFeatureConfig {
  enabled?: boolean;
  /** `provider/model`, as the AI worker's catalog names it. */
  model?: string;
  /** Ordered fallbacks, same funding source only. */
  fallback?: string[];
  temperature?: number;
  maxTokens?: number;
  /** The feature's own system prompt. Empty means the app's built-in one; an
   *  admin can replace it without a deploy. */
  prompt?: string;
  /** Instance-funded only. Off by default: a cached answer is shared between
   *  students, which is only safe for a prompt with no student text in it. */
  cache?: boolean;
  cacheTtlSec?: number;
  allowance?: Partial<AiAllowance>;
}

/** One model on a custom OpenAI-compatible provider (OpenRouter and kin).
 *  `model` is the provider's own id, which may itself contain slashes
 *  (`deepseek/deepseek-chat-v3.1`); the config id prefixes the provider:
 *  `openrouter/deepseek/deepseek-chat-v3.1`. Prices are USD per 1M tokens,
 *  read from the provider's /models list at discovery time and editable
 *  afterwards - the caps price with them, so they are the admin's number. */
export interface AiCustomModel {
  /** Full config id: `<providerId>/<model>`. */
  id: string;
  model: string;
  label: string;
  priceIn: number;
  priceOut: number;
  priceCachedIn?: number;
  contextTokens?: number;
  maxOutputTokens?: number;
}

export interface AiCustomProvider {
  /** Slug, never a built-in provider id: it prefixes every model id and
   *  names the key rows, so it must not shadow a built-in. */
  id: string;
  label: string;
  /** OpenAI-compatible base, e.g. https://openrouter.ai/api/v1 - the
   *  chat call goes to `<baseUrl>/chat/completions`, discovery to
   *  `<baseUrl>/models`. Public https only: a payer's key rides there. */
  baseUrl: string;
  models: AiCustomModel[];
}

export const CUSTOM_PROVIDER_ID = /^[a-z][a-z0-9-]{1,31}$/;
export const MAX_CUSTOM_PROVIDERS = 8;
export const MAX_CUSTOM_MODELS_PER_PROVIDER = 200;

export interface AiSettings {
  gateway?: { accountId?: string; id?: string } | null;
  /** Admin-defined OpenAI-compatible providers, beside the built-ins. */
  customProviders?: AiCustomProvider[];
  /** Provider ids in fallback order. */
  providers?: string[];
  /** Providers a student key may point at. */
  studentKeyProviders?: string[];
  studentKeyRateLimitPerMin?: number;
  logPayloads?: boolean;
  defaultAllowance?: Partial<AiAllowance>;
  /** Always fully resolved by readAiSettings. */
  caps: AiCaps;
  features?: Record<string, AiFeatureConfig>;
  /** Always resolved by readAiSettings; optional in the type so a hand-built
   *  settings object in a test does not have to carry it. */
  voice?: VoiceSettings;
}

/** The features the app actually calls. A name that is not here is refused
 *  rather than invented, so a typo in a client cannot become a model bill. */
export const AI_FEATURES = ["tutor", "explain", "grade", "osce", "admin", "decisions", "translate"] as const;
export type AiFeature = (typeof AI_FEATURES)[number];

/** What a feature's model must be able to do. `decisions` (written-answer
 *  grading) is the one non-chat feature: its model returns calibrated
 *  probabilities from a decisions endpoint and cannot chat, and no chat model
 *  can answer it. The kind is what stops either being configured for the
 *  other's job - at save time (validateAiConfig), not at call time. */
export type AiModelKind = "chat" | "decision";
export const FEATURE_KIND: Record<AiFeature, AiModelKind> = {
  tutor: "chat",
  explain: "chat",
  grade: "chat",
  osce: "chat",
  admin: "chat",
  decisions: "decision",
  translate: "chat",
};

/** The model catalog, mirrored from cloudflare/ai-worker/src/catalog.ts.
 *
 *  The AI worker owns the real catalog (prices, context, provider shapes);
 *  this worker cannot import it (its tsconfig rootDir is its own src, and the
 *  two are separate deployables), but it must be able to refuse a model id
 *  that does not exist - or exists for the wrong kind of feature - when an
 *  admin saves the config, instead of saving it happily and failing every
 *  call afterwards. So the ids, providers and kinds are mirrored here, and a
 *  test (ai-admin-polish.test.ts) asserts the mirror and the catalog agree,
 *  so the two cannot drift apart silently. Prices are deliberately absent:
 *  the AI worker prices every call it makes and reports the cost back; the
 *  one exception is a decisions call made directly on a student's legacy key
 *  when no AI worker is bound, which is student-funded and needs a price only
 *  for the student's own usage row - `priceIn`/`priceOut` carry just enough
 *  for that. */
export interface AiCatalogModel {
  id: string;
  provider: string;
  kind: AiModelKind;
  priceIn: number;
  priceOut: number;
  /** Time-of-day pricing, mirrored from the AI worker's catalog: the
   *  reservation estimate must price a peak-window call at the rate the
   *  provider will charge, or parallel calls overshoot the caps by the
   *  multiplier before settlement sees the real cost. */
  peak?: {
    windows: Array<[number, number]>;
    weekdaysOnly: boolean;
    multiplier: number;
  };
}
const DEEPSEEK_PEAK = {
  windows: [[1, 4], [6, 10]] as Array<[number, number]>,
  weekdaysOnly: true,
  multiplier: 2,
};
export const AI_MODEL_CATALOG: readonly AiCatalogModel[] = [
  { id: "deepseek/deepseek-flash", provider: "deepseek", kind: "chat", priceIn: 0.15, priceOut: 0.6, peak: DEEPSEEK_PEAK },
  { id: "deepseek/deepseek-v4-pro", provider: "deepseek", kind: "chat", priceIn: 0.66, priceOut: 1.98, peak: DEEPSEEK_PEAK },
  { id: "openai/gpt-6-luna", provider: "openai", kind: "chat", priceIn: 0.1, priceOut: 0.5 },
  { id: "google/gemini-3.5-flash-lite", provider: "google", kind: "chat", priceIn: 0.3, priceOut: 2.5 },
  { id: "google/gemini-decision-2", provider: "google", kind: "decision", priceIn: 0.1, priceOut: 0 },
  { id: "workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214", provider: "workers-ai", kind: "chat", priceIn: 0.3, priceOut: 1.2 },
];

/** Worst-case price estimate for a call across its targets, in micro-USD.
 *  Used when the AI worker returns no usage header: recording $0 (the old
 *  decisions fallback) systematically undercounted instance spend. Prices
 *  are per 1M tokens in the mirror above; unknown models price at the
 *  catalog maximum so an unpriced call never records as free. */
export function estimateCostMicros(
  modelIds: string[],
  inputTokens: number,
  outputTokens: number,
  customProviders?: readonly AiCustomProvider[],
  now: Date = new Date(),
): number {
  const known = modelIds
    .map((id) => catalogModel(id) ?? customCatalogModel(customProviders, id))
    .filter(Boolean) as AiCatalogModel[];
  // An unknown fallback could be the one that runs: price it at catalog max.
  const pool = known.length && known.length === modelIds.length ? known : [...known, ...AI_MODEL_CATALOG];
  // Peak pricing is per model: a DeepSeek target inside its peak window
  // bills double, and a reservation priced off-peak let parallel calls
  // spend the cap twice over before settlement corrected the ledger.
  const atPeak = (m: AiCatalogModel): number => {
    if (!m.peak) return 1;
    const day = now.getUTCDay();
    if (m.peak.weekdaysOnly && (day === 0 || day === 6)) return 1;
    const hour = now.getUTCHours();
    return m.peak.windows.some(([start, end]) => hour >= start && hour < end)
      ? m.peak.multiplier
      : 1;
  };
  const priceIn = Math.max(...pool.map((m) => m.priceIn * atPeak(m)));
  const priceOut = Math.max(...pool.map((m) => m.priceOut * atPeak(m)));
  return Math.max(1, Math.ceil(inputTokens * priceIn + outputTokens * priceOut));
}

/** Providers a key may point at, mirrored from the AI worker's
 *  SUPPORTED_PROVIDERS (same drift test). */
export const AI_PROVIDERS: readonly string[] = ["deepseek", "openai", "google", "workers-ai"];

/** Live voice models, mirrored from cloudflare/ai-worker/src/voice.ts
 *  VOICE_CATALOG (same drift test): an admin saving a voice model the AI
 *  worker cannot mint is refused at save time like any other bad model. */
export const AI_VOICE_MODELS: readonly { id: string; provider: string }[] = [
  { id: "google/gemini-4-live", provider: "google" },
  { id: "google/gemini-4-live-translate", provider: "google" },
  { id: "google/gemini-3.8-live", provider: "google" },
  { id: "google/gemini-3.8-live-extended-thinking", provider: "google" },
  { id: "google/gemini-3.1-flash-live-preview", provider: "google" },
  { id: "google/gemini-2.5-flash-native-audio-preview-12-2025", provider: "google" },
  { id: "openai/gpt-live-1.2", provider: "openai" },
];

export function catalogModel(id: string): AiCatalogModel | null {
  return AI_MODEL_CATALOG.find((entry) => entry.id === id) ?? null;
}

/** A custom provider's model in catalog shape. Custom models are chat
 *  only: Decisions grading is Google's endpoint, and a custom base has no
 *  decisions shape to answer with. */
export function customCatalogModel(
  customProviders: readonly AiCustomProvider[] | undefined,
  id: string,
): AiCatalogModel | null {
  for (const provider of customProviders ?? []) {
    const model = provider.models.find((entry) => entry.id === id);
    if (model) {
      return { id: model.id, provider: provider.id, kind: "chat", priceIn: model.priceIn, priceOut: model.priceOut };
    }
  }
  return null;
}

/** The catalog row a configured model id names, built-in or custom. */
export function catalogModelFor(settings: AiSettings, id: string): AiCatalogModel | null {
  return catalogModel(id) ?? customCatalogModel(settings.customProviders, id);
}

/** Every provider id this instance can name: built-ins plus customs. */
export function knownProviderIds(settings: AiSettings): string[] {
  return [...AI_PROVIDERS, ...(settings.customProviders ?? []).map((provider) => provider.id)];
}

/** Sized against Gemini Flash-Lite's published prices: an explanation is
 *  roughly $0.0004, so a dollar a day per student was ~1,250 explanations. The owner
 *  settled on 60,000 tokens and $0.25 a day per student, which is generous for
 *  a study session and cheap if a whole cohort uses it at once. */
export const DEFAULT_ALLOWANCE: AiAllowance = { tokensPerDay: 60_000, usdPerDay: 0.25 };

/** Google Gemini Flash-Lite for every feature: the instance's AI provider is
 *  Google, funded by one Gemini API key (chat, voice and Decisions grading all
 *  speak to the same key). These are starting points an admin overrides. */
export const DEFAULT_FEATURES: Record<string, AiFeatureConfig> = {
  tutor: { enabled: true, model: "google/gemini-3.5-flash-lite", maxTokens: 1_024, temperature: 0.7, cache: false },
  explain: { enabled: true, model: "google/gemini-3.5-flash-lite", maxTokens: 800, temperature: 0.3, cache: false },
  grade: { enabled: true, model: "google/gemini-3.5-flash-lite", maxTokens: 1_500, temperature: 0.1, cache: false },
  osce: { enabled: true, model: "google/gemini-3.5-flash-lite", maxTokens: 800, temperature: 0.8, cache: false },
  // The admin assistant: tool schemas and a system prompt make every call
  // expensive in input tokens, so it runs on the cheapest model that can call
  // tools, with a small output cap. A long answer here is a bug.
  admin: { enabled: true, model: "google/gemini-3.5-flash-lite", maxTokens: 1_024, temperature: 0.2, cache: false },
  // Written-answer grading on the Decisions API. Admin-configurable like every
  // other feature, restricted to kind=decision catalog models; it grades
  // through the gateway funding rules (student key first, then the
  // instance's) rather than the student's legacy key alone.
  decisions: { enabled: true, model: "google/gemini-decision-2", maxTokens: 0, temperature: 0, cache: false },
  // Selection translation from the content context menu (Arabic <-> English).
  // Short input, short output, near-deterministic; no shared cache, because
  // the input is whatever text the student selected.
  translate: { enabled: true, model: "google/gemini-3.5-flash-lite", maxTokens: 1_200, temperature: 0.2, cache: false },
};

export const DEFAULT_STUDENT_KEY_RATE_LIMIT = 20;

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  return out.length ? out : undefined;
}

/** One cap from config. An empty box (null, "") and an explicit zero both mean
 *  no cap: zero as a ceiling would refuse every call, which is never what a
 *  blank field means. A negative or non-numeric value is treated as unset and
 *  takes the default, because a typo in a config file must not become an
 *  unlimited budget. */
function capValue(value: unknown, fallback: number | null): number | null {
  if (value === null) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value === 0) return null;
    return value > 0 ? value : fallback;
  }
  return fallback;
}

/** The two windows a cap is measured over, and when each one resets. Caps are
 *  counted from the daily ledger rows, which are keyed by UTC day, so a daily
 *  cap resets at 00:00 UTC and a monthly cap on the 1st at 00:00 UTC. Nothing
 *  carries: a cap is a fresh allowance in each window, not a running balance. */
export function capWindows(now: Date): {
  day: string;
  monthStart: string;
  dayResetsAt: string;
  monthResetsAt: string;
} {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const date = now.getUTCDate();
  const iso = (value: Date) => value.toISOString().replace(/\.000Z$/, "Z");
  return {
    day: now.toISOString().slice(0, 10),
    monthStart: new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10),
    dayResetsAt: iso(new Date(Date.UTC(year, month, date + 1))),
    monthResetsAt: iso(new Date(Date.UTC(year, month + 1, 1))),
  };
}

export interface CapUse {
  /** Everything the instance paid today, across all students. */
  instanceUsdToday: number;
  /** Everything the instance paid this UTC month. */
  instanceUsdThisMonth: number;
  /** What this one student cost the instance today. */
  studentUsdToday: number;
}

export type CapReason = "instance_day" | "instance_month" | "student_day";

/** Cap use with THIS request priced in. Caps used to judge past spend
 *  only, so one expensive call just under a cap crossed it entirely and
 *  was discovered by the next request. Micros arithmetic, no float drift. */
export function projectCapUse(use: CapUse, estMicros: number): CapUse {
  const est = estMicros / 1_000_000;
  return {
    instanceUsdToday: use.instanceUsdToday + est,
    instanceUsdThisMonth: use.instanceUsdThisMonth + est,
    studentUsdToday: use.studentUsdToday + est,
  };
}

/** Whether the next call would cross a cap. Instance-funded calls only: a
 *  student spending their own money is not spending the instance's, so no cap
 *  here can refuse them. */
export function overCap(
  funding: Funding,
  use: CapUse,
  caps: AiCaps,
): { over: boolean; reason?: CapReason; capUsd?: number } {
  if (funding !== "instance") return { over: false };
  if (caps.instanceUsdPerDay !== null && use.instanceUsdToday >= caps.instanceUsdPerDay) {
    return { over: true, reason: "instance_day", capUsd: caps.instanceUsdPerDay };
  }
  if (caps.instanceUsdPerMonth !== null && use.instanceUsdThisMonth >= caps.instanceUsdPerMonth) {
    return { over: true, reason: "instance_month", capUsd: caps.instanceUsdPerMonth };
  }
  if (caps.studentUsdPerDay !== null && use.studentUsdToday >= caps.studentUsdPerDay) {
    return { over: true, reason: "student_day", capUsd: caps.studentUsdPerDay };
  }
  return { over: false };
}

/** Whether a cap refusal against a reservation-inclusive ledger might be
 *  only contention: the spend before this call's own reservation had not
 *  reached the cap, and this call's estimate alone fits under it, so the
 *  excess may be another in-flight reservation that will settle or refund
 *  below the cap. Projecting this estimate onto spendBefore instead
 *  counts that other reservation and this one together — the very total
 *  that just refused — so identical racing calls never read as
 *  contention and both refused. A settled spend just under the cap also
 *  reads as contention; the bounded retries then refuse for real. */
export function capContention(
  spendBefore: CapUse,
  estMicros: number,
  verdict: { reason?: CapReason; capUsd?: number },
): boolean {
  if (!verdict.reason || verdict.capUsd === undefined) return false;
  const before =
    verdict.reason === "instance_day" ? spendBefore.instanceUsdToday
      : verdict.reason === "instance_month" ? spendBefore.instanceUsdThisMonth
        : spendBefore.studentUsdToday;
  return before < verdict.capUsd && estMicros / 1_000_000 < verdict.capUsd;
}

/** Caps from config. An absent section takes the defaults; a present section
 *  is read field by field, so setting only the per-student cap leaves the
 *  instance caps at their defaults rather than switching them off. */
export function readCaps(raw: unknown): AiCaps {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    instanceUsdPerDay: capValue(source.instanceUsdPerDay, DEFAULT_CAPS.instanceUsdPerDay),
    instanceUsdPerMonth: capValue(source.instanceUsdPerMonth, DEFAULT_CAPS.instanceUsdPerMonth),
    studentUsdPerDay: capValue(source.studentUsdPerDay, DEFAULT_CAPS.studentUsdPerDay),
  };
}

/** Tolerant read of the custom-provider list: a malformed row is dropped,
 *  never half-read - a provider with a bad base must not receive a key, and
 *  validateAiConfig is where the admin is told. Prices clamp to finite
 *  non-negative numbers; a model with no usable id is not a model. */
export function readCustomProviders(raw: unknown): AiCustomProvider[] {
  if (!Array.isArray(raw)) return [];
  const out: AiCustomProvider[] = [];
  const price = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(value, 10_000) : 0;
  for (const entry of raw.slice(0, MAX_CUSTOM_PROVIDERS)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    const baseUrl = typeof row.baseUrl === "string" ? row.baseUrl.trim().replace(/\/+$/, "") : "";
    if (!CUSTOM_PROVIDER_ID.test(id) || AI_PROVIDERS.includes(id)) continue;
    if (out.some((provider) => provider.id === id)) continue;
    if (!baseUrl || !validGatewayBaseUrl(baseUrl).ok) continue;
    const models: AiCustomModel[] = [];
    const rawModels = Array.isArray(row.models) ? row.models : [];
    for (const rawModel of rawModels.slice(0, MAX_CUSTOM_MODELS_PER_PROVIDER)) {
      if (!rawModel || typeof rawModel !== "object" || Array.isArray(rawModel)) continue;
      const modelRow = rawModel as Record<string, unknown>;
      const model = typeof modelRow.model === "string" ? modelRow.model.trim() : "";
      if (!model || model.length > 200 || /\s/.test(model)) continue;
      const fullId = `${id}/${model}`;
      if (models.some((m) => m.id === fullId)) continue;
      models.push({
        id: fullId,
        model,
        label: typeof modelRow.label === "string" && modelRow.label.trim() ? modelRow.label.trim().slice(0, 120) : model,
        priceIn: price(modelRow.priceIn),
        priceOut: price(modelRow.priceOut),
        ...(typeof modelRow.priceCachedIn === "number" && Number.isFinite(modelRow.priceCachedIn) && modelRow.priceCachedIn >= 0
          ? { priceCachedIn: Math.min(modelRow.priceCachedIn, 10_000) }
          : {}),
        ...(typeof modelRow.contextTokens === "number" && modelRow.contextTokens > 0
          ? { contextTokens: Math.floor(modelRow.contextTokens) }
          : {}),
        ...(typeof modelRow.maxOutputTokens === "number" && modelRow.maxOutputTokens > 0
          ? { maxOutputTokens: Math.floor(modelRow.maxOutputTokens) }
          : {}),
      });
    }
    out.push({
      id,
      label: typeof row.label === "string" && row.label.trim() ? row.label.trim().slice(0, 80) : id,
      baseUrl,
      models,
    });
  }
  return out;
}

/** Tolerant read of the `ai` section of the admin config document. Anything
 *  malformed falls back to a default rather than throwing: a bad config must
 *  never take the whole admin panel down. */
export function readAiSettings(raw: unknown): AiSettings {
  // Two shapes reach this function: the whole instance config document, which
  // is what the route passes (the AI settings live under `ai`), and the `ai`
  // section alone, which the tests pass. Unwrap only when the document shape is
  // there, so a config with no ai section still yields the defaults instead of
  // reading the top level as if it were settings.
  const document = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const nested = document.ai;
  const source = (nested && typeof nested === "object" ? nested : document) as Record<string, unknown>;
  const gateway = source.gateway && typeof source.gateway === "object"
    ? (source.gateway as Record<string, unknown>)
    : null;
  const defaultAllowanceRaw = source.defaultAllowance && typeof source.defaultAllowance === "object"
    ? (source.defaultAllowance as Record<string, unknown>)
    : null;
  const defaultAllowance: AiAllowance = defaultAllowanceRaw
    ? {
        tokensPerDay: num(defaultAllowanceRaw.tokensPerDay, DEFAULT_ALLOWANCE.tokensPerDay),
        usdPerDay: num(defaultAllowanceRaw.usdPerDay, DEFAULT_ALLOWANCE.usdPerDay),
      }
    : DEFAULT_ALLOWANCE;
  const features: Record<string, AiFeatureConfig> = {};
  const rawFeatures = source.features && typeof source.features === "object"
    ? (source.features as Record<string, unknown>)
    : {};
  for (const name of AI_FEATURES) {
    const base = DEFAULT_FEATURES[name];
    const override = (rawFeatures[name] && typeof rawFeatures[name] === "object")
      ? (rawFeatures[name] as Record<string, unknown>)
      : {};
    const allowanceRaw = override.allowance && typeof override.allowance === "object"
      ? (override.allowance as Record<string, unknown>)
      : null;
    features[name] = {
      enabled: typeof override.enabled === "boolean" ? override.enabled : base.enabled,
      model: typeof override.model === "string" && override.model.trim() ? override.model.trim() : base.model,
      fallback: stringList(override.fallback) ?? base.fallback,
      temperature: num(override.temperature, base.temperature ?? 0.5),
      // Zero is not a spelling of "no output" for a chat feature: the
      // AI worker clamps a non-positive cap to its 2,048 fallback, so a
      // stored 0 reserved zero output tokens against the caps while
      // the call billed up to the fallback. It reads as the default,
      // like the own-key rate limit's zero. Decisions keeps 0: it has
      // no output tokens to reserve.
      maxTokens: (() => {
        const parsed = Math.floor(num(override.maxTokens, base.maxTokens ?? 1_024));
        return parsed > 0 ? parsed : (base.maxTokens ?? 1_024);
      })(),
      prompt: typeof override.prompt === "string" && override.prompt.trim()
        ? override.prompt.trim().slice(0, 4_000)
        : base.prompt,
      cache: typeof override.cache === "boolean" ? override.cache : base.cache,
      cacheTtlSec: typeof override.cacheTtlSec === "number" && override.cacheTtlSec > 0
        ? Math.floor(override.cacheTtlSec)
        : base.cacheTtlSec,
      // A partial override inherits the missing side from THIS instance's
      // default allowance, not the factory one: setting only a feature's
      // token ceiling used to silently reset its dollar ceiling to $0.25.
      allowance: allowanceRaw
        ? {
            tokensPerDay: num(allowanceRaw.tokensPerDay, defaultAllowance.tokensPerDay),
            usdPerDay: num(allowanceRaw.usdPerDay, defaultAllowance.usdPerDay),
          }
        : base.allowance,
    };
  }
  const rateLimit = Math.floor(num(source.studentKeyRateLimitPerMin, DEFAULT_STUDENT_KEY_RATE_LIMIT));
  return {
    gateway: gateway && typeof gateway.accountId === "string" && typeof gateway.id === "string"
      ? { accountId: gateway.accountId.trim(), id: gateway.id.trim() }
      : null,
    customProviders: readCustomProviders(source.customProviders),
    providers: stringList(source.providers) ?? ["google"],
    studentKeyProviders: stringList(source.studentKeyProviders) ?? ["deepseek", "openai", "google", "workers-ai"],
    // Zero refused every own-key call (count 1 <= cap 0). It is not a
    // spelling of "no own keys" - studentKeyProviders is - so it reads as
    // the default, like every other typo'd ceiling here.
    studentKeyRateLimitPerMin: rateLimit > 0 ? rateLimit : DEFAULT_STUDENT_KEY_RATE_LIMIT,
    logPayloads: source.logPayloads === true,
    defaultAllowance,
    caps: readCaps(source.caps),
    features,
    voice: readVoiceSettings(source.voice),
  };
}

export function featureConfig(settings: AiSettings, feature: string): AiFeatureConfig | null {
  if (!(AI_FEATURES as readonly string[]).includes(feature)) return null;
  return settings.features?.[feature] ?? null;
}

/** Who pays. A student key wins whenever the provider is one the admin allows
 *  a student key to point at; otherwise the instance key, otherwise nothing.
 *  There is no branch in which a missing student key becomes the instance's
 *  bill without the admin having configured an instance key. */
export function resolveFunding(input: {
  featureEnabled: boolean;
  providerAllowed: boolean;
  hasStudentKey: boolean;
  hasInstanceKey: boolean;
}): FundingDecision {
  if (!input.featureEnabled || !input.providerAllowed) return "off";
  if (input.hasStudentKey) return "student";
  if (input.hasInstanceKey) return "instance";
  return "off";
}

/** The ceiling for a call, or null when the instance is not paying and
 *  therefore must not refuse it. A student-funded call is still rate-limited
 *  and counted; it is simply not the instance's money. */
export function allowanceFor(
  funding: Funding,
  feature: AiFeatureConfig | null,
  settings: AiSettings,
): AiAllowance | null {
  if (funding !== "instance") return null;
  const base = settings.defaultAllowance ?? DEFAULT_ALLOWANCE;
  const override = feature?.allowance ?? {};
  return {
    tokensPerDay: override.tokensPerDay ?? base.tokensPerDay ?? DEFAULT_ALLOWANCE.tokensPerDay,
    usdPerDay: override.usdPerDay ?? base.usdPerDay ?? DEFAULT_ALLOWANCE.usdPerDay,
  };
}

/** The two ceilings an instance-funded call is checked against: the
 *  per-student daily allowance across every feature, and - when the
 *  feature carries its own - that feature's ceiling against that
 *  feature's own spend. They used to be one number: the feature's
 *  allowance compared with the global total, so tutor spend ate grade's
 *  ceiling and a generous feature allowance quietly raised the global
 *  one. A paid plan raises the global ceiling only (allowanceForPlan is
 *  applied by the caller); the feature ceiling is the admin's ration
 *  for that feature and a plan does not buy past it. */
export function allowanceChecks(
  settings: AiSettings,
  feature: AiFeatureConfig | null,
): { global: AiAllowance; feature: AiAllowance | null } {
  const base = settings.defaultAllowance ?? DEFAULT_ALLOWANCE;
  const global: AiAllowance = {
    tokensPerDay: base.tokensPerDay ?? DEFAULT_ALLOWANCE.tokensPerDay,
    usdPerDay: base.usdPerDay ?? DEFAULT_ALLOWANCE.usdPerDay,
  };
  const override = feature?.allowance;
  return {
    global,
    feature: override
      ? {
          tokensPerDay: override.tokensPerDay ?? global.tokensPerDay,
          usdPerDay: override.usdPerDay ?? global.usdPerDay,
        }
      : null,
  };
}

export interface BudgetUse {
  tokensToday: number;
  usdToday: number;
}

/** Whether the next call would cross the ceiling. Checked before the request
 *  leaves so an over-budget student gets a clear refusal instead of a provider
 *  bill nobody approved. */
export function overAllowance(
  used: BudgetUse,
  allowance: AiAllowance | null,
): { over: boolean; reason?: "tokens" | "spend" } {
  if (!allowance) return { over: false };
  if (used.tokensToday >= allowance.tokensPerDay) return { over: true, reason: "tokens" };
  if (used.usdToday >= allowance.usdPerDay) return { over: true, reason: "spend" };
  return { over: false };
}

/**
 * A deliberately rough token estimate for one request's messages.
 *
 * The allowance check used to price only PAST usage, so a single
 * instance-funded call carrying ~1 MB of messages (the body cap) passed a
 * 60k-token daily allowance untouched and the provider billed the real
 * ~250k. This estimate is what lets the check price the request being
 * made: chars/2 over-counts ordinary English (~4 chars/token) and is
 * closer for Arabic, which is the safe direction for a ceiling - it can
 * refuse a call near the line that would have fit, and it cannot wave
 * through one that blows the day. Nested content parts are walked, so
 * moving the text into a part does not dodge it. The estimate is what
 * the reservation lands in the ledger before the allowance/cap checks
 * read it, so parallel calls serialize on it; the ledger then settles
 * to the provider's real usage by delta.
 */
export function estimateMessageTokens(messages: unknown): number {
  let chars = 0;
  const walk = (value: unknown, depth: number): void => {
    if (depth > 6 || value === null || value === undefined) return;
    if (typeof value === "string") {
      chars += value.length;
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry, depth + 1);
      return;
    }
    if (typeof value === "object") {
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        // Roles and part types are a handful of tokens each; counting the
        // text-bearing fields is what prices the payload.
        if (key === "content" || key === "text" || key === "name") walk(entry, depth + 1);
      }
    }
  };
  walk(messages, 0);
  return Math.ceil(chars / 2);
}

/** Cache policy handed to the AI worker. Only an instance-funded call can be
 *  cached, and only when the feature opted in. */
export function cachePolicyFor(
  funding: Funding,
  feature: AiFeatureConfig | null,
): { enabled: boolean; ttlSec?: number } {
  if (funding !== "instance") return { enabled: false };
  if (!feature?.cache) return { enabled: false };
  return { enabled: true, ttlSec: feature.cacheTtlSec ?? 86_400 };
}

/** Split `provider/model` ids into the target the AI worker takes. */
export function targetsFromModels(
  model: string,
  fallback: string[] | undefined,
): { provider: string; model: string }[] {
  const parse = (id: string) => {
    const slash = id.indexOf("/");
    return slash > 0 ? { provider: id.slice(0, slash), model: id } : null;
  };
  const primary = parse(model);
  if (!primary) return [];
  const out = [primary];
  for (const id of fallback ?? []) {
    const target = parse(id);
    if (target && !out.some((entry) => entry.model === target.model)) out.push(target);
  }
  return out;
}

/** The targets a call may actually spend on once funding is decided. The
 *  primary was already judged by effectiveFeature; a fallback was not, so
 *  a chain naming a provider the admin removed from studentKeyProviders
 *  still spent the student's stored key for it when the primary failed —
 *  and an instance-funded chain could spend the instance key at a
 *  provider the admin offers to nobody. Same rule as the primary, per
 *  target: student funding needs a student-key-allowed provider, instance
 *  funding needs an offered one (either list, as effectiveFeature reads
 *  it). The primary always stays: funding was decided on it. */
export function fundableTargets<T extends { provider: string; model: string }>(
  settings: AiSettings,
  targets: readonly T[],
  funding: Funding,
): T[] {
  const studentAllowed = settings.studentKeyProviders ?? [];
  const offered = new Set([...(settings.providers ?? []), ...studentAllowed]);
  return targets.filter((target, index) =>
    index === 0 ||
    (funding === "student" ? studentAllowed.includes(target.provider) : offered.has(target.provider)),
  );
}

/** USD as integer micro-dollars, the unit the daily counter stores: an integer
 *  keeps the D1 row exact and avoids a float that drifts across thousands of
 *  small additions. */
export function toMicroUsd(usd: number): number {
  return Math.max(0, Math.round(usd * 1_000_000));
}

export function fromMicroUsd(micro: number): number {
  return Math.round(micro) / 1_000_000;
}

/**
 * The Gemini REST endpoints this worker is willing to call upstream.
 *
 * `POST /v1/account/gemini/proxy` builds its target URL by interpolating the
 * caller's `endpoint` into `${gatewayBase}/models/${model}:${endpoint}`, so an
 * unchecked value lets a caller aim that fetch at any path on the gateway host
 * (with the user's own key attached). The list is the whole set the app uses:
 * `generateContent` for grading and one-shot asks, `streamGenerateContent` for
 * the assistant, `countTokens`, and `models` (the saved-key test lists
 * models; it used to fall through to a generateContent call). There is
 * no embedding caller, so `embedContent` is not on the list: an
 * endpoint nobody uses is surface nobody priced.
 */
export const GEMINI_ENDPOINTS = [
  "generateContent",
  "streamGenerateContent",
  "countTokens",
  "models",
  // The Decisions API is not a `models/{model}:verb` path: it is
  // `POST {base}/decisions` with the model named in the body. It is on this
  // list so the proxy has exactly one place that says which upstream shapes a
  // caller may reach, and the proxy builds the URL per endpoint rather than
  // pasting the string into a path.
  "decisions",
] as const;

/** True only for one of the endpoints above. Anything else — a path
 *  fragment, a query, an absolute URL, a prototype key — is refused. */
export function geminiEndpointAllowed(endpoint: unknown): endpoint is (typeof GEMINI_ENDPOINTS)[number] {
  return typeof endpoint === "string" && (GEMINI_ENDPOINTS as readonly string[]).includes(endpoint);
}

/** The text models the legacy Gemini proxy may name: the `geminiText`
 *  list in config/ai-models.json, mirrored like the catalog above (the
 *  worker cannot import the app config). The proxy used to forward any
 *  regex-shaped model name on the student's stored key, so the key
 *  could be aimed at a premium/image/video model no feature priced and
 *  no screen offered. A model the app offers is the whole allowlist. */
export const LEGACY_GEMINI_MODELS: readonly string[] = [
  "gemini-4-hydrogen",
  "gemini-4-argon",
  "gemini-4-carbon",
  "gemini-4-neon",
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.5-flash",
  "gemini-3.1-flash-lite",
  "gemini-3.1-pro-preview",
  "gemini-3-flash-preview",
  "gemma-4-26b-a4b-it",
  "gemma-4-31b-it",
  "gemini-2.5-flash-lite",
];

/* ── Decisions grading shape ─────────────────────────────────────────────
 * The student grading request is exactly what decision-grade.ts builds:
 * one shared `input` and a map of `noul` questions (one per rubric
 * criterion) plus one `score`. Anything else — a `choice` question, an
 * extra top-level field, a megabyte of input, hundreds of questions —
 * is a caller spending the instance's (or their own) key on a shape no
 * screen asked for, priced by an estimator that only saw its length.
 * The qbank analysis run builds `choice` questions server-side and
 * calls Google directly on the admin's key; it never passes here. */
export const DECISIONS_INPUT_MAX_CHARS = 60_000;
export const DECISIONS_QUESTIONS_MAX = 64;
const DECISIONS_INSTRUCTIONS_MAX_CHARS = 4_000;
const DECISIONS_CRITERIA_MAX = 16;
const DECISIONS_CRITERION_MAX_CHARS = 2_000;

export type DecisionsBodyVerdict =
  | { ok: true; body: { input: string; questions: Record<string, unknown> } }
  | { ok: false; error: string };

export function validateDecisionsBody(raw: unknown): DecisionsBodyVerdict {
  const bad = (error: string): DecisionsBodyVerdict => ({ ok: false, error });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("Decisions body must be an object");
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    // `model` is tolerated and dropped: the client names it, the admin's
    // configured model is pinned server-side either way.
    if (key !== "input" && key !== "questions" && key !== "model") {
      return bad(`Decisions body may not carry "${key}"`);
    }
  }
  if (typeof body.input !== "string" || !body.input.trim()) return bad("Decisions input is required");
  if (body.input.length > DECISIONS_INPUT_MAX_CHARS) return bad("Decisions input is too large");
  const questions = body.questions;
  if (!questions || typeof questions !== "object" || Array.isArray(questions)) {
    return bad("Decisions questions are required");
  }
  const entries = Object.entries(questions as Record<string, unknown>);
  if (!entries.length) return bad("Decisions questions are required");
  if (entries.length > DECISIONS_QUESTIONS_MAX) return bad("Too many Decisions questions");
  let scoreCount = 0;
  for (const [name, value] of entries) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) return bad("Decisions question name is invalid");
    if (!value || typeof value !== "object" || Array.isArray(value)) return bad("Decisions question must be an object");
    const question = value as Record<string, unknown>;
    for (const key of Object.keys(question)) {
      if (key !== "type" && key !== "instructions" && key !== "criteria") {
        return bad(`Decisions question may not carry "${key}"`);
      }
    }
    if (question.type !== "noul" && question.type !== "score") {
      return bad("Decisions questions must be noul or score");
    }
    if (question.type === "score") scoreCount += 1;
    if (question.instructions !== undefined &&
        (typeof question.instructions !== "string" || question.instructions.length > DECISIONS_INSTRUCTIONS_MAX_CHARS)) {
      return bad("Decisions instructions are too large");
    }
    const criteria = question.criteria;
    if (criteria === undefined) continue;
    if (question.type === "score") {
      if (!Array.isArray(criteria) || !criteria.length || criteria.length > DECISIONS_CRITERIA_MAX ||
          criteria.some((c) => typeof c !== "string" || c.length > DECISIONS_CRITERION_MAX_CHARS)) {
        return bad("Decisions score criteria are invalid");
      }
    } else {
      if (!criteria || typeof criteria !== "object" || Array.isArray(criteria)) {
        return bad("Decisions noul criteria are invalid");
      }
      for (const [key, text] of Object.entries(criteria as Record<string, unknown>)) {
        if (key !== "true_description" && key !== "false_description") {
          return bad(`Decisions noul criteria may not carry "${key}"`);
        }
        if (typeof text !== "string" || text.length > DECISIONS_CRITERION_MAX_CHARS) {
          return bad("Decisions noul criteria are invalid");
        }
      }
    }
  }
  if (scoreCount > 1) return bad("Decisions takes at most one score question");
  return { ok: true, body: { input: body.input, questions: questions as Record<string, unknown> } };
}

/* ── Saving the config: refuse what cannot run ─────────────────────────── */

/** Validate the `ai` section of an instance config document before it is
 *  stored. `readAiSettings` stays tolerant (a config stored before this check
 *  existed must still load), but a save is the moment an admin can be told:
 *  a model id that is not in the catalog, a chat model chosen for Decisions
 *  grading (or a decision model for chat), a fallback chain naming unknown or
 *  wrong-kind models, an unknown provider, an unknown feature name. Every one
 *  of those used to save cleanly and fail at call time, in front of a student.
 *
 *  Only fields that are present are checked: the section is partial by design
 *  (an absent feature takes its default), so `{}` and a section that only
 *  sets caps are both valid. What is deliberately NOT checked: that a
 *  feature's provider appears in `providers`. The admin screen lets those two
 *  be set independently (a provider open only to student keys is a real
 *  configuration), so refusing the combination would break saves that work
 *  today; the funding rules report such a feature's source instead. */
export function validateAiConfig(raw: unknown): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, errors: ["ai must be an object"] };
  const ai = raw as Record<string, unknown>;

  // Numeric fields refuse present-but-invalid for the same reason money
  // does below: readAiSettings swaps garbage, a fraction or an out-of-range
  // value for a default/clamp, so the saved number and the enforced number
  // would disagree while the save answered ok.
  const intField = (where: string, value: unknown, min: number, max?: number): void => {
    if (value === undefined) return;
    if (
      typeof value !== "number" || !Number.isSafeInteger(value) || value < min ||
      (max !== undefined && value > max)
    ) {
      errors.push(
        max === undefined
          ? `${where} must be a whole number of at least ${min}`
          : `${where} must be a whole number between ${min} and ${max}`,
      );
    }
  };
  const allowanceField = (where: string, value: unknown): void => {
    if (value === undefined) return;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      errors.push(`${where} must be an object`);
      return;
    }
    const allowance = value as Record<string, unknown>;
    intField(`${where}.tokensPerDay`, allowance.tokensPerDay, 0);
    if (
      allowance.usdPerDay !== undefined &&
      (typeof allowance.usdPerDay !== "number" || !Number.isFinite(allowance.usdPerDay) || allowance.usdPerDay < 0)
    ) {
      errors.push(`${where}.usdPerDay must be a number of dollars`);
    }
  };

  const providerList = (field: string, value: unknown): void => {
    if (value === undefined) return;
    if (!Array.isArray(value)) {
      errors.push(`ai.${field} must be a list of provider ids`);
      return;
    }
    // An empty list reads back as the default list, so "no providers" (or
    // "no student keys") silently re-enabled google / every student-key
    // provider. Naming none is not a spelling this config has.
    if (value.length === 0) {
      errors.push(`ai.${field} must name at least one provider (an empty list reads as the default)`);
      return;
    }
    const seen = new Set<string>();
    for (const entry of value) {
      if (typeof entry !== "string" || !knownProviders.includes(entry)) {
        errors.push(`ai.${field}: unknown provider ${JSON.stringify(entry)} (known: ${knownProviders.join(", ")})`);
      } else if (seen.has(entry)) {
        errors.push(`ai.${field}: provider ${entry} is listed twice`);
      }
      if (typeof entry === "string") seen.add(entry);
    }
  };
  // Custom providers are validated first: the provider lists and the
  // feature models below may name them, so the known set has to include
  // every custom id and model that is itself valid.
  const customProviders = readCustomProviders(ai.customProviders);
  if (ai.customProviders !== undefined) {
    if (!Array.isArray(ai.customProviders)) {
      errors.push("ai.customProviders must be a list of providers");
    } else {
      if (ai.customProviders.length > MAX_CUSTOM_PROVIDERS) {
        errors.push(`ai.customProviders: at most ${MAX_CUSTOM_PROVIDERS} custom providers`);
      }
      const seenIds = new Set<string>();
      for (const entry of ai.customProviders) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          errors.push("ai.customProviders: each provider must be an object");
          continue;
        }
        const row = entry as Record<string, unknown>;
        const id = typeof row.id === "string" ? row.id.trim() : "";
        if (!CUSTOM_PROVIDER_ID.test(id)) {
          errors.push(`ai.customProviders: provider id ${JSON.stringify(row.id)} must be a lowercase slug`);
          continue;
        }
        if (AI_PROVIDERS.includes(id)) {
          errors.push(`ai.customProviders: "${id}" is a built-in provider and cannot be redefined`);
        }
        if (seenIds.has(id)) errors.push(`ai.customProviders: provider "${id}" is listed twice`);
        seenIds.add(id);
        const baseUrl = typeof row.baseUrl === "string" ? row.baseUrl.trim() : "";
        if (!baseUrl || !validGatewayBaseUrl(baseUrl).ok) {
          errors.push(`ai.customProviders.${id}.baseUrl must be a public https URL without credentials`);
        }
        if (row.models !== undefined && !Array.isArray(row.models)) {
          errors.push(`ai.customProviders.${id}.models must be a list`);
          continue;
        }
        const models = Array.isArray(row.models) ? row.models : [];
        if (models.length > MAX_CUSTOM_MODELS_PER_PROVIDER) {
          errors.push(`ai.customProviders.${id}.models: at most ${MAX_CUSTOM_MODELS_PER_PROVIDER} models`);
        }
        const seenModels = new Set<string>();
        for (const rawModel of models) {
          if (!rawModel || typeof rawModel !== "object" || Array.isArray(rawModel)) {
            errors.push(`ai.customProviders.${id}.models: each model must be an object`);
            continue;
          }
          const modelRow = rawModel as Record<string, unknown>;
          const model = typeof modelRow.model === "string" ? modelRow.model.trim() : "";
          if (!model || model.length > 200 || /\s/.test(model)) {
            errors.push(`ai.customProviders.${id}.models: a model id is required, without spaces`);
            continue;
          }
          if (seenModels.has(model)) {
            errors.push(`ai.customProviders.${id}.models: "${model}" is listed twice`);
          }
          seenModels.add(model);
          for (const field of ["priceIn", "priceOut", "priceCachedIn"] as const) {
            const value = modelRow[field];
            if (value === undefined && field === "priceCachedIn") continue;
            if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 10_000) {
              errors.push(`ai.customProviders.${id}.models.${model}.${field} must be a price per 1M tokens between 0 and 10000`);
            }
          }
        }
      }
    }
  }
  const knownProviders = [...AI_PROVIDERS, ...customProviders.map((provider) => provider.id)];

  providerList("providers", ai.providers);
  providerList("studentKeyProviders", ai.studentKeyProviders);

  const modelFor = (where: string, kind: AiModelKind, value: unknown): string | null => {
    if (typeof value !== "string" || !value.trim()) {
      errors.push(`${where} must be a model id like "google/gemini-3.5-flash-lite"`);
      return null;
    }
    const id = value.trim();
    const entry = catalogModel(id) ?? customCatalogModel(customProviders, id);
    if (!entry) {
      const known = [
        ...AI_MODEL_CATALOG.filter((m) => m.kind === kind).map((m) => m.id),
        ...(kind === "chat" ? customProviders.flatMap((provider) => provider.models.map((m) => m.id)) : []),
      ].join(", ");
      errors.push(`${where}: unknown model "${id}" (known ${kind} models: ${known})`);
      return null;
    }
    if (entry.kind !== kind) {
      errors.push(
        kind === "decision"
          ? `${where}: "${id}" is a chat model and cannot grade on the Decisions API; pick a decision model`
          : `${where}: "${id}" is a decision model and cannot chat; pick a chat model`,
      );
      return null;
    }
    return id;
  };

  if (ai.features !== undefined) {
    if (!ai.features || typeof ai.features !== "object" || Array.isArray(ai.features)) {
      errors.push("ai.features must be an object keyed by feature name");
    } else {
      for (const [name, rawFeature] of Object.entries(ai.features as Record<string, unknown>)) {
        if (!(AI_FEATURES as readonly string[]).includes(name)) {
          errors.push(`ai.features.${name}: unknown feature (known: ${AI_FEATURES.join(", ")})`);
          continue;
        }
        if (!rawFeature || typeof rawFeature !== "object" || Array.isArray(rawFeature)) {
          errors.push(`ai.features.${name} must be an object`);
          continue;
        }
        const feature = rawFeature as Record<string, unknown>;
        const kind = FEATURE_KIND[name as AiFeature];
        const primary = feature.model === undefined ? null : modelFor(`ai.features.${name}.model`, kind, feature.model);
        if (feature.fallback !== undefined) {
          if (!Array.isArray(feature.fallback)) {
            errors.push(`ai.features.${name}.fallback must be a list of model ids`);
          } else {
            if (feature.fallback.length > 4) {
              errors.push(`ai.features.${name}.fallback: at most 4 fallback models`);
            }
            const seen = new Set<string>(primary ? [primary] : []);
            feature.fallback.forEach((entry, index) => {
              const id = modelFor(`ai.features.${name}.fallback[${index}]`, kind, entry);
              if (!id) return;
              if (seen.has(id)) {
                errors.push(`ai.features.${name}.fallback: "${id}" repeats the primary model or an earlier fallback`);
              }
              seen.add(id);
            });
          }
        }
        if (feature.enabled !== undefined && typeof feature.enabled !== "boolean") {
          errors.push(`ai.features.${name}.enabled must be true or false`);
        }
        if (
          feature.temperature !== undefined &&
          (typeof feature.temperature !== "number" || !Number.isFinite(feature.temperature) || feature.temperature < 0)
        ) {
          errors.push(`ai.features.${name}.temperature must be a number of at least 0`);
        }
        // A chat feature's 0 would reserve zero output while the AI
        // worker's clamp bills its fallback; decisions alone may be 0.
        intField(`ai.features.${name}.maxTokens`, feature.maxTokens, kind === "decision" ? 0 : 1);
        // The reader trims and clips the prompt at 4,000 chars, so a longer
        // one saved cleanly and ran truncated; a non-string ran the built-in.
        if (
          feature.prompt !== undefined &&
          (typeof feature.prompt !== "string" || feature.prompt.trim().length > 4_000)
        ) {
          errors.push(`ai.features.${name}.prompt must be a string of at most 4000 characters`);
        }
        if (feature.cache !== undefined && typeof feature.cache !== "boolean") {
          errors.push(`ai.features.${name}.cache must be true or false`);
        }
        intField(`ai.features.${name}.cacheTtlSec`, feature.cacheTtlSec, 1);
        allowanceField(`ai.features.${name}.allowance`, feature.allowance);
      }
    }
  }

  if (ai.voice !== undefined) {
    if (!ai.voice || typeof ai.voice !== "object" || Array.isArray(ai.voice)) {
      errors.push("ai.voice must be an object");
    } else {
      const voice = ai.voice as Record<string, unknown>;
      if (voice.model !== undefined) {
        const id = typeof voice.model === "string" ? voice.model.trim() : "";
        if (!AI_VOICE_MODELS.some((entry) => entry.id === id)) {
          errors.push(
            `ai.voice.model: unknown voice model ${JSON.stringify(voice.model)} (known: ${AI_VOICE_MODELS.map((m) => m.id).join(", ")})`,
          );
        }
      }
      if (voice.enabled !== undefined && typeof voice.enabled !== "boolean") {
        errors.push("ai.voice.enabled must be true or false");
      }
      // Voice ceilings/price were unchecked here while caps below were not:
      // maxSeconds clamped/floored, minutes 0/garbage read as the 60-minute
      // default, a 0 dollar cap read as the $1/$10 default (unlike ai.caps,
      // where 0 is documented no-cap), and price 0 read as 23,000 micros —
      // the panel cleared the price box to 0 and the instance still billed
      // at the default rate. Null stays "no cap" for the money/minute caps.
      intField("ai.voice.maxSecondsPerSession", voice.maxSecondsPerSession, MIN_VOICE_SECONDS, MAX_VOICE_SECONDS);
      if (voice.minutesPerDayPerStudent !== null) {
        intField("ai.voice.minutesPerDayPerStudent", voice.minutesPerDayPerStudent, 1);
      }
      for (const field of ["usdPerDayPerStudent", "usdPerDay"] as const) {
        const value = voice[field];
        if (value === undefined || value === null || value === "") continue;
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
          errors.push(`ai.voice.${field} must be a number of dollars above 0, or empty for no cap`);
        }
      }
      intField("ai.voice.priceMicrosPerMin", voice.priceMicrosPerMin, 1);
    }
  }

  // Money fields: a negative cap or allowance is never what an admin meant,
  // and readAiSettings would silently swap it for a default, so the saved
  // number and the enforced number would disagree. Null/empty stays "no cap".
  const moneyField = (where: string, value: unknown): void => {
    if (value === undefined || value === null || value === "") return;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      errors.push(`${where} must be a number of dollars, or empty for no cap`);
    }
  };
  if (ai.caps !== undefined) {
    if (!ai.caps || typeof ai.caps !== "object" || Array.isArray(ai.caps)) {
      errors.push("ai.caps must be an object");
    } else {
      const caps = ai.caps as Record<string, unknown>;
      moneyField("ai.caps.instanceUsdPerDay", caps.instanceUsdPerDay);
      moneyField("ai.caps.instanceUsdPerMonth", caps.instanceUsdPerMonth);
      moneyField("ai.caps.studentUsdPerDay", caps.studentUsdPerDay);
    }
  }
  allowanceField("ai.defaultAllowance", ai.defaultAllowance);

  if (ai.gateway !== undefined && ai.gateway !== null) {
    const gateway = ai.gateway as Record<string, unknown>;
    if (
      typeof ai.gateway !== "object" ||
      Array.isArray(ai.gateway) ||
      typeof gateway.accountId !== "string" || !gateway.accountId.trim() ||
      typeof gateway.id !== "string" || !gateway.id.trim()
    ) {
      errors.push("ai.gateway must be null or { accountId, id }");
    }
  }

  // At least 1: zero refused every own-key call rather than meaning
  // "no own keys" (that is studentKeyProviders), so it is refused here
  // instead of saved and silently enforced as a total block.
  intField("ai.studentKeyRateLimitPerMin", ai.studentKeyRateLimitPerMin, 1);
  if (ai.logPayloads !== undefined && typeof ai.logPayloads !== "boolean") {
    errors.push("ai.logPayloads must be true or false");
  }

  return errors.length ? { ok: false, errors } : { ok: true };
}

/* ── The effective model and who pays, per feature ─────────────────────── */

/** Where a feature's next call would be funded from, in the owner's order:
 *  the student's own key first, then the instance's. `legacy_student_key` is
 *  the pre-gateway Gemini column, which can only fund a Google model. */
export type FundingSource = "student_key" | "legacy_student_key" | "instance_key" | "none";

export interface EffectiveFeature {
  feature: string;
  kind: AiModelKind | "voice";
  enabled: boolean;
  /** The model the admin configured (or the default), `provider/model`. */
  model: string;
  provider: string;
  fallback: string[];
  /** Who pays for this caller right now, or `off` when no key can. */
  funding: FundingDecision;
  source: FundingSource;
  /** Whether a student key exists that this feature could spend (gateway key
   *  for the provider, or the legacy column for a Google model). */
  hasStudentKey: boolean;
  hasInstanceKey: boolean;
}

/** One feature's effective funding. The single implementation chat, voice,
 *  Decisions grading and the status endpoints all read, so the source an
 *  admin or student is shown is the source the next call actually uses.
 *
 *  A student key only counts when the admin allows student keys for that
 *  provider (`studentKeyProviders`): removing a provider there is how an
 *  admin stops students spending their own keys on it, and the legacy column
 *  is gated the same way so the two student-key stores cannot disagree. A
 *  provider in neither `studentKeyProviders` nor `providers` is off however
 *  many keys exist - that is the admin saying this instance does not offer
 *  that provider at all. */
export function effectiveFeature(input: {
  settings: AiSettings;
  feature: string;
  kind: AiModelKind | "voice";
  enabled: boolean;
  model: string;
  fallback?: string[];
  studentProviders?: readonly string[];
  instanceProviders?: readonly string[];
  hasLegacyGeminiKey?: boolean;
}): EffectiveFeature {
  const provider = (input.model.split("/")[0] || "").trim();
  const studentAllowed = (input.settings.studentKeyProviders ?? []).includes(provider);
  const gatewayStudentKey = studentAllowed && (input.studentProviders ?? []).includes(provider);
  const legacyStudentKey = studentAllowed && provider === "google" && input.hasLegacyGeminiKey === true;
  const hasStudentKey = gatewayStudentKey || legacyStudentKey;
  const hasInstanceKey = (input.instanceProviders ?? []).includes(provider);
  const providerOffered = studentAllowed || (input.settings.providers ?? []).includes(provider);
  const funding: FundingDecision = !input.enabled || !providerOffered
    ? "off"
    : hasStudentKey
      ? "student"
      : hasInstanceKey
        ? "instance"
        : "off";
  return {
    feature: input.feature,
    kind: input.kind,
    enabled: input.enabled,
    model: input.model,
    provider,
    fallback: input.fallback ?? [],
    funding,
    source:
      funding === "student"
        ? // The legacy column is spent before a gateway key when both exist:
          // it is the account the student set up first, and grading/voice
          // have always billed it.
          legacyStudentKey
          ? "legacy_student_key"
          : "student_key"
        : funding === "instance"
          ? "instance_key"
          : "none",
    hasStudentKey,
    hasInstanceKey,
  };
}

/** Every feature's effective model and funding source, voice included, for
 *  one caller. With no student providers (the admin status view) `funding`
 *  reads as what the instance itself can fund and `hasStudentKey` is false,
 *  which is the honest admin-side picture: a student key may still win for a
 *  given student, and the student endpoint says so per student. */
export function effectiveFeatures(
  settings: AiSettings,
  keys: {
    studentProviders?: readonly string[];
    instanceProviders?: readonly string[];
    hasLegacyGeminiKey?: boolean;
    /** The student-facing view: the admin assistant is not a student
     *  feature, so its model/funding never reaches a student's screen
     *  (and the chat route refuses the name outright). */
    studentView?: boolean;
  } = {},
): EffectiveFeature[] {
  const studentProviders = keys.studentProviders ?? [];
  const instanceProviders = keys.instanceProviders ?? [];
  const names = keys.studentView ? AI_FEATURES.filter((name) => name !== "admin") : AI_FEATURES;
  const out: EffectiveFeature[] = names.map((name) => {
    const feature = settings.features?.[name] ?? DEFAULT_FEATURES[name];
    return effectiveFeature({
      settings,
      feature: name,
      kind: FEATURE_KIND[name],
      enabled: feature.enabled !== false,
      model: feature.model ?? DEFAULT_FEATURES[name].model ?? "",
      fallback: feature.fallback ?? [],
      studentProviders,
      instanceProviders,
      hasLegacyGeminiKey: keys.hasLegacyGeminiKey,
    });
  });
  const voice = settings.voice ?? DEFAULT_VOICE;
  out.push(
    effectiveFeature({
      settings,
      feature: "voice",
      kind: "voice",
      enabled: voice.enabled,
      model: voice.model,
      studentProviders,
      instanceProviders,
      hasLegacyGeminiKey: keys.hasLegacyGeminiKey,
    }),
  );
  return out;
}
