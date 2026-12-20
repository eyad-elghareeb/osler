import { describe, it, expect } from "vitest";
/** Every source file. The serve sites used to live in index.ts and moved to
 *  admin.ts with the admin handler; a guard pinned to one named file goes red on
 *  the move (or, worse, blind) without the behaviour it protects changing. */
const ALL_SOURCES = import.meta.glob("../*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const ALL_CODE = Object.values(ALL_SOURCES)
  .join("\n")
  .split("\n")
  .filter((line) => !/^\s*import\b/.test(line))
  .join("\n");
import { contentServeDecision, SVG_SERVE_CSP } from "../content-serve";

/**
 * A stored object's type is the uploader's to choose: the admin upload route
 * takes it from the data URI. What the browser is allowed to do with those
 * bytes is therefore decided on the serve path, not at upload, because the same
 * object can be reached by several routes.
 */
describe("serving stored content", () => {
  it("an HTML object downloads as octet-stream, whatever extension it has", () => {
    const decision = contentServeDecision("text/html", "images/photo.png");
    expect(decision.contentType).toBe("application/octet-stream");
    expect(decision.contentDisposition).toContain("attachment");
  });

  it("an XHTML or XML object downloads too", () => {
    for (const type of ["application/xhtml+xml", "text/xml", "application/xml"]) {
      const decision = contentServeDecision(type, "pack/asset.bin");
      expect(decision.contentType, type).toBe("application/octet-stream");
      expect(decision.contentDisposition, type).toContain("attachment");
    }
  });

  it("a script type downloads even when stored with no extension at all", () => {
    for (const type of ["application/javascript", "text/javascript", "application/ecmascript"]) {
      const decision = contentServeDecision(type, "pack/asset");
      expect(decision.contentType, type).toBe("application/octet-stream");
      expect(decision.contentDisposition, type).toContain("attachment");
    }
  });

  it("an .html extension downloads even when the stored type claims an image", () => {
    const decision = contentServeDecision("image/png", "pack/notes.html");
    expect(decision.contentType).toBe("application/octet-stream");
    expect(decision.contentDisposition).toContain("attachment");
  });

  it("SVG stays inline with a policy that refuses script", () => {
    const decision = contentServeDecision("image/svg+xml", "pack/diagram.svg");
    expect(decision.contentType).toBe("image/svg+xml");
    expect(decision.contentDisposition).toBeUndefined();
    expect(decision.contentSecurityPolicy).toBe(SVG_SERVE_CSP);
    expect(SVG_SERVE_CSP).toContain("default-src 'none'");
    expect(SVG_SERVE_CSP).toContain("style-src 'unsafe-inline'");
    expect(SVG_SERVE_CSP).not.toContain("script-src");
  });

  it("an SVG stored without a type still renders as one", () => {
    const decision = contentServeDecision(undefined, "pack/diagram.svg");
    expect(decision.contentType).toBe("image/svg+xml");
    expect(decision.contentSecurityPolicy).toBe(SVG_SERVE_CSP);
  });

  it("images, PDFs and data files are untouched", () => {
    expect(contentServeDecision("image/png", "a.png")).toEqual({ contentType: "image/png" });
    expect(contentServeDecision("application/pdf", "a.pdf")).toEqual({ contentType: "application/pdf" });
    expect(contentServeDecision("application/json", "a.json")).toEqual({ contentType: "application/json" });
    expect(contentServeDecision(null, "a.unknownext", "application/octet-stream")).toEqual({ contentType: "application/octet-stream" });
  });

  it("a type parameter does not smuggle a script type past the check", () => {
    const decision = contentServeDecision("text/html; charset=utf-8", "a.png");
    expect(decision.contentType).toBe("application/octet-stream");
  });
});

describe("the serve path applies it, not the upload path", () => {
  it("every stored-object response builder consults contentServeDecision", () => {
    const uses = ALL_CODE.split("contentServeDecision(").length - 1;
    // Three serve sites: the admin asset route, the ranged content route and
    // the public content route.
    expect(uses).toBeGreaterThanOrEqual(3);
  });

  it("the upload route does not set the disposition, so the decision cannot be lost there", () => {
    // Find the route by its markers in whichever file holds it now, and require
    // exactly one file to hold both: a slice of the wrong file would otherwise
    // pass on text that has nothing to do with the upload route.
    const holders = Object.entries(ALL_SOURCES).filter(([, text]) => text.includes('action === "/part"') && text.includes('action === "/complete"'));
    expect(holders.length).toBe(1);
    const source = holders[0][1];
    const uploadStart = source.indexOf('action === "/part"');
    const uploadEnd = source.indexOf('action === "/complete"');
    expect(uploadStart).toBeGreaterThan(-1);
    expect(uploadEnd).toBeGreaterThan(uploadStart);
    const uploadBlock = source.slice(uploadStart, uploadEnd);
    expect(uploadBlock).not.toContain("content-disposition");
  });
});
