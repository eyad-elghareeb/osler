import { describe, expect, it } from "vitest";
import {
  buildSetup,
  findVoiceModel,
  geminiTokenWindows,
  GEMINI_TOKEN_MAX_MS,
  parseFrame,
  planVoiceSession,
  usageFromMetadata,
} from "../../../ai-worker/src/voice.ts";
import { VOICE_PROTOCOLS } from "../voice-protocol";

// The seam's two halves, against a recorded Gemini Live handshake: the setup
// message a relay would send, and the frames it would receive. Pure functions,
// so this is the whole proof - there is no socket and no provider in the test.
//
// The frames below are the shapes the current client handles in
// osce-studio/index.tsx: setupComplete, input/output transcription, a model turn
// carrying base64 PCM16, `interrupted`, and `turnComplete`.

const setupComplete = JSON.stringify({ setupComplete: {} });
const inputPartial = JSON.stringify({
  serverContent: { inputTranscription: { text: "I have had the pain for" } },
});
const inputFinal = JSON.stringify({
  serverContent: { inputTranscription: { text: "I have had the pain for three days.", finished: true } },
});
const modelTurn = JSON.stringify({
  serverContent: {
    modelTurn: {
      parts: [
        { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAECAwQ=" } },
        { text: "ignored: not audio" },
      ],
    },
  },
});
const interrupted = JSON.stringify({ serverContent: { interrupted: true } });
const turnComplete = JSON.stringify({ serverContent: { turnComplete: true } });
const errorFrame = JSON.stringify({ error: { message: "API key not valid" } });

describe("voice adapter: upstream frames to normalized events", () => {
  it("reports the session ready once the provider accepts the setup", () => {
    expect(parseFrame(setupComplete)).toEqual([{ type: "ready" }]);
  });

  it("keeps partial and final input transcription apart", () => {
    expect(parseFrame(inputPartial)).toEqual([{ type: "input.partial", text: "I have had the pain for" }]);
    expect(parseFrame(inputFinal)).toEqual([
      { type: "input.final", text: "I have had the pain for three days." },
    ]);
  });

  it("carries audio and drops the parts that are not audio", () => {
    expect(parseFrame(modelTurn)).toEqual([
      { type: "audio.out", audio: "AAECAwQ=", mimeType: "audio/pcm;rate=24000" },
    ]);
  });

  it("maps interruption and end of turn", () => {
    expect(parseFrame(interrupted)).toEqual([{ type: "interrupted" }]);
    expect(parseFrame(turnComplete)).toEqual([{ type: "turn.end" }]);
  });

  it("surfaces a provider error instead of dropping the frame", () => {
    expect(parseFrame(errorFrame)).toEqual([{ type: "error", message: "API key not valid" }]);
  });

  it("ignores a frame that is not JSON, and one with nothing in it", () => {
    expect(parseFrame("not json")).toEqual([]);
    expect(parseFrame(JSON.stringify({ serverContent: {} }))).toEqual([]);
  });
});

describe("voice adapter: what a relay sends", () => {
  const entry = findVoiceModel("google/gemini-4-live")!;

  it("builds the setup message from the descriptor, not from a component", () => {
    const descriptor = {
      provider: "google" as const,
      model: entry.id,
      modelId: entry.model,
      voice: "Aoede",
      inputRate: entry.inputRate,
      outputRate: entry.outputRate,
      transcripts: entry.transcripts,
      maxSeconds: 600,
    };
    const setup = buildSetup(descriptor, "You are the patient.", { transcripts: true }) as any;
    expect(setup.setup.model).toBe("models/gemini-4-live");
    expect(setup.setup.generationConfig.responseModalities).toEqual(["AUDIO"]);
    expect(setup.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Aoede");
    expect(setup.setup.systemInstruction.parts[0].text).toBe("You are the patient.");
    expect(setup.setup.inputAudioTranscription).toEqual({});
    expect(setup.setup.outputAudioTranscription).toEqual({});
  });

  it("leaves transcription out unless it was asked for", () => {
    const descriptor = {
      provider: "google" as const,
      model: entry.id,
      modelId: entry.model,
      voice: "Charon",
      inputRate: 16_000,
      outputRate: 24_000,
      transcripts: "opt-in" as const,
      maxSeconds: 600,
    };
    const setup = buildSetup(descriptor, "prompt", { transcripts: false }) as any;
    expect(setup.setup.inputAudioTranscription).toBeUndefined();
    expect(setup.setup.outputAudioTranscription).toBeUndefined();
  });

  it("encodes one audio frame at the descriptor's input rate", () => {
    const gemini = VOICE_PROTOCOLS["gemini-live/1"];
    expect(gemini.audio("AAECAwQ=", 16_000)).toEqual({
      realtimeInput: { audio: { data: "AAECAwQ=", mimeType: "audio/pcm;rate=16000" } },
    });
    // Gemini has no client-side cancel frame; the adapter says so rather than
    // inventing one.
    expect(gemini.interrupt()).toBeNull();
    expect(gemini.text("hello")).toEqual({
      clientContent: { turns: [{ role: "user", parts: [{ text: "hello" }] }], turnComplete: true },
    });
  });
});

describe("voice adapter: session creation", () => {
  const entry = findVoiceModel("google/gemini-4-live")!;
  const request = { userId: "u1", funding: "instance" as const, feature: "voice", model: entry.id, maxSeconds: 600 };

  it("mints a single-use token and hands back a complete URL", async () => {
    const calls: Array<{ url: string; body: any; key: string | null }> = [];
    const fakeFetch = (async (input: any, init: any) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")),
        key: init?.headers?.["x-goog-api-key"] ?? null,
      });
      return new Response(JSON.stringify({ name: "ephemeral-abc" }), { status: 200 });
    }) as unknown as typeof fetch;

    const plan = await planVoiceSession(entry, "google-key", request, fakeFetch);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("/v1beta/auth_tokens");
    expect(calls[0].key).toBe("google-key");
    expect(calls[0].body.uses).toBe(1);
    // The plan is server-shaped: the transport says how the main worker should
    // reach the provider, and the URL carrying the credential never goes to a
    // browser.
    expect(plan.transport).toBe("relay");
    expect(plan.protocol).toBe("gemini-live/1");
    expect(plan.upstreamUrl).toContain("BidiGenerateContentConstrained");
    expect(plan.upstreamUrl).toContain("access_token=ephemeral-abc");
    expect(plan.credential).toBe("ephemeral-abc");
    // The descriptor is what the app reads instead of hardcoding 16k/24k.
    expect(plan.descriptor).toMatchObject({ inputRate: 16_000, outputRate: 24_000, voice: "Charon", maxSeconds: 600 });
  });

  it("refuses a voice the model does not have, rather than sending it", async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({ name: "t" }), { status: 200 })) as unknown as typeof fetch;
    const plan = await planVoiceSession(entry, "k", { ...request, voice: "NotAVoice" }, fakeFetch);
    expect(plan.descriptor.voice).toBe("Charon");
  });

  it("turns a refused mint into one sentence with no key material in it", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ error: { message: "API key not valid. key=google-key" } }), { status: 403 })) as unknown as typeof fetch;
    await expect(planVoiceSession(entry, "google-key", request, fakeFetch)).rejects.toThrow(
      "Gemini token service refused the request (403)",
    );
  });

  it("bounds the token's life by the session ceiling and by Google's maximum", () => {
    const short = geminiTokenWindows(600, 1_000_000);
    expect(new Date(short.expireTime).getTime() - 1_000_000).toBe(660_000);
    const long = geminiTokenWindows(3_600, 1_000_000);
    expect(new Date(long.expireTime).getTime() - 1_000_000).toBe(GEMINI_TOKEN_MAX_MS);
  });
});

describe("voice adapter: usage", () => {
  it("reads token counts from the frame the provider sends", () => {
    expect(
      usageFromMetadata({ usageMetadata: { promptTokenCount: 120, responseTokenCount: 40, cachedContentTokenCount: 20 } }),
    ).toEqual({ input: 120, output: 40, cachedInput: 20 });
  });

  it("answers zeros rather than throwing on a frame with no usage", () => {
    expect(usageFromMetadata({})).toEqual({ input: 0, output: 0, cachedInput: 0 });
  });
});
