import { describe, it, expect } from "vitest";
import source from "../index.ts?raw";

/**
 * A custom request header always triggers a CORS preflight, and the browser
 * refuses the real request when the answer does not list it. The guest content
 * credential rides as `x-osler-guest` on every cross-origin content fetch, so
 * leaving it out of the allow-list takes announcements, notification settings,
 * guest presence, guest analytics and qbank stats down in the browser — while
 * every worker test still passes, because none of them runs a preflight.
 *
 * This pins the header list to the headers the app actually sends.
 */
function allowHeadersFrom(source: string): string[] {
  const start = source.indexOf("const allowHeaders = [");
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("].join(\", \")", start);
  expect(end).toBeGreaterThan(start);
  const block = source.slice(start, end);
  return [...block.matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]);
}

describe("CORS preflight allow-list", () => {
  it("allows the guest content credential header", () => {
    expect(allowHeadersFrom(source)).toContain("x-osler-guest");
  });

  it("allows every custom header the browser client sends to the worker", () => {
    const allowed = allowHeadersFrom(source);
    for (const header of ["x-osler-guest", "x-osler-realtime-conn", "x-support-token"]) {
      expect(allowed).toContain(header);
    }
  });
});
