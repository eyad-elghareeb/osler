import { describe, it, expect } from "vitest";
import { contentServeDecision, safeRelayContentType } from "../content-serve";

const ALL_SOURCES = import.meta.glob("../*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const AI_WORKER = import.meta.glob("../../../ai-worker/src/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

/**
 * Untrusted bytes must not choose how the Worker origin renders them.
 * Stored objects already go through contentServeDecision on the content
 * routes; the Anki media route and every AI/provider relay were the
 * members of the class that still trusted a declared type, and the
 * decision itself missed the XML family that carries XHTML/XSLT.
 */
describe("active-content serve decision", () => {
  it("XML-family types download, not render (XHTML/XSLT ride in +xml)", () => {
    for (const type of [
      "application/atom+xml", "application/rss+xml", "application/xslt+xml",
      "text/xsl", "application/x-xpinstall", "multipart/related",
      "application/x-mimearchive", "text/x-html", "application/x-html",
    ]) {
      const d = contentServeDecision(type, "pack/asset.png");
      expect(d.contentType, type).toBe("application/octet-stream");
      expect(d.contentDisposition, type).toContain("attachment");
    }
  });

  it("active extensions download whatever the stored type claims", () => {
    for (const path of ["pack/a.shtml", "pack/a.xht", "pack/a.hta", "pack/a.mhtml", "pack/a.xsl", "pack/a.xslt"]) {
      const d = contentServeDecision("image/png", path);
      expect(d.contentType, path).toBe("application/octet-stream");
      expect(d.contentDisposition, path).toContain("attachment");
    }
  });

  it("SVG still renders inline under its script-refusing policy", () => {
    const d = contentServeDecision("image/svg+xml", "pack/diagram.svg");
    expect(d.contentType).toBe("image/svg+xml");
    expect(d.contentSecurityPolicy).toContain("default-src 'none'");
  });
});

describe("provider relay content type", () => {
  it("only JSON (and SSE where streaming) survives a relay", () => {
    expect(safeRelayContentType("application/json; charset=utf-8")).toBe("application/json; charset=utf-8");
    expect(safeRelayContentType("text/event-stream", true)).toBe("text/event-stream");
    for (const type of ["text/html", "image/svg+xml", "application/xhtml+xml", "text/javascript", null, undefined, ""]) {
      expect(safeRelayContentType(type as never, true), String(type)).toBe("application/json");
    }
    // SSE is not a shape a non-streaming answer may claim.
    expect(safeRelayContentType("text/event-stream")).toBe("application/json");
  });

  it("no relay copies a provider content-type verbatim", () => {
    const code = [...Object.values(ALL_SOURCES), ...Object.values(AI_WORKER)].join("\n");
    expect(code).not.toMatch(/"content-type":\s*(?:upstream|response|r)\.headers\.get\("content-type"\)/);
    expect(code).not.toMatch(/const contentType = (?:upstream|response)\.headers\.get\("content-type"\)/);
  });

  it("the Anki media route serves through the same decision", () => {
    const anki = Object.entries(ALL_SOURCES).find(([name]) => name.endsWith("/anki.ts"))?.[1] ?? "";
    expect(anki).toContain("contentServeDecision(descriptor.contentType");
    expect(anki).not.toContain('"content-type": descriptor.contentType');
  });
});
