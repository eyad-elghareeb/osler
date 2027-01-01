"use client";

/**
 * My Content → native QBank player bridge. Builds a pool from the local
 * library and hands it to the studio's `startCustomSession`, so solving,
 * answer recording, results, flagging and review are the native core —
 * this plugin never renders its own player. Also serves
 * `loadContentByUid("osler.my-content")` so saved-session review/retake
 * and tracker rebuilds resolve the same local questions.
 *
 * Privacy: pool questions carry the stable source uid
 * `osler.my-content` and no tags (progress records denormalise tags and
 * sync; private tag names must not leave the device). The studio skips
 * peer choice-stats for this uid for the same reason.
 */

import { contentToQuestions, filterPoolByProgress, type PoolQuestion } from "@/lib/osler/qbank-pool";
import { storage } from "@/lib/osler/storage";
import type { AnyContent } from "@/lib/osler/types";
import { loadPluginSurfaces } from "@plugins/_host/surfaces";
import {
  MY_CONTENT_PLUGIN_ID, MY_CONTENT_SOURCE_UID, isDue, itemsToContent, type MyItem,
} from "./model";
import {
  listMyContent, myContentEnabledFlag, myImageBlobs, setMyContentEnabledFlag,
} from "./db";
import { blobToDataUrl } from "./images";

/** Known server state wins; offline, the account-bound flag from the
 *  last known enabled state keeps local content reachable. A known
 *  state also rewrites the flag, so a disable/revoke/kill-switch
 *  learned online sticks when the device later goes offline. */
export async function myContentEnabled(): Promise<boolean> {
  const surfaces = await loadPluginSurfaces().catch(() => null);
  if (surfaces?.enabledPluginIds) {
    const enabled = surfaces.enabledPluginIds.includes(MY_CONTENT_PLUGIN_ID);
    setMyContentEnabledFlag(enabled);
    return enabled;
  }
  return myContentEnabledFlag() === true;
}

async function contentWithImages(items: MyItem[], title: string): Promise<AnyContent> {
  const { folders } = await listMyContent();
  const imageIds = items.flatMap((item) => [
    ...item.images, ...item.explanationImages,
    ...(item.subs ?? []).flatMap((s) => s.images),
  ].map((i) => i.id));
  const blobs = await myImageBlobs([...new Set(imageIds)]);
  const dataUrls = new Map<string, string>();
  for (const [id, blob] of blobs) dataUrls.set(id, await blobToDataUrl(blob));
  return itemsToContent(items, folders, (image) => dataUrls.get(image.id) ?? null, title);
}

/** Whole-library content for session review/retake rebuilds. Never
 *  memoised by the caller: local content is mutable. */
export async function loadMyContentContent(title = "My Content"): Promise<AnyContent> {
  // Kill-switch/disable/uninstall and account switch all close this
  // door too: saved-session review/retake must not resurrect the
  // library for an account the plugin is not enabled for.
  if (!(await myContentEnabled())) {
    return itemsToContent([], [], () => null, title);
  }
  const { items } = await listMyContent();
  return contentWithImages(items.filter((i) => i.kind === "question"), title);
}

export type MyContentLaunchSpec = string;

/**
 * Build the pool for a launch spec:
 * "all" | "due" | "wrong" | "flagged" | "folder:<id>" | "tag:<tag>" |
 * "item:<id>". Returns an empty pool when nothing matches.
 */
export async function buildMyContentPool(
  spec: MyContentLaunchSpec,
  title: string,
): Promise<PoolQuestion[]> {
  if (!(await myContentEnabled())) return [];
  const { items } = await listMyContent();
  let questions = items.filter((i) => i.kind === "question");
  if (spec.startsWith("folder:")) {
    const folderId = spec.slice("folder:".length);
    questions = questions.filter((i) => i.folderId === folderId);
  } else if (spec.startsWith("tag:")) {
    const tag = spec.slice("tag:".length);
    questions = questions.filter((i) => i.tags.includes(tag));
  } else if (spec.startsWith("item:")) {
    const itemId = spec.slice("item:".length);
    questions = questions.filter((i) => i.id === itemId);
  }
  if (!questions.length) return [];
  const content = await contentWithImages(questions, title);
  let pool = contentToQuestions(content, MY_CONTENT_SOURCE_UID, title);
  if (spec === "wrong" || spec === "flagged") {
    pool = filterPoolByProgress(pool, spec, MY_CONTENT_SOURCE_UID);
  } else if (spec === "due") {
    pool = pool.filter((q) => isDue(storage.getRecord(MY_CONTENT_SOURCE_UID, q.id)));
  }
  return pool;
}
