import { describe, expect, it } from "vitest";
import { MAX_PDF_BYTES, decodePdfInput, joinPages, looksLikePdf } from "../mcp/pdf-text";

// The upload endpoint (POST /v1/pdf/text) shares these checks with the MCP
// tools, so a payload the tools refuse is refused the same way here — with a
// sentence, before PDF.js ever sees it.

const header = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

describe("the PDF header check", () => {
  it("accepts a real header", () => {
    expect(looksLikePdf(bytes(...header, 0x31))).toBe(true);
  });

  it("refuses anything shorter than the header", () => {
    expect(looksLikePdf(bytes(0x25, 0x50))).toBe(false);
    expect(looksLikePdf(new Uint8Array(0))).toBe(false);
  });

  it("refuses a payload with the right length and the wrong bytes", () => {
    expect(looksLikePdf(bytes(0x50, 0x4b, 0x03, 0x04))).toBe(false); // a zip
    expect(looksLikePdf(new TextEncoder().encode("<html>"))).toBe(false);
  });
});

describe("base64 input (the MCP path)", () => {
  const b64 = (values: number[]) => btoa(String.fromCharCode(...values));

  it("decodes a data URI", () => {
    const out = decodePdfInput(`data:application/pdf;base64,${b64([...header, 0x31])}`);
    expect(looksLikePdf(out)).toBe(true);
  });

  it("decodes raw base64 with whitespace", () => {
    const raw = b64([...header, 0x31]);
    expect(looksLikePdf(decodePdfInput(`${raw.slice(0, 4)} ${raw.slice(4)}`))).toBe(true);
  });

  it("refuses an empty payload with a sentence", () => {
    expect(() => decodePdfInput("   ")).toThrow(/required/);
  });

  it("refuses base64 that is not a PDF", () => {
    expect(() => decodePdfInput(b64([0x50, 0x4b, 0x03, 0x04]))).toThrow(/does not look like a PDF/);
  });

  it("keeps the size cap the endpoint enforces in sync", () => {
    expect(MAX_PDF_BYTES).toBe(20_000_000);
  });
});

describe("page joining", () => {
  it("marks each page so downstream parsing keeps provenance", () => {
    const joined = joinPages(["first", "second"]);
    expect(joined).toContain("=== Page 1 ===");
    expect(joined).toContain("=== Page 2 ===");
    expect(joined.indexOf("first")).toBeLessThan(joined.indexOf("second"));
  });
});
