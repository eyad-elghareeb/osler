// The funding and quota rules, as pure functions.
//
// These decide three things and nothing else: who pays for a call, what the
// ceiling is when the instance pays, and whether the answer may be cached.
// Keeping them pure is what lets the acceptance tests below prove the rules
// without a database, a network or a provider.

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

export interface AiSettings {
  gateway?: { accountId?: string; id?: string } | null;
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
export const AI_FEATURES = ["tutor", "explain", "grade", "osce", "admin"] as const;
export type AiFeature = (typeof AI_FEATURES)[number];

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
      maxTokens: Math.floor(num(override.maxTokens, base.maxTokens ?? 1_024)),
      prompt: typeof override.prompt === "string" && override.prompt.trim()
        ? override.prompt.trim().slice(0, 4_000)
        : base.prompt,
      cache: typeof override.cache === "boolean" ? override.cache : base.cache,
      cacheTtlSec: typeof override.cacheTtlSec === "number" && override.cacheTtlSec > 0
        ? Math.floor(override.cacheTtlSec)
        : base.cacheTtlSec,
      allowance: allowanceRaw
        ? {
            tokensPerDay: num(allowanceRaw.tokensPerDay, DEFAULT_ALLOWANCE.tokensPerDay),
            usdPerDay: num(allowanceRaw.usdPerDay, DEFAULT_ALLOWANCE.usdPerDay),
          }
        : base.allowance,
    };
  }
  const defaultAllowanceRaw = source.defaultAllowance && typeof source.defaultAllowance === "object"
    ? (source.defaultAllowance as Record<string, unknown>)
    : null;
  return {
    gateway: gateway && typeof gateway.accountId === "string" && typeof gateway.id === "string"
      ? { accountId: gateway.accountId.trim(), id: gateway.id.trim() }
      : null,
    providers: stringList(source.providers) ?? ["google"],
    studentKeyProviders: stringList(source.studentKeyProviders) ?? ["deepseek", "openai", "google", "workers-ai"],
    studentKeyRateLimitPerMin: Math.floor(num(source.studentKeyRateLimitPerMin, DEFAULT_STUDENT_KEY_RATE_LIMIT)),
    logPayloads: source.logPayloads === true,
    defaultAllowance: defaultAllowanceRaw
      ? {
          tokensPerDay: num(defaultAllowanceRaw.tokensPerDay, DEFAULT_ALLOWANCE.tokensPerDay),
          usdPerDay: num(defaultAllowanceRaw.usdPerDay, DEFAULT_ALLOWANCE.usdPerDay),
        }
      : DEFAULT_ALLOWANCE,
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
 * moving the text into a part does not dodge it. It is an estimate for a
 * pre-flight refusal only; the ledger still records the provider's real
 * usage, and parallel calls can still each pass against the same
 * remaining allowance (the per-minute bucket bounds that burst).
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
 * the assistant, and the two token/embedding calls an instance may enable.
 */
export const GEMINI_ENDPOINTS = [
  "generateContent",
  "streamGenerateContent",
  "countTokens",
  "embedContent",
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
