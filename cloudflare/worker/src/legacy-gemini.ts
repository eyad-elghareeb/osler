// The legacy Gemini proxy's gate: who may spend a stored student key,
// on which feature, on which model, and what it recorded.
//
// The proxy used to forward any regex-shaped model with any body on
// the student's stored key: no studentKeyProviders check (the admin
// removing Google there stopped every other surface but not this
// one), no feature switch, no model allowlist, and no ledger row, so
// the spend was invisible to the usage screens. It is the student's
// own key and their own bill - the gate is not about the instance's
// money, it is about the admin's configuration meaning what it says
// on every surface, and the ledger describing what ran.

import {
  AI_FEATURES,
  LEGACY_GEMINI_MODELS,
  featureConfig,
  type AiSettings,
} from "./ai-policy";
import { usageFromMetadata } from "./voice-protocol";

/** Features a student chat-shaped legacy call may name. `admin` is
 *  staff-only (checked against the caller's role), `decisions` has
 *  its own route and shape. */
const STUDENT_FEATURES = ["tutor", "explain", "grade", "osce", "translate"] as const;

/** Output ceiling the proxy stamps on every generate call. The app's
 *  largest ask is 2048 (OSCE); 8192 leaves headroom without letting a
 *  caller name a six-figure output on a stored key. */
export const LEGACY_MAX_OUTPUT_TOKENS = 8_192;

export type LegacyGeminiVerdict =
  | { ok: true; feature: string | null; body: Record<string, unknown> }
  | { ok: false; status: number; error: string; code: string };

/**
 * Judge one non-decisions proxy call. `endpoint` is already
 * allowlisted by the caller; `models` (the saved-key test) needs no
 * feature or model. A call that names no feature is a client from
 * before the field existed: it still needs Google allowed for student
 * keys, an allowlisted model, and at least one student feature
 * enabled - but it cannot be attributed, so usage records without a
 * feature row.
 */
export function judgeLegacyGeminiCall(input: {
  settings: AiSettings;
  endpoint: string;
  model: string;
  feature: unknown;
  isStaff: boolean;
  body: unknown;
}): LegacyGeminiVerdict {
  const { settings, endpoint } = input;
  if (!(settings.studentKeyProviders ?? []).includes("google")) {
    return {
      ok: false, status: 403,
      error: "Student keys are not allowed for Google on this instance",
      code: "ai_student_key_off",
    };
  }
  if (endpoint === "models") return { ok: true, feature: null, body: {} };

  if (!LEGACY_GEMINI_MODELS.includes(input.model)) {
    return {
      ok: false, status: 400,
      error: "That model is not available through this instance",
      code: "ai_model_not_allowed",
    };
  }

  let feature: string | null = null;
  if (input.feature !== undefined && input.feature !== null && input.feature !== "") {
    if (typeof input.feature !== "string" || !(AI_FEATURES as readonly string[]).includes(input.feature)) {
      return { ok: false, status: 400, error: "Unknown AI feature", code: "ai_feature_unknown" };
    }
    feature = input.feature;
    if (feature === "decisions") {
      return { ok: false, status: 400, error: "Decisions grading does not run through this endpoint", code: "ai_feature_not_chat" };
    }
    if (feature === "admin" && !input.isStaff) {
      return { ok: false, status: 403, error: "The admin assistant does not run through this endpoint", code: "ai_feature_not_student" };
    }
    const config = featureConfig(settings, feature);
    if (!config || config.enabled === false) {
      return { ok: false, status: 403, error: "This feature is turned off", code: "ai_off" };
    }
  } else if (!STUDENT_FEATURES.some((name) => featureConfig(settings, name)?.enabled !== false)) {
    return { ok: false, status: 403, error: "AI is turned off on this instance", code: "ai_off" };
  }

  // The body shape the app sends, and nothing else: tools, cached
  // content and other upstream surfaces do not ride a stored key
  // through here. generationConfig is kept but its output ceiling is
  // clamped to ours.
  const raw = input.body;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, status: 400, error: "Malformed request body", code: "bad_request" };
  }
  const source = raw as Record<string, unknown>;
  const body: Record<string, unknown> = {};
  for (const key of ["contents", "systemInstruction", "safetySettings"]) {
    if (source[key] !== undefined) body[key] = source[key];
  }
  if (endpoint !== "countTokens" && !Array.isArray(body.contents)) {
    return { ok: false, status: 400, error: "contents is required", code: "bad_request" };
  }
  const gen = source.generationConfig;
  const generationConfig: Record<string, unknown> =
    gen && typeof gen === "object" && !Array.isArray(gen) ? { ...(gen as Record<string, unknown>) } : {};
  const asked = generationConfig.maxOutputTokens;
  generationConfig.maxOutputTokens =
    typeof asked === "number" && Number.isFinite(asked) && asked > 0
      ? Math.min(Math.floor(asked), LEGACY_MAX_OUTPUT_TOKENS)
      : LEGACY_MAX_OUTPUT_TOKENS;
  if (endpoint !== "countTokens") body.generationConfig = generationConfig;
  return { ok: true, feature, body };
}

/** Usage from a Gemini response body (JSON or SSE text), for the
 *  ledger. The last usageMetadata in the text is the final count. */
export function legacyUsageFromText(text: string): { input: number; output: number; cachedInput: number } {
  let usage = { input: 0, output: 0, cachedInput: 0 };
  const pattern = /"usageMetadata"\s*:\s*\{[^}]*\}/g;
  for (const match of text.matchAll(pattern)) {
    try {
      const parsed = JSON.parse(`{${match[0]}}`) as unknown;
      const found = usageFromMetadata(parsed);
      if (found.input || found.output) usage = found;
    } catch {
      // A partial frame is not usage.
    }
  }
  return usage;
}

/**
 * Pass a streamed upstream body through untouched while scanning it
 * for the final usageMetadata, reported once when the stream ends.
 * Only a rolling tail is kept, so a long answer costs no memory.
 */
export function scanLegacyUsage(
  body: ReadableStream<Uint8Array>,
  onUsage: (usage: { input: number; output: number; cachedInput: number }) => void,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let tail = "";
  let usage = { input: 0, output: 0, cachedInput: 0 };
  let reported = false;
  const report = () => {
    if (reported) return;
    reported = true;
    const found = legacyUsageFromText(tail);
    if (found.input || found.output) usage = found;
    onUsage(usage);
  };
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      tail = (tail + decoder.decode(chunk, { stream: true })).slice(-16_384);
      const found = legacyUsageFromText(tail);
      if (found.input || found.output) usage = found;
      controller.enqueue(chunk);
    },
    flush() {
      report();
    },
  }));
}
