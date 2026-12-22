/**
 * The single source of truth for Gemini model choices.
 *
 * Four surfaces used to keep byte-identical copies of this list (AI assistant,
 * Settings, written grading, OSCE). They drifted. Import these constants
 * instead — the worker has no enumerated allowlist, so these ARE the choices
 * the app offers and the defaults it falls back to.
 *
 * Source of truth for ids: https://ai.google.dev/gemini-api/docs/models
 * (checked 2026-11-19). Deprecated 2.5 models are kept only where existing
 * installations may still rely on them; new installs get current model ids.
 */

export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-4-live";

/** Text/chat models for the AI tutor, written grading and OSCE text calls. */
export const GEMINI_MODELS = [
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen (newest, fast & efficient)"],
  ["gemini-4-argon", "Gemini 4 Argon (efficient frontier reasoning)"],
  ["gemini-4-carbon", "Gemini 4 Carbon (strongest reasoning, 1M context)"],
  ["gemini-4-neon", "Gemini 4 Neon (frontier speed, 1M context)"],
  ["gemini-3.8-flash", "Gemini 3.8 Flash (stable, most capable Flash)"],
  ["gemini-3.7-flash", "Gemini 3.7 Flash (previous generation)"],
  ["gemini-3.6-flash", "Gemini 3.6 Flash (fast & efficient)"],
  ["gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite (default, fastest & cost-efficient)"],
  ["gemini-3.5-flash", "Gemini 3.5 Flash (stable, high-throughput)"],
  ["gemini-3.1-flash-lite", "Gemini 3.1 Flash-Lite (fast & modern)"],
  ["gemini-3.1-pro-preview", "Gemini 3.1 Pro Preview (most capable, premium)"],
  ["gemini-3-flash-preview", "Gemini 3 Flash Preview (experimental)"],
  ["gemma-4-26b-a4b-it", "Gemma 4 26B IT (open model, strong & free)"],
  ["gemma-4-31b-it", "Gemma 4 31B IT (larger open model)"],
  ["gemini-2.5-flash-lite", "Gemini 2.5 Flash-Lite (legacy, limited access)"],
] as const;

/** Live API / voice models for the OSCE simulator. */
export const GEMINI_LIVE_MODELS = [
  ["gemini-4-live", "Gemini 4 Live (default, recommended)"],
  ["gemini-4-live-translate", "Gemini 4 Live Translate (speech-to-speech translation)"],
  ["gemini-3.8-live", "Gemini 3.8 Live (previous generation)"],
  ["gemini-3.8-live-extended-thinking", "Gemini 3.8 Live Extended Thinking (high-reasoning voice)"],
  ["gemini-3.1-flash-live-preview", "Gemini 3.1 Flash Live (legacy preview)"],
  ["gemini-2.5-flash-native-audio-preview-12-2025", "Gemini 2.5 Flash Native Audio (legacy)"],
] as const;

/**
 * The parenthetical in each label is prose, the model name is not. The name
 * stays Latin in every language; the descriptor is translated, so an Arabic
 * settings page does not read "Gemini 3.5 Flash-Lite (default, fastest &
 * cost-efficient)".
 */
const DESCRIPTOR_KEYS: Record<string, string> = {
  "newest, fast & efficient": "ai.model.newestFastEfficient",
  "efficient frontier reasoning": "ai.model.frontierReasoning",
  "strongest reasoning, 1M context": "ai.model.strongestReasoning",
  "frontier speed, 1M context": "ai.model.frontierSpeed",
  "stable, most capable Flash": "ai.model.stableCapableFlash",
  "previous generation": "ai.model.previousGeneration",
  "fast & efficient": "ai.model.fastEfficient",
  "default, fastest & cost-efficient": "ai.model.defaultFastestCheapest",
  "stable, high-throughput": "ai.model.stableHighThroughput",
  "fast & modern": "ai.model.fastModern",
  "most capable, premium": "ai.model.mostCapablePremium",
  "experimental": "ai.model.experimental",
  "open model, strong & free": "ai.model.openStrongFree",
  "larger open model": "ai.model.largerOpen",
  "legacy, limited access": "ai.model.legacyLimited",
  "default, recommended": "ai.model.defaultRecommended",
  "speech-to-speech translation": "ai.model.speechToSpeech",
  "high-reasoning voice": "ai.model.highReasoningVoice",
  "legacy preview": "ai.model.legacyPreview",
  "legacy": "ai.model.legacy",
};

/** Just the translated parenthetical, for a surface that shows the name and the
 *  description on separate lines (the assistant's model picker). */
export function modelDescriptor(label: string, t: (key: never) => string): string | null {
  const match = label.match(/^(.*) \((.*)\)$/);
  if (!match) return null;
  const key = DESCRIPTOR_KEYS[match[2]];
  return key ? t(key as never) : match[2];
}

/** The label with its parenthetical translated, for any surface that has `t`.
 *  When the descriptor is Arabic, both runs are bidi-isolated (FSI/PDI): in
 *  an RTL <select> the un-isolated label let the parentheses and the Latin
 *  name reorder around the Arabic descriptor. English keeps the plain
 *  label, byte for byte. */
export function modelOptionLabel(label: string, t: (key: never) => string): string {
  const match = label.match(/^(.*) \((.*)\)$/);
  if (!match) return label;
  const key = DESCRIPTOR_KEYS[match[2]];
  if (!key) return label;
  const descriptor = t(key as never);
  return /[\u0600-\u06FF]/.test(descriptor)
    ? `\u2068${match[1]}\u2069 \u2068(${descriptor})\u2069`
    : `${match[1]} (${descriptor})`;
}
