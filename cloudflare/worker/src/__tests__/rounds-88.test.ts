/**
 * Round 88: the last bare body reads must refuse like the rest.
 *
 * Rounds 82/84/85 taught the main worker to refuse a duplicate key
 * and a case-variant known field, naming the field, and to surface
 * that refusal instead of swallowing it into defaults; rounds 86/87
 * carried the same refusal to the AI worker and the email relay.
 * Three reads inside the main worker still parsed bare:
 *
 *   - the voice relay's /prepare — a duplicate "funding" read
 *     last-value-wins could bill the instance for a student-funded
 *     session, a duplicate "maxSeconds" could raise the ceiling the
 *     object exists to enforce, a duplicate "upstreamUrl"/"ticket"
 *     swapped where the provider socket goes or who may open it, and
 *     a case-variant "MaxSeconds"/"PriceMicrosPerMin" was ignored
 *     into the 600s / price-0 defaults. Unbounded, too.
 *   - the MCP exam ctx's readJson — req.json() where the web admin
 *     path it claims to mirror refuses, so the same exam route read
 *     its body two ways depending on the interface.
 *   - the voice client's wire frames — a duplicate "type" or
 *     "systemPrompt" read last-value-wins, a case-variant
 *     "Transcripts" read as transcripts-off, and a history turn's
 *     "Role" was filtered out, dropping the turn without a word.
 *
 * /prepare now reads through the shared readBoundedJson under a
 * 64 KB cap with its envelope fields named as known, and answers a
 * refusal as itself; the exam ctx hands routes the web path's own
 * readJson; client frames parse through safeParseJSON with the
 * frame fields named, and a refusal rejects the frame.
 * audit:body-readers now fails on any bare request.json()/req.json()
 * in shipped worker source and pins all three wirings.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Wiring the webhook dispatcher to its events remains pending.
 */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { readClientFrame } from "../voice-protocol";

let seq = 0;
const prepare = (rawBody: string) => {
  seq += 1;
  const stub = (env as any).VOICE_RELAY.getByName(`rounds88-${Date.now()}-${seq}`);
  return stub.fetch(
    new Request("https://voice-relay/prepare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: rawBody,
    }),
  ) as Promise<Response>;
};

const valid = (extra = "") =>
  `{"sessionId":"s1","userId":"u1","funding":"student","maxSeconds":60,` +
  `"priceMicrosPerMin":23000,"ticket":"t1","upstreamUrl":"wss://provider.invalid/x",` +
  `"protocol":"gemini-live/1","inputRate":16000,"modelId":"m","voice":"Charon"${extra}}`;

describe("duplicate keys refuse at the voice relay, not last-wins", () => {
  it("a duplicate funding never reaches storage", async () => {
    const response = await prepare(valid().replace('"funding":"student"', '"funding":"student","funding":"instance"'));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('Duplicate JSON key "funding"');
  });

  it("a duplicate ceiling cannot raise itself", async () => {
    const response = await prepare(valid().replace('"maxSeconds":60', '"maxSeconds":60,"maxSeconds":1800'));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('Duplicate JSON key "maxSeconds"');
  });

  it("an escaped duplicate ticket spelling refuses too", async () => {
    const response = await prepare(valid(',"tick\\u0065t":"other"'));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('Duplicate JSON key "ticket"');
  });

  it("a case-variant ceiling is named, not defaulted to 600s", async () => {
    const response = await prepare(valid().replace('"maxSeconds":60', '"MaxSeconds":60'));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('"maxSeconds"');
  });

  it("a case-variant price is named, not priced at 0", async () => {
    const response = await prepare(valid().replace('"priceMicrosPerMin":23000', '"PriceMicrosPerMin":23000'));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('"priceMicrosPerMin"');
  });

  it("an oversized prepare is 413, not buffered whole", async () => {
    const response = await prepare(valid(`,"pad":"${"x".repeat(70_000)}"`));
    expect(response.status).toBe(413);
  });

  it("a merely malformed or null body is still Bad session", async () => {
    for (const raw of ["not json", "null", '"just a string"']) {
      const response = await prepare(raw);
      expect(response.status).toBe(400);
      expect(await response.text()).toBe("Bad session");
    }
  });

  it("a well-formed prepare still stores and answers ok", async () => {
    const response = await prepare(valid());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });
});

describe("voice client frames refuse duplicates and variants", () => {
  it("a duplicate type rejects instead of reading last-value-wins", () => {
    expect(readClientFrame('{"type":"interrupt","type":"setup","systemPrompt":"hi"}')).toEqual({ kind: "reject" });
  });

  it("a duplicate systemPrompt rejects", () => {
    expect(readClientFrame('{"type":"setup","systemPrompt":"a","systemPrompt":"b"}')).toEqual({ kind: "reject" });
  });

  it("a case-variant Transcripts rejects instead of reading as off", () => {
    expect(readClientFrame('{"type":"setup","systemPrompt":"hi","Transcripts":true}')).toEqual({ kind: "reject" });
  });

  it("a history turn's case-variant Role rejects instead of dropping the turn", () => {
    const raw = JSON.stringify({
      type: "setup",
      systemPrompt: "hi",
      history: [{ Role: "user", text: "hello" }],
    });
    expect(readClientFrame(raw)).toEqual({ kind: "reject" });
  });

  it("well-formed frames still read as themselves", () => {
    expect(readClientFrame('{"type":"setup","systemPrompt":"hi","transcripts":true,"history":[{"role":"user","text":"hello"}]}')).toEqual({
      kind: "frame",
      frame: { type: "setup", systemPrompt: "hi", transcripts: true, history: [{ role: "user", text: "hello" }] },
    });
    expect(readClientFrame('{"type":"audio.in","audio":"AAECAwQ="}')).toEqual({
      kind: "frame",
      frame: { type: "audio.in", audio: "AAECAwQ=" },
    });
    expect(readClientFrame('{"type":"interrupt"}')).toEqual({ kind: "frame", frame: { type: "interrupt" } });
  });
});
