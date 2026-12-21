# Voice providers: the seam the AI router does not have yet

Design note, 21 December 2026. Read-only round: this document is the deliverable, no
behaviour change ships with it.

The ask was "add a way to use other voice models from other providers like gpt live 1.2".
The first half of this note is what the code actually does today, because the answer to
"how do we add a provider" turns out not to be "extend the router". The router does not
own voice at all.

---

## 1. What exists today

### 1.1 Two AI paths, and only one of them goes through the router

**Path A, chat, goes through the router.**

```
browser  --POST /v1/ai/chat-->  main worker (osler-cloud)  --service binding-->  AI worker (osler-ai)  -->  provider
         ai-instance.ts         ai.ts:335 handleChat                               index.ts handleChat
```

- `cloudflare/ai-worker/` is the router: provider keys, the model catalog, the request
  builder, retries, the stream relay, the gateway headers.
- `cloudflare/worker/src/ai.ts`, `ai-policy.ts`, `ai-usage.ts` own identity, funding,
  quota, caps, the ledger and the admin routes.
- `docs/ai-gateway.md` is the written contract between the three pieces.
- Every provider on this path is spoken to in one shape: OpenAI chat-completions
  (`providers.ts:4-9`). Adding DeepSeek, OpenAI, Google AI Studio or Workers AI is a
  catalog row plus a base URL. That is a real seam, and it works.

**Path B, voice, does not touch the router.**

```
browser  --POST /v1/account/gemini/live-token-->  main worker  --POST auth_tokens-->  Google
         gemini-transport.ts:96                   index.ts:3747
browser  --WebSocket, Google's protocol, ephemeral token in the query string-->  generativelanguage.googleapis.com
         osce-studio/index.tsx:493
```

Nothing in `cloudflare/ai-worker/` is involved. There is no catalog row, no funding
decision, no cap, no ledger entry, no usage event. The voice path is a second AI
integration that happens to live in the same repo.

Consequences that matter for the ask:

1. **A second voice provider cannot be added by adding a catalog row.** The model id, the
   token mint, the socket URL, the setup message, the audio sample rates, the voice names
   and every event name are Google's, and they are spread across a route in the main
   worker and a 2,610-line React component.
2. **Voice is student-key-only.** `index.ts:3765` reads `users.gemini_api_key` and answers
   400 without it. There is no instance-funded voice path, unlike chat.
3. **Voice spend is not counted anywhere.** The mint route rate-limits
   (`gemini:live`) and writes nothing to the ledger. The client never reads
   `usageMetadata`. `ai_cost_micros_inst:*`, the caps and the usage chart all describe
   chat only.

### 1.2 Two key stores

| Store | Table / column | Used by | Encryption |
|---|---|---|---|
| Router keys | `ai_instance_keys`, `ai_user_keys` (`ai-worker/src/store.ts`) | chat, `/v1/ai/keys`, `/v1/admin/ai/instance-key` | `AI_KEY_ENCRYPTION_KEY` |
| Legacy Gemini key | `users.gemini_api_key` (`index.ts:3655-3690`) | Gemini proxy, Live token, qbank analysis, grading | `GEMINI_ENCRYPTION_KEY` |

A student can therefore hold an OpenAI key the router knows about and still have no way to
use it for voice, and hold a Gemini key the router has never heard of. Any voice seam has
to pick one store, and the honest choice is the router's, with a read-through to the
legacy column for `google` until the migration lands.

### 1.3 Where one provider's shape is assumed

This is the list the ask was really about. Every entry is a place a second voice provider
breaks something.

**Router contract and request building**

| Where | What is assumed |
|---|---|
| `contract.ts:34` | `body: Record<string, unknown>` is described as "OpenAI-shape body". It is the router's only request shape. |
| `providers.ts:17-21` | `DIRECT_BASES` — three providers, all reached at `/chat/completions`. |
| `providers.ts:56-57` | `stream` and `stream_options.include_usage` are set by the router; both are chat-completions fields. |
| `providers.ts:66-68` | `workers-ai` is refused without a gateway. |
| `providers.ts:78-85` | `ATTEMPT_TIMEOUT_MS = 90s`, `CALL_DEADLINE_MS = 100s`. A whole voice session is minutes; a request budget has no meaning for it. |
| `providers.ts:88-92` | `isRetryable` + `MAX_ATTEMPTS_PER_TARGET = 2`. Retrying a session is not a retry, it is a second bill. |

**Catalog and pricing**

| Where | What is assumed |
|---|---|
| `catalog.ts:15-44` | `ModelEntry` prices tokens per 1M (`priceIn`, `priceOut`, `priceCachedIn`), carries `maxOutputTokens`, `supportsVision`, peak windows. There is no duration price, no audio sample rate, no voice list, no "this is a live model" flag. |
| `catalog.ts:31`, `:103` | `native?: "gemini"` is declared and set on `google/gemini-3.5-flash-lite` — and **read nowhere**. Grep finds no consumer. The one place a second wire shape was anticipated is a dead field. |
| `catalog.ts:130` | `SUPPORTED_PROVIDERS` — chat providers only. |
| `contract.ts:44-48` | `Usage { input, output, cachedInput }` — tokens only. GPT-Live bills per second. |

**Usage, ledger and caps**

| Where | What is assumed |
|---|---|
| `ai-usage.ts:40` | `usageEventFrame` is an SSE sentinel appended to a text stream. A voice session has no stream to append to. |
| `ai-usage.ts:49` | `usageFromProvider` maps `prompt_tokens` / `completion_tokens` / cached counters. |
| `ai-policy.ts:73` | `AI_FEATURES` = tutor, explain, grade, osce, admin. No voice feature. `osce` (`:89`) is configured but **no client calls it** — the only feature the app sends is `tutor` (`ai-assistant.tsx:348`). |
| `ai-policy.ts:21-31`, `:33` | Caps are USD/day, USD/month, tokens/day. There is no minutes/day and nothing to meter a session against. |

**Voice path proper**

| Where | What is assumed |
|---|---|
| `worker/src/index.ts:293-305` | `LIVE_VOICE_MODELS` + `isSupportedLiveModel` — a hand-maintained allowlist that mirrors a client constant. |
| `worker/src/index.ts:3747-3800` | The mint route: Google's `auth_tokens`, `users.gemini_api_key`, `expireTime` 30 min, `newSessionExpireTime` 5 min. No ledger, no cap check. |
| `src/lib/osler/gemini-transport.ts:96` | `geminiLiveToken` — the client's assumption that a session begins with a minted token. |
| `osce-studio/index.tsx:493` | `new WebSocket(...GenerativeService.BidiGenerateContent...)` — the vendor host and method name, in the component. |
| `osce-studio/index.tsx:511-528` | The `setup` message: `generationConfig.responseModalities`, `speechConfig.voiceConfig.prebuiltVoiceConfig`, `inputAudioTranscription`. |
| `osce-studio/index.tsx:744` | `realtimeInput.audio` with `audio/pcm;rate=16000`. |
| `osce-studio/index.tsx:627` | `serverContent.modelTurn.parts[].inlineData` — audio arrives as inline parts. |
| `osce-studio/index.tsx:631-655` | `serverContent.interrupted` and `serverContent.turnComplete` are the interruption and end-of-turn signals. |
| `osce-studio/index.tsx:819` | Playback assumes base64 PCM16 with the rate in the mime type. |
| `osce-studio/index.tsx:449-453` | Voice names `"Charon"` / `"Aoede"` — Gemini prebuilt voices, chosen by patient gender. |
| `src/lib/osler/gemini-models.ts:37` | `GEMINI_LIVE_MODELS` is the app's only list of voice models; the settings picker writes it to `localStorage` (`ai-section.tsx:384`). Which voice model runs is a **student's local choice**, guarded by a server allowlist — not an admin setting, even though the instance pays. |

### 1.4 What the router cannot express today

Three gaps, in the order they bite:

1. **No live model kind.** `ModelEntry` describes a completion. Nothing says "this is a
   session that lasts minutes, speaks 24 kHz PCM, has named voices and bills by the
   second".
2. **No duration billing.** `estimateCostUsd` multiplies tokens by a per-1M rate. A
   $0.05/minute model has no row it could live in.
3. **No session in the contract.** `ChatRequest` is one request and one response stream.
   A session is open for minutes, is interrupted, and reports usage once, at close.

---

## 2. What "gpt live 1.2" actually is

Checked against OpenAI's own pages on 21 December 2026, not recalled.

**The name resolves.** GPT-Live-1.2 exists; model id `gpt-live-1.2`, announced 18 December
2026, three days before the request.

- Sources: <https://developers.openai.com/api/docs/models/gpt-live-1.2>,
  <https://openai.com/index/introducing-gpt-live-1-2>,
  <https://developers.openai.com/api/docs/guides/live>,
  <https://developers.openai.com/api/docs/guides/live-conversations>,
  <https://developers.openai.com/api/docs/guides/voice-websockets>,
  <https://developers.openai.com/api/docs/guides/voice-agents>,
  <https://developers.openai.com/api/docs/pricing>

**What it is.** A full-duplex voice model: it listens while it speaks, takes audio and
(optionally) video in, returns audio and text. "Full duplex" is the same property Gemini
Live has; the difference is the architecture. GPT-Live separates the *conversation* from
the *backend work*: reasoning and tools are delegated to another model or service
(`delegation.type: "client"` or `"responses"`). Omitted or `null` delegation selects
client mode, so a session that needs no tools can run with no backend at all — which is
what an OSCE patient role-play is.

**The models OpenAI ships for live voice right now**

| Model id | What it is | Billing |
|---|---|---|
| `gpt-live-1.2` | Full-duplex voice, live video input | $0.05/min audio, $0.07/min with video, $0.02/min standby, billed per second |
| `gpt-live-1.1` | Previous full-duplex voice, multilingual | same family |
| `gpt-live-1` | Original, **deprecated, shuts down 1 June 2027** | same family |
| `gpt-realtime-2.1` | Realtime API: speech, reasoning and tools in one session | tokens: audio $32 in / $64 out per 1M |
| `gpt-realtime-2.1-mini` | Cheaper Realtime | tokens: audio $10 in / $20 out per 1M |
| `gpt-realtime-translate` | Speech-to-speech translation | ~$0.034/min |
| `gpt-live-transcribe`, `gpt-realtime-whisper`, `gpt-transcribe` | Transcription only | $0.017/min and token rates |

So the family he named is not the Realtime API. GPT-Live and Realtime are two different
API surfaces with two different billing models, and the docs say so explicitly
("a specialized API surface distinct from the current Realtime S2S deployment").

**How you connect, and why it changes the design**

| | Gemini Live (today) | GPT-Live-1.2 |
|---|---|---|
| Endpoint | `wss://generativelanguage.googleapis.com/ws/...BidiGenerateContent` | `wss://api.openai.com/v1/live/sessions` |
| Auth | ephemeral token in the query string, or key; browser can connect directly | `Authorization: Bearer <project key>`; **the key stays on your server** |
| Session start | `setup` message from the client | `session.start` as the first message, or `POST /v1/live/sessions` (WebRTC, SDP exchange, HTTP 201) |
| Audio in | `realtimeInput.audio`, PCM16 **16 kHz** | `session.input_audio.append`, PCM16 **24 kHz** |
| Audio out | `serverContent.modelTurn.parts[].inlineData`, 24 kHz | `session.output_audio.delta`, 24 kHz, no timing fields, no done event |
| Interruption | `serverContent.interrupted` | no event: full duplex, the app owns its playback queue |
| End of turn | `serverContent.turnComplete` | no event: transcript deltas, app decides |
| Transcript | `inputTranscription` / `outputTranscription`, opt-in | `session.input_transcript.delta` / `session.output_transcript.delta` with `start_ms`/`end_ms` |
| Usage | `usageMetadata` (tokens), ignored by our client today | `session.closed.usage`, duration, cumulative snapshots — "do not add them together" |
| Browser-direct? | yes | not with the project key; the server creates the session |

That last row is the design pressure. Our current voice path is "mint a token, hand the
browser a URL". That pattern does not exist for GPT-Live: either our worker brokers the
WebRTC offer (`POST /v1/live/sessions`) and the browser talks to OpenAI over a peer
connection, or our worker holds a WebSocket and relays frames. A seam that only supports
"browser connects directly with a token" would exclude the provider he asked for.

**What it would cost.** An OSCE station is 480 s (`osce/gemini.ts:13`).

| Model | 8-minute station | Against the $0.25/student/day cap |
|---|---|---|
| `gemini-4-live` (today's default) | ~$0.18 (token rates: $0.005/min audio in, $0.018/min audio out) | fits |
| `gpt-live-1.2` | $0.40 | **1.6x the whole day's allowance, per station** |
| `gemini-live-duplex-1` | $0.72 | 2.9x |
| `gpt-realtime-2.1-mini` | token-metered, cheaper than 2.1 | depends on talk time |

Sources: OpenAI pricing page above; Google's page
<https://ai.google.dev/gemini-api/docs/pricing> for the Gemini Live rows.

This is the number that decides whether the second provider is usable at all: **a
duration-billed voice model makes one practice station cost more than the daily budget the
instance enforces on chat**, and today nothing counts it.

---

## 3. The seam

### 3.1 Principles

1. The **router owns the provider**. The app never learns a vendor's host, method name,
   event names or sample rates.
2. The **main worker keeps identity, funding, caps and the ledger** — the existing split,
   unchanged.
3. **Transport is a provider fact, not an app fact.** The seam must express "browser
   connects directly with a credential" and "browser connects to our worker" without the
   app branching on vendor.
4. **One normalized event protocol** between the app and the seam, whatever the transport.
5. **A session is metered like a session**: duration, not only tokens.

### 3.2 The interface, owned by the AI worker

```ts
// cloudflare/ai-worker/src/voice.ts

/** One open voice session, whichever provider is behind it. */
export interface VoiceSession {
  id: string;
  /** How the client reaches this session. The app switches on `transport`,
   *  never on `provider`. */
  connect: VoiceConnect;
  /** Provider-shaped: the adapter's own socket. Called by the router only. */
  open(handlers: VoiceUpstreamHandlers): Promise<void>;
  /** One base64 PCM16 frame from the student, at `connect.inputRate`. */
  audio(base64: string): void;
  /** A text turn, for a typed message in the same conversation. */
  text(turn: string): void;
  /** The student cut the model off. */
  interrupt(): void;
  close(): Promise<VoiceUsage>;
}

export type VoiceConnect =
  /** The browser opens a WebSocket itself, with a short-lived credential. */
  | { transport: "websocket"; url: string; credential: string; protocol: VoiceProtocolId }
  /** The browser sends an SDP offer to our worker and gets an answer back. */
  | { transport: "webrtc"; offerUrl: string; protocol: VoiceProtocolId }
  /** The browser opens a WebSocket to our worker; the worker holds the
   *  provider socket. */
  | { transport: "relay"; url: string; protocol: VoiceProtocolId };

export interface VoiceDescriptor {
  provider: string;
  model: string;          // catalog id, e.g. "openai/gpt-live-1.2"
  voice: string;          // provider voice name, resolved by the adapter
  inputRate: number;      // Hz the app must capture at
  outputRate: number;     // Hz the app must play at
  transcripts: boolean;
  maxSeconds: number;     // the cap the mint was priced against
}
```

And the normalized events, `osler-voice/1`:

| Event | Meaning |
|---|---|
| `ready` | session accepted, audio may flow |
| `input.partial` / `input.final` | the student's speech as text |
| `output.partial` / `output.final` | the model's speech as text |
| `audio.out` | base64 PCM16 at `outputRate` |
| `speech.start` / `speech.end` | the model started or stopped speaking |
| `interrupted` | playback must stop now; what was said so far is final |
| `turn.end` | the model's turn is over |
| `usage` | `{ durationMs, tokens?, costUsd }`, once, at close |
| `error` | `{ code, message, retryable }` |

Every row is a place where the two providers disagree and the adapter decides, so the app
stops caring.

### 3.3 Where the seam lives

```
browser                    main worker                      AI worker
────────                   ───────────                      ─────────
POST /v1/ai/voice/session ──> identity, funding,      ──>  resolve key, pick adapter,
                              caps, allowance,             mint/connect, return
                              max-seconds check            VoiceConnect + VoiceDescriptor
<── { sessionId, connect, descriptor, allowance }

then, by transport:
  websocket  browser ──────────────────────────────────────> provider (Gemini today)
  relay      browser ──> AI worker /voice/:id (Durable Object) ──> provider
  webrtc     browser ──POST /v1/ai/voice/:id/offer──> AI worker ──> POST /v1/live/sessions
             browser <════ media + oai-events data channel ════> provider

at close: usage event ──> main worker ledger (micros + voice ms)
```

The relay transport reuses what the repo already has: `realtime-hub.ts` shows the
Durable Object + `WebSocketPair` + `setWebSocketAutoResponse("ping","pong")` pattern
already in production for sync.

### 3.4 Gemini through the seam, unchanged behaviour

| Seam call | Today's code |
|---|---|
| `resolveKey(user, "google", funding)` | `users.gemini_api_key` read at `index.ts:3765`; read-through until the store migrates |
| mint | `POST auth_tokens` with `uses:1`, `expireTime`, `newSessionExpireTime` (`index.ts:3776-3800`) |
| `connect` | `{ transport: "websocket", url: "wss://…BidiGenerateContentConstrained", credential: token, protocol: "gemini-live/1" }` |
| `audio` | `realtimeInput.audio` — adapter builds it, app sends opaque frames |
| `interrupt` | `clientContent`/playback stop; adapter maps `serverContent.interrupted` → `interrupted` |
| `close` | `usageMetadata` → `usage` (this is new: today it is dropped) |

### 3.5 GPT-Live through the seam

| Seam call | Implementation |
|---|---|
| `resolveKey(user, "openai", funding)` | `ai_user_keys` / `ai_instance_keys`, already present |
| `connect` | `{ transport: "relay", url: "/v1/ai/voice/:id" }` first (cheap in our stack), `{ transport: "webrtc", offerUrl }` as the better end state |
| session start | adapter sends `session.start` with `model: "gpt-live-1.2"`, `audio: { format: { type: "audio/pcm", rate: 24000 }, output: { voice } }`, `instructions` from `buildPatientSysPrompt`, `delegation: null` (client mode, no backend) |
| `audio` | `session.input_audio.append` |
| `audio.out` | `session.output_audio.delta` → `audio.out` |
| transcripts | `session.input_transcript.delta` / `session.output_transcript.delta` → `input.*` / `output.*` |
| `interrupt` | adapter emits `interrupted` locally and mutes input (`session.input_audio.mute`) while the app flushes its queue; GPT-Live has no interrupt event to wait for |
| `turn.end` | synthesized from output transcript gaps; the provider sends no turn-complete |
| `close` | `session.close`, wait for `session.closed`, read `usage` (duration) |

Two honest costs of the relay: one extra hop for every audio frame in both directions,
and Durable Object duration for the length of the session. The WebRTC route removes both
and adds browser echo cancellation, at the price of an `RTCPeerConnection` + data-channel
path in the app. That is a follow-up, not a prerequisite.

### 3.6 Catalog, contract and policy changes

- `ModelEntry` gains a discriminated shape:
  `kind: "chat" | "live"`, and for live: `billing: { perMinuteAudio, perMinuteVideo?, perMinuteStandby? }`,
  `audio: { inputRate, outputRate }`, `voices: string[]`, `supportsVideo`, `transcripts: "always" | "opt-in"`.
  A live row cannot carry token prices; a chat row cannot carry a per-minute price.
- `Usage` becomes `{ input?, output?, cachedInput?, durationMs?, videoMs? }`, and
  `estimateCostUsd` picks the meter from the row's `kind`. One function, two meters.
- `AI_FEATURES` gains `voice`. The `osce` row that nobody calls can then be retired or
  kept as the text-grading feature it actually is.
- `Caps` gains `instanceVoiceMinutesPerDay` and `studentVoiceMinutesPerDay`; the allowance
  gains `voiceMinutesPerDay`. Defaults should be derived from money, not guessed: at
  $0.05/min, $0.25/day is five minutes.
- The ledger gains `ai_voice_ms_inst:<id>` / `ai_voice_ms_own:<id>` next to the existing
  counters, so the usage chart can show voice next to chat without a second table.

### 3.7 The part that will break quietly

**Enforcement, not accounting.** For a `websocket` (direct) transport the worker can price
and refuse a session at mint time, and can bound the credential's life — Google's
`expireTime` is 30 minutes — but it cannot stop a session that runs past the allowance.
The client timer is a courtesy; a modified client bills the instance until the token dies.

- `relay` and `webrtc` transports can enforce: the DO or the SDP broker holds the session
  and closes it at `maxSeconds`.
- A direct transport can only meter after the fact. If the second provider is
  instance-funded, it should not be offered over a direct transport.

That asymmetry is the single most important thing to decide before writing code, because
it decides whether `maxSeconds` is a promise or a hope.

---

## 4. Cost of routing today's path through the seam, with no behaviour change

Ordered, each step independently shippable and testable:

1. **AI worker: add `voice.ts` + `adapters/gemini-live.ts`, `POST /voice/session`,
   `GET /voice/:id`, and the catalog's first live row (`google/gemini-4-live`).**
   Bump `AI_CONTRACT_VERSION` to 2 — the contract header already refuses an unknown
   version (`ai-worker/src/index.ts:142`), so a half-deployed pair fails loudly instead of
   misreading. No app change yet.
2. **Main worker: `POST /v1/ai/voice/session`** — the same shape as `handleChat`: resolve
   funding from `ai-policy`, check caps, call the worker over the binding, return
   `{ sessionId, connect, descriptor }`. Keep `/v1/account/gemini/live-token` alive and
   delegating to it so no client breaks mid-rollout.
3. **App: extract the protocol from `osce-studio/index.tsx` into `src/lib/osler/voice/`**
   — a `VoiceSession` client that takes a `VoiceConnect` + `VoiceDescriptor` and emits
   `osler-voice/1` events. `osce-studio` keeps only UI state. This is a move, not a
   rewrite: `handleLiveMessage`, `sendLiveAudioFrame`, `playLiveAudio`, `startLiveMic`
   and `stopGeminiLive` move nearly verbatim behind the `gemini-live/1` adapter, which is
   the point — the adapter is where the vendor's names live, and it is one file instead of
   a 2,610-line component.
4. **Meter it.** The client sends `usage` at close; the main worker writes
   `ai_voice_ms_*` and `ai_cost_micros_*`. From this commit on, voice appears in the usage
   chart and counts against the caps.
5. **Settings:** the live model becomes an admin feature row (`ai.features.voice`), with
   the student's local picker kept only as an override when the student funds the session.

What stays byte-identical through 1-3: the Google host, the token mint semantics, the
setup message, 16 kHz in / 24 kHz out, the voice names, the transcript opt-in flag, the
error toasts (`live-errors.ts` stays as it is, fed by normalized errors). The user sees no
change and the audio path is the same direct socket.

Risk, named:

- The `osce-studio` extraction is the risky commit — it touches the one surface where a
  mistake is audible. It should land with the recorded-handshake test
  (`live-token.test.ts` already proves the mint's shape) plus a manual voice pass, and it
  is a separate commit from anything that changes behaviour.
- The catalog's live row must not be reachable from `/v1/ai/chat`: a chat request naming a
  live model has to be refused, or `max_tokens` gets clamped onto a session id.
- `native: "gemini"` should either be deleted or made real. Leaving it declared and unread
  is how the next person concludes Google's native shape is already supported.

What cannot be proved in this box: any of it end to end. There is no Google or OpenAI key
here, no Worker runtime, and no browser. The design can be reviewed, the tests can be
written against recorded frames, and the first live call stays a hand-run smoke test — the
same standing caveat the DeepSeek path already carries (`catalog.ts:44-48`).

---

## 5. Open questions

1. **Which provider pays, and by which transport?** If GPT-Live is instance-funded, it
   needs `relay` or `webrtc` so `maxSeconds` is enforceable. If it is student-key-only
   (like voice today), a direct transport is acceptable.
2. **Does the instance want a second voice provider at 2.2x the price per station?** The
   comparison above is the decision input; the seam only makes the choice cheap to take.
3. **Student-local voice model picker.** It exists today, guarded by a server allowlist.
   With the instance paying, the admin should own it. This is a product call, not a
   technical one.
4. **Does the OSCE examiner/patient role-play survive a provider change?** The prompts are
   plain text (`buildPatientSysPrompt`), so yes in principle; the risk is behavioural
   (voice, pacing, Arabic/English code-switching), and it needs a listening pass, not a
   test.

## 6. Not in this round

No code, no branch beyond this document, no deploy, no merge. The next commit after this
one is step 1 above.

---

## 7. Status after step 1 (branch `feat/voice-provider-seam`)

Landed:

- `cloudflare/ai-worker/src/voice.ts` — the catalog of live models, the token
  mint, the descriptor a client follows, and the two halves of a relay's
  translation (`buildSetup`, `parseFrame`). `POST /voice/session` is the one
  entry point.
- `cloudflare/worker/src/voice.ts` — `POST /v1/ai/voice/session` (funding,
  ceiling, cap check, session row) and `POST /v1/ai/voice/:id/usage` (idempotent
  close, duration clamped three ways, cost priced from the row, ledger written).
- `cloudflare/worker/src/ai-policy.ts` — `ai.voice`: enabled, model,
  `maxSecondsPerSession`, `minutesPerDayPerStudent`, `priceMicrosPerMin`. Every
  number is configuration; the shipped values are defaults.
- The app — `voiceSession()` and `reportVoiceUsage()` in
  `gemini-transport.ts`; the OSCE surface takes its model id, voice and sample
  rates from the descriptor and reports the session's duration once, on close.
  `geminiLiveToken()` is gone from the client.
- `/v1/account/gemini/live-token` — unchanged in shape, now a shim over the same
  mint, student-funded only.
- Tests — 31 new: the adapter against a recorded handshake, the settings, and
  the route's refusals and metering.

Then step 2, the transport:

- `cloudflare/worker/src/voice-relay.ts` — one Durable Object per session. It
  holds the provider socket, translates `osler-voice/1` both ways, and sets an
  alarm at the session's ceiling: when it fires, both sides close and the bill
  is written. A client that disappears is billed the same way. The credential
  never reaches the browser.
- `cloudflare/worker/src/voice-protocol.ts` — the shared translation and the
  ledger names, imported by both workers.
- Voice's own budget: `usdPerDay`, `usdPerDayPerStudent`,
  `minutesPerDayPerStudent`, and its own counters, so a station and an
  explanation no longer spend each other's allowance.
- The app speaks `osler-voice/1` on the relay and keeps the provider's own
  frames only for the device-key offline path.

Then the admin screen:

- `GET /v1/admin/ai/voice` (catalog + settings in one answer) and
  `GET /voice/models` on the AI worker, so the panel has no second price list.
- The model and the rate are one control: picking a model writes its rate, and
  a rate that differs from the catalog says what that means per station.
- `src/lib/osler/voice-budget.ts` turns the ceilings into stations and names the
  one that binds first, with `scripts/test-voice-budget.mjs` in the build chain.
- The admin's model wins over a student's local pick whenever the instance pays.

Then the second provider:

- `voice-protocol.ts` became a registry of `VoiceProtocol` objects
  (`gemini-live/1`, `openai-live/1`), so a new provider is a mapping and not a
  branch in the relay.
- `openai/gpt-live-1.2` is a catalog row: 24 kHz both ways, $0.05/minute,
  transport `relay`, protocol `openai-live/1`. The plan needs no mint - the
  project key authenticates the socket the relay opens, and the key never leaves
  the server.
- The funding provider follows the selected model: an OpenAI model on an
  instance with only a Google key is refused, not silently run on Google.

### The wire-acceptance boundary moved, and took two guards with it

Before the relay, the browser was the boundary: the capture worklet's handler
skipped a frame with no `data`, so an empty microphone frame never left the
page, and there was no typed turn on the socket at all. The relay is the
boundary now, and its first cut accepted any string - `""` is a string - so
those two shapes went upstream to Google where they had never gone before. That
is a change to Google's path, and it was found before merge rather than after.

`readClientFrame` now answers with three outcomes instead of two:

| Outcome | Shapes | What the relay does |
|---|---|---|
| `frame` | a well-formed `setup`, `audio.in`, `text.in`, `interrupt` | translates it and sends it |
| `drop` | `audio.in` with empty `audio`, `text.in` with blank `text` | sends nothing upstream, keeps the socket open |
| `reject` | not JSON, unknown `type`, non-string payloads, a `setup` with no prompt | closes the socket (1008) |

Dropping rather than rejecting is deliberate: an empty capture frame is junk any
provider would refuse or bill for, and closing a student's exam call over one
would be a worse bug than the one being fixed. The guards sit in the one
function every provider's frames pass through, so GPT-Live inherits them on the
day someone wires its audio.

The three junk tests were proved to fail without the guards (both guards
disabled, three tests red, provider socket holding the frame), then pass with
them, so they are a test of the fix and not a description of it.

### For the PR body

Two things in this diff look like regressions and are not:

- `ai_voice_sessions.provider` now records the model's real provider. Rows
  written before this branch say `google`; rows written after say what ran.
  Nothing reads that column back, so the difference is records catching up, not
  a behaviour change.
- A student with their own Google key on an instance whose admin selected
  GPT-Live still gets a Google session on their own key. That is their key and
  their bill, and the admin's model only governs what the instance pays for.

What is proved, and by what:

| Claim | Proved by |
|---|---|
| GPT-Live is selectable and planned | adapter tests: catalog row, plan with a bearer header and no mint |
| A model with no adapter is refused | adapter test: `workers-ai` entry throws `unsupported_model` |
| The frame mapping is right | a fixture transcribed from the provider's documented event shapes, **not captured** - there is no key here |
| A session on the second provider opens, maps and bills | relay tests against a real Durable Object with the provider socket standing in |
| The price is the row's, and an override is visible | `scripts/test-voice-budget.mjs` |

What a live OpenAI key would prove that no fixture can: that `gpt-live-1.2`
accepts our `session.start` - model id, 24 kHz format, `delegation: null` - and
that our frame names are the wire's, so a real conversation starts, speaks and
closes.

Deliberately not yet: the `kind: chat | live` unification of the two catalogs,
video input, and a rendered look at the panel (no app runtime in this
environment).

### The check this branch cannot close: a person has to hear it

Everything above is proved by tests against a real Durable Object and a real D1,
but no test can say the sound is right. That check is owed, and it is these
steps:

1. On an instance with the AI worker deployed and its Google key set through
   `/v1/admin/ai/instance-key` (provider `google`), sign in as a student who has
   no Gemini key of their own.
2. Open Studio, then OSCE, then a station with voice on. The microphone prompt
   must appear. If it does not, the session was refused and the banner says why
   - a refusal is a sentence, not silence.
3. Say one sentence. The patient must answer in audio, in character, within a
   second or two.
4. Talk over the patient mid-sentence. The audio must stop, and the transcript
   must keep what was said up to that point.
5. Stop voice. The socket must close cleanly and the page must not show a live
   error.
6. Check the bill: `SELECT * FROM ai_voice_sessions ORDER BY started_at DESC
   LIMIT 1` must show `closed_at`, `duration_ms` and `cost_micros`, and the
   admin usage view must show the same session's voice spend.

---

## Where the configuration lives, and how the numbers are checked

Two things that are easy to look for in the wrong place, recorded here because
both were found by writing a flow rather than by reading the code.

**The panel is under Admin, at `/admin/settings`, not in the student settings
sections.** Voice is configured in `src/components/osler/settings/ai-provider-section.tsx`
by `AiProviderSettingsSection`, and the only thing that renders it is
`src/app/admin/settings/page.tsx`. The file also exports `AiKeySettingsSection`,
which is what `/settings?section=aiKeys` shows - keys and usage, no voice - so
the two are easy to confuse: same file, different component, different route.
`/settings?section=aiKeys` renders the keys section and no voice panel at all.

**The money screen is checked by arithmetic, not by a copied string.** The flow
stubs the catalog at 200000 micros/min, which is $0.20/min, and a 600-second
session ceiling, which is 10 minutes, so one station is $2.00. Every derived
figure on the screen is then a number the test can compute: "One station at this
ceiling: 10 minutes, $2.00" fails if the minutes are not 10 or the cost is not
$2.00. The override warning is checked the same way - rate 500000 micros/min
against a 200000 catalog gives $5.00 and $2.00 per station, and the line must
contain all five pieces including the model name.

The save path is asserted as a round trip rather than a request: set the rate,
save, reload, read it back, and the warning clears only when the rate and the
catalog agree again. `PUT /v1/admin/config` records the `ai.voice` block into the
stub world so the read-back is real; a stub that always agrees with itself would
make the flow pass no matter what the screen did.
