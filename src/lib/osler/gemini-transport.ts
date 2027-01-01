import { readCloudSession, resolvedApiUrl } from "./cloud";
import { geminiApiBase } from "./gemini-url";
import { scopedPath } from "./scope-path";

/**
 * One transport for every browser-side Gemini call.
 *
 * Signed-in users go through the Worker proxy (`/v1/account/gemini/proxy`) so
 * the key stored on their account is never handed to the browser. Everyone
 * else - offline use, no account, or a key typed on this device - calls Google
 * (or the instance's AI gateway) directly with that local key, exactly as
 * before.
 */

export type GeminiEndpoint =
  | "generateContent"
  | "streamGenerateContent"
  | "countTokens"
  | "models"
  // The Decisions API: `POST /v1beta/decisions`, model named in the body,
  // calibrated probabilities back and no generated text at all.
  | "decisions";

export interface GeminiCall {
  endpoint: GeminiEndpoint;
  /** The AI feature this call belongs to; the proxy gates on its switch. */
  feature?: string;
  model?: string;
  body?: unknown;
  signal?: AbortSignal;
  /** Key typed on this device. Only used when there is no signed-in session. */
  localKey?: string;
}

/** True when calls can be served by the Worker proxy. */
export function hasGeminiProxy(): boolean {
  if (typeof window === "undefined") return false;
  return !!(readCloudSession()?.token && resolvedApiUrl());
}

/** True when a Gemini call can be made at all: proxy session or a local key. */
export function hasGeminiAccess(localKey?: string): boolean {
  return !!localKey || hasGeminiProxy();
}

/**
 * POST one Gemini call.
 *
 * The proxy path forwards `{ endpoint, model, body }` verbatim and streams the
 * upstream response back, so streaming call sites keep their SSE reader and
 * non-streaming call sites keep their `.text()` + JSON.parse.
 */
export async function geminiRequest(call: GeminiCall): Promise<Response> {
  const base = resolvedApiUrl();
  const session = readCloudSession();
  if (base && session?.token) {
    const res = await fetch(`${base}${scopedPath("/v1/account/gemini/proxy")}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({
        endpoint: call.endpoint,
        feature: call.feature,
        model: call.model,
        body: call.body,
      }),
      signal: call.signal,
    });
    // 400 = no key saved on the account. Fall through to a locally typed key
    // when there is one; otherwise hand the caller the real error.
    if (res.status !== 400 || !call.localKey) return res;
  }
  if (!call.localKey) {
    return new Response(
      JSON.stringify({ error: { message: "API key not configured" } }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  }
  const model = encodeURIComponent(call.model || "");
  const direct = call.endpoint === "models"
    ? `${geminiApiBase()}/models`
    : call.endpoint === "decisions"
      ? `${geminiApiBase()}/decisions`
    : `${geminiApiBase()}/models/${model}:${call.endpoint}${
        call.endpoint === "streamGenerateContent" ? "?alt=sse" : ""
      }`;
  return fetch(direct, {
    method: call.endpoint === "models" ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": call.localKey,
    },
    body: call.endpoint === "models" ? undefined : JSON.stringify(call.body ?? {}),
    signal: call.signal,
  });
}

/** What the server hands back for one voice session. The client never learns a
 *  provider key, a provider host or a provider event name from this: the URL is
 *  already complete, and the descriptor says how to read the audio. */
export interface VoiceSessionInfo {
  sessionId: string;
  /** `relay` means our worker holds the provider socket and this client speaks
   *  `osler-voice/1`; `websocket` is a direct provider socket (the offline
   *  path). The client switches on this, never on the provider. */
  transport: "relay" | "websocket";
  /** Complete WebSocket URL. On a relay it points at our own worker. */
  url: string;
  /** The provider's own model name, for the setup message. */
  modelId: string;
  voice: string;
  inputRate: number;
  outputRate: number;
  maxSeconds: number;
}

/** A refusal the user should read, as opposed to "not signed in". */
export class VoiceSessionRefusal extends Error {
  constructor(message: string, public code: string) {
    super(message);
    this.name = "VoiceSessionRefusal";
  }
}

/**
 * Create one voice session on the instance.
 *
 * Null means "this browser has no account session" and the caller falls back to
 * a key typed on the device, exactly as before. A refusal (voice off, no key on
 * the instance, cap reached) throws with the server's own sentence, because
 * those are the cases where silence would look like a broken microphone.
 */
export async function voiceSession(input: { model?: string; voice?: string } = {}): Promise<VoiceSessionInfo | null> {
  const base = resolvedApiUrl();
  const session = readCloudSession();
  if (!base || !session?.token) return null;
  const res = await fetch(`${base}${scopedPath("/v1/ai/voice/session")}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${session.token}`,
    },
    body: JSON.stringify({ model: input.model, voice: input.voice }),
  });
  const data = (await res.json().catch(() => null)) as
    | {
        sessionId?: string;
        connect?: { transport?: string; url?: string };
        descriptor?: { modelId?: string; voice?: string; inputRate?: number; outputRate?: number; maxSeconds?: number };
        error?: string;
        code?: string;
      }
    | null;
  if (!res.ok || !data?.sessionId || !data.connect?.url) {
    throw new VoiceSessionRefusal(data?.error || "Voice is not available right now", data?.code || "voice_unavailable");
  }
  return {
    sessionId: data.sessionId,
    transport: data.connect.transport === "relay" ? "relay" : "websocket",
    url: data.connect.url,
    modelId: data.descriptor?.modelId || input.model || "",
    voice: data.descriptor?.voice || input.voice || "",
    inputRate: data.descriptor?.inputRate || 16000,
    outputRate: data.descriptor?.outputRate || 24000,
    maxSeconds: data.descriptor?.maxSeconds || 600,
  };
}

/**
 * Tell the instance how long the session ran. Fire and forget: the ledger is
 * the instance's business, and a dropped report costs a count, never the call.
 */
export async function reportVoiceUsage(sessionId: string, durationMs: number): Promise<void> {
  const base = resolvedApiUrl();
  const session = readCloudSession();
  if (!base || !session?.token) return;
  try {
    await fetch(`${base}${scopedPath(`/v1/ai/voice/${encodeURIComponent(sessionId)}/usage`)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({ durationMs: Math.max(0, Math.round(durationMs)) }),
      keepalive: true,
    });
  } catch {
    // Nothing to do: the next session is unaffected.
  }
}

