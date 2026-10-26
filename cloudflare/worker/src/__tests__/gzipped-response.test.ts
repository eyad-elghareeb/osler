import { describe, it, expect } from "vitest";
import { gzippedJson } from "../index";
import { gunzipBytesBounded } from "../sync-docs";

const request = (acceptEncoding: string | null): Request =>
  new Request("https://x/v1/sync", {
    method: "GET",
    headers: acceptEncoding === null ? {} : { "accept-encoding": acceptEncoding },
  });

const bigBody = { docs: { qbank: { records: { pad: "x".repeat(64_000) } } } };

describe("gzippedJson", () => {
  it("gzips a large body for a client that accepts gzip", async () => {
    const res = await gzippedJson(request("gzip, br, zstd"), bigBody, 200, "https://app");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("vary")).toContain("Accept-Encoding");
    const text = await gunzipBytesBounded(new Uint8Array(await res.arrayBuffer()), 1_000_000);
    expect(JSON.parse(text)).toEqual(bigBody);
  });

  it("stays plain for a client that does not accept gzip", async () => {
    const res = await gzippedJson(request("identity"), bigBody, 200, "https://app");
    expect(res.headers.get("content-encoding")).toBeNull();
    await expect(res.json()).resolves.toEqual(bigBody);
  });

  it("stays plain below the threshold — gzip's CPU for nothing", async () => {
    const res = await gzippedJson(request("gzip"), { ok: true }, 200, "https://app");
    expect(res.headers.get("content-encoding")).toBeNull();
    await expect(res.json()).resolves.toEqual({ ok: true });
  });

  it("stays plain without an accept-encoding header at all", async () => {
    const res = await gzippedJson(request(null), bigBody, 200, "https://app");
    expect(res.headers.get("content-encoding")).toBeNull();
    await expect(res.json()).resolves.toEqual(bigBody);
  });
});
