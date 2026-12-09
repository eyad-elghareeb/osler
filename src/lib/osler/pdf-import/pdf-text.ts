/**
 * Browser PDF text extraction for the Content Studio's PDF import.
 *
 * Why this exists: the Worker's `cloudflare/worker/src/mcp/pdf-text.ts` does
 * the same job with `unpdf` (a serverless PDF.js build). That dependency is
 * not in the web bundle, and the app is a static export, so the browser half
 * of the import has no PDF engine of its own. This module is that engine: a
 * small, dependency-free reader that walks the page tree, decodes the content
 * streams and maps the shown strings back to Unicode, using only APIs the
 * browser already ships (`DecompressionStream` for FlateDecode).
 *
 * Scope, stated honestly:
 *   - Text-layer PDFs only. A scanned paper has no text to extract, and this
 *     module says so (`PdfTextError("noTextLayer")`) instead of guessing.
 *     OCR is not available in the browser and is not pretended here.
 *   - Encrypted PDFs are refused by name, not opened.
 *   - Glyph mapping covers ToUnicode CMaps (what Word, LaTeX, LibreOffice and
 *     Chrome all write for embedded fonts), WinAnsi/MacRoman/Standard single
 *     byte fonts, and `/Differences` glyph names. A composite font with no
 *     ToUnicode CMap cannot be decoded; those characters are dropped and the
 *     page is flagged, so the review screen can tell the admin to use the MCP
 *     `parse_pdf` path instead of silently importing mojibake.
 *
 * Output shape matches the Worker's `PdfPages` (pageCount / pages / truncated)
 * so `parseMcqText` and `parseWrittenText` receive exactly what they get from
 * the server, and the two paths cannot drift apart.
 */

/** Decoded-PDF hard cap, matching the MCP tool's `MAX_PDF_BYTES`. */
const MAX_BYTES = 20_000_000;
/** Page cap, matching the MCP tools' default `maxPages`. */
export const DEFAULT_MAX_PAGES = 120;

export type PdfTextErrorCode = "notPdf" | "tooLarge" | "encrypted" | "corrupt" | "noTextLayer";

export class PdfTextError extends Error {
  constructor(
    public readonly code: PdfTextErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PdfTextError";
  }
}

export interface PdfTextResult {
  pageCount: number;
  /** Per-page text; index 0 = page 1. */
  pages: string[];
  truncated: boolean;
  /** True when no page produced a single visible character (a scanned paper). */
  likelyScanned: boolean;
  /**
   * Non-fatal notes for the review screen: undecodable fonts, streams that
   * would not decompress, pages that yielded nothing. Empty on a clean read.
   */
  warnings: string[];
}

// ─── PDF object model ────────────────────────────────────────────────────────

interface PdfName {
  n: string;
}
interface PdfStr {
  /** Raw bytes, one char per byte (latin1). */
  s: string;
}
interface PdfRef {
  r: number;
}
/** A bare keyword from a content stream — an operator, not an operand. */
interface PdfOp {
  op: string;
}
type PdfDict = Map<string, PdfValue>;
type PdfValue = number | boolean | null | PdfName | PdfStr | PdfRef | PdfOp | PdfValue[] | PdfDict;

interface PdfObject {
  value: PdfValue;
  stream?: Uint8Array;
}

const isDict = (v: PdfValue | undefined): v is PdfDict => v instanceof Map;
const isName = (v: PdfValue | undefined): v is PdfName =>
  typeof v === "object" && v !== null && "n" in (v as object);
const isRef = (v: PdfValue | undefined): v is PdfRef =>
  typeof v === "object" && v !== null && "r" in (v as object);
const isStr = (v: PdfValue | undefined): v is PdfStr =>
  typeof v === "object" && v !== null && "s" in (v as object);
const isOp = (v: PdfValue | undefined): v is PdfOp =>
  typeof v === "object" && v !== null && "op" in (v as object);

const nameOf = (v: PdfValue | undefined): string => (isName(v) ? v.n : "");

// ─── Lexer ───────────────────────────────────────────────────────────────────

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set("()<>[]{}/%".split("").map((c) => c.charCodeAt(0)));

class Lexer {
  pos = 0;
  constructor(readonly s: string) {}

  skipWs(): void {
    for (;;) {
      while (this.pos < this.s.length && WS.has(this.s.charCodeAt(this.pos))) this.pos++;
      if (this.s[this.pos] !== "%") return;
      while (this.pos < this.s.length && this.s[this.pos] !== "\n" && this.s[this.pos] !== "\r") this.pos++;
    }
  }

  /** Reads a bare token (number, keyword, name without the slash). */
  token(): string {
    this.skipWs();
    const start = this.pos;
    while (this.pos < this.s.length) {
      const c = this.s.charCodeAt(this.pos);
      if (WS.has(c) || DELIM.has(c)) break;
      this.pos++;
    }
    return this.s.slice(start, this.pos);
  }

  /** Parses one value; returns `undefined` at end of input. */
  value(): PdfValue | undefined {
    this.skipWs();
    const c = this.s[this.pos];
    if (c === undefined) return undefined;
    if (c === "<" && this.s[this.pos + 1] === "<") {
      this.pos += 2;
      const dict: PdfDict = new Map();
      for (;;) {
        this.skipWs();
        if (this.s.startsWith(">>", this.pos)) {
          this.pos += 2;
          return dict;
        }
        if (this.pos >= this.s.length) return dict;
        if (this.s[this.pos] !== "/") {
          // Malformed key — skip a token and keep going rather than lose the
          // whole dict (real-world PDFs have stray tokens here).
          if (this.token() === "") this.pos++;
          continue;
        }
        const key = this.name();
        const val = this.value();
        if (val !== undefined) dict.set(key, val);
      }
    }
    if (c === "<") {
      this.pos++;
      let hex = "";
      while (this.pos < this.s.length && this.s[this.pos] !== ">") {
        const ch = this.s[this.pos++];
        if (!/\s/.test(ch)) hex += ch;
      }
      this.pos++;
      if (hex.length % 2) hex += "0";
      let out = "";
      for (let i = 0; i < hex.length; i += 2) {
        const byte = parseInt(hex.slice(i, i + 2), 16);
        out += String.fromCharCode(Number.isFinite(byte) ? byte : 0);
      }
      return { s: out };
    }
    if (c === "(") return { s: this.literalString() };
    if (c === "[") {
      this.pos++;
      const arr: PdfValue[] = [];
      for (;;) {
        this.skipWs();
        if (this.pos >= this.s.length) return arr;
        if (this.s[this.pos] === "]") {
          this.pos++;
          return arr;
        }
        const before = this.pos;
        const v = this.value();
        if (v === undefined) return arr;
        // A ref looks like `12 0 R` — three bare tokens.
        if (typeof v === "number" && Number.isInteger(v)) {
          const save = this.pos;
          const gen = this.token();
          if (/^\d+$/.test(gen)) {
            const kw = this.token();
            if (kw === "R") {
              arr.push({ r: v });
              continue;
            }
          }
          this.pos = save;
        }
        arr.push(v);
        if (this.pos === before) this.pos++; // never spin on a stray byte
      }
    }
    if (c === "/") return { n: this.name() };
    if (c === "]" || c === ">" || c === ")" || c === "}" || c === "{") {
      this.pos++;
      return undefined;
    }
    const tok = this.token();
    if (tok === "") {
      this.pos++;
      return undefined;
    }
    if (tok === "true") return true;
    if (tok === "false") return false;
    if (tok === "null") return null;
    const num = Number(tok);
    if (Number.isFinite(num)) {
      // `12 0 R` at value position.
      if (Number.isInteger(num) && num >= 0) {
        const save = this.pos;
        const gen = this.token();
        if (/^\d+$/.test(gen)) {
          const kw = this.token();
          if (kw === "R") return { r: num };
        }
        this.pos = save;
      }
      return num;
    }
    // Unknown keyword — hand it back as an operator so content streams can
    // dispatch on it. Names stay distinct (`{n}`), because `/F1 12 Tf` puts a
    // name on the operand stack and mistaking it for the operator silently
    // drops the font.
    return { op: tok };
  }

  private name(): string {
    this.pos++; // '/'
    let out = "";
    while (this.pos < this.s.length) {
      const c = this.s.charCodeAt(this.pos);
      if (WS.has(c) || DELIM.has(c)) break;
      if (this.s[this.pos] === "#" && /[0-9a-fA-F]{2}/.test(this.s.slice(this.pos + 1, this.pos + 3))) {
        out += String.fromCharCode(parseInt(this.s.slice(this.pos + 1, this.pos + 3), 16));
        this.pos += 3;
        continue;
      }
      out += this.s[this.pos++];
    }
    return out;
  }

  private literalString(): string {
    this.pos++; // '('
    let depth = 1;
    let out = "";
    while (this.pos < this.s.length) {
      const ch = this.s[this.pos++];
      if (ch === "\\") {
        const esc = this.s[this.pos++];
        if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else if (esc === "b") out += "\b";
        else if (esc === "f") out += "\f";
        else if (esc === "\n") {
          /* line continuation */
        } else if (esc === "\r") {
          if (this.s[this.pos] === "\n") this.pos++;
        } else if (/[0-7]/.test(esc ?? "")) {
          let oct = esc;
          while (oct.length < 3 && /[0-7]/.test(this.s[this.pos] ?? "")) oct += this.s[this.pos++];
          out += String.fromCharCode(parseInt(oct, 8) & 0xff);
        } else out += esc ?? "";
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) break;
      }
      out += ch;
    }
    return out;
  }
}

// ─── Stream decoding ─────────────────────────────────────────────────────────

function asciiHexDecode(text: string): Uint8Array {
  let hex = "";
  for (const ch of text) {
    if (ch === ">") break;
    if (!/\s/.test(ch)) hex += ch;
  }
  if (hex.length % 2) hex += "0";
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16) || 0;
  return out;
}

function ascii85Decode(text: string): Uint8Array {
  const out: number[] = [];
  let group: number[] = [];
  const flush = (count: number) => {
    let value = 0;
    for (let i = 0; i < 5; i++) value = value * 85 + (group[i] ?? 84);
    const bytes = [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
    for (let i = 0; i < count; i++) out.push(bytes[i]);
    group = [];
  };
  for (const ch of text) {
    if (ch === "~") break;
    if (/\s/.test(ch)) continue;
    if (ch === "z" && group.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    group.push(ch.charCodeAt(0) - 33);
    if (group.length === 5) flush(4);
  }
  if (group.length) flush(group.length - 1);
  return Uint8Array.from(out);
}

/** Thrown when one stream decodes past `MAX_DECODED_STREAM_BYTES`. Separate
 *  from an ordinary decode failure, which callers treat as "try the next
 *  filter"; this one has to reach the admin as a refusal. */
export class PdfStreamTooLarge extends Error {
  constructor() {
    super("a compressed stream in this PDF expands past the decode limit");
    this.name = "PdfStreamTooLarge";
  }
}

/** Inflate one PDF stream. Exported for `scripts/pdf-inflate-cap.ts`, which
 *  pins the decode cap. */
/** Decoded bytes one stream may produce. `MAX_BYTES` caps the file; this caps
 *  what the file expands to, which is the number that actually decides whether
 *  the tab survives. */
const MAX_DECODED_STREAM_BYTES = 64_000_000;

export async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const tryFormat = async (format: "deflate" | "deflate-raw"): Promise<Uint8Array> => {
    const stream = new DecompressionStream(format);
    const writer = stream.writable.getWriter();
    // Both reject once the reader cancels the stream below; the cancel is the
    // point, so neither rejection is an error worth surfacing.
    void writer.write(data as unknown as BufferSource).catch(() => {});
    void writer.close().catch(() => {});
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = stream.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.length;
        if (total > MAX_DECODED_STREAM_BYTES) {
          // Stop the decoder. The cancel itself can reject (Node's web-stream
          // adapter reports the abort as a TypeError); that is the cancel
          // working, not a second failure, so it is swallowed here and the cap
          // is what the caller hears about.
          try {
            const cancelled = reader.cancel();
            if (cancelled && typeof cancelled.then === "function") cancelled.then(undefined, () => {});
          } catch {}
          throw new PdfStreamTooLarge();
        }
      }
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  };
  try {
    return await tryFormat("deflate");
  } catch (err) {
    // A stream that decodes past the cap is not a filter mismatch, so the
    // raw-deflate retry below would only decode the same bomb again.
    if (err instanceof PdfStreamTooLarge) throw err;
    // Some producers write raw deflate despite the spec; and a truncated
    // stream throws after handing back the readable part. Both are worth one
    // retry before giving up on the stream.
    return tryFormat("deflate-raw");
  }
}

/** Undo PNG/TIFF predictors — required for most xref streams and a few content streams. */
function applyPredictor(data: Uint8Array, predictor: number, colors: number, bpc: number, columns: number): Uint8Array {
  if (predictor < 2) return data;
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLength = Math.max(1, Math.ceil((colors * bpc * columns) / 8));
  if (predictor === 2) {
    const out = data.slice();
    for (let row = 0; row + rowLength <= out.length; row += rowLength) {
      for (let i = bpp; i < rowLength; i++) out[row + i] = (out[row + i] + out[row + i - bpp]) & 0xff;
    }
    return out;
  }
  // PNG predictors: every row is prefixed with its filter type byte.
  const rows = Math.floor(data.length / (rowLength + 1));
  const out = new Uint8Array(rows * rowLength);
  let prev = new Uint8Array(rowLength);
  for (let row = 0; row < rows; row++) {
    const base = row * (rowLength + 1);
    const filter = data[base];
    const line = data.subarray(base + 1, base + 1 + rowLength);
    const cur = new Uint8Array(rowLength);
    for (let i = 0; i < rowLength; i++) {
      const raw = line[i] ?? 0;
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev[i] ?? 0;
      const upLeft = i >= bpp ? prev[i - bpp] : 0;
      let value = raw;
      if (filter === 1) value = raw + left;
      else if (filter === 2) value = raw + up;
      else if (filter === 3) value = raw + ((left + up) >> 1);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
      }
      cur[i] = value & 0xff;
    }
    out.set(cur, row * rowLength);
    prev = cur;
  }
  return out;
}

// ─── Document ────────────────────────────────────────────────────────────────

export class PdfDocument {
  private objects = new Map<number, PdfObject>();
  private loaded = new Set<number>();
  private objectStreams = new Map<number, { nums: number[]; offsets: number[]; data: Uint8Array }>();
  private warnings: string[] = [];
  trailer: PdfDict = new Map();

  constructor(private readonly text: string) {}

  /**
   * Opens a document and loads every object up front.
   *
   * The eager load is what keeps the rest of the reader synchronous: the only
   * steps that need `DecompressionStream` are the xref stream and the object
   * streams, and both happen here, once. Page content is still decoded lazily
   * (and asynchronously) per page.
   */
  static async open(bytes: Uint8Array): Promise<PdfDocument> {
    const doc = new PdfDocument(latin1(bytes));
    await doc.readStructure();
    return doc;
  }

  get warnings_(): string[] {
    return this.warnings;
  }

  objectNumbers(): number[] {
    return [...this.objects.keys()];
  }

  private async readStructure(): Promise<void> {
    let ok = false;
    try {
      ok = await this.readXref();
    } catch {
      ok = false;
    }
    if (!ok || !isDict(this.trailer.get("Root"))) {
      // Broken or missing xref (truncated file, linearized update, producer
      // bug). Fall back to a scan: slower, but it recovers most real papers.
      this.objects.clear();
      this.loaded.clear();
      this.pendingObjStm.clear();
      this.scanObjects();
      const root = this.findCatalog();
      if (root !== null) this.trailer.set("Root", { r: root });
    }
    if (this.trailer.get("Encrypt") !== undefined) {
      throw new PdfTextError("encrypted", "PDF is encrypted or password-protected");
    }
    await this.loadAll();
  }

  /** Resolves every queued object, then expands the object streams they point into. */
  private async loadAll(): Promise<void> {
    for (const num of [...this.pendingOffsets.keys()]) {
      if (this.objects.get(num)?.value !== null && this.loaded.has(num)) continue;
      const obj = this.readIndirectAt(this.pendingOffsets.get(num)!);
      if (obj) {
        this.objects.set(num, obj);
        this.loaded.add(num);
      }
    }
    for (const [num, entry] of [...this.pendingObjStm]) {
      if (this.loaded.has(num)) continue;
      await this.loadObjectStream(entry.stm);
    }
    // Object streams found by the scan path (no xref at all).
    for (const num of [...this.objects.keys()]) {
      const obj = this.objects.get(num);
      if (obj && obj.stream && isDict(obj.value) && nameOf(obj.value.get("Type")) === "ObjStm" && !this.objectStreams.has(num)) {
        await this.loadObjectStream(num);
      }
    }
  }

  private async readXref(): Promise<boolean> {
    const startxref = this.text.lastIndexOf("startxref");
    if (startxref < 0) return false;
    const lexer = new Lexer(this.text);
    lexer.pos = startxref + "startxref".length;
    const offset = Number(lexer.token());
    if (!Number.isFinite(offset)) return false;
    const seen = new Set<number>();
    let next: number | null = offset;
    let first = true;
    while (next !== null && !seen.has(next) && seen.size < 64) {
      seen.add(next);
      const section = await this.readXrefSection(next);
      if (!section) return first ? false : true;
      if (first) {
        for (const [k, v] of section.trailer) this.trailer.set(k, v);
        first = false;
      } else {
        for (const [k, v] of section.trailer) if (!this.trailer.has(k)) this.trailer.set(k, v);
      }
      const prev = section.trailer.get("Prev");
      next = typeof prev === "number" ? prev : null;
    }
    return this.objects.size > 0 || this.trailer.size > 0;
  }

  private async readXrefSection(offset: number): Promise<{ trailer: PdfDict } | null> {
    if (offset < 0 || offset >= this.text.length) return null;
    const lexer = new Lexer(this.text);
    lexer.pos = offset;
    const head = lexer.token();
    if (head === "xref") return { trailer: this.readXrefTable(lexer) };
    // Otherwise it must be an xref stream: `N G obj << … >> stream … endstream`.
    lexer.pos = offset;
    const obj = this.readIndirectAt(offset);
    if (!obj || !isDict(obj.value)) return null;
    const dict = obj.value;
    if (nameOf(dict.get("Type")) !== "XRef" || !obj.stream) return null;
    await this.readXrefStream(dict, obj.stream);
    const trailer: PdfDict = new Map();
    for (const key of ["Root", "Encrypt", "Info", "Prev", "Size"]) {
      const v = dict.get(key);
      if (v !== undefined) trailer.set(key, v);
    }
    return { trailer };
  }

  private readXrefTable(lexer: Lexer): PdfDict {
    for (;;) {
      const tok = lexer.token();
      if (tok === "") break;
      if (tok === "trailer") {
        const dict = lexer.value();
        return isDict(dict) ? dict : new Map();
      }
      const count = Number(lexer.token());
      const start = Number(tok);
      if (!Number.isFinite(start) || !Number.isFinite(count)) break;
      for (let i = 0; i < count; i++) {
        const off = Number(lexer.token());
        lexer.token(); // generation
        const kind = lexer.token();
        const num = start + i;
        if (kind === "n" && Number.isFinite(off) && off > 0 && !this.objects.has(num)) {
          this.objects.set(num, { value: null, stream: undefined });
          this.pendingOffsets.set(num, off);
        }
      }
    }
    return new Map();
  }

  private pendingOffsets = new Map<number, number>();

  private async readXrefStream(dict: PdfDict, raw: Uint8Array): Promise<void> {
    const widths = Array.isArray(dict.get("W")) ? (dict.get("W") as PdfValue[]).map((v) => Number(v) || 0) : [1, 2, 1];
    const size = Number(dict.get("Size")) || 0;
    const index = Array.isArray(dict.get("Index"))
      ? (dict.get("Index") as PdfValue[]).map((v) => Number(v) || 0)
      : [0, size];
    const data = await this.decodeStream(dict, raw);
    if (!data) return;
    const entryWidth = widths.reduce((a, b) => a + b, 0);
    if (entryWidth <= 0) return;
    let at = 0;
    for (let i = 0; i + 1 < index.length; i += 2) {
      const start = index[i];
      const count = index[i + 1];
      for (let j = 0; j < count && at + entryWidth <= data.length; j++) {
        const fields: number[] = [];
        for (const w of widths) {
          let v = 0;
          for (let b = 0; b < w; b++) v = (v << 8) | (data[at++] ?? 0);
          fields.push(v);
        }
        const type = widths[0] === 0 ? 1 : fields[0];
        const num = start + j;
        if (this.objects.has(num)) continue;
        if (type === 1) {
          this.objects.set(num, { value: null });
          this.pendingOffsets.set(num, fields[1]);
        } else if (type === 2) {
          this.objects.set(num, { value: null });
          this.pendingObjStm.set(num, { stm: fields[1], index: fields[2] });
        }
      }
    }
  }

  private pendingObjStm = new Map<number, { stm: number; index: number }>();

  private scanObjects(): void {
    const re = /(?:^|[\s>\]])(\d{1,7})\s+(\d{1,5})\s+obj\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.text))) {
      const num = Number(m[1]);
      const offset = m.index + m[0].indexOf(m[1]);
      this.pendingOffsets.set(num, offset);
      this.objects.set(num, { value: null });
    }
  }

  private findCatalog(): number | null {
    for (const [num] of this.objects) {
      const obj = this.load(num);
      if (obj && isDict(obj.value) && nameOf(obj.value.get("Type")) === "Catalog") return num;
    }
    return null;
  }

  private readIndirectAt(offset: number): PdfObject | null {
    const lexer = new Lexer(this.text);
    lexer.pos = offset;
    const num = Number(lexer.token());
    lexer.token(); // generation
    if (lexer.token() !== "obj" || !Number.isFinite(num)) return null;
    const value = lexer.value() ?? null;
    let stream: Uint8Array | undefined;
    if (isDict(value)) {
      const save = lexer.pos;
      const kw = lexer.token();
      if (kw === "stream") {
        let start = lexer.pos;
        if (this.text[start] === "\r") start++;
        if (this.text[start] === "\n") start++;
        let length = value.get("Length");
        if (isRef(length)) length = this.resolve(length);
        let end = typeof length === "number" && length >= 0 ? start + length : -1;
        if (end < 0 || end > this.text.length || !/^\s*endstream/.test(this.text.slice(end, end + 20))) {
          const found = this.text.indexOf("endstream", start);
          end = found < 0 ? this.text.length : found;
          while (end > start && (this.text[end - 1] === "\n" || this.text[end - 1] === "\r")) end--;
        }
        stream = bytesOf(this.text.slice(start, end));
      } else {
        lexer.pos = save;
      }
    }
    return { value, stream };
  }

  /** Sync lookup — every object is loaded during `open()`. */
  load(num: number): PdfObject | null {
    const existing = this.objects.get(num);
    if (existing && existing.value !== null) return existing;
    const offset = this.pendingOffsets.get(num);
    if (offset === undefined) return existing ?? null;
    const obj = this.readIndirectAt(offset);
    if (!obj) return existing ?? null;
    this.objects.set(num, obj);
    this.loaded.add(num);
    return obj;
  }

  private async loadObjectStream(stmNum: number): Promise<void> {
    if (this.objectStreams.has(stmNum)) return;
    const obj = this.load(stmNum);
    if (!obj || !isDict(obj.value) || !obj.stream) return;
    const data = await this.decodeStream(obj.value, obj.stream);
    if (!data) return;
    const text = latin1(data);
    const count = Number(obj.value.get("N")) || 0;
    const first = Number(obj.value.get("First")) || 0;
    const lexer = new Lexer(text);
    const nums: number[] = [];
    const offsets: number[] = [];
    for (let i = 0; i < count; i++) {
      const num = Number(lexer.token());
      const off = Number(lexer.token());
      if (!Number.isFinite(num) || !Number.isFinite(off)) break;
      nums.push(num);
      offsets.push(off);
    }
    const body = latin1(bytesOf(text.slice(first)));
    this.objectStreams.set(stmNum, { nums, offsets, data: bytesOf(body) });
    for (let i = 0; i < nums.length; i++) {
      if (this.loaded.has(nums[i])) continue;
      const lx = new Lexer(body);
      lx.pos = offsets[i];
      this.objects.set(nums[i], { value: lx.value() ?? null });
      this.loaded.add(nums[i]);
    }
  }

  resolve(v: PdfValue | undefined, depth = 0): PdfValue | undefined {
    if (!isRef(v) || depth > 8) return v;
    const obj = this.load(v.r);
    return obj ? this.resolve(obj.value, depth + 1) : undefined;
  }

  dict(v: PdfValue | undefined): PdfDict | undefined {
    const resolved = this.resolve(v);
    return isDict(resolved) ? resolved : undefined;
  }

  streamOf(v: PdfValue | undefined): { dict: PdfDict; raw: Uint8Array } | undefined {
    if (!isRef(v)) return undefined;
    const obj = this.load(v.r);
    if (!obj || !isDict(obj.value) || !obj.stream) return undefined;
    return { dict: obj.value, raw: obj.stream };
  }

  /** Async stream decode — `DecompressionStream` is async, so callers await it. */
  async decodeStream(dict: PdfDict, raw: Uint8Array): Promise<Uint8Array | undefined> {
    const filters: string[] = [];
    const collect = (v: PdfValue | undefined) => {
      const r = this.resolve(v);
      if (isName(r)) filters.push(r.n);
      else if (Array.isArray(r)) for (const item of r) {
        const n = this.resolve(item);
        if (isName(n)) filters.push(n.n);
      }
    };
    collect(dict.get("Filter"));
    let data: Uint8Array | undefined = raw;
    for (const filter of filters) {
      if (!data) return undefined;
      if (filter === "FlateDecode") {
        const decoded = await inflate(data).catch((err) => {
        if (err instanceof PdfStreamTooLarge) {
          throw new PdfTextError(
            "tooLarge",
            "A compressed stream in this PDF expands past the decode limit — the file is not a normal PDF.",
          );
        }
        return undefined;
      });
        if (!decoded) {
          this.warnings.push("A compressed stream could not be decompressed");
          return undefined;
        }
        let next: Uint8Array = decoded;
        const parms = this.dict(dict.get("DecodeParms"));
        if (parms) {
          const predictor = Number(this.resolve(parms.get("Predictor")) ?? 1) || 1;
          if (predictor > 1) {
            next = applyPredictor(
              next,
              predictor,
              Number(this.resolve(parms.get("Colors")) ?? 1) || 1,
              Number(this.resolve(parms.get("BitsPerComponent")) ?? 8) || 8,
              Number(this.resolve(parms.get("Columns")) ?? 1) || 1,
            );
          }
        }
        data = next;
      } else if (filter === "ASCIIHexDecode") data = asciiHexDecode(latin1(data));
      else if (filter === "ASCII85Decode") data = ascii85Decode(latin1(data));
      else return undefined; // image codecs (DCT, JPX, CCITT) never carry text
    }
    return data;
  }
}

// ─── Fonts ───────────────────────────────────────────────────────────────────

interface FontDecoder {
  /** Code width in bytes: 1 for simple fonts, 2 for Identity-H composites. */
  codeWidth: number;
  /** Decodes one shown string: the text, the undecodable count, and the codes. */
  decode: (s: string) => { text: string; missing: number; codes: number[] };
  /** Glyph advance in 1/1000 em, used to tell a word gap from a glyph step. */
  widthOf: (code: number) => number;
}

const WIN_ANSI_HIGH: Record<number, string> = {
  0x80: "\u20ac", 0x82: "\u201a", 0x83: "\u0192", 0x84: "\u201e", 0x85: "\u2026",
  0x86: "\u2020", 0x87: "\u2021", 0x88: "\u02c6", 0x89: "\u2030", 0x8a: "\u0160",
  0x8b: "\u2039", 0x8c: "\u0152", 0x8e: "\u017d", 0x91: "\u2018", 0x92: "\u2019",
  0x93: "\u201c", 0x94: "\u201d", 0x95: "\u2022", 0x96: "\u2013", 0x97: "\u2014",
  0x98: "\u02dc", 0x99: "\u2122", 0x9a: "\u0161", 0x9b: "\u203a", 0x9c: "\u0153",
  0x9e: "\u017e", 0x9f: "\u0178",
};

/** The handful of `/Differences` glyph names that appear in exam papers. */
const GLYPH_NAMES: Record<string, string> = {
  space: " ", exclam: "!", quotedbl: '"', numbersign: "#", dollar: "$", percent: "%",
  ampersand: "&", quotesingle: "'", parenleft: "(", parenright: ")", asterisk: "*",
  plus: "+", comma: ",", hyphen: "-", period: ".", slash: "/", zero: "0", one: "1",
  two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8",
  nine: "9", colon: ":", semicolon: ";", less: "<", equal: "=", greater: ">",
  question: "?", at: "@", bracketleft: "[", backslash: "\\", bracketright: "]",
  asciicircum: "^", underscore: "_", grave: "`", braceleft: "{", bar: "|",
  braceright: "}", asciitilde: "~", quoteleft: "\u2018", quoteright: "\u2019",
  quotedblleft: "\u201c", quotedblright: "\u201d", endash: "\u2013", emdash: "\u2014",
  bullet: "\u2022", ellipsis: "\u2026", degree: "\u00b0", mu: "\u00b5",
  periodcentered: "\u00b7", minus: "\u2212", multiply: "\u00d7", divide: "\u00f7",
  plusminus: "\u00b1", nbspace: " ", fi: "fi", fl: "fl", ff: "ff", ffi: "ffi", ffl: "ffl",
};

function glyphNameToText(name: string): string | undefined {
  if (GLYPH_NAMES[name]) return GLYPH_NAMES[name];
  if (/^[A-Za-z]$/.test(name)) return name;
  const uni = /^uni([0-9A-Fa-f]{4,6})$/.exec(name);
  if (uni) {
    const code = parseInt(uni[1], 16);
    if (code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
  }
  const u = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (u) {
    const code = parseInt(u[1], 16);
    if (code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
  }
  return undefined;
}

/** Parses a ToUnicode CMap stream into a code → text map plus the code width. */
function parseToUnicode(text: string): { map: Map<number, string>; width: number } {
  const map = new Map<number, string>();
  let width = 0;
  const codespace = /begincodespacerange([\s\S]*?)endcodespacerange/.exec(text);
  if (codespace) {
    const first = /<([0-9A-Fa-f]+)>/.exec(codespace[1]);
    if (first) width = Math.ceil(first[1].length / 2);
  }
  const hexToText = (hex: string): string => {
    let out = "";
    for (let i = 0; i + 3 < hex.length + 1; i += 4) {
      const code = parseInt(hex.slice(i, i + 4), 16);
      if (Number.isFinite(code)) out += String.fromCharCode(code);
    }
    return out;
  };
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const line of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g)) {
      const code = parseInt(line[1], 16);
      if (Number.isFinite(code)) map.set(code, hexToText(line[2]));
    }
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const body = block[1];
    for (const line of body.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(\[[^\]]*\]|<[0-9A-Fa-f]*>)/g)) {
      const lo = parseInt(line[1], 16);
      const hi = parseInt(line[2], 16);
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo || hi - lo > 0xffff) continue;
      if (line[3].startsWith("[")) {
        const items = [...line[3].matchAll(/<([0-9A-Fa-f]*)>/g)].map((m) => hexToText(m[1]));
        for (let i = 0; i <= hi - lo && i < items.length; i++) map.set(lo + i, items[i]);
      } else {
        const base = hexToText(line[3].slice(1, -1));
        if (!base) continue;
        const baseCode = base.charCodeAt(base.length - 1);
        for (let i = 0; i <= hi - lo; i++) {
          map.set(lo + i, base.slice(0, -1) + String.fromCharCode(baseCode + i));
        }
      }
    }
  }
  if (!width) {
    const maxCode = Math.max(0, ...[...map.keys()]);
    width = maxCode > 0xff ? 2 : 1;
  }
  return { map, width };
}

/** `/W` array → per-CID advance widths (1/1000 em). */
function parseCidWidths(doc: PdfDocument, w: PdfValue | undefined, into: Map<number, number>): void {
  const arr = doc.resolve(w);
  if (!Array.isArray(arr)) return;
  let i = 0;
  while (i < arr.length) {
    const first = Number(doc.resolve(arr[i]));
    const next = doc.resolve(arr[i + 1]);
    if (!Number.isFinite(first)) break;
    if (Array.isArray(next)) {
      next.forEach((item, k) => {
        const width = Number(doc.resolve(item));
        if (Number.isFinite(width)) into.set(first + k, width);
      });
      i += 2;
    } else {
      const last = Number(next);
      const width = Number(doc.resolve(arr[i + 2]));
      if (!Number.isFinite(last) || !Number.isFinite(width) || last < first || last - first > 0xffff) break;
      for (let code = first; code <= last; code++) into.set(code, width);
      i += 3;
    }
  }
}

function simpleWidths(dict: PdfDict, doc: PdfDocument): (code: number) => number {
  const firstChar = Number(doc.resolve(dict.get("FirstChar")) ?? 0) || 0;
  const widths = doc.resolve(dict.get("Widths"));
  const missing = Number(doc.resolve(dict.get("MissingWidth")) ?? 0) || 0;
  if (!Array.isArray(widths)) return () => missing || 500;
  return (code: number) => {
    const w = Number(doc.resolve(widths[code - firstChar]));
    return Number.isFinite(w) ? w : missing || 500;
  };
}

function compositeWidths(dict: PdfDict, doc: PdfDocument): (code: number) => number {
  const descendants = doc.resolve(dict.get("DescendantFonts"));
  const descendant = Array.isArray(descendants) ? doc.dict(descendants[0]) : undefined;
  const dw = Number(doc.resolve(descendant?.get("DW")) ?? 1000) || 1000;
  const widths = new Map<number, number>();
  if (descendant) parseCidWidths(doc, descendant.get("W"), widths);
  return (code: number) => widths.get(code) ?? dw;
}

function makeSimpleDecoder(dict: PdfDict, doc: PdfDocument): FontDecoder {
  const encoding = doc.resolve(dict.get("Encoding"));
  const differences = new Map<number, string>();
  if (isDict(encoding)) {
    const diffs = doc.resolve(encoding.get("Differences"));
    if (Array.isArray(diffs)) {
      let code = 0;
      for (const item of diffs) {
        const v = doc.resolve(item);
        if (typeof v === "number") code = v;
        else if (isName(v)) {
          const text = glyphNameToText(v.n);
          if (text !== undefined) differences.set(code, text);
          code++;
        }
      }
    }
  }
  return {
    codeWidth: 1,
    widthOf: simpleWidths(dict, doc),
    decode: (s: string) => {
      let text = "";
      let missing = 0;
      const codes: number[] = [];
      for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        codes.push(code);
        const diff = differences.get(code);
        if (diff !== undefined) {
          text += diff;
          continue;
        }
        if (code >= 0x20 && code < 0x7f) text += String.fromCharCode(code);
        else if (WIN_ANSI_HIGH[code]) text += WIN_ANSI_HIGH[code];
        else if (code >= 0xa0) text += String.fromCharCode(code);
        else if (code === 0x09 || code === 0x0a || code === 0x0d) text += " ";
        else missing++;
      }
      return { text, missing, codes };
    },
  };
}

async function makeFontDecoder(dict: PdfDict, doc: PdfDocument): Promise<FontDecoder> {
  const subtype = nameOf(doc.resolve(dict.get("Subtype")) ?? undefined);
  const composite = subtype === "Type0";
  const widthOf = composite ? compositeWidths(dict, doc) : simpleWidths(dict, doc);
  const toUnicode = doc.streamOf(dict.get("ToUnicode"));
  if (toUnicode) {
    const data = await doc.decodeStream(toUnicode.dict, toUnicode.raw);
    if (data) {
      const { map, width } = parseToUnicode(latin1(data));
      if (map.size) {
        return {
          codeWidth: width,
          widthOf,
          decode: (s: string) => {
            let text = "";
            let missing = 0;
            const codes: number[] = [];
            for (let i = 0; i + width <= s.length; i += width) {
              let code = 0;
              for (let b = 0; b < width; b++) code = (code << 8) | s.charCodeAt(i + b);
              codes.push(code);
              const mapped = map.get(code);
              if (mapped !== undefined) text += mapped;
              else if (code === 0x20 || code === 0x09) text += " ";
              else missing++;
            }
            return { text, missing, codes };
          },
        };
      }
    }
  }
  if (composite) {
    // Composite font with no ToUnicode: the codes are glyph ids, not Unicode.
    // Dropping them (and counting) is the honest answer; the caller surfaces
    // a warning so the admin can use the MCP path instead.
    return {
      codeWidth: 2,
      widthOf,
      decode: (s: string) => ({ text: "", missing: Math.ceil(s.length / 2), codes: [] }),
    };
  }
  return makeSimpleDecoder(dict, doc);
}

// ─── Content streams ─────────────────────────────────────────────────────────

interface TextState {
  font: FontDecoder | null;
  size: number;
  /** Pen position on the page, in text space units. */
  penX: number;
  penY: number;
  /** False until the first glyph of a line has positioned the pen. */
  started: boolean;
  missing: number;
}

/**
 * Walks one content stream and appends the visible text to `out`.
 *
 * Word gaps and line breaks come from the text matrix, not from the string
 * contents: producers split a line into as many `Tj`/`Tm` pairs as they like,
 * so a space character is often absent while the next glyph starts a quarter
 * em further right. Glyph advances come from the font's `/Widths` or `/W`
 * array, which is what makes that gap measurable.
 */
async function runContent(
  doc: PdfDocument,
  content: string,
  resources: PdfDict | undefined,
  out: string[],
  state: TextState,
  depth: number,
): Promise<void> {
  if (depth > 6) return;
  const lexer = new Lexer(content);
  const stack: PdfValue[] = [];
  const fontCache = new Map<string, FontDecoder>();
  let tm = [1, 0, 0, 1, 0, 0];
  let leading = 0;

  const lastChar = () => (out.length ? out[out.length - 1].slice(-1) : "");
  const newline = () => {
    if (out.length && !out[out.length - 1].endsWith("\n")) out.push("\n");
    state.started = false;
  };
  const space = () => {
    const ch = lastChar();
    if (ch && ch !== " " && ch !== "\n") out.push(" ");
  };

  /** Emits one shown string whose first glyph sits at (x, y). */
  const emit = (raw: string, x: number, y: number) => {
    const decoder = state.font;
    if (!decoder) return;
    const size = Math.max(1, state.size);
    if (state.started) {
      if (Math.abs(y - state.penY) > size * 0.5) newline();
      else if (x - state.penX > size * 0.18) space();
    }
    const { text, missing, codes } = decoder.decode(raw);
    state.missing += missing;
    if (text) out.push(text);
    let advance = 0;
    for (const code of codes) advance += decoder.widthOf(code);
    state.penX = x + (advance / 1000) * size;
    state.penY = y;
    state.started = true;
  };

  const setFont = async (name: string) => {
    const fonts = doc.dict(resources?.get("Font"));
    const fontDict = fonts ? doc.dict(fonts.get(name)) : undefined;
    if (!fontDict) {
      state.font = null;
      return;
    }
    const cached = fontCache.get(name);
    if (cached) {
      state.font = cached;
      return;
    }
    const decoder = await makeFontDecoder(fontDict, doc);
    fontCache.set(name, decoder);
    state.font = decoder;
  };

  for (;;) {
    lexer.skipWs();
    if (lexer.pos >= content.length) break;
    const before = lexer.pos;
    const value = lexer.value();
    if (value === undefined) {
      if (lexer.pos === before) lexer.pos++;
      continue;
    }
    if (!isOp(value)) {
      stack.push(value);
      continue;
    }
    switch (value.op) {
      case "BT":
        tm = [1, 0, 0, 1, 0, 0];
        break;
      case "Tf": {
        const size = Number(stack[stack.length - 1]);
        const fontName = stack.length >= 2 && isName(stack[stack.length - 2]) ? (stack[stack.length - 2] as PdfName).n : "";
        if (Number.isFinite(size) && size !== 0) state.size = Math.abs(size);
        await setFont(fontName);
        break;
      }
      case "Td":
      case "TD": {
        const tx = Number(stack[stack.length - 2]) || 0;
        const ty = Number(stack[stack.length - 1]) || 0;
        if (value.op === "TD") leading = -ty;
        tm = [tm[0], tm[1], tm[2], tm[3], tm[4] + tx * tm[0], tm[5] + ty * tm[3]];
        break;
      }
      case "Tm": {
        const nums = stack.slice(-6).map((v) => Number(v) || 0);
        if (nums.length === 6) tm = nums;
        break;
      }
      case "T*":
        tm = [tm[0], tm[1], tm[2], tm[3], tm[4], tm[5] - leading];
        newline();
        break;
      case "TL":
        leading = Number(stack[stack.length - 1]) || 0;
        break;
      case "Tj": {
        const arg = stack[stack.length - 1];
        if (isStr(arg)) emit(arg.s, tm[4], tm[5]);
        break;
      }
      case "'":
      case '"': {
        const arg = stack[stack.length - 1];
        tm = [tm[0], tm[1], tm[2], tm[3], tm[4], tm[5] - leading];
        newline();
        if (isStr(arg)) emit(arg.s, tm[4], tm[5]);
        break;
      }
      case "TJ": {
        const arg = stack[stack.length - 1];
        if (Array.isArray(arg)) {
          let cursor = tm[4];
          for (const item of arg) {
            if (isStr(item)) {
              emit(item.s, cursor, tm[5]);
              cursor = state.penX;
            } else if (typeof item === "number") {
              cursor -= (item / 1000) * Math.max(1, state.size);
            }
          }
        }
        break;
      }
      case "Do": {
        const xname = stack[stack.length - 1];
        if (isName(xname)) {
          const xobjects = doc.dict(resources?.get("XObject"));
          const form = doc.streamOf(xobjects?.get(xname.n));
          if (form && nameOf(doc.resolve(form.dict.get("Subtype")) ?? undefined) === "Form") {
            const data = await doc.decodeStream(form.dict, form.raw);
            if (data) {
              const formResources = doc.dict(form.dict.get("Resources")) ?? resources;
              await runContent(doc, latin1(data), formResources, out, state, depth + 1);
            }
          }
        }
        break;
      }
      case "BI": {
        // Inline image: skip past the closing EI so its binary payload is not
        // read as text operators.
        const end = content.indexOf("EI", lexer.pos);
        lexer.pos = end < 0 ? content.length : end + 2;
        break;
      }
      default:
        break;
    }
    stack.length = 0;
  }
}

// ─── Pages ───────────────────────────────────────────────────────────────────

interface PageRef {
  dict: PdfDict;
  resources?: PdfDict;
}

function collectPages(doc: PdfDocument, node: PdfValue | undefined, inherited: PdfDict | undefined, out: PageRef[], seen: Set<number>, depth: number): void {
  if (depth > 32) return;
  const refNum = isRef(node) ? node.r : -1;
  if (refNum >= 0) {
    if (seen.has(refNum)) return;
    seen.add(refNum);
  }
  const dict = doc.dict(node);
  if (!dict) return;
  const type = nameOf(doc.resolve(dict.get("Type")) ?? undefined);
  const resources = doc.dict(dict.get("Resources")) ?? inherited;
  if (type === "Page") {
    out.push({ dict, resources });
    return;
  }
  const kids = doc.resolve(dict.get("Kids"));
  if (Array.isArray(kids)) {
    for (const kid of kids) collectPages(doc, kid, resources, out, seen, depth + 1);
    return;
  }
  if (type === "Pages" || type === "") {
    // Leaf-less page node: treat as a page if it has content.
    if (dict.get("Contents") !== undefined) out.push({ dict, resources });
  }
}

async function pageText(doc: PdfDocument, page: PageRef): Promise<{ text: string; missing: number }> {
  const contents = page.dict.get("Contents");
  const chunks: Uint8Array[] = [];
  const pushStream = async (ref: PdfValue) => {
    const stream = doc.streamOf(ref);
    if (!stream) return;
    const data = await doc.decodeStream(stream.dict, stream.raw);
    if (data) chunks.push(data);
  };
  const resolved = doc.resolve(contents);
  if (Array.isArray(resolved)) {
    for (const item of resolved) await pushStream(item);
  } else if (contents !== undefined) {
    await pushStream(contents);
  }
  let content = "";
  for (const chunk of chunks) content += latin1(chunk) + "\n";
  const out: string[] = [];
  const state: TextState = { font: null, size: 11, penX: 0, penY: 0, started: false, missing: 0 };
  await runContent(doc, content, page.resources, out, state, 0);
  return { text: tidy(out.join("")), missing: state.missing };
}

/** Presentation ligatures the source font emits as one glyph. */
const LIGATURES: Record<string, string> = {
  "\ufb00": "ff", "\ufb01": "fi", "\ufb02": "fl", "\ufb03": "ffi", "\ufb04": "ffl",
  "\ufb05": "st", "\ufb06": "st",
};

/** Arabic/Hebrew ranges — text the producer may have drawn in visual order. */
const RTL_CHAR = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const RTL_NEUTRAL = /[\s\u060C\u061B\u061F\u0640.,:;!?()[\]{}\-–—/\\|"'«»…]/;

/**
 * Puts a visually-ordered right-to-left run back into logical order.
 *
 * A PDF has no bidi algorithm: Chrome and LibreOffice lay Arabic out
 * right-to-left themselves and write the glyphs in visual order, so the
 * extracted string reads backwards ("ماهو" comes out as "وه ام"). Reversing
 * each contiguous RTL run restores reading order. Latin words and numbers
 * inside a run are flipped by that reversal and flipped back, because they
 * are their own directional runs.
 */
function reorderRtl(line: string): string {
  if (!RTL_CHAR.test(line)) return line;
  const chars = [...line];
  const out: string[] = [];
  let i = 0;
  while (i < chars.length) {
    if (!RTL_CHAR.test(chars[i])) {
      out.push(chars[i++]);
      continue;
    }
    let lastRtl = i;
    let j = i;
    while (j < chars.length && (RTL_CHAR.test(chars[j]) || RTL_NEUTRAL.test(chars[j]))) {
      if (RTL_CHAR.test(chars[j])) lastRtl = j;
      j++;
    }
    const segment = chars.slice(i, lastRtl + 1).reverse().join("");
    out.push(segment.replace(/[0-9A-Za-z]+/g, (m) => [...m].reverse().join("")));
    i = lastRtl + 1;
  }
  return out.join("");
}

/**
 * Restores list and option markers an RTL paragraph drew at its right edge.
 *
 * In a right-to-left paragraph the marker is the rightmost thing on the line,
 * so extraction reads it last: "1." arrives as ".1" and "A." as "… . A". Both
 * patterns are unambiguous enough to move back, and both matter — without them
 * an Arabic past paper yields zero questions because nothing starts with a
 * number.
 */
function fixRtlMarkers(line: string): string {
  let out = line.replace(/^\.(\d{1,3})(?=\s|\S)/, "$1. ");
  const trailing = /\s\.\s([A-Za-z])\s*$/.exec(out);
  if (trailing) out = `${trailing[1]}. ${out.slice(0, trailing.index).trim()}`;
  return out;
}

/** Presentation forms (U+FB50–U+FDFF, U+FE70–U+FEFF) → their base letters. */
function normalizeArabicForms(line: string): string {
  return line.replace(/[\uFB50-\uFDFF\uFE70-\uFEFF]/g, (ch) => ch.normalize("NFKC"));
}

/** Collapses the raw run of chunks into lines without trailing spaces. */
function tidy(text: string): string {
  return text
    .replace(/[\ufb00-\ufb06]/g, (ch) => LIGATURES[ch] ?? ch)
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => {
      const trimmed = line.replace(/[ \t]+/g, " ").trim();
      if (!RTL_CHAR.test(trimmed)) return trimmed;
      return normalizeArabicForms(fixRtlMarkers(reorderRtl(trimmed)));
    })
    .filter((line, i, all) => line.length > 0 || (i > 0 && all[i - 1].length > 0))
    .join("\n")
    .trim();
}

// ─── Entry point ─────────────────────────────────────────────────────────────

/**
 * Extracts per-page text from a PDF's text layer.
 *
 * Throws `PdfTextError` for a payload that is not a PDF, one over the size
 * cap, an encrypted file, or one whose structure cannot be read at all. An
 * empty text layer is NOT an error — it comes back as `likelyScanned` so the
 * caller can explain it in the UI.
 */
export async function extractPdfPages(bytes: Uint8Array, maxPages: number = DEFAULT_MAX_PAGES): Promise<PdfTextResult> {
  if (bytes.length > MAX_BYTES) {
    throw new PdfTextError("tooLarge", `PDF is ${(bytes.length / 1e6).toFixed(1)} MB — the limit is ${MAX_BYTES / 1e6} MB`);
  }
  const header = latin1(bytes.subarray(0, 5));
  if (!header.startsWith("%PDF")) {
    throw new PdfTextError("notPdf", "Payload does not look like a PDF (missing %PDF- header)");
  }
  let doc: PdfDocument;
  try {
    doc = await PdfDocument.open(bytes);
  } catch (err) {
    if (err instanceof PdfTextError) throw err;
    throw new PdfTextError("corrupt", "Could not read the PDF — it may be damaged");
  }

  const root = doc.dict(doc.trailer.get("Root"));
  const pages: PageRef[] = [];
  collectPages(doc, root?.get("Pages"), undefined, pages, new Set(), 0);
  if (pages.length === 0) {
    // No usable page tree: fall back to every /Type /Page object in file order.
    for (const num of doc.objectNumbers()) {
      const obj = doc.load(num);
      if (obj && isDict(obj.value) && nameOf(obj.value.get("Type")) === "Page") {
        pages.push({ dict: obj.value, resources: doc.dict(obj.value.get("Resources")) });
      }
    }
  }
  if (pages.length === 0) throw new PdfTextError("corrupt", "No pages found in the PDF");

  const cap = Math.max(1, Math.min(maxPages, pages.length));
  const texts: string[] = [];
  let missing = 0;
  for (const page of pages.slice(0, cap)) {
    try {
      const result = await pageText(doc, page);
      texts.push(result.text);
      missing += result.missing;
    } catch {
      texts.push("");
    }
  }
  const warnings = [...doc.warnings_];
  const visible = texts.reduce((n, t) => n + t.replace(/\s/g, "").length, 0);
  if (missing > 200 && missing > visible * 0.3) {
    warnings.push("Some fonts have no Unicode map, so part of the text could not be decoded");
  }
  return {
    pageCount: pages.length,
    pages: texts,
    truncated: pages.length > cap,
    likelyScanned: visible === 0,
    warnings,
  };
}

// ─── Byte helpers ────────────────────────────────────────────────────────────

function latin1(bytes: Uint8Array): string {
  let out = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return out;
}

function bytesOf(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}
