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
import type { Env } from "./env";
import { bumpDailyCounter } from "./shared/daily";
import {
  encodeClientFrame,
  historyFrame,
  parseFrame,
  readClientFrame,
  setupFrame,
  voiceCounters,
  type VoiceClientFrame,
  type VoiceEvent,
} from "./voice-protocol";

/** How long a prepared session may wait for its socket. A browser prompts for
 *  mic permission before connecting, so this is not instant. */
export const VOICE_TICKET_TTL_MS = 120_000;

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
  /** The provider socket to open, credential included. Never leaves the server. */
  upstreamUrl: string;
  /** Hz the client sends at. */
  inputRate: number;
  /** What the provider's setup message needs. */
  modelId: string;
  voice: string;
  /** Set when the socket opens; absent means prepared but not started. */
  startedAt?: number;
  /** Set once the bill is written, so a hibernation wake cannot bill twice. */
  finalized?: boolean;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

export class VoiceRelay extends DurableObject<Env> {
  /** `/prepare` stores what the socket will need. `/stream` (an upgrade) opens
   *  the provider socket and pairs it with the browser. Nothing else exists:
   *  there is no read route, so a session's material has one way in and one way
   *  out. */
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/prepare") {
      let body: Partial<RelaySession> | null = null;
      try {
        body = (await request.json()) as Partial<RelaySession>;
      } catch {
        body = null;
      }
      if (!body?.sessionId || !body.userId || !body.ticket || !body.upstreamUrl) {
        return new Response("Bad session", { status: 400 });
      }
      const existing = await this.ctx.storage.get<RelaySession>(STATE_KEY);
      // A second prepare for a live session is a bug or an attack; the first
      // one owns the object.
      if (existing?.startedAt) return new Response("Session already started", { status: 409 });
      const state: RelaySession = {
        sessionId: String(body.sessionId),
        userId: String(body.userId),
        funding: body.funding === "student" ? "student" : "instance",
        maxSeconds: Math.max(30, Math.min(1800, Math.floor(Number(body.maxSeconds) || 600))),
        priceMicrosPerMin: Math.max(0, Math.floor(Number(body.priceMicrosPerMin) || 0)),
        ticket: String(body.ticket),
        upstreamUrl: String(body.upstreamUrl),
        inputRate: Math.floor(Number(body.inputRate) || 16_000),
        modelId: String(body.modelId ?? ""),
        voice: String(body.voice ?? ""),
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
    if (state.startedAt) return new Response("Session already started", { status: 409 });

    // The provider socket first: if it cannot be opened there is no session, and
    // failing before the browser sees a 101 is the honest order.
    const upstream = await this.openUpstream(state.upstreamUrl);
    if (!upstream) return new Response("The voice provider refused the session", { status: 502 });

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
  async openUpstream(url: string): Promise<WebSocket | null> {
    try {
      const response = await fetch(url, { headers: { Upgrade: "websocket" } });
      return (response as Response & { webSocket?: WebSocket | null }).webSocket ?? null;
    } catch {
      return null;
    }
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
      const frame = readClientFrame(raw);
      if (!frame) {
        try {
          ws.close(1008, "unexpected frame");
        } catch {
          // already closing
        }
        return;
      }
      const upstream = this.ctx.getWebSockets(TAG_UPSTREAM)[0];
      if (!upstream) return;
      // `setup` is the one frame that is not a straight translation: the
      // provider's setup message is built here, from what the client said the
      // conversation is.
      const encoded = frame.type === "setup"
        ? setupFrame({ modelId: state.modelId, voice: state.voice }, frame)
        : encodeClientFrame(frame, state.inputRate);
      if (!encoded) return;
      try {
        upstream.send(JSON.stringify(encoded));
        if (frame.type === "setup") {
          // Kept for the provider's acknowledgement: history can only be sent
          // after it, and the socket may outlive this wake.
          await this.ctx.storage.put(SETUP_KEY, frame);
        }
      } catch {
        await this.finalize("upstream_error");
      }
      return;
    }

    if (tags.includes(TAG_UPSTREAM)) {
      const events = parseFrame(raw);
      if (!events.length) return;
      if (events.some((event) => event.type === "ready")) {
        const setup = await this.ctx.storage.get<Extract<VoiceClientFrame, { type: "setup" }>>(SETUP_KEY);
        const history = setup ? historyFrame(setup) : null;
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
      for (const event of events) this.toClient(event);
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

    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(reason === "ceiling" ? 1000 : 1001, reason);
      } catch {
        // already closed
      }
    }

    try {
      const result = await this.env.DB.prepare(
        "UPDATE ai_voice_sessions SET closed_at = ?, duration_ms = ?, cost_micros = ? WHERE id = ? AND closed_at IS NULL",
      )
        .bind(Date.now(), durationMs, costMicros, state.sessionId)
        .run();
      // Someone else already closed it (the client's own report): do not count it
      // a second time.
      if ((result.meta?.changes ?? 0) > 0 && durationMs > 0) {
        const counters = voiceCounters(state.funding, state.userId);
        await Promise.all([
          bumpDailyCounter(this.env, counters.calls, 1),
          bumpDailyCounter(this.env, counters.micros, costMicros),
          bumpDailyCounter(this.env, counters.ms, durationMs),
        ]);
      }
    } catch {
      // A failed write must not leave the object holding a session forever; the
      // row stays open and the next attempt (or an admin) sees it.
    }

    await this.ctx.storage.deleteAlarm().catch(() => undefined);
    await this.ctx.storage.delete(STATE_KEY).catch(() => undefined);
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
