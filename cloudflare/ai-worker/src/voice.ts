// The voice seam.
//
// The chat path in this worker has one request shape and one catalog row per
// model (`providers.ts`, `catalog.ts`). Voice had neither: until this module
// the browser opened a WebSocket straight to Google's Live API with a token the
// main worker minted, and every vendor name in that conversation lived in a
// React component. This file is the seam that replaces that: a live model is a
// catalog row, a session is created here, and the client is handed a
// `VoiceConnect` it can follow without knowing which provider is behind it.
//
// What is NOT here, on purpose: identity, funding, quota, the ledger and the
// caps. Those need the user table and the database the rest of the app writes,
// so they stay in the main worker, exactly like the chat path.
//
// `osler-voice/1` is the normalized event set a client speaks when the transport
// is a relay. Today's transport is a direct WebSocket, so the client still
// speaks Google's frames; `buildSetup` and `parseFrame` below are the two halves
// of the translation a relay needs, and they are tested against recorded frames
// so the relay is a wire-up rather than a second design.

import type { Funding } from "./contract.ts";

/** How the browser reaches a session. The client switches on this, never on
 *  the provider: a new provider must not require a new client branch. */
export type VoiceTransport = "websocket" | "relay" | "webrtc";

export type VoiceProviderId = "google" | "openai";

export interface VoiceModelEntry {
  /** `provider/model`, the id the config and the client both use. */
  id: string;
  provider: VoiceProviderId;
  /** The provider's own model name. */
  model: string;
  label: string;
  /** Hz the browser must capture at, and Hz the provider sends back. */
  inputRate: number;
  outputRate: number;
  /** Provider voice names the app may pick from. */
  voices: string[];
  /** `opt-in`: the client must ask for transcripts in the setup message. */
  transcripts: "always" | "opt-in";
  /** USD micros per minute of open session. This is how a duration-billed live
   *  model is metered; a token-billed one reports tokens instead and leaves
   *  this null. Read from the provider's pricing page on 21 Dec 2026 and only
   *  ever an estimate: the provider is the authority on the bill. */
  priceMicrosPerMin: number | null;
  transport: VoiceTransport;
}

// Gemini Live models, mirroring `src/lib/osler/gemini-models.ts` the same way
// the chat catalog mirrors the app's model list. Audio rates are Google's:
// 16 kHz in, 24 kHz out, on every one of them.
const GEMINI_LIVE = (model: string, label: string, id = `google/${model}`): VoiceModelEntry => ({
  id,
  provider: "google",
  model,
  label,
  inputRate: 16_000,
  outputRate: 24_000,
  voices: ["Charon", "Aoede"],
  transcripts: "opt-in",
  // $0.005/min audio in + $0.018/min audio out, rounded up to the micro.
  priceMicrosPerMin: 23_000,
  transport: "websocket",
});

export const VOICE_CATALOG: readonly VoiceModelEntry[] = [
  GEMINI_LIVE("gemini-4-live", "Gemini 4 Live"),
  GEMINI_LIVE("gemini-4-live-translate", "Gemini 4 Live Translate"),
  GEMINI_LIVE("gemini-3.8-live", "Gemini 3.8 Live"),
  GEMINI_LIVE("gemini-3.8-live-extended-thinking", "Gemini 3.8 Live Extended Thinking"),
  GEMINI_LIVE("gemini-3.1-flash-live-preview", "Gemini 3.1 Flash Live"),
  GEMINI_LIVE("gemini-2.5-flash-native-audio-preview-12-2025", "Gemini 2.5 Flash Native Audio"),
];

export const DEFAULT_VOICE_MODEL = "google/gemini-4-live";

export function findVoiceModel(id: string): VoiceModelEntry | null {
  return VOICE_CATALOG.find((entry) => entry.id === id) ?? null;
}

export function isSupportedVoiceModel(id: string): boolean {
  return findVoiceModel(id) !== null;
}

/* ── The session a client is handed ─────────────────────────────────────── */

export interface VoiceConnect {
  transport: VoiceTransport;
  /** Where the browser connects. For `websocket` this is the complete URL,
   *  credential included, because a browser cannot set an Authorization header
   *  on a WebSocket. For `relay` it is a path on our own worker. */
  url: string;
  /** Which normalized event set the far end speaks. */
  protocol: string;
  /** The credential `url` already carries, for a server-side caller that has to
   *  hand it on (the legacy token route). Absent on a relay, where the browser
   *  holds nothing worth stealing. */
  credential?: string;
}

export interface VoiceDescriptor {
  provider: VoiceProviderId;
  /** Catalog id, e.g. `google/gemini-4-live`. */
  model: string;
  /** The provider's own model name, for the setup message. */
  modelId: string;
  /** The provider voice the session was created with. */
  voice: string;
  inputRate: number;
  outputRate: number;
  transcripts: "always" | "opt-in";
  /** The ceiling the session was priced against. Advisory on a direct
   *  transport: the worker cannot close a socket it does not hold. */
  maxSeconds: number;
}

export interface VoiceSessionPlan {
  connect: VoiceConnect;
  descriptor: VoiceDescriptor;
  /** When the credential stops being usable. */
  expiresAt: string;
}

export interface VoiceSessionRequest {
  userId: string;
  funding: Funding;
  feature: string;
  model: string;
  voice?: string;
  maxSeconds: number;
  /** Migration only. A student's Gemini key still lives in the main worker's
   *  `users.gemini_api_key` column, and this worker has never been able to read
   *  it. Passing it here keeps one implementation of the mint instead of two
   *  while that column is retired into `ai_user_keys`. */
  legacyKey?: string;
}

export class VoiceUnavailable extends Error {
  constructor(public code: "no_key" | "provider_error" | "unsupported_model", message: string) {
    super(message);
    this.name = "VoiceUnavailable";
  }
}

/** Google's ephemeral token: single use, and it must be presented before
 *  `newSessionExpireTime`. The browser prompts for mic permission first, so the
 *  open window is generous; the token's own life is bounded by the session
 *  ceiling plus a minute, and never beyond Google's 30-minute maximum. */
export const GEMINI_TOKEN_MAX_MS = 30 * 60 * 1000;

export function geminiTokenWindows(maxSeconds: number, now: number = Date.now()): {
  expireTime: string;
  newSessionExpireTime: string;
} {
  const life = Math.min(GEMINI_TOKEN_MAX_MS, Math.max(60_000, Math.floor(maxSeconds) * 1000 + 60_000));
  return {
    expireTime: new Date(now + life).toISOString(),
    newSessionExpireTime: new Date(now + 5 * 60 * 1000).toISOString(),
  };
}

const GEMINI_LIVE_WS =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";

/** Mint one Live API token. The key is only ever in this request and is never
 *  logged or echoed back. */
export async function mintGeminiLiveToken(
  apiKey: string,
  maxSeconds: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ token: string; expiresAt: string }> {
  const windows = geminiTokenWindows(maxSeconds);
  let response: Response;
  try {
    response = await fetchImpl("https://generativelanguage.googleapis.com/v1beta/auth_tokens", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({ uses: 1, ...windows }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new VoiceUnavailable("provider_error", "Could not reach the Gemini token service");
  }
  if (!response.ok) {
    // The body can echo the key back. Keep the status, drop the text.
    throw new VoiceUnavailable("provider_error", `Gemini token service refused the request (${response.status})`);
  }
  const minted = (await response.json().catch(() => null)) as { name?: unknown } | null;
  if (!minted || typeof minted.name !== "string" || !minted.name) {
    throw new VoiceUnavailable("provider_error", "Gemini returned no ephemeral token");
  }
  return { token: minted.name, expiresAt: windows.expireTime };
}

/** One entry point per provider. A provider whose session is server-held
 *  returns `relay` or `webrtc` here and never a credential for the browser. */
export async function planVoiceSession(
  entry: VoiceModelEntry,
  key: string,
  request: VoiceSessionRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<VoiceSessionPlan> {
  const voice = request.voice && entry.voices.includes(request.voice) ? request.voice : entry.voices[0];
  const descriptor: VoiceDescriptor = {
    provider: entry.provider,
    model: entry.id,
    modelId: entry.model,
    voice,
    inputRate: entry.inputRate,
    outputRate: entry.outputRate,
    transcripts: entry.transcripts,
    maxSeconds: request.maxSeconds,
  };
  if (entry.provider === "google") {
    const { token, expiresAt } = await mintGeminiLiveToken(key, request.maxSeconds, fetchImpl);
    return {
      connect: {
        transport: "websocket",
        url: `${GEMINI_LIVE_WS}?access_token=${encodeURIComponent(token)}`,
        protocol: "gemini-live/1",
        credential: token,
      },
      descriptor,
      expiresAt,
    };
  }
  // Nothing else ships yet. Reaching here means a catalog row was added without
  // an adapter, which is a build-time mistake rather than a user error.
  throw new VoiceUnavailable("unsupported_model", `${entry.provider}: no voice adapter`);
}

/* ── The two halves a relay needs ───────────────────────────────────────── */

/** The setup message a Gemini Live socket expects, built from a descriptor
 *  instead of from a component. Same fields the app sends today. */
export function buildSetup(
  descriptor: VoiceDescriptor,
  systemPrompt: string,
  options: { transcripts: boolean; temperature?: number } = { transcripts: false },
): Record<string, unknown> {
  const setup: Record<string, unknown> = {
    model: `models/${descriptor.modelId}`,
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: descriptor.voice } } },
      temperature: options.temperature ?? 1.0,
    },
    systemInstruction: { parts: [{ text: systemPrompt }] },
  };
  if (options.transcripts) {
    setup.inputAudioTranscription = {};
    setup.outputAudioTranscription = {};
  }
  return { setup };
}

export interface VoiceEvent {
  type:
    | "ready"
    | "input.partial"
    | "input.final"
    | "output.partial"
    | "output.final"
    | "audio.out"
    | "interrupted"
    | "turn.end"
    | "error";
  text?: string;
  /** base64 PCM16 at the descriptor's `outputRate`. */
  audio?: string;
  mimeType?: string;
  message?: string;
}

/** One upstream frame in, zero or more normalized events out. Pure, so a
 *  recorded handshake is the whole test. */
export function parseFrame(raw: string): VoiceEvent[] {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return [];
  }
  if (!data || typeof data !== "object") return [];
  if (data.setupComplete) return [{ type: "ready" }];
  if (data.error) {
    const error = data.error as { message?: unknown } | null;
    return [{ type: "error", message: typeof error?.message === "string" ? error.message : "Voice provider error" }];
  }
  const server = data.serverContent as Record<string, any> | undefined;
  if (!server) return [];
  const events: VoiceEvent[] = [];
  const input = server.inputTranscription;
  if (input && typeof input.text === "string" && input.text.trim()) {
    events.push({ type: input.finished ? "input.final" : "input.partial", text: input.text.trim() });
  }
  const output = server.outputTranscription;
  if (output && typeof output.text === "string" && output.text.trim()) {
    events.push({ type: output.finished ? "output.final" : "output.partial", text: output.text.trim() });
  }
  const parts = Array.isArray(server.modelTurn?.parts) ? server.modelTurn.parts : [];
  for (const part of parts) {
    const inline = part?.inlineData;
    if (!inline || typeof inline.data !== "string") continue;
    const mimeType = typeof inline.mimeType === "string" ? inline.mimeType : "";
    if (!mimeType.toLowerCase().includes("audio")) continue;
    events.push({ type: "audio.out", audio: inline.data, mimeType });
  }
  if (server.interrupted) events.push({ type: "interrupted" });
  if (server.turnComplete) events.push({ type: "turn.end" });
  return events;
}

/** One normalized audio frame out, as Gemini wants it. */
export function encodeAudio(base64: string, inputRate: number): Record<string, unknown> {
  return { realtimeInput: { audio: { data: base64, mimeType: `audio/pcm;rate=${inputRate}` } } };
}

/** Token usage from a Gemini frame, in the shape the ledger already speaks. */
export function usageFromMetadata(payload: unknown): { input: number; output: number; cachedInput: number } {
  const usage = (payload as { usageMetadata?: Record<string, unknown> } | null)?.usageMetadata ?? {};
  const num = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  return {
    input: num(usage.promptTokenCount),
    output: num(usage.responseTokenCount) || num(usage.candidatesTokenCount),
    cachedInput: Math.min(num(usage.promptTokenCount), num(usage.cachedContentTokenCount)),
  };
}
