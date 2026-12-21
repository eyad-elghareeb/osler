// The voice protocol, in one place.
//
// Two workers need the same translation: the AI worker (which owns the provider
// catalog and, later, any provider whose session it opens) and the main worker's
// relay (which holds the socket and enforces the ceiling). The main worker's
// tsconfig roots at `src`, so it cannot import from the AI worker; the AI worker
// has no root, so it can import from here — the same arrangement `ai-usage.ts`
// already uses for the usage frame.
//
// Everything here is pure: a frame in, events out. No socket, no env, no clock.

/** One normalized event, `osler-voice/1`. A client that speaks this never sees
 *  a provider's event names, and a new provider maps into it rather than
 *  adding a branch to the app. */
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

/** One frame the client sends us, over a relay. `setup` carries what the
 *  conversation is - the prompt, whether transcripts were asked for, and the
 *  turns already spoken - because the provider's setup message is the worker's
 *  to build, not the app's. */
export type VoiceSetupFrame = {
  type: "setup";
  systemPrompt: string;
  transcripts: boolean;
  history: Array<{ role: "user" | "model"; text: string }>;
};

export type VoiceClientFrame =
  | VoiceSetupFrame
  | { type: "audio.in"; audio: string }
  | { type: "text.in"; text: string }
  | { type: "interrupt" };

/** What a provider needs to know about the session to build its first frame. */
export interface VoiceSetupTarget {
  modelId: string;
  voice: string;
}

/** The setup message a Gemini Live socket expects. Same fields the app sent
 *  before the seam existed, built from a descriptor instead of a component. */
export function buildSetup(
  target: VoiceSetupTarget,
  systemPrompt: string,
  options: { transcripts: boolean; temperature?: number } = { transcripts: false },
): Record<string, unknown> {
  const setup: Record<string, unknown> = {
    model: `models/${target.modelId}`,
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: target.voice } } },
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

/** One upstream frame in, zero or more normalized events out. */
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

/**
 * One protocol, as a value.
 *
 * A provider brings three things to this seam: a catalog row (its rates, voices
 * and price), a branch that creates a session, and - here - a mapping between
 * `osler-voice/1` and its own frames. This interface is that third piece, so a
 * new provider adds an object to the registry below rather than a branch in the
 * relay: the relay holds a socket and asks the protocol what to send.
 *
 * Gemini is the only implementation today. Adding OpenAI means writing
 * `openai-live/1` here and nothing in voice-relay.ts.
 */
export interface VoiceProtocol {
  /** The id a session's `connect` advertises and the relay looks up. */
  id: string;
  /** The provider's setup message for a client's `setup` frame. */
  setup(target: VoiceSetupTarget, frame: VoiceSetupFrame): Record<string, unknown> | null;
  /** The conversation so far, once the provider has acknowledged the setup. */
  history(frame: VoiceSetupFrame): Record<string, unknown> | null;
  /** One microphone frame. */
  audio(base64: string, inputRate: number): Record<string, unknown> | null;
  /** One typed turn. */
  text(text: string): Record<string, unknown> | null;
  /** The student cut the model off. Null when the provider has no such frame. */
  interrupt(): Record<string, unknown> | null;
  /** One upstream frame in, zero or more normalized events out. */
  parse(raw: string): VoiceEvent[];
}

/** The provider's setup message for a client's `setup` frame. */
export function setupFrame(target: VoiceSetupTarget, frame: VoiceSetupFrame): Record<string, unknown> {
  return buildSetup(target, frame.systemPrompt, { transcripts: frame.transcripts });
}

/** The conversation so far, as one upstream frame. Sent after the provider
 *  acknowledges the setup, so a reconnecting session keeps its context. */
export function historyFrame(frame: VoiceSetupFrame): Record<string, unknown> | null {
  if (!frame.history.length) return null;
  return {
    clientContent: {
      turns: frame.history.map((turn) => ({ role: turn.role, parts: [{ text: turn.text }] })),
      turnComplete: false,
    },
  };
}

const GEMINI_LIVE: VoiceProtocol = {
  id: "gemini-live/1",
  setup: setupFrame,
  history: historyFrame,
  audio: (base64, inputRate) => ({ realtimeInput: { audio: { data: base64, mimeType: `audio/pcm;rate=${inputRate}` } } }),
  text: (text) => ({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true } }),
  // Gemini has no client-side cancel frame: playback stops when the app drops
  // its queue, and the model yields on the next input. Saying so explicitly
  // would be inventing a provider call.
  interrupt: () => null,
  parse: parseFrame,
};

export const VOICE_PROTOCOLS: Record<string, VoiceProtocol> = {
  [GEMINI_LIVE.id]: GEMINI_LIVE,
};

export function voiceProtocol(id: string): VoiceProtocol | null {
  return VOICE_PROTOCOLS[id] ?? null;
}

/** A client frame from the wire, or null when it is not one we accept. */
export function readClientFrame(raw: string): VoiceClientFrame | null {
  if (typeof raw !== "string" || raw.length > 2_000_000) return null;
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const type = data.type;
  if (type === "setup") {
    const prompt = typeof data.systemPrompt === "string" ? data.systemPrompt : "";
    if (!prompt || prompt.length > 20_000) return null;
    const history = Array.isArray(data.history)
      ? data.history
          .filter((turn): turn is { role: "user" | "model"; text: string } =>
            !!turn && typeof turn === "object" && typeof (turn as any).text === "string" &&
            ((turn as any).role === "user" || (turn as any).role === "model"))
          .slice(-60)
      : [];
    return { type, systemPrompt: prompt, transcripts: data.transcripts === true, history };
  }
  if (type === "audio.in" && typeof data.audio === "string") return { type, audio: data.audio };
  if (type === "text.in" && typeof data.text === "string") return { type, text: data.text };
  if (type === "interrupt") return { type };
  return null;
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

/** The ledger names a voice session writes. Voice has its own counters, not
 *  chat's: a voice minute and a chat token are different units, and a cap that
 *  mixed them would trade one feature's budget against the other's. Both workers
 *  and the relay use this one function, so the names cannot drift. */
export function voiceCounters(funding: "student" | "instance", userId: string): {
  calls: string;
  micros: string;
  ms: string;
} {
  const side = funding === "instance" ? "inst" : "own";
  return {
    calls: `ai_voice_calls_${side}:${userId}`,
    micros: `ai_voice_micros_${side}:${userId}`,
    ms: `ai_voice_ms_${side}:${userId}`,
  };
}
