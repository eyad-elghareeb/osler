/**
 * MCP PDF text extraction (serverless).
 *
 * Uses `unpdf` (serverless PDF.js build) — lazy-imported so the MCP bundle's
 * startup cost only pays for it when a parse tool actually runs. Input is a
 * base64 or data-URI PDF carried in the tool arguments; arbitrary URL
 * fetching is deliberately NOT supported (SSRF surface on the worker).
 */

/** Decoded-PDF hard cap. Base64 inflates by 4/3, so ~27 MB of arguments. */
export const MAX_PDF_BYTES = 20_000_000;

/** Page ceiling for a single document. `maxPages` bounds the *answer*; this
 *  bounds the *work*, which is what can kill the invocation. PDF.js extracts
 *  the whole document before anything slices it, and 5,000 trivial pages
 *  already cost ~4.5s of CPU — a text-heavy document of the same length costs
 *  far more, and there is no way to abort a parse that overruns. Set to the
 *  largest page count the endpoint will ever return. */
export const MAX_PDF_PAGES = 400;

/** True when the bytes start with the `%PDF-` header. Exported because the
 *  upload endpoint checks it too: a wrong payload should fail with a sentence,
 *  not a PDF.js parse error. */
export function looksLikePdf(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
}

export function decodePdfInput(raw: string): Uint8Array {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("pdfDataUri is required (data:application/pdf;base64,… or raw base64)");
  const b64 = raw.startsWith("data:") ? raw.slice(raw.indexOf(",") + 1) : raw;
  const clean = b64.replace(/\s+/g, "");
  // Check the encoded length before atob: decoding first allocates ~2.4x the
  // cap (the JS string, then the byte array) before the check that exists to
  // bound exactly that.
  const maxEncoded = Math.ceil((MAX_PDF_BYTES * 4) / 3) + 4;
  if (clean.length > maxEncoded) {
    throw new Error(`PDF too large (${(clean.length / 1.33e6).toFixed(1)} MB encoded) — limit is ${MAX_PDF_BYTES / 1e6} MB`);
  }
  let binary: string;
  try {
    binary = atob(clean);
  } catch {
    throw new Error("Invalid base64 PDF payload");
  }
  if (binary.length > MAX_PDF_BYTES) {
    throw new Error(`PDF too large (${(binary.length / 1e6).toFixed(1)} MB) — limit is ${MAX_PDF_BYTES / 1e6} MB`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  // Cheap header check — a wrong payload should fail fast with a clear
  // message instead of a cryptic PDF.js parse error.
  if (!looksLikePdf(bytes)) {
    throw new Error("Payload does not look like a PDF (missing %PDF- header)");
  }
  return bytes;
}

export interface PdfPages {
  pageCount: number;
  /** Per-page text; index 0 = page 1. */
  pages: string[];
  truncated: boolean;
}

/** Extract text per page. Throws with an agent-readable message on failure. */
export async function extractPdfPages(bytes: Uint8Array, maxPages: number): Promise<PdfPages> {
  let pdfjs: typeof import("unpdf");
  try {
    pdfjs = await import("unpdf");
  } catch {
    throw new Error("PDF engine failed to load — retry the request");
  }
  let pdf: unknown;
  try {
    pdf = await pdfjs.getDocumentProxy(bytes);
  } catch {
    throw new Error("Could not open the PDF — it may be corrupt, encrypted, or password-protected");
  }
  // Refuse before extracting: the cost of a parse is proportional to the page
  // count, and a document past the ceiling is refused with a sentence rather
  // than parsed in full and then sliced. (A page tree that points at itself
  // never reaches this: PDF.js rejects the circular reference itself, and the
  // catch above turns it into the "corrupt" message.)
  const total = Number((pdf as { numPages?: number }).numPages ?? 0);
  if (Number.isFinite(total) && total > MAX_PDF_PAGES) {
    throw new Error(`PDF has ${total} pages — limit is ${MAX_PDF_PAGES}. Split it and send the pages you need.`);
  }
  // A page tree that points at itself, or any other structural damage, throws
  // from here rather than from getDocumentProxy — PDF.js parses the tree
  // lazily. Same sentence as the open failure: the caller gets something it
  // can act on, not "Pages tree contains circular reference."
  let result: Awaited<ReturnType<typeof pdfjs.extractText>>;
  try {
    result = await pdfjs.extractText(pdf as never, { mergePages: false });
  } catch {
    throw new Error("Could not open the PDF — it may be corrupt, encrypted, or password-protected");
  }
  const all = Array.isArray(result.text) ? result.text : [String(result.text ?? "")];
  const capped = all.slice(0, Math.max(1, maxPages));
  return { pageCount: result.totalPages ?? all.length, pages: capped, truncated: all.length > capped.length };
}

/** Joins pages with page markers so downstream heuristics and the agent both see provenance. */
export function joinPages(pages: string[]): string {
  return pages.map((text, i) => `\f=== Page ${i + 1} ===\n${text}`).join("\n");
}
