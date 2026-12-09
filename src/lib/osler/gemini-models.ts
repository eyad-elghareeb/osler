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
