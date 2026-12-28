// The model catalog: one row per model the app is allowed to ask for, with the
// prices needed to count a call's cost.
//
// Prices are USD per 1,000,000 tokens and were read from each provider's own
// pricing page on 15 Dec 2026 (DeepSeek, OpenAI, Google, Workers AI). They are
// an estimate used for quota and reporting, never a bill: the provider is the
// only authority on what a token costs. A model missing from this table cannot
// be called, which is the point — an unknown id must not silently run at an
// unknown price.

import type { Usage } from "./contract.ts";
import { validGatewayBaseUrl } from "../../worker/src/webhook-url.ts";

export type ProviderId = "deepseek" | "openai" | "google" | "workers-ai";

/** What a model can be asked to do. A decision model returns calibrated
 *  probabilities from its own endpoint and cannot chat; a chat model cannot
 *  answer a decisions request. The kind is what stops either being selected
 *  for the other's job. */
export type ModelKind = "chat" | "decision";

export interface ModelEntry {
  /** `provider/model`, the id the config and the client both use. */
  id: string;
  /** A built-in id, or a custom provider's slug. */
  provider: string;
  /** Custom OpenAI-compatible base; the call goes there directly and
   *  never through the gateway compat endpoint, which does not know
   *  this provider. Absent for built-ins. */
  customBaseUrl?: string;
  /** Absent means chat: every row that predates decision models is one. */
  kind?: ModelKind;
  /** The provider's own model name. */
  model: string;
  label: string;
  /** Tokens per 1M. */
  priceIn: number;
  priceOut: number;
  /** Cached-input rate where the provider publishes one. */
  priceCachedIn?: number;
  contextTokens: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  /** Native Gemini models speak Google's own request shape, not chat/completions. */
  native?: "gemini";
  /** Time-of-day pricing. DeepSeek charges double in its peak windows, and a
   *  cap that priced every call at the off-peak rate would let an instance
   *  spend twice what it thinks it is spending. */
  peak?: {
    /** UTC hours the peak rate applies, as [startHour, endHour) pairs. */
    windows: Array<[number, number]>;
    /** Peak applies Monday to Friday only. */
    weekdaysOnly: boolean;
    multiplier: number;
  };
}

// NOTE, 15 Dec 2026: the DeepSeek path is code-complete and has never made a
// real call. There is no DeepSeek key on this instance yet. The recorded-stream
// test proves the request shape, the headers and the usage parsing; it cannot
// prove that DeepSeek accepts the key, the model id or the streaming options.
// The first live call is scripts/smoke-deepseek.mjs, run by hand with a key.
export const MODEL_CATALOG: readonly ModelEntry[] = [
  {
    id: "deepseek/deepseek-flash",
    provider: "deepseek",
    model: "deepseek-flash",
    label: "DeepSeek Flash",
    // Off-peak rates from DeepSeek's pricing page, read 15 Dec 2026. Peak
    // windows are double and are applied by estimateCostUsd, not ignored.
    // The model name is `deepseek-flash` (served by DeepSeek-V4.1-Flash-1214);
    // this row has never made a live call - see the note on the provider.
    priceIn: 0.15,
    priceOut: 0.6,
    priceCachedIn: 0.003,
    contextTokens: 1_000_000,
    maxOutputTokens: 384_000,
    supportsVision: true,
    peak: { windows: [[1, 4], [6, 10]], weekdaysOnly: true, multiplier: 2 },
  },
  {
    id: "deepseek/deepseek-v4-pro",
    provider: "deepseek",
    model: "deepseek-v4-pro",
    label: "DeepSeek V4 Pro",
    priceIn: 0.66,
    priceOut: 1.98,
    priceCachedIn: 0.022,
    contextTokens: 1_000_000,
    maxOutputTokens: 384_000,
    supportsVision: false,
    peak: { windows: [[1, 4], [6, 10]], weekdaysOnly: true, multiplier: 2 },
  },
  {
    id: "openai/gpt-6-luna",
    provider: "openai",
    model: "gpt-6-luna",
    label: "GPT-6 Luna",
    priceIn: 0.1,
    priceOut: 0.5,
    priceCachedIn: 0.01,
    contextTokens: 400_000,
    maxOutputTokens: 128_000,
    supportsVision: true,
  },
  {
    id: "google/gemini-3.5-flash-lite",
    provider: "google",
    model: "gemini-3.5-flash-lite",
    label: "Gemini 3.5 Flash-Lite",
    priceIn: 0.3,
    priceOut: 2.5,
    priceCachedIn: 0.03,
    contextTokens: 1_000_000,
    maxOutputTokens: 65_536,
    supportsVision: true,
    native: "gemini",
  },
  {
    // Written-answer grading. Not a chat model: it is only reachable through
    // POST /v1beta/decisions (model named in the body), returns probabilities
    // with zero output tokens, and is Preview - so a fallback stays wired.
    // Price read from Google's Decisions pricing, Dec 2026: $0.10 per 1M
    // input tokens, no output tokens to price.
    id: "google/gemini-decision-2",
    provider: "google",
    kind: "decision",
    model: "gemini-decision-2",
    label: "Gemini Decision 2 (written grading)",
    priceIn: 0.1,
    priceOut: 0,
    contextTokens: 262_144,
    maxOutputTokens: 0,
    supportsVision: false,
    native: "gemini",
  },
  {
    id: "workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214",
    provider: "workers-ai",
    model: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
    label: "DeepSeek V4.1 Flash (Workers AI)",
    priceIn: 0.3,
    priceOut: 1.2,
    priceCachedIn: 0.006,
    contextTokens: 1_000_000,
    maxOutputTokens: 384_000,
    supportsVision: false,
  },
];

/** A custom provider's model as a catalog entry, or null when the shape
 *  cannot be trusted: the main worker sends these rows with the call, and
 *  this seam - the one that sends a payer's key to the base URL - vets
 *  them itself rather than trusting the caller. Prices are the admin's
 *  discovered numbers, clamped to the same range config validation uses. */
export function customModelEntry(input: {
  id: string;
  baseUrl: string;
  model: {
    model: string;
    label?: string;
    priceIn: number;
    priceOut: number;
    priceCachedIn?: number;
    contextTokens?: number;
    maxOutputTokens?: number;
  };
}): ModelEntry | null {
  const provider = typeof input?.id === "string" ? input.id.trim() : "";
  const baseUrl = typeof input?.baseUrl === "string" ? input.baseUrl.trim().replace(/\/+$/, "") : "";
  const model = typeof input?.model?.model === "string" ? input.model.model.trim() : "";
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(provider) || isSupportedProvider(provider)) return null;
  if (!baseUrl || !validGatewayBaseUrl(baseUrl).ok) return null;
  if (!model || model.length > 200 || /\s/.test(model)) return null;
  const price = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 10_000 ? value : null;
  const priceIn = price(input.model.priceIn);
  const priceOut = price(input.model.priceOut);
  if (priceIn === null || priceOut === null) return null;
  const priceCachedIn = price(input.model.priceCachedIn);
  return {
    id: `${provider}/${model}`,
    provider,
    customBaseUrl: baseUrl,
    model,
    label: typeof input.model.label === "string" && input.model.label.trim() ? input.model.label.trim().slice(0, 120) : model,
    priceIn,
    priceOut,
    ...(priceCachedIn !== null ? { priceCachedIn } : {}),
    contextTokens:
      typeof input.model.contextTokens === "number" && input.model.contextTokens > 0
        ? Math.floor(input.model.contextTokens)
        : 128_000,
    maxOutputTokens:
      typeof input.model.maxOutputTokens === "number" && input.model.maxOutputTokens > 0
        ? Math.floor(input.model.maxOutputTokens)
        : 8_192,
    supportsVision: false,
  };
}

export function findModel(id: string): ModelEntry | null {
  return MODEL_CATALOG.find((entry) => entry.id === id) ?? null;
}

export function modelKind(entry: ModelEntry): ModelKind {
  return entry.kind ?? "chat";
}

/** The catalog rows a feature of this kind may select. */
export function modelsOfKind(kind: ModelKind): ModelEntry[] {
  return MODEL_CATALOG.filter((entry) => modelKind(entry) === kind);
}


/** Providers this worker can actually reach. Anthropic is deliberately absent:
 *  its Messages shape is a second request format, not a config row, and phase 1
 *  ships one real provider (DeepSeek) plus the shapes the app already speaks. */
export const SUPPORTED_PROVIDERS: readonly ProviderId[] = ["deepseek", "openai", "google", "workers-ai"];

export function isSupportedProvider(provider: string): provider is ProviderId {
  return (SUPPORTED_PROVIDERS as readonly string[]).includes(provider);
}

/** Whether a moment falls in a model's peak-pricing window. DeepSeek's are
 *  01:00-04:00 and 06:00-10:00 UTC, Monday to Friday. */
export function isPeak(entry: ModelEntry, at: Date): boolean {
  const peak = entry.peak;
  if (!peak) return false;
  const day = at.getUTCDay();
  if (peak.weekdaysOnly && (day === 0 || day === 6)) return false;
  const hour = at.getUTCHours();
  return peak.windows.some(([start, end]) => hour >= start && hour < end);
}

/** USD for one call, rounded to 1e-9 so a single call is never free by
 *  rounding. Cached input is billed at its own rate when the model has one,
 *  and a peak window doubles the whole call: the caps are only honest if the
 *  price they are counted at is the price the provider will charge. */
export function estimateCostUsd(entry: ModelEntry, usage: Usage, at: Date = new Date()): number {
  const fresh = Math.max(0, usage.input - usage.cachedInput);
  const cachedRate = entry.priceCachedIn ?? entry.priceIn;
  const base =
    (fresh / 1_000_000) * entry.priceIn +
    (usage.cachedInput / 1_000_000) * cachedRate +
    (usage.output / 1_000_000) * entry.priceOut;
  const multiplier = isPeak(entry, at) ? (entry.peak?.multiplier ?? 1) : 1;
  return Math.round(base * multiplier * 1e9) / 1e9;
}

/** The most any single answer may generate, whatever the model could produce.
 *  A tutor reply or an OSCE turn longer than this is a bug, and 384K tokens of
 *  output is a bill nobody meant to approve. */
export const HARD_MAX_OUTPUT_TOKENS = 8_192;

/** Clamp a requested output cap to what the model can produce and to what this
 *  app is willing to pay for, so neither a config typo nor a model's maximum
 *  can run away. */
export function clampMaxTokens(entry: ModelEntry, requested: unknown): number {
  const ceiling = Math.min(HARD_MAX_OUTPUT_TOKENS, Math.max(1, entry.maxOutputTokens));
  const fallback = Math.min(2_048, ceiling);
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) return fallback;
  return Math.min(Math.floor(requested), ceiling);
}
