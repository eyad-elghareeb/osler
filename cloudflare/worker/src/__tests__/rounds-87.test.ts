/**
 * Round 87: the email relay's bodies refuse like the other workers'.
 *
 * Rounds 82/84/85 taught the main worker to refuse a duplicate key
 * and a case-variant known field, naming the field, and to surface
 * that refusal instead of swallowing it into defaults; round 86
 * carried the same refusal to the AI worker. The email relay — the
 * seam that holds the Gmail account and its App Password — still
 * read /send and /batch with bare request.json(): last-value-wins,
 * unbounded, no depth cap. So {"to":"student@x","to":"other@x"}
 * mailed the second address, a duplicate "messages" sent the second
 * batch, and {"idempotencyKey":"k","idempotencyKey":""} on a batch
 * message read as no key, so a queue retry mailed the student
 * twice; a case-variant "IdempotencyKey" did the same by being
 * ignored, and "Html" beside "text" silently dropped the part
 * carrying the reset link. A body parsing to null threw past the
 * entry as a 500.
 *
 * The relay now reads through the shared readBoundedJson under a
 * 16 MB cap (twice the AI worker's, for the 50-message batch
 * fan-out), with its own envelope fields named as known — the main
 * table deliberately omits them, because content data may carry a
 * "Text" key. A refusal rethrows to the entry and answers as itself
 * (400, or 413 oversized); auth still runs first, and a merely
 * malformed body still gets the routes' generic 400.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Wiring the webhook dispatcher to its events remains pending.
 */
import { describe, expect, it } from "vitest";
import emailWorker from "../../../email-worker/src/index.ts";
import { safeParseJSON } from "../json-body";

const env = () => ({
  GMAIL_USER: "relay@example.com",
  GMAIL_APP_PASSWORD: "app-password",
  EMAIL_TOKEN: "test-token-test-token",
});

const call = (path: string, rawBody: string, headers: Record<string, string> = {}) =>
  emailWorker.fetch(
    new Request(`https://osler-email${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-token-test-token",
        ...headers,
      },
      body: rawBody,
    }),
    env() as any,
  );

describe("duplicate keys refuse at the email seam, not last-wins", () => {
  it("a duplicate recipient never reaches SMTP", async () => {
    const response = await call(
      "/send",
      '{"to":"student@example.com","to":"other@example.com","subject":"Reset","text":"link"}',
    );
    expect(response.status).toBe(400);
    expect((await response.json() as any).error).toContain('Duplicate JSON key "to"');
  });

  it("an escaped duplicate spelling refuses too", async () => {
    const response = await call(
      "/send",
      '{"to":"student@example.com","subject":"Reset","text":"link","t\\u006f":"other@example.com"}',
    );
    expect(response.status).toBe(400);
    expect((await response.json() as any).error).toContain('Duplicate JSON key "to"');
  });

  it("a duplicate messages sends neither batch", async () => {
    const one = '[{"to":"a@example.com","subject":"S","text":"t"}]';
    const two = '[{"to":"b@example.com","subject":"S","text":"t"}]';
    const response = await call("/batch", `{"messages":${one},"messages":${two}}`);
    expect(response.status).toBe(400);
    expect((await response.json() as any).error).toContain('Duplicate JSON key "messages"');
  });

  it("a duplicate idempotencyKey inside a batch message refuses", async () => {
    // Last-wins read the key as "" — no dedupe, so a retry re-mailed.
    const response = await call(
      "/batch",
      '{"messages":[{"to":"a@example.com","subject":"S","text":"t","idempotencyKey":"job-1","idempotencyKey":""}]}',
    );
    expect(response.status).toBe(400);
    expect((await response.json() as any).error).toContain('Duplicate JSON key "idempotencyKey"');
  });

  it("a duplicate nested in a batch message refuses", async () => {
    const response = await call(
      "/batch",
      '{"messages":[{"to":"a@example.com","to":"b@example.com","subject":"S","text":"t"}]}',
    );
    expect(response.status).toBe(400);
    expect((await response.json() as any).error).toContain('Duplicate JSON key "to"');
  });
});

describe("case-variant envelope fields refuse, not drop", () => {
  it('"IdempotencyKey" is not a dedupe bypass', async () => {
    const response = await call(
      "/batch",
      '{"messages":[{"to":"a@example.com","subject":"S","text":"t","IdempotencyKey":"job-1"}]}',
    );
    expect(response.status).toBe(400);
    expect((await response.json() as any).error).toContain('exact spelling "idempotencyKey"');
  });

  it('"Html" beside text does not silently drop the HTML part', async () => {
    const response = await call(
      "/send",
      '{"to":"a@example.com","subject":"Reset","text":"see html","Html":"<a href=\\"https://x\\">reset</a>"}',
    );
    expect(response.status).toBe(400);
    expect((await response.json() as any).error).toContain('exact spelling "html"');
  });

  it("the extra fields refuse only where they are named", () => {
    // Content data may carry a "Text" key; the main table omits it.
    expect(safeParseJSON('{"Text":"x"}')).toEqual({ Text: "x" });
    expect(() => safeParseJSON('{"Text":"x"}', 32, ["text"])).toThrowError(/exact spelling "text"/);
    expect(safeParseJSON('{"text":"x"}', 32, ["text"])).toEqual({ text: "x" });
  });
});

describe("the email seam body is bounded and depth-capped", () => {
  it("an oversized declared body answers 413, not a buffered parse", async () => {
    const response = await call("/send", '{"pad":"x"}', {
      "content-length": "16000001",
    });
    expect(response.status).toBe(413);
    expect((await response.json() as any).error).toContain("too large");
  });

  it("a too-deep body answers 400 naming the nesting", async () => {
    const deep = `{"messages":${"[".repeat(40)}1${"]".repeat(40)}}`;
    const response = await call("/batch", deep);
    expect(response.status).toBe(400);
    expect((await response.json() as any).error).toContain("too deeply nested");
  });

  it("a merely malformed body still gets the generic 400", async () => {
    const response = await call("/send", "{not json");
    expect(response.status).toBe(400);
    expect((await response.json() as any).error).toBe("Invalid JSON");
  });

  it("a body parsing to null is a 400, not a 500", async () => {
    for (const path of ["/send", "/batch"]) {
      const response = await call(path, "null");
      expect(response.status).toBe(400);
      expect((await response.json() as any).error).toBe("Invalid JSON");
    }
  });

  it("auth still runs before the body is read", async () => {
    const response = await emailWorker.fetch(
      new Request("https://osler-email/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"to":"a@example.com","to":"b@example.com","subject":"S","text":"t"}',
      }),
      env() as any,
    );
    expect(response.status).toBe(401);
    expect((await response.json() as any).error).toBe("Unauthorized");
  });

  it("a valid body still flows to validation", async () => {
    // An invalid batch entry is reported per-message, never sent —
    // proving the exact-spelling envelope parsed and reached the
    // handler without opening an SMTP session.
    const response = await call(
      "/batch",
      '{"messages":[{"to":"not-an-address","subject":"S","text":"t","idempotencyKey":"job-1"}]}',
    );
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body).toMatchObject({ sent: 0, total: 1 });
    expect(body.results[0]).toMatchObject({ sent: false, error: "invalid fields" });
  });
});

describe("an unconfigured relay fails closed with 503, health leaks no mode", () => {
  // Integration of contributor PR #1120: a missing/short EMAIL_TOKEN,
  // a missing GMAIL_USER, a partial OAuth set, or no credential at
  // all is a misconfigured instance, not a caller error and not an
  // internal fault — every route answers 503, and the unauthenticated
  // health check reports { ok } only, never the connection mode,
  // the sender address, or which secret is missing.
  const TOKEN = "relay-test-token-0123456789";
  const base = { GMAIL_USER: "relay@example.com", EMAIL_TOKEN: TOKEN };
  const health = (relayEnv: Record<string, unknown>) =>
    emailWorker.fetch(new Request("https://osler-email/health"), relayEnv as any);
  const post = (path: string, relayEnv: Record<string, unknown>) =>
    emailWorker.fetch(
      new Request(`https://osler-email${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${TOKEN}`,
        },
        body:
          path === "/send"
            ? '{"to":"student@example.com","subject":"Reset","text":"link"}'
            : '{"messages":[{"to":"student@example.com","subject":"Reset","text":"link"}]}',
      }),
      relayEnv as any,
    );

  it("health is { ok: true } for either full connection method", async () => {
    for (const relayEnv of [
      { ...base, GMAIL_APP_PASSWORD: "abcd efgh ijkl mnop" },
      {
        ...base,
        GMAIL_OAUTH_CLIENT_ID: "client-id",
        GMAIL_OAUTH_CLIENT_SECRET: "client-secret",
        GMAIL_OAUTH_REFRESH_TOKEN: "refresh-token",
      },
    ]) {
      const response = await health(relayEnv);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    }
  });

  it("health is 503 { ok: false } until fully configured, naming nothing", async () => {
    for (const relayEnv of [
      base, // no credential at all
      { ...base, GMAIL_APP_PASSWORD: "   " }, // whitespace is not a credential
      { ...base, GMAIL_OAUTH_CLIENT_ID: "client-id", GMAIL_APP_PASSWORD: "abcd" }, // partial OAuth, no SMTP fallback
      { GMAIL_USER: base.GMAIL_USER, GMAIL_APP_PASSWORD: "abcd", EMAIL_TOKEN: "short" },
      { GMAIL_APP_PASSWORD: "abcd", EMAIL_TOKEN: TOKEN }, // no sender
    ]) {
      const response = await health(relayEnv);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ ok: false });
    }
  });

  it("/send and /batch answer 503 for partial OAuth and for no credential", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { ...base, GMAIL_OAUTH_CLIENT_ID: "client-id", GMAIL_APP_PASSWORD: "abcd" },
        "Gmail OAuth is partially configured",
      ],
      [base, "Relay is not configured"],
      [{ GMAIL_APP_PASSWORD: "abcd", EMAIL_TOKEN: TOKEN }, "Relay is not configured"],
    ];
    for (const path of ["/send", "/batch"]) {
      for (const [relayEnv, error] of cases) {
        const response = await post(path, relayEnv);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error });
      }
    }
  });
});
