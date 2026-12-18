import { readLocal } from "@/lib/osler/local";
import { storage, videoProgress, videoWatch } from "@/lib/osler/storage";
import { annotationsStore } from "@/lib/osler/annotations-store";
import { readBookmarkState } from "@/lib/osler/article-bookmarks";
import type { SyncPayload } from "./sync-protocol";
import { assertSaneTimestamps } from "./p2p-guard";

/** Cap on the ink-annotation block of a transfer payload. The sealed P2P
 *  envelope refuses anything over 5 MB and a QR hand-off is far smaller, so a
 *  library with very heavy ink ships a marker instead of a payload that cannot
 *  be sent at all. The marker travels in the payload so the export screen can
 *  say the annotations were left out rather than implying a complete backup. */
export const ANNOTATIONS_PAYLOAD_MAX_BYTES = 1024 * 1024;

export async function buildExportPayload(): Promise<SyncPayload> {
  await storage.ensureCacheHydrated();
  const allProgress = storage.allProgress();
  const sessions = await import("@/lib/osler/storage").then((m) => m.sessions.list());
  const flashcards = (await import("@/lib/osler/storage")).flashcardReview.getAll();
  const notes = (await import("@/lib/osler/storage")).notes.listSync();

  const data: Record<string, unknown> = {};

  // Aggregate progress (for previews)
  for (const p of allProgress) {
    data[`osler_progress_${p.uid}`] = p;
  }

  // Full individual question records (for actual import)
  data["osler_raw_progress"] = storage.exportProgressRecords();

  // Sessions, flashcards, notes
  for (const s of sessions) {
    data[`osler_sessions_${s.id}`] = s;
  }
  if (Object.keys(flashcards).length > 0) {
    data["osler_flashcard_reviews"] = flashcards;
  }
  if (notes.length > 0) {
    data["osler_notes"] = notes;
  }

  // Note folders (local-only store — file/QR/P2P transports carry them so a
  // device move never strands notes in unknown folders; cloud sync skips
  // them, see the v9 store comment in storage.ts).
  const noteFolders = (await import("@/lib/osler/storage")).noteFolders.listSync();
  if (noteFolders.length > 0) {
    data["osler_note_folders"] = noteFolders;
  }

  // Achievements (id → { id, unlockedAt })
  const achievements = (await import("@/lib/osler/storage")).achievements.getAll();
  if (Object.keys(achievements).length > 0) {
    data["osler_achievements"] = achievements;
  }

  // Article highlights (per-article keys)
  const articleHighlights = storage.exportArticleHighlights();
  for (const [articleId, items] of Object.entries(articleHighlights)) {
    data[`osler_article_highlights_${articleId}`] = items;
  }

  // Video watch state (videoId → two-phase LWW entry; safe to union-merge)
  const videoWatchState = videoWatch.state();
  if (Object.keys(videoWatchState).length > 0) {
    data["osler_video_watch"] = videoWatchState;
  }

  // Video resume positions (videoId → { t, d?, updatedAt, deletedAt? };
  // newest-updatedAt-wins, tombstones included so finishes propagate)
  const videoProgressState = videoProgress.state();
  if (Object.keys(videoProgressState).length > 0) {
    data["osler_video_progress"] = videoProgressState;
  }

  // Study tracker records (bd-/it- → board/item, tombstones included so a
  // deletion on one device propagates through file/QR/P2P moves too)
  const trackerRecords = (await import("@/lib/osler/storage")).tracker.records();
  if (Object.keys(trackerRecords).length > 0) {
    data["osler_tracker_records"] = trackerRecords;
  }

  // Settings: quiz settings, the daily goal, epub reading positions and epub
  // highlights all live in this store, so leaving it out lost a student's real
  // work on a device move, not just a phone's layout. Restore fills only the
  // keys the target device has no value for (see importData), so it cannot
  // overwrite a choice made there.
  const syncedSettings = storage.exportSyncedSettings();
  if (Object.keys(syncedSettings).length > 0) {
    data["osler_settings"] = syncedSettings;
  }

  // Library bookmarks (article path → { a, d } grow-only counters). Synced to
  // the cloud as their own kind, and carried here so a device move by file,
  // QR or P2P does not silently drop them.
  const bookmarks = readBookmarkState();
  if (Object.keys(bookmarks).length > 0) {
    data["osler_bookmarks"] = bookmarks;
  }

  // Ink annotations drawn on PDFs and articles. Same reasoning: the cloud
  // carries this kind, so a transfer that skipped it lost real work (a page of
  // handwriting is expensive to redo). Bounded, see the cap above.
  await annotationsStore.ready();
  const annotationRecords = annotationsStore.exportRecords();
  const annotationCount = Object.keys(annotationRecords).length;
  if (annotationCount > 0) {
    const encoded = JSON.stringify(annotationRecords);
    if (encoded.length <= ANNOTATIONS_PAYLOAD_MAX_BYTES) {
      data["osler_annotations"] = annotationRecords;
    } else {
      data["osler_annotations_omitted"] = { count: annotationCount, bytes: encoded.length };
    }
  }

  return {
    timestamp: Date.now(),
    senderName: typeof window !== "undefined"
      ? readLocal("osler_sync_device_name") ?? "Osler User"
      : "Osler User",
    data,
  };
}

export async function mergePayloadIntoStorage(payload: SyncPayload): Promise<void> {
  // Refuse far-future stamps: they would win every later last-writer-wins merge.
  assertSaneTimestamps(payload);
  await storage.importData(payload.data);
}
