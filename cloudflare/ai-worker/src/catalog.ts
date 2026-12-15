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

export type ProviderId = "deepseek" | "openai" | "google" | "workers-ai";

export interface ModelEntry {
  /** `provider/model`, the id the config and the client both use. */
  id: string;
  provider: ProviderId;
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
}

export const MODEL_CATALOG: readonly ModelEntry[] = [
  {
    id: "deepseek/deepseek-flash",
    provider: "deepseek",
    model: "deepseek-flash",
    label: "DeepSeek Flash",
    // Off-peak rates. Peak (01:00-04:00 and 06:00-10:00 UTC, Mon-Fri) is double.
    priceIn: 0.15,
    priceOut: 0.6,
    priceCachedIn: 0.003,
    contextTokens: 1_000_000,
    maxOutputTokens: 384_000,
    supportsVision: true,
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

export function findModel(id: string): ModelEntry | null {
  return MODEL_CATALOG.find((entry) => entry.id === id) ?? null;
}

export function modelsForProvider(provider: string): ModelEntry[] {
  return MODEL_CATALOG.filter((entry) => entry.provider === provider);
}

/** Providers this worker can actually reach. Anthropic is deliberately absent:
 *  its Messages shape is a second request format, not a config row, and phase 1
 *  ships one real provider (DeepSeek) plus the shapes the app already speaks. */
export const SUPPORTED_PROVIDERS: readonly ProviderId[] = ["deepseek", "openai", "google", "workers-ai"];

export function isSupportedProvider(provider: string): provider is ProviderId {
  return (SUPPORTED_PROVIDERS as readonly string[]).includes(provider);
}

/** USD for one call, rounded to 1e-9 so a single call is never free by
 *  rounding. Cached input is billed at its own rate when the model has one. */
export function estimateCostUsd(entry: ModelEntry, usage: Usage): number {
  const fresh = Math.max(0, usage.input - usage.cachedInput);
  const cachedRate = entry.priceCachedIn ?? entry.priceIn;
  const cost =
    (fresh / 1_000_000) * entry.priceIn +
    (usage.cachedInput / 1_000_000) * cachedRate +
    (usage.output / 1_000_000) * entry.priceOut;
  return Math.round(cost * 1e9) / 1e9;
}

/** Clamp a requested output cap to what the model can produce, so a config
 *  typo cannot ask for 400K tokens from a model that tops out at 64K. */
export function clampMaxTokens(entry: ModelEntry, requested: unknown): number {
  const fallback = Math.min(2_048, entry.maxOutputTokens);
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) return fallback;
  return Math.min(Math.floor(requested), entry.maxOutputTokens);
}
