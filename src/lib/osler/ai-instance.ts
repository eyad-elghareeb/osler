import { readCloudSession, resolvedApiUrl } from "./cloud";
import { scopedPath } from "./scope-path";
import {
  chatRequestBody,
  deltaFromLine,
  errorFromLine,
  instanceErrorFromResponse,
  splitLines,
  type InstanceChatError,
} from "./ai-instance-protocol";

/**
 * The instance's own AI route, from the browser.
 *
 * `/v1/ai/chat` is the path the plan is for: the instance pays or the student
 * does, and either way the key never reaches this code. It is used when the
 * instance has AI configured; when it does not, the caller keeps the direct
 * Gemini path it had before, so nothing regresses on an instance without it.
 */

export interface InstanceChatCall {
  feature: string;
  messages: Array<{ role: string; content: string }>;
  signal?: AbortSignal;
  onDelta: (text: string) => void;
}

/** Thrown for a refusal the route named. Carries the sentence to show. */
export class InstanceChatRefusal extends Error {
  readonly detail: InstanceChatError;
  constructor(detail: InstanceChatError) {
    super(detail.key);
    this.name = "InstanceChatRefusal";
    this.detail = detail;
  }
}

let availability: { ready: boolean; at: number } | null = null;
const AVAILABILITY_TTL_MS = 60_000;

/** Whether this instance can serve AI at all: an instance key, or a key the
 *  student attached. Cached for a minute, like the worker's own key cache, so
 *  opening the tutor does not cost a round trip per message. */
export async function instanceAiReady(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  const base = resolvedApiUrl();
  const session = readCloudSession();
  if (!base || !session?.token) return false;
  if (availability && Date.now() - availability.at < AVAILABILITY_TTL_MS) return availability.ready;
  try {
    const res = await fetch(`${base}${scopedPath("/v1/ai/keys")}`, {
      headers: { authorization: `Bearer ${session.token}` },
    });
    if (!res.ok) {
      availability = { ready: false, at: Date.now() };
      return false;
    }
    const data = (await res.json()) as { providers?: string[]; instanceProviders?: string[] } | null;
    const ready = (data?.providers?.length ?? 0) > 0 || (data?.instanceProviders?.length ?? 0) > 0;
    availability = { ready, at: Date.now() };
    return ready;
  } catch {
    availability = { ready: false, at: Date.now() };
    return false;
  }
}

/** Drop the cached answer, for when a key is attached or removed. */
export function resetInstanceAiAvailability(): void {
  availability = null;
}

/** Stream one tutor answer through the instance. Returns the full text. */
export async function streamInstanceChat(call: InstanceChatCall): Promise<string> {
  const base = resolvedApiUrl();
  const session = readCloudSession();
  if (!base || !session?.token) throw new InstanceChatRefusal(instanceErrorFromResponse(403, { code: "ai_off" }));

  const res = await fetch(`${base}${scopedPath("/v1/ai/chat")}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${session.token}` },
    body: JSON.stringify(chatRequestBody(call.feature, call.messages)),
    signal: call.signal,
  });

  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new InstanceChatRefusal(instanceErrorFromResponse(res.status, body));
  }
  if (!res.body) throw new InstanceChatRefusal(instanceErrorFromResponse(502, { code: "provider_error" }));

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const { lines, rest } = splitLines(buffer, decoder.decode(value, { stream: true }));
      buffer = rest;
      for (const line of lines) {
        const failure = errorFromLine(line);
        if (failure) throw new Error(failure);
        const delta = deltaFromLine(line);
        if (delta) {
          text += delta;
          call.onDelta(delta);
        }
      }
    }
    const tail = buffer.trim();
    if (tail) {
      // The final frame may be an error with no trailing newline;
      // swallowing it reported a failed stream as an empty success.
      const failure = errorFromLine(tail);
      if (failure) throw new Error(failure);
      const delta = deltaFromLine(tail);
      if (delta) {
        text += delta;
        call.onDelta(delta);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return text;
}
