import { describe, expect, it } from "vitest";
import { MAX_PDF_BYTES, MAX_PDF_PAGES, decodePdfInput, extractPdfPages, joinPages, looksLikePdf } from "../mcp/pdf-text";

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

// A real multi-page PDF, built here so the ceiling is tested against a document
// PDF.js actually parses rather than a stub.
function makePdf(pages: number): Uint8Array {
  const objs: string[] = [];
  const add = (body: string) => objs.push(body);
  add(""); // 1: catalog
  add(""); // 2: pages
  const kids: number[] = [];
  for (let i = 0; i < pages; i++) {
    const content = objs.push("<< /Length 4 >>\nstream\n    \nendstream");
    kids.push(objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents ${content} 0 R >>`));
  }
  objs[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[1] = `<< /Type /Pages /Count ${pages} /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] >>`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

describe("the page ceiling", () => {
  it("extracts a document that sits exactly at the limit", async () => {
    const out = await extractPdfPages(makePdf(MAX_PDF_PAGES), 400);
    expect(out.pageCount).toBe(MAX_PDF_PAGES);
    expect(out.truncated).toBe(false);
  }, 30_000);

  it("refuses a document past the limit instead of parsing every page", async () => {
    // Extraction over the whole document is the cost this ceiling exists to
    // bound: 5,000 trivial pages already take ~4.5s of CPU, and the worker has
    // no way to abort a parse that overruns.
    await expect(extractPdfPages(makePdf(MAX_PDF_PAGES + 1), 400)).rejects.toThrow(
      new RegExp(`${MAX_PDF_PAGES + 1} pages.*limit is ${MAX_PDF_PAGES}`),
    );
  }, 30_000);

  it("turns a page tree that points at itself into a sentence, not a hang", async () => {
    const cyclic = new TextEncoder().encode(
      "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n" +
        "2 0 obj << /Type /Pages /Count 1 /Kids [2 0 R] >> endobj\n" +
        "trailer << /Size 3 /Root 1 0 R >>\n%%EOF",
    );
    await expect(extractPdfPages(cyclic, 400)).rejects.toThrow(/corrupt/);
  }, 30_000);
});

describe("oversized base64 input", () => {
  it("refuses on length before decoding it", () => {
    // Long enough to blow the cap, and malformed — so the message tells us
    // which check ran first. Decoding first would answer "Invalid base64".
    const oversized = "!".repeat(Math.ceil((MAX_PDF_BYTES * 4) / 3) + 8);
    expect(() => decodePdfInput(oversized)).toThrow(/too large/);
  });
});
