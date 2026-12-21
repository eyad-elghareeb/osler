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

// The frame translation lives in the main worker so its relay can use the same
// code (that package's tsconfig cannot import from here; see the header of the
// shared module). Re-exported so this worker's own tests and callers keep one
// import.
export {
  buildSetup,
  historyFrame,
  parseFrame,
  readClientFrame,
  setupFrame,
  type ClientFrameRead,
  usageFromMetadata,
  voiceProtocol,
  VOICE_PROTOCOLS,
  type VoiceClientFrame,
  type VoiceEvent,
  type VoiceProtocol,
  type VoiceSetupFrame,
  type VoiceSetupTarget,
} from "../../worker/src/voice-protocol.ts";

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
  // Relayed: the browser connects to our worker, which holds the provider
  // socket. Instance-funded voice has to be closable, and a credential handed
  // to the browser cannot be taken back.
  transport: "relay",
});

/** GPT-Live, priced and shaped from OpenAI's own pages (read 21 Dec 2026).
 *  The video rate is $0.07/minute; video is not wired, so it is recorded here
 *  and nowhere else. Voices: `marin` is the one the provider's own examples use;
 *  the list is short because it is the list we have seen, not the list that
 *  exists. */
const OPENAI_LIVE_ENTRY: VoiceModelEntry = {
  id: "openai/gpt-live-1.2",
  provider: "openai",
  model: "gpt-live-1.2",
  label: "GPT-Live-1.2",
  // PCM16 at 24 kHz in both directions, per the provider's own example.
  inputRate: 24_000,
  outputRate: 24_000,
  voices: ["marin"],
  // Transcript deltas arrive on every session; there is no opt-in flag.
  transcripts: "always",
  // $0.05/minute active audio. With video it is $0.07.
  priceMicrosPerMin: 50_000,
  // Relayed: the project key cannot be handed to a browser, so our worker holds
  // the socket exactly as it does for Gemini.
  transport: "relay",
};

export const VOICE_CATALOG: readonly VoiceModelEntry[] = [
  GEMINI_LIVE("gemini-4-live", "Gemini 4 Live"),
  GEMINI_LIVE("gemini-4-live-translate", "Gemini 4 Live Translate"),
  GEMINI_LIVE("gemini-3.8-live", "Gemini 3.8 Live"),
  GEMINI_LIVE("gemini-3.8-live-extended-thinking", "Gemini 3.8 Live Extended Thinking"),
  GEMINI_LIVE("gemini-3.1-flash-live-preview", "Gemini 3.1 Flash Live"),
  GEMINI_LIVE("gemini-2.5-flash-native-audio-preview-12-2025", "Gemini 2.5 Flash Native Audio"),
  OPENAI_LIVE_ENTRY,
];

export const DEFAULT_VOICE_MODEL = "google/gemini-4-live";

export function findVoiceModel(id: string): VoiceModelEntry | null {
  return VOICE_CATALOG.find((entry) => entry.id === id) ?? null;
}

export function isSupportedVoiceModel(id: string): boolean {
  return findVoiceModel(id) !== null;
}

/* ── The session a client is handed ─────────────────────────────────────── */

/** What the main worker needs to open and hold a session. It is deliberately
 *  not what the browser receives: `upstreamUrl` carries the provider credential,
 *  so the main worker either relays it or (on a direct transport) builds the
 *  browser's URL from it and drops it. */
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
  /** The ceiling the session was priced against. */
  maxSeconds: number;
}

export interface VoicePlan {
  transport: VoiceTransport;
  protocol: string;
  /** Complete upstream URL, credential included. Server-to-server only. */
  upstreamUrl: string;
  /** The credential on its own, for a caller that has to hand it to something
   *  other than a browser (the legacy token route). */
  credential?: string;
  /** Headers the relay must send when it opens `upstreamUrl`. A provider that
   *  authenticates the socket itself (rather than with a minted token) puts its
   *  credential here, which never leaves the server. */
  upstreamHeaders?: Record<string, string>;
  descriptor: VoiceDescriptor;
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
): Promise<VoicePlan> {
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
      transport: entry.transport,
      protocol: "gemini-live/1",
      upstreamUrl: `${GEMINI_LIVE_WS}?access_token=${encodeURIComponent(token)}`,
      credential: token,
      descriptor,
      expiresAt,
    };
  }
  if (entry.provider === "openai") {
    // No mint: the project key authenticates the socket, and the relay is the
    // only thing that ever holds it. The session's life is the ceiling, so the
    // "expiry" is the ceiling plus a minute of clock slack.
    const lifetime = Math.min(60 * 60 * 1000, Math.max(60_000, request.maxSeconds * 1000 + 60_000));
    return {
      transport: entry.transport,
      protocol: "openai-live/1",
      upstreamUrl: "wss://api.openai.com/v1/live/sessions",
      upstreamHeaders: { authorization: `Bearer ${key}` },
      descriptor,
      expiresAt: new Date(Date.now() + lifetime).toISOString(),
    };
  }
  // A catalog row without an adapter is a build-time mistake rather than a user
  // error, and it says so instead of guessing.
  throw new VoiceUnavailable("unsupported_model", `${entry.provider}: no voice adapter`);
}
