/**
 * Round 86: the AI worker's bodies refuse like the main worker's.
 *
 * Rounds 82/84/85 taught the main worker to refuse a duplicate key
 * and a case-variant known field, naming the field, and to surface
 * that refusal instead of swallowing it into defaults. The AI worker
 * — the seam that actually holds the provider keys, reached over the
 * service binding — still read every body with bare request.json():
 * last-value-wins, unbounded, no depth cap. So
 * {"funding":"student","funding":"instance"} billed the instance,
 * {"provider":"google","provider":""} on DELETE /keys/user read as
 * no provider and deleted EVERY key the student stored, and a
 * case-variant "Provider" did the same delete-all by being ignored.
 * "Funding" defaulted to instance funding; "MaxSeconds" to a longer
 * voice session than was asked for.
 *
 * The scan now lives in json-body.ts, standalone so both workers
 * share the one implementation (http.ts re-exports it; the AI worker
 * imports it directly rather than pulling the main worker's HTTP
 * plumbing into its bundle). The AI worker reads through
 * readBoundedJson under an 8 MB cap — eight times the 1 MB student
 * cap the main worker enforces before building the envelope — with
 * its own envelope fields named as known, because the main table
 * deliberately omits them: content data may carry a "Model" key.
 * A refusal rethrows to the entry and answers as itself; a merely
 * malformed body still gets the routes' generic 400.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Wiring the webhook dispatcher to its events remains pending.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { env as testEnv } from "cloudflare:test";
import aiWorker from "../../../ai-worker/src/index.ts";
import { BodyRefusalError, readBoundedJson, safeParseJSON } from "../json-body";

const env = () => ({
  DB: (testEnv as any).DB,
  AI_WORKER_TOKEN: "test-token-0123456789",
  AI_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64url"),
});

const call = (path: string, method: string, rawBody: string) =>
  aiWorker.fetch(
    new Request(`https://osler-ai${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-osler-ai-token": "test-token-0123456789",
        "x-osler-ai-contract": "1",
      },
      body: rawBody,
    }),
    env() as any,
  );

afterEach(() => vi.restoreAllMocks());

describe("duplicate keys refuse at the AI seam, not last-wins", () => {
  it("a duplicate funding never reaches a provider", async () => {
    let upstream = 0;
    vi.stubGlobal("fetch", async () => {
      upstream++;
      return Response.json({});
    });
    const response = await call(
      "/chat",
      "POST",
      '{"userId":"student-1","funding":"student","funding":"instance","feature":"tutor","provider":"google","model":"google/gemini-3.5-flash-lite","body":{"messages":[]}}',
    );
    expect(response.status).toBe(400);
    expect((await response.json() as any).message).toContain('Duplicate JSON key "funding"');
    expect(upstream).toBe(0);
  });

  it("an escaped duplicate spelling refuses too", async () => {
    const response = await call(
      "/decisions",
      "POST",
      '{"userId":"student-1","funding":"student","fund\\u0069ng":"instance","feature":"decisions","model":"google/gemini-decision-2","body":{"input":"x","questions":{"c0":{"type":"noul"}}}}',
    );
    expect(response.status).toBe(400);
    expect((await response.json() as any).message).toContain('Duplicate JSON key "funding"');
  });

  it("a duplicate nested in the upstream body refuses", async () => {
    const response = await call(
      "/decisions",
      "POST",
      '{"userId":"student-1","funding":"student","feature":"decisions","model":"google/gemini-decision-2","legacyKey":"k","body":{"input":"x","input":"y","questions":{}}}',
    );
    expect(response.status).toBe(400);
    expect((await response.json() as any).message).toContain('Duplicate JSON key "input"');
  });

  it("a duplicate provider on DELETE /keys/user deletes nothing", async () => {
    const put = await call(
      "/keys/user",
      "PUT",
      '{"userId":"round86-student","provider":"google","apiKey":"round86-key"}',
    );
    expect(put.status).toBe(200);

    // Last-wins read provider as "" — the delete-every-key shape.
    const refused = await call(
      "/keys/user",
      "DELETE",
      '{"userId":"round86-student","provider":"google","provider":""}',
    );
    expect(refused.status).toBe(400);
    expect((await refused.json() as any).message).toContain('Duplicate JSON key "provider"');

    const listed = await aiWorker.fetch(
      new Request("https://osler-ai/keys/user?userId=round86-student", {
        headers: { "x-osler-ai-token": "test-token-0123456789", "x-osler-ai-contract": "1" },
      }),
      env() as any,
    );
    expect((await listed.json() as any).providers).toContain("google");
  });
});

describe("the one query read refuses a conflicting repeat", () => {
  const get = (query: string) =>
    aiWorker.fetch(
      new Request(`https://osler-ai/keys/user?${query}`, {
        headers: { "x-osler-ai-token": "test-token-0123456789", "x-osler-ai-contract": "1" },
      }),
      env() as any,
    );

  it("?userId=a&userId=b refuses; an identical repeat answers", async () => {
    const refused = await get("userId=round86-student&userId=someone-else");
    expect(refused.status).toBe(400);
    expect((await refused.json() as any).message).toContain('"userId" must appear once');
    const identical = await get("userId=round86-student&userId=round86-student");
    expect(identical.status).toBe(200);
  });
});

describe("case-variant envelope fields refuse, not default", () => {
  it('"Provider" on DELETE /keys/user is not a delete-all', async () => {
    const response = await call(
      "/keys/user",
      "DELETE",
      '{"userId":"round86-student","Provider":"google"}',
    );
    expect(response.status).toBe(400);
    expect((await response.json() as any).message).toContain('exact spelling "provider"');
  });

  it('"Funding" does not default to instance funding', async () => {
    const response = await call(
      "/voice/session",
      "POST",
      '{"userId":"student-1","Funding":"student","feature":"voice","model":"google/gemini-4-live"}',
    );
    expect(response.status).toBe(400);
    expect((await response.json() as any).message).toContain('exact spelling "funding"');
  });

  it("the extra fields refuse only where they are named", () => {
    // Content data may carry a "Model" key; the main table omits it.
    expect(safeParseJSON('{"Model":"x"}')).toEqual({ Model: "x" });
    expect(() => safeParseJSON('{"Model":"x"}', 32, ["model"])).toThrow(BodyRefusalError);
    expect(safeParseJSON('{"model":"x"}', 32, ["model"])).toEqual({ model: "x" });
  });
});

describe("the AI seam body is bounded and depth-capped", () => {
  it("an oversized body answers 413, not a buffered parse", async () => {
    const response = await call("/chat", "POST", `{"pad":"${"x".repeat(8_000_001)}"}`);
    expect(response.status).toBe(413);
    expect((await response.json() as any).message).toContain("too large");
  });

  it("a too-deep body answers 400 naming the nesting", async () => {
    const deep = `{"a":${"[".repeat(40)}1${"]".repeat(40)}}`;
    const response = await call("/chat", "POST", deep);
    expect(response.status).toBe(400);
    expect((await response.json() as any).message).toContain("too deeply nested");
  });

  it("the cap holds on a chunked body with no content-length", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"pad":"'));
        controller.enqueue(new Uint8Array(2048).fill(120));
        controller.enqueue(new TextEncoder().encode('"}'));
        controller.close();
      },
    });
    const request = new Request("https://osler-ai/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      // @ts-expect-error duplex is required by the runtime for stream bodies
      duplex: "half",
    });
    const error = await readBoundedJson(request, 1024).catch((e) => e);
    expect(error).toBeInstanceOf(BodyRefusalError);
    expect(error.status).toBe(413);
  });

  it("a merely malformed body still gets the generic 400", async () => {
    const response = await call("/chat", "POST", "{not json");
    expect(response.status).toBe(400);
    expect((await response.json() as any).message).toBe("Malformed body");
  });

  it("a valid body still flows", async () => {
    let seen: any = null;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen = JSON.parse(String(init.body));
      return Response.json({ answers: {}, usage: { total_input_tokens: 10 } });
    });
    const response = await call(
      "/decisions",
      "POST",
      '{"userId":"student-1","funding":"student","feature":"decisions","model":"google/gemini-decision-2","legacyKey":"k","body":{"input":"x","questions":{"c0":{"type":"noul"}}}}',
    );
    expect(response.status).toBe(200);
    expect(seen.model).toBe("gemini-decision-2");
  });
});
