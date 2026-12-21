import { describe, expect, it } from "vitest";
import {
  buildSetup,
  findVoiceModel,
  geminiTokenWindows,
  GEMINI_TOKEN_MAX_MS,
  historyFrame,
  parseFrame,
  planVoiceSession,
  readClientFrame,
  setupFrame,
  usageFromMetadata,
  voiceProtocol,
} from "../../../ai-worker/src/voice.ts";
import { VOICE_PROTOCOLS } from "../voice-protocol";
// Transcribed from OpenAI's published event shapes on 21 Dec 2026, not captured
// from a live session: there is no OpenAI key in this environment. Every frame
// here is one the docs show; the file says so in each entry's note.
import openAiFixture from "./fixtures/openai-live-1.2.documented.json";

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

/* ── The second provider ────────────────────────────────────────────────── */

describe("voice adapter: GPT-Live", () => {
  const entry = findVoiceModel("openai/gpt-live-1.2")!;
  const request = { userId: "u1", funding: "instance" as const, feature: "voice", model: entry.id, maxSeconds: 600 };

  it("is a catalog row with its own rate, voices and transport", () => {
    expect(entry).toBeTruthy();
    expect(entry.provider).toBe("openai");
    expect(entry.model).toBe("gpt-live-1.2");
    // $0.05/minute, and 24 kHz in both directions.
    expect(entry.priceMicrosPerMin).toBe(50_000);
    expect(entry.inputRate).toBe(24_000);
    expect(entry.outputRate).toBe(24_000);
    expect(entry.voices.length).toBeGreaterThan(0);
    expect(entry.transport).toBe("relay");
  });

  it("plans a relay session that authenticates the socket, without minting anything", async () => {
    let fetched = 0;
    const fakeFetch = (async () => {
      fetched += 1;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const plan = await planVoiceSession(entry, "sk-test-key", request, fakeFetch);

    // No token to mint: the key authenticates the socket the relay opens.
    expect(fetched).toBe(0);
    expect(plan.transport).toBe("relay");
    expect(plan.protocol).toBe("openai-live/1");
    expect(plan.upstreamUrl).toBe("wss://api.openai.com/v1/live/sessions");
    expect(plan.upstreamHeaders?.authorization).toBe("Bearer sk-test-key");
    expect(plan.descriptor).toMatchObject({ inputRate: 24_000, outputRate: 24_000, voice: "marin" });
    // The key itself is not part of anything the browser receives.
    expect(JSON.stringify(plan.descriptor)).not.toContain("sk-test-key");
  });

  it("refuses a provider with no adapter instead of guessing", async () => {
    const orphan = { ...entry, provider: "workers-ai" as const, id: "workers-ai/some-live-model" };
    await expect(planVoiceSession(orphan, "k", { ...request, model: orphan.id }, fetch as unknown as typeof fetch)).rejects.toThrow(
      "workers-ai: no voice adapter",
    );
  });

  it("maps the provider's documented frames to normalized events", () => {
    const openai = VOICE_PROTOCOLS["openai-live/1"];
    for (const entryOfFixture of openAiFixture) {
      expect(openai.parse(entryOfFixture.frame), entryOfFixture.note).toEqual(entryOfFixture.expect);
    }
  });

  it("builds the setup message the provider's own example shows", () => {
    const openai = VOICE_PROTOCOLS["openai-live/1"];
    const frame = openai.setup(
      { modelId: "gpt-live-1.2", voice: "marin" },
      { type: "setup", systemPrompt: "You are the patient.", transcripts: true, history: [] },
    ) as any;
    expect(frame.type).toBe("session.start");
    expect(frame.session.model).toBe("gpt-live-1.2");
    expect(frame.session.instructions).toBe("You are the patient.");
    expect(frame.session.audio.format).toEqual({ type: "audio/pcm", rate: 24_000 });
    expect(frame.session.audio.output.voice).toBe("marin");
    // No backend: client delegation with nothing to delegate.
    expect(frame.session.delegation).toBeNull();
  });

  it("sends microphone audio and declines frames this surface has no event for", () => {
    const openai = VOICE_PROTOCOLS["openai-live/1"];
    expect(openai.audio("AAECAwQ=", 24_000)).toEqual({ type: "session.input_audio.append", audio: "AAECAwQ=" });
    // No typed-turn event and no cancel frame are documented; saying so is
    // better than inventing one.
    expect(openai.text("hello")).toBeNull();
    expect(openai.interrupt()).toBeNull();
    expect(openai.history({ type: "setup", systemPrompt: "p", transcripts: true, history: [{ role: "user", text: "hi" }] })).toBeNull();
  });

  it("tells the relay that this provider leaves turn assembly to us", () => {
    const openai = VOICE_PROTOCOLS["openai-live/1"];
    const gemini = VOICE_PROTOCOLS["gemini-live/1"];
    expect(openai.assemblesOutput).toBe(true);
    expect(openai.turnEndsOnInput).toBe(true);
    // Gemini sends its own turnComplete and its own finished transcript, so the
    // relay must not assemble a second one.
    expect(gemini.assemblesOutput).toBeUndefined();
    expect(gemini.turnEndsOnInput).toBeUndefined();
  });
});

describe("voice adapter: the wire-acceptance boundary", () => {
  // One place judges a client message, so a provider wired later inherits these
  // without its own copy of them.

  it("drops an empty microphone frame and a blank typed turn", () => {
    expect(readClientFrame(JSON.stringify({ type: "audio.in", audio: "" }))).toEqual({ kind: "drop" });
    expect(readClientFrame(JSON.stringify({ type: "text.in", text: "" }))).toEqual({ kind: "drop" });
    expect(readClientFrame(JSON.stringify({ type: "text.in", text: "   \n\t " }))).toEqual({ kind: "drop" });
  });

  it("accepts the frames a session actually sends", () => {
    expect(readClientFrame(JSON.stringify({ type: "audio.in", audio: "AAECAwQ=" }))).toEqual({
      kind: "frame",
      frame: { type: "audio.in", audio: "AAECAwQ=" },
    });
    expect(readClientFrame(JSON.stringify({ type: "text.in", text: "Does it hurt now?" }))).toEqual({
      kind: "frame",
      frame: { type: "text.in", text: "Does it hurt now?" },
    });
    expect(readClientFrame(JSON.stringify({ type: "interrupt" }))).toEqual({
      kind: "frame",
      frame: { type: "interrupt" },
    });
  });

  it("rejects a shape no provider speaks, rather than dropping it quietly", () => {
    expect(readClientFrame("not json")).toEqual({ kind: "reject" });
    expect(readClientFrame(JSON.stringify({ type: "audio.in" }))).toEqual({ kind: "reject" });
    expect(readClientFrame(JSON.stringify({ type: "text.in", text: 42 }))).toEqual({ kind: "reject" });
    expect(readClientFrame(JSON.stringify({ type: "setup", systemPrompt: "" }))).toEqual({ kind: "reject" });
    expect(readClientFrame(JSON.stringify({ type: "nope" }))).toEqual({ kind: "reject" });
  });
});

describe("voice adapter: Google's path is the wire it was", () => {
  // Golden frames, taken from what osce-studio/index.tsx sent before the seam
  // existed (dev 3f21aa7: ws.onopen, and the setupComplete handler). The seam
  // moved this construction; it was not allowed to change it.
  const target = { modelId: "gemini-4-live", voice: "Aoede" };
  const frame = (transcripts: boolean, history: Array<{ role: "user" | "model"; text: string }> = []) =>
    ({ type: "setup" as const, systemPrompt: "You are the patient.", transcripts, history });

  it("builds the setup frame the component built, transcripts off", () => {
    expect(VOICE_PROTOCOLS["gemini-live/1"].setup(target, frame(false))).toEqual({
      setup: {
        model: "models/gemini-4-live",
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } } },
          temperature: 1.0,
        },
        systemInstruction: { parts: [{ text: "You are the patient." }] },
      },
    });
  });

  it("adds the transcription objects only when transcripts were asked for", () => {
    const setup = VOICE_PROTOCOLS["gemini-live/1"].setup(target, frame(true)) as any;
    // Same order the component wrote them in, so the frame is identical on the
    // wire and not merely equivalent.
    expect(Object.keys(setup.setup)).toEqual([
      "model",
      "generationConfig",
      "systemInstruction",
      "inputAudioTranscription",
      "outputAudioTranscription",
    ]);
  });

  it("builds the history frame the setupComplete handler built", () => {
    expect(
      VOICE_PROTOCOLS["gemini-live/1"].history(
        frame(true, [
          { role: "user", text: "It hurts here." },
          { role: "model", text: "Since when?" },
        ]),
      ),
    ).toEqual({
      clientContent: {
        turns: [
          { role: "user", parts: [{ text: "It hurts here." }] },
          { role: "model", parts: [{ text: "Since when?" }] },
        ],
        turnComplete: false,
      },
    });
    // The component sent nothing at all when there was no history.
    expect(VOICE_PROTOCOLS["gemini-live/1"].history(frame(true))).toBeNull();
  });

  it("dispatches to the same functions, not copies of them", () => {
    const gemini = VOICE_PROTOCOLS["gemini-live/1"];
    expect(gemini.setup).toBe(setupFrame);
    expect(gemini.history).toBe(historyFrame);
    expect(gemini.parse).toBe(parseFrame);
    // And the relay reaches them through the registry, so this identity is what
    // a session actually runs.
    expect(voiceProtocol("gemini-live/1")).toBe(gemini);
  });
});
