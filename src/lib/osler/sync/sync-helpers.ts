import { readLocal } from "@/lib/osler/local";
import { storage, videoProgress, videoWatch } from "@/lib/osler/storage";
import type { SyncPayload } from "./sync-protocol";
import { assertSaneTimestamps } from "./p2p-guard";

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
