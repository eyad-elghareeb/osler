import { describe, it, expect } from "vitest";
import { requestBodyText } from "../index";
import { gzipString } from "../sync-docs";

/** A Request whose body is a STREAM of the given chunks and which carries no
 *  `content-length` — i.e. exactly what a chunked upload looks like, and the
 *  case the old gzip branch buffered whole before it could reject anything. */
function chunkedRequest(chunks: Uint8Array[], headers: Record<string, string> = {}): Request {
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(ch);
      c.close();
    },
  });
  return new Request("https://x/v1/sync", {
    method: "POST",
    headers,
    // @ts-expect-error — a ReadableStream body is legal in Workers but not in
    // the DOM Request typing this test runs under.
    body: stream,
    // Required by undici when a stream body is used.
    duplex: "half",
  } as RequestInit);
}

async function gzippedChunks(text: string): Promise<Uint8Array[]> {
  const b64 = await gzipString(text);
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return [bytes.subarray(0, 16), bytes.subarray(16, 40), bytes.subarray(40)];
}

describe("requestBodyText", () => {
  it("decompresses a chunked gzip body without a content-length", async () => {
    const text = "some payload ".repeat(400);
    const req = chunkedRequest(await gzippedChunks(text), { "content-encoding": "gzip" });
    expect(await requestBodyText(req, text.length)).toBe(text);
  });

  it("rejects a gzip body whose decompressed size is over the cap", async () => {
    const text = "some payload ".repeat(400);
    const req = chunkedRequest(await gzippedChunks(text), { "content-encoding": "gzip" });
    await expect(requestBodyText(req, 50)).rejects.toThrow("Request body is too large");
  });

  it("rejects an oversized plain body while streaming", async () => {
    const req = chunkedRequest([new Uint8Array(500), new Uint8Array(500)]);
    await expect(requestBodyText(req, 100)).rejects.toThrow("Request body is too large");
  });

  it("honours a declared content-length over the cap before reading anything", async () => {
    const req = chunkedRequest([new Uint8Array(10)], { "content-length": "999999" });
    await expect(requestBodyText(req, 100)).rejects.toThrow("Request body is too large");
  });

  it("ignores a non-numeric content-length instead of trusting NaN", async () => {
    // Number("abc") is NaN and `NaN > cap` is false, so a bogus header must not
    // short-circuit the real size test that follows it.
    const req = chunkedRequest([new Uint8Array(500)], { "content-length": "abc" });
    await expect(requestBodyText(req, 100)).rejects.toThrow("Request body is too large");
  });

  it("returns plain text unchanged and decodes multi-byte characters", async () => {
    const text = "مرحبا — plain body with multi-byte characters";
    const req = chunkedRequest([new TextEncoder().encode(text)]);
    expect(await requestBodyText(req, 10_000)).toBe(text);
  });

  it("treats an empty body as empty rather than throwing", async () => {
    const req = chunkedRequest([]);
    expect(await requestBodyText(req, 1000)).toBe("");
  });

  it("returns empty when a gzip body is absent entirely", async () => {
    const req = new Request("https://x/v1/sync", { method: "POST", headers: { "content-encoding": "gzip" } });
    expect(await requestBodyText(req, 1000)).toBe("");
  });
});
