/**
 * A bulk-load SQLite file writer: just enough of the SQLite file format to
 * write a brand-new database in one pass (no SQL parser, no updates, no
 * freelist). It exists so the .apkg export builder can produce Anki's
 * `collection.anki2` inside the Worker without a WASM SQLite dependency.
 *
 * The writer builds table and index B-trees bottom-up from sorted rows,
 * including interior pages and overflow chains, and writes the schema into
 * `sqlite_master` on page 1. Output is deterministic for a given input.
 */

export type SqlValue = null | number | bigint | string | Uint8Array;

export interface SqlTable {
  name: string;
  sql: string;
  rows: Array<{ rowid: number; values: SqlValue[] }>;
}

export interface SqlIndex {
  name: string;
  table: string;
  sql: string;
  entries: Array<{ key: SqlValue[]; rowid: number }>;
}

const PAGE_SIZE = 4096;
const encoder = new TextEncoder();

/* ── primitive encodings ─────────────────────────────────────────────── */

function varint(value: number | bigint): Uint8Array {
  let v = BigInt(value);
  if (v < 0n) v &= (1n << 64n) - 1n;
  if (v <= 0x7fn) return new Uint8Array([Number(v)]);
  const bytes: number[] = [];
  // SQLite varints: up to eight 7-bit groups, then a final full byte.
  let remaining = v;
  const groups: number[] = [];
  while (remaining > 0n && groups.length < 8) {
    groups.push(Number(remaining & 0x7fn));
    remaining >>= 7n;
  }
  if (remaining > 0n) {
    // Nine-byte form: the last byte carries eight bits.
    const low = Number(v & 0xffn);
    let high = v >> 8n;
    const highGroups: number[] = [];
    while (high > 0n) {
      highGroups.push(Number(high & 0x7fn));
      high >>= 7n;
    }
    while (highGroups.length < 8) highGroups.push(0);
    for (let i = 7; i >= 0; i--) bytes.push(highGroups[i] | 0x80);
    bytes.push(low);
    return new Uint8Array(bytes);
  }
  for (let i = groups.length - 1; i >= 0; i--) {
    bytes.push(groups[i] | (i === 0 ? 0 : 0x80));
  }
  return new Uint8Array(bytes);
}

function serialType(value: SqlValue): number {
  if (value === null) return 0;
  if (typeof value === "number" || typeof value === "bigint") {
    const v = BigInt(value);
    if (v === 0n) return 8;
    if (v === 1n) return 9;
    if (v >= -128n && v <= 127n) return 1;
    if (v >= -32768n && v <= 32767n) return 2;
    if (v >= -8388608n && v <= 8388607n) return 3;
    if (v >= -2147483648n && v <= 2147483647n) return 4;
    if (v >= -(1n << 47n) && v < (1n << 47n)) return 5;
    return 6;
  }
  if (typeof value === "string") return 13 + encoder.encode(value).length * 2;
  return 12 + value.length * 2;
}

function serialBytes(value: SqlValue): Uint8Array {
  if (value === null) return new Uint8Array(0);
  if (typeof value === "string") return encoder.encode(value);
  if (value instanceof Uint8Array) return value;
  const type = serialType(value);
  if (type === 8 || type === 9) return new Uint8Array(0);
  const width = [0, 1, 2, 3, 4, 6, 8][type];
  const out = new Uint8Array(width);
  let v = BigInt(value) & ((1n << BigInt(width * 8)) - 1n);
  for (let i = width - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/** One SQLite record: header (length + serial types) followed by values. */
function record(values: SqlValue[]): Uint8Array {
  const types = values.map(serialType);
  const typeBytes = types.map((t) => varint(t));
  const headerLen = varint(typeBytes.reduce((n, b) => n + b.length, 0) + 1);
  // The header length varint can itself grow; settle it in at most two passes.
  let header = concat([headerLen, ...typeBytes]);
  if (header.length !== Number(BigInt(headerLen[0]))) {
    header = concat([varint(header.length), ...typeBytes]);
  }
  return concat([header, ...values.map(serialBytes)]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/* ── B-tree construction ─────────────────────────────────────────────── */

interface Cell {
  /** Serialized cell prefix before the local payload (child ptr / lengths). */
  prefix: Uint8Array;
  payload: Uint8Array;
  /** Bytes of payload stored on the page itself. */
  local: number;
  overflowPage: number;
  /** Sort key for separators: table rowid, or index entry. */
  rowid: number;
  key?: SqlValue[];
}

interface Node {
  leaf: boolean;
  index: boolean;
  cells: Cell[];
  children: Node[];
  page: number;
}

function localPayload(payloadLen: number, index: boolean): number {
  const usable = PAGE_SIZE;
  const x = index ? Math.floor(((usable - 12) * 64) / 255) - 23 : usable - 35;
  if (payloadLen <= x) return payloadLen;
  const m = Math.floor(((usable - 12) * 32) / 255) - 23;
  const k = m + ((payloadLen - m) % (usable - 4));
  return k <= x ? k : m;
}

function cellSize(cell: Cell): number {
  return cell.prefix.length + cell.local + (cell.local < cell.payload.length ? 4 : 0);
}

function pageCapacity(leaf: boolean, cellCount: number): number {
  return PAGE_SIZE - (leaf ? 8 : 12) - cellCount * 2;
}

function fits(cells: Cell[], leaf: boolean): boolean {
  return cells.reduce((n, c) => n + cellSize(c), 0) <= pageCapacity(leaf, cells.length);
}

function tableLeafCell(rowid: number, values: SqlValue[]): Cell {
  const payload = record(values);
  return {
    prefix: concat([varint(payload.length), varint(rowid)]),
    payload,
    local: localPayload(payload.length, false),
    overflowPage: 0,
    rowid,
  };
}

function indexCell(key: SqlValue[], rowid: number, childPage: number | null): Cell {
  const payload = record([...key, rowid]);
  const head = childPage === null ? new Uint8Array(0) : u32(childPage);
  return {
    prefix: concat([head, varint(payload.length)]),
    payload,
    local: localPayload(payload.length, true),
    overflowPage: 0,
    rowid,
    key,
  };
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

/** Pack sorted leaf cells into leaf nodes; returns nodes plus the separator
 *  cells that belong in the parent (index trees hoist one entry between
 *  leaves; table trees separate by rowid and hoist nothing). */
function packLeaves(cells: Cell[], index: boolean): { nodes: Node[]; separators: Cell[] } {
  const nodes: Node[] = [];
  const separators: Cell[] = [];
  let current: Cell[] = [];
  for (const cell of cells) {
    if (current.length && !fits([...current, cell], true)) {
      nodes.push({ leaf: true, index, cells: current, children: [], page: 0 });
      current = [];
      if (index) {
        separators.push(cell);
        continue;
      }
    }
    current.push(cell);
  }
  nodes.push({ leaf: true, index, cells: current, children: [], page: 0 });
  return { nodes, separators };
}

/** Build one interior level over child nodes. For tables the separator cells
 *  are synthesized from child max rowids; for indexes they are the hoisted
 *  entries handed up from below. Returns the level's nodes and the separators
 *  for the next level up. */
function packInterior(children: Node[], separators: Cell[], index: boolean): { nodes: Node[]; separators: Cell[] } {
  const nodes: Node[] = [];
  const up: Cell[] = [];
  let group: Node[] = [children[0]];
  let groupSeps: Cell[] = [];
  const flush = () => {
    nodes.push({ leaf: false, index, cells: groupSeps, children: group, page: 0 });
    group = [];
    groupSeps = [];
  };
  for (let i = 1; i < children.length; i++) {
    const sep = index
      ? separators[i - 1]
      : { prefix: new Uint8Array(4), payload: new Uint8Array(0), local: 0, overflowPage: 0, rowid: maxRowid(children[i - 1]) } as Cell;
    // A table interior cell is child-ptr + rowid varint; size it exactly.
    const sized = index ? sep : { ...sep, prefix: concat([new Uint8Array(4), varint(sep.rowid)]) };
    if (!fits([...groupSeps, sized], false)) {
      flush();
      if (index) up.push(sep);
      group = [children[i]];
      continue;
    }
    groupSeps.push(sized);
    group.push(children[i]);
  }
  flush();
  // Table separators for the next level are derived from node max rowids, so
  // nothing is handed up; index separators were collected during packing.
  return { nodes, separators: up };
}

function maxRowid(node: Node): number {
  if (node.leaf) return node.cells.length ? node.cells[node.cells.length - 1].rowid : 0;
  return maxRowid(node.children[node.children.length - 1]);
}

function buildTree(cells: Cell[], index: boolean): Node {
  let { nodes, separators } = packLeaves(cells, index);
  while (nodes.length > 1) {
    const level = packInterior(nodes, separators, index);
    nodes = level.nodes;
    separators = level.separators;
  }
  return nodes[0];
}

function compareValues(a: SqlValue, b: SqlValue): number {
  const rank = (v: SqlValue) => (v === null ? 0 : typeof v === "number" || typeof v === "bigint" ? 1 : typeof v === "string" ? 2 : 3);
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (a === null || b === null) return 0;
  if (typeof a === "number" || typeof a === "bigint") {
    const x = BigInt(a as number);
    const y = BigInt(b as number | bigint);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  const ba = typeof a === "string" ? encoder.encode(a) : (a as Uint8Array);
  const bb = typeof b === "string" ? encoder.encode(b) : (b as Uint8Array);
  const n = Math.min(ba.length, bb.length);
  for (let i = 0; i < n; i++) if (ba[i] !== bb[i]) return ba[i] - bb[i];
  return ba.length - bb.length;
}

/* ── page allocation and serialization ───────────────────────────────── */

class Pager {
  pages: Uint8Array[] = [new Uint8Array(PAGE_SIZE)]; // page 1 placeholder

  alloc(): number {
    this.pages.push(new Uint8Array(PAGE_SIZE));
    return this.pages.length;
  }

  /** Assign page numbers to a tree and its overflow chains. */
  assign(node: Node): void {
    node.page = this.alloc();
    for (const cell of node.cells) {
      if (cell.local < cell.payload.length) {
        cell.overflowPage = this.alloc();
        let remaining = cell.payload.length - cell.local - (PAGE_SIZE - 4);
        while (remaining > 0) {
          this.alloc();
          remaining -= PAGE_SIZE - 4;
        }
      }
    }
    for (const child of node.children) this.assign(child);
  }

  writeOverflow(cell: Cell): void {
    let at = cell.local;
    let page = cell.overflowPage;
    while (page) {
      const chunk = cell.payload.subarray(at, at + PAGE_SIZE - 4);
      at += chunk.length;
      const next = at < cell.payload.length ? page + 1 : 0;
      const target = this.pages[page - 1];
      target.set(u32(next), 0);
      target.set(chunk, 4);
      page = next;
    }
  }

  writeNode(node: Node, headerOffset = 0): void {
    const page = this.pages[node.page - 1];
    const headerSize = node.leaf ? 8 : 12;
    page[headerOffset] = node.index ? (node.leaf ? 0x0a : 0x02) : node.leaf ? 0x0d : 0x05;
    const view = new DataView(page.buffer);
    view.setUint16(headerOffset + 1, 0); // first freeblock
    view.setUint16(headerOffset + 3, node.cells.length);
    let contentStart = PAGE_SIZE;
    const pointers: number[] = [];
    node.cells.forEach((cell, i) => {
      // Interior cells carry their child page in the first four bytes.
      if (!node.leaf) cell.prefix.set(u32(node.children[i].page), 0);
      const size = cellSize(cell);
      contentStart -= size;
      pointers.push(contentStart);
      page.set(cell.prefix, contentStart);
      page.set(cell.payload.subarray(0, cell.local), contentStart + cell.prefix.length);
      if (cell.local < cell.payload.length) {
        page.set(u32(cell.overflowPage), contentStart + cell.prefix.length + cell.local);
        this.writeOverflow(cell);
      }
    });
    view.setUint16(headerOffset + 5, contentStart);
    page[headerOffset + 7] = 0; // fragmented free bytes
    if (!node.leaf) view.setUint32(headerOffset + 8, node.children[node.children.length - 1].page);
    pointers.forEach((pointer, i) => view.setUint16(headerOffset + headerSize + i * 2, pointer));
    for (const child of node.children) this.writeNode(child);
  }
}

export function buildSqliteDatabase(tables: SqlTable[], indexes: SqlIndex[]): Uint8Array {
  const pager = new Pager();
  const roots = new Map<string, number>();

  for (const table of tables) {
    const rows = [...table.rows].sort((a, b) => a.rowid - b.rowid);
    const root = buildTree(rows.map((r) => tableLeafCell(r.rowid, r.values)), false);
    pager.assign(root);
    pager.writeNode(root);
    roots.set(table.name, root.page);
  }
  for (const index of indexes) {
    const entries = [...index.entries].sort((a, b) => {
      for (let i = 0; i < Math.max(a.key.length, b.key.length); i++) {
        const cmp = compareValues(a.key[i] ?? null, b.key[i] ?? null);
        if (cmp) return cmp;
      }
      return a.rowid - b.rowid;
    });
    const root = buildTree(entries.map((e) => indexCell(e.key, e.rowid, null)), true);
    // Interior index cells need the child-pointer prefix leaf cells lack;
    // rebuild prefixes now that the tree shape is known.
    const fixPrefixes = (node: Node) => {
      if (!node.leaf) {
        for (const cell of node.cells) {
          cell.prefix = concat([new Uint8Array(4), varint(cell.payload.length)]);
        }
      }
      node.children.forEach(fixPrefixes);
    };
    fixPrefixes(root);
    pager.assign(root);
    pager.writeNode(root);
    roots.set(index.name, root.page);
  }

  // Schema on page 1: sqlite_master rows for every table and index.
  const schemaRows: Array<{ rowid: number; values: SqlValue[] }> = [];
  let rowid = 1;
  for (const table of tables) {
    schemaRows.push({ rowid: rowid++, values: ["table", table.name, table.name, roots.get(table.name)!, table.sql] });
  }
  for (const index of indexes) {
    schemaRows.push({ rowid: rowid++, values: ["index", index.name, index.table, roots.get(index.name)!, index.sql] });
  }
  const schemaRoot = buildTree(schemaRows.map((r) => tableLeafCell(r.rowid, r.values)), false);
  if (!schemaRoot.leaf) throw new Error("sqlite schema does not fit on page 1");
  schemaRoot.page = 1;
  for (const cell of schemaRoot.cells) {
    if (cell.local < cell.payload.length) throw new Error("sqlite schema row overflows page 1");
  }
  pager.writeNode(schemaRoot, 100);

  // Database header (first 100 bytes of page 1).
  const first = pager.pages[0];
  const view = new DataView(first.buffer);
  first.set(encoder.encode("SQLite format 3\0"), 0);
  view.setUint16(16, PAGE_SIZE);
  first[18] = 1; // file format write version (legacy journal)
  first[19] = 1; // file format read version
  first[20] = 0; // reserved bytes per page
  first[21] = 64; // max embedded payload fraction
  first[22] = 32; // min embedded payload fraction
  first[23] = 32; // leaf payload fraction
  view.setUint32(24, 1); // change counter
  view.setUint32(28, pager.pages.length); // database size in pages
  view.setUint32(32, 0); // first freelist trunk page
  view.setUint32(36, 0); // freelist page count
  view.setUint32(40, 1); // schema cookie
  view.setUint32(44, 4); // schema format
  view.setUint32(48, 0); // default page cache size
  view.setUint32(52, 0); // largest root b-tree page (auto-vacuum off)
  view.setUint32(56, 1); // text encoding: UTF-8
  view.setUint32(60, 0); // user version
  view.setUint32(64, 0); // incremental vacuum
  view.setUint32(68, 0); // application id
  view.setUint32(92, 1); // version-valid-for number
  view.setUint32(96, 3046000); // SQLITE_VERSION_NUMBER

  return concat(pager.pages);
}
