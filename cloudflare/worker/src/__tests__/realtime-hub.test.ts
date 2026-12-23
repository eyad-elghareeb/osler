/**
 * The realtime hub, driven rather than read.
 *
 * Until this file existed, UserSyncHub had never been instantiated by a test:
 * `rg UserSyncHub` found production code, wrangler.toml and two docs. Everything
 * the hub enforces — the per-user socket cap, the conn-id attachment, the
 * origin-skip in notify, the close-on-anything-but-ping guard, the kind filter
 * and the poke caps — was proved by reading it. This drives a real Durable
 * Object from the test runtime, with real WebSocketPairs, one object per test so
 * no test can see another's sockets.
 */
import { describe, expect, it } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { MAX_HUB_SOCKETS, sessionTag } from "../realtime-hub";

let hubSeq = 0;
function hubName() {
  hubSeq += 1;
  return `hub-${Date.now()}-${hubSeq}`;
}

interface Conn {
  status: number;
  frames: string[];
  closed: { code?: number; reason?: string } | null;
  send: (data: string) => void;
}

/** The same upgrade the worker's route performs, minus the ticket check. */
async function connect(name: string, query: string): Promise<Conn> {
  const res = await env.USER_SYNC_HUB.getByName(name).fetch(
    new Request(`https://user-sync-hub.ws/upgrade?${query}`, { headers: { upgrade: "websocket" } }),
  );
  const conn: Conn = { status: res.status, frames: [], closed: null, send: () => {} };
  const ws = (res as Response & { webSocket?: WebSocket | null }).webSocket;
  if (!ws) return conn;
  ws.accept();
  ws.addEventListener("message", (event) => conn.frames.push(String((event as MessageEvent).data)));
  ws.addEventListener("close", (event) => {
    const close = event as CloseEvent;
    conn.closed = { code: close.code, reason: close.reason };
  });
  conn.send = (data: string) => ws.send(data);
  return conn;
}

/** Let queued socket events run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

/**
 * Wait until the close event actually lands. A fixed 25ms settle is a bet on
 * machine load: on a busy runner the close is queued but not delivered yet,
 * and the assertion reads `closed` as still null. Poll for the event itself
 * instead of guessing how long delivery takes; the deadline only bounds a
 * close that never comes, which then fails as it should.
 */
async function waitForClosed(conn: Conn) {
  const deadline = Date.now() + 2_000;
  while (!conn.closed && Date.now() < deadline) await settle();
}

async function onHub<T>(name: string, fn: (instance: any) => Promise<T> | T): Promise<T> {
  return runInDurableObject(env.USER_SYNC_HUB.getByName(name), (instance: any) => fn(instance)) as Promise<T>;
}

async function socketsOf(name: string) {
  return runInDurableObject(env.USER_SYNC_HUB.getByName(name), (_instance: any, state: any) =>
    state.getWebSockets().map((ws: any) => ({ attachment: ws.deserializeAttachment() })),
  );
}

describe("UserSyncHub upgrade", () => {
  it("refuses a request that is not a websocket upgrade", async () => {
    const res = await env.USER_SYNC_HUB.getByName(hubName()).fetch(new Request("https://user-sync-hub.ws/upgrade"));
    expect(res.status).toBe(426);
  });

  it("accepts an upgrade and tags the socket with its conn and session", async () => {
    const name = hubName();
    const conn = await connect(name, "conn=tab-1&sid=session-a");
    expect(conn.status).toBe(101);
    const seen = await runInDurableObject(env.USER_SYNC_HUB.getByName(name), (_instance: any, state: any) => ({
      count: state.getWebSockets().length,
      taggedWithSession: state.getWebSockets(sessionTag("session-a")).length,
      attachment: state.getWebSockets()[0].deserializeAttachment(),
    }));
    expect(seen).toEqual({ count: 1, taggedWithSession: 1, attachment: { conn: "tab-1", sid: "session-a" } });
  });

  it("drops an unparseable conn or sid rather than trusting it", async () => {
    const name = hubName();
    await connect(name, `conn=${encodeURIComponent("bad conn;drop")}&sid=${encodeURIComponent("x".repeat(200))}`);
    const seen = await runInDurableObject(env.USER_SYNC_HUB.getByName(name), (_instance: any, state: any) => ({
      anon: state.getWebSockets("anon").length,
      none: state.getWebSockets("sid:none").length,
      attachment: state.getWebSockets()[0].deserializeAttachment(),
    }));
    expect(seen).toEqual({ anon: 1, none: 1, attachment: { conn: "", sid: "" } });
  });

  it("refuses the socket past the per-user cap", async () => {
    const name = hubName();
    for (let i = 0; i < MAX_HUB_SOCKETS; i += 1) {
      expect((await connect(name, `conn=dev-${i}&sid=s-1`)).status).toBe(101);
    }
    const refused = await connect(name, "conn=one-too-many&sid=s-1");
    expect(refused.status).toBe(429);
    expect(await socketsOf(name)).toHaveLength(MAX_HUB_SOCKETS);
  });
});

describe("UserSyncHub notify", () => {
  it("pokes every other device and skips the connection that caused the push", async () => {
    const name = hubName();
    const a = await connect(name, "conn=dev-a&sid=s-1");
    const b = await connect(name, "conn=dev-b&sid=s-1");
    await onHub(name, (instance) => instance.notify("dev-a", ["flashcards"]));
    await settle();
    expect(a.frames).toEqual([]);
    expect(JSON.parse(b.frames[0])).toEqual({ t: "sync", kinds: ["flashcards"] });
  });

  it("pokes everyone when the origin is unknown or empty", async () => {
    const name = hubName();
    const a = await connect(name, "conn=dev-a&sid=s-1");
    const b = await connect(name, "conn=dev-b&sid=s-1");
    await onHub(name, (instance) => instance.notify("", ["notes"]));
    await settle();
    expect(a.frames).toHaveLength(1);
    expect(b.frames).toHaveLength(1);
  });

  it("drops kinds it does not know", async () => {
    const name = hubName();
    const a = await connect(name, "conn=dev-a&sid=s-1");
    await onHub(name, (instance) => instance.notify("", ["not-a-kind", "flashcards"]));
    await settle();
    expect(JSON.parse(a.frames[0]).kinds).toEqual(["flashcards"]);
  });

  it("sends nothing when every kind is unknown", async () => {
    const name = hubName();
    const a = await connect(name, "conn=dev-a&sid=s-1");
    await onHub(name, (instance) => instance.notify("", ["nope"]));
    await settle();
    expect(a.frames).toEqual([]);
  });

  it("clamps a long kind list instead of sending it whole", async () => {
    const name = hubName();
    const a = await connect(name, "conn=dev-a&sid=s-1");
    const many = Array.from({ length: 100 }, (_, i) => `k${i}`);
    await onHub(name, (instance) => instance.notify("", many));
    await settle();
    expect(a.frames).toEqual([]);
  });
});

describe("UserSyncHub client messages", () => {
  it("tolerates the ping heartbeat", async () => {
    const name = hubName();
    const a = await connect(name, "conn=dev-a&sid=s-1");
    a.send("ping");
    await settle();
    expect(a.closed).toBeNull();
  });

  it("closes the socket on anything else, so a client cannot loop wake-ups", async () => {
    const name = hubName();
    const a = await connect(name, "conn=dev-a&sid=s-1");
    a.send("notify me");
    await waitForClosed(a);
    expect(a.closed?.code).toBe(1008);
  });
});

describe("UserSyncHub closes sockets when a session ends", () => {
  it("closes only the revoked session's sockets", async () => {
    const name = hubName();
    const a = await connect(name, "conn=dev-a&sid=s-a");
    const b = await connect(name, "conn=dev-b&sid=s-b");
    await onHub(name, (instance) => instance.closeSession("s-a"));
    await waitForClosed(a);
    expect(a.closed?.code).toBe(1008);
    expect(b.closed).toBeNull();
  });

  it("stops poking a closed session's device", async () => {
    const name = hubName();
    const a = await connect(name, "conn=dev-a&sid=s-a");
    await onHub(name, (instance) => instance.closeSession("s-a"));
    await settle();
    await onHub(name, (instance) => instance.notify("", ["flashcards"]));
    await settle();
    expect(a.frames).toEqual([]);
  });

  it("closes everyone except the session that asked", async () => {
    const name = hubName();
    const a = await connect(name, "conn=dev-a&sid=s-a");
    const b = await connect(name, "conn=dev-b&sid=s-b");
    await onHub(name, (instance) => instance.closeOthers("s-b"));
    await waitForClosed(a);
    expect(a.closed?.code).toBe(1008);
    expect(b.closed).toBeNull();
  });

  it("closes every socket for the whole account", async () => {
    const name = hubName();
    const a = await connect(name, "conn=dev-a&sid=s-a");
    const b = await connect(name, "conn=dev-b&sid=s-b");
    await onHub(name, (instance) => instance.closeAll());
    await waitForClosed(a);
    await waitForClosed(b);
    expect(a.closed?.code).toBe(1008);
    expect(b.closed?.code).toBe(1008);
  });

  it("does nothing for an empty session id", async () => {
    const name = hubName();
    const a = await connect(name, "conn=dev-a&sid=s-a");
    await onHub(name, (instance) => instance.closeSession(""));
    await settle();
    expect(a.closed).toBeNull();
  });
});
