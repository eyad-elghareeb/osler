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

import { safeParseJSON } from "./json-body";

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
  /** True when the provider sends no end-of-turn event, so the relay ends the
   *  turn when the student's next turn begins. */
  turnEndsOnInput?: boolean;
  /** True when the provider streams transcript fragments with no final, so the
   *  relay assembles them into one final per turn. */
  assemblesOutput?: boolean;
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

/**
 * GPT-Live, over its WebSocket surface.
 *
 * Two facts decide the shape of this mapping. The project key is held by our
 * relay, never by the browser, so the session is a relay like Gemini's - the
 * difference is that the provider authenticates the socket with a bearer header
 * instead of a minted token. And the model is full duplex: it sends no
 * interruption event and no end-of-turn event, only transcript fragments, so
 * the relay assembles a turn and decides when one ended (`turnEndsOnInput`,
 * `assemblesOutput`).
 */
export function parseOpenAiFrame(raw: string): VoiceEvent[] {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return [];
  }
  if (!data || typeof data !== "object") return [];
  const type = typeof data.type === "string" ? data.type : "";
  const delta = typeof data.delta === "string" ? data.delta : "";
  switch (type) {
    case "session.started":
      return [{ type: "ready" }];
    case "session.input_transcript.delta":
      return delta ? [{ type: "input.partial", text: delta }] : [];
    case "session.output_transcript.delta":
      return delta ? [{ type: "output.partial", text: delta }] : [];
    case "session.output_audio.delta":
      // 24 kHz PCM16, base64, with no timing fields and no done event.
      return delta ? [{ type: "audio.out", audio: delta, mimeType: "audio/pcm;rate=24000" }] : [];
    case "error": {
      const error = data.error as { message?: unknown } | null;
      return [{ type: "error", message: typeof error?.message === "string" ? error.message : "Voice provider error" }];
    }
    default:
      // session.closed, delegation and context events: the relay's own close and
      // the app's own state cover them, and inventing an event here would be
      // saying the provider said something it did not.
      return [];
  }
}

const OPENAI_LIVE: VoiceProtocol = {
  id: "openai-live/1",
  setup: (target, frame) => ({
    type: "session.start",
    session: {
      model: target.modelId,
      instructions: frame.systemPrompt,
      audio: {
        format: { type: "audio/pcm", rate: 24_000 },
        output: { voice: target.voice },
      },
      // No backend: an OSCE patient needs no tools, and `null` selects client
      // delegation with nothing to delegate.
      delegation: null,
    },
  }),
  // GPT-Live takes added context as `session.instructions.append` and
  // `session.thinking.append` during a session; there is no replay frame, so a
  // reconnecting session starts clean and the app keeps its own transcript.
  history: () => null,
  audio: (base64) => ({ type: "session.input_audio.append", audio: base64 }),
  // No documented client event sends a typed user turn on this surface.
  text: () => null,
  // Full duplex: the model yields on its own, and the app stops its playback
  // queue. There is no cancel frame to send.
  interrupt: () => null,
  parse: parseOpenAiFrame,
  turnEndsOnInput: true,
  assemblesOutput: true,
};

export const VOICE_PROTOCOLS: Record<string, VoiceProtocol> = {
  [GEMINI_LIVE.id]: GEMINI_LIVE,
  [OPENAI_LIVE.id]: OPENAI_LIVE,
};

export function voiceProtocol(id: string): VoiceProtocol | null {
  return VOICE_PROTOCOLS[id] ?? null;
}

/**
 * What the wire-acceptance boundary decided about one client message.
 *
 * Three outcomes, not two, because there are two kinds of bad frame. A frame
 * that is not a shape we speak at all is a protocol error and the socket goes
 * with it. An empty microphone frame or a blank typed turn is junk that any
 * provider would reject or bill for, and it used to be dropped in the browser
 * before it was ever sent; now that the relay is the boundary, it is dropped
 * here, and the session carries on. Closing a student's exam call because one
 * capture frame came out empty would be a worse bug than forwarding it.
 */
export type ClientFrameRead =
  | { kind: "frame"; frame: VoiceClientFrame }
  | { kind: "drop" }
  | { kind: "reject" };

/** Ceiling for any one piece of client text — the setup prompt, a history
 *  turn, a typed turn. One number for all three: each is forwarded to the
 *  provider as model input inside a session billed by the minute, so an
 *  unbounded one is unbounded input cost the ceiling timer cannot see. */
const VOICE_TEXT_MAX_CHARS = 20_000;

/** Ceiling for the whole replayed history. Sixty turns at the per-turn
 *  cap was 1.2M chars of model input in one setup frame; a real OSCE
 *  transcript tail is a few thousand. */
export const VOICE_HISTORY_MAX_CHARS = 60_000;

/** One microphone frame: the capture worklet posts 2048 samples
 *  (~4 KB decoded). 256 KB is generous headroom for a different
 *  chunking and still bounds what one frame can make the relay parse
 *  and forward. */
export const VOICE_AUDIO_FRAME_MAX_BYTES = 262_144;

/**
 * Per-session volume budgets, enforced by the relay.
 *
 * The ceiling timer bounds how LONG a session runs; it cannot see how
 * MUCH a client pushes through it. A socket flooding audio faster
 * than realtime, or typed turns at the 20k cap in a loop, buys model
 * input the per-minute price never described. Audio is PCM16 mono at
 * `inputRate`, so realtime is `inputRate * 2` bytes a second: the
 * budget is the session's seconds at 1.25x realtime (clock skew and
 * jitter bursts) plus ten seconds of slack. Text is the setup prompt
 * and history (already capped above) plus typed turns at a pace no
 * typist reaches.
 */
export function voiceAudioBudgetBytes(maxSeconds: number, inputRate: number): number {
  return Math.floor(inputRate * 2 * (Math.ceil(maxSeconds * 1.25) + 10));
}

export function voiceTextBudgetChars(maxSeconds: number): number {
  return VOICE_TEXT_MAX_CHARS + VOICE_HISTORY_MAX_CHARS + 10_000 + maxSeconds * 100;
}

/** Decoded size of a base64 payload, without decoding it. */
export function base64DecodedBytes(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, (base64.length / 4) * 3 - padding);
}

/** Frame fields read by exact spelling where ignoring a case variant
 *  silently changes the conversation: `Transcripts` beside a setup
 *  read as transcripts-off, and a history turn's `Role` was filtered
 *  out, dropping the turn without a word. Named here, at the seam
 *  that reads them; the main table deliberately omits "text"/"audio",
 *  which content data may carry. */
const VOICE_FRAME_FIELDS = [
  "audio", "history", "role", "systemPrompt", "text", "transcripts", "type",
] as const;

/** A client frame from the wire. This is the one place a client's message is
 *  judged, so a provider added later inherits every guard here. */
export function readClientFrame(raw: string): ClientFrameRead {
  if (typeof raw !== "string" || raw.length > 2_000_000) return { kind: "reject" };
  let data: Record<string, unknown>;
  try {
    // The shared refusal scan, like every request body (rounds
    // 82-87): bare JSON.parse read a duplicate "type" or
    // "systemPrompt" last-value-wins, so the frame the relay acted
    // on was not the frame a first-value reader — or the client's
    // own log — believed was sent, and nesting was unbounded. The
    // scan skips string values natively, so an audio frame's base64
    // costs an indexOf walk, not a JS loop. A refusal is a protocol
    // error: reject, and the relay closes the socket.
    data = safeParseJSON(raw, 32, VOICE_FRAME_FIELDS) as Record<string, unknown>;
  } catch {
    return { kind: "reject" };
  }
  if (!data || typeof data !== "object") return { kind: "reject" };
  const type = data.type;
  if (type === "setup") {
    const prompt = typeof data.systemPrompt === "string" ? data.systemPrompt : "";
    if (!prompt || prompt.length > VOICE_TEXT_MAX_CHARS) return { kind: "reject" };
    // Present-but-invalid refuses, absent stays absent: `transcripts:
    // "true"` used to negotiate transcripts off, and a history the
    // filter could not read was dropped turn by turn, so a reconnect
    // restored a conversation with pieces silently missing. The
    // 60-turn tail cap stays — that one is a stated bound, and the
    // client sends its whole transcript.
    if (data.transcripts !== undefined && typeof data.transcripts !== "boolean") return { kind: "reject" };
    if (data.history !== undefined && !Array.isArray(data.history)) return { kind: "reject" };
    const turns = (data.history ?? []) as unknown[];
    const readable = (turn: unknown): turn is { role: "user" | "model"; text: string } =>
      !!turn && typeof turn === "object" && !Array.isArray(turn) &&
      typeof (turn as any).text === "string" &&
      ((turn as any).role === "user" || (turn as any).role === "model");
    if (!turns.every(readable)) return { kind: "reject" };
    const history = turns.slice(-60);
    if (history.some((turn) => turn.text.length > VOICE_TEXT_MAX_CHARS)) return { kind: "reject" };
    if (history.reduce((sum, turn) => sum + turn.text.length, 0) > VOICE_HISTORY_MAX_CHARS) {
      return { kind: "reject" };
    }
    return { kind: "frame", frame: { type, systemPrompt: prompt, transcripts: data.transcripts === true, history } };
  }
  if (type === "audio.in") {
    if (typeof data.audio !== "string") return { kind: "reject" };
    // An empty frame carries no samples: no provider can use it, and some will
    // end the session over it.
    if (!data.audio) return { kind: "drop" };
    // The payload is base64 PCM or it is not audio: forwarding a
    // non-base64 string handed the provider a frame whose error
    // ended the session, where refusing here names the bad frame.
    if (data.audio.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data.audio)) return { kind: "reject" };
    if (base64DecodedBytes(data.audio) > VOICE_AUDIO_FRAME_MAX_BYTES) return { kind: "reject" };
    return { kind: "frame", frame: { type, audio: data.audio } };
  }
  if (type === "text.in") {
    if (typeof data.text !== "string" || data.text.length > VOICE_TEXT_MAX_CHARS) return { kind: "reject" };
    // Whitespace is not a turn: it would start one and say nothing.
    if (!data.text.trim()) return { kind: "drop" };
    return { kind: "frame", frame: { type, text: data.text } };
  }
  if (type === "interrupt") return { kind: "frame", frame: { type } };
  return { kind: "reject" };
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
