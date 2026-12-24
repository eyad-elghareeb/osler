import { beforeEach, describe, expect, it } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { VOICE_TICKET_TTL_MS } from "../voice-relay";
import { resetVoiceSchemaCache } from "../voice";

// The relay is the reason voice can be instance-funded: the worker holds the
// provider socket, so the ceiling is a timer we own rather than a promise the
// client can ignore. These tests drive a real Durable Object against a real D1
// and prove the two properties that make that true:
//
//   1. a session that reaches its ceiling is closed by us, and the ledger shows
//      the clamped duration;
//   2. a session the client abandons still closes and still bills.
//
// The provider socket is a WebSocketPair the object creates for itself (see
// openUpstream): the far end is held inside the object, so the test can send
// provider frames and read what the object forwarded, with no network and no
// Google.

let seq = 0;
function sessionId() {
  seq += 1;
  return `voice-${Date.now()}-${seq}`;
}

async function ensureTable() {
  await (env as any).DB.prepare(
    `CREATE TABLE IF NOT EXISTS ai_voice_sessions (
       id TEXT PRIMARY KEY, user_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
       funding TEXT NOT NULL, started_at INTEGER NOT NULL, max_seconds INTEGER NOT NULL,
       price_micros_per_min INTEGER NOT NULL DEFAULT 0, closed_at INTEGER, duration_ms INTEGER, cost_micros INTEGER
     )`,
  ).run();
  await (env as any).DB.prepare(
    `CREATE TABLE IF NOT EXISTS daily_counters (name TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (name, day))`,
  ).run();
}

async function counter(name: string): Promise<number> {
  const row = await (env as any).DB.prepare("SELECT n FROM daily_counters WHERE name = ?")
    .bind(name)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Wait for the relay to reach a state, instead of sleeping a fixed time and
 *  hoping it did.
 *
 *  Every assertion below depends on a frame crossing an isolate boundary and an
 *  async storage read, and a fixed sleep is a bet on how fast the machine is.
 *  That bet lost in CI three times on three unrelated branches - `sent[0]`
 *  undefined, `[]` where a frame was expected - because a loaded runner can take
 *  longer than 50 ms to deliver a frame that arrives in 5 ms here. The deadline
 *  is a failure message, not a duration: the wait ends when the event happens.
 *  It is deliberately generous, because a slow machine should not fail a test
 *  and a fast one should not slow it down. */
async function waitFor(what: string, condition: () => boolean | Promise<boolean>, deadlineMs = 5_000): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Make the relay's own frame path take `ms` longer, which is what a loaded CI
 *  runner does to it. Used to prove a wait is a wait and not a sleep. */
async function slowRelay(stub: DurableObjectStub, ms: number): Promise<void> {
  await runInDurableObject(stub, (instance: any) => {
    const original = instance.webSocketMessage.bind(instance);
    instance.webSocketMessage = async (ws: WebSocket, message: string | ArrayBuffer) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return original(ws, message);
    };
  });
}

interface Harness {
  id: string;
  stub: DurableObjectStub;
  /** Frames the object forwarded to the provider. */
  sent: string[];
  /** The provider end of the socket the object opened. */
  upstream: WebSocket;
  /** The browser end of the relay socket. */
  client: WebSocket;
  /** What the object passed to openUpstream, so a provider's own auth is
   *  observable. */
  openArgs: Array<{ url: string; headers?: Record<string, string> }>;
}

/** Prepare a session and open it, with the provider socket replaced by a pair
 *  the object creates and the test can drive. */
async function openSession(opts: {
  maxSeconds?: number;
  priceMicrosPerMin?: number;
  funding?: "student" | "instance";
  userId?: string;
  protocol?: string;
  modelId?: string;
  voice?: string;
  upstreamHeaders?: Record<string, string>;
  /** Run inside the object after /prepare and before the socket is opened, to
   *  leave instance memory dirty the way an earlier session could have. */
  beforeOpen?: (instance: any) => void;
} = {}): Promise<Harness> {
  const id = sessionId();
  const userId = opts.userId ?? "student-1";
  const maxSeconds = opts.maxSeconds ?? 600;
  const priceMicrosPerMin = opts.priceMicrosPerMin ?? 23_000;
  const ticket = "ticket-" + id;
  await (env as any).DB.prepare(
    `INSERT INTO ai_voice_sessions (id, user_id, provider, model, funding, started_at, max_seconds, price_micros_per_min)
     VALUES (?, ?, 'google', 'google/gemini-4-live', ?, ?, ?, ?)`,
  )
    .bind(id, userId, opts.funding ?? "instance", Date.now(), maxSeconds, priceMicrosPerMin)
    .run();

  const stub = (env as any).VOICE_RELAY.getByName(id) as DurableObjectStub;
  const sent: string[] = [];
  const prepared = await stub.fetch(
    new Request("https://voice-relay/prepare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: id,
        userId,
        funding: opts.funding ?? "instance",
        maxSeconds,
        priceMicrosPerMin,
        ticket,
        upstreamUrl: "wss://provider.invalid/session",
        ...(opts.upstreamHeaders ? { upstreamHeaders: opts.upstreamHeaders } : {}),
        protocol: opts.protocol ?? "gemini-live/1",
        inputRate: 16_000,
        modelId: opts.modelId ?? "gemini-4-live",
        voice: opts.voice ?? "Charon",
      }),
    }),
  );
  expect(prepared.status).toBe(200);

  // Swap the provider socket for a pair the object can accept and the test can
  // hold the other end of. Everything stays inside the object's isolate.
  let upstream: WebSocket | null = null;
  const openArgs: Array<{ url: string; headers?: Record<string, string> }> = [];
  await runInDurableObject(stub, (instance: any) => {
    instance.openUpstream = async (url: string, headers?: Record<string, string>) => {
      openArgs.push({ url, headers });
      const pair = new WebSocketPair();
      // The far end is kept, not accepted: accepting it here would claim the
      // pair and the object could not accept the other end.
      upstream = pair[0];
      instance.__peer = pair[0];
      return pair[1];
    };
    opts.beforeOpen?.(instance);
  });

  const response = await stub.fetch(
    new Request(`https://voice-relay/stream?ticket=${encodeURIComponent(ticket)}`, { headers: { upgrade: "websocket" } }),
  );
  expect(response.status).toBe(101);
  const client = (response as Response & { webSocket?: WebSocket | null }).webSocket!;
  client.accept();
  // Now that the object holds its end, the provider end can be accepted and
  // made to record what the object forwarded.
  await runInDurableObject(stub, (instance: any) => {
    const peer = instance.__peer as WebSocket;
    peer.accept();
    peer.addEventListener("message", (event: MessageEvent) => sent.push(String(event.data)));
  });
  return { id, stub, sent, upstream: upstream as unknown as WebSocket, client, openArgs };
}

async function row(id: string) {
  return (await (env as any).DB.prepare("SELECT * FROM ai_voice_sessions WHERE id = ?").bind(id).first()) as any;
}

beforeEach(async () => {
  resetVoiceSchemaCache();
  await ensureTable();
  await (env as any).DB.prepare("DELETE FROM ai_voice_sessions").run().catch(() => undefined);
  await (env as any).DB.prepare("DELETE FROM daily_counters").run().catch(() => undefined);
});

describe("voice relay: opening a session", () => {
  it("refuses a ticket it did not mint, and a second socket on the same session", async () => {
    const h = await openSession();
    const again = await h.stub.fetch(
      new Request("https://voice-relay/stream?ticket=wrong", { headers: { upgrade: "websocket" } }),
    );
    expect(again.status).toBe(401);
    const twice = await h.stub.fetch(
      new Request("https://voice-relay/stream?ticket=" + encodeURIComponent(`ticket-${h.id}`), { headers: { upgrade: "websocket" } }),
    );
    expect(twice.status).toBe(409);
  });

  it("builds the provider's setup message from what the client said the conversation is", async () => {
    const h = await openSession();
    h.client.send(JSON.stringify({ type: "setup", systemPrompt: "You are the patient.", transcripts: true, history: [] }));
    await waitFor("the setup frame upstream", () => h.sent.length === 1);
    const setup = JSON.parse(h.sent[0]);
    expect(setup.setup.model).toBe("models/gemini-4-live");
    expect(setup.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Charon");
    expect(setup.setup.systemInstruction.parts[0].text).toBe("You are the patient.");
    expect(setup.setup.inputAudioTranscription).toEqual({});
  });

  it("accepts one setup frame per session; a second never reaches the provider or storage", async () => {
    const h = await openSession();
    const setup = JSON.stringify({ type: "setup", systemPrompt: "You are the patient.", transcripts: true, history: [] });
    h.client.send(setup);
    await waitFor("the setup frame upstream", () => h.sent.length === 1);
    // A setup flood used to forward every frame upstream and write the
    // setup blob to DO storage each time — unbounded provider/DO cost
    // inside one billed session, and a mid-session prompt swap.
    h.client.send(setup);
    h.client.send(setup);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.sent.length).toBe(1);
  });

  it("translates a microphone frame into the provider's own audio frame", async () => {
    const h = await openSession();
    h.client.send(JSON.stringify({ type: "audio.in", audio: "AAECAwQ=" }));
    await waitFor("the audio frame upstream", () => h.sent.length === 1);
    const frame = JSON.parse(h.sent[0]);
    expect(frame).toEqual({ realtimeInput: { audio: { data: "AAECAwQ=", mimeType: "audio/pcm;rate=16000" } } });
  });
});

describe("voice relay: enforcement", () => {
  it("closes a session at its ceiling and bills the clamped duration", async () => {
    // The object's floor is 30 seconds; age the session past it and fire the
    // timer.
    const h = await openSession({ maxSeconds: 30, priceMicrosPerMin: 60_000 });
    await runInDurableObject(h.stub, async (instance: any) => {
      const state = await instance.ctx.storage.get("session");
      await instance.ctx.storage.put("session", { ...state, startedAt: Date.now() - 90_000 });
    });
    await runInDurableObject(h.stub, (instance: any) => instance.alarm());

    const closed = await row(h.id);
    expect(closed.closed_at).toBeTruthy();
    // Thirty seconds, not ninety: the ceiling is the bound.
    expect(closed.duration_ms).toBe(30_000);
    // Thirty seconds at $0.06/minute.
    expect(closed.cost_micros).toBe(30_000);
    expect(await counter("ai_voice_ms_inst:student-1")).toBe(30_000);
    expect(await counter("ai_voice_micros_inst:student-1")).toBe(30_000);
    expect(await counter("ai_voice_calls_inst:student-1")).toBe(1);
  });

  it("closes and bills a session the client walks away from", async () => {
    const h = await openSession({ maxSeconds: 600, priceMicrosPerMin: 23_000 });
    await runInDurableObject(h.stub, async (instance: any) => {
      const state = await instance.ctx.storage.get("session");
      await instance.ctx.storage.put("session", { ...state, startedAt: Date.now() - 60_000 });
      // The client socket closing is the ordinary end of a call.
      instance.ctx.getWebSockets("client")[0].close(1000, "client_closed");
    });
    // The close event is what writes the bill; wait for the bill, not for a
    // duration that is supposed to be enough for it.
    await waitFor("the session to be billed", async () => !!(await row(h.id))?.closed_at);

    const closed = await row(h.id);
    expect(closed.closed_at).toBeTruthy();
    expect(closed.duration_ms).toBeGreaterThan(55_000);
    expect(closed.duration_ms).toBeLessThanOrEqual(600_000);
    expect(await counter("ai_voice_calls_inst:student-1")).toBe(1);
    expect(await counter("ai_voice_ms_inst:student-1")).toBe(closed.duration_ms);
  });

  it("bills once when the timer and a close both land", async () => {
    const h = await openSession({ maxSeconds: 600 });
    await runInDurableObject(h.stub, async (instance: any) => {
      const state = await instance.ctx.storage.get("session");
      await instance.ctx.storage.put("session", { ...state, startedAt: Date.now() - 30_000 });
      instance.ctx.getWebSockets("client")[0].close(1000, "client_closed");
    });
    await waitFor("the first bill", async () => !!(await row(h.id))?.closed_at);
    const first = await row(h.id);
    await runInDurableObject(h.stub, (instance: any) => instance.alarm());
    const second = await row(h.id);

    expect(second.closed_at).toBe(first.closed_at);
    expect(second.duration_ms).toBe(first.duration_ms);
    expect(await counter("ai_voice_calls_inst:student-1")).toBe(1);
    expect(await counter("ai_voice_ms_inst:student-1")).toBe(first.duration_ms);
  });

  it("does not bill a session that was prepared and never opened", async () => {
    const id = sessionId();
    await (env as any).DB.prepare(
      `INSERT INTO ai_voice_sessions (id, user_id, provider, model, funding, started_at, max_seconds, price_micros_per_min)
       VALUES (?, 'student-2', 'google', 'google/gemini-4-live', 'instance', ?, 600, 23000)`,
    )
      .bind(id, Date.now())
      .run();
    const stub = (env as any).VOICE_RELAY.getByName(id) as DurableObjectStub;
    await stub.fetch(
      new Request("https://voice-relay/prepare", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: id,
          userId: "student-2",
          funding: "instance",
          maxSeconds: 600,
          priceMicrosPerMin: 23_000,
          ticket: "t",
          upstreamUrl: "wss://provider.invalid/session",
          protocol: "gemini-live/1",
          inputRate: 16_000,
          modelId: "gemini-4-live",
          voice: "Charon",
        }),
      }),
    );
    // The ticket alarm fires: nothing ran, nothing is billed.
    await runInDurableObject(stub, (instance: any) => instance.alarm());
    const closed = await row(id);
    expect(closed.closed_at).toBeTruthy();
    expect(closed.duration_ms).toBe(0);
    expect(await counter("ai_voice_calls_inst:student-2")).toBe(0);
    expect(await counter("ai_voice_ms_inst:student-2")).toBe(0);
  });
});

describe("voice relay: the ticket window", () => {
  it("is short enough that an abandoned prepare cannot hold a session for long", () => {
    expect(VOICE_TICKET_TTL_MS).toBeLessThanOrEqual(5 * 60_000);
    expect(VOICE_TICKET_TTL_MS).toBeGreaterThan(60_000);
  });
});

describe("voice relay: a session on the second provider", () => {
  it("opens the provider socket with its own auth and maps its frames", async () => {
    const h = await openSession({
      protocol: "openai-live/1",
      modelId: "gpt-live-1.2",
      voice: "marin",
      upstreamHeaders: { authorization: "Bearer sk-test-key" },
    });

    // The project key is on the socket the object opened, and nowhere else.
    expect(h.openArgs[0].headers?.authorization).toBe("Bearer sk-test-key");

    // The client's setup becomes the provider's session.start.
    h.client.send(
      JSON.stringify({ type: "setup", systemPrompt: "You are the patient.", transcripts: true, history: [] }),
    );
    await waitFor("the session.start frame", () => h.sent.length === 1);
    const start = JSON.parse(h.sent[0]);
    expect(start.type).toBe("session.start");
    expect(start.session.model).toBe("gpt-live-1.2");
    expect(start.session.audio.format).toEqual({ type: "audio/pcm", rate: 24_000 });
    expect(start.session.delegation).toBeNull();

    // Microphone audio is forwarded as the provider's append event.
    h.client.send(JSON.stringify({ type: "audio.in", audio: "AAECAwQ=" }));
    await waitFor("the append frame", () => h.sent.length === 2);
    expect(JSON.parse(h.sent[1])).toEqual({ type: "session.input_audio.append", audio: "AAECAwQ=" });

    // The provider streams fragments with no boundary; the client sees them as
    // partials, and one assembled final when the student speaks again.
    const frames: any[] = [];
    h.client.addEventListener("message", (event: MessageEvent) => frames.push(JSON.parse(String(event.data))));

    await runInDurableObject(h.stub, (instance: any) => {
      const peer = instance.__peer as WebSocket;
      peer.send(JSON.stringify({ type: "session.output_transcript.delta", delta: "Since " }));
      peer.send(JSON.stringify({ type: "session.output_transcript.delta", delta: "when?" }));
    });
    await waitFor("the two output partials", () => frames.filter((f) => f.type === "output.partial").length === 2);
    await runInDurableObject(h.stub, (instance: any) => {
      const peer = instance.__peer as WebSocket;
      peer.send(JSON.stringify({ type: "session.input_transcript.delta", delta: "Three days." }));
    });
    await waitFor("the assembled turn", () => frames.some((f) => f.type === "input.partial"));

    expect(frames.filter((f) => f.type === "output.partial").map((f) => f.text)).toEqual(["Since ", "when?"]);
    expect(frames.find((f) => f.type === "output.final")?.text).toBe("Since when?");
    const finalIndex = frames.findIndex((f) => f.type === "output.final");
    expect(frames[finalIndex + 1].type).toBe("turn.end");
    expect(frames[finalIndex + 2]).toEqual({ type: "input.partial", text: "Three days." });
  });

  it("still bills a session on the second provider at its own rate", async () => {
    const h = await openSession({
      protocol: "openai-live/1",
      modelId: "gpt-live-1.2",
      priceMicrosPerMin: 50_000,
      maxSeconds: 600,
    });
    await runInDurableObject(h.stub, async (instance: any) => {
      const state = await instance.ctx.storage.get("session");
      await instance.ctx.storage.put("session", { ...state, startedAt: Date.now() - 120_000 });
      instance.ctx.getWebSockets("client")[0].close(1000, "client_closed");
    });
    await waitFor("the bill", async () => !!(await row(h.id))?.closed_at);
    const closed = await row(h.id);
    expect(closed.duration_ms).toBeGreaterThan(110_000);
    // Two minutes at $0.05.
    expect(closed.cost_micros).toBeGreaterThan(95_000);
    expect(closed.cost_micros).toBeLessThan(105_000);
  });
});

describe("voice relay: frames that are junk rather than protocol errors", () => {
  // These two shapes reached the provider on this branch's first cut. Before the
  // relay existed the browser dropped them before sending - the capture worklet
  // handler skipped a falsy frame, and there was no typed turn on the socket at
  // all - so forwarding them was a change to what Google saw, not a new
  // capability. Both are asserted against the provider socket, because a return
  // value from the boundary is not what a student's session is exposed to.

  // A dropped frame sends nothing, so "nothing arrived" is not observable on its
  // own - and a sleep long enough to believe it is exactly the bet that made
  // this file flaky. Each case follows the junk with a real frame and waits for
  // that one: what arrives proves both that the junk was dropped and that the
  // socket survived it.

  it("does not forward an empty microphone frame, and keeps the session open", async () => {
    const h = await openSession();
    h.client.send(JSON.stringify({ type: "audio.in", audio: "" }));
    h.client.send(JSON.stringify({ type: "audio.in", audio: "AAECAwQ=" }));
    await waitFor("the real frame after the junk one", () => h.sent.length >= 1);
    expect(h.sent).toHaveLength(1);
    expect(JSON.parse(h.sent[0]).realtimeInput.audio.data).toBe("AAECAwQ=");
  });

  it("does not forward a blank typed turn, and keeps the session open", async () => {
    const h = await openSession();
    h.client.send(JSON.stringify({ type: "text.in", text: "   " }));
    h.client.send(JSON.stringify({ type: "text.in", text: "Is the pain worse at night?" }));
    await waitFor("the real turn after the blank one", () => h.sent.length >= 1);
    expect(h.sent).toHaveLength(1);
    expect(JSON.parse(h.sent[0]).clientContent.turns[0].parts[0].text).toBe("Is the pain worse at night?");
  });

  it("drops an empty microphone frame on the second provider too", async () => {
    const h = await openSession({ protocol: "openai-live/1", modelId: "gpt-live-1.2", voice: "marin" });
    h.client.send(JSON.stringify({ type: "audio.in", audio: "" }));
    h.client.send(JSON.stringify({ type: "audio.in", audio: "AAECAwQ=" }));
    await waitFor("the real frame after the junk one", () => h.sent.length >= 1);
    expect(h.sent).toHaveLength(1);
    expect(JSON.parse(h.sent[0])).toEqual({ type: "session.input_audio.append", audio: "AAECAwQ=" });
  });

  it("still closes the socket on a frame no provider speaks", async () => {
    // The guard is narrow on purpose: junk is dropped, but a frame that is not
    // osler-voice/1 at all remains a protocol error.
    const h = await openSession();
    h.client.send(JSON.stringify({ type: "audio.in", audio: 42 }));
    await waitFor("the socket to close", () => h.client.readyState !== WebSocket.OPEN);
    expect(h.sent).toEqual([]);
  });
});

describe("voice relay: the Google path through the seam", () => {
  it("passes fragments straight through, because Gemini ends its own turns", async () => {
    // Gemini declares neither flag, so emit() must be a no-op: no assembly into
    // an output.final, and no invented turn.end when the student speaks next.
    const h = await openSession();
    const frames: any[] = [];
    h.client.addEventListener("message", (event: MessageEvent) => frames.push(JSON.parse(String(event.data))));

    await runInDurableObject(h.stub, (instance: any) => {
      const peer = instance.__peer as WebSocket;
      peer.send(JSON.stringify({ serverContent: { outputTranscription: { text: "Since " } } }));
      peer.send(JSON.stringify({ serverContent: { outputTranscription: { text: "when?" } } }));
      peer.send(JSON.stringify({ serverContent: { inputTranscription: { text: "Three days." } } }));
    });
    await waitFor("the three frames", () => frames.length >= 3);

    expect(frames.map((f) => f.type)).toEqual(["output.partial", "output.partial", "input.partial"]);
    expect(frames.find((f) => f.type === "output.final")).toBeUndefined();
    expect(frames.find((f) => f.type === "turn.end")).toBeUndefined();
  });
});

describe("voice relay: a slow machine, and a warm object", () => {
  it("delivers a frame when the relay's own path is slower than any fixed sleep", async () => {
    // The proof that the file no longer bets on the clock: the relay is made to
    // take 120 ms per frame, which is what a loaded runner did to it, and the
    // assertion still holds because it waits for the frame rather than for a
    // duration. A fixed sleep here would fail, which is how this file failed in
    // CI on three unrelated branches.
    const h = await openSession();
    await slowRelay(h.stub, 120);
    h.client.send(JSON.stringify({ type: "audio.in", audio: "AAECAwQ=" }));
    await waitFor("the audio frame upstream", () => h.sent.length === 1);
    expect(JSON.parse(h.sent[0]).realtimeInput.audio.data).toBe("AAECAwQ=");
  });

  it("starts a session with no turn state left by whatever the object was holding", async () => {
    // outputBuffer and modelSpoke are instance memory, and a Durable Object
    // outlives the session it served. Whatever an earlier session left there, a
    // new one must begin empty - otherwise a student's caption could end with
    // another student's words.
    const h = await openSession({
      protocol: "openai-live/1",
      modelId: "gpt-live-1.2",
      voice: "marin",
      // Prepared but not yet opened: this is the object's memory between two
      // sessions on the same name, before the second one starts.
      beforeOpen: (instance) => {
        instance.outputBuffer = "stale caption from an earlier session";
        instance.modelSpoke = true;
      },
    });

    const frames: any[] = [];
    h.client.addEventListener("message", (event: MessageEvent) => frames.push(JSON.parse(String(event.data))));
    await runInDurableObject(h.stub, (instance: any) => {
      const peer = instance.__peer as WebSocket;
      peer.send(JSON.stringify({ type: "session.output_transcript.delta", delta: "Fresh words." }));
    });
    await waitFor("the partial", () => frames.some((f) => f.type === "output.partial"));
    await runInDurableObject(h.stub, (instance: any) => {
      const peer = instance.__peer as WebSocket;
      peer.send(JSON.stringify({ type: "session.input_transcript.delta", delta: "Go on." }));
    });
    await waitFor("the assembled turn", () => frames.some((f) => f.type === "output.final"));

    expect(frames.find((f) => f.type === "output.final")?.text).toBe("Fresh words.");
  });
});
