import { describe, it, expect } from "vitest";
import source from "../index.ts?raw";

/**
 * The generic /v1/content/* handler returns 404 for any key it cannot find.
 * If it is registered before the dedicated edit-events route, the whole
 * feature is silently inert. Pure diff tests cannot catch that — this guard
 * pins the dispatch order and the explicit exclusion.
 */
describe("public edit-events route wiring", () => {
  it("the dedicated handler is registered before the catch-all content route", () => {
    const dedicated = source.indexOf('url.pathname === "/v1/content/edit-events"');
    const catchAll = source.indexOf('url.pathname.startsWith("/v1/content/")');
    expect(dedicated).toBeGreaterThan(-1);
    expect(catchAll).toBeGreaterThan(-1);
    expect(dedicated).toBeLessThan(catchAll);
  });

  it("the catch-all explicitly excludes edit-events", () => {
    expect(source).toMatch(
      /startsWith\("\/v1\/content\/"\)[^\n]*url\.pathname !== "\/v1\/content\/edit-events"/,
    );
  });
});
