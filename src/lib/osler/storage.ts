/**
 * Osler storage — progress tracking + sessions + highlights + notes + quiz settings.
 * Powered by IndexedDB for robust, large-capacity local persistence.
 *
 * Two kinds of write live here, and the order of the cache and the store is
 * what tells them apart:
 *
 *  - A save the user asked for and will look for (settings, the daily goal, a
 *    note, a deck's schedule) persists FIRST and only then moves the in-memory
 *    cache. If the store refuses it, nothing has changed, the rejection reaches
 *    the caller, and the surface can say the change did not stick. Moving the
 *    cache first would show every synchronous reader a value storage does not
 *    hold, until the next reload quietly dropped it.
 *  - A write that runs on every answer or every few seconds of playback
 *    (recordAnswer, setFlagged, recordReview, video positions, tracker records)
 *    moves the cache first and lets the store catch up, because waiting would
 *    put IndexedDB latency in the interaction path. Those swallow their own
 *    rejection with `.catch(console.warn)` and no surface claims they were
 *    saved, so a lost write costs a stat, not a lie.
 *
 * `scripts/test-load-error-states.mjs` enforces the first rule structurally.
 */

import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";
import { pageScope, type PageScope } from "./scope-path";
import { getConfig } from "./config";
import { resetPatch } from "./exam-settings";
import type { EngineType, ProgressResolution } from "./types";
import type { PoolQuestion } from "./qbank-pool";
import type { AchievementRecord } from "./achievements";
import { randomId } from "./random";
import { sourceCardId } from "./flashcard-card";
import {
  normalizeRecord,
} from "@plugins/study-tracker/src/lib/logic";
import type {
  TrackerRecord,
} from "@plugins/study-tracker/src/lib/types";
import {
  DEFAULT_SCHEDULER_CONFIG,
  normalizeState,
  previewIntervals,
  schedule,
  type RawReviewRecord,
  type ReviewRating,
  type ScheduleOutcome,
  type SchedulerConfig,
} from "./srs";
import { ARTICLE_BOOKMARKS_KEY, articleBookmarks, readBookmarkState } from "./article-bookmarks";
import { annotationsStore } from "./annotations-store";
import { mergeNotesWithConflicts, normalizeNoteFolderRecord, normalizeNoteRecord } from "./notes-merge";
import type { Annotation } from "./annotations";
import { VIDEO_WATCH_EVENT, videoWatch } from "./video-watch";
import { parseSavedEpubPosition, type SavedEpubPosition } from "./epub/position";
import type { VideoWatchEntry } from "./video-watch";
import {
  DB_NAME,
  hydrateCache,
  isCacheHydrated,
  isCacheHydrationFailed,
  idbRetry,
  openDB,
  idbGet,
  idbPut,
  idbDelete,
  idbPutBatch,
  pendingWrites,
  memoryCache,
  getCached,
  setCached,
  deleteCached,
  dispatchChange,
  isSafeImportKey,
  resetIdbConnection,
  resetMemoryCache,
  SYNC_BASELINE_STORE,
} from "./idb-cache";
import type { BookmarkEntry } from "./article-bookmarks";
import { folderContains } from "./folder-tree";
import { localCacheRegistry } from "./local-store";
import { clearAllBaselines } from "./sync-baseline";

/** Local account namespace for data that must never cross account boundaries. */
let activeAccountScope = "guest";

/** Namespace a local key by the active account. */
export function accountScopedKey(key: string): string {
  return `${key}::account:${activeAccountScope}`;
}

/** Update the namespace when authentication changes. */
export function setActiveAccountScope(accountId: string | null): void {
  const next = accountId ? `user:${accountId}` : "guest";
  if (next === activeAccountScope) return;
  activeAccountScope = next;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("osler-account-scope-changed"));
  }
}

/** Claim guest-scoped settings for an account only once the conflict
 * check has cleared for it — the marker names this account. Claiming
 * earlier (and writing the marker here, as this used to) told the sync
 * gate the guest's data already belonged to the new account, so it
 * pushed and pull-merged before the user made the keep-local /
 * keep-cloud / merge choice. The session provider re-runs the claim
 * when the check clears, so the guest-upgrade flow still lands. */
export async function claimGuestScopedSettings(keys: string[]): Promise<void> {
  if (!activeAccountScope.startsWith("user:")) return;
  const currentUserId = activeAccountScope.slice(5);
  try {
    const lastUserId = readLocal("osler-last-cloud-user-id");
    if (lastUserId !== currentUserId) return;
    for (const key of keys) {
      const guestKey = `${key}::account:guest`;
      const accountKey = accountScopedKey(key);
      const existing = await settings.get(accountKey);
      if (existing !== null) continue;
      const guestValue = await settings.get(guestKey);
      if (guestValue !== null) {
        await settings.set(accountKey, guestValue);
        await settings.delete(guestKey);
      }
    }
  } catch {}
}

/** Unscoped sensitive local data is never part of the generic settings sync
 * document. Account-scoped notification keys are synced and merged per record. */
/** Notification settings keys are account-scoped and merge per record/state,
 * never as one last-writer-wins JSON blob. */
function parseSettingJson(value: unknown): any {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

function mergeNotificationSettingValue(remote: unknown, local: unknown, key: string): { value: unknown; changed: boolean } | null {
  if (!key.startsWith("osler-notifications-v1::account:") && !key.startsWith("osler-notifications-meta-v1::account:")) return null;
  const remoteParsed = parseSettingJson(remote);
  const localParsed = parseSettingJson(local);
  const union = (a: unknown, b: unknown) => [...new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])])].slice(-200);
  let value: unknown;
  if (key.startsWith("osler-notifications-v1::account:")) {
    const byId = new Map<string, any>();
    for (const item of [...(Array.isArray(remoteParsed) ? remoteParsed : []), ...(Array.isArray(localParsed) ? localParsed : [])]) {
      if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
      const previous = byId.get(item.id);
      byId.set(item.id, previous ? { ...previous, ...item, readAt: Math.max(Number(previous.readAt) || 0, Number(item.readAt) || 0) || null } : item);
    }
    value = JSON.stringify([...byId.values()].sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)).slice(0, 100));
  } else {
    const remoteMeta = remoteParsed && typeof remoteParsed === "object" ? remoteParsed : {};
    const localMeta = localParsed && typeof localParsed === "object" ? localParsed : {};
    const ticketSnap: Record<string, any> = { ...(remoteMeta.ticketSnap || {}) };
    for (const [id, incoming] of Object.entries(localMeta.ticketSnap || {})) {
      const current = ticketSnap[id];
      if (!current || Number((incoming as any)?.version ?? (incoming as any)?.updatedAt ?? 0) >= Number((current as any)?.version ?? (current as any)?.updatedAt ?? 0)) ticketSnap[id] = incoming;
    }
    const remoteVersion = String(remoteMeta.lastContentVersion ?? "");
    const localVersion = String(localMeta.lastContentVersion ?? "");
    // seenExamResults / examResultsSeeded are monotonic (union / OR) like
    // lastEditEventSeq: notifications.ts documents seenExamResults as
    // "unioned on merge", but spreading the incoming meta wholesale let a
    // stale copy regress both, re-alerting released exam results. The
    // worker merge in sync-docs.ts applies the same rule.
    value = JSON.stringify({ ...remoteMeta, ...localMeta, dismissedIds: union(remoteMeta.dismissedIds, localMeta.dismissedIds), seenAnnouncementIds: union(remoteMeta.seenAnnouncementIds, localMeta.seenAnnouncementIds), seenExamResults: union(remoteMeta.seenExamResults, localMeta.seenExamResults), examResultsSeeded: remoteMeta.examResultsSeeded === true || localMeta.examResultsSeeded === true, ticketSnap, lastContentVersion: remoteVersion >= localVersion ? remoteMeta.lastContentVersion ?? localMeta.lastContentVersion ?? null : localMeta.lastContentVersion ?? null, lastEditEventSeq: Math.max(Number(remoteMeta.lastEditEventSeq) || 0, Number(localMeta.lastEditEventSeq) || 0) });
  }
  return { value, changed: JSON.stringify(value) !== JSON.stringify(remote) };
}

export function isSyncedSettingsKey(key: string): boolean {
  // Live exam state (paper, answers, asset ticket) is device-local: it must
  // never upload into the sync document or cross accounts on a shared device.
  if (key.startsWith("osler-exam-")) return false;
  if (key === "support-ticket-receipts" || key.startsWith("support-ticket-receipts::account:")) return false;
  if (key === "osler-notifications-v1" || key === "osler-notifications-meta-v1") return false;
  if (key.startsWith("osler-notifications-v1::account:")) return key === accountScopedKey("osler-notifications-v1");
  if (key.startsWith("osler-notifications-meta-v1::account:")) return key === accountScopedKey("osler-notifications-meta-v1");
  // Account-owned layout/reading history: only the active account's scoped
  // copy syncs, and the legacy unscoped key never crosses accounts.
  if (key === "dashboard-layout-v1" || key === "library-recent-v1") return false;
  if (key.startsWith("dashboard-layout-v1::account:")) return key === accountScopedKey("dashboard-layout-v1");
  if (key.startsWith("library-recent-v1::account:")) return key === accountScopedKey("library-recent-v1");
  return true;
}

/**
 * Settings keys that hold a student's work rather than a device's layout.
 *
 * The settings store mixes both: video speed and finger-drawing are choices
 * about this phone, while epub reading positions, epub highlights, quiz
 * settings and the daily goal are things the student made. The account-switch
 * prompt has to count the second kind, because "keep the cloud copy" wipes the
 * device and a column that says nothing about them invites losing them.
 */
export function isWorkBearingSettingsKey(key: string): boolean {
  return (
    key.startsWith("epub-progress:") ||
    key.startsWith("epub-highlights:") ||
    key === QUIZ_SETTINGS_KEY ||
    key === DAILY_GOAL_SETTINGS_KEY
  );
}

/** Hard limits on imported sync/backup payloads. A single oversized record
 *  can OOM the tab or freeze the main thread during JSON.parse + IndexedDB
 *  write; both caps below are deliberately generous (well above a realistic
 *  full-state export) so legitimate backups pass but adversarial or corrupt
 *  files fail fast with a clear error. */
const IMPORT_MAX_KEYS = 50_000;
const IMPORT_MAX_JSON_BYTES = 100 * 1024 * 1024; // 100 MB decompressed
const IMPORT_MAX_RECORD_BYTES = 4 * 1024 * 1024;  // 4 MB per record
const LOCALSTORAGE_OSLER_PREFIX = "osler-";
const LOCALSTORAGE_PRESERVE = new Set<string>([
  // Local guest display-name mirror — losing it would silently downgrade the
  // user to "no session" on reload. Cloud sync re-derives everything else.
  "osler-local-session",
  // Cloud session mirror — `wipeAllKeepSession` is invoked by the
  // account-switch "keep cloud" path and the danger-zone reset. Without
  // preserving it, a cloud-signed-in user would lose their session on
  // next page load and silently drop to local mode. Cloud sign-out clears
  // this key explicitly via `clearCloudSession()` in cloud.ts.
  "osler-cloud-session-v1",
  // Per-device last-cloud-user marker — see session-context.tsx. Wiping
  // this would re-prompt the conflict dialog for the same user on the
  // same device, which is exactly the regression `wipeAllKeepSession`
  // exists to avoid.
  "osler-last-cloud-user-id",
]);

/** localStorage key holding the bookmark state for library article paths —
 *  `Record<path, { a: addedAt, d?: deletedAt }>` (two-phase LWW set). Each
 *  counter is grow-only, so deletions propagate across sync and a later
 *  re-add (newer `a`) revives the path. Legacy data stored a bare array of
 *  paths (or `path: 1` docs) and migrates lazily on read: `a` starts at 1,
 *  so a legacy entry reads live while any real deletion still out-ranks it. */
// The bookmark set lives in its own module (same behaviour, one file per
// concern); re-exported here so every existing import keeps working.
export { ARTICLE_BOOKMARKS_KEY, articleBookmarks };
export type { BookmarkEntry };
// The watch set lives in its own module (same behaviour, one file per
// concern); re-exported here so every existing import keeps working.
export { VIDEO_WATCH_EVENT, videoWatch };
export type { VideoWatchEntry };

/* ── Video resume positions (synced, newest-wins) ──────────────── *
 *  Stored in the `videoProgress` IndexedDB store as `{ key: videoId,
 *  value: { t: seconds, d?: durationSeconds, updatedAt, deletedAt? } }`.
 *  Finished videos leave a tombstone (`deletedAt`) instead of a deleted
 *  row so the "no resume" state propagates: the cloud merge is per-key
 *  newest-`updatedAt`-wins (see `videoProgress` in the worker's
 *  TIMESTAMP_KIND), and a plain delete would be resurrected by the next
 *  pull from a device that still holds the position. Readers (`get` /
 *  `all`) filter tombstones out. Reads are synchronous off the hydrated
 *  memory cache; callers throttle writes (per-5s ticks + pause /
 *  unmount flushes). */

/** Resume position for one video, in seconds. A `deletedAt` set marks a
 *  tombstone: the video was finished (or rewound to the start) and has
 *  no resume position on any replica holding this record. */
export interface VideoProgressEntry {
  /** Last watched position. */
  t: number;
  /** Media duration when recorded (absent for backends that hide it). */
  d?: number;
  updatedAt: number;
  /** Tombstone — set when the position was cleared (finished / restarted). */
  deletedAt?: number;
}

export const VIDEO_PROGRESS_EVENT = "osler-video-progress-changed";

const VIDEO_PROGRESS_STORE = "videoProgress";

function isLiveVideoProgress(e: VideoProgressEntry | null | undefined): boolean {
  return !!e && e.deletedAt == null;
}

export const videoProgress = {
  /** Last saved position for a video (null when never started, finished,
   *  or cleared — tombstones included). */
  get(id: string): VideoProgressEntry | null {
    const e = getCached<VideoProgressEntry>(VIDEO_PROGRESS_STORE, id);
    return isLiveVideoProgress(e) ? e : null;
  },

  /** Every saved resume position. Powers the dashboard
   *  continue card — finished videos leave tombstones (filtered here),
   *  so the remaining entries are all genuinely resumable. */
  all(): Record<string, VideoProgressEntry> {
    const out: Record<string, VideoProgressEntry> = {};
    for (const [k, v] of memoryCache) {
      if (!k.startsWith(`${VIDEO_PROGRESS_STORE}:`)) continue;
      const e = v as VideoProgressEntry;
      if (e && typeof e === "object" && typeof e.t === "number" && typeof e.updatedAt === "number" && e.deletedAt == null) {
        out[k.replace(`${VIDEO_PROGRESS_STORE}:`, "")] = e;
      }
    }
    return out;
  },

  /** Full raw state (live entries + tombstones) — for sync snapshots,
   *  backups, and exports so clears propagate instead of resurrecting. */
  state(): Record<string, VideoProgressEntry> {
    const out: Record<string, VideoProgressEntry> = {};
    for (const [k, v] of memoryCache) {
      if (!k.startsWith(`${VIDEO_PROGRESS_STORE}:`)) continue;
      const e = v as VideoProgressEntry;
      if (e && typeof e === "object" && typeof e.t === "number" && typeof e.updatedAt === "number") {
        out[k.replace(`${VIDEO_PROGRESS_STORE}:`, "")] = e;
      }
    }
    return out;
  },

  /** Record a position; pass non-positive `t` to drop a stale entry.
   *  Pass `{ silent: true }` for high-frequency ticks — the row is still
   *  persisted locally, but no change event fires so cloud sync isn't
   *  marked dirty (the minute-heartbeat / exit flush notifies instead). */
  async save(id: string, t: number, d?: number, opts?: { silent?: boolean }): Promise<void> {
    if (!isSafeImportKey(id) || !Number.isFinite(t) || t < 0) return;
    if (t <= 0) {
      await videoProgress.clear(id);
      return;
    }
    // `updatedAt` decides which copy wins on every replica (the worker merges
    // this kind newest-wins), so a save that lands in the same millisecond as
    // the clear it should outrank has to step past it.
    const cur = getCached<VideoProgressEntry>(VIDEO_PROGRESS_STORE, id);
    const entry: VideoProgressEntry = {
      t: Math.floor(t),
      ...(Number.isFinite(d) && (d as number) > 0 ? { d: Math.floor(d as number) } : {}),
      updatedAt: Math.max(Date.now(), (cur?.updatedAt ?? 0) + 1),
    };
    // Deliberately optimistic, unlike the settings saves: this runs on a
    // playing video every few seconds, and waiting for the write would put
    // IndexedDB latency in the scroll path. A lost write costs a resume
    // position, and nothing on screen claims the position was saved.
    setCached(VIDEO_PROGRESS_STORE, id, entry);
    await idbPut(VIDEO_PROGRESS_STORE, id, entry).catch(console.warn);
    if (!opts?.silent) dispatchChange(VIDEO_PROGRESS_EVENT);
  },

  /** Drop the saved position (video finished or restarted). Writes a
   *  tombstone instead of deleting so the clear wins on every replica
   *  holding an older live position (newest-`updatedAt`-wins). */
  async clear(id: string): Promise<void> {
    if (!isSafeImportKey(id)) return;
    const cur = getCached<VideoProgressEntry>(VIDEO_PROGRESS_STORE, id);
    if (!cur) return;
    if (cur.deletedAt != null) return;
    // Same rule as save(): a clear in the same millisecond as the position it
    // clears still has to win, here and on every other replica.
    const now = Math.max(Date.now(), (cur.updatedAt ?? 0) + 1);
    const tombstone: VideoProgressEntry = { t: 0, updatedAt: now, deletedAt: now };
    setCached(VIDEO_PROGRESS_STORE, id, tombstone);
    await idbPut(VIDEO_PROGRESS_STORE, id, tombstone).catch(console.warn);
    dispatchChange(VIDEO_PROGRESS_EVENT);
  },

  /** Newest-`updatedAt`-wins merge of a remote progress doc into the local
   *  state (used by cloud pulls and P2P/file imports). Tombstones are
   *  carried like live entries so a finish on one device clears the
   *  position everywhere; ties go to the incoming record so replicas
   *  converge on the same value. */
  async merge(state: Record<string, VideoProgressEntry>): Promise<boolean> {
    const changed: Array<{ key: string; value: VideoProgressEntry }> = [];
    for (const [id, inc] of Object.entries(state)) {
      if (typeof id !== "string" || !isSafeImportKey(id) || !inc || typeof inc !== "object") continue;
      if (typeof inc.t !== "number" || typeof inc.updatedAt !== "number") continue;
      const cur = getCached<VideoProgressEntry>(VIDEO_PROGRESS_STORE, id);
      if (!cur || (inc.updatedAt ?? 0) >= (cur.updatedAt ?? 0)) {
        if (JSON.stringify(cur) !== JSON.stringify(inc)) {
          changed.push({ key: id, value: inc });
        }
      }
    }
    if (changed.length) {
      for (const e of changed) setCached(VIDEO_PROGRESS_STORE, e.key, e.value);
      await idbPutBatch(VIDEO_PROGRESS_STORE, changed).catch(console.warn);
      dispatchChange(VIDEO_PROGRESS_EVENT);
    }
    return changed.length > 0;
  },
};

/* ── Study tracker (boards + items as per-record sync) ──────────────── */

const TRACKER_STORE = "trackerRecords";
const TRACKER_EVENT = "osler-tracker-changed";

/** Records created/changed locally since the last successful push: record id
 *  → the record's `updatedAt` at the moment it enters the set. The sync loop
 *  exports these records (and only these) when the tracker kind already has a
 *  server baseline, and `clearDirty` afterwards drops exactly the entries it
 *  pushed — a record re-edited mid-upload re-enters with a newer timestamp. */
const trackerDirty = new Map<string, number>();

/** Step a locally mutated record past the version it replaces (see
 *  stampPast). The store mutators stamp plain `Date.now()`, so a board or
 *  card stamped by a faster clock outranked its own edit or deletion from
 *  a slower clock — the edit reverted and the deletion resurrected on the
 *  next pull. `put`/`putMany` are the only local write path (remote
 *  records arrive through `merge`, which ranks them instead), so the rule
 *  lives here once rather than at every mutator. A brand-new record has
 *  nothing to outrank and keeps its creation stamp; a tombstone's
 *  `deletedAt` steps with `updatedAt` so the two never disagree. */
function stepTrackerRecord(record: TrackerRecord): TrackerRecord {
  const existing = getCached<TrackerRecord>(TRACKER_STORE, record.id);
  if (!existing || record.updatedAt > existing.updatedAt) return record;
  const at = stampPast(existing.updatedAt);
  return {
    ...record,
    updatedAt: at,
    ...(record.deletedAt != null && record.deletedAt <= existing.updatedAt
      ? { deletedAt: at }
      : {}),
  } as TrackerRecord;
}

export const tracker = {
  /** One record (live or tombstone), or null. */
  record(id: string): TrackerRecord | null {
    const r = getCached<TrackerRecord>(TRACKER_STORE, id);
    return r && typeof r === "object" && r.updatedAt ? r : null;
  },

  /** All normalized records (live + tombstones) for sync/export. */
  records(): Record<string, TrackerRecord> {
    const out: Record<string, TrackerRecord> = {};
    for (const [k, v] of memoryCache) {
      if (!k.startsWith(`${TRACKER_STORE}:`)) continue;
      const id = k.replace(`${TRACKER_STORE}:`, "");
      const r = v as TrackerRecord;
      if (r && typeof r === "object" && typeof r.updatedAt === "number" && r.updatedAt > 0) out[id] = r;
    }
    return out;
  },

  /** Persist one record + mark it dirty for the next tracker push. */
  async put(record: TrackerRecord): Promise<void> {
    if (!record || typeof record.id !== "string" || !record.updatedAt) return;
    const stepped = stepTrackerRecord(record);
    setCached(TRACKER_STORE, stepped.id, stepped);
    trackerDirty.set(stepped.id, stepped.updatedAt);
    await idbPut(TRACKER_STORE, stepped.id, stepped).catch(console.warn);
    dispatchChange(TRACKER_EVENT);
  },

  /** Persist a batch (board import / move-to-board) with one event. Each
   *  record steps past its own stored version, not one shared stamp. */
  async putMany(records: TrackerRecord[]): Promise<void> {
    const entries = records.filter((r) => r && typeof r.id === "string" && r.updatedAt);
    if (!entries.length) return;
    const stepped: TrackerRecord[] = [];
    for (const r of entries) {
      // Cache as we go so a repeated id in one batch steps past the
      // copy this same batch just wrote.
      const next = stepTrackerRecord(r);
      stepped.push(next);
      setCached(TRACKER_STORE, next.id, next);
      trackerDirty.set(next.id, next.updatedAt);
    }
    await idbPutBatch(TRACKER_STORE, stepped.map((r) => ({ key: r.id, value: r }))).catch(console.warn);
    dispatchChange(TRACKER_EVENT);
  },

  /** Uninstall purge: tombstone every live record so the deletion
   *  syncs and boards do not resurrect on re-enable. */
  async purgeAll(): Promise<void> {
    const at = Date.now();
    const live = Object.values(this.records()).filter((r) => !r.deletedAt);
    await this.putMany(live.map((r) => ({ ...r, deletedAt: at, updatedAt: Math.max(at, r.updatedAt + 1) })));
  },

  subscribe(cb: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    const handler = () => cb();
    window.addEventListener(TRACKER_EVENT, handler);
    return () => window.removeEventListener(TRACKER_EVENT, handler);
  },

  /** Snapshot of locally-dirtied records for a push: `{ id: updatedAtAtTake }`.
   *  Records that vanished locally are dropped from the queue. */
  takeDirty(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const id of trackerDirty.keys()) {
      const r = this.record(id);
      if (r) out[id] = r.updatedAt;
      else trackerDirty.delete(id);
    }
    return out;
  },

  /** Clear the taken entries unless the record re-dirtied since: a newer
   *  `trackerDirty` timestamp than the taken one leaves it queued for the
   *  next push (the pushed copy was already stale when it left). */
  clearDirty(taken: Record<string, number | undefined>): void {
    for (const id of Object.keys(taken)) {
      if (trackerDirty.get(id) === taken[id] || this.record(id) == null) {
        trackerDirty.delete(id);
      }
    }
  },

  /** Newest-`updatedAt`-wins merge of a remote/state doc into the local
   *  records (cloud pull, P2P/file import). Tombstones are carried so a
   *  deletion on one device propagates everywhere; ties go to the incoming
   *  record so replicas converge. Records that came from the REMOTE are not
   *  marked dirty — they are already synchronized. Malformed records are
   *  normalized or dropped, never internalized raw. */
  async merge(state: Record<string, unknown>): Promise<boolean> {
    const changed: Array<{ key: string; value: TrackerRecord }> = [];
    for (const [id, inc] of Object.entries(state)) {
      if (typeof id !== "string" || !isSafeImportKey(id) || !inc || typeof inc !== "object") continue;
      const incoming = normalizeRecord(inc);
      // The outer key is addressed by the record's own id — a payload that
      // ships one under a different key cannot silently address another row.
      if (!incoming || incoming.id !== id) continue;
      const cur = this.record(incoming.id);
      if (!cur || (incoming.updatedAt ?? 0) >= (cur.updatedAt ?? 0)) {
        if (JSON.stringify(cur) !== JSON.stringify(incoming)) changed.push({ key: incoming.id, value: incoming });
      }
    }
    if (changed.length) {
      for (const e of changed) setCached(TRACKER_STORE, e.key, e.value);
      await idbPutBatch(TRACKER_STORE, changed.map((e) => ({ key: e.key, value: e.value }))).catch(console.warn);
      dispatchChange(TRACKER_EVENT);
    }
    return changed.length > 0;
  },

  /** Records read back normally never include tombstones; sync/backups do. */
  liveRecords(idPrefix?: "bd-" | "it-"): TrackerRecord[] {
    const out: TrackerRecord[] = [];
    for (const r of Object.values(this.records())) {
      if (r.deletedAt != null) continue;
      if (idPrefix && !r.id.startsWith(idPrefix)) continue;
      out.push(r);
    }
    return out;
  },
};

/** Every content kind synced to the cloud, mirroring the worker's SYNC_KINDS.
 *  The GET response also carries a `quota` field, which callers must skip when
 *  iterating kinds. Qbank highlights + written drafts are session-bound — they
 *  ride inside the synced `sessions` records instead of per-kind docs. */
export const SYNC_KINDS = [
  "qbank",
  "flashcards",
  "sessions",
  "notes",
  "articleHighlights",
  "bookmarks",
  "videos",
  "videoProgress",
  "achievements",
  "settings",
  "tracker",
  "annotations",
] as const;

export type SyncKind = (typeof SYNC_KINDS)[number];

/* ── IndexedDB helpers ──────────────────────────────────────────────── */

/** Rough JSON-size estimate of an arbitrary value (strings, arrays, plain
 *  objects, primitives). Used to enforce import caps before touching IDB —
 *  not a byte-perfect measurement, but it's O(n) and bounds the same
 *  attack the caps are designed to defeat. */
function byteSizeOf(value: unknown, seen: WeakSet<object> = new WeakSet()): number {
  if (value === null || value === undefined) return 4;
  const t = typeof value;
  if (t === "string") return (value as string).length * 2;
  if (t === "number" || t === "boolean") return 8;
  if (t !== "object") return 8;
  const obj = value as object;
  if (seen.has(obj)) return 0;
  seen.add(obj);
  if (Array.isArray(obj)) {
    let n = 8;
    for (const item of obj) n += byteSizeOf(item, seen);
    return n;
  }
  let n = 16;
  for (const [k, v] of Object.entries(obj)) {
    n += k.length * 2 + byteSizeOf(v, seen);
  }
  return n;
}

/** Wipe every Osler IndexedDB store at once. Used by the danger-zone "reset
 *  all local data" button. The whole IDBDatabase is deleted and re-opened
 *  with the original schema so on-disk storage is reclaimed (a clear() per
 *  store would leave tombstones behind). */
async function deleteEntireDatabase(): Promise<void> {
  if (typeof window === "undefined") return;
  // Reset in-memory caches FIRST, not only after the delete: stores
  // with a generation guard (annotations) abort in-flight loads and
  // writes the moment the wipe starts, instead of landing pre-wipe
  // records in the fresh database while deletion is in flight. The
  // reset after the delete below still runs for anything that
  // repopulated meanwhile.
  localCacheRegistry.resetAll();
  // Clear the delta baselines explicitly first: if another tab blocks
  // the database deletion below, a surviving baseline would describe
  // records this wipe removed, and only the ghost guards would stand
  // between it and a delta that skips them.
  await clearAllBaselines();
  resetIdbConnection();
  // Plugin-local databases (calculator firmware, Upsilon simulator,
  // My Content library) live outside the main DB and never sync; a
  // full local reset deletes them too. A blocked or failed delete is
  // reported, never silently resolved: claiming a wipe while another
  // tab still holds the data is how "deleted" content resurrects.
  const deleteDb = (name: string) => new Promise<boolean>((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve(true);
    req.onerror = () => resolve(false);
    req.onblocked = () => resolve(false);
  });
  const failed: string[] = [];
  for (const name of [
    "osler-upsilon-simulator",
    "osler-calculator-firmware",
    "osler-my-content",
    DB_NAME,
  ]) {
    if (!(await deleteDb(name))) failed.push(name);
  }
  // Wipe every in-memory cache entry so a re-opening session starts clean.
  resetMemoryCache();
  trackerDirty.clear();
  if (failed.length) {
    throw new Error(
      `Could not delete local database(s): ${failed.join(", ")}. `
      + "Close other Osler tabs and try again.",
    );
  }
  // One call, not a list: every store registers its own reset, so a store
  // added later cannot be forgotten the way folders and flashcard settings were.
  localCacheRegistry.resetAll();
}

/** Raw copy of local data taken by `storage.snapshotLocal()`. */
export interface LocalBackup {
  stores: Record<string, unknown[]>;
  ls: Record<string, string>;
}

function notifyAllStoresChanged(): void {
  dispatchChange("osler-hydrated");
  dispatchChange("osler-progress-changed");
  dispatchChange("osler-sessions-changed");
  dispatchChange("osler-flashcard-changed");
  dispatchChange("osler-notes-changed");
  dispatchChange("osler-article-highlights-changed");
  dispatchChange("osler-achievements-changed");
  dispatchChange("osler-settings-changed");
  dispatchChange(VIDEO_WATCH_EVENT);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("osler-bookmarks-changed"));
  }
}

/** Roll a pack's question records up into its progress summary. Single
 *  definition for the per-uid, batched and all-packs forms so the counted
 *  fields cannot drift apart — an empty set yields an explicit zeroed summary
 *  with a null lastAttempt, and `Math.max()` is never called on an empty list. */
function summarizeProgress(uid: string, records: QuestionRecord[]): PackProgress {
  let correct = 0;
  let flagged = 0;
  let lastAttempt: number | null = null;
  for (const r of records) {
    if (r.correct) correct++;
    if (r.flagged) flagged++;
    if (lastAttempt === null || r.timestamp > lastAttempt) lastAttempt = r.timestamp;
  }
  return {
    uid,
    attempted: records.length,
    correct,
    wrong: records.length - correct,
    flagged,
    lastAttempt,
  };
}

/* ── Merge helpers (shared by cloud snapshot merge) ─────────────────── */

function sessionVersion(s: SavedSession): number {
  const base = (s?.completedAt ?? s?.startedAt ?? 0) as number;
  const edited = typeof s?.updatedAt === "number" && Number.isFinite(s.updatedAt) ? s.updatedAt : 0;
  return Math.max(base, edited);
}

function itemVersion(item: any): number {
  const raw = item?.createdAt ?? item?.updatedAt;
  const n = typeof raw === "number" ? raw : Date.parse(String(raw ?? ""));
  return Number.isFinite(n) ? n : 0;
}

/** Stamp for a mutation that must outrank the record version it replaces.
 *  Merges rank records by their wall-clock stamps, so a plain `Date.now()`
 *  loses whenever this device's clock is behind the one that stamped the
 *  record being deleted, edited or revived — or both land in the same
 *  millisecond: the deletion resurrects and the edit reverts on the next
 *  pull. Stepping past the replaced version is the rule bookmarks,
 *  video-watch/progress and sessions already apply to their counters;
 *  notes, highlights, folders, qbank progress, flashcard reviews and
 *  tracker records use it through here. A missing or non-finite version
 *  (a brand-new record) stamps plain now. */
function stampPast(version: number | undefined | null): number {
  const v = typeof version === "number" && Number.isFinite(version) ? version : 0;
  return Math.max(Date.now(), v + 1);
}

/** Union of two item lists by id — later version wins, ties go to incoming.
 *  Monotonic (only adds/replaces), so it converges across devices. */
function mergeItemArraysById<T>(current: T[], incoming: T[], version: (item: T) => number): T[] {
  const byId = new Map<string, T>();
  for (const item of current) if (item && typeof item === "object" && "id" in item) byId.set((item as any).id, item);
  for (const item of incoming) {
    if (!item || typeof item !== "object" || !("id" in item)) continue;
    const existing = byId.get((item as any).id);
    if (!existing) byId.set((item as any).id, item);
    else if (version(item) > version(existing)) byId.set((item as any).id, item);
    // Tie goes to incoming only when it actually differs: a pull hands back
    // fresh objects for highlights already held verbatim, and replacing
    // them made every article look changed and rewrote it (round 10).
    else if (version(item) === version(existing) && JSON.stringify(item) !== JSON.stringify(existing)) byId.set((item as any).id, item);
  }
  return Array.from(byId.values());
}

/* ── Highlight tombstones (sync deletions) ──────────────────────────── */
/* A deletion is recorded as `{ id, deletedAt, updatedAt }` so the union
 * merges (here and in the worker's sync-docs) rank it above the older live
 * item — otherwise a deleted highlight is resurrected by the next pull.
 * Tombstones must SURVIVE into exports/snapshots; only readers filter them. */

/** Retention window; must stay in sync with TOMBSTONE_TTL_MS in the worker's
 *  sync-docs.ts (pruning is deterministic per replica, so they converge). */
const HIGHLIGHT_TOMBSTONE_TTL_MS = 90 * 86_400_000;

function isLiveHighlight(h: HighlightItem | undefined | null): boolean {
  return !!h && h.deletedAt == null;
}

/** Replacement record for a deleted highlight — content dropped on purpose
 *  (readers filter tombstones out, so color/text are never observed). The
 *  stamp steps past the live item's version (its `createdAt`): a highlight
 *  marked on a faster clock otherwise outranks its own deletion and the
 *  next pull resurrects it. */
function tombstoneHighlight(existing: HighlightItem): HighlightItem {
  const now = stampPast(itemVersion(existing));
  return { id: existing.id, deletedAt: now, updatedAt: now } as HighlightItem;
}

/** Drops tombstones past the retention window (deterministic by deletedAt). */
function pruneHighlightTombstones(list: HighlightItem[]): HighlightItem[] {
  const cutoff = Date.now() - HIGHLIGHT_TOMBSTONE_TTL_MS;
  return list.filter((h) => isLiveHighlight(h) || (h.deletedAt ?? 0) > cutoff);
}

/* ── Types ──────────────────────────────────────────────────────────── */

export interface QuestionRecord {
  uid: string;
  qid: string;
  /** The cohort/semester scope this answer was given in. The same pack
   *  uid can be published in two cohorts (or two semesters) with
   *  different questions, so progress keyed by uid alone merged the two
   *  cohorts' results into one record. Absent on records written before
   *  scoping; those are adopted into the primary cohort on first
   *  membership read (`adoptLegacyProgress`). */
  cohortId?: string;
  semesterId?: string | null;
  engine: EngineType;
  selected?: number;
  correct: boolean;
  flagged: boolean;
  timestamp: number;
  /** Tombstone from a progress reset — union merges rank by `timestamp`, so a
   *  reset out-ranks the older live record on every replica. Readers filter. */
  deletedAt?: number;
  /**
   * Soft-dismissed flag — set to true when a question was answered correctly
   * during a "remove on correct" review session. Records are never deleted,
   * only marked dismissed, so the Tracker can reveal them again via a
   * "show dismissed" toggle.
   */
  dismissed?: boolean;
  /**
   * Total number of times this question was answered (on this device).
   * Accumulated in `recordAnswer`; max-merged across devices on sync.
   */
  attempts?: number;
  /** Total number of times this question was answered correctly. */
  correctCount?: number;
  /**
   * Whether the very first answer was correct. Frozen on the first answer,
   * never overwritten — this is the single source for "first-try accuracy".
   */
  firstAttemptCorrect?: boolean;
  /** Timestamp of the very first answer (used to reconcile across devices). */
  firstAttemptAt?: number;
  /** Duration (ms) of the most recent answer, pause-adjusted. */
  timeMs?: number;
  /** Rolling average duration (ms) across attempts on this device. */
  avgTimeMs?: number;
  /** Topic tags denormalized onto the record at first answer. */
  tags?: string[];
  /** Difficulty denormalized onto the record at first answer. */
  difficulty?: string;
  /**
   * Content-version stamp observed when this question was last answered.
   * Compared with the version on a server-side edit event to decide whether
   * the student saw the question before or after a fix, without wall-clock
   * skew. Legacy records without it fall back to their answer timestamp.
   */
  answeredVersion?: string;
  /**
   * Timestamp of the FIRST time this question was flagged — lifetime
   * fact, never cleared by a later unflag. Backs the "accumulate"
   * progress resolution, where a historical flag keeps the question
   * eligible for flagged retakes even after being unflagged.
   */
  everFlagged?: number;
}

export interface PackProgress {
  uid: string;
  attempted: number;
  correct: number;
  wrong: number;
  flagged: number;
  lastAttempt: number | null;
}

export interface HighlightItem {
  id: string;
  color: string;
  text: string;
  /** Region the highlight was recorded against — QBank scopes per
   *  stem / choice-N / explanation; library highlights use "body". */
  target?: string;
  ranges?: { start: number; end: number }[];
  createdAt?: string;
  /** Tombstone (sync) fields: a deletion is stored as `{ id, deletedAt,
   *  updatedAt }` — content dropped — so the deletion out-ranks the older
   *  live item during union merges on every replica. Tombstones are
   *  invisible to readers (filtered by isLiveHighlight) and pruned past a
   *  retention window. */
  deletedAt?: number;
  updatedAt?: number;
}

export interface WrittenEvaluation {
  score: number | null;
  passed: boolean;
  /**
   * The letter for the score, derived in the app (grading.ts: writtenGrade)
   * rather than asked of the model, so the two can never contradict.
   */
  grade?: string | null;
  /**
   * One decision per rubric criterion, indexed by the question's own rubric
   * order. Fast grading returns these instead of prose; full grading may too.
   */
  rubric?: { index: number; met: boolean }[] | null;
  /**
   * Prose. Fast mode omits all three - it is most of the model's output - so
   * every reader has to treat them as absent rather than empty. Full mode is a
   * superset: same shape, with these filled in.
   */
  strengths?: string[];
  gaps?: string[];
  feedback?: string;
  source: string;
  manualVerdict?: "pass" | "fail" | null;
}

export interface WrittenDraft {
  text: string;
  rubricChecked: boolean[];
  submitted: boolean;
  evaluation?: WrittenEvaluation | null;
  childAnswers?: string[];
  childEvaluations?: (WrittenEvaluation | null)[];
  /** Legacy fields from the retired per-pack drafts store. Session-bound
   *  drafts live only inside the session record now; readers ignore them. */
  updatedAt?: number;
  deletedAt?: number;
}

export interface SavedSession {
  id: string;
  /** Tombstone from sessions.delete — carried so the deletion survives the
   *  per-key union merge (ranked via completedAt). */
  deletedAt?: number;
  packUid: string;
  packTitle: string;
  /** Declared pack language (content direction + PDF export language). */
  packLang?: string;
  engine: EngineType;
  mode: "tutor" | "timed";
  totalQuestions: number;
  answeredCount: number;
  correctCount: number;
  incorrectCount: number;
  flaggedCount: number;
  startedAt: number;
  completedAt?: number;
  /** Last local edit stamp, bumped by `sessions.save` when the record's
   *  content changes after completion (a verdict landing, a rating, a
   *  highlight). `completedAt` cannot carry that: analytics date the
   *  session by it. The worker merge ranks by `completedAt` and accepts
   *  an equal-`completedAt` content change; this stamp is what lets
   *  another device's pull rank the edit above the copy it replaced
   *  instead of rejecting it as the same version. Absent on records
   *  written before the stamp existed. */
  updatedAt?: number;
  answers: Record<number, number>;
  /** Selected index sets for multi-select questions. */
  multiAnswers?: Record<number, number[]>;
  revealed: Record<number, boolean>;
  flagged: Record<number, boolean>;
  current: number;
  examTimeRemaining: number;
  /** Accumulated pause time (ms) — excluded from every reported duration. */
  pausedMs?: number;
  /** Absolute wall-clock expiry (ms) for timed exams, pause-adjusted, so a resumed session keeps its remaining time. */
  timeEndsAt?: number;
  writtenDrafts?: Record<string, WrittenDraft>;
  rubricState?: Record<string, boolean[]>;
  ratings?: Record<string, "easy" | "hard" | "unknown">;
  /**
   * Per-question duration map (question id → pause-adjusted ms) captured
   * during the live session, so a replayed/completed session can surface
   * pacing without relying on the progress records.
   */
  questionTimes?: Record<string, number>;
  /**
   * Ordered list of {id, sourceUid} pairs parallel to the session's
   * questions array — lets a saved session be reopened in review mode
   * without needing to keep the full SessionQuestion[] in storage.
   * Optional for backward compat with sessions saved before this field
   * existed.
   */
  questionRefs?: Array<{ id: string; sourceUid: string }>;
  /** Snapshot of D1 bank questions (no pack file exists to rebuild from),
   *  verdict included so review can show it; retakes re-strip the key. */
  bankQuestions?: PoolQuestion[];
  /** All pack uids included in this session (deduped). */
  sources?: string[];
  /** Tag filters that were active when the session was built. */
  tagsFilter?: string[];
  /** Progress filters that were active when the session was built. */
  onlyMode?: "all" | "wrong" | "flagged" | "new" | "new+flagged" | "wrong+flagged" | "new+wrong" | "new+wrong+flagged";
  /** Progress resolution the session was built with (auto-block runs replay it). */
  progressResolution?: ProgressResolution;
  /** Session-bound highlights captured per question index. */
  highlights?: Record<number, HighlightItem[]>;
}

/* ── Progress (question-level) ──────────────────────────────────────── */

/** Earliest non-zero timestamp — growth-only facts (ever-flagged) converge
 *  to the flag's birth time no matter which device stamped first. */
function firstMatching(a?: number, b?: number): number | undefined {
  if (a && b) return Math.min(a, b);
  return a ?? b;
}

/** Progress sources that are not cohort content and must never split
 *  by scope. My Content is the student's own local library, shared on
 *  the device across cohorts and semesters: the same questions in
 *  semester 9 and semester 10 are the same questions, so scoping their
 *  records made attempts/flags/due-review vanish on a semester switch
 *  and fork into a second record on the next answer. */
export const UNSCOPED_PROGRESS_UIDS = new Set(["osler.my-content"]);

/** The storage key for a progress record in a scope. Scoped keys carry
 *  the cohort/semester so the same pack in two scopes is two records —
 *  locally, in the sync document, and on every device that merges it.
 *  Unscoped (no scope known: a single-cohort instance before any switch)
 *  keeps the legacy `uid:qid` shape byte for byte. */
export function progressKey(uid: string, qid: string, scope: PageScope | null): string {
  if (!scope || UNSCOPED_PROGRESS_UIDS.has(uid)) return `${uid}:${qid}`;
  return `scope:${scope.cohortId}|${scope.semesterId ?? "-"}|${uid}:${qid}`;
}

/** Does a record belong to the scope being read? No scope named = the
 *  pre-switch single-scope shape, where every record is this reader's.
 *  A legacy unscoped record counts until adoption stamps it (see
 *  `adoptLegacyProgress`); a scoped record counts only in its scope.
 *  Unscoped sources (My Content) belong to every scope, including
 *  records an older build wrote under a cohort scope. */
export function progressInScope(record: QuestionRecord, scope: PageScope | null): boolean {
  if (!scope || UNSCOPED_PROGRESS_UIDS.has(record.uid)) return true;
  if (!record.cohortId) return true;
  return record.cohortId === scope.cohortId && (record.semesterId ?? null) === (scope.semesterId ?? null);
}

/** Records visible in the current scope, one per question: when a
 *  scoped record and its legacy unscoped ancestor both exist, the
 *  scoped one is the record and the ancestor is history already carried
 *  into it — counting both would double the question. For unscoped
 *  sources the unscoped record is the record; scoped copies an older
 *  build wrote are its ancestors, and with no unscoped copy the
 *  newest scoped copy stands in until the next answer migrates it. */
export function scopedProgressRecords(records: QuestionRecord[], scope: PageScope | null): QuestionRecord[] {
  const visible = records.filter((r) => progressInScope(r, scope));
  const unscopedWinners = new Map<string, QuestionRecord>();
  for (const record of visible) {
    if (!UNSCOPED_PROGRESS_UIDS.has(record.uid)) continue;
    const key = `${record.uid}:${record.qid}`;
    const current = unscopedWinners.get(key);
    if (!current
      || (!record.cohortId && !!current.cohortId)
      || (!!record.cohortId === !!current.cohortId
        && (record.timestamp ?? 0) > (current.timestamp ?? 0))) {
      unscopedWinners.set(key, record);
    }
  }
  const deduped = visible.filter((r) => !UNSCOPED_PROGRESS_UIDS.has(r.uid)
    || unscopedWinners.get(`${r.uid}:${r.qid}`) === r);
  if (!scope) return deduped;
  const scopedKeys = new Set(
    deduped.filter((r) => r.cohortId && !UNSCOPED_PROGRESS_UIDS.has(r.uid))
      .map((r) => `${r.uid}:${r.qid}`),
  );
  return deduped.filter((r) => r.cohortId || !scopedKeys.has(`${r.uid}:${r.qid}`));
}

/**
 * Combine a newer (higher-timestamp) incoming record with the local one
 * without letting either device clobber the other's accumulated counters.
 * The incoming record wins on the stateful fields (correct/selected/times),
 * while attempts/correctCount take the max, first-attempt facts come from
 * whichever record holds the earliest first attempt, and sticky flags
 * (flagged/dismissed) are OR-merged.
 */
function mergeQuestionRecord(
  local: QuestionRecord | null | undefined,
  incoming: QuestionRecord
): QuestionRecord {
  if (!local) return incoming;
  const incomingFirst = incoming.firstAttemptAt ?? Number.POSITIVE_INFINITY;
  const localFirst = local.firstAttemptAt ?? Number.POSITIVE_INFINITY;
  const firstFromIncoming = incomingFirst < localFirst;
  return {
    ...incoming,
    attempts: Math.max(local.attempts ?? 0, incoming.attempts ?? 0),
    correctCount: Math.max(local.correctCount ?? 0, incoming.correctCount ?? 0),
    firstAttemptCorrect: firstFromIncoming
      ? incoming.firstAttemptCorrect ?? local.firstAttemptCorrect
      : local.firstAttemptCorrect ?? incoming.firstAttemptCorrect,
    firstAttemptAt: firstFromIncoming
      ? incoming.firstAttemptAt ?? local.firstAttemptAt
      : local.firstAttemptAt ?? incoming.firstAttemptAt,
    timeMs: incoming.timeMs ?? local.timeMs,
    avgTimeMs: incoming.avgTimeMs ?? local.avgTimeMs,
    tags: incoming.tags ?? local.tags,
    difficulty: incoming.difficulty ?? local.difficulty,
    // Callers invoke this only when incoming.timestamp is newer,
    // so incoming owns the current answer and its version stamp with it.
    answeredVersion: incoming.answeredVersion ?? local.answeredVersion,
    flagged: local.flagged || incoming.flagged,
    everFlagged: firstMatching(local.everFlagged, incoming.everFlagged),
    dismissed: incoming.dismissed ?? local.dismissed,
  };
}

/**
 * Await a batch of tombstone writes and surface a refusal.
 *
 * Destructive actions report "cleared" to the user, so a swallowed write would
 * empty the screen now and put the data back on the next reload. The cache
 * already holds the tombstones when this rejects, so it rehydrates from
 * IndexedDB before throwing: the screen then shows what is actually stored.
 */
async function persistTombstones(writes: Promise<unknown>[]): Promise<void> {
  try {
    await Promise.all(writes);
  } catch (error) {
    await storage.ensureCacheHydrated().catch(() => {});
    throw error;
  }
}

/** The record a read/write for (uid, qid) in this scope builds on: the
 *  scoped record, else its legacy unscoped ancestor. For unscoped
 *  sources, the unscoped record, else the newest scoped copy an older
 *  build wrote — so its counters migrate into the unscoped record on
 *  the next answer/flag instead of restarting from zero. */
function existingProgressRecord(
  uid: string, qid: string, scope: PageScope | null,
): QuestionRecord | null {
  const direct = getCached<QuestionRecord>("progress", progressKey(uid, qid, scope))
    ?? (scope ? getCached<QuestionRecord>("progress", `${uid}:${qid}`) : null);
  if (direct || !UNSCOPED_PROGRESS_UIDS.has(uid)) return direct;
  let newest: QuestionRecord | null = null;
  for (const [k, v] of memoryCache) {
    if (!k.startsWith("progress:scope:")) continue;
    const record = v as QuestionRecord;
    if (record?.uid !== uid || record?.qid !== qid || record.deletedAt) continue;
    if (!newest || (record.timestamp ?? 0) > (newest.timestamp ?? 0)) newest = record;
  }
  return newest;
}

export const storage = {
  recordAnswer(
    uid: string,
    qid: string,
    engine: EngineType,
    options: {
      selected?: number;
      correct: boolean;
      flagged?: boolean;
      dismissed?: boolean;
      /** Duration of this answer in ms (pause-adjusted). */
      timeMs?: number;
      /** Topic tags to denormalize onto the record on its first answer. */
      tags?: string[];
      difficulty?: string;
      /** Content-version stamp at answer time (see QuestionRecord.answeredVersion). */
      answeredVersion?: string;
    }
  ) {
    const { selected, correct, flagged = false, dismissed, timeMs, tags, difficulty, answeredVersion } = options;
    const scope = pageScope();
    const key = progressKey(uid, qid, scope);
    // Preserve existing dismissed flag if caller doesn't explicitly pass one
    // (so a wrong answer during a "remove on correct" review doesn't accidentally
    // re-show a previously dismissed question).
    // A legacy unscoped record is this scope's history until adoption
    // stamps it; carry its counters into the scoped record.
    const existing = existingProgressRecord(uid, qid, scope);
    const finalDismissed = dismissed ?? existing?.dismissed ?? false;

    const prevAttempts = existing?.attempts ?? 0;
    const attempts = prevAttempts + 1;
    const correctCount = (existing?.correctCount ?? 0) + (correct ? 1 : 0);
    const isFirst = prevAttempts === 0;
    const avgTimeMs =
      timeMs != null
        ? Math.round(((existing?.avgTimeMs ?? 0) * prevAttempts + timeMs) / attempts)
        : existing?.avgTimeMs;

    const record: QuestionRecord = {
      uid,
      qid,
      ...(scope && !UNSCOPED_PROGRESS_UIDS.has(uid)
        ? { cohortId: scope.cohortId, semesterId: scope.semesterId } : {}),
      engine,
      selected,
      correct,
      flagged,
      // When the caller re-flags mid-answer, stamp the flag's birth time once;
      // an unflagged answer leaves any prior lifetime flag untouched.
      everFlagged: flagged ? existing?.everFlagged ?? Date.now() : existing?.everFlagged,
      dismissed: finalDismissed,
      // Step past the record this answer replaces (see stampPast): merges
      // rank by `timestamp`, so a plain now loses to a future-stamped
      // answer — or reset tombstone — from a faster clock.
      timestamp: stampPast(existing?.timestamp),
      attempts,
      correctCount,
      firstAttemptCorrect: isFirst ? correct : existing?.firstAttemptCorrect,
      firstAttemptAt: existing?.firstAttemptAt ?? Date.now(),
      timeMs,
      avgTimeMs,
      tags: existing?.tags ?? tags,
      difficulty: existing?.difficulty ?? difficulty,
      answeredVersion,
    };
    setCached("progress", key, record);
    idbPut("progress", key, record).catch(console.warn);
    dispatchChange("osler-progress-changed");
  },

  setFlagged(
    uid: string,
    qid: string,
    engine: EngineType,
    flagged: boolean,
    metadata: { tags?: string[]; difficulty?: string } = {},
  ) {
    const scope = pageScope();
    const key = progressKey(uid, qid, scope);
    const existing = existingProgressRecord(uid, qid, scope);
    const record: QuestionRecord = {
      uid,
      qid,
      ...(scope && !UNSCOPED_PROGRESS_UIDS.has(uid)
        ? { cohortId: scope.cohortId, semesterId: scope.semesterId } : {}),
      engine,
      selected: existing?.selected,
      correct: existing?.correct ?? false,
      flagged,
      // Lifetime birth-time of the flag: stamped once at the first flag and
      // preserved on unflag so accumulate-mode retakes can still see it.
      everFlagged: flagged ? existing?.everFlagged ?? Date.now() : existing?.everFlagged,
      dismissed: existing?.dismissed ?? false,
      // Step past the replaced record (see stampPast), or an unflag from
      // a slower clock loses the merge and the flag comes back.
      timestamp: stampPast(existing?.timestamp),
      attempts: existing?.attempts ?? 0,
      correctCount: existing?.correctCount ?? 0,
      firstAttemptCorrect: existing?.firstAttemptCorrect,
      firstAttemptAt: existing?.firstAttemptAt,
      timeMs: existing?.timeMs,
      avgTimeMs: existing?.avgTimeMs,
      tags: existing?.tags ?? metadata.tags,
      difficulty: existing?.difficulty ?? metadata.difficulty,
      answeredVersion: existing?.answeredVersion,
    };
    setCached("progress", key, record);
    idbPut("progress", key, record).catch(console.warn);
    dispatchChange("osler-progress-changed");
  },

  getRecord(uid: string, qid: string): QuestionRecord | null {
    const scope = pageScope();
    const record = existingProgressRecord(uid, qid, scope);
    return record?.deletedAt ? null : record;
  },

  /**
   * Tombstone every answered question, so the clear propagates to other
   * devices.
   *
   * The writes are awaited and a refusal is thrown, because the caller is a
   * destructive button that reports "cleared": swallowing the failure would
   * show an empty screen now and put the progress back on the next reload,
   * with the user already told it was gone.
   */
  async clearAll(): Promise<void> {
    const targetKeys: string[] = [];
    for (const [k, v] of memoryCache) {
      if (k.startsWith("progress:") && !(v as QuestionRecord).deletedAt) {
        targetKeys.push(k);
      }
    }
    const writes: Promise<unknown>[] = [];
    for (const k of targetKeys) {
      const v = memoryCache.get(k) as QuestionRecord;
      // Each tombstone steps past its own record (see stampPast), not
      // one shared now a future-stamped answer would outrank.
      const at = stampPast(v.timestamp);
      const record = { ...v, timestamp: at, deletedAt: at };
      setCached("progress", k.replace("progress:", ""), record);
      writes.push(idbPut("progress", k.replace("progress:", ""), record));
    }
    await persistTombstones(writes);
    dispatchChange("osler-progress-changed");
  },

  /**
   * Hard-reset the local device: delete the entire IndexedDB, wipe every
   * `osler-*` localStorage key except the live session mirror (so the user
   * stays signed in), clear the in-memory caches, and re-open a fresh DB.
   *
   * Unlike `clearAll` (which tombstones progress so the deletion propagates
   * to other devices), this is a *local* wipe — the next sync
   * pull will resurrect any data the cloud still holds, but the user
   * explicitly opted into a clean slate.
   *
   * Used by the danger-zone "Reset all local data" button.
   */
  async resetAll(): Promise<void> {
    if (typeof window === "undefined") return;
    // 1. Wipe localStorage. The live session key is preserved so a reload
    //    doesn't downgrade the user to a guest.
    const removeKeys: string[] = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(LOCALSTORAGE_OSLER_PREFIX) && !LOCALSTORAGE_PRESERVE.has(k)) {
          removeKeys.push(k);
        }
      }
      for (const k of removeKeys) removeLocal(k);
    } catch {}
    // 2. Wipe the IndexedDB. This clears progress, sessions, flashcards,
    //    notes, sticky notes, article highlights, achievements, settings —
    //    every store in one shot, with on-disk space reclaimed.
    await deleteEntireDatabase();
    // 3. Reset module-level caches (deleteEntireDatabase also resets them
    //    but we reset here too in case the delete was blocked by an open
    //    connection in another tab).
    resetMemoryCache();
    trackerDirty.clear();
    localCacheRegistry.resetAll();
    // 4. Notify listeners so every store can re-render empty.
    notifyAllStoresChanged();
  },

  /**
   * Raw copy of everything `resetAll` removes: every row of every IndexedDB
   * store (including the active session and every settings key, synced or not)
   * plus the osler-* localStorage entries the wipe clears. Rows come out of
   * IndexedDB as structured clones, so this is a deep copy, never live record
   * references. Pending writes are flushed first so nothing in flight is missed.
   */
  async snapshotLocal(): Promise<LocalBackup> {
    await storage.flush();
    const db = await openDB();
    // The delta-sync baseline is excluded on purpose: it describes a
    // server state this snapshot may be restored away from, and restoring
    // it could let a later delta skip records the server no longer has.
    // The wipe in restoreLocal destroys it; the next sync re-establishes
    // it from a pull or a full push.
    const names = Array.from(db.objectStoreNames).filter(
      (name) => name !== SYNC_BASELINE_STORE,
    );
    const stores: Record<string, unknown[]> = {};
    if (names.length) {
      const tx = db.transaction(names, "readonly");
      await Promise.all(names.map((name) => new Promise<void>((resolve, reject) => {
        const req = tx.objectStore(name).getAll();
        req.onsuccess = () => {
          // structuredClone per row: IndexedDB already clones on read, but the
          // backup must never alias a live record the app keeps mutating in
          // place (the active session is edited on every answer).
          stores[name] = (req.result ?? []).map((row) => structuredClone(row));
          resolve();
        };
        req.onerror = () => reject(req.error);
      })));
    }
    const ls: Record<string, string> = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(LOCALSTORAGE_OSLER_PREFIX) && !LOCALSTORAGE_PRESERVE.has(k)) {
          const v = readLocal(k);
          if (v !== null) ls[k] = v;
        }
      }
    } catch {}
    return { stores, ls };
  },

  /** Put a `snapshotLocal` copy back exactly: wipe, rewrite every row, restore localStorage. */
  async restoreLocal(backup: LocalBackup): Promise<void> {
    await storage.resetAll();
    const db = await openDB();
    for (const [name, rows] of Object.entries(backup.stores)) {
      // Never restore a baseline, even from a snapshot taken before it was
      // excluded: see snapshotLocal. The reset above already destroyed it.
      if (name === SYNC_BASELINE_STORE) continue;
      if (!rows.length || !db.objectStoreNames.contains(name)) continue;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(name, "readwrite");
        const store = tx.objectStore(name);
        for (const row of rows) store.put(row);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new DOMException("Transaction aborted", "AbortError"));
      });
    }
    try {
      for (const [k, v] of Object.entries(backup.ls)) writeLocal(k, v);
    } catch {}
    await storage.ensureCacheHydrated();
    notifyAllStoresChanged();
  },

  packProgress(uid: string): PackProgress {
    const records: QuestionRecord[] = [];
    for (const [k, v] of memoryCache) {
      if (k.startsWith("progress:") && (v as QuestionRecord).uid === uid && !(v as QuestionRecord).deletedAt) {
        records.push(v as QuestionRecord);
      }
    }
    return summarizeProgress(uid, scopedProgressRecords(records, pageScope()));
  },

  /**
   * Progress for many packs in a single pass over the cache.
   *
   * `packProgress(uid)` walks the whole cache — which holds every hydrated
   * store, not just progress — so calling it once per pack is
   * O(packs × cacheSize). Grids that render one card per pack turned that into
   * hundreds of thousands of Map-entry visits per render, and re-ran it on every
   * progress event. This walks the cache once and answers for all of them:
   * O(cacheSize + packs). Every requested uid is present in the result, with
   * zeros when it has no records, so callers never need a fallback.
   */
  packProgressForUids(uids: string[]): Map<string, PackProgress> {
    const wanted = new Set(uids);
    const byUid = new Map<string, QuestionRecord[]>();
    if (wanted.size > 0) {
      for (const [k, v] of memoryCache) {
        if (!k.startsWith("progress:")) continue;
        const r = v as QuestionRecord;
        if (r.deletedAt || !wanted.has(r.uid)) continue;
        const list = byUid.get(r.uid);
        if (list) list.push(r);
        else byUid.set(r.uid, [r]);
      }
    }
    const out = new Map<string, PackProgress>();
    const scope = pageScope();
    for (const uid of wanted) out.set(uid, summarizeProgress(uid, scopedProgressRecords(byUid.get(uid) ?? [], scope)));
    return out;
  },

  allProgress(): PackProgress[] {
    const byUid = new Map<string, QuestionRecord[]>();
    for (const [k, v] of memoryCache) {
      if (k.startsWith("progress:") && !(v as QuestionRecord).deletedAt) {
        const r = v as QuestionRecord;
        const list = byUid.get(r.uid) ?? [];
        list.push(r);
        byUid.set(r.uid, list);
      }
    }
    const scope = pageScope();
    return Array.from(byUid.entries())
      .map(([uid, records]) => summarizeProgress(uid, scopedProgressRecords(records, scope)))
      .filter((progress) => progress.attempted > 0);
  },

  /**
   * Return all progress records whose uid is in the given list.
   * Filters the in-memory cache once per call — much cheaper than
   * calling `getRecord` per question when scanning many packs.
   */
  recordsForUids(uids: string[]): QuestionRecord[] {
    const set = new Set(uids);
    const out: QuestionRecord[] = [];
    for (const [k, v] of memoryCache) {
      if (!k.startsWith("progress:")) continue;
      const r = v as QuestionRecord;
      // Reset-progress tombstones are not progress — getRecord() and
      // wrongOrFlagged() already hide them, and the tracker scan must too.
      if (r.deletedAt != null) continue;
      if (set.has(r.uid)) out.push(r);
    }
    return scopedProgressRecords(out, pageScope());
  },

  /**
   * Return every progress record (across all packs). Used by the metrics
   * engine for cross-content analytics (first-try accuracy, pacing, weakness
   * by topic). Cheap: reads the in-memory cache, which is always hydrated
   * before the app UI renders.
   */
  allRecords(): QuestionRecord[] {
    const out: QuestionRecord[] = [];
    for (const [k, v] of memoryCache) {
      if (!k.startsWith("progress:")) continue;
      const r = v as QuestionRecord;
      if (r.deletedAt != null) continue;
      out.push(r);
    }
    return scopedProgressRecords(out, pageScope());
  },

  /**
   * Return all progress records (across the given uids, or all if omitted)
   * that are either incorrect or flagged — i.e. the questions the user
   * wants to revisit. Dismissed records are excluded by default.
   */
  wrongOrFlagged(uids?: string[]): QuestionRecord[] {
    const set = uids ? new Set(uids) : null;
    const out: QuestionRecord[] = [];
    for (const [k, v] of memoryCache) {
      if (!k.startsWith("progress:")) continue;
      const r = v as QuestionRecord;
      if (set && !set.has(r.uid)) continue;
      if (r.dismissed) continue;
      if (!r.correct || r.flagged) out.push(r);
    }
    return scopedProgressRecords(out, pageScope());
  },

  subscribe(cb: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    const handler = () => cb();
    window.addEventListener("osler-progress-changed", handler);
    window.addEventListener("storage", handler);
    return () => {
      window.removeEventListener("osler-progress-changed", handler);
      window.removeEventListener("storage", handler);
    };
  },

  /* ── Bulk export/import (for sync/backup) ─────────────────────────── */

  async ensureCacheHydrated(): Promise<void> {
    await hydrateCache();
    // Notes live in a separate cache; await it so exports never read stale [].
    if (typeof window !== "undefined") {
      await ensureNotesCache().catch(() => {});
    }
  },

  /** Resolve once the in-memory cache has been hydrated from IDB. */
  isHydrated(): boolean {
    return isCacheHydrated();
  },

  /** True when hydration finished but could not read the store. A screen that
   *  would otherwise render "nothing here yet" has to check this first. */
  hydrationFailed(): boolean {
    return isCacheHydrationFailed();
  },

  /**
   * Subscribe to the hydration-completion event. Fires immediately (and
   * invokes cb once) if hydration already finished, so callers can safely
   * seed synchronous state after the cache is populated.
   */
  onHydrated(cb: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    if (isCacheHydrated()) {
      cb();
      return () => {};
    }
    const handler = () => cb();
    window.addEventListener("osler-hydrated", handler);
    return () => window.removeEventListener("osler-hydrated", handler);
  },

  /**
   * Await all in-flight IndexedDB writes. Called automatically on page
   * unload so the most recent write is never lost on refresh/close.
   */
  async flush(): Promise<void> {
    await Promise.allSettled(Array.from(pendingWrites));
  },

  exportProgressRecords(): Record<string, QuestionRecord> {
    const result: Record<string, QuestionRecord> = {};
    for (const [k, v] of memoryCache) {
      if (k.startsWith("progress:")) {
        // The stored key, never a rebuilt `uid:qid`: rebuilding collapsed
        // the same pack's records from two cohorts into one sync entry,
        // and whichever cohort exported last overwrote the other.
        result[k.slice("progress:".length)] = v as QuestionRecord;
      }
    }
    return result;
  },

  /**
   * Stamp legacy unscoped progress records into the primary cohort.
   * Records written before scoping carry no cohort; they were studied
   * in the home batch (the only scope that existed for the reader), so
   * adoption names that batch rather than leaving them visible in every
   * cohort the student later switches into. Idempotent; a record that
   * already has a scoped twin is left for the scoped one to supersede.
   */
  async adoptLegacyProgress(cohortId: string, semesterId: string | null): Promise<number> {
    if (!cohortId) return 0;
    await hydrateCache().catch(() => {});
    const scope: PageScope = { cohortId, semesterId };
    const entries: { key: string; value: QuestionRecord }[] = [];
    for (const [k, v] of memoryCache) {
      if (!k.startsWith("progress:")) continue;
      const record = v as QuestionRecord;
      if (!record || record.cohortId || !record.uid || !record.qid) continue;
      // Unscoped sources (My Content) are never adopted into a cohort:
      // their library and progress follow the student across scopes.
      if (UNSCOPED_PROGRESS_UIDS.has(record.uid)) continue;
      const key = progressKey(record.uid, record.qid, scope);
      if (getCached<QuestionRecord>("progress", key)) continue;
      entries.push({ key, value: { ...record, cohortId, semesterId } });
    }
    if (!entries.length) return 0;
    await idbPutBatch("progress", entries);
    entries.forEach((entry) => setCached("progress", entry.key, entry.value));
    dispatchChange("osler-progress-changed");
    return entries.length;
  },

  /** Merge server records without allowing an older device to overwrite newer local work. */
  async mergeCloudProgress(
    progress: Record<string, QuestionRecord> | undefined,
    flashcards: Record<string, FlashcardReviewRecord> | undefined,
  ): Promise<void> {
    // Equal timestamps resolve to the incoming record when content
    // differs — the same tie-break the worker merge applies. Rejecting
    // an equal-ts remote edit here while the baseline refreshed to it
    // made the hash scan re-push the stale local copy over the edit,
    // ping-ponging forever; accepting it converges in one pull.
    const progressEntries = Object.entries(progress ?? {})
      .filter(([key, incoming]) => {
        if (!isSafeImportKey(key)) return false;
        const local = getCached<QuestionRecord>("progress", key);
        return (
          !!incoming &&
          (!local ||
            incoming.timestamp > local.timestamp ||
            (incoming.timestamp === local.timestamp &&
              JSON.stringify(incoming) !== JSON.stringify(local)))
        );
      })
      .map(([key, value]) => ({ key, value: mergeQuestionRecord(getCached<QuestionRecord>("progress", key), value) }));
    if (progressEntries.length) {
      await idbPutBatch("progress", progressEntries);
      progressEntries.forEach((entry) => setCached("progress", entry.key, entry.value));
      dispatchChange("osler-progress-changed");
    }

    const flashcardEntries = Object.entries(flashcards ?? {}).filter(([key, incoming]) => {
      if (!isSafeImportKey(key)) return false;
      const local = getCached<FlashcardReviewRecord>("flashcardReviews", key);
      // Equal lastReviewed: incoming owns the schedule, counters still
      // max-merge below — matching the worker, so an equal-ts remote
      // review is accepted instead of being reverted by the hash scan.
      return (
        !!incoming &&
        (!local ||
          incoming.lastReviewed > local.lastReviewed ||
          (incoming.lastReviewed === local.lastReviewed &&
            JSON.stringify(incoming) !== JSON.stringify(local)))
      );
    }).map(([key, value]) => {
      // The newer review owns the schedule; the counters only ever grow. Two
      // devices that each reviewed this card produced two records, and taking
      // the winner's count outright made the deck's "reviews" go backwards.
      // Max keeps the higher count without inventing a review neither device
      // recorded (which a sum would). Must match mergeFlashcardReviews in the
      // worker's sync-docs.ts, or the two ends disagree.
      const local = getCached<FlashcardReviewRecord>("flashcardReviews", key);
      if (!local) return { key, value };
      const higher = (a: unknown, b: unknown): number | undefined =>
        a == null && b == null ? undefined : Math.max(Number(a) || 0, Number(b) || 0);
      const reviewCount = higher(value.reviewCount, local.reviewCount);
      const correctCount = higher(value.correctCount, local.correctCount);
      return {
        key,
        value: {
          ...value,
          ...(reviewCount !== undefined ? { reviewCount } : {}),
          ...(correctCount !== undefined ? { correctCount } : {}),
        } as FlashcardReviewRecord,
      };
    });
    if (flashcardEntries.length) {
      await idbPutBatch("flashcardReviews", flashcardEntries);
      flashcardEntries.forEach((entry) => setCached("flashcardReviews", entry.key, entry.value));
      dispatchChange("osler-flashcard-changed");
    }
  },

  /**
   * Serialize syncable kinds into a { kind: { records } } snapshot that
   * mirrors the worker's SYNC_KINDS. Pass optional `kinds` array/Set to
   * export only specific dirty kinds to save payload size and server work.
   * `opts.trackerIds` narrows the tracker kind to exact record ids (the
   * diff-style dirty push); without it tracker exports fully.
   */
  exportSyncSnapshot(
    kinds?: SyncKind[] | Set<SyncKind>,
    opts?: { trackerIds?: string[] },
  ): Record<string, { records: Record<string, unknown> }> {
    const snapshot: Record<string, { records: Record<string, unknown> }> = {};
    const shouldExport = (kind: SyncKind) => {
      if (!kinds) return true;
      return Array.isArray(kinds) ? kinds.includes(kind) : kinds.has(kind);
    };

    if (shouldExport("qbank")) {
      snapshot.qbank = { records: storage.exportProgressRecords() as unknown as Record<string, unknown> };
    }
    if (shouldExport("flashcards")) {
      snapshot.flashcards = { records: flashcardReview.getAll() as unknown as Record<string, unknown> };
    }
    if (shouldExport("sessions")) {
      const sessionRecords: Record<string, unknown> = {};
      // listSync, not list: tombstones must export or a deletion never
      // leaves this device and the next pull resurrects the session.
      for (const s of sessions.listSync()) {
        if (s.id === "__active__") continue;
        sessionRecords[s.id] = s;
      }
      snapshot.sessions = { records: sessionRecords };
    }
    if (shouldExport("notes")) {
      const noteRecords: Record<string, unknown> = {};
      for (const n of notes.listSync()) noteRecords[n.id] = n;
      snapshot.notes = { records: noteRecords };
    }
    if (shouldExport("articleHighlights")) {
      snapshot.articleHighlights = { records: storage.exportArticleHighlights() as unknown as Record<string, unknown> };
    }
    if (shouldExport("bookmarks")) {
      snapshot.bookmarks = { records: readBookmarkState() as unknown as Record<string, unknown> };
    }
    if (shouldExport("videos")) {
      snapshot.videos = { records: videoWatch.state() as unknown as Record<string, unknown> };
    }
    if (shouldExport("videoProgress")) {
      snapshot.videoProgress = { records: videoProgress.state() as unknown as Record<string, unknown> };
    }
    if (shouldExport("achievements")) {
      snapshot.achievements = { records: achievements.getAll() as unknown as Record<string, unknown> };
    }
    if (shouldExport("settings")) {
      snapshot.settings = { records: storage.exportSyncedSettings() as unknown as Record<string, unknown> };
    }
    if (shouldExport("annotations")) {
      snapshot.annotations = { records: annotationsStore.exportRecords() as unknown as Record<string, unknown> };
    }
    if (shouldExport("tracker")) {
      const all = tracker.records() as unknown as Record<string, unknown>;
      if (opts?.trackerIds) {
        const wanted = new Set(opts.trackerIds);
        snapshot.tracker = { records: Object.fromEntries(Object.entries(all).filter(([id]) => wanted.has(id))) };
      } else {
        snapshot.tracker = { records: all };
      }
    }
    return snapshot;
  },

  /**
   * Merge a full cloud snapshot (all kinds) into local storage, newest-wins.
   * Item-array kinds (highlights) and bookmarks merge by union so no device's
   * additions are ever lost.
   *
   * `opts.mayProceed`, when given, is invoked synchronously immediately
   * before the settings batch loop below — after every awaited section
   * above it — and a false result skips the settings merge entirely.
   * Settings keys are unscoped, so a caller merging one account's
   * settings (the settings pull) re-checks identity there: a check made
   * before calling in would still leave the awaited sections above as
   * a window for an account switch to interleave. Callers that merge a
   * full snapshot for the live session pass nothing and are unaffected.
   */
  async mergeCloudSnapshot(
    snapshot: Record<string, { records?: Record<string, any> }>,
    opts?: { mayProceed?: () => boolean },
  ): Promise<void> {
    await storage.mergeCloudProgress(
      snapshot.qbank?.records as Record<string, QuestionRecord> | undefined,
      snapshot.flashcards?.records as Record<string, FlashcardReviewRecord> | undefined,
    );

    const sessionRecords = snapshot.sessions?.records;
    if (sessionRecords && typeof sessionRecords === "object") {
      const entries = Object.entries(sessionRecords)
        .filter(([id, incoming]) => {
          if (id === "__active__" || !isSafeImportKey(id)) return false;
          const local = getCached<SavedSession>("sessions", sessionKey(id));
          // Equal version with different content goes to the incoming
          // record (an older client's edit carries no updatedAt stamp,
          // so its version equals the copy it replaced). The worker
          // already accepted it on that tie-break; rejecting it here
          // made the baseline refresh to the edit while the scan
          // re-pushed the stale local session over it.
          return (
            !!incoming &&
            typeof incoming === "object" &&
            (!local ||
              sessionVersion(incoming as SavedSession) > sessionVersion(local) ||
              (sessionVersion(incoming as SavedSession) === sessionVersion(local) &&
                JSON.stringify(incoming) !== JSON.stringify(local)))
          );
        })
        .map(([id, value]) => ({ key: sessionKey(id), value }));
      if (entries.length) {
        await idbPutBatch("sessions", entries);
        entries.forEach((e) => setCached("sessions", e.key, e.value));
        dispatchChange("osler-sessions-changed");
      }
    }

    const noteRecords = snapshot.notes?.records;
    if (noteRecords && typeof noteRecords === "object") {
      const current = notesCache ?? await ensureNotesCache();
      const incoming = Object.values(noteRecords).filter((n): n is NoteRecord =>
        !!n && typeof n === "object" && typeof n.id === "string");
      // Newest body wins the note; the losing text is kept beside it as a
      // conflicted copy rather than discarded (see notes-merge.ts).
      const { merged } = mergeNotesWithConflicts(current, incoming);
      await persistMergedNotes(current, merged);
    }

    for (const kind of ["articleHighlights"] as const) {
      const docs = snapshot[kind]?.records;
      if (!docs || typeof docs !== "object") continue;
      const entries: Array<{ key: string; value: HighlightItem[] }> = [];
      for (const [key, incoming] of Object.entries(docs)) {
        if (!Array.isArray(incoming)) continue;
        const current = getCached<HighlightItem[]>(kind, key) ?? [];
        // Raw merge (tombstones included) — readers filter; pruning here
        // mirrors the worker's merge so old tombstones GC everywhere.
        const merged = pruneHighlightTombstones(mergeItemArraysById(current, incoming, (h) => itemVersion(h)));
        if (merged.length !== current.length || merged.some((it, i) => it !== current[i])) {
          entries.push({ key, value: merged });
        }
      }
      if (entries.length) {
        // One transaction for every changed article, not one awaited
        // transaction per article (round 10 write amplification).
        await idbPutBatch(kind, entries);
        entries.forEach((e) => setCached(kind, e.key, e.value));
        dispatchChange("osler-article-highlights-changed");
      }
    }

    // annotations: newest updatedAt wins per record, tombstones included, so a
    // delete on one device is not undone by a device that never saw it.
    const annotationRecords = snapshot.annotations?.records;
    if (annotationRecords && typeof annotationRecords === "object") {
      await annotationsStore.mergeRecords(annotationRecords as Record<string, Annotation>);
    }

    const bookmarkRecords = snapshot.bookmarks?.records;
    if (bookmarkRecords && typeof bookmarkRecords === "object" && typeof window !== "undefined") {
      if (articleBookmarks.merge(bookmarkRecords as Record<string, BookmarkEntry>)) {
        window.dispatchEvent(new CustomEvent("osler-bookmarks-changed"));
      }
    }

    // videos: two-phase LWW union, newest mark/unmark counters win.
    const videoRecords = snapshot.videos?.records;
    if (videoRecords && typeof videoRecords === "object") {
      await videoWatch.merge(videoRecords as Record<string, VideoWatchEntry>);
    }

    // videoProgress: per-video newest-updatedAt-wins (tombstones included,
    // so a finish on one device clears the position everywhere).
    const videoProgressRecords = snapshot.videoProgress?.records;
    if (videoProgressRecords && typeof videoProgressRecords === "object") {
      await videoProgress.merge(videoProgressRecords as Record<string, VideoProgressEntry>);
    }

    // achievements: union by id, newest unlockedAt wins.
    const achRecords = snapshot.achievements?.records;
    if (achRecords && typeof achRecords === "object") {
      const entries = Object.entries(achRecords)
        .filter(([id, incoming]) => {
          const local = getCached<AchievementRecord>("achievements", id);
          return !!incoming && typeof incoming === "object" && (!local || (incoming.unlockedAt ?? 0) > (local.unlockedAt ?? 0));
        })
        .map(([key, value]) => ({ key, value }));
      if (entries.length) {
        await idbPutBatch("achievements", entries);
        entries.forEach((e) => setCached("achievements", e.key, e.value));
        dispatchChange("osler-achievements-changed");
      }
    }

    // tracker: per-record newest-updatedAt-wins (tombstones included so a
    // board/item deletion propagates). Records arriving from the cloud are
    // not marked dirty — they are already the server's state.
    const trackerRecords = snapshot.tracker?.records;
    if (trackerRecords && typeof trackerRecords === "object") {
      await tracker.merge(trackerRecords as Record<string, unknown>);
    }

    // settings: key/value map (string or JSON object), last writer wins per key (union).
    // NOTE (deliberate asymmetry, not a bug): the cloud merge overwrites local
    // settings with the cloud copy, while a backup restore only fills keys this
    // device has no value for (see importData). So signing in can change a
    // device's layout choices and restoring a file cannot. That is
    // long-standing settings-sync behaviour and changing how signing in treats
    // a device's layout is a product decision, not hardening: raised with the
    // owner on 2026-12-18, deliberately left as is until he rules on it.
    const settingsRecords = snapshot.settings?.records;
    if (settingsRecords && typeof settingsRecords === "object") {
      let settingsChanged = false;
      let syncPrefChanged = false;
      let newSyncPref: boolean | null = null;
      const batch: Array<{ key: string; value: unknown }> = [];
      // Synchronous identity re-check, immediately before the batch
      // loop: no await between here and the setCached/batch writes in
      // the loop, so an account switch cannot interleave and land the
      // previous account's unscoped settings on the new sign-in.
      if (opts?.mayProceed && !opts.mayProceed()) return;
      for (const [key, incoming] of Object.entries(settingsRecords)) {
        if (!isSafeImportKey(key) || !isSyncedSettingsKey(key)) continue;
        const current = getCached<unknown>("settings", key);
        const notificationMerge = mergeNotificationSettingValue(current, incoming, key);
        // The daily goal range is enforced at this boundary too: a value
        // synced from an older device (1000) or a corrupt copy must land
        // clamped in the store, the cache and every screen, not only
        // when a surface saves it.
        const nextValue = key === DAILY_GOAL_SETTINGS_KEY
          ? normalizeDailyGoalSettings(incoming)
          : notificationMerge?.value ?? incoming;
        if (key === DAILY_GOAL_SETTINGS_KEY) {
          cachedDailyGoal = nextValue as DailyGoalSettings;
        }
        if (JSON.stringify(current) !== JSON.stringify(nextValue)) {
          batch.push({ key, value: nextValue });
          setCached("settings", key, nextValue);
          // Keep quiz-settings in-memory cache in sync when it arrives from cloud.
          if (key === QUIZ_SETTINGS_KEY && incoming && typeof incoming === "object") {
            cachedQuizSettings = { ...DEFAULT_QUIZ_SETTINGS, ...(incoming as QuizSettings) };
          }
          settingsChanged = true;
          if (key === "cloud-sync-enabled" && typeof incoming === "string") {
            syncPrefChanged = true;
            newSyncPref = incoming === "true";
          }
        }
      }
      if (batch.length) {
        await idbPutBatch("settings", batch);
      }
      if (settingsChanged) {
        dispatchChange("osler-settings-changed");
        // Also refresh quiz-settings listeners if that key changed.
        if (batch.some((b) => b.key === QUIZ_SETTINGS_KEY) && typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent(QUIZ_SETTINGS_EVENT));
          quizSettingsSubscribers.forEach((cb) => {
            try { cb(); } catch (e) { console.warn(e); }
          });
        }
        if (batch.some((b) => b.key === DAILY_GOAL_SETTINGS_KEY) && typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent(DAILY_GOAL_EVENT));
          dailyGoalSubscribers.forEach((cb) => {
            try { cb(); } catch (e) { console.warn(e); }
          });
        }
        if (syncPrefChanged && newSyncPref !== null && typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("osler-cloud-sync-pref", { detail: { enabled: newSyncPref } }));
        }
      }
    }
  },

  /**
   * Every settings record that is safe to carry to another device, i.e. the
   * same set the cloud syncs. This store holds more than layout preferences:
   * quiz settings, the daily goal, epub reading positions and epub highlights
   * all live here, which is why a transfer that skipped settings lost real
   * work and not just a phone's layout.
   */
  exportSyncedSettings(): Record<string, unknown> {
    const records: Record<string, unknown> = {};
    for (const [k, v] of memoryCache) {
      if (!k.startsWith("settings:")) continue;
      const key = k.replace("settings:", "");
      // Never propagate an out-of-range goal an older build stored: the
      // export is a boundary like the merge, so it normalises too.
      if (isSyncedSettingsKey(key)) {
        records[key] = key === DAILY_GOAL_SETTINGS_KEY ? normalizeDailyGoalSettings(v) : v;
      }
    }
    return records;
  },

  /** Serialize all article highlights (articleId -> HighlightItem[]) for backup/sync. */
  exportArticleHighlights(): Record<string, HighlightItem[]> {
    const result: Record<string, HighlightItem[]> = {};
    for (const [k, v] of memoryCache) {
      if (k.startsWith("articleHighlights:")) {
        const articleId = k.replace("articleHighlights:", "");
        result[articleId] = v as HighlightItem[];
      }
    }
    return result;
  },

  async importData(data: Record<string, unknown>): Promise<void> {
    // Hard guard: the payload itself must be a plain object whose key count
    // and total in-memory size are bounded. A pathological import (e.g.
    // malicious peer pushing a huge file or a corrupted backup) is rejected
    // before we touch IndexedDB.
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("Invalid import payload: expected a JSON object");
    }
    const keys = Object.keys(data);
    if (keys.length > IMPORT_MAX_KEYS) {
      throw new Error(`Import payload too large: ${keys.length} top-level keys (max ${IMPORT_MAX_KEYS})`);
    }
    let totalBytes = 0;
    for (const key of keys) {
      const value = data[key];
      if (value === undefined) continue;
      const size = byteSizeOf(value);
      totalBytes += size;
      if (size > IMPORT_MAX_RECORD_BYTES) {
        throw new Error(`Import record "${key}" too large (${(size / 1048576).toFixed(1)} MB; max ${IMPORT_MAX_RECORD_BYTES / 1048576} MB)`);
      }
    }
    if (totalBytes > IMPORT_MAX_JSON_BYTES) {
      throw new Error(`Import payload too large: ${(totalBytes / 1048576).toFixed(1)} MB total (max ${IMPORT_MAX_JSON_BYTES / 1048576} MB)`);
    }
    // Newest-wins filtering below reads current records from the in-memory
    // cache — hydrate it first so a fast import right after boot cannot treat
    // every local record as missing and overwrite newer data.
    await this.ensureCacheHydrated();

    // 1. Progress — individual question records
    const rawProgress = data["osler_raw_progress"] as Record<string, QuestionRecord> | undefined;
    if (rawProgress && typeof rawProgress === "object") {
      const entries = Object.entries(rawProgress)
        .filter(([key, incoming]) => {
          if (!isSafeImportKey(key) || !incoming || typeof incoming !== "object" || !("uid" in incoming) || !("qid" in incoming)) return false;
          // Newest-wins, matching the documented merge contract and the cloud
          // path — a restore of an older backup must not roll back answers.
          const local = getCached<QuestionRecord>("progress", key);
          return !local || incoming.timestamp > local.timestamp;
        })
        .map(([key, value]) => ({ key, value: mergeQuestionRecord(getCached<QuestionRecord>("progress", key), value) }));
      if (entries.length > 0) {
        await idbPutBatch("progress", entries);
        for (const e of entries) {
          setCached("progress", e.key, e.value);
        }
        dispatchChange("osler-progress-changed");
      }
    }

    // 2. Sessions
    const sessionEntries = Object.entries(data)
      .filter(([key]) => key.startsWith("osler_sessions_"))
      .map(([, value]) => value as SavedSession)
      .filter((s): s is SavedSession => !!s && typeof s === "object" && "id" in s);
    const freshSessions = sessionEntries.filter((incoming) => {
      const local = getCached<SavedSession>("sessions", sessionKey(incoming.id));
      return !local || sessionVersion(incoming) > sessionVersion(local);
    });
    if (freshSessions.length > 0) {
      await idbPutBatch(
        "sessions",
        freshSessions.map((s) => ({ key: sessionKey(s.id), value: s })),
      );
      for (const session of freshSessions) {
        setCached("sessions", sessionKey(session.id), session);
      }
      dispatchChange("osler-sessions-changed");
    }

    // 3. Flashcard reviews
    const flashcards = data["osler_flashcard_reviews"] as Record<string, FlashcardReviewRecord> | undefined;
    if (flashcards && typeof flashcards === "object") {
      const entries = Object.entries(flashcards)
        .filter(([key, incoming]) => {
          if (!isSafeImportKey(key) || !incoming || typeof incoming !== "object" || !("dueDate" in incoming)) return false;
          const local = getCached<FlashcardReviewRecord>("flashcardReviews", key);
          return !local || incoming.lastReviewed > local.lastReviewed;
        })
        .map(([key, value]) => ({ key, value }));
      if (entries.length > 0) {
        await idbPutBatch("flashcardReviews", entries);
        for (const e of entries) {
          setCached("flashcardReviews", e.key, e.value);
        }
        dispatchChange("osler-flashcard-changed");
      }
    }

    // 3b. Article highlights (per-article keys: osler_article_highlights_<articleId>)
    const articleHlEntries = Object.entries(data)
      .filter(([key]) => key.startsWith("osler_article_highlights_"))
      .map(([key, value]) => ({
        key: key.replace("osler_article_highlights_", ""),
        value: value as HighlightItem[],
      }))
      .filter((e) => isSafeImportKey(e.key) && Array.isArray(e.value));
    const articleHlWrites: Array<{ key: string; value: HighlightItem[] }> = [];
    for (const e of articleHlEntries) {
      const current = getCached<HighlightItem[]>("articleHighlights", e.key) ?? [];
      const merged = pruneHighlightTombstones(mergeItemArraysById(current, e.value, (h) => itemVersion(h)));
      if (merged.length !== current.length || merged.some((it, i) => it !== current[i])) {
        articleHlWrites.push({ key: e.key, value: merged });
      }
    }
    if (articleHlWrites.length > 0) {
      await idbPutBatch("articleHighlights", articleHlWrites);
      articleHlWrites.forEach((e) => setCached("articleHighlights", e.key, e.value));
      dispatchChange("osler-article-highlights-changed");
    }

    // 4. Notes
    const notesArr = data["osler_notes"] as NoteRecord[] | undefined;
    if (Array.isArray(notesArr) && notesArr.length > 0) {
      const current = notesCache ?? await ensureNotesCache();
      const incoming = notesArr.filter((n): n is NoteRecord => !!n && typeof n === "object" && typeof n.id === "string");
      const { merged } = mergeNotesWithConflicts(current, incoming);
      await persistMergedNotes(current, merged);
    }

    // 4b. Note folders (local-only store, carried by file/P2P backups —
    // never cloud sync). Newest-wins per folder so neither side loses work.
    const foldersArr = data["osler_note_folders"] as NoteFolderRecord[] | undefined;
    if (Array.isArray(foldersArr) && foldersArr.length > 0) {
      const current = await ensureFoldersCache();
      const byId = new Map(current.map((f) => [f.id, f]));
      const folderWrites: NoteFolderRecord[] = [];
      for (const rawIncoming of foldersArr) {
        const incoming = normalizeNoteFolderRecord<NoteFolderRecord>(rawIncoming);
        if (!incoming) continue;
        if (!isSafeImportKey(incoming.id)) continue;
        const local = byId.get(incoming.id);
        if (!local || (incoming.updatedAt ?? 0) > (local.updatedAt ?? 0)) {
          folderWrites.push(incoming);
          byId.set(incoming.id, incoming);
        }
      }
      if (folderWrites.length) {
        await idbPutRawBatch("noteFolders", folderWrites);
        foldersCache = await idbGetAllFolders();
        notifyFoldersChanged();
      }
    }

    // 5. Achievements (id → { id, unlockedAt })
    const achArr = data["osler_achievements"] as Record<string, AchievementRecord> | AchievementRecord[] | undefined;
    if (achArr) {
      const entries = Array.isArray(achArr)
        ? achArr.filter((r) => r && typeof r === "object" && typeof r.id === "string")
        : Object.entries(achArr)
            .filter(([, v]) => v && typeof v === "object" && typeof v.id === "string")
            .map(([, value]) => value as AchievementRecord);
      for (const rec of entries) {
        const local = getCached<AchievementRecord>("achievements", rec.id);
        if (!local || rec.unlockedAt > local.unlockedAt) {
          setCached("achievements", rec.id, rec);
        }
      }
      const batch = Object.entries(achievements.getAll()).map(([key, value]) => ({ key, value }));
      if (batch.length > 0) {
        await idbPutBatch("achievements", batch);
        dispatchChange("osler-achievements-changed");
      }
    }

    // 6. Video watch state (videoId → two-phase LWW entry)
    const videoWatchMap = data["osler_video_watch"];
    if (videoWatchMap && typeof videoWatchMap === "object" && !Array.isArray(videoWatchMap)) {
      await videoWatch.merge(videoWatchMap as Record<string, VideoWatchEntry>);
    }

    // 6b. Video resume positions (videoId → { t, d?, updatedAt, deletedAt? },
    // newest-updatedAt-wins so a finish on one device clears it everywhere).
    const videoProgressMap = data["osler_video_progress"];
    if (videoProgressMap && typeof videoProgressMap === "object" && !Array.isArray(videoProgressMap)) {
      await videoProgress.merge(videoProgressMap as Record<string, VideoProgressEntry>);
    }

    // 7. Study tracker records (bd-/it- → board/item, newest-updatedAt-wins).
    // Tombstones carried so a deletion on one device propagates everywhere.
    const trackerMap = data["osler_tracker_records"];
    if (trackerMap && typeof trackerMap === "object" && !Array.isArray(trackerMap)) {
      await tracker.merge(trackerMap as Record<string, unknown>);
    }

    // 7b. Settings — fill only the keys this device has no value for. A new
    // phone then gets the student's quiz settings, daily goal, epub positions
    // and epub highlights without inheriting another device's layout choices
    // (video speed, finger drawing) or overwriting a value set here.
    const settingsRecords = data["osler_settings"];
    if (settingsRecords && typeof settingsRecords === "object" && !Array.isArray(settingsRecords)) {
      const missing: Array<{ key: string; value: unknown }> = [];
      for (const [key, incoming] of Object.entries(settingsRecords)) {
        if (!isSafeImportKey(key) || !isSyncedSettingsKey(key)) continue;
        // getCached answers null for a missing key, never undefined:
        // comparing against undefined made every key read as present,
        // so a backup restore silently imported no settings at all.
        if (getCached<unknown>("settings", key) != null) continue;
        missing.push({
          key,
          value: key === DAILY_GOAL_SETTINGS_KEY ? normalizeDailyGoalSettings(incoming) : incoming,
        });
      }
      if (missing.length > 0) {
        await idbPutBatch("settings", missing);
        for (const { key, value } of missing) {
          setCached("settings", key, value);
          if (key === DAILY_GOAL_SETTINGS_KEY) cachedDailyGoal = value as DailyGoalSettings;
        }
        dispatchChange("osler-settings-changed");
        if (missing.some((m) => m.key === DAILY_GOAL_SETTINGS_KEY) && typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent(DAILY_GOAL_EVENT));
          dailyGoalSubscribers.forEach((cb) => {
            try { cb(); } catch (e) { console.warn(e); }
          });
        }
      }
    }

    // 8. Library bookmarks — grow-only union, the same rule the cloud merge
    // uses, so a restore can add but never remove a bookmark.
    const bookmarkState = data["osler_bookmarks"];
    if (bookmarkState && typeof bookmarkState === "object" && !Array.isArray(bookmarkState)) {
      if (articleBookmarks.merge(bookmarkState as Record<string, BookmarkEntry>)) {
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("osler-bookmarks-changed"));
        }
      }
    }

    // 9. Ink annotations — newest `updatedAt` wins per record, tombstones
    // included, so a page erased on the other device is not resurrected here.
    const annotationRecords = data["osler_annotations"];
    if (annotationRecords && typeof annotationRecords === "object" && !Array.isArray(annotationRecords)) {
      await annotationsStore.mergeRecords(annotationRecords as Record<string, Annotation>);
    }
  },

  /**
   * Cheap snapshot of the local data: per-kind record counts + max
   * timestamp. Used by the account-switch / guest-upgrade conflict
   * detection so the UI can decide whether to prompt the user.
   * (Bookmarks and video-watch state merge by grow-only union on both the
   * P2P and cloud paths, so they can never surprise-merge — they're excluded
   * from the conflict heuristic, as are video resume positions.)
   */
  async getLocalDataSummary(): Promise<DataSummary> {
    // Ink lives in its own store with its own cache, so it has to be warm
    // before the count means anything.
    await annotationsStore.ready().catch(() => {});
    let qbank = 0;
    let qbankLatest = 0;
    let flashcards = 0;
    let flashcardsLatest = 0;
    let sessions = 0;
    let sessionsLatest = 0;
    let notes = 0;
    let notesLatest = 0;
    let articleHighlights = 0;
    let articleHighlightsLatest = 0;
    let achievements = 0;
    for (const [k, v] of memoryCache) {
      if (k.startsWith("progress:")) {
        const r = v as { timestamp?: number; deletedAt?: number };
        if (r.deletedAt) continue;
        qbank++;
        if ((r.timestamp ?? 0) > qbankLatest) qbankLatest = r.timestamp ?? 0;
      } else if (k.startsWith("flashcardReviews:")) {
        const r = v as { lastReviewed?: number; deletedAt?: number };
        if (r.deletedAt) continue;
        flashcards++;
        if ((r.lastReviewed ?? 0) > flashcardsLatest) flashcardsLatest = r.lastReviewed ?? 0;
      } else if (k.startsWith("sessions:session:") && k !== "sessions:session:__active__") {
        const r = v as { completedAt?: number; startedAt?: number; deletedAt?: number };
        if (r.deletedAt) continue;
        sessions++;
        const t = r.completedAt ?? r.startedAt ?? 0;
        if (t > sessionsLatest) sessionsLatest = t;
      } else if (k.startsWith("articleHighlights:")) {
        const list = v as Array<{ deletedAt?: number; updatedAt?: number }>;
        let liveCount = 0;
        let latest = 0;
        for (const h of list ?? []) {
          if (h.deletedAt) continue;
          liveCount++;
          const t = typeof h.updatedAt === "number" ? h.updatedAt : 0;
          if (t > latest) latest = t;
        }
        articleHighlights += liveCount;
        if (latest > articleHighlightsLatest) articleHighlightsLatest = latest;
      } else if (k.startsWith("achievements:")) {
        achievements++;
      }
    }
    const notesArr = notesCache ?? [];
    for (const n of notesArr) {
      if (n.deletedAt) continue;
      notes++;
      if ((n.updatedAt ?? 0) > notesLatest) notesLatest = n.updatedAt ?? 0;
    }
    // Ink, bookmarks and the tracker: the kinds that were invisible here.
    const annotationRecords = annotationsStore.exportRecords();
    let annotations = 0;
    let annotationsLatest = 0;
    for (const a of Object.values(annotationRecords)) {
      if (!a || a.deletedAt) continue;
      annotations++;
      if ((a.updatedAt ?? 0) > annotationsLatest) annotationsLatest = a.updatedAt ?? 0;
    }
    const bookmarkState = readBookmarkState();
    let bookmarks = 0;
    let bookmarksLatest = 0;
    for (const entry of Object.values(bookmarkState)) {
      if (!entry || (entry.a ?? 0) <= (entry.d ?? 0)) continue;
      bookmarks++;
      if ((entry.a ?? 0) > bookmarksLatest) bookmarksLatest = entry.a ?? 0;
    }
    const trackerRecords = tracker.records() as Record<string, { updatedAt?: number; deletedAt?: number }>;
    let trackerCount = 0;
    let trackerLatest = 0;
    for (const rec of Object.values(trackerRecords)) {
      if (!rec || rec.deletedAt) continue;
      trackerCount++;
      if ((rec.updatedAt ?? 0) > trackerLatest) trackerLatest = rec.updatedAt ?? 0;
    }
    let settingsCount = 0;
    for (const [k, v] of memoryCache) {
      if (!k.startsWith("settings:")) continue;
      const key = k.replace("settings:", "");
      if (!isWorkBearingSettingsKey(key)) continue;
      if (typeof v === "string" && v.length === 0) continue;
      settingsCount++;
    }
    return {
      qbank: { count: qbank, latestTimestamp: qbankLatest },
      flashcards: { count: flashcards, latestTimestamp: flashcardsLatest },
      sessions: { count: sessions, latestTimestamp: sessionsLatest },
      notes: { count: notes, latestTimestamp: notesLatest },
      articleHighlights: { count: articleHighlights, latestTimestamp: articleHighlightsLatest },
      achievements: { count: achievements, latestTimestamp: 0 },
      annotations: { count: annotations, latestTimestamp: annotationsLatest },
      bookmarks: { count: bookmarks, latestTimestamp: bookmarksLatest },
      tracker: { count: trackerCount, latestTimestamp: trackerLatest },
      settings: { count: settingsCount, latestTimestamp: 0 },
    };
  },

  /** Wipe every store (progress/sessions/flashcards/notes/highlights/
   *  achievements/settings + bookmarks) while preserving the live session
   *  mirror so a signed-in user doesn't drop to a local-only account.
   *  Used by "keep cloud" conflict resolution. */
  async wipeAllKeepSession(): Promise<void> {
    await storage.resetAll();
  },
};

/** Per-kind counts + the newest timestamp observed locally. Returned by
 *  `storage.getLocalDataSummary()` and matched against the cloud's snapshot
 *  to detect guest-upgrade / account-switch conflicts. */
export interface DataSummaryKind {
  count: number;
  latestTimestamp: number;
}

export interface DataSummary {
  qbank: DataSummaryKind;
  flashcards: DataSummaryKind;
  sessions: DataSummaryKind;
  notes: DataSummaryKind;
  articleHighlights: DataSummaryKind;
  achievements: DataSummaryKind;
  /** Also the student's work, and also wiped by "keep the cloud copy": ink on
   *  PDFs, bookmarked articles and the study tracker. They were missing here,
   *  so a device whose only work was ink looked empty: no prompt appeared, and
   *  the dialog that offers to keep local work never mentioned them. */
  annotations: DataSummaryKind;
  bookmarks: DataSummaryKind;
  tracker: DataSummaryKind;
  /** Reading positions, epub highlights, quiz settings and the daily goal,
   *  counted from the settings store (see isWorkBearingSettingsKey). */
  settings: DataSummaryKind;
}

/** Heuristic: does this summary contain any non-trivial local data? Used
 *  to skip the conflict prompt when the device is effectively empty. */
export function hasLocalData(summary: DataSummary): boolean {
  return Object.values(summary).some((k) => k.count > 0);
}

/** Heuristic: does the conflict prompt make sense? It does when BOTH
 *  sides have non-empty data — if either side is empty the answer is
 *  obvious (no merge is going to surprise the user). */
export function hasConflict(local: DataSummary, remote: DataSummary): boolean {
  return hasLocalData(local) && hasLocalData(remote);
}

/* ── Saved Sessions ─────────────────────────────────────────────────── */

function sessionKey(id: string): string {
  return `session:${id}`;
}

export const sessions = {
  list(): SavedSession[] {
    const sessions: SavedSession[] = [];
    for (const [k, v] of memoryCache) {
      // The active (in-progress) session lives under __active__ — it is NOT a
      // finished, reviewable session and must not appear in the saved list.
      if (k.startsWith("sessions:session:") && k !== "sessions:session:__active__" && !(v as SavedSession).deletedAt) {
        sessions.push(v as SavedSession);
      }
    }
    return sessions.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  },

  /** Raw view (tombstones included, active session excluded) — sync
   *  exports only, so deletions propagate instead of resurrecting. */
  listSync(): SavedSession[] {
    const out: SavedSession[] = [];
    for (const [k, v] of memoryCache) {
      if (k.startsWith("sessions:session:") && k !== "sessions:session:__active__") {
        out.push(v as SavedSession);
      }
    }
    return out;
  },

  save(session: SavedSession) {
    const key = sessionKey(session.id);
    const existing = getCached<SavedSession>("sessions", key);
    // A post-completion edit (verdict, rating, highlight) re-saves with
    // the same completedAt, so without a version bump the server accepts
    // it (equal-timestamp content change) but every other device's pull
    // rejects it as the version it already holds — the edit never
    // converges. Stamp `updatedAt` past the existing version when the
    // content actually changed; an identical re-save keeps the old stamp
    // and stays silent, so review screens cannot dirty the kind by
    // merely opening. completedAt itself is never moved: analytics date
    // the session by it.
    const comparable = (s: SavedSession) => JSON.stringify({ ...s, updatedAt: undefined });
    if (existing && comparable(existing) === comparable(session)) return;
    const stamped: SavedSession = {
      ...session,
      updatedAt: Math.max(
        Date.now(),
        session.updatedAt ?? 0,
        existing ? sessionVersion(existing) + 1 : 0,
      ),
    };
    setCached("sessions", key, stamped);
    idbPut("sessions", key, stamped).catch(console.warn);
    dispatchChange("osler-sessions-changed");
  },

  delete(id: string) {
    const key = sessionKey(id);
    const existing = getCached<SavedSession>("sessions", key);
    if (!existing || existing.deletedAt) return;
    // Tombstone so the deletion wins the per-key union merge on every
    // device, stepping past the session's own version (see stampPast).
    const now = stampPast(sessionVersion(existing));
    const tombstone: SavedSession = { ...existing, completedAt: now, updatedAt: now, deletedAt: now };
    setCached("sessions", key, tombstone);
    idbPut("sessions", key, tombstone).catch(console.warn);
    dispatchChange("osler-sessions-changed");
  },

  get(id: string): SavedSession | null {
    const session = getCached<SavedSession>("sessions", sessionKey(id));
    return session?.deletedAt ? null : session;
  },

  subscribe(cb: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    const handler = () => cb();
    window.addEventListener("osler-sessions-changed", handler);
    window.addEventListener("storage", handler);
    return () => {
      window.removeEventListener("osler-sessions-changed", handler);
      window.removeEventListener("storage", handler);
    };
  },

  /** Subscribe to active-session changes (in-progress save/clear). */
  subscribeActive(cb: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    const handler = () => cb();
    window.addEventListener("osler-active-session-changed", handler);
    window.addEventListener("storage", handler);
    return () => {
      window.removeEventListener("osler-active-session-changed", handler);
      window.removeEventListener("storage", handler);
    };
  },

  /** Persist the active (in-progress) session so it survives hard refresh. */
  saveActive(session: unknown) {
    const key = "session:__active__";
    setCached("sessions", key, session);
    idbPut("sessions", key, session).catch(console.warn);
    dispatchChange("osler-active-session-changed");
  },

  /** Load the active session from IDB (returns null if none). */
  getActive(): unknown | null {
    return getCached<unknown>("sessions", "session:__active__");
  },

  /** Load the active session straight from IndexedDB (hydration-independent). */
  async getActiveFromDb(): Promise<unknown | null> {
    return idbGet<unknown>("sessions", "session:__active__");
  },

  /** Clear the active session from IDB when session ends or is exited. */
  clearActive() {
    deleteCached("sessions", "session:__active__");
    idbDelete("sessions", "session:__active__").catch(console.warn);
    dispatchChange("osler-active-session-changed");
  },
};

/* ── Article Highlights ─────────────────────────────────────────────── */

export const articleHighlights = {
  get(articleId: string): HighlightItem[] {
    return (getCached<HighlightItem[]>("articleHighlights", articleId) ?? []).filter(isLiveHighlight);
  },

  save(articleId: string, items: HighlightItem[]) {
    // Whole-list replace from the caller's (filtered) view — derive deletions
    // by diffing against the raw stored list, so a removed highlight becomes
    // a tombstone instead of silently resurrecting on the next pull.
    const current = getCached<HighlightItem[]>("articleHighlights", articleId) ?? [];
    const incomingIds = new Set(items.filter(isLiveHighlight).map((h) => h.id));
    const tombstones = current
      .filter((h) => h && typeof h === "object" && h.id && !incomingIds.has(h.id))
      .map((h) => (isLiveHighlight(h) ? tombstoneHighlight(h) : h));
    const merged = pruneHighlightTombstones([...items, ...tombstones]);
    setCached("articleHighlights", articleId, merged);
    idbPut("articleHighlights", articleId, merged).catch(console.warn);
    dispatchChange("osler-article-highlights-changed");
  },

  clear(articleId: string) {
    const current = getCached<HighlightItem[]>("articleHighlights", articleId) ?? [];
    const updated = pruneHighlightTombstones(current.map((h) => (isLiveHighlight(h) ? tombstoneHighlight(h) : h)));
    setCached("articleHighlights", articleId, updated);
    idbPut("articleHighlights", articleId, updated).catch(console.warn);
    dispatchChange("osler-article-highlights-changed");
  },
};

/* ── Flashcard Review Data (spaced repetition) ──────────────────────── */

export interface FlashcardReviewRecord {
  ease: number;
  /** Interval in days. 0 while a card sits in its relearning step. */
  interval: number;
  dueDate: number;
  lastReviewed: number;
  reviewCount: number;
  correctCount: number;
  /** Consecutive successful reviews. Absent on records written before the
   *  relearning scheduler; `normalizeState` infers it from `reviewCount`. */
  reps?: number;
  /** Lifetime "again" count. Absent on legacy records (inferred, see srs). */
  lapses?: number;
  /** Minutes left in the relearning step. 0 when not relearning. */
  relearnStep?: number;
  /** Tombstone from a deck reset — merges rank by `lastReviewed`. */
  deletedAt?: number;
}

function flashcardKey(deckUid: string, cardId: string): string {
  return `${deckUid}:${cardId}`;
}

export const flashcardReview = {
  getAll(): Record<string, FlashcardReviewRecord> {
    const result: Record<string, FlashcardReviewRecord> = {};
    for (const [k, v] of memoryCache) {
      if (k.startsWith("flashcardReviews:")) {
        const rawKey = k.replace("flashcardReviews:", "");
        result[rawKey] = v as FlashcardReviewRecord;
      }
    }
    return result;
  },

  /** Due counts for many decks in ONE cache pass.
   *
   *  Counted in SOURCE CARDS, not review units: a cloze card expands into one
   *  unit per blank, and a deck tile that says "3 due" while the session sheet
   *  can only open one card per source is a lie. A card is due when any of its
   *  units is due. `reviewIds` may therefore contain sibling units. */
  dueCounts(decks: Array<{ uid: string; reviewIds: string[] }>): Map<string, number> {
    const reviews = flashcardReview.getAll();
    const now = Date.now();
    const out = new Map<string, number>();
    for (const { uid, reviewIds } of decks) {
      const dueCards = new Set<string>();
      for (const id of reviewIds) {
        const cardId = sourceCardId(id);
        if (dueCards.has(cardId)) continue;
        const r = reviews[flashcardKey(uid, id)];
        if (!r || r.dueDate <= now) dueCards.add(cardId);
      }
      out.set(uid, dueCards.size);
    }
    return out;
  },

  recordReview(
    deckUid: string,
    cardId: string,
    rating: ReviewRating,
  ) {
    const key = flashcardKey(deckUid, cardId);
    const prev = memoryCache.get(`flashcardReviews:${key}`) as FlashcardReviewRecord | undefined;

    const now = Date.now();
    // The scheduling maths lives in `@/lib/osler/srs` and is the ONLY place it
    // exists: the rate buttons label themselves from `previewIntervals`, which
    // calls the same `schedule()`. Legacy records carry no `reps`/`lapses`, so
    // `normalizeState` infers them rather than re-graduating every mature card.
    const config = flashcardSchedulerConfig();
    const outcome = schedule(normalizeState(prev, config), rating, config);

    const record: FlashcardReviewRecord = {
      ease: outcome.ease,
      interval: outcome.interval,
      // The due date stays anchored to real now: inheriting the stepped
      // version stamp below would push the card out by the other
      // device's clock skew on top of its interval.
      dueDate: now + outcome.dueInMinutes * 60_000,
      // Step past the record this review replaces (see stampPast):
      // merges rank by `lastReviewed`, so a plain now loses to a
      // future-stamped review — or reset tombstone — from a faster clock.
      lastReviewed: stampPast(prev?.lastReviewed),
      reviewCount: (prev?.reviewCount ?? 0) + 1,
      correctCount: rating === "good" || rating === "easy"
        ? (prev?.correctCount ?? 0) + 1
        : (prev?.correctCount ?? 0),
      reps: outcome.reps,
      lapses: outcome.lapses,
      relearnStep: outcome.relearnStep,
    };

    setCached("flashcardReviews", key, record);
    idbPut("flashcardReviews", key, record).catch(console.warn);
    dispatchChange("osler-flashcard-changed");
    return { record, previous: prev ?? null };
  },

  /**
   * Put a card's record back the way it was, or remove it if it had none.
   *
   * This is the undo path, and the reason `recordReview` returns what it wrote.
   * Restoring the PREVIOUS record verbatim is the only correct undo: recomputing
   * a "reverse" schedule would have to invert the ease maths, the fuzz and the
   * lapse penalty, and any of those going wrong would silently corrupt a card's
   * interval rather than merely mis-count a stat.
   *
   * A deletion is a tombstone, not a `remove` — the cache is also fed to the
   * sync layer, and dropping a row outright would look like a fresh card to
   * every other device. The tombstone is rank-ordered by `lastReviewed` (the
   * same rule the deck reset uses), so a replay of the same op reaches the same
   * conclusion on both ends.
   *
   * The schedule fields restore verbatim, but `lastReviewed` steps past
   * the review being undone (see stampPast): the restored record is older
   * than that review by construction, so a verbatim stamp loses the
   * merge to any synced copy of the review and the undo silently
   * reverts on the next pull — no clock skew required.
   */
  revertReview(
    deckUid: string,
    cardId: string,
    previous: FlashcardReviewRecord | null,
  ) {
    const key = flashcardKey(deckUid, cardId);
    const current = getCached<FlashcardReviewRecord>("flashcardReviews", key);
    if (previous) {
      const restored: FlashcardReviewRecord = {
        ...previous,
        lastReviewed: stampPast(Math.max(previous.lastReviewed ?? 0, current?.lastReviewed ?? 0)),
      };
      setCached("flashcardReviews", key, restored);
      idbPut("flashcardReviews", key, restored).catch(console.warn);
    } else {
      // Never reviewed before this one: tombstone so a synced delete wins over
      // the review that created the record on another device.
      const at = stampPast(current?.lastReviewed);
      const tombstone: FlashcardReviewRecord = {
        ease: 0,
        interval: 0,
        dueDate: 0,
        lastReviewed: at,
        reviewCount: 0,
        correctCount: 0,
        reps: 0,
        lapses: 0,
        relearnStep: 0,
        deletedAt: at,
      };
      setCached("flashcardReviews", key, tombstone);
      idbPut("flashcardReviews", key, tombstone).catch(console.warn);
    }
    dispatchChange("osler-flashcard-changed");
  },

  /**
   * The interval each rating would schedule, without writing anything — this is
   * what the rate buttons render as their labels. Reads through the same
   * scheduler as `recordReview`, so a label can never disagree with the maths.
   */
  previewIntervals(
    deckUid: string,
    cardId: string,
  ): Record<ReviewRating, ScheduleOutcome> {
    return previewIntervals(
      memoryCache.get(`flashcardReviews:${flashcardKey(deckUid, cardId)}`) as FlashcardReviewRecord | undefined,
      flashcardSchedulerConfig(),
    );
  },

  /**
   * Records for a set of study units, keyed by bare review id — the lookup
   * shape the session builder needs, so callers do not have to reach into the
   * raw cache-key format (`<uid>:<reviewId>`).
   *
   * Takes (uid, reviewId) pairs rather than one deck uid because a branch
   * session aggregates many leaf decks: a folder's cards must be looked up in
   * the leaf they were authored in, not under the folder's own uid.
   */
  recordsForCards(
    cards: Array<{ deckUid: string; reviewId: string }>,
  ): Record<string, RawReviewRecord> {
    const out: Record<string, RawReviewRecord> = {};
    for (const { deckUid, reviewId } of cards) {
      const r = memoryCache.get(`flashcardReviews:${flashcardKey(deckUid, reviewId)}`) as FlashcardReviewRecord | undefined;
      if (r) out[reviewId] = r;
    }
    return out;
  },

  async clearDeck(deckUid: string, cardIds: string[]): Promise<void> {
    // Tombstone every card's record (even ones never reviewed here) so the
    // reset out-ranks the records other devices still hold. Awaited: the
    // caller's "Deck progress reset" is only true once these writes land.
    // Each tombstone steps past its own card (see stampPast), not one
    // shared now a future-stamped review would outrank.
    const writes: Promise<unknown>[] = [];
    for (const id of cardIds) {
      const key = flashcardKey(deckUid, id);
      const existing = getCached<FlashcardReviewRecord>("flashcardReviews", key);
      if (existing?.deletedAt) continue;
      const at = stampPast(existing?.lastReviewed);
      const tombstone: FlashcardReviewRecord = {
        ease: 0, interval: 0, dueDate: 0, lastReviewed: at, reviewCount: 0, correctCount: 0,
        reps: 0, lapses: 0, relearnStep: 0, deletedAt: at,
      };
      setCached("flashcardReviews", key, tombstone);
      writes.push(idbPut("flashcardReviews", key, tombstone));
    }
    await persistTombstones(writes);
    dispatchChange("osler-flashcard-changed");
  },

  async clearAll() {
    // Tombstone every record (same semantics as clearDeck) so a full reset
    // propagates to every synced device instead of being resurrected by pulls.
    // Each tombstone steps past its own card (see stampPast).
    const writes: Promise<unknown>[] = [];
    for (const [k, v] of memoryCache) {
      if (k.startsWith("flashcardReviews:") && !(v as FlashcardReviewRecord).deletedAt) {
        const at = stampPast((v as FlashcardReviewRecord).lastReviewed);
        const tombstone: FlashcardReviewRecord = {
          ease: 0, interval: 0, dueDate: 0, lastReviewed: at, reviewCount: 0, correctCount: 0,
          reps: 0, lapses: 0, relearnStep: 0, deletedAt: at,
        };
        setCached("flashcardReviews", k.replace("flashcardReviews:", ""), tombstone);
        writes.push(idbPut("flashcardReviews", k.replace("flashcardReviews:", ""), tombstone));
      }
    }
    await persistTombstones(writes);
    dispatchChange("osler-flashcard-changed");
  },

  subscribe(cb: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    const handler = () => cb();
    window.addEventListener("osler-flashcard-changed", handler);
    window.addEventListener("storage", handler);
    return () => {
      window.removeEventListener("osler-flashcard-changed", handler);
      window.removeEventListener("storage", handler);
    };
  },
};

/* ── Migration from localStorage ─────────────────────────────────────── */

async function migrateFromLocalStorage() {
  if (typeof window === "undefined") return;

  const migrated = "osler-idb-migrated-v1";
  // This read sits ahead of the try below, so a browser that refuses storage
  // would reject the whole migration instead of skipping it.
  if (readLocal(migrated)) return;

  try {
    // Progress
    const progressRaw = readLocal("osler-progress-v1");
    if (progressRaw) {
      const db = JSON.parse(progressRaw) as { records: Record<string, QuestionRecord> };
      const entries = Object.entries(db.records).map(([key, value]) => ({
        key, value,
      }));
      if (entries.length > 0) {
        await idbPutBatch("progress", entries);
        for (const [key, value] of Object.entries(db.records)) {
          setCached("progress", key, value);
        }
      }
    }

    // Sessions
    const sessionsRaw = readLocal("osler-qbank-sessions-v1");
    if (sessionsRaw) {
      const list = JSON.parse(sessionsRaw) as SavedSession[];
      const entries = list.map((s) => ({ key: sessionKey(s.id), value: s }));
      if (entries.length > 0) {
        await idbPutBatch("sessions", entries);
        for (const entry of entries) {
          setCached("sessions", entry.key, entry.value);
        }
      }
    }

    // Flashcard reviews
    const flashRaw = readLocal("osler-flashcard-review-v1");
    if (flashRaw) {
      const reviews = JSON.parse(flashRaw) as Record<string, FlashcardReviewRecord>;
      const entries = Object.entries(reviews).map(([key, value]) => ({
        key, value,
      }));
      if (entries.length > 0) {
        await idbPutBatch("flashcardReviews", entries);
        for (const [key, value] of Object.entries(reviews)) {
          setCached("flashcardReviews", key, value);
        }
      }
    }

    // Article highlights
    const artHlRaw = readLocal("osler-article-highlights-v1");
    if (artHlRaw) {
      const data = JSON.parse(artHlRaw) as Record<string, HighlightItem[]>;
      const entries = Object.entries(data).map(([articleId, items]) => ({
        key: articleId, value: items,
      }));
      if (entries.length > 0) {
        await idbPutBatch("articleHighlights", entries);
        for (const entry of entries) {
          setCached("articleHighlights", entry.key, entry.value);
        }
      }
    }

    writeLocal(migrated, "true");
  } catch (e) {
    console.warn("Failed to migrate from localStorage:", e);
  }
}

/* ── Settings (simple key/value, e.g. "dismiss-pwa-hint") ────────────── */

export async function getAccountScopedSetting(key: string): Promise<string | null> {
  const scopedKey = accountScopedKey(key);
  const current = await settings.get(scopedKey);
  if (current !== null) return current;
  // Migrate the pre-account-scope value only when it can be assigned safely.
  // Guest data stays in the guest namespace; an account only claims the
  // legacy value when the last-account marker proves it already owned it.
  try {
    const legacy = await settings.get(key);
    if (legacy === null) return null;
    if (activeAccountScope === "guest") {
      await settings.set(scopedKey, legacy);
      await settings.delete(key);
      return legacy;
    }
    const lastUserId = readLocal("osler-last-cloud-user-id");
    if (lastUserId !== activeAccountScope.slice(5)) return null;
    await settings.set(scopedKey, legacy);
    await settings.delete(key);
    return legacy;
  } catch {}
  return null;
}

export const settings = {
  async get(key: string): Promise<string | null> {
    return idbGet<string>("settings", key);
  },

  async set(key: string, value: string): Promise<void> {
    // Persist first: a cache that holds a value storage refused would be read
    // back by every synchronous caller until the next reload dropped it.
    await idbPut("settings", key, value);
    setCached("settings", key, value);
    dispatchChange("osler-settings-changed");
  },

  async delete(key: string): Promise<void> {
    // Same order as set(): the cache follows the store, never leads it.
    await idbDelete("settings", key);
    deleteCached("settings", key);
    dispatchChange("osler-settings-changed");
  },

  async getBool(key: string): Promise<boolean> {
    const val = await settings.get(key);
    return val === "true";
  },
};

/* ── EPUB reading positions (synced settings keys) ──────────────────── *
 *  One `epub-progress:<fileKey>` settings record per book (see
 *  lib/osler/epub/position.ts). The reader writes through `settings.set`;
 *  this is the synchronous all-books view the library hub's resume strip
 *  joins against the article list, read off the hydrated memory cache the
 *  same way `videoProgress.all()` reads its store. Records that no longer
 *  parse (corrupt, or a cleared "" value) are dropped, never surfaced. */

const EPUB_PROGRESS_SETTINGS_PREFIX = "epub-progress:";

export const epubPositions = {
  /** Every saved book position, keyed by the article file path. */
  all(): Record<string, SavedEpubPosition> {
    const out: Record<string, SavedEpubPosition> = {};
    const cachePrefix = `settings:${EPUB_PROGRESS_SETTINGS_PREFIX}`;
    for (const [k, v] of memoryCache) {
      if (!k.startsWith(cachePrefix)) continue;
      const parsed = parseSavedEpubPosition(typeof v === "string" ? v : null);
      if (parsed) out[k.slice(cachePrefix.length)] = parsed;
    }
    return out;
  },
};

/* ── Library continue-reading (recently opened articles) ────────────── *
 *  One synced settings record holding the last opened library files,
 *  newest first. The hub's "Continue where you left off" section joins
 *  it against visible articles, so removed content never surfaces. */

export interface LibraryRecentEntry {
  file: string;
  at: number;
}

const LIBRARY_RECENT_KEY = "library-recent-v1";
const libraryRecentKey = () => accountScopedKey(LIBRARY_RECENT_KEY);

export const libraryRecent = {
  list(): LibraryRecentEntry[] {
    const raw = getCached<string>("settings", libraryRecentKey());
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (e): e is LibraryRecentEntry =>
          !!e && typeof e === "object" &&
          typeof (e as LibraryRecentEntry).file === "string" &&
          typeof (e as LibraryRecentEntry).at === "number",
      );
    } catch {
      return [];
    }
  },
  record(file: string, at = Date.now()): void {
    // Before hydration the cache is empty; writing then would replace the
    // synced history with a single entry.
    if (!storage.isHydrated()) return;
    const current = libraryRecent.list();
    // Re-opening the head entry moments later is not new history, and every
    // write costs a settings sync cycle.
    if (current[0]?.file === file && at - current[0].at < 5 * 60_000) return;
    const next = [{ file, at }, ...current.filter((e) => e.file !== file)].slice(0, 8);
    void settings.set(libraryRecentKey(), JSON.stringify(next)).catch(() => undefined);
  },
};

/* ── Achievements (persisted unlock records, synced like progress) ───── */

export const achievements = {
  get(id: string): AchievementRecord | null {
    return getCached<AchievementRecord>("achievements", id);
  },

  /** All unlocked achievements as `id → record`. */
  getAll(): Record<string, AchievementRecord> {
    const result: Record<string, AchievementRecord> = {};
    for (const [k, v] of memoryCache) {
      if (k.startsWith("achievements:")) {
        result[k.replace("achievements:", "")] = v as AchievementRecord;
      }
    }
    return result;
  },

  isUnlocked(id: string): boolean {
    return !!getCached<AchievementRecord>("achievements", id);
  },

  unlock(id: string, unlockedAt = Date.now()) {
    if (achievements.isUnlocked(id)) return;
    const record: AchievementRecord = { id, unlockedAt };
    setCached("achievements", id, record);
    idbPut("achievements", id, record).catch(console.warn);
    dispatchChange("osler-achievements-changed");
  },

  subscribe(cb: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    const handler = () => cb();
    window.addEventListener("osler-achievements-changed", handler);
    window.addEventListener("storage", handler);
    return () => {
      window.removeEventListener("osler-achievements-changed", handler);
      window.removeEventListener("storage", handler);
    };
  },
};

/* ── Notes (markdown, IndexedDB-backed) ─────────────────────────────── */

export interface NoteRecord {
  id: string;
  /** Page kind. Absent/"text" = markdown note; "drawing" = an
   *  Excalidraw sketch page (osler.excalidraw plugin). The scene itself
   *  is NOT here: it lives in plugin.data on the student's account, so
   *  sync/backup/P2P carry only this marker + title/folder/tags, and
   *  uninstalling the plugin deletes the drawings. `body` stays empty
   *  for drawings — a scene in the body would survive uninstall and
   *  leak into search/zip/sync. */
  kind?: "text" | "drawing";
  title: string;
  body: string; // markdown source
  tags: string[];
  packUid?: string;     // optional: which content pack this note belongs to
  packTitle?: string;
  questionIdx?: number; // optional: which question in the pack
  /** Which engine authored the note, so a qbank question note and a flashcard
   *  card note can be told apart and re-opened at the right source. Absent on
   *  notes written freehand in the panel. */
  engine?: EngineType;
  /** Item id WITHIN the pack. For quiz `questionIdx` already covers this, but
   *  flashcard pack files carry several cards per file, so a questionIdx alone
   *  cannot point at one of them — hence a stable string id. */
  itemId?: string;
  /** Optional user folder (noteFolders store, local-only). Rides inside the
   *  synced note record opaquely; unknown ids read as unfiled elsewhere. */
  folderId?: string | null;
  createdAt: number;
  updatedAt: number;
  /** Tombstone from notes.delete — content dropped; ranked by `updatedAt`. */
  deletedAt?: number;
  /** Set on a conflicted copy: the id of the note whose older text this holds
   *  (see notes-merge.ts). Absent on ordinary notes. */
  conflictOf?: string;
}

/* ── Note folders (nested, IndexedDB-backed, local-only) ──────────── */

export interface NoteFolderRecord {
  id: string;
  name: string;
  /** Parent folder id, or null for a root folder. */
  parentId: string | null;
  createdAt: number;
  updatedAt: number;
  /** Tombstone from noteFolders.delete — ranked by `updatedAt`. */
  deletedAt?: number;
}

async function idbGetAllFolders(): Promise<NoteFolderRecord[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    // Fresh v9 upgrades on old tabs may race the versionchange handshake —
    // fall back to an empty list instead of failing the panel load.
    if (!db.objectStoreNames.contains("noteFolders")) {
      resolve([]);
      return;
    }
    const tx = db.transaction("noteFolders", "readonly");
    const store = tx.objectStore("noteFolders");
    const req = store.getAll();
    // Coerce at the boundary: one malformed stored folder (a non-string
    // name from a buggy client or a hand-edited backup) must not crash
    // the Notes screen on every visit. See notes-merge.ts.
    req.onsuccess = () => resolve(
      (req.result ?? [])
        .map((f) => normalizeNoteFolderRecord<NoteFolderRecord>(f))
        .filter((f): f is NoteFolderRecord => f !== null),
    );
    req.onerror = () => reject(req.error);
  });
}

async function idbPutFolder(folder: NoteFolderRecord): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("noteFolders", "readwrite");
    const store = tx.objectStore("noteFolders");
    store.put(folder);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    // QuotaExceededError (strict on iOS) aborts the transaction WITHOUT a
    // request error event — without this the promise never settled and the
    // write silently hung forever.
    tx.onabort = () => reject(tx.error ?? new DOMException("Transaction aborted", "AbortError"));
  });
}

// In-memory cache for synchronous reads
let foldersCache: NoteFolderRecord[] | null = null;
const folderSubscribers = new Set<() => void>();
// Registered so a wipe clears it: it was missing from both hand-written reset
// lists, which left folder names readable after "delete all local data".
localCacheRegistry.register({ reset: () => { foldersCache = null; } });

/**
 * Cross-tab notes ping. Notes and folders live in IndexedDB behind
 * in-memory caches, and the change events above only reach the tab that
 * wrote: a second tab editing the same note was invisible to the first,
 * whose next autosave silently overwrote the other tab's text (measured
 * in Chromium, QC flows r3: stored "… TAB2-EDIT", first tab typed on with
 * no conflict banner, stored body lost the edit). The editor's
 * external-change watch can only see what the cache holds, so a write
 * also pings localStorage — the `storage` event fires in every OTHER tab
 * — and subscribers refresh their caches from IndexedDB before they are
 * called. The ping carries no note data, only that something changed.
 */
const NOTES_CROSS_TAB_PING_KEY = "osler-notes-cross-tab-ping";
let notesPingSeq = 0;
function pingNotesCrossTab(): void {
  writeLocal(NOTES_CROSS_TAB_PING_KEY, `${Date.now()}:${++notesPingSeq}`);
}

function notifyFoldersChanged() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("osler-note-folders-changed"));
  pingNotesCrossTab();
  folderSubscribers.forEach((cb) => {
    try { cb(); } catch (e) { console.warn(e); }
  });
}

async function ensureFoldersCache(): Promise<NoteFolderRecord[]> {
  if (foldersCache) return foldersCache;
  foldersCache = await idbGetAllFolders();
  return foldersCache;
}

// Start hydrating immediately
if (typeof window !== "undefined") {
  ensureFoldersCache().catch(console.warn);
}

export const noteFolders = {
  async list(): Promise<NoteFolderRecord[]> {
    const cached = await ensureFoldersCache();
    return [...cached]
      .filter((f) => !f.deletedAt)
      .sort((a, b) => a.name.localeCompare(b.name));
  },

  /** Raw view (tombstones included) — backup exports only. */
  listSync(): NoteFolderRecord[] {
    return foldersCache ? [...foldersCache].sort((a, b) => a.updatedAt - b.updatedAt) : [];
  },

  async get(id: string): Promise<NoteFolderRecord | null> {
    const cached = await ensureFoldersCache();
    return cached.find((f) => f.id === id && !f.deletedAt) ?? null;
  },

  async children(parentId: string | null): Promise<NoteFolderRecord[]> {
    const cached = await ensureFoldersCache();
    return cached
      .filter((f) => !f.deletedAt && f.parentId === parentId)
      .sort((a, b) => a.name.localeCompare(b.name));
  },

  async save(folder: NoteFolderRecord): Promise<NoteFolderRecord> {
    const existing = foldersCache?.find((f) => f.id === folder.id);
    const next: NoteFolderRecord = {
      ...folder,
      createdAt: existing?.createdAt ?? folder.createdAt ?? Date.now(),
      // Step past the stored version (see stampPast): a rename, move or
      // revive of a folder stamped by a faster clock must win the merge.
      updatedAt: stampPast(existing?.updatedAt),
    };
    await idbPutFolder(next);
    if (foldersCache) {
      const idx = foldersCache.findIndex((f) => f.id === next.id);
      if (idx >= 0) foldersCache[idx] = next;
      else foldersCache.push(next);
    } else {
      foldersCache = [next];
    }
    notifyFoldersChanged();
    return next;
  },

  async create(partial: Partial<NoteFolderRecord> = {}): Promise<NoteFolderRecord> {
    const now = Date.now();
    const folder: NoteFolderRecord = {
      id: partial.id ?? randomId(),
      name: (partial.name ?? "").trim() || "Untitled folder",
      parentId: partial.parentId ?? null,
      createdAt: now,
      updatedAt: now,
    };
    return noteFolders.save(folder);
  },

  /** Move a folder under a new parent (null = root). Refuses moves that
   *  would cycle the tree (onto itself or one of its descendants). */
  async move(id: string, parentId: string | null): Promise<boolean> {
    const cached = await ensureFoldersCache();
    const folder = cached.find((f) => f.id === id && !f.deletedAt);
    if (!folder) return false;
    if (parentId === id) return false;
    if (parentId !== null) {
      const parent = cached.find((f) => f.id === parentId && !f.deletedAt);
      if (!parent) return false;
      if (folderContains(cached, parentId, id)) return false;
    }
    if ((folder.parentId ?? null) === parentId) return true;
    await noteFolders.save({ ...folder, parentId });
    return true;
  },

  /** Delete a folder: children and member notes move up to the deleted
   *  folder's parent (or unfiled at the root), so nothing is ever lost. */
  async delete(id: string): Promise<void> {
    const cached = await ensureFoldersCache();
    const folder = cached.find((f) => f.id === id && !f.deletedAt);
    if (!folder) return;
    const upTo = folder.parentId ?? null;
    // Each record steps past its own stored version (see stampPast), not
    // one shared now: a future-stamped folder, child or member note would
    // otherwise outrank the tombstone/re-home and undo it on merge.
    const tombstoneAt = stampPast(folder.updatedAt);
    const tombstone: NoteFolderRecord = { ...folder, updatedAt: tombstoneAt, deletedAt: tombstoneAt };
    // Re-home children + member notes before notifying, so subscribers
    // never observe orphaned folderIds. Batched: the per-record save()
    // loop was one transaction AND one subscriber notify per child and
    // per member note (round 10). Notes are loaded first — deleting a
    // folder before the notes cache warmed used to leave every member
    // pointing at the deleted folder.
    const kids = (foldersCache ?? []).filter((f) => !f.deletedAt && f.parentId === id)
      .map((kid) => ({ ...kid, parentId: upTo, updatedAt: stampPast(kid.updatedAt) }));
    await idbPutRawBatch("noteFolders", [tombstone, ...kids]);
    if (foldersCache) {
      const byId = new Map([tombstone, ...kids].map((f) => [f.id, f]));
      foldersCache = foldersCache.map((f) => byId.get(f.id) ?? f);
    }
    const members = (await ensureNotesCache()).filter((n) => !n.deletedAt && n.folderId === id)
      .map((note) => ({ ...note, folderId: upTo, updatedAt: stampPast(note.updatedAt) }));
    if (members.length) {
      await idbPutRawBatch("notes", members);
      if (notesCache) {
        const byId = new Map(members.map((n) => [n.id, n]));
        notesCache = notesCache.map((n) => byId.get(n.id) ?? n);
      }
      notifyNotesChanged();
    }
    notifyFoldersChanged();
  },

  subscribe(cb: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    folderSubscribers.add(cb);
    const handler = () => cb();
    const crossTab = notesCrossTabHandler(cb);
    window.addEventListener("osler-note-folders-changed", handler);
    window.addEventListener("storage", crossTab);
    return () => {
      folderSubscribers.delete(cb);
      window.removeEventListener("osler-note-folders-changed", handler);
      window.removeEventListener("storage", crossTab);
    };
  },
};

function idbGetAllNotes(): Promise<NoteRecord[]> { return idbRetry(() => idbGetAllNotesOnce()); }

async function idbGetAllNotesOnce(): Promise<NoteRecord[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("notes", "readonly");
    const store = tx.objectStore("notes");
    const req = store.getAll();
    // Coerce at the boundary, same reason as idbGetAllFolders above.
    req.onsuccess = () => resolve(
      (req.result ?? [])
        .map((n) => normalizeNoteRecord<NoteRecord>(n))
        .filter((n): n is NoteRecord => n !== null),
    );
    req.onerror = () => reject(req.error);
  });
}

/** One transaction for many raw records (notes/noteFolders store the
 *  record itself, keyed by its id — unlike the generic {key, value}
 *  stores idbPutBatch serves). The merge paths used to await one
 *  transaction per record: a pull touching one note rewrote every note
 *  the student has, sequentially (round 10, measured 2,000 notes ->
 *  2,000 transactions for an identical pull). */
function idbPutRawBatch(storeName: string, records: Array<{ id: string }>): Promise<void> {
  return idbRetry(async () => {
    const db = await openDB();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      const store = tx.objectStore(storeName);
      for (const record of records) store.put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      // QuotaExceededError aborts without a request error event (see
      // idbPutOnce) — without this the promise never settled.
      tx.onabort = () => reject(tx.error ?? new DOMException("Transaction aborted", "AbortError"));
    });
  });
}

/** Persist a notes merge: write only the notes that actually changed
 *  (new, replaced, conflict copies, repaired records), in one
 *  transaction. Identity is the change signal — mergeNotesWithConflicts
 *  preserves it for untouched notes, including identical ones arriving
 *  again from a pull. */
async function persistMergedNotes(current: NoteRecord[], merged: NoteRecord[]): Promise<void> {
  const currentById = new Map(current.map((n) => [n.id, n]));
  const changed = merged.filter((n) => currentById.get(n.id) !== n);
  if (!changed.length && merged.length === current.length) return;
  if (changed.length) await idbPutRawBatch("notes", changed);
  notesCache = merged;
  notifyNotesChanged();
}

function idbPutNote(note: NoteRecord): Promise<void> { return idbRetry(() => idbPutNoteOnce(note)); }

async function idbPutNoteOnce(note: NoteRecord): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("notes", "readwrite");
    const store = tx.objectStore("notes");
    store.put(note);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    // QuotaExceededError (strict on iOS) aborts the transaction WITHOUT a
    // request error event — without this the promise never settled and the
    // write silently hung forever.
    tx.onabort = () => reject(tx.error ?? new DOMException("Transaction aborted", "AbortError"));
  });
}

function idbDeleteNote(id: string): Promise<void> { return idbRetry(() => idbDeleteNoteOnce(id)); }

async function idbDeleteNoteOnce(id: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("notes", "readwrite");
    const store = tx.objectStore("notes");
    store.delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    // QuotaExceededError (strict on iOS) aborts the transaction WITHOUT a
    // request error event — without this the promise never settled and the
    // write silently hung forever.
    tx.onabort = () => reject(tx.error ?? new DOMException("Transaction aborted", "AbortError"));
  });
}

// In-memory cache for synchronous reads
let notesCache: NoteRecord[] | null = null;
const notesSubscribers = new Set<() => void>();
localCacheRegistry.register({ reset: () => { notesCache = null; } });

function notifyNotesChanged() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("osler-notes-changed"));
  pingNotesCrossTab();
  notesSubscribers.forEach((cb) => {
    try { cb(); } catch (e) { console.warn(e); }
  });
}

/**
 * Re-read notes and folders from IndexedDB after another tab's ping.
 * Merged by `updatedAt`, never replaced wholesale: this tab may hold a
 * newer record whose write is still in flight, and dropping it from the
 * cache would let a later save stamp backwards over the stored copy.
 */
let notesCrossTabRefresh: Promise<void> | null = null;
let notesCrossTabDirty = false;
function refreshNotesCachesFromIdb(): Promise<void> {
  if (notesCrossTabRefresh) {
    // A ping that lands mid-refresh may describe a write the in-flight
    // IndexedDB read already snapshotted past: coalescing onto that
    // promise alone would call subscribers with the pre-write cache and
    // drop the second edit until some later ping. Mark dirty so the
    // loop below re-reads once more before anyone is called.
    notesCrossTabDirty = true;
    return notesCrossTabRefresh;
  }
  notesCrossTabRefresh = (async () => {
    do {
      notesCrossTabDirty = false;
      const [freshNotes, freshFolders] = await Promise.all([
        idbGetAllNotes().catch(() => null),
        idbGetAllFolders().catch(() => null),
      ]);
      if (freshNotes) {
        notesCache = mergeItemArraysById(notesCache ?? [], freshNotes, (n) => n.updatedAt);
      }
      if (freshFolders) {
        foldersCache = mergeItemArraysById(foldersCache ?? [], freshFolders, (f) => f.updatedAt);
      }
    } while (notesCrossTabDirty);
  })().finally(() => { notesCrossTabRefresh = null; });
  return notesCrossTabRefresh;
}

/** A `storage` handler that refreshes the caches, then calls `cb`. */
function notesCrossTabHandler(cb: () => void): (e: StorageEvent) => void {
  return (e) => {
    if (e.key !== NOTES_CROSS_TAB_PING_KEY) return;
    void refreshNotesCachesFromIdb().then(() => {
      try { cb(); } catch (err) { console.warn(err); }
    });
  };
}

async function ensureNotesCache(): Promise<NoteRecord[]> {
  if (notesCache) return notesCache;
  notesCache = await idbGetAllNotes();
  return notesCache;
}

// Start hydrating immediately
if (typeof window !== "undefined") {
  ensureNotesCache().catch(console.warn);
}

// Flush pending IndexedDB writes before the tab is hidden/closed so the
// most recent mutation (answer, session, highlight) is never lost on refresh.
if (typeof window !== "undefined") {
  const flushOnUnload = () => {
    void storage.flush();
  };
  window.addEventListener("pagehide", flushOnUnload);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushOnUnload();
  });
}

export const notes = {
  async list(): Promise<NoteRecord[]> {
    const cached = await ensureNotesCache();
    return [...cached].filter((n) => !n.deletedAt).sort((a, b) => b.updatedAt - a.updatedAt);
  },

  /** Raw view (tombstones included) — sync exports only. */
  listSync(): NoteRecord[] {
    return notesCache ? [...notesCache].sort((a, b) => b.updatedAt - a.updatedAt) : [];
  },

  /** Live count for UI stats (tombstones excluded). */
  countLive(): number {
    return notesCache ? notesCache.filter((n) => !n.deletedAt).length : 0;
  },

  async get(id: string): Promise<NoteRecord | null> {
    const cached = await ensureNotesCache();
    return cached.find((n) => n.id === id && !n.deletedAt) ?? null;
  },

  async listByPack(packUid: string): Promise<NoteRecord[]> {
    const cached = await ensureNotesCache();
    return cached
      .filter((n) => n.packUid === packUid && !n.deletedAt)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  },

  async save(note: NoteRecord): Promise<NoteRecord> {
    const existing = notesCache?.find((n) => n.id === note.id);
    const next: NoteRecord = {
      ...note,
      createdAt: existing?.createdAt ?? note.createdAt ?? Date.now(),
      // Step past the stored version (see stampPast): an edit or revive
      // of a note stamped by a faster clock must win the merge, not
      // revert on the next pull.
      updatedAt: stampPast(existing?.updatedAt),
    };
    await idbPutNote(next);
    if (notesCache) {
      const idx = notesCache.findIndex((n) => n.id === next.id);
      if (idx >= 0) notesCache[idx] = next;
      else notesCache.push(next);
    } else {
      notesCache = [next];
    }
    notifyNotesChanged();
    return next;
  },

  /**
   * Batch save: one IndexedDB transaction and one change notification for
   * the whole set. The bulk move paths used to await `save` per note, so
   * filing N notes cost N transactions and N subscriber notifications -
   * each one re-rendering the notes surfaces and re-sorting the list.
   * Same per-record rules as `save` (createdAt preserved, updatedAt
   * stepped past each note's stored version — see stampPast).
   */
  async saveMany(toSave: NoteRecord[]): Promise<void> {
    if (!toSave.length) return;
    const now = Date.now();
    const byId = new Map((notesCache ?? []).map((n) => [n.id, n]));
    const next = toSave.map((note) => ({
      ...note,
      createdAt: byId.get(note.id)?.createdAt ?? note.createdAt ?? now,
      updatedAt: stampPast(byId.get(note.id)?.updatedAt),
    }));
    await idbPutRawBatch("notes", next);
    if (notesCache) {
      const idxById = new Map(notesCache.map((n, i) => [n.id, i]));
      for (const note of next) {
        const idx = idxById.get(note.id);
        if (idx != null) notesCache[idx] = note;
        else { idxById.set(note.id, notesCache.length); notesCache.push(note); }
      }
    } else {
      notesCache = next;
    }
    notifyNotesChanged();
  },

  /** Batch tombstone: one transaction, one notification (see saveMany). */
  async deleteMany(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const byId = new Map((notesCache ?? []).map((n) => [n.id, n]));
    const tombstones: NoteRecord[] = [];
    for (const id of new Set(ids)) {
      const existing = byId.get(id);
      if (existing && !existing.deletedAt) {
        // Each tombstone steps past its own note (see stampPast), not
        // one shared now a future-stamped note would outrank.
        const at = stampPast(existing.updatedAt);
        tombstones.push({ ...existing, title: "", body: "", tags: [], updatedAt: at, deletedAt: at });
      }
    }
    if (tombstones.length) {
      await idbPutRawBatch("notes", tombstones);
      if (notesCache) {
        const idxById = new Map(notesCache.map((n, i) => [n.id, i]));
        for (const tombstone of tombstones) {
          const idx = idxById.get(tombstone.id);
          if (idx != null) notesCache[idx] = tombstone;
          else notesCache.push(tombstone);
        }
      }
    }
    notifyNotesChanged();
  },

  async delete(id: string): Promise<void> {
    // Tombstone instead of removing: notes merge per-key by updatedAt, so a
    // plain delete would be resurrected by the next pull from a device that
    // still holds the note. The stamp steps past the note's own version
    // (see stampPast) so a faster clock's stamp cannot outrank the delete.
    const existing = notesCache?.find((n) => n.id === id);
    if (existing && !existing.deletedAt) {
      const at = stampPast(existing.updatedAt);
      const tombstone: NoteRecord = { ...existing, title: "", body: "", tags: [], updatedAt: at, deletedAt: at };
      await idbPutNote(tombstone);
      if (notesCache) {
        const idx = notesCache.findIndex((n) => n.id === id);
        if (idx >= 0) notesCache[idx] = tombstone;
        else notesCache.push(tombstone);
      }
    }
    notifyNotesChanged();
  },

  async create(partial: Partial<NoteRecord> = {}): Promise<NoteRecord> {
    const now = Date.now();
    const note: NoteRecord = {
      id: partial.id ?? randomId(),
      kind: partial.kind === "drawing" ? "drawing" : undefined,
      title: partial.title ?? "Untitled note",
      body: partial.body ?? "",
      tags: partial.tags ?? [],
      packUid: partial.packUid,
      packTitle: partial.packTitle,
      questionIdx: partial.questionIdx,
      engine: partial.engine,
      itemId: partial.itemId,
      folderId: partial.folderId ?? null,
      createdAt: now,
      updatedAt: now,
    };
    return notes.save(note);
  },

  subscribe(cb: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    notesSubscribers.add(cb);
    const handler = () => cb();
    const crossTab = notesCrossTabHandler(cb);
    window.addEventListener("osler-notes-changed", handler);
    window.addEventListener("storage", crossTab);
    return () => {
      notesSubscribers.delete(cb);
      window.removeEventListener("osler-notes-changed", handler);
      window.removeEventListener("storage", crossTab);
    };
  },
};

/* ── Quiz Settings (persisted user prefs for QBank view) ─────────────── */

export type QuestionAlign = "left" | "center" | "right";
export type ExplanationMode = "split" | "continuous"; // split = 2-page, continuous = single scroll
/** QBank session skin — the standard Osler view, the UrWorld runner, or the
 *  NBME theme inside that same UrWorld runner (same session, same rules;
 *  only the chrome changes — see urworld-router.tsx). */
export type QuizInterfaceMode = "osler" | "urworld" | "nbme";

/**
 * Read a stored interface mode, migrating the pre-rename saved value.
 * The legacy literal below is the ONE place the old third-party name may
 * appear in the codebase (scripts/audit-trademark-names.mjs allows exactly
 * this line): students who chose that skin before the rename to UrWorld
 * keep their preference instead of silently falling back to Osler.
 */
export function normalizeQuizInterfaceMode(value: unknown): QuizInterfaceMode {
  if (value === "nbme") return "nbme";
  // trademark-audit: legacy-migration
  if (value === "urworld" || value === "uworld") return "urworld";
  return "osler";
}

/**
 * Fast or full written grading. Declared here rather than imported from
 * grading.ts: grading.ts already imports this module for WrittenEvaluation, and
 * a cycle between the two is worse than one duplicated string union. The two
 * are checked against each other by scripts/test-grading.mjs.
 */
/**
 * `fast` and `full` are the text-model paths. `decisions` is the Decisions API:
 * calibrated probabilities, zero output tokens. It is a value a student's
 * setting can hold, and it IS the default - see DEFAULT_WRITTEN_GRADE_MODE.
 */
export type WrittenGradeMode = "fast" | "full" | "decisions";

export interface QuizSettings {
  fontFamily: "system" | "serif" | "sans" | "mono";
  fontSize: number;
  fontWeight: number; // 400 | 500 | 600 | 700
  lineHeight: number;
  textAffectsChoices: boolean;
  autoSubmit: boolean;       // tutor mode: auto-reveal on choice select
  autoAdvance: boolean;      // tutor mode: jump to next question after answering
  allowRetry: boolean;       // tutor mode: show the retry-question button after answering (off: forces forward-only discipline)
  confirmFinish: boolean;    // confirm before ending the test
  timerWarnSec: number;      // timed-mode danger threshold in seconds
  explanationMode: ExplanationMode;
  questionAlign: QuestionAlign;
  /** Question-column fraction of the desktop split view (0.3–0.75). */
  splitRatio: number;
  /** Split mode only: the explanation sidebar folds to a rail and follows mouse
   *  proximity; touch devices drive it with a manual toggle. Default false. */
  proximitySidebar: boolean;
  /**
   * Scroll between the questions with the vertical snap gallery (one
   * question per page). Default true — the gallery is what the quiz has
   * always used. Turn it off for one question at a time, moved with the
   * next/previous buttons.
   */
  scrolling: boolean;
  /**
   * Default answer to the retake popup's question: do a newer attempt
   * override the old wrong/flagged state, or accumulate it?
   */
  progressResolution: ProgressResolution;
  /** Session UI skin. Defaults to Osler; UrWorld and its NBME theme are user choices. */
  interfaceMode: QuizInterfaceMode;
  /** Selected plugin quiz theme, "pluginId:themeId", or null. Installing a
   *  plugin never selects its theme; the student picks it explicitly. */
  pluginQuizTheme: string | null;
  /**
   * How AI marks a written answer. "decisions" (the Decisions API) is the
   * default for every student; "fast" asks the text model for the score and
   * rubric decisions only, and "full" adds strengths, gaps and feedback. An
   * explicit stored choice is kept; an unset value reads as the instance
   * default, itself defaulting to decisions.
   */
  writtenGradeMode: WrittenGradeMode;
}

export const DEFAULT_QUIZ_SETTINGS: QuizSettings = {
  fontFamily: "system",
  fontSize: 17,
  fontWeight: 700,
  lineHeight: 1.7,
  textAffectsChoices: false,
  autoSubmit: true,
  autoAdvance: false,
  allowRetry: false,
  confirmFinish: true,
  timerWarnSec: 300,
  explanationMode: "split",
  questionAlign: "left",
  splitRatio: 0.55,
  proximitySidebar: false,
  scrolling: true,
  progressResolution: "override",
  interfaceMode: "osler",
  pluginQuizTheme: null,
  writtenGradeMode: "decisions",
};

function getDefaultQuestionAlign(): QuestionAlign {
  if (typeof window !== "undefined") {
    try {
      const uiLang = readLocal("osler-ui-lang");
      if (uiLang === "ar") return "right";
    } catch {}
  }
  return "left";
}

/** Instance default for written grading (`defaults.ai.writtenGradeMode`). */
function defaultWrittenGradeMode(): WrittenGradeMode {
  try {
    const mode = getConfig().defaults.ai.writtenGradeMode;
    return mode === "fast" || mode === "full" ? mode : "decisions";
  } catch {
    return "decisions";
  }
}

/** Quiz settings for a student with no save yet, instance defaults applied. */
function freshQuizSettings(): QuizSettings {
  return {
    ...DEFAULT_QUIZ_SETTINGS,
    questionAlign: getDefaultQuestionAlign(),
    writtenGradeMode: defaultWrittenGradeMode(),
  };
}

const QUIZ_SETTINGS_KEY = "quiz-settings-v1";
const QUIZ_SETTINGS_EVENT = "osler-quiz-settings-changed";
const quizSettingsSubscribers = new Set<() => void>();

let cachedQuizSettings: QuizSettings | null = null;
let quizSettingsHydrated = false;
localCacheRegistry.register({ reset: () => { cachedQuizSettings = null; quizSettingsHydrated = false; } });

async function hydrateQuizSettings(): Promise<void> {
  if (quizSettingsHydrated) return;
  try {
    const raw = await idbGet<QuizSettings>("settings", QUIZ_SETTINGS_KEY);
    cachedQuizSettings = raw
      ? { ...DEFAULT_QUIZ_SETTINGS, ...raw }
      : freshQuizSettings();
    // Fix any invalid weight values from older saves
    const validWeights = [400, 500, 600, 700];
    if (!validWeights.includes(cachedQuizSettings.fontWeight)) {
      cachedQuizSettings.fontWeight = 400;
    }
    // Older saves predate the resizable split — repair missing/invalid ratios.
    if (typeof cachedQuizSettings.splitRatio !== "number" || !Number.isFinite(cachedQuizSettings.splitRatio)) {
      cachedQuizSettings.splitRatio = DEFAULT_QUIZ_SETTINGS.splitRatio;
    }
    // Older saves predate the progress resolution — repair to override.
    if (cachedQuizSettings.progressResolution !== "accumulate") {
      cachedQuizSettings.progressResolution = "override";
    }
    // Older saves predate the interface skin, or carry the pre-rename
    // value — normalize (legacy choice migrates to UrWorld, junk to Osler).
    cachedQuizSettings.interfaceMode = normalizeQuizInterfaceMode(
      (raw as { interfaceMode?: unknown } | null)?.interfaceMode,
    );
    cachedQuizSettings.pluginQuizTheme =
      typeof raw?.pluginQuizTheme === "string" && raw.pluginQuizTheme.includes(":")
        ? raw.pluginQuizTheme : null;
    // A save that predates the grading mode (or carries junk) has made no
    // choice, so it reads as the instance default
    // (`defaults.ai.writtenGradeMode`, itself defaulting to decisions). An
    // explicit student choice is stored as "fast"/"full"/"decisions" and is
    // kept - discarding "decisions" here would silently un-choose it on reload.
    if (
      raw?.writtenGradeMode !== "full" &&
      raw?.writtenGradeMode !== "fast" &&
      raw?.writtenGradeMode !== "decisions"
    ) {
      cachedQuizSettings.writtenGradeMode = defaultWrittenGradeMode();
    }
    // Only now is the store hydrated. Setting this before the read meant a
    // failed read latched: the defaults below became the student's settings for
    // the rest of the session, with no retry until a reload.
    quizSettingsHydrated = true;
  } catch (e) {
    // No fabricated defaults: `getSync()` already renders defaults when
    // nothing is loaded, and leaving the flag false lets the next read retry.
    console.warn("Failed to hydrate quiz settings:", e);
  }
}

if (typeof window !== "undefined") {
  hydrateQuizSettings().catch(console.warn);
}

export const quizSettings = {
  getSync(): QuizSettings {
    if (!cachedQuizSettings) return freshQuizSettings();
    return { ...cachedQuizSettings };
  },

  async get(): Promise<QuizSettings> {
    await hydrateQuizSettings();
    return quizSettings.getSync();
  },

  async save(patch: Partial<QuizSettings>): Promise<QuizSettings> {
    await hydrateQuizSettings();
    const next: QuizSettings = {
      ...(cachedQuizSettings ?? freshQuizSettings()),
      ...patch,
    };
    // A restored backup / synced save can still carry the pre-rename value.
    next.interfaceMode = normalizeQuizInterfaceMode(next.interfaceMode);
    await idbPut("settings", QUIZ_SETTINGS_KEY, next);
    cachedQuizSettings = next;
    setCached("settings", QUIZ_SETTINGS_KEY, next);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(QUIZ_SETTINGS_EVENT));
      window.dispatchEvent(new CustomEvent("osler-settings-changed"));
      quizSettingsSubscribers.forEach((cb) => {
        try { cb(); } catch (e) { console.warn(e); }
      });
    }
    return next;
  },

  async reset(examMode = false): Promise<QuizSettings> {
    return quizSettings.save(resetPatch(freshQuizSettings(), examMode));
  },

  subscribe(cb: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    quizSettingsSubscribers.add(cb);
    const handler = () => cb();
    window.addEventListener(QUIZ_SETTINGS_EVENT, handler);
    return () => {
      quizSettingsSubscribers.delete(cb);
      window.removeEventListener(QUIZ_SETTINGS_EVENT, handler);
    };
  },
};

/* ── Flashcard Settings (card typography + scheduler) ─────────────────── */

/**
 * Card text alignment is LOGICAL, not physical. QBank's `QuestionAlign` is
 * `left | center | right`, which means an Arabic card set to "left" renders
 * flush against the wrong edge. `start` follows the content's own `dir`, so a
 * card never needs to know which language the reader picked.
 */
export type CardTextAlign = "start" | "center" | "justify";
export type CardWidth = "narrow" | "medium" | "wide";
export type CardFontFamily = "system" | "serif" | "sans" | "mono";

export interface FlashcardSettings {
  /* Typography */
  fontFamily: CardFontFamily;
  fontSize: number;
  fontWeight: number; // 400 | 500 | 600 | 700
  lineHeight: number;
  textAlign: CardTextAlign;
  /* Layout */
  cardWidth: CardWidth;
  imageScale: number;
  /* Behaviour */
  showIntervals: boolean;
  showKeyboardHints: boolean;
  /** Spaced-repetition parameters. See `@/lib/osler/srs`. */
  scheduler: SchedulerConfig;
}

export const FLASH_FONT_SIZE_MIN = 14;
export const FLASH_FONT_SIZE_MAX = 34;
export const FLASH_LINE_HEIGHT_MIN = 1.2;
export const FLASH_LINE_HEIGHT_MAX = 2.4;
export const FLASH_IMAGE_SCALE_MIN = 0.7;
export const FLASH_IMAGE_SCALE_MAX = 1.4;

/** Bounds for every scheduler knob the settings panel exposes. A value outside
 *  these is not cosmetic: `fuzzPercent: 40` randomises an interval by ±40%,
 *  and a negative relearn delay puts a card permanently in the past. */
export const SCHEDULER_BOUNDS: Record<keyof SchedulerConfig, [number, number]> = {
  startingEase: [1.8, 3.0],
  minEase: [1.3, 1.8],
  maxEase: [2.5, 3.5],
  lapseEasePenalty: [0.05, 0.5],
  hardEasePenalty: [0, 0.4],
  easyEaseBonus: [0, 0.4],
  hardMultiplier: [1.0, 1.6],
  easyBonus: [1.0, 1.6],
  relearnMinutes: [1, 60],
  hardDays: [1, 10],
  graduatingDays: [1, 10],
  easyDays: [2, 21],
  maxIntervalDays: [30, 1095],
  fuzzPercent: [0, 0.2],
  fuzzAfterReps: [1, 6],
};

export const DEFAULT_FLASHCARD_SETTINGS: FlashcardSettings = {
  fontFamily: "system",
  fontSize: 22,
  fontWeight: 500,
  lineHeight: 1.6,
  textAlign: "center",
  cardWidth: "wide",
  imageScale: 1,
  showIntervals: true,
  showKeyboardHints: true,
  scheduler: { ...DEFAULT_SCHEDULER_CONFIG },
};

const FLASHCARD_SETTINGS_KEY = "flashcard-settings-v1";
const FLASHCARD_SETTINGS_EVENT = "osler-flashcard-settings-changed";
const flashcardSettingsSubscribers = new Set<() => void>();

let cachedFlashcardSettings: FlashcardSettings | null = null;
let flashcardSettingsHydrated = false;
// Missing from both reset lists too: flashcard settings survived a full wipe.
localCacheRegistry.register({ reset: () => { cachedFlashcardSettings = null; flashcardSettingsHydrated = false; } });

/**
 * Clamp every field back into range and re-merge the nested scheduler against
 * its defaults. A settings object read from IndexedDB can predate a field, or
 * carry a value an older UI wrote, and a bad clamp here would otherwise reach
 * `schedule()` — a `fontSize: 0` is invisible but a `fuzzPercent: 40` is a
 * scheduling bug.
 */
function sanitizeFlashcardSettings(raw: Partial<FlashcardSettings> | null | undefined): FlashcardSettings {
  const merged = { ...DEFAULT_FLASHCARD_SETTINGS, ...(raw ?? {}) };
  const clamp = (v: number, min: number, max: number, fallback: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  const scheduler = { ...DEFAULT_SCHEDULER_CONFIG, ...(raw?.scheduler ?? {}) };
  for (const key of Object.keys(SCHEDULER_BOUNDS) as (keyof SchedulerConfig)[]) {
    const [min, max] = SCHEDULER_BOUNDS[key];
    scheduler[key] = clamp(scheduler[key], min, max, DEFAULT_SCHEDULER_CONFIG[key]);
  }
  return {
    ...merged,
    scheduler,
    fontSize: Math.round(clamp(merged.fontSize, FLASH_FONT_SIZE_MIN, FLASH_FONT_SIZE_MAX, DEFAULT_FLASHCARD_SETTINGS.fontSize)),
    fontWeight: [400, 500, 600, 700].includes(merged.fontWeight) ? merged.fontWeight : 500,
    lineHeight: Math.round(clamp(merged.lineHeight, FLASH_LINE_HEIGHT_MIN, FLASH_LINE_HEIGHT_MAX, DEFAULT_FLASHCARD_SETTINGS.lineHeight) * 10) / 10,
    imageScale: Math.round(clamp(merged.imageScale, FLASH_IMAGE_SCALE_MIN, FLASH_IMAGE_SCALE_MAX, 1) * 100) / 100,
    showIntervals: merged.showIntervals !== false,
    showKeyboardHints: merged.showKeyboardHints !== false,
  };
}

async function hydrateFlashcardSettings(): Promise<void> {
  if (flashcardSettingsHydrated) return;
  try {
    cachedFlashcardSettings = sanitizeFlashcardSettings(
      await idbGet<Partial<FlashcardSettings>>("settings", FLASHCARD_SETTINGS_KEY),
    );
    flashcardSettingsHydrated = true;
  } catch (e) {
    // Same as quiz settings: hydrated only on success, so a transient read
    // failure retries instead of latching defaults for the session.
    console.warn("Failed to hydrate flashcard settings:", e);
  }
}

if (typeof window !== "undefined") {
  hydrateFlashcardSettings().catch(console.warn);
}

/** The scheduler parameters a review should use right now. Read synchronously by
 *  `recordReview`, so it must never await. */
export function flashcardSchedulerConfig(): SchedulerConfig {
  return (cachedFlashcardSettings ?? DEFAULT_FLASHCARD_SETTINGS).scheduler;
}

export const flashcardSettings = {
  getSync(): FlashcardSettings {
    return cachedFlashcardSettings
      ? { ...cachedFlashcardSettings, scheduler: { ...cachedFlashcardSettings.scheduler } }
      : { ...DEFAULT_FLASHCARD_SETTINGS, scheduler: { ...DEFAULT_SCHEDULER_CONFIG } };
  },

  async get(): Promise<FlashcardSettings> {
    await hydrateFlashcardSettings();
    return flashcardSettings.getSync();
  },

  async save(patch: Partial<FlashcardSettings>): Promise<FlashcardSettings> {
    await hydrateFlashcardSettings();
    // Nested merge: patching typography must not silently reset the scheduler.
    const next = sanitizeFlashcardSettings({
      ...flashcardSettings.getSync(),
      ...patch,
      scheduler: { ...flashcardSettings.getSync().scheduler, ...(patch.scheduler ?? {}) },
    });
    await idbPut("settings", FLASHCARD_SETTINGS_KEY, next);
    cachedFlashcardSettings = next;
    setCached("settings", FLASHCARD_SETTINGS_KEY, next);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(FLASHCARD_SETTINGS_EVENT));
      window.dispatchEvent(new CustomEvent("osler-settings-changed"));
      flashcardSettingsSubscribers.forEach((cb) => {
        try { cb(); } catch (e) { console.warn(e); }
      });
    }
    return next;
  },

  async reset(): Promise<FlashcardSettings> {
    return flashcardSettings.save({ ...DEFAULT_FLASHCARD_SETTINGS, scheduler: { ...DEFAULT_SCHEDULER_CONFIG } });
  },

  subscribe(cb: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    flashcardSettingsSubscribers.add(cb);
    const handler = () => cb();
    window.addEventListener(FLASHCARD_SETTINGS_EVENT, handler);
    return () => {
      flashcardSettingsSubscribers.delete(cb);
      window.removeEventListener(FLASHCARD_SETTINGS_EVENT, handler);
    };
  },
};

/* ── Daily Goal (configurable questions target per day) ──────────────── */

export interface DailyGoalSettings {
  target: number;
}

export const DEFAULT_DAILY_GOAL: DailyGoalSettings = {
  target: 50,
};

/** The one range every goal surface offers (dialog, settings, onboarding).
 *  It lives here, at the write boundary, because the three surfaces used to
 *  disagree: the dialog saved 1000, onboarding saved 1, and settings would
 *  not let the field be cleared. A target outside the range is clamped on
 *  the way in and on the way out, so no screen can show a goal another
 *  screen calls invalid. */
export const DAILY_GOAL_MIN = 5;
export const DAILY_GOAL_MAX = 500;

function clampDailyGoalTarget(target: number): number {
  return Math.min(DAILY_GOAL_MAX, Math.max(DAILY_GOAL_MIN, Math.round(target)));
}

/** The one normalisation every goal entry point runs: a synced, imported,
 *  exported or cached value is untrusted (an older device saved 1000, a
 *  backup can carry anything), so the range is enforced where the value
 *  crosses, not only where a surface saves it. Anything that is not a
 *  positive finite number reads as the default, matching the local reads. */
function normalizeDailyGoalSettings(value: unknown): DailyGoalSettings {
  const target = (value as DailyGoalSettings | null)?.target;
  return typeof target === "number" && Number.isFinite(target) && target > 0
    ? { target: clampDailyGoalTarget(target) }
    : { ...DEFAULT_DAILY_GOAL };
}

export const DAILY_GOAL_SETTINGS_KEY = "daily-goal-settings-v1";
export const DAILY_GOAL_EVENT = "osler-daily-goal-changed";
export const dailyGoalSubscribers = new Set<() => void>();

let cachedDailyGoal: DailyGoalSettings | null = null;
let dailyGoalHydrated = false;
localCacheRegistry.register({ reset: () => { cachedDailyGoal = null; dailyGoalHydrated = false; } });

// Fast initial synchronous read from localStorage if present
if (typeof window !== "undefined") {
  try {
    const raw = readLocal(DAILY_GOAL_SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.target === "number" && parsed.target > 0) {
        cachedDailyGoal = normalizeDailyGoalSettings(parsed);
      }
    }
  } catch {}
}

async function hydrateDailyGoal(): Promise<void> {
  if (dailyGoalHydrated) return;
  try {
    const raw = await idbGet<DailyGoalSettings>("settings", DAILY_GOAL_SETTINGS_KEY);
    if (raw && typeof raw.target === "number" && raw.target > 0) {
      cachedDailyGoal = normalizeDailyGoalSettings(raw);
    } else if (!cachedDailyGoal) {
      cachedDailyGoal = { ...DEFAULT_DAILY_GOAL };
    }
    dailyGoalHydrated = true;
  } catch (e) {
    console.warn("Failed to hydrate daily goal settings:", e);
  }
}

if (typeof window !== "undefined") {
  hydrateDailyGoal().catch(console.warn);
}

export const dailyGoal = {
  getSync(): DailyGoalSettings {
    if (!cachedDailyGoal) {
      const fromCache = getCached<DailyGoalSettings>("settings", DAILY_GOAL_SETTINGS_KEY);
      if (fromCache) cachedDailyGoal = normalizeDailyGoalSettings(fromCache);
    }
    // Normalise on the way out too: a cache filled by any path that did
    // not normalise must still never hand a screen an out-of-range goal.
    // An empty cache stays empty, so a later hydrate/import is still seen.
    if (!cachedDailyGoal) return { ...DEFAULT_DAILY_GOAL };
    cachedDailyGoal = normalizeDailyGoalSettings(cachedDailyGoal);
    return { ...cachedDailyGoal };
  },

  async get(): Promise<DailyGoalSettings> {
    await hydrateDailyGoal();
    return dailyGoal.getSync();
  },

  async save(patch: Partial<DailyGoalSettings>): Promise<DailyGoalSettings> {
    await hydrateDailyGoal();
    const current = normalizeDailyGoalSettings(cachedDailyGoal);
    const target = patch.target != null && Number.isFinite(patch.target) && patch.target > 0
      ? clampDailyGoalTarget(patch.target)
      : current.target;
    const next: DailyGoalSettings = { target };
    // Persist first. If the write is refused the goal has not changed, so the
    // cache must not move either: a cached goal that storage does not hold
    // shows the new target on every screen until the next reload reverts it.
    await idbPut("settings", DAILY_GOAL_SETTINGS_KEY, next);
    cachedDailyGoal = next;
    setCached("settings", DAILY_GOAL_SETTINGS_KEY, next);
    writeLocal(DAILY_GOAL_SETTINGS_KEY, JSON.stringify(next));
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(DAILY_GOAL_EVENT));
      window.dispatchEvent(new CustomEvent("osler-settings-changed"));
      dailyGoalSubscribers.forEach((cb) => {
        try { cb(); } catch (e) { console.warn(e); }
      });
    }
    return next;
  },

  async reset(): Promise<DailyGoalSettings> {
    return dailyGoal.save(DEFAULT_DAILY_GOAL);
  },

  subscribe(cb: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    dailyGoalSubscribers.add(cb);
    const handler = () => cb();
    window.addEventListener(DAILY_GOAL_EVENT, handler);
    return () => {
      dailyGoalSubscribers.delete(cb);
      window.removeEventListener(DAILY_GOAL_EVENT, handler);
    };
  },
};

/* ── Streak (daily consecutive-day tracking) ─────────────────────────── */

/**
 * Returns the UTC date string (YYYY-MM-DD) for a given timestamp.
 * All streak logic is anchored to UTC midnight to be timezone-agnostic.
 */
function toUtcDay(ts: number): string {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function todayUtc(): string {
  return toUtcDay(Date.now());
}

/** Build the union of all days on which ≥1 question was answered. */
function collectActiveDaysFromCache(): Set<string> {
  const days = new Set<string>();
  for (const [k, v] of memoryCache) {
    if (k.startsWith("progress:")) {
      const r = v as QuestionRecord;
      if (r && r.deletedAt != null) continue; // cleared records are tombstones, not activity
      if (r?.timestamp) days.add(toUtcDay(r.timestamp));
    } else if (k.startsWith("flashcardReviews:")) {
      const r = v as FlashcardReviewRecord;
      if (r && r.deletedAt != null) continue;
      if (r?.lastReviewed) days.add(toUtcDay(r.lastReviewed));
    }
  }
  return days;
}

export interface StreakData {
  /** Current consecutive-day streak count (with 48h restore window). */
  current: number;
  /** All-time longest streak. */
  longest: number;
  /** Set of YYYY-MM-DD strings on which the user was active. */
  activeDays: Set<string>;
  /** Whether the user has been active today (or in the last 24h). */
  activeToday: boolean;
  /**
   * Epoch ms deadline by which the user must study to keep `current` alive,
   * or null when the streak is safe (active today) or already broken.
   * The restore window spans 48h from UTC midnight of the first missed day,
   * so the user can skip one full day and still have all of the next day
   * to restore the chain.
   */
  restoreDeadlineMs: number | null;
}

export interface DailyActivity {
  /** YYYY-MM-DD */
  date: string;
  /** Questions answered on this date. */
  count: number;
}

export const streak = {
  /**
   * Compute streak metrics from the in-memory cache.
   *
   * Restore window: a gap of exactly 1 missed day is tolerated when computing
   * the current streak — the user has a 48h window (from UTC midnight of the
   * first missed day) to study before the streak breaks. Concretely: skip one
   * full day and you can still restore on the next day.
   *
   * Concretely: when walking backwards an isolated missing day is skipped
   * and the chain breaks on the second consecutive miss. Each isolated gap
   * is its own restore window: the old one-skip-ever walk truncated the
   * chain at the second gap in its history, so a student who missed one
   * day in month one and one in month three watched the streak drop on
   * the day they studied — inside the window the banner had promised.
   */
  compute(): StreakData {
    const activeDays = collectActiveDaysFromCache();
    const today = todayUtc();
    const activeToday = activeDays.has(today);

    if (activeDays.size === 0)
      return { current: 0, longest: 0, activeDays, activeToday: false, restoreDeadlineMs: null };

    // Sort all active days ascending.
    const sorted = Array.from(activeDays).sort();

    // ── Compute longest streak (no grace window for all-time best) ──────
    let longest = 1;
    let run = 1;
    for (let i = 1; i < sorted.length; i++) {
      const prev = new Date(sorted[i - 1] + "T00:00:00Z");
      const curr = new Date(sorted[i] + "T00:00:00Z");
      const diffDays = Math.round((curr.getTime() - prev.getTime()) / 86_400_000);
      if (diffDays === 1) {
        run++;
        longest = Math.max(longest, run);
      } else {
        run = 1;
      }
    }

    // ── Compute current streak (with 48h restore window) ────────────────
    // Walk backwards from today, skipping isolated missing days (each one
    // a restore window that was met) and breaking on two consecutive
    // misses. The starting cursor is "today" — if the user hasn't studied
    // today the window covers that gap.
    let current = 0;
    let consecutiveMissed = 0;
    let cursorMs = new Date(today + "T00:00:00Z").getTime();
    // A day that has not been studied *yet* is not a miss, so step over it
    // rather than letting the loop count it toward a break.
    if (!activeToday) cursorMs -= 86_400_000;
    // Bound the walk by the earliest active day, not a fixed iteration
    // count: a streak longer than the old 366-step cap read as capped.
    const earliestMs = new Date(sorted[0] + "T00:00:00Z").getTime();

    while (cursorMs >= earliestMs) {
      const dayStr = toUtcDay(cursorMs);
      if (activeDays.has(dayStr)) {
        current++;
        consecutiveMissed = 0;
      } else if (++consecutiveMissed >= 2) {
        break;
      }
      cursorMs -= 86_400_000;
    }

    // ── Restore deadline ─────────────────────────────────────────────────
    // When the streak is alive but today is still empty, the user has until
    // 48h after UTC midnight of the first missed day to study. Anchoring at
    // midnight (not "now") keeps the deadline stable across refreshes.
    let restoreDeadlineMs: number | null = null;
    if (!activeToday && current > 0) {
      let lastActive: string | null = null;
      for (const d of sorted) {
        if (d < today) lastActive = d;
        else break;
      }
      if (lastActive) {
        const firstMissedMs = new Date(lastActive + "T00:00:00Z").getTime() + 86_400_000;
        const deadline = firstMissedMs + 2 * 86_400_000;
        if (deadline > Date.now()) restoreDeadlineMs = deadline;
      }
    }

    return { current, longest, activeDays, activeToday, restoreDeadlineMs };
  },

  /**
   * Return per-day question counts for the last `days` calendar days
   * (including today), sorted oldest → newest.
   */
  dailyActivity(days: number): DailyActivity[] {
    const counts = new Map<string, number>();
    // Seed all days with 0 so the chart always has a full range.
    for (let i = days - 1; i >= 0; i--) {
      counts.set(toUtcDay(Date.now() - i * 86_400_000), 0);
    }
    for (const [k, v] of memoryCache) {
      if (k.startsWith("progress:")) {
        const r = v as QuestionRecord;
        if (r && r.deletedAt != null) continue;
        if (r?.timestamp) {
          const day = toUtcDay(r.timestamp);
          if (counts.has(day)) counts.set(day, (counts.get(day) ?? 0) + 1);
        }
      } else if (k.startsWith("flashcardReviews:")) {
        const r = v as FlashcardReviewRecord;
        if (r && r.deletedAt != null) continue;
        if (r?.lastReviewed) {
          const day = toUtcDay(r.lastReviewed);
          if (counts.has(day)) counts.set(day, (counts.get(day) ?? 0) + 1);
        }
      }
    }
    return Array.from(counts.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, count]) => ({ date, count }));
  },

  /**
   * Return counts of questions answered today (UTC date matching streak logic).
   */
  todayCount(): { total: number; qbank: number; flashcards: number; correct: number } {
    const today = todayUtc();
    let qbank = 0;
    let flashcards = 0;
    let correct = 0;
    for (const [k, v] of memoryCache) {
      if (k.startsWith("progress:")) {
        const r = v as QuestionRecord;
        if (r && r.deletedAt != null) continue;
        if (r?.timestamp && toUtcDay(r.timestamp) === today) {
          qbank++;
          if (r.correct) correct++;
        }
      } else if (k.startsWith("flashcardReviews:")) {
        const r = v as FlashcardReviewRecord;
        if (r && r.deletedAt != null) continue;
        if (r?.lastReviewed && toUtcDay(r.lastReviewed) === today) {
          flashcards++;
        }
      }
    }
    return {
      total: qbank + flashcards,
      qbank,
      flashcards,
      correct,
    };
  },

  /** Subscribe to any data changes that may affect streak (progress + flashcards). */
  subscribe(cb: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    const handler = () => cb();
    window.addEventListener("osler-progress-changed", handler);
    window.addEventListener("osler-flashcard-changed", handler);
    window.addEventListener("osler-hydrated", handler);
    return () => {
      window.removeEventListener("osler-progress-changed", handler);
      window.removeEventListener("osler-flashcard-changed", handler);
      window.removeEventListener("osler-hydrated", handler);
    };
  },
};

// Run migration on load
if (typeof window !== "undefined") {
  openDB().then(() => {
    migrateFromLocalStorage().catch(console.warn);
  }).catch(console.warn);
}
