/**
 * Scene persistence for drawing pages over plugin.data (see
 * excalidraw-scene.ts for the storage shape and why it is chunked).
 *
 * Writes are ordered chunks-then-meta so a torn save reads back as the
 * previous complete generation; only chunks whose hash changed are
 * PUT. Deletes remove meta + every chunk of both generations + the
 * index entry, best-effort per key with failures reported to the
 * caller (a failed cleanup must not block deleting the page, and must
 * not be silent either).
 *
 * No local cache: the scene lives only in plugin.data on the student's
 * account, so there is no device copy to leak across accounts or to
 * clear on logout/uninstall.
 */

import { deletePluginData, getPluginData, putPluginData } from "@plugins/_host/api";
import {
  EXCALIDRAW_PLUGIN_ID,
  SCENE_INDEX_KEY,
  assembleScene,
  chunkScene,
  elementsHash,
  encodedValueBytes,
  parseSceneIndex,
  parseSceneMeta,
  sceneChunkKey,
  sceneIndexTotal,
  sceneIndexValue,
  sceneMetaKey,
  type SanitizedScene,
  type SceneMeta,
} from "./scene";

export type SceneLoadResult =
  | { status: "ok"; scene: SanitizedScene; meta: SceneMeta; recovered: boolean }
  | { status: "missing" }
  | { status: "corrupt" };

function errorCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

function isNotFound(err: unknown): boolean {
  const e = err as { status?: unknown; code?: unknown } | null;
  return e?.status === 404 || e?.code === "not_found";
}

async function readMeta(noteId: string): Promise<SceneMeta | null> {
  try {
    const { value } = await getPluginData(EXCALIDRAW_PLUGIN_ID, sceneMetaKey(noteId));
    return parseSceneMeta(value);
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

async function readGeneration(
  noteId: string,
  generation: { chunks: string[]; hash: string; viewBackgroundColor: string },
): Promise<SanitizedScene | null> {
  const texts = await Promise.all(generation.chunks.map(async (hash) => {
    try {
      const { value } = await getPluginData(EXCALIDRAW_PLUGIN_ID, sceneChunkKey(noteId, hash));
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    }
  }));
  return assembleScene(generation, texts);
}

/**
 * Load a page's scene. `missing` = no meta at all (never saved, another
 * account/device, backup restore, or the plugin was uninstalled and
 * reinstalled). `corrupt` = meta exists but neither generation
 * verifies. Neither is ever rendered as a silent blank canvas.
 */
export async function loadScene(noteId: string): Promise<SceneLoadResult> {
  const meta = await readMeta(noteId);
  if (!meta) return { status: "missing" };
  const current = await readGeneration(noteId, meta);
  if (current) return { status: "ok", scene: current, meta, recovered: false };
  if (meta.prev) {
    const prev = await readGeneration(noteId, meta.prev);
    if (prev) return { status: "ok", scene: prev, meta, recovered: true };
  }
  return { status: "corrupt" };
}

export interface SceneSaveResult {
  meta: SceneMeta;
  /** Total bytes across all drawings per the index (guidance only). */
  indexTotalBytes: number;
}

/**
 * Save a sanitized scene. `previous` is the meta the editor loaded (or
 * last saved) — it names the chunks already on the server, so unchanged
 * chunks are not rewritten and the previous generation stays readable
 * until the new meta lands.
 */
export async function saveScene(
  noteId: string,
  scene: SanitizedScene,
  previous: SceneMeta | null,
): Promise<SceneSaveResult> {
  const chunks = chunkScene(scene.elements);
  const alreadyStored = new Set([
    ...(previous?.chunks ?? []),
    ...(previous?.prev?.chunks ?? []),
  ]);
  for (const chunk of chunks) {
    if (alreadyStored.has(chunk.hash)) continue;
    await putPluginData(EXCALIDRAW_PLUGIN_ID, sceneChunkKey(noteId, chunk.hash), chunk.text);
  }
  const meta: SceneMeta = {
    v: 1,
    gen: (previous?.gen ?? 0) + 1,
    chunks: chunks.map((c) => c.hash),
    hash: elementsHash(scene.elements),
    elements: scene.elements.length,
    bytes: 0, // filled below, once meta's own size is known
    viewBackgroundColor: scene.viewBackgroundColor,
    updatedAt: Date.now(),
    prev: previous
      ? {
          gen: previous.gen,
          chunks: previous.chunks,
          hash: previous.hash,
          elements: previous.elements,
          viewBackgroundColor: previous.viewBackgroundColor,
        }
      : null,
  };
  // Total the retained union (current + previous generation): the
  // prev chunks stay stored for torn-write fallback and spend the
  // same server quota, so the index must count them. Sizes come from
  // this save's chunks and the previous meta's chunkBytes; a legacy
  // meta without sizes estimates its prev share from its own total.
  const retained = new Map<string, number>();
  for (const chunk of chunks) retained.set(chunk.hash, chunk.bytes);
  for (const hash of meta.prev?.chunks ?? []) {
    if (retained.has(hash)) continue;
    const known = previous?.chunkBytes?.[hash];
    retained.set(hash, typeof known === "number"
      ? known
      : Math.ceil((previous?.bytes ?? 0) / Math.max(1, previous?.chunks.length ?? 1)));
  }
  meta.chunkBytes = Object.fromEntries(retained);
  meta.bytes = [...retained.values()].reduce((sum, n) => sum + n, 0)
    + encodedValueBytes(meta);
  await putPluginData(EXCALIDRAW_PLUGIN_ID, sceneMetaKey(noteId), meta);

  // Garbage-collect chunks neither generation references any more.
  // Best-effort: a leftover chunk only costs quota until the next save.
  const keep = new Set([...meta.chunks, ...(meta.prev?.chunks ?? [])]);
  const stale = [...alreadyStored].filter((hash) => !keep.has(hash));
  await Promise.allSettled(stale.map((hash) =>
    deletePluginData(EXCALIDRAW_PLUGIN_ID, sceneChunkKey(noteId, hash))));

  const indexTotalBytes = await updateSceneIndex(noteId, meta.bytes).catch(() => -1);
  return { meta, indexTotalBytes };
}

/** Read-modify-write the quota index. Guidance only — races between
 *  devices can drift it, and the server SUM stays the authority. */
async function updateSceneIndex(noteId: string, bytes: number | null): Promise<number> {
  let pages = new Map<string, number>();
  try {
    const { value } = await getPluginData(EXCALIDRAW_PLUGIN_ID, SCENE_INDEX_KEY);
    pages = parseSceneIndex(value);
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  if (bytes === null) pages.delete(noteId);
  else pages.set(noteId, bytes);
  await putPluginData(EXCALIDRAW_PLUGIN_ID, SCENE_INDEX_KEY, sceneIndexValue(pages));
  return sceneIndexTotal(pages);
}

/** Total drawing bytes per the index, or null when unreadable. */
export async function sceneIndexTotalBytes(): Promise<number | null> {
  try {
    const { value } = await getPluginData(EXCALIDRAW_PLUGIN_ID, SCENE_INDEX_KEY);
    return sceneIndexTotal(parseSceneIndex(value));
  } catch (err) {
    if (isNotFound(err)) return 0;
    return null;
  }
}

/**
 * Delete every stored key for a page. Returns the keys that failed so
 * the caller can say so; never throws for a missing scene.
 */
export async function deleteScene(noteId: string): Promise<{ failedKeys: string[] }> {
  const failedKeys: string[] = [];
  let meta: SceneMeta | null = null;
  try {
    meta = await readMeta(noteId);
  } catch {
    failedKeys.push(sceneMetaKey(noteId));
  }
  const hashes = new Set([...(meta?.chunks ?? []), ...(meta?.prev?.chunks ?? [])]);
  const keys = [sceneMetaKey(noteId), ...[...hashes].map((h) => sceneChunkKey(noteId, h))];
  const results = await Promise.allSettled(keys.map((key) =>
    deletePluginData(EXCALIDRAW_PLUGIN_ID, key)));
  results.forEach((result, i) => {
    if (result.status === "rejected" && !isNotFound(result.reason)) failedKeys.push(keys[i]);
  });
  await updateSceneIndex(noteId, null).catch(() => { failedKeys.push(SCENE_INDEX_KEY); });
  return { failedKeys };
}

/** True when a save refusal is the quota/key cap (guidance differs). */
export function isQuotaError(err: unknown): boolean {
  const code = errorCode(err);
  return code === "plugin_quota_exceeded" || code === "plugin_key_limit" || code === "data_value_too_large";
}

/** True when the plugin was disabled/uninstalled under the editor. */
export function isPluginGoneError(err: unknown): boolean {
  const e = err as { status?: unknown; code?: unknown } | null;
  return e?.status === 403 || e?.status === 404 || e?.code === "plugin_disabled";
}
