/**
 * Reading a SQLite database file, read-only, in pure TypeScript.
 *
 * Why this exists: a resource bundle's questions live in a SQLite file, and
 * the admin who has the bundle should be able to upload it in the browser
 * and backfill a bank - not run a Node tool with a bearer token. The
 * alternatives were a wasm SQLite shipped to every admin (the weight the
 * bundle importer already declined) or a server-side parse (a Worker
 * cannot open a SQLite file). The file format is stable and documented, so
 * this reads the subset a bundle needs: table b-trees, records, overflow
 * pages. No indexes, no writes, no SQL.
 *
 * It is deliberately bounded: every offset is checked, page visits are
 * counted, row and payload caps are parameters, and anything it does not
 * understand is a named refusal (`SqliteReadError.code`) rather than a
 * guess. A malformed file must fail loudly in the preview, never import
 * half a bank silently.
 */

export type SqliteValue = string | number | bigint | Uint8Array | null;

export class SqliteReadError extends Error {
  readonly code: "not_sqlite" | "truncated" | "unsupported" | "corrupt" | "too_many_rows";
  constructor(code: SqliteReadError["code"], message: string) {
    super(message);
    this.name = "SqliteReadError";
    this.code = code;
  }
}

const MAGIC = "SQLite format 3\0";
const MAX_PAGES_VISITED = 200_000;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

class Reader {
  readonly pageSize: number;
  readonly usableSize: number;
  readonly pageCount: number;
  readonly encoding: number;
  private visited = 0;

  constructor(private bytes: Uint8Array) {
    const magic = new TextDecoder("latin1").decode(bytes.subarray(0, 16));
    if (magic !== MAGIC) throw new SqliteReadError("not_sqlite", "file does not start with the SQLite header");
    if (bytes.length < 100) throw new SqliteReadError("truncated", "file is shorter than a SQLite header");
    const rawPageSize = this.u16(16);
    this.pageSize = rawPageSize === 1 ? 65_536 : rawPageSize;
    if (this.pageSize < 512 || (this.pageSize & (this.pageSize - 1)) !== 0) {
      throw new SqliteReadError("corrupt", `implausible page size ${this.pageSize}`);
    }
    if (bytes.length % this.pageSize !== 0) {
      throw new SqliteReadError("truncated", "file does not end on a page boundary");
    }
    this.pageCount = bytes.length / this.pageSize;
    const reserved = bytes[20];
    this.usableSize = this.pageSize - reserved;
    this.encoding = this.u32(56);
    if (![1, 2, 3].includes(this.encoding)) {
      throw new SqliteReadError("unsupported", `text encoding ${this.encoding} is not supported`);
    }
  }

  private u16(offset: number): number {
    return (this.bytes[offset] << 8) | this.bytes[offset + 1];
  }

  private u32(offset: number): number {
    return ((this.bytes[offset] << 24) | (this.bytes[offset + 1] << 16) | (this.bytes[offset + 2] << 8) | this.bytes[offset + 3]) >>> 0;
  }

  private page(pageNo: number): Uint8Array {
    if (!Number.isInteger(pageNo) || pageNo < 1 || pageNo > this.pageCount) {
      throw new SqliteReadError("corrupt", `page ${pageNo} is outside the file`);
    }
    this.visited += 1;
    if (this.visited > MAX_PAGES_VISITED) throw new SqliteReadError("corrupt", "page walk did not terminate");
    const start = (pageNo - 1) * this.pageSize;
    return this.bytes.subarray(start, start + this.pageSize);
  }

  /** A varint at `offset` inside `buf`: [value, bytes used]. */
  private varint(buf: Uint8Array, offset: number): [bigint, number] {
    let value = BigInt(0);
    for (let i = 0; i < 9; i += 1) {
      if (offset + i >= buf.length) throw new SqliteReadError("corrupt", "varint runs past its page");
      const byte = buf[offset + i];
      if (i === 8) return [(value << BigInt(8)) | BigInt(byte), 9];
      value = (value << BigInt(7)) | BigInt(byte & 0x7f);
      if ((byte & 0x80) === 0) return [value, i + 1];
    }
    throw new SqliteReadError("corrupt", "varint is too long");
  }

  private decodeText(raw: Uint8Array): string {
    const label = this.encoding === 2 ? "utf-16le" : this.encoding === 3 ? "utf-16be" : "utf-8";
    return new TextDecoder(label).decode(raw);
  }

  /** One record payload -> its column values, in table order. */
  private record(payload: Uint8Array): SqliteValue[] {
    const [headerLen, used] = this.varint(payload, 0);
    const headerEnd = Number(headerLen);
    if (headerEnd < used || headerEnd > payload.length) throw new SqliteReadError("corrupt", "record header runs past its payload");
    const types: number[] = [];
    let at = used;
    while (at < headerEnd) {
      const [type, n] = this.varint(payload, at);
      types.push(Number(type));
      at += n;
    }
    const values: SqliteValue[] = [];
    let body = headerEnd;
    for (const type of types) {
      const take = (len: number): Uint8Array => {
        if (body + len > payload.length) throw new SqliteReadError("corrupt", "record value runs past its payload");
        const slice = payload.subarray(body, body + len);
        body += len;
        return slice;
      };
      switch (type) {
        case 0: values.push(null); break;
        case 1: case 2: case 3: case 4: case 5: case 6: {
          const len = [1, 2, 3, 4, 6, 8][type - 1];
          let v = BigInt(0);
          for (const byte of take(len)) v = (v << BigInt(8)) | BigInt(byte);
          const signBit = BigInt(1) << BigInt(len * 8 - 1);
          if (v & signBit) v -= BigInt(1) << BigInt(len * 8);
          values.push(v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v);
          break;
        }
        case 7: {
          const raw = take(8);
          values.push(new DataView(raw.buffer, raw.byteOffset, 8).getFloat64(0, false));
          break;
        }
        case 8: values.push(0); break;
        case 9: values.push(1); break;
        default: {
          if (type < 12) throw new SqliteReadError("corrupt", `serial type ${type} is reserved`);
          const len = type % 2 === 0 ? (type - 12) / 2 : (type - 13) / 2;
          const raw = take(len);
          values.push(type % 2 === 0 ? new Uint8Array(raw) : this.decodeText(raw));
        }
      }
    }
    return values;
  }

  /** The full payload of a table-leaf cell, following overflow pages. */
  private cellPayload(page: Uint8Array, offset: number): { payload: Uint8Array; rowid: bigint } {
    const [payloadLen, n1] = this.varint(page, offset);
    const [rowid, n2] = this.varint(page, offset + n1);
    const total = Number(payloadLen);
    if (!Number.isSafeInteger(total) || total < 0 || total > MAX_PAYLOAD_BYTES) {
      throw new SqliteReadError("corrupt", `implausible cell payload ${total}`);
    }
    const start = offset + n1 + n2;
    const usable = this.usableSize;
    const maxLocal = usable - 35;
    if (total <= maxLocal) {
      if (start + total > page.length) throw new SqliteReadError("corrupt", "cell runs past its page");
      return { payload: page.subarray(start, start + total), rowid };
    }
    // The documented spill rule: keep K bytes locally when that leaves a
    // tidy remainder, else keep the minimum M.
    const minLocal = Math.floor(((usable - 12) * 32) / 255) - 23;
    const k = minLocal + ((total - minLocal) % (usable - 4));
    const local = k <= maxLocal ? k : minLocal;
    if (start + local + 4 > page.length) throw new SqliteReadError("corrupt", "cell runs past its page");
    const out = new Uint8Array(total);
    out.set(page.subarray(start, start + local), 0);
    let written = local;
    let overflowPage = this.u32From(page, start + local);
    const seen = new Set<number>();
    while (written < total) {
      if (overflowPage === 0 || seen.has(overflowPage)) throw new SqliteReadError("corrupt", "overflow chain is broken");
      seen.add(overflowPage);
      const overflow = this.page(overflowPage);
      const next = this.u32From(overflow, 0);
      const take = Math.min(usable - 4, total - written);
      out.set(overflow.subarray(4, 4 + take), written);
      written += take;
      overflowPage = next;
    }
    return { payload: out, rowid };
  }

  private u32From(buf: Uint8Array, offset: number): number {
    return ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0;
  }

  /** Every row of the table b-tree rooted at `rootPage`, in rowid order. */
  tableRows(rootPage: number, maxRows: number): { rowid: bigint; values: SqliteValue[] }[] {
    const out: { rowid: bigint; values: SqliteValue[] }[] = [];
    const walk = (pageNo: number, depth: number): void => {
      if (depth > 64) throw new SqliteReadError("corrupt", "b-tree is implausibly deep");
      const page = this.page(pageNo);
      // Page 1 carries the 100-byte database header before its b-tree page.
      const base = pageNo === 1 ? 100 : 0;
      const kind = page[base];
      const cellCount = this.u16From(page, base + 3);
      const pointersAt = base + (kind === 0x05 ? 12 : 8);
      if (kind !== 0x05 && kind !== 0x0d) {
        throw new SqliteReadError("unsupported", `page type 0x${kind.toString(16)} is not a table b-tree page`);
      }
      if (pointersAt + cellCount * 2 > page.length) throw new SqliteReadError("corrupt", "cell pointer array runs past its page");
      for (let i = 0; i < cellCount; i += 1) {
        const cellAt = this.u16From(page, pointersAt + i * 2);
        if (cellAt >= page.length) throw new SqliteReadError("corrupt", "cell pointer is outside its page");
        if (kind === 0x05) {
          walk(this.u32From(page, cellAt), depth + 1);
        } else {
          const { payload, rowid } = this.cellPayload(page, cellAt);
          out.push({ rowid, values: this.record(payload) });
          if (out.length > maxRows) throw new SqliteReadError("too_many_rows", `table holds more than ${maxRows} rows`);
        }
      }
      if (kind === 0x05) walk(this.u32From(page, base + 8), depth + 1);
    };
    if (rootPage === 0) return out;
    walk(rootPage, 0);
    return out;
  }

  private u16From(buf: Uint8Array, offset: number): number {
    return (buf[offset] << 8) | buf[offset + 1];
  }
}

/** Column names from a CREATE TABLE statement, in record order. Table
 *  constraints (PRIMARY KEY (a, b), CHECK, FOREIGN KEY...) are not columns. */
export function parseCreateTableColumns(sql: string): string[] {
  const open = sql.indexOf("(");
  if (open < 0) return [];
  let depth = 0;
  let close = -1;
  for (let i = open; i < sql.length; i += 1) {
    if (sql[i] === "(") depth += 1;
    else if (sql[i] === ")") {
      depth -= 1;
      if (depth === 0) { close = i; break; }
    }
  }
  if (close < 0) return [];
  const body = sql.slice(open + 1, close);
  const parts: string[] = [];
  depth = 0;
  let current = "";
  let quote: string | null = null;
  for (const ch of body) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") { quote = ch === "[" ? "]" : ch; current += ch; continue; }
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) { parts.push(current); current = ""; continue; }
    current += ch;
  }
  if (current.trim()) parts.push(current);

  const columns: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    const first = trimmed.match(/^(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_$]*))/);
    if (!first) continue;
    const name = first[1] ?? first[2] ?? first[3] ?? first[4];
    if (/^(primary|unique|check|foreign|constraint|exclude)$/i.test(name)) continue;
    // A generated column is not stored in the record (VIRTUAL) or is
    // (STORED); either way the record order shifts, so refuse to guess.
    if (/\bgenerated\s+always\b/i.test(trimmed)) {
      throw new SqliteReadError("unsupported", `table has a generated column (${name})`);
    }
    columns.push(name);
  }
  return columns;
}

export interface SqliteTable {
  name: string;
  columns: string[];
  rows: Record<string, SqliteValue>[];
}

/**
 * Read the named tables (case-insensitive) out of a database file.
 * A table that does not exist is absent from the result, not an error -
 * the caller decides which tables are required. An INTEGER PRIMARY KEY
 * column reads as its rowid, as SQLite itself presents it.
 */
export function readSqliteTables(
  bytes: Uint8Array,
  wanted: string[],
  opts: { maxRowsPerTable?: number } = {},
): Map<string, SqliteTable> {
  const maxRows = opts.maxRowsPerTable ?? 200_000;
  const reader = new Reader(bytes);
  const schema = reader.tableRows(1, 10_000);
  const byLower = new Map(wanted.map((name) => [name.toLowerCase(), name]));
  const out = new Map<string, SqliteTable>();

  for (const { values } of schema) {
    const [type, name, , rootPage, sql] = values;
    if (type !== "table" || typeof name !== "string") continue;
    const canonical = byLower.get(name.toLowerCase());
    if (!canonical || out.has(canonical)) continue;
    if (typeof sql === "string" && /\bwithout\s+rowid\b/i.test(sql)) {
      throw new SqliteReadError("unsupported", `table ${name} is WITHOUT ROWID`);
    }
    const columns = typeof sql === "string" ? parseCreateTableColumns(sql) : [];
    const rawRows = reader.tableRows(Number(rootPage ?? 0), maxRows);
    const rows = rawRows.map(({ rowid, values: cells }) => {
      const row: Record<string, SqliteValue> = {};
      columns.forEach((column, i) => {
        let value = cells[i] ?? null;
        // The rowid alias: an INTEGER PRIMARY KEY is stored as NULL in the
        // record and presented as the rowid.
        if (value === null && typeof sql === "string" && new RegExp(`\\b${column}\\s+integer\\s+primary\\s+key\\b`, "i").test(sql)) {
          value = rowid <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(rowid) : rowid;
        }
        row[column] = value;
      });
      return row;
    });
    out.set(canonical, { name, columns, rows });
  }
  return out;
}
