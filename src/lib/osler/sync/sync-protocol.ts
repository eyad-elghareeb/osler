/**
 * SyncProtocol — wire format framing, compression, CRC32, encode/decode.
 * No I/O, no React — pure logic for reuse across any transport.
 *
 * v3 wire format:
 *   "QTV3!" + <10-digit-b64len> + "!" + <8-hex-crc32> + "!" + <lz-base64>
 *
 * P2P frame prefix:      "QTF:<seq>:<total>:<chunk>"
 * P2P end marker:        "QTF:END"
 */

import LZString from "lz-string";

export const SYNC_PROTOCOL_VERSION = "QTV3";

export const P2P_PREFIX = "QTF:";
export const P2P_END = "QTF:END";

export const P2P_CHUNK_SIZE = 16_384;

/** Hard size cap on the wire-format payload — protects against OOM / main-
 *  thread freeze when an oversized or hostile packet is decoded. The cap is
 *  ~25 MB compressed (well above a realistic full-state export) so legitimate
 *  backups and P2P transfers pass through unchanged. */
export const SYNC_WIRE_MAX_BYTES = 25 * 1024 * 1024;

/** Hard cap on the DECODED JSON, in UTF-16 code units. The wire cap alone
 *  does not bound memory: LZ77 phrases lengthen as the dictionary grows, so
 *  a small crafted wire (a backup file someone hands you, a P2P peer's
 *  offer) expands quadratically — a few kilobytes of repeated-phrase codes
 *  decode to hundreds of megabytes and freeze or OOM the tab before any
 *  post-decompression length check could run. 128M code units is past the
 *  ~100 MB of JSON a full 25 MB wire legitimately carries, so no real
 *  backup is refused; the decompressor below stops AT the cap instead of
 *  materialising the expansion first. */
export const SYNC_DECODED_MAX_CHARS = 128 * 1024 * 1024;

/** Dictionary-node ceiling for the bounded decompressor. Every code adds
 *  at most two nodes, and a node's phrase length is stored, never copied,
 *  so node count — not phrase length — is the memory term left to bound.
 *  A code is `numBits` wide and numBits tracks log2(dictionary size), so
 *  even a full 25 MB wire carries under ~7M codes; eight million nodes
 *  (~96 MB of typed arrays, transient) covers every legitimate wire while
 *  still refusing a dictionary built to exhaust memory. */
const SYNC_DICTIONARY_MAX_NODES = 8 * 1024 * 1024;

/* ── CRC32 ──────────────────────────────────────────────────────────── */

let crcTable: Uint32Array | null = null;

function ensureCrcTable(): void {
  if (crcTable) return;
  crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[i] = c;
  }
}

export function crc32(str: string): string {
  ensureCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < str.length; i++) {
    crc = crcTable![(crc ^ str.charCodeAt(i)) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

/* ── Bounded decompression ──────────────────────────────────────────── */

/**
 * `LZString.decompressFromBase64` with an output ceiling, for wires that
 * arrive from a file or a peer. The library version builds each dictionary
 * phrase as a copied string and joins the whole expansion before returning,
 * so its memory use is the expansion itself — exactly what a crafted wire
 * inflates. This decoder walks the same format (lz-string 1.5, base64
 * alphabet, LSB-first codes) but stores the dictionary as a trie —
 * (prefix node, final code unit, phrase length, first code unit) in typed
 * arrays — and refuses the moment the output would pass `maxChars`, before
 * expanding the phrase that crosses it. Returns null on a malformed wire,
 * like the library; throws only on the caps, so callers can tell "too
 * large" from "damaged".
 */
export function decompressLzBase64Capped(input: string, maxChars: number): string | null {
  if (!input) return null;
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";
  const valueOf = (index: number): number => {
    if (index >= input.length) return 0;
    const v = ALPHABET.indexOf(input.charAt(index));
    return v < 0 ? 0 : v;
  };

  // Bit reader: 6-bit values, most-significant bit first (position 32 → 1),
  // codes assembled least-significant bit first — the library's framing.
  let dataVal = valueOf(0);
  let dataPosition = 32;
  let dataIndex = 1;
  const readBits = (count: number): number => {
    let bits = 0;
    let power = 1;
    const maxPower = 2 ** count;
    while (power !== maxPower) {
      const resb = dataVal & dataPosition;
      dataPosition >>= 1;
      if (dataPosition === 0) {
        dataPosition = 32;
        dataVal = valueOf(dataIndex++);
      }
      if (resb > 0) bits |= power;
      power <<= 1;
    }
    return bits;
  };

  // Trie dictionary. Node 0..2 are the format's reserved markers; a literal
  // node has prefix -1. Arrays double up to the node ceiling.
  let capacity = 1024;
  let prefix = new Int32Array(capacity).fill(-1);
  let finalChar = new Uint16Array(capacity);
  let firstChar = new Uint16Array(capacity);
  let phraseLen = new Int32Array(capacity);
  const addNode = (nodePrefix: number, ch: number, len: number, first: number): number => {
    if (dictSize >= SYNC_DICTIONARY_MAX_NODES) {
      throw new Error("Sync payload expands past the dictionary limit");
    }
    if (dictSize >= capacity) {
      capacity *= 2;
      const grownPrefix = new Int32Array(capacity).fill(-1);
      grownPrefix.set(prefix); prefix = grownPrefix;
      const grownFinal = new Uint16Array(capacity);
      grownFinal.set(finalChar); finalChar = grownFinal;
      const grownFirst = new Uint16Array(capacity);
      grownFirst.set(firstChar); firstChar = grownFirst;
      const grownLen = new Int32Array(capacity);
      grownLen.set(phraseLen); phraseLen = grownLen;
    }
    const index = dictSize++;
    prefix[index] = nodePrefix;
    finalChar[index] = ch;
    phraseLen[index] = len;
    firstChar[index] = first;
    return index;
  };

  let dictSize = 3;
  let enlargeIn = 4;
  let numBits = 3;

  const firstCode = readBits(2);
  let first: number;
  if (firstCode === 0) first = readBits(8);
  else if (firstCode === 1) first = readBits(16);
  else if (firstCode === 2) return "";
  else return null;

  // dictionary[3] is the first character; w starts there.
  let w = addNode(-1, first, 1, first);
  const out: string[] = [String.fromCharCode(first)];
  let outLen = 1;
  if (outLen > maxChars) throw new Error("Sync payload expands past the decoded size limit");

  const expand = (node: number): string => {
    // Walk the prefix chain collecting code units back to front. The
    // caller has already checked phraseLen against the remaining cap, so
    // this allocation is bounded by maxChars in total across the decode.
    const chars = new Array<number>(phraseLen[node]);
    let at = phraseLen[node];
    let current = node;
    while (current >= 0) {
      chars[--at] = finalChar[current];
      current = prefix[current];
    }
    let text = "";
    for (let i = 0; i < chars.length; i += 8192) {
      text += String.fromCharCode(...chars.slice(i, i + 8192));
    }
    return text;
  };

  for (;;) {
    if (dataIndex > input.length) return "";
    let code = readBits(numBits);
    if (code === 0 || code === 1) {
      const ch = readBits(code === 0 ? 8 : 16);
      code = addNode(-1, ch, 1, ch);
      enlargeIn--;
    } else if (code === 2) {
      return out.join("");
    }
    if (enlargeIn === 0) {
      enlargeIn = 2 ** numBits;
      numBits++;
    }

    let entry: number;
    let entryIsNewPhrase = false;
    if (code < dictSize && phraseLen[code] > 0) {
      entry = code;
    } else if (code === dictSize) {
      // The KwKwK case: entry = w + first(w). It is not in the dictionary
      // yet; the node built for it below becomes dictionary[dictSize],
      // which is exactly the phrase the format adds after outputting it.
      entry = -1;
      entryIsNewPhrase = true;
    } else {
      return null;
    }

    const entryLen = entryIsNewPhrase ? phraseLen[w] + 1 : phraseLen[entry];
    if (outLen + entryLen > maxChars) {
      throw new Error("Sync payload expands past the decoded size limit");
    }
    const entryFirst = entryIsNewPhrase ? firstChar[w] : firstChar[entry];

    if (entryIsNewPhrase) {
      entry = addNode(w, entryFirst, entryLen, firstChar[w]);
      out.push(expand(entry));
      outLen += entryLen;
      // The added phrase IS the entry, so no second node is appended.
    } else {
      out.push(expand(entry));
      outLen += entryLen;
      addNode(w, entryFirst, phraseLen[w] + 1, firstChar[w]);
    }
    enlargeIn--;
    w = entry;
    if (enlargeIn === 0) {
      enlargeIn = 2 ** numBits;
      numBits++;
    }
  }
}

/* ── Sanitize ───────────────────────────────────────────────────────── */

function sanitizeWire(wire: string): string {
  if (wire.charCodeAt(0) === 0xfeff) wire = wire.substring(1);
  if (wire.charCodeAt(0) === 0xfffe) wire = wire.substring(1);
  let cleaned = "";
  for (let i = 0; i < wire.length; i++) {
    const code = wire.charCodeAt(i);
    if (code === 0) continue;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue;
    if (code === 0xfffd) continue;
    cleaned += wire.charAt(i);
  }
  return cleaned;
}

/* ── Wire format ────────────────────────────────────────────────────── */

export interface SyncPayload {
  timestamp: number;
  senderName: string;
  data: Record<string, unknown>;
}

export interface SyncPreview {
  senderName: string;
  packCount: number;
  progressCount: number;
  packs: Array<{ uid: string; name: string; attempted: number }>;
  /** The kinds the offer also carries. The accept dialog used to describe a
   *  merge by packs and sessions alone, so a peer sending ink, bookmarks and
   *  settings showed none of them before the user accepted. */
  noteCount: number;
  annotationCount: number;
  bookmarkCount: number;
  settingsCount: number;
  /** Set when the sender's ink was too large to include. */
  annotationsOmitted: number | null;
}

export function encode(payload: SyncPayload): string {
  const jsonStr = JSON.stringify(payload);
  const compressed = LZString.compressToBase64(jsonStr);
  const lenStr = String(compressed.length).padStart(10, "0");
  const checksum = crc32(compressed);
  return `${SYNC_PROTOCOL_VERSION}!${lenStr}!${checksum}!${compressed}`;
}

/**
 * The one payload shape every envelope must carry. `typeof null` is
 * "object" and an array is an object too, so the old `typeof payload.data
 * !== "object"` test waved both through to the merge, which then read keys
 * off null (or merged array indices as storage keys). The legacy and raw
 * paths checked nothing at all. All three refuse here, once.
 */
function parsePayload(json: string): SyncPayload {
  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch (e) {
    throw new Error("JSON parse error: " + (e as Error).message);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Decompressed data is not a JSON object");
  }
  const data = (payload as SyncPayload).data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Missing payload.data");
  }
  return payload as SyncPayload;
}

export function decode(wire: string): SyncPayload {
  if (!wire || typeof wire !== "string") throw new Error("Empty or non-string sync data");
  if (wire.length > SYNC_WIRE_MAX_BYTES) {
    throw new Error(`Sync payload too large: ${(wire.length / 1048576).toFixed(1)} MB (max ${SYNC_WIRE_MAX_BYTES / 1048576} MB)`);
  }
  wire = sanitizeWire(wire);
  const trimmed = wire.trim();
  if (!trimmed.length) throw new Error("Blank sync data received");

  /* v3 format */
  if (trimmed.startsWith(SYNC_PROTOCOL_VERSION + "!") && trimmed.length >= 24) {
    const parts = trimmed.split("!");
    if (parts.length >= 4 && parts[0] === SYNC_PROTOCOL_VERSION) {
      const lenStr = parts[1];
      const expectedCrc = parts[2];
      const base64 = parts.slice(3).join("!");
      const expectedLen = parseInt(lenStr, 10);
      if (isNaN(expectedLen) || lenStr.length !== 10) throw new Error("Invalid length header");
      if (base64.length !== expectedLen) throw new Error(`Length mismatch: expected ${expectedLen}, got ${base64.length}`);
      const actualCrc = crc32(base64);
      if (actualCrc !== expectedCrc) throw new Error(`CRC mismatch: expected ${expectedCrc}, got ${actualCrc}`);
      if (!/^[A-Za-z0-9+/=]+$/.test(base64)) throw new Error("Invalid base64 characters");
      const jsonStr = decompressLzBase64Capped(base64, SYNC_DECODED_MAX_CHARS);
      if (!jsonStr) throw new Error("Decompression failed");
      const trimmedJson = jsonStr.trim();
      if (!trimmedJson.startsWith("{") || !trimmedJson.endsWith("}")) throw new Error("Decompressed data is not a JSON object");
      return parsePayload(trimmedJson);
    }
  }

  /* Legacy v2 */
  if (trimmed.length >= 16 && trimmed.charAt(10) === "!" && trimmed.charAt(15) === "!") {
    const legacyLen = trimmed.substring(0, 10);
    const legacyChecksum = trimmed.substring(11, 15);
    if (/^\d{10}$/.test(legacyLen) && /^[0-9A-F]{4}$/.test(legacyChecksum)) {
      const legacyBase64 = trimmed.substring(16);
      let sum = 0;
      for (let i = 0; i < legacyBase64.length; i++) sum = (sum + legacyBase64.charCodeAt(i)) % 65536;
      const hex = sum.toString(16).toUpperCase().padStart(4, "0");
      if (hex === legacyChecksum && legacyBase64.length === parseInt(legacyLen, 10)) {
        if (/^[A-Za-z0-9+/=]+$/.test(legacyBase64)) {
          // Outside the try: the expansion cap is a refusal with its own
          // message, not corruption to fall through from.
          const json = decompressLzBase64Capped(legacyBase64, SYNC_DECODED_MAX_CHARS);
          if (json) {
            try {
              return parsePayload(json.trim());
            } catch {
              /* fall through */
            }
          }
        }
      }
      throw new Error("Legacy v2 data corrupted");
    }
  }

  /* Raw base64 fallback */
  if (/^[A-Za-z0-9+/=]+$/.test(trimmed)) {
    const rawJson = decompressLzBase64Capped(trimmed, SYNC_DECODED_MAX_CHARS);
    if (rawJson) {
      const rawTrimmed = rawJson.trim();
      try {
        return parsePayload(rawTrimmed);
      } catch {
        const lastBrace = rawTrimmed.lastIndexOf("}");
        if (lastBrace > 0) {
          try {
            return parsePayload(rawTrimmed.substring(0, lastBrace + 1));
          } catch {
            /* fall through */
          }
        }
      }
    }
    throw new Error("Failed to decompress raw base64 sync data");
  }

  throw new Error("Unrecognized sync data format");
}

export function preview(wire: string): SyncPreview | null {
  try {
    const payload = decode(wire);
    const preview: SyncPreview = {
      senderName: payload.senderName || "Unknown",
      packCount: 0,
      progressCount: 0,
      packs: [],
      noteCount: 0,
      annotationCount: 0,
      bookmarkCount: 0,
      settingsCount: 0,
      annotationsOmitted: null,
    };
    for (const key of Object.keys(payload.data)) {
      if (key.startsWith("osler_progress_")) {
        preview.packCount++;
        const d = payload.data[key] as Record<string, unknown> | undefined;
        preview.packs.push({
          uid: key.replace("osler_progress_", ""),
          name: (d?.uid as string) || key,
          attempted: (d?.attempted as number) || 0,
        });
      }
      if (key.startsWith("osler_sessions_")) {
        preview.progressCount++;
      }
      if (key === "osler_notes") {
        preview.noteCount = Array.isArray(payload.data[key]) ? (payload.data[key] as unknown[]).length : 0;
      } else if (key === "osler_annotations") {
        preview.annotationCount = Object.keys((payload.data[key] as Record<string, unknown>) ?? {}).length;
      } else if (key === "osler_bookmarks") {
        preview.bookmarkCount = Object.keys((payload.data[key] as Record<string, unknown>) ?? {}).length;
      } else if (key === "osler_settings") {
        preview.settingsCount = Object.keys((payload.data[key] as Record<string, unknown>) ?? {}).length;
      } else if (key === "osler_annotations_omitted") {
        const marker = payload.data[key] as { count?: unknown } | null;
        const n = Number(marker?.count);
        preview.annotationsOmitted = Number.isFinite(n) && n > 0 ? n : 0;
      }
    }
    return preview;
  } catch {
    return null;
  }
}

/* ── P2P framing ────────────────────────────────────────────────────── */

export interface P2PFrame {
  seq: number;
  total: number;
  data: string;
}

export function frameForP2P(wire: string): string[] {
  const frames: string[] = [];
  if (wire.length <= P2P_CHUNK_SIZE) {
    frames.push(`${P2P_PREFIX}1:1:${wire}`);
  } else {
    const total = Math.ceil(wire.length / P2P_CHUNK_SIZE);
    for (let i = 0; i < total; i++) {
      const chunk = wire.substring(i * P2P_CHUNK_SIZE, (i + 1) * P2P_CHUNK_SIZE);
      frames.push(`${P2P_PREFIX}${i + 1}:${total}:${chunk}`);
    }
  }
  frames.push(P2P_END);
  return frames;
}

export function parseP2PFrame(raw: string): P2PFrame | "END" | null {
  if (raw === P2P_END) return "END";
  if (typeof raw !== "string" || !raw.startsWith(P2P_PREFIX)) return null;
  const body = raw.substring(P2P_PREFIX.length);
  const firstColon = body.indexOf(":");
  const secondColon = body.indexOf(":", firstColon + 1);
  if (firstColon < 0 || secondColon < 0) return null;
  const seq = parseInt(body.substring(0, firstColon), 10);
  const total = parseInt(body.substring(firstColon + 1, secondColon), 10);
  const data = body.substring(secondColon + 1);
  if (isNaN(seq) || isNaN(total) || seq < 1 || total < 1 || seq > total) return null;
  return { seq, total, data };
}
