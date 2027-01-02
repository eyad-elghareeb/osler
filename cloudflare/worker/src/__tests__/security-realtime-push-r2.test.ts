/**
 * Security lane C round 2 — realtime / push / analytics residuals.
 *
 *  - A hub socket with no session id in its attachment is
 *    unidentifiable: closeMatching's own contract says a revocation
 *    must not spare it, yet closeSession (keyed by one sid) and
 *    broadcast (which only checked expiry) both did — it kept
 *    receiving the account's pokes and survived every single-device
 *    sign-out. Fail closed: no sid, no poke, and any session close
 *    closes it too.
 *  - sendPush fetched the push service with no timeout: one hung
 *    endpoint held the cron fan-out page (and the admin/test send)
 *    open indefinitely, where the outbound dispatcher and every
 *    email provider already bound their fetches.
 *  - Analytics PII scrubbing knew other vendors' credential
 *    prefixes but not Osler's own: an osler_mcp_/osler_ac_ token
 *    whose random part happened to lack an uppercase letter (or a
 *    digit) survived the base64url pattern and was stored in
 *    detail/path/metric.
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { handleAnalyticsIngest } from "../analytics";
import { ensureShardSchema } from "../d1";
import { sendPush } from "../push";
import { dailyCounterCache } from "../shared/daily";

const db = () => (env as any).DB as D1Database;
const log = { info: () => {}, warn: () => {}, error: () => {}, requestId: "test", startedAt: 0 };

let hubSeq = 0;
function hubName() {
  hubSeq += 1;
  return `sec-r2-hub-${Date.now()}-${hubSeq}`;
}

interface Conn {
  frames: string[];
  closed: { code?: number; reason?: string } | null;
}

async function connect(name: string, query: string): Promise<Conn> {
  const res = await env.USER_SYNC_HUB.getByName(name).fetch(
    new Request(`https://user-sync-hub.ws/upgrade?${query}`, { headers: { upgrade: "websocket" } }),
  );
  const conn: Conn = { frames: [], closed: null };
  const ws = (res as Response & { webSocket?: WebSocket | null }).webSocket;
  if (!ws) return conn;
  ws.accept();
  ws.addEventListener("message", (event) => conn.frames.push(String((event as MessageEvent).data)));
  ws.addEventListener("close", (event) => {
    const close = event as CloseEvent;
    conn.closed = { code: close.code, reason: close.reason };
  });
  return conn;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
async function waitForClosed(conn: Conn) {
  const deadline = Date.now() + 2_000;
  while (!conn.closed && Date.now() < deadline) await settle();
}
const onHub = (name: string, fn: (instance: any) => Promise<void>) =>
  runInDurableObject(env.USER_SYNC_HUB.getByName(name), (instance: any) => fn(instance));

describe("realtime hub: a socket with no session id fails closed", () => {
  it("is closed instead of poked, while an identified socket still gets the poke", async () => {
    const name = hubName();
    const anon = await connect(name, "conn=tab-anon");
    const known = await connect(name, `conn=tab-known&sid=session-a&exp=${Date.now() + 60_000}`);
    await onHub(name, (instance) => instance.notify("", ["flashcards"]));
    await waitForClosed(anon);
    await settle();
    expect(anon.frames).toEqual([]);
    expect(anon.closed).not.toBeNull();
    expect(known.frames).toHaveLength(1);
    expect(known.closed).toBeNull();
  });

  it("does not survive a single-session close aimed at another session", async () => {
    const name = hubName();
    const anon = await connect(name, "conn=tab-anon");
    const known = await connect(name, `conn=tab-known&sid=session-a&exp=${Date.now() + 60_000}`);
    await onHub(name, (instance) => instance.closeSession("session-b"));
    await waitForClosed(anon);
    await settle();
    expect(anon.closed).not.toBeNull();
    expect(known.closed).toBeNull();
  });
});

describe("sendPush bounds its fetch", () => {
  it("carries an abort signal so a hung push service cannot hold the fan-out", async () => {
    const vapid = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const vapidJwk = await crypto.subtle.exportKey("jwk", vapid.privateKey);
    const vapidPublic = new Uint8Array(await crypto.subtle.exportKey("raw", vapid.publicKey));
    const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const uaPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
    const pushEnv = {
      VAPID_PUBLIC_KEY: b64(vapidPublic),
      VAPID_PRIVATE_KEY: vapidJwk.d,
      VAPID_SUBJECT: "mailto:test@example.com",
    } as never;
    const sub = {
      id: "1", user_id: "u1",
      endpoint: "https://web.push.apple.com/Q123",
      p256dh: b64(uaPublic),
      auth: b64(crypto.getRandomValues(new Uint8Array(16))),
    };
    let seenInit: RequestInit | null = null;
    const result = await sendPush(pushEnv, sub, { title: "Hi", body: "There", navigate: "/" }, async (_url, init) => {
      seenInit = init ?? {};
      return new Response(null, { status: 201 });
    });
    expect(result).toBe("sent");
    expect(seenInit!.signal).toBeInstanceOf(AbortSignal);
    expect(seenInit!.redirect).toBe("manual");
  });
});

describe("analytics ingest scrubs Osler's own credential prefixes", () => {
  beforeAll(async () => {
    await ensureShardSchema({ DB: db() } as any, "telemetry");
  });
  beforeEach(async () => {
    for (const key of Object.keys(dailyCounterCache)) delete dailyCounterCache[key];
    await db().prepare("DELETE FROM analytics_events WHERE session_id = 'sec-r2-tab'").run();
    await db().prepare("DELETE FROM analytics_presence WHERE session_id = 'sec-r2-tab'").run();
    await db().prepare("DELETE FROM daily_counters WHERE name IN ('analytics', 'analytics_js_error', 'analytics_presence')").run();
  });

  it("stores no osler_mcp_/osler_ac_ token in detail, path or metric", async () => {
    // Lowercase+digits only after the prefix: the shape the generic
    // base64url pattern (mixed case + digit) cannot see.
    const mcp = "osler_mcp_abc123def456abc123def456abc123def456abc12";
    const ac = "osler_ac_xyz789uvw012xyz789uvw012xyz789uvw012xyz78";
    const res = await handleAnalyticsIngest(
      new Request("https://app.example/v1/analytics/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sec-r2-tab",
          events: [
            { type: "js_error", path: `/x/${mcp}`, detail: { message: `failed with ${mcp} and ${ac}` } },
            { type: "api_call", path: "/v1/sync", metric: `GET /v1/mcp ${mcp}` },
          ],
        }),
      }),
      { DB: db() } as any,
      "https://app.example",
      log as any,
    );
    expect(res.status).toBe(200);
    const rows = await db().prepare(
      "SELECT path, metric_name, detail FROM analytics_events WHERE session_id = 'sec-r2-tab'",
    ).all<{ path: string; metric_name: string; detail: string }>();
    expect(rows.results).toHaveLength(2);
    for (const row of rows.results ?? []) {
      expect(row.path ?? "").not.toContain("osler_mcp_");
      expect(row.metric_name ?? "").not.toContain("osler_mcp_");
      expect(row.detail ?? "").not.toContain("osler_mcp_");
      expect(row.detail ?? "").not.toContain("osler_ac_");
    }
  });
});
