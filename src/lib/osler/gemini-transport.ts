import { readCloudSession, resolvedApiUrl } from "./cloud";
import { geminiApiBase } from "./gemini-url";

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
  | "models";

export interface GeminiCall {
  endpoint: GeminiEndpoint;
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
    const res = await fetch(`${base}/v1/account/gemini/proxy`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({
        endpoint: call.endpoint,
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

/**
 * Mint a short-lived Live API token from the account key. Returns null when the
 * user is not signed in or has no key saved - the caller then falls back to a
 * key typed on this device.
 */
export async function geminiLiveToken(model?: string): Promise<string | null> {
  const base = resolvedApiUrl();
  const session = readCloudSession();
  if (!base || !session?.token) return null;
  try {
    const res = await fetch(`${base}/v1/account/gemini/live-token`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify(model ? { model } : {}),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { token?: string } | null;
    return data?.token || null;
  } catch {
    return null;
  }
}
