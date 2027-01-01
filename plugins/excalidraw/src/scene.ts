/**
 * Drawing-page scene logic for the official `osler.excalidraw` plugin
 * (Eyad, 2026-12-30). Pure: no React, no network, no Excalidraw import —
 * the editor chunk stays behind the plugin surface, and this module is
 * what the tests exercise.
 *
 * Storage shape (plugin.data, per student):
 *   scene:<noteId>:meta        → SceneMeta (written LAST, see below)
 *   scene:<noteId>:c:<hash>    → one chunk: a JSON array of elements
 *   scene:index                → { pages: { [noteId]: storedBytes } }
 *
 * Why chunked: plugin.data caps one value at 64 KiB regardless of the
 * 1 MiB manifest quota (MAX_DATA_VALUE_BYTES in the Worker). Chunks pack
 * whole elements up to ~44k chars so the JSON-encoded value stays safely
 * under that cap, and are content-addressed by hash so an autosave only
 * rewrites chunks whose elements actually changed. The meta key names
 * the current chunk list AND the previous generation's: chunks are
 * written first and meta last, so a torn write (tab closed mid-save)
 * still reads back as the previous complete scene instead of a corrupt
 * half. The server sums every key against the 1 MiB quota — chunking
 * cannot bypass it, and the 1000-key cap bounds page count too.
 *
 * Why an allowlist sanitizer: plugin.data is untrusted input (the
 * student's own account can PUT anything there through the session API),
 * and upstream Excalidraw has shipped stored-XSS through embeds,
 * element links and magicframe customData. Elements are rebuilt field
 * by field from an allowlist on BOTH save and load; image / embeddable
 * / iframe / magicframe elements, `files`, `customData` and links never
 * survive. The scene that reaches the editor — or the server — is only
 * ever shapes, lines, freehand strokes, text and frames.
 */

export const EXCALIDRAW_PLUGIN_ID = "osler.excalidraw";
/** Total plugin.data quota across ALL drawings (manifest declaration). */
export const SCENE_QUOTA_BYTES = 1024 * 1024;
/** Server per-value cap; every chunk value must stay under it encoded. */
export const SCENE_MAX_VALUE_BYTES = 64 * 1024;
/** Packing target per chunk, in JSON chars before value encoding. */
const CHUNK_TARGET_CHARS = 44_000;
/** Encoded ceiling we accept for one chunk value (margin under 64 KiB). */
const CHUNK_MAX_ENCODED_BYTES = 60_000;

/* DoS caps: a scene past these is refused/truncated by the sanitizer,
 * never handed to the editor or the server whole. */
export const SCENE_MAX_ELEMENTS = 2000;
export const SCENE_MAX_POINTS_TOTAL = 60_000;
export const SCENE_MAX_POINTS_PER_ELEMENT = 3_500; // one element must fit one chunk
export const SCENE_MAX_TEXT_PER_ELEMENT = 10_000;
export const SCENE_MAX_TEXT_TOTAL = 100_000;
const COORD_LIMIT = 1_000_000;

export type SceneElement = Record<string, unknown>;

export interface SanitizedScene {
  elements: SceneElement[];
  viewBackgroundColor: string;
  /** Elements/fields the sanitizer dropped (images, embeds, junk). */
  dropped: number;
}

export interface SceneMeta {
  v: 1;
  /** Monotonic save generation for this page. */
  gen: number;
  /** Content hashes of the current chunks, in order. */
  chunks: string[];
  /** Hash of the whole element list (change detection + integrity). */
  hash: string;
  elements: number;
  /** Stored bytes this page occupies: BOTH generations' chunks (the
   *  previous generation is retained for torn-write fallback, so it
   *  spends quota too) + meta, encoded. Counting only the current
   *  generation undercounted the quota index by up to half. */
  bytes: number;
  /** Encoded size per retained chunk hash (current + prev union), so
   *  the next save can total the union exactly. Absent on old metas. */
  chunkBytes?: Record<string, number>;
  viewBackgroundColor: string;
  updatedAt: number;
  /** Previous complete generation, for torn-write fallback. */
  prev: { gen: number; chunks: string[]; hash: string; elements: number; viewBackgroundColor: string } | null;
}

const ALLOWED_TYPES = new Set([
  "rectangle", "diamond", "ellipse", "arrow", "line", "freedraw", "text", "frame",
]);
const FORBIDDEN_IDS = new Set(["__proto__", "constructor", "prototype"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function finite(v: unknown, fallback: number, limit = COORD_LIMIT): number {
  return typeof v === "number" && Number.isFinite(v)
    ? Math.min(limit, Math.max(-limit, v))
    : fallback;
}

function cleanString(v: unknown, max: number, fallback = ""): string {
  return typeof v === "string" ? v.slice(0, max) : fallback;
}

function cleanColor(v: unknown, fallback: string): string {
  // Colors are CSS values the editor paints with; only hex / transparent
  // survive, so a crafted scene cannot smuggle url()/expression() in.
  if (typeof v !== "string") return fallback;
  if (v === "transparent") return v;
  return /^#[0-9a-fA-F]{3,8}$/.test(v) ? v : fallback;
}

function cleanId(v: unknown): string | null {
  if (typeof v !== "string" || !v || v.length > 128) return null;
  if (FORBIDDEN_IDS.has(v)) return null;
  return v;
}

function cleanPoints(v: unknown, budget: { left: number }): Array<[number, number]> | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const cap = Math.min(v.length, SCENE_MAX_POINTS_PER_ELEMENT, budget.left);
  const out: Array<[number, number]> = [];
  for (let i = 0; i < cap; i += 1) {
    const p = v[i];
    if (!Array.isArray(p) || p.length < 2) continue;
    const x = finite(p[0], NaN);
    const y = finite(p[1], NaN);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    out.push([x, y]);
  }
  if (out.length === 0) return null;
  budget.left -= out.length;
  return out;
}

function cleanBinding(v: unknown, ids: Set<string>): { elementId: string; focus: number; gap: number } | null {
  if (!isRecord(v)) return null;
  const elementId = cleanId(v.elementId);
  if (!elementId || !ids.has(elementId)) return null;
  return { elementId, focus: finite(v.focus, 0, 10), gap: finite(v.gap, 1, 1000) };
}

/**
 * Rebuild a scene from untrusted input. Only allowlisted element types
 * and fields survive; references (bound elements, containers, frames,
 * bindings) must point at surviving elements. Deleted elements are
 * dropped — history is the editor's, not storage's.
 */
export function sanitizeScene(rawElements: unknown, rawBackground?: unknown): SanitizedScene {
  const input = Array.isArray(rawElements) ? rawElements : [];
  let dropped = 0;

  // Pass 1: which ids survive at all (type allowlist + not deleted)?
  const candidateIds = new Set<string>();
  for (const raw of input.slice(0, SCENE_MAX_ELEMENTS)) {
    if (!isRecord(raw)) continue;
    const id = cleanId(raw.id);
    if (!id || candidateIds.has(id)) continue;
    if (typeof raw.type !== "string" || !ALLOWED_TYPES.has(raw.type)) continue;
    if (raw.isDeleted === true) continue;
    candidateIds.add(id);
  }

  const pointBudget = { left: SCENE_MAX_POINTS_TOTAL };
  let textBudget = SCENE_MAX_TEXT_TOTAL;
  const seen = new Set<string>();
  const elements: SceneElement[] = [];

  for (const raw of input) {
    if (elements.length >= SCENE_MAX_ELEMENTS) { dropped += 1; continue; }
    if (!isRecord(raw)) { dropped += 1; continue; }
    const id = cleanId(raw.id);
    const type = typeof raw.type === "string" ? raw.type : "";
    if (!id || seen.has(id) || !ALLOWED_TYPES.has(type) || raw.isDeleted === true) {
      dropped += 1;
      continue;
    }

    const el: SceneElement = {
      id,
      type,
      x: finite(raw.x, 0),
      y: finite(raw.y, 0),
      width: Math.abs(finite(raw.width, 0)),
      height: Math.abs(finite(raw.height, 0)),
      angle: finite(raw.angle, 0, Math.PI * 4),
      strokeColor: cleanColor(raw.strokeColor, "#1e1e1e"),
      backgroundColor: cleanColor(raw.backgroundColor, "transparent"),
      fillStyle: ["solid", "hachure", "cross-hatch"].includes(String(raw.fillStyle)) ? raw.fillStyle : "solid",
      strokeWidth: Math.min(64, Math.max(0.1, finite(raw.strokeWidth, 2, 64))),
      strokeStyle: ["solid", "dashed", "dotted"].includes(String(raw.strokeStyle)) ? raw.strokeStyle : "solid",
      roughness: Math.min(10, Math.max(0, finite(raw.roughness, 1, 10))),
      opacity: Math.min(100, Math.max(0, finite(raw.opacity, 100, 100))),
      groupIds: Array.isArray(raw.groupIds)
        ? raw.groupIds.map(cleanId).filter((g): g is string => !!g).slice(0, 16)
        : [],
      frameId: (() => { const f = cleanId(raw.frameId); return f && candidateIds.has(f) ? f : null; })(),
      roundness: isRecord(raw.roundness) && typeof raw.roundness.type === "number"
        ? { type: Math.min(3, Math.max(1, Math.round(raw.roundness.type))) }
        : null,
      seed: Math.round(finite(raw.seed, 1, 2 ** 31)),
      version: Math.max(1, Math.round(finite(raw.version, 1, 1_000_000))),
      versionNonce: Math.round(finite(raw.versionNonce, 0, 2 ** 31)),
      isDeleted: false,
      boundElements: Array.isArray(raw.boundElements)
        ? raw.boundElements
            .filter(isRecord)
            .map((b) => ({ id: cleanId(b.id), type: b.type === "text" ? "text" : b.type === "arrow" ? "arrow" : null }))
            .filter((b): b is { id: string; type: string } => !!b.id && !!b.type && candidateIds.has(b.id))
            .slice(0, 64)
        : null,
      updated: Math.max(0, Math.round(finite(raw.updated, 0, 2 ** 53))),
      // Links are dropped outright: element links were a stored-XSS /
      // open-redirect vector upstream, and a drawing page needs none.
      link: null,
      locked: raw.locked === true,
    };

    if (type === "text") {
      const text = cleanString(raw.text, Math.min(SCENE_MAX_TEXT_PER_ELEMENT, textBudget));
      textBudget -= text.length;
      el.fontSize = Math.min(512, Math.max(1, finite(raw.fontSize, 20, 512)));
      el.fontFamily = Math.min(16, Math.max(1, Math.round(finite(raw.fontFamily, 5, 16))));
      el.text = text;
      el.originalText = cleanString(raw.originalText, SCENE_MAX_TEXT_PER_ELEMENT, text);
      el.lineHeight = Math.min(4, Math.max(0.5, finite(raw.lineHeight, 1.25, 4)));
      el.textAlign = ["left", "center", "right"].includes(String(raw.textAlign)) ? raw.textAlign : "left";
      el.verticalAlign = ["top", "middle", "bottom"].includes(String(raw.verticalAlign)) ? raw.verticalAlign : "top";
      const containerId = cleanId(raw.containerId);
      el.containerId = containerId && candidateIds.has(containerId) ? containerId : null;
      el.autoResize = raw.autoResize !== false;
    } else if (type === "line" || type === "arrow" || type === "freedraw") {
      const points = cleanPoints(raw.points, pointBudget);
      if (!points) { dropped += 1; continue; }
      el.points = points;
      el.lastCommittedPoint = null;
      if (type === "freedraw") {
        el.pressures = Array.isArray(raw.pressures)
          ? raw.pressures.slice(0, points.length).map((p) => finite(p, 0.5, 1))
          : [];
        el.simulatePressure = raw.simulatePressure !== false;
      } else {
        el.startBinding = cleanBinding(raw.startBinding, candidateIds);
        el.endBinding = cleanBinding(raw.endBinding, candidateIds);
        const head = (v: unknown) => (["arrow", "dot", "triangle", "bar"].includes(String(v)) ? v : null);
        el.startArrowhead = head(raw.startArrowhead);
        el.endArrowhead = type === "arrow" && raw.endArrowhead === undefined ? "arrow" : head(raw.endArrowhead);
      }
    } else if (type === "frame") {
      el.name = cleanString(raw.name, 200) || null;
    }

    // A single element must fit inside one chunk value on its own.
    if (JSON.stringify(el).length > 50_000) { dropped += 1; continue; }
    seen.add(id);
    elements.push(el);
  }

  return {
    elements,
    viewBackgroundColor: cleanColor(rawBackground, "#ffffff"),
    dropped,
  };
}

/** cyrb53 — integrity/change hash, not a security primitive. */
export function sceneHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

/** Bytes a plugin.data value occupies on the server (JSON-encoded). */
export function encodedValueBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

export interface SceneChunk {
  hash: string;
  /** JSON array text of this chunk's elements (the stored value). */
  text: string;
  bytes: number;
}

/**
 * Pack sanitized elements into content-addressed chunks on element
 * boundaries. Every chunk's encoded value stays under the server cap.
 */
export function chunkScene(elements: SceneElement[]): SceneChunk[] {
  const chunks: SceneChunk[] = [];
  let current: string[] = [];
  let currentChars = 2; // "[]"
  const flush = () => {
    if (!current.length) return;
    const text = `[${current.join(",")}]`;
    chunks.push({ hash: sceneHash(text), text, bytes: encodedValueBytes(text) });
    current = [];
    currentChars = 2;
  };
  for (const el of elements) {
    const json = JSON.stringify(el);
    if (current.length && currentChars + json.length + 1 > CHUNK_TARGET_CHARS) flush();
    current.push(json);
    currentChars += json.length + 1;
  }
  flush();
  // Defensive: escaping could push a chunk over the encoded ceiling
  // (quote-heavy text). Split any such chunk element-wise until safe.
  const safe: SceneChunk[] = [];
  for (const chunk of chunks) {
    if (chunk.bytes <= CHUNK_MAX_ENCODED_BYTES) { safe.push(chunk); continue; }
    const els = JSON.parse(chunk.text) as SceneElement[];
    if (els.length <= 1) { safe.push(chunk); continue; }
    const mid = Math.ceil(els.length / 2);
    safe.push(...chunkScene(els.slice(0, mid)), ...chunkScene(els.slice(mid)));
  }
  return safe;
}

export function sceneMetaKey(noteId: string): string {
  return `scene:${noteId}:meta`;
}
export function sceneChunkKey(noteId: string, hash: string): string {
  return `scene:${noteId}:c:${hash}`;
}
export const SCENE_INDEX_KEY = "scene:index";

/** Validate a stored meta value (untrusted) into a SceneMeta or null. */
export function parseSceneMeta(raw: unknown): SceneMeta | null {
  if (!isRecord(raw) || raw.v !== 1) return null;
  const chunks = Array.isArray(raw.chunks)
    ? raw.chunks.filter((c): c is string => typeof c === "string" && /^[0-9a-f]{16}$/.test(c))
    : [];
  if (!Array.isArray(raw.chunks) || chunks.length !== raw.chunks.length || chunks.length > 64) return null;
  if (typeof raw.hash !== "string" || !/^[0-9a-f]{16}$/.test(raw.hash)) return null;
  const prevRaw = isRecord(raw.prev) ? raw.prev : null;
  const prevChunks = prevRaw && Array.isArray(prevRaw.chunks)
    ? prevRaw.chunks.filter((c): c is string => typeof c === "string" && /^[0-9a-f]{16}$/.test(c))
    : [];
  const chunkBytes: Record<string, number> = {};
  if (isRecord(raw.chunkBytes)) {
    for (const [hash, size] of Object.entries(raw.chunkBytes).slice(0, 128)) {
      if (/^[0-9a-f]{16}$/.test(hash) && typeof size === "number"
        && Number.isFinite(size) && size >= 0) {
        chunkBytes[hash] = Math.min(Math.round(size), SCENE_QUOTA_BYTES);
      }
    }
  }
  return {
    v: 1,
    gen: Math.max(0, Math.round(finite(raw.gen, 0, 1_000_000))),
    chunks,
    chunkBytes,
    hash: raw.hash,
    elements: Math.max(0, Math.round(finite(raw.elements, 0, SCENE_MAX_ELEMENTS))),
    bytes: Math.max(0, Math.round(finite(raw.bytes, 0, SCENE_QUOTA_BYTES))),
    viewBackgroundColor: cleanColor(raw.viewBackgroundColor, "#ffffff"),
    updatedAt: Math.max(0, Math.round(finite(raw.updatedAt, 0, 2 ** 53))),
    prev: prevRaw && typeof prevRaw.hash === "string" && /^[0-9a-f]{16}$/.test(prevRaw.hash)
      && Array.isArray(prevRaw.chunks) && prevChunks.length === prevRaw.chunks.length
      ? {
          gen: Math.max(0, Math.round(finite(prevRaw.gen, 0, 1_000_000))),
          chunks: prevChunks,
          hash: prevRaw.hash,
          elements: Math.max(0, Math.round(finite(prevRaw.elements, 0, SCENE_MAX_ELEMENTS))),
          viewBackgroundColor: cleanColor(prevRaw.viewBackgroundColor, "#ffffff"),
        }
      : null,
  };
}

/**
 * Assemble + verify one generation from its chunk texts. Returns the
 * sanitized scene, or null when any chunk is missing/corrupt — the
 * caller then tries the previous generation, and failing that shows an
 * explicit corrupt state instead of a silent blank canvas.
 */
export function assembleScene(
  generation: { chunks: string[]; hash: string; viewBackgroundColor: string },
  chunkTexts: Array<string | null>,
): SanitizedScene | null {
  if (chunkTexts.length !== generation.chunks.length) return null;
  const elements: unknown[] = [];
  for (let i = 0; i < generation.chunks.length; i += 1) {
    const text = chunkTexts[i];
    if (typeof text !== "string" || sceneHash(text) !== generation.chunks[i]) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return null; }
    if (!Array.isArray(parsed)) return null;
    elements.push(...parsed);
  }
  if (sceneHash(JSON.stringify(elements)) !== generation.hash) {
    // Hash was taken over the sanitized list; re-sanitize then compare,
    // so a hand-crafted store cannot smuggle unsanitized elements past
    // the integrity check either.
    const scene = sanitizeScene(elements, generation.viewBackgroundColor);
    if (sceneHash(JSON.stringify(scene.elements)) !== generation.hash) return null;
    return scene;
  }
  return sanitizeScene(elements, generation.viewBackgroundColor);
}

/** Hash of the sanitized element list — the autosave change detector.
 *  Selection/scroll/zoom live in appState and never reach here, so
 *  merely looking at a drawing writes nothing. */
export function elementsHash(elements: SceneElement[]): string {
  return sceneHash(JSON.stringify(elements));
}

/** The portable .excalidraw file text for export (sanitized, no files). */
export function sceneFileText(scene: SanitizedScene): string {
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "osler",
    elements: scene.elements,
    appState: { viewBackgroundColor: scene.viewBackgroundColor },
    files: {},
  }, null, 2);
}

/** Quota guidance from the scene index: warn near the cap, block create
 *  when full. The server SUM is the authority; this only guides. */
export function quotaState(indexBytes: number): "ok" | "near" | "full" {
  if (indexBytes >= SCENE_QUOTA_BYTES * 0.98) return "full";
  if (indexBytes >= SCENE_QUOTA_BYTES * 0.8) return "near";
  return "ok";
}

/** Parse the scene index (untrusted) into a Map — never a plain object
 *  merge, so a crafted "__proto__" page id cannot pollute anything. */
export function parseSceneIndex(raw: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!isRecord(raw) || !isRecord(raw.pages)) return out;
  for (const [id, bytes] of Object.entries(raw.pages).slice(0, 1000)) {
    if (FORBIDDEN_IDS.has(id) || id.length > 128) continue;
    if (typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0) {
      out.set(id, Math.min(bytes, SCENE_QUOTA_BYTES));
    }
  }
  return out;
}

export function sceneIndexValue(pages: Map<string, number>): { pages: Record<string, number> } {
  return { pages: Object.fromEntries(pages) };
}

export function sceneIndexTotal(pages: Map<string, number>): number {
  let total = 0;
  for (const bytes of pages.values()) total += bytes;
  return total;
}
