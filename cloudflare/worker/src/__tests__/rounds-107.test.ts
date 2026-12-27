/**
 * Round 107: the voice relay's /prepare must refuse an envelope it
 * cannot run as written, not default or clamp it into a session.
 *
 * Round 88 taught /prepare to refuse a duplicate or case-variant
 * field instead of ignoring it into the 600s / price-0 defaults.
 * The correctly-spelled field with an unusable value still took
 * those defaults: maxSeconds null/"60"/0 stored a 600s/30s ceiling
 * nobody granted, 99999 clamped to 1800, priceMicrosPerMin
 * null/-5/"23000" priced an instance-funded session at 0, and
 * inputRate null/-1 forwarded audio at a rate the provider never
 * agreed to. String() coercion did the same for the identity
 * fields: ticket 123456 stored the guessable ticket "123456", and
 * an object sessionId stored "[object Object]". A non-string
 * upstream header value was cast through to the provider socket.
 *
 * The one caller (voice.ts) always sends every field in its
 * documented shape — policy ceiling 30..1800, integer price,
 * catalog input rate, string ids/ticket/url — so refusing anything
 * else breaks no real session; it only stops a malformed prepare
 * from minting a differently-billed one answering ok.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";

let seq = 0;
const prepare = (patch: Record<string, unknown>) => {
  seq += 1;
  const stub = (env as any).VOICE_RELAY.getByName(`rounds107-${Date.now()}-${seq}`);
  const body: Record<string, unknown> = {
    sessionId: "s1",
    userId: "u1",
    funding: "instance",
    maxSeconds: 60,
    priceMicrosPerMin: 23_000,
    ticket: "t1",
    upstreamUrl: "wss://provider.invalid/x",
    protocol: "gemini-live/1",
    inputRate: 16_000,
    modelId: "m",
    voice: "Charon",
    ...patch,
  };
  for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
  return stub.fetch(
    new Request("https://voice-relay/prepare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  ) as Promise<Response>;
};

describe("voice relay prepare refuses a reinterpreted ceiling or price", () => {
  it("a present-but-unusable maxSeconds never defaults or clamps", async () => {
    for (const maxSeconds of [null, "60", 0, 29, 1801, 99_999, 60.5, true, [60], undefined]) {
      const response = await prepare({ maxSeconds });
      expect(response.status, `maxSeconds=${JSON.stringify(maxSeconds)}`).toBe(400);
    }
  });

  it("a present-but-unusable price never prices the session at 0", async () => {
    for (const priceMicrosPerMin of [null, "23000", -5, 23_000.5, true, [23_000], undefined]) {
      const response = await prepare({ priceMicrosPerMin });
      expect(response.status, `priceMicrosPerMin=${JSON.stringify(priceMicrosPerMin)}`).toBe(400);
    }
  });

  it("a present-but-unusable inputRate never forwards at a made-up rate", async () => {
    for (const inputRate of [null, "16000", 0, -1, 16_000.5, 999_999, undefined]) {
      const response = await prepare({ inputRate });
      expect(response.status, `inputRate=${JSON.stringify(inputRate)}`).toBe(400);
    }
  });

  it("identity fields are strings or the prepare refuses", async () => {
    for (const patch of [
      { sessionId: 123 },
      { sessionId: { id: "s1" } },
      { userId: 123 },
      { ticket: 123_456 },
      { ticket: ["t1"] },
      { upstreamUrl: 123 },
      { upstreamUrl: "not a url" },
      { upstreamUrl: "https://provider.invalid/x" },
      { modelId: 123 },
      { voice: ["Charon"] },
    ]) {
      const response = await prepare(patch);
      expect(response.status, JSON.stringify(patch)).toBe(400);
    }
  });

  it("upstream headers are string-valued or the prepare refuses", async () => {
    for (const upstreamHeaders of [
      { authorization: 123 },
      { authorization: null },
      ["authorization"],
      "authorization: Bearer x",
      { "bad header": "x" },
      { authorization: "Bearer x\r\ninjected: y" },
    ]) {
      const response = await prepare({ upstreamHeaders });
      expect(response.status, JSON.stringify(upstreamHeaders)).toBe(400);
    }
  });

  it("the documented envelope still stores and answers ok", async () => {
    for (const patch of [
      {},
      { maxSeconds: 30 },
      { maxSeconds: 1800 },
      { priceMicrosPerMin: 0 },
      { inputRate: 24_000 },
      { upstreamHeaders: { authorization: "Bearer x" } },
      { modelId: "", voice: "" },
    ]) {
      const response = await prepare(patch);
      expect(response.status, JSON.stringify(patch)).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    }
  });
});
