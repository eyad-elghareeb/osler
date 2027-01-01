// The voice relay: one Durable Object per voice session, holding both sockets.
//
// This is what makes instance-funded voice safe to offer. On a direct transport
// the worker hands the browser a provider credential and then has no way to stop
// what that credential starts - the ceiling is a promise the client can ignore.
// Here the worker holds the provider socket, so the ceiling is a timer we own:
// at `startedAt + maxSeconds` the object closes both sides and writes the bill.
// A client that walks away mid-session gets the same treatment - the upstream
// close or the alarm finalises it, and the ledger still records what ran.
//
// It also moves the credential out of the browser entirely: the ephemeral token
// arrives with the session (`/prepare`), lives in this object's storage, and is
// never part of anything the client receives.
//
// Frames: the browser speaks `osler-voice/1` (voice-protocol.ts); this object
// translates both ways, so a second provider is a new mapping in that module and
// nothing in the app.

import { DurableObject } from "cloudflare:workers";
import { MAX_VOICE_SECONDS, MIN_VOICE_SECONDS } from "./ai-policy";
import type { Env } from "./env";
import { BodyRefusalError, readBoundedJson } from "./json-body";
import { AI_AGG_VOICE_COUNTER, bumpDailyCounters } from "./shared/daily";
import {
  base64DecodedBytes,
  readClientFrame,
  voiceAudioBudgetBytes,
  voiceCounters,
  voiceProtocol,
  voiceTextBudgetChars,
  type VoiceClientFrame,
  type VoiceEvent,
  type VoiceProtocol,
  type VoiceSetupFrame,
} from "./voice-protocol";

/** How long a prepared session may wait for its socket. A browser prompts for
 *  mic permission before connecting, so this is not instant. */
export const VOICE_TICKET_TTL_MS = 120_000;

/** Whole-request ceiling for /prepare: ids, a ticket, a provider URL
 *  and its headers are a few hundred bytes; 64 KB is generous headroom
 *  for a long provider credential header while still bounding what one
 *  call can make this object parse and hold. Bare request-body JSON
 *  parsing buffered whatever arrived. */
const MAX_PREPARE_BYTES = 64_000;

/** Envelope fields read by exact spelling where ignoring a case
 *  variant silently changes the bill: `MaxSeconds` read as absent and
 *  the ceiling defaulted to 600s whatever the plan said, and
 *  `PriceMicrosPerMin` read as absent and priced the session at 0.
 *  The main worker's table does not carry these — content data may
 *  legitimately hold a "Voice" key — so they are named here, at the
 *  seam that reads them. */
const VOICE_KNOWN_FIELDS = [
  "funding", "inputRate", "maxSeconds", "modelId", "priceMicrosPerMin",
  "protocol", "sessionId", "ticket", "upstreamHeaders", "upstreamUrl",
  "userId", "voice",
] as const;

const STATE_KEY = "session";
const SETUP_KEY = "setup";
const TAG_CLIENT = "client";
const TAG_UPSTREAM = "upstream";

export interface RelaySession {
  sessionId: string;
  userId: string;
  funding: "student" | "instance";
  /** Ceiling in seconds, from the row the route wrote. */
  maxSeconds: number;
  /** USD micros per minute, from the same row. */
  priceMicrosPerMin: number;
  /** Single-use ticket the upgrade must present. */
  ticket: string;
  /** The provider socket to open. Never leaves the server. */
  upstreamUrl: string;
  /** Headers the socket needs, when the provider authenticates it directly. */
  upstreamHeaders?: Record<string, string>;
  /** Which `osler-voice/1` mapping the far end speaks. */
  protocol: string;
  /** Hz the client sends at. */
  inputRate: number;
  /** What the provider's setup message needs. */
  modelId: string;
  voice: string;
  /** Set when the socket opens; absent means prepared but not started. */
  startedAt?: number;
  /** Set once the client's one setup frame has been forwarded. A second
   *  setup is dropped, never forwarded or stored: each one used to cost a
   *  provider re-setup plus a DO storage write, unbounded inside a session
   *  billed by the minute, and swapped the prompt mid-conversation. */
  setupSeen?: boolean;
  /** Set once the bill is written, so a hibernation wake cannot bill twice. */
  finalized?: boolean;
  /** Volume spent so far (voice-protocol budgets), persisted on a
   *  throttle so a hibernation wake resumes near the true total
   *  instead of granting a fresh budget. */
  audioBytes?: number;
  textChars?: number;
}

/** One upstream frame: provider audio deltas are a few KB; 2 MB bounds
 *  what a misbehaving upstream can make this object buffer and parse. */
const MAX_UPSTREAM_FRAME_CHARS = 2_000_000;
/** Assembled output text kept for one turn's final caption. */
const MAX_OUTPUT_BUFFER_CHARS = 100_000;

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

export class VoiceRelay extends DurableObject<Env> {
  /** Output text the provider streams as fragments, kept until the turn ends.
   *  In memory only: a hibernation mid-turn loses a caption, never a bill. */
  private outputBuffer = "";
  /** Whether the model has produced anything this turn, for the protocols that
   *  have no end-of-turn event of their own. */
  private modelSpoke = false;
  /** Synchronous twin of RelaySession.setupSeen: two setup frames can
   *  interleave at the storage read, and only a flag set before the first
   *  await stops both. The persisted flag covers hibernation. */
  private setupSeenMemory = false;
  private openingClaim = false;
  /** Volume counters, in memory between throttled persists. -1 means
   *  "not yet seeded from storage this wake". */
  private audioBytesMemory = -1;
  private textCharsMemory = -1;
  private volumePersistedAt = 0;
  /** `/prepare` stores what the socket will need. `/stream` (an upgrade) opens
   *  the provider socket and pairs it with the browser. Nothing else exists:
   *  there is no read route, so a session's material has one way in and one way
   *  out. */
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/prepare") {
      let body: Partial<RelaySession> | null = null;
      try {
        // The shared bounded reader, like every other worker seam
        // (rounds 82-87): a duplicate "funding" read last-value-wins
        // could bill the instance for a student-funded session, a
        // duplicate "maxSeconds" could raise the ceiling this object
        // exists to enforce, and a duplicate "upstreamUrl"/"ticket"
        // swapped where the provider socket goes or who may open it.
        body = (await readBoundedJson(request, MAX_PREPARE_BYTES, VOICE_KNOWN_FIELDS)) as Partial<RelaySession>;
      } catch (error) {
        // A refusal answers as itself, naming the field (413 when
        // oversized); a merely malformed body is the Bad session below.
        if (error instanceof BodyRefusalError) {
          return new Response(error.message, { status: error.status });
        }
        body = null;
      }
      if (!body?.sessionId || !body.userId || !body.ticket || !body.upstreamUrl) {
        return new Response("Bad session", { status: 400 });
      }
      // The envelope as written or not at all (round 107): round 88
      // refused a duplicate/case-variant field instead of ignoring it
      // into the defaults below, but a correctly-spelled unusable
      // value still took them — maxSeconds null/"60"/0 stored a
      // 600s/30s ceiling nobody granted and 99999 clamped to 1800,
      // priceMicrosPerMin null/-5 priced an instance session at 0,
      // inputRate null/-1 forwarded audio at a made-up rate, and
      // String() stored ticket 123456 as the guessable "123456" and
      // an object sessionId as "[object Object]". The one caller
      // always sends the documented shape, so anything else refuses
      // before storage instead of minting a differently-billed
      // session answering ok.
      const badSession = () => new Response("Bad session", { status: 400 });
      if (
        typeof body.sessionId !== "string" || typeof body.userId !== "string" ||
        typeof body.ticket !== "string" || typeof body.upstreamUrl !== "string" ||
        (body.modelId !== undefined && typeof body.modelId !== "string") ||
        (body.voice !== undefined && typeof body.voice !== "string")
      ) return badSession();
      let upstream: URL;
      try { upstream = new URL(body.upstreamUrl); } catch { return badSession(); }
      if (upstream.protocol !== "wss:" && upstream.protocol !== "ws:") return badSession();
      if (
        !Number.isInteger(body.maxSeconds) ||
        (body.maxSeconds as number) < MIN_VOICE_SECONDS ||
        (body.maxSeconds as number) > MAX_VOICE_SECONDS ||
        !Number.isSafeInteger(body.priceMicrosPerMin) ||
        (body.priceMicrosPerMin as number) < 0 ||
        // Catalog rates are 16k/24k; the band leaves room for a
        // future provider without forwarding at a nonsense rate.
        !Number.isInteger(body.inputRate) ||
        (body.inputRate as number) < 8_000 ||
        (body.inputRate as number) > 48_000
      ) return badSession();
      if (body.upstreamHeaders !== undefined) {
        const headers = body.upstreamHeaders as unknown;
        if (!headers || typeof headers !== "object" || Array.isArray(headers)) return badSession();
        for (const [name, value] of Object.entries(headers)) {
          if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) ||
              typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) {
            return badSession();
          }
        }
      }
      // Refuse a protocol this build cannot speak here rather than opening a
      // socket that would forward frames nobody understands.
      const protocolId = String(body.protocol ?? "");
      if (!voiceProtocol(protocolId)) return new Response("Unknown voice protocol", { status: 400 });
      // An unknown funding word used to read as "instance", billing the
      // instance for a session meant to be student-funded.
      if (body.funding !== "student" && body.funding !== "instance") {
        return new Response("Unknown funding", { status: 400 });
      }
      const existing = await this.ctx.storage.get<RelaySession>(STATE_KEY);
      // A second prepare for a live session is a bug or an attack; the first
      // one owns the object.
      if (existing?.startedAt) return new Response("Session already started", { status: 409 });
      const state: RelaySession = {
        sessionId: body.sessionId,
        userId: body.userId,
        funding: body.funding,
        maxSeconds: body.maxSeconds as number,
        priceMicrosPerMin: body.priceMicrosPerMin as number,
        ticket: body.ticket,
        upstreamUrl: body.upstreamUrl,
        ...(body.upstreamHeaders ? { upstreamHeaders: body.upstreamHeaders } : {}),
        protocol: protocolId,
        inputRate: body.inputRate as number,
        modelId: body.modelId ?? "",
        voice: body.voice ?? "",
      };
      await this.ctx.storage.put(STATE_KEY, state);
      // A prepared session that never gets a socket must not sit here forever:
      // the same alarm that enforces the ceiling clears an unstarted one.
      if (!(await this.ctx.storage.getAlarm())) {
        await this.ctx.storage.setAlarm(Date.now() + VOICE_TICKET_TTL_MS);
      }
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    }

    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }
    return this.open(url);
  }

  private async open(url: URL): Promise<Response> {
    const state = await this.ctx.storage.get<RelaySession>(STATE_KEY);
    if (!state) return new Response("Unknown voice session", { status: 404 });
    if (state.finalized) return new Response("Session is over", { status: 410 });
    // The ticket is checked before anything about the session's state: a caller
    // without it learns nothing, not even that a session already started.
    const ticket = url.searchParams.get("ticket") ?? "";
    if (!timingSafeEqual(ticket, state.ticket)) return new Response("Invalid ticket", { status: 401 });
    if (state.startedAt || this.openingClaim) return new Response("Session already started", { status: 409 });
    this.openingClaim = true;
    try {
      return await this.openClaimed(url, state);
    } finally {
      this.openingClaim = false;
    }
  }

  /** Deletion gate: session row live + no deletion intent. One D1 read. */
  private async deletionGate(state: RelaySession): Promise<"ok" | "deleted" | "unavailable"> {
    let gate: { live: number; deleting: number } | null = null;
    try {
      gate = await this.env.DB.prepare(
        `SELECT EXISTS(SELECT 1 FROM ai_voice_sessions WHERE id = ? AND user_id = ? AND closed_at IS NULL) AS live,
                EXISTS(SELECT 1 FROM account_deletion_intents WHERE user_id = ?) AS deleting`,
      ).bind(state.sessionId, state.userId, state.userId).first<{ live: number; deleting: number }>();
    } catch (e) {
      if (/no such table: account_deletion_intents/i.test(String((e as any)?.message ?? e))) {
        gate = await this.env.DB.prepare(
          "SELECT EXISTS(SELECT 1 FROM ai_voice_sessions WHERE id = ? AND user_id = ? AND closed_at IS NULL) AS live, 0 AS deleting",
        ).bind(state.sessionId, state.userId).first<{ live: number; deleting: number }>().catch(() => null);
      }
    }
    if (!gate) return "unavailable";
    return gate.live && !gate.deleting ? "ok" : "deleted";
  }

  private async openClaimed(url: URL, state: RelaySession): Promise<Response> {

    // A session starts with no turn state. The buffer and the flag are instance
    // memory, and an object outlives the session it served: if a second session
    // is ever prepared on the same name, it must not inherit the first one's
    // captions. Nothing clears these today except finalize, and a session should
    // not depend on how its predecessor ended.
    this.outputBuffer = "";
    this.modelSpoke = false;
    this.setupSeenMemory = false;
    this.audioBytesMemory = 0;
    this.textCharsMemory = 0;
    this.volumePersistedAt = 0;

    // Deletion gate at connect: the hand-out claim checks at mint, but
    // the ticket then lives 120s. A deleted account must not open the
    // provider socket. One D1 read, only after a valid ticket.
    const gate = await this.deletionGate(state);
    if (gate === "unavailable") return new Response("Voice budget is temporarily unavailable", { status: 503 });
    if (gate === "deleted") {
      await this.finalize("account_deleted");
      return new Response("Session is over", { status: 410 });
    }

    // The provider socket first: if it cannot be opened there is no session, and
    // failing before the browser sees a 101 is the honest order.
    const upstream = await this.openUpstream(state.upstreamUrl, state.upstreamHeaders);
    if (!upstream) return new Response("The voice provider refused the session", { status: 502 });
    // Re-gate: deletion may have landed during the upstream handshake.
    const regate = await this.deletionGate(state);
    if (regate !== "ok") {
      try { upstream.close(1001, "account deleted"); } catch { /* already gone */ }
      if (regate === "deleted") await this.finalize("account_deleted");
      return new Response(regate === "deleted" ? "Session is over" : "Voice budget is temporarily unavailable",
        { status: regate === "deleted" ? 410 : 503 });
    }
    const fresh = await this.ctx.storage.get<RelaySession>(STATE_KEY);
    if (!fresh || fresh.finalized || fresh.startedAt || fresh.ticket !== state.ticket) {
      try { upstream.close(1001, "session superseded"); } catch { /* already gone */ }
      return new Response("Session is over", { status: 410 });
    }

    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [TAG_CLIENT]);
    this.ctx.acceptWebSocket(upstream, [TAG_UPSTREAM]);

    const startedAt = Date.now();
    await this.ctx.storage.put(STATE_KEY, { ...state, startedAt });
    // The ceiling. An alarm survives hibernation, so this fires even if the
    // object has been evicted between now and then.
    await this.ctx.storage.setAlarm(startedAt + state.maxSeconds * 1000);

    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** Open the provider socket. A method rather than an inline call so the
   *  enforcement paths below can be driven without a provider: a test swaps
   *  this for a pair whose far end it holds. */
  async openUpstream(url: string, headers?: Record<string, string>): Promise<WebSocket | null> {
    try {
      const response = await fetch(url, { headers: { Upgrade: "websocket", ...(headers ?? {}) } });
      return (response as Response & { webSocket?: WebSocket | null }).webSocket ?? null;
    } catch {
      return null;
    }
  }

  /** The protocol this session speaks, for the two handlers above. */
  private protocolFor(state: RelaySession): VoiceProtocol | null {
    return voiceProtocol(state.protocol);
  }

  /** Browser → provider. Anything that is not a frame we accept closes the
   *  socket: an unrecognised message is a protocol error, not something to
   *  forward hopefully. */
  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const state = await this.ctx.storage.get<RelaySession>(STATE_KEY);
    if (!state?.startedAt || state.finalized) return;
    const tags = this.ctx.getTags(ws);
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);

    if (tags.includes(TAG_CLIENT)) {
      const read = readClientFrame(raw);
      if (read.kind === "reject") {
        try {
          ws.close(1008, "unexpected frame");
        } catch {
          // already closing
        }
        return;
      }
      // Junk we drop rather than reject: nothing goes upstream and the session
      // stays up. See readClientFrame for why an empty frame is not an error.
      if (read.kind === "drop") return;
      const frame = read.frame;
      // Volume budget (voice-protocol): the ceiling timer bounds the
      // session's length, not how much a client pushes through it.
      // Counters seed from storage on the first frame of a wake and
      // persist on a throttle below, so hibernation cannot hand back
      // a fresh budget and a flood cannot force a storage write per
      // microphone frame.
      if (this.audioBytesMemory < 0) this.audioBytesMemory = state.audioBytes ?? 0;
      if (this.textCharsMemory < 0) this.textCharsMemory = state.textChars ?? 0;
      const audioDelta = frame.type === "audio.in" ? base64DecodedBytes(frame.audio) : 0;
      const textDelta =
        frame.type === "setup"
          ? frame.systemPrompt.length + frame.history.reduce((sum, turn) => sum + turn.text.length, 0)
          : frame.type === "text.in"
            ? frame.text.length
            : 0;
      if (
        this.audioBytesMemory + audioDelta > voiceAudioBudgetBytes(state.maxSeconds, state.inputRate) ||
        this.textCharsMemory + textDelta > voiceTextBudgetChars(state.maxSeconds)
      ) {
        try {
          ws.close(1008, "voice volume budget exceeded");
        } catch {
          // already closing
        }
        return;
      }
      this.audioBytesMemory += audioDelta;
      this.textCharsMemory += textDelta;
      if (frame.type === "setup") {
        // One setup per session (see RelaySession.setupSeen). Dropped, not
        // rejected: the session the student is in stays up.
        if (this.setupSeenMemory || state.setupSeen) return;
        this.setupSeenMemory = true;
        await this.ctx.storage.put(STATE_KEY, {
          ...state, setupSeen: true,
          audioBytes: this.audioBytesMemory, textChars: this.textCharsMemory,
        });
        this.volumePersistedAt = Date.now();
      }
      const upstream = this.ctx.getWebSockets(TAG_UPSTREAM)[0];
      const protocol = voiceProtocol(state.protocol);
      if (!upstream || !protocol) return;
      // `setup` is the one frame that is not a straight translation: the
      // provider's setup message is built from what the client said the
      // conversation is. Everything else is the protocol's own mapping.
      const encoded = frame.type === "setup"
        ? protocol.setup({ modelId: state.modelId, voice: state.voice }, frame)
        : frame.type === "audio.in"
          ? protocol.audio(frame.audio, state.inputRate)
          : frame.type === "text.in"
            ? protocol.text(frame.text)
            : protocol.interrupt();
      if (!encoded) return;
      try {
        upstream.send(JSON.stringify(encoded));
        if (frame.type === "setup") {
          // Kept for the provider's acknowledgement: history can only be sent
          // after it, and the socket may outlive this wake.
          await this.ctx.storage.put(SETUP_KEY, frame as VoiceSetupFrame);
        }
      } catch {
        await this.finalize("upstream_error");
      }
      // Throttled volume persist: at most one storage write per five
      // seconds of audio, and immediately for a typed turn (rare, and
      // the expensive kind). The unpersisted tail a hibernation could
      // forgive is bounded by that window.
      const nowMs = Date.now();
      if (frame.type === "text.in" || nowMs - this.volumePersistedAt >= 5_000) {
        this.volumePersistedAt = nowMs;
        const fresh = await this.ctx.storage.get<RelaySession>(STATE_KEY);
        if (fresh && !fresh.finalized) {
          await this.ctx.storage.put(STATE_KEY, {
            ...fresh,
            audioBytes: Math.max(fresh.audioBytes ?? 0, this.audioBytesMemory),
            textChars: Math.max(fresh.textChars ?? 0, this.textCharsMemory),
          }).catch(() => undefined);
        }
      }
      return;
    }

    if (tags.includes(TAG_UPSTREAM)) {
      const protocol = voiceProtocol(state.protocol);
      if (!protocol) return;
      if (raw.length > MAX_UPSTREAM_FRAME_CHARS) {
        await this.finalize("provider_error");
        return;
      }
      const events = protocol.parse(raw);
      if (!events.length) return;
      if (events.some((event) => event.type === "ready")) {
        const setup = await this.ctx.storage.get<VoiceSetupFrame>(SETUP_KEY);
        const history = setup ? protocol.history(setup) : null;
        const upstream = this.ctx.getWebSockets(TAG_UPSTREAM)[0];
        if (history && upstream) {
          try {
            upstream.send(JSON.stringify(history));
          } catch {
            // the provider will close the socket if it cannot take it
          }
        }
        await this.ctx.storage.delete(SETUP_KEY).catch(() => undefined);
      }
      for (const event of events) this.emit(event, protocol);
      if (events.some((event) => event.type === "error")) await this.finalize("provider_error");
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const tags = this.ctx.getTags(ws);
    // A closed client is the ordinary end of a session; a closed upstream is the
    // provider giving up. Both finalise, and both close the other side.
    await this.finalize(tags.includes(TAG_UPSTREAM) ? "upstream_closed" : "client_closed");
  }

  override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    void error;
    const tags = this.ctx.getTags(ws);
    await this.finalize(tags.includes(TAG_UPSTREAM) ? "upstream_error" : "client_error");
  }

  /** The ceiling. This is the whole reason the relay exists. */
  override async alarm(): Promise<void> {
    await this.finalize("ceiling");
  }

  /** Write the bill once, close both sides, and forget the session.
   *
   *  `finalized` is persisted before the row is touched, so a wake that races a
   *  close cannot bill twice; the row's own `closed_at IS NULL` guard covers the
   *  other order, where the client's `/usage` call lands first. */
  private async finalize(reason: string): Promise<void> {
    const state = await this.ctx.storage.get<RelaySession>(STATE_KEY);
    if (!state) return;
    if (state.finalized) return;
    await this.ctx.storage.put(STATE_KEY, { ...state, finalized: true });

    const startedAt = state.startedAt ?? Date.now();
    const ceiling = state.maxSeconds * 1000;
    const durationMs = Math.max(0, Math.min(ceiling, Date.now() - startedAt));
    const costMicros = Math.round((state.priceMicrosPerMin * durationMs) / 60_000);

    // Whatever the model had said by the time the session ended is still part
    // of the conversation.
    this.flushTurn();
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(reason === "ceiling" ? 1000 : 1001, reason);
      } catch {
        // already closed
      }
    }

    try {
      // The relay's wall clock is authoritative. A client that reports
      // durationMs: 0 immediately used to close the row and pre-empt this
      // billing while the session kept running on the instance key; now
      // the relay overwrites the provisional client numbers and bumps the
      // counters by the delta only.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const prior = await this.env.DB.prepare(
          "SELECT closed_at, duration_ms, cost_micros FROM ai_voice_sessions WHERE id = ?",
        ).bind(state.sessionId).first<{ closed_at: number | null; duration_ms: number | null; cost_micros: number | null }>();
        if (!prior || prior.closed_at) break;
        const priorMs = prior.duration_ms ?? 0;
        const priorMicros = prior.cost_micros ?? 0;
        const finalMs = Math.max(durationMs, priorMs);
        const finalMicros = Math.max(costMicros, priorMicros);
        const claimed = await this.env.DB.prepare(
          "UPDATE ai_voice_sessions SET closed_at = ?, duration_ms = ?, cost_micros = ? WHERE id = ? AND closed_at IS NULL AND duration_ms IS ?",
        )
          .bind(Date.now(), finalMs, finalMicros, state.sessionId, prior.duration_ms ?? null)
          .run();
        if ((claimed.meta?.changes ?? 0) === 0) continue; // provisional landed mid-claim; re-read and settle delta
        if (finalMs > 0) {
          const counters = voiceCounters(state.funding, state.userId);
          // One batch: per-user and aggregate counters land together or
          // not at all, so they can never diverge on partial failure.
          await bumpDailyCounters(this.env, [
            ...(priorMs > 0 ? [] : [[counters.calls, 1] as const]),
            [counters.micros, finalMicros - priorMicros] as const,
            ...(state.funding === "instance"
              ? [[AI_AGG_VOICE_COUNTER, finalMicros - priorMicros] as const]
              : []),
            [counters.ms, finalMs - priorMs] as const,
          ]);
        }
        break;
      }
    } catch {
      // A failed write must not leave the object holding a session forever; the
      // row stays open and the next attempt (or an admin) sees it.
    }

    await this.ctx.storage.deleteAlarm().catch(() => undefined);
    await this.ctx.storage.delete(STATE_KEY).catch(() => undefined);
  }

  /** One normalized event out, with the two things a protocol can leave to us:
   *  assembling fragments into a turn's final text, and ending a turn when the
   *  student speaks again. Both are no-ops for a provider that sends its own
   *  boundaries, which is why they are flags on the protocol rather than
   *  behaviour of the relay. */
  private emit(event: VoiceEvent, protocol: VoiceProtocol): void {
    if (event.type === "output.partial") {
      this.modelSpoke = true;
      if (protocol.assemblesOutput && this.outputBuffer.length < MAX_OUTPUT_BUFFER_CHARS) {
        this.outputBuffer += (event.text ?? "").slice(0, MAX_OUTPUT_BUFFER_CHARS - this.outputBuffer.length);
      }
      this.toClient(event);
      return;
    }
    if (event.type === "turn.end") {
      this.flushTurn();
      this.toClient(event);
      return;
    }
    if (event.type === "input.partial" && protocol.turnEndsOnInput && this.modelSpoke) {
      // The student's next turn means the model's turn is over.
      this.flushTurn();
      this.toClient({ type: "turn.end" });
      this.toClient(event);
      return;
    }
    if (event.type === "audio.out") this.modelSpoke = true;
    this.toClient(event);
  }

  /** Emit the turn's assembled text as one final, if there is any. */
  private flushTurn(): void {
    const text = this.outputBuffer.trim();
    this.outputBuffer = "";
    this.modelSpoke = false;
    if (text) this.toClient({ type: "output.final", text });
  }

  private toClient(event: VoiceEvent): void {
    const frame = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets(TAG_CLIENT)) {
      try {
        ws.send(frame);
      } catch {
        // a client that cannot take a frame will close itself
      }
    }
  }
}
