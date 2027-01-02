/**
 * Notification center — new-content alerts, ticket status updates, and admin
 * announcements.
 *
 * Local-first: notifications live in the `settings` IndexedDB store. Keys are
 * account-scoped and the settings merge is per notification/state record, so
 * read and dismiss operations converge across the user's own devices.
 *
 * Sources (no worker changes required):
 * - New content: the content-version stamp moves on every publish — but it
 *   also moves on typo fixes and hotfixes, so a stamp move alone is NOT an
 *   alert. The pack roster (manifest leaf uids) is diffed against the last
 *   snapshot instead: only genuinely new packs raise one alert, fixes to
 *   known packs stay silent. Snapshots are monotonic (union) and per-device.
  * - Ticket updates: `listMyTickets()` receipts are diffed against a snapshot;
  *   a status change or a fresh admin reply raises one alert per thread.
 * - Announcements: admins publish `content-files/notifications/
 *   announcements.json` through the existing R2 upload endpoint; students
 *   fetch it through `/v1/content/`, where the worker answers per reader —
 *   a single-user (`targetUsername`) entry is only ever sent to that
 *   account, never in the broadcast every guest can read.
 */

import { readLocal, writeLocal } from "@/lib/osler/local";
import { getConfig, enabledEngines } from "@/lib/osler/config";
import { readCloudSession } from "@/lib/osler/cloud";
import { ensureGuestCredential, contentRequestHeaders } from "@/lib/osler/guest-credential";
import { scopedPath } from "@/lib/osler/scope-path";
import { currentContentVersion, onContentVersionChange } from "@/lib/osler/content-version";
import {
  fetchContentEditEvents,
  selectAnsweredChanges,
  type ContentEditFeed,
  type ContentEditQuestionChange,
} from "@/lib/osler/content-edits";
import { categoryFolder, loadCategoryTree } from "@/lib/osler/content";
import { loadArticleTree } from "@/lib/osler/articles";
import { accountScopedKey, getAccountScopedSetting, settings, storage } from "@/lib/osler/storage";
import { groupTicketsIntoThreads, listMyTickets, ticketThreadId, type TicketStatus } from "@/lib/osler/support";
import type { ContentTreeNode, EngineType } from "@/lib/osler/types";

export type NotificationKind = "content" | "ticket" | "announcement" | "exam" | "content-edit";

/** Payload of a "questions you solved have changed" alert, produced by the
 *  client from the worker's publish-time edit event. Self-contained so the
 *  popup renders offline and on any device. */
export interface ContentEditAlert {
  packUid: string;
  packTitle: string;
  category: string;
  /** Questions of the pack THIS student answered before the edit. May exceed
   *  `questions.length`, which is capped so one alert cannot bloat the store. */
  matchTotal: number;
  questions: ContentEditQuestionChange[];
}

/** Fired when a fresh content-edit notification is pushed, so the app shell
 *  can raise the transient "View changes" toast. */
export const CONTENT_EDIT_ALERT_EVENT = "osler-content-edit-alert";

export interface NotificationLink {
  /** Settings section to open (ticket alerts use "support"). */
  section?: string;
  /** Support thread to open after navigating (see support.ts). */
  threadId?: string;
  /** Exam result deep link: /qbank/?tab=exams&exam=<id>&attempt=<id>. */
  exam?: { examId: string; attemptId: string };
}

export interface OslerNotification {
  /** Deterministic per event (content-<version>, ticket-<threadId>-<status>-<version>, ann-<id>, examres-<attemptId>). */
  id: string;
  kind: NotificationKind;
  /** Ticket id for ticket alerts (drives the thread deep-link). */
  ticketId?: string;
  /** Ticket status for ticket alerts ("open" | "in_progress" | "resolved"). */
  ticketStatus?: TicketStatus;
  /** Subject of the ticket. */
  ticketSubject?: string;
  /** Admin-authored announcement (displayed as-is, lang-picked at render). */
  title?: string;
  titleAr?: string;
  body?: string;
  bodyAr?: string;
  /** New-content alerts: where the packs landed (folder + engine + leaf uid
   *  + title). The panel deep-links each entry straight into its hub and
   *  shows its parent-folder chain. */
  contentPacks?: ContentPackRef[];
  /** Content-edit alerts: the changed questions and their before → after diff. */
  contentEdit?: ContentEditAlert;
  /** New-content alerts: category folders that gained at least one pack
   *  ("qbank", "flashcard", …), so the alert can say WHERE the content is
   *  even when individual refs are capped (MAX_PACK_REFS). Absent on
   *  alerts that predate this field — the panel falls back to the generic
   *  body. */
  contentEngines?: string[];
  /** Total new packs behind this alert (may exceed contentPacks.length). */
  contentTotal?: number;
  /** Single-user announcement target (exact username). Shown with a
   *  "Just for you" badge; only ever set when it matched this user. */
  targetUsername?: string;
  /** Exam alerts: which attempt's results were released, and the score at
   *  release time (null while the server had not graded yet). */
  examTitle?: string;
  examScorePercent?: number | null;
  createdAt: number;
  readAt: number | null;
  link?: NotificationLink;
}

/** One newly published pack referenced by a content alert. */
export interface ContentPackRef {
  engine: string;
  uid: string;
  title: string;
  /** Parent-folder title chain from the category root, e.g.
   *  "Cardiology / ACS". Empty for root-level packs. */
  folder?: string;
}

export interface Announcement {
  id: string;
  title: string;
  titleAr?: string;
  body: string;
  bodyAr?: string;
  /** Optional single-user target (exact username, matched case-insensitively
   *  by the worker when it serves the file; the on-device match below is the
   *  second line, for a cached copy from before an account switch).
   *  Absent/null/blank = broadcast to everyone; a present value of any
   *  other shape is unreadable and the entry is dropped, never broadcast. */
  targetUsername?: string;
  createdAt: number;
}

/** A focus/visibility storm must not turn into one D1 read per alt-tab.
 *  Like the announcements file, throttle to a minute — except when the
 *  content version moves, which forces the next read (see invalidate below). */
const EDIT_EVENTS_FETCH_THROTTLE_MS = 60_000;
/** Same storm guard for the two account reads in the refresh (tickets and
 *  exam results): announcements and edit-events were already throttled to
 *  a minute, but these two hit the Worker (and D1) on EVERY focus and
 *  visibility flip, so alt-tabbing was two API calls per flip. A minute of
 *  staleness on a ticket reply or a released result is invisible next to
 *  the 5-minute poll that drives them. */
const ACCOUNT_FETCH_THROTTLE_MS = 60_000;
let ticketsLastFetchAt = 0;
let examResultsLastFetchAt = 0;

/** Force the next refresh to re-read tickets and exam results. */
export function invalidateAccountFetchThrottle(): void {
  ticketsLastFetchAt = 0;
  examResultsLastFetchAt = 0;
}
let editEventsLastFetchAt = 0;
let editEventsLastCursor = -1;

export function invalidateEditEventsThrottle(): void {
  editEventsLastFetchAt = 0;
  editEventsLastCursor = -1;
}

async function fetchEditEventsThrottled(since: number): Promise<ContentEditFeed | null> {
  if (since === editEventsLastCursor && Date.now() - editEventsLastFetchAt < EDIT_EVENTS_FETCH_THROTTLE_MS) {
    return { events: [], latestId: since };
  }
  const feed = await fetchContentEditEvents(resolvedApiUrl(), since);
  if (feed) {
    editEventsLastFetchAt = Date.now();
    editEventsLastCursor = since;
  }
  return feed;
}

const STORE_KEY = "osler-notifications-v1";
const META_KEY = "osler-notifications-meta-v1";
const MAX_ITEMS = 100;
/** Upper bound on the question diffs carried inside one stored notification.
 *  Matches the popup's own render cap; anything beyond is a count. */
const MAX_STORED_ALERT_QUESTIONS = 12;

function storeKey(): string {
  return accountScopedKey(STORE_KEY);
}

function metaKey(): string {
  return accountScopedKey(META_KEY);
}
export const ANNOUNCEMENTS_R2_KEY = "content-files/notifications/announcements.json";
/** Admin toggle for new-content alerts (`{ contentAlertsEnabled?: boolean }`,
 *  absent/disabled-missing means enabled). Served through the same public
 *  content endpoint as the announcements file — zero worker changes. */
export const NOTIF_SETTINGS_R2_KEY = "content-files/notifications/settings.json";
export const NOTIFICATIONS_EVENT = "osler-notifications-changed";

interface NotificationsMeta {
  lastContentVersion: string | null;
  ticketSnap: Record<string, { status: string; reply: string | null; updatedAt?: number; version?: number }>;
  seenAnnouncementIds: string[];
  /** Released exam attempts already alerted (attempt ids). Mirrors the
   *  announcements pattern: deterministic ids, capped, unioned on merge. */
  seenExamResults: string[];
  /** Whether the initial exam-result snapshot has been recorded. Without
   *  this, a brand-new account skips its FIRST released result forever. */
  examResultsSeeded: boolean;
  /** Highest publish-time edit-event id already processed. Monotonic cursor;
   *  silent publishes create no rows so this stays put for minor fixes. */
  lastEditEventSeq: number;
  dismissedIds: string[];
}

/**
 * The stored notifications, and whether the store could be read at all.
 *
 * A store that could not be read and a store that holds nothing both come back
 * as an empty list - that is what the writers need, because a mutator must not
 * refuse to work over a read it can retry. `failed` is what the reader needs:
 * the panel must not tell a student "you're all caught up" when the question
 * was never answered.
 */
async function readItemsState(): Promise<{ items: OslerNotification[]; failed: boolean }> {
  readCloudSession();
  try {
    const raw = await getAccountScopedSetting(STORE_KEY);
    if (!raw) return { items: [], failed: false };
    const parsed = JSON.parse(raw);
    return { items: Array.isArray(parsed) ? parsed : [], failed: false };
  } catch {
    return { items: [], failed: true };
  }
}

async function readItems(): Promise<OslerNotification[]> {
  return (await readItemsState()).items;
}

/** For the notification center, which has to say "could not read" rather than
 *  "nothing new". Sorted and dismissed-filtered like `listNotifications`. */
export async function readNotificationsState(): Promise<{ items: OslerNotification[]; failed: boolean }> {
  const { items, failed } = await readItemsState();
  const meta = await readMeta();
  const dismissedSet = new Set(meta.dismissedIds);
  const visible = dismissedSet.size > 0 ? items.filter((n) => !dismissedSet.has(n.id)) : items;
  return { items: [...visible].sort((a, b) => b.createdAt - a.createdAt), failed };
}

async function writeItems(items: OslerNotification[]): Promise<void> {
  await settings.set(storeKey(), JSON.stringify(items.slice(0, MAX_ITEMS)));
  dispatch();
}

async function readMeta(): Promise<NotificationsMeta> {
  readCloudSession();
  const fallback: NotificationsMeta = {
    lastContentVersion: null,
    ticketSnap: {},
    seenAnnouncementIds: [],
    seenExamResults: [],
    examResultsSeeded: false,
    lastEditEventSeq: 0,
    dismissedIds: [],
  };
  try {
    const raw = await getAccountScopedSetting(META_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<NotificationsMeta>;
    return {
      lastContentVersion: parsed.lastContentVersion ?? null,
      ticketSnap: parsed.ticketSnap && typeof parsed.ticketSnap === "object" ? parsed.ticketSnap : {},
      seenAnnouncementIds: Array.isArray(parsed.seenAnnouncementIds) ? parsed.seenAnnouncementIds : [],
      seenExamResults: Array.isArray(parsed.seenExamResults) ? parsed.seenExamResults : [],
      // Legacy meta with recorded ids is already seeded.
      examResultsSeeded: parsed.examResultsSeeded === true || (Array.isArray(parsed.seenExamResults) && parsed.seenExamResults.length > 0),
      lastEditEventSeq: Number.isFinite(parsed.lastEditEventSeq) ? Math.max(0, Number(parsed.lastEditEventSeq)) : 0,
      dismissedIds: Array.isArray(parsed.dismissedIds) ? parsed.dismissedIds : [],
    };
  } catch {
    return fallback;
  }
}

async function writeMeta(meta: NotificationsMeta): Promise<void> {
  await settings.set(metaKey(), JSON.stringify(meta));
}

function dispatch(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(NOTIFICATIONS_EVENT));
}

export function subscribeNotifications(cb: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = () => cb();
  window.addEventListener(NOTIFICATIONS_EVENT, handler);
  return () => window.removeEventListener(NOTIFICATIONS_EVENT, handler);
}

/** All notifications, newest first. Never throws. */
export async function listNotifications(): Promise<OslerNotification[]> {
  const items = await readItems();
  const meta = await readMeta();
  if (meta.dismissedIds.length > 0) {
    const dismissedSet = new Set(meta.dismissedIds);
    return items.filter((n) => !dismissedSet.has(n.id)).sort((a, b) => b.createdAt - a.createdAt);
  }
  return [...items].sort((a, b) => b.createdAt - a.createdAt);
}

/** Insert unless the id already exists or was dismissed (idempotent — safe to re-run polls). */
export async function pushNotification(input: Omit<OslerNotification, "readAt">): Promise<boolean> {
  const meta = await readMeta();
  if (meta.dismissedIds.includes(input.id)) return false;
  const items = await readItems();
  if (items.some((n) => n.id === input.id)) return false;
  await writeItems([{ ...input, readAt: null }, ...items]);
  return true;
}

export async function markNotificationRead(id: string): Promise<void> {
  const items = await readItems();
  const next = items.map((n) => (n.id === id && !n.readAt ? { ...n, readAt: Date.now() } : n));
  await writeItems(next);
}

export async function markThreadNotificationsRead(threadId: string): Promise<void> {
  const items = await readItems();
  if (!items.some((n) => !n.readAt && n.kind === "ticket" && (n.link?.threadId ?? n.ticketId) === threadId)) return;
  const readAt = Date.now();
  await writeItems(items.map((n) => !n.readAt && n.kind === "ticket" && (n.link?.threadId ?? n.ticketId) === threadId ? { ...n, readAt } : n));
}

export async function markContentEditNotificationsRead(packUid: string): Promise<void> {
  const items = await readItems();
  const isTarget = (n: OslerNotification) => !n.readAt && n.kind === "content-edit" && n.contentEdit?.packUid === packUid;
  if (!items.some(isTarget)) return;
  const readAt = Date.now();
  await writeItems(items.map((n) => (isTarget(n) ? { ...n, readAt } : n)));
}

export async function markAllNotificationsRead(): Promise<void> {
  const items = await readItems();
  if (!items.some((n) => !n.readAt)) return;
  await writeItems(items.map((n) => (n.readAt ? n : { ...n, readAt: Date.now() })));
}

export async function dismissNotification(id: string): Promise<void> {
  const items = await readItems();
  await writeItems(items.filter((n) => n.id !== id));
  const meta = await readMeta();
  if (!meta.dismissedIds.includes(id)) {
    meta.dismissedIds = [...meta.dismissedIds, id].slice(-200);
    await writeMeta(meta);
  }
}

/** Register a newly filed ticket locally so subsequent status changes (to in_progress / resolved)
 *  are recognized as diffs and immediately trigger notifications. */
export async function registerTicketForNotifications(
  ticketId: string,
  status: TicketStatus = "open",
  reply: string | null = null,
): Promise<void> {
  try {
    const meta = await readMeta();
    meta.ticketSnap[ticketId] = { status, reply, updatedAt: Date.now() };
    await writeMeta(meta);
  } catch {}
}

/** Resolve the cloud API base for the public announcements file. Null when
 *  the instance is bundled/local (announcements need a cloud backend). */
function resolvedApiUrl(): string | null {
  if (typeof process !== "undefined" && process.env.NEXT_PUBLIC_CLOUD_API_URL) {
    return process.env.NEXT_PUBLIC_CLOUD_API_URL.replace(/\/$/, "");
  }
  try {
    const cfg = getConfig().cloud as { enabled?: boolean; apiUrl?: string } | undefined;
    if (cfg?.enabled && cfg.apiUrl) return cfg.apiUrl.replace(/\/$/, "");
  } catch {}
  return null;
}

/** Admin preference for new-content alerts. Missing file / offline / bad
 *  JSON all read as enabled — publishing silently must be a deliberate
 *  admin choice, never an outage side effect. Positively cached briefly;
 *  a 404 (never configured) is negatively cached like announcements. */
export interface NotificationSettings {
  contentAlertsEnabled: boolean;
}

let notifSettingsCache: { value: NotificationSettings; at: number } | null = null;
let notifSettingsMissingUntil = 0;
const NOTIF_SETTINGS_TTL_MS = 5 * 60 * 1000;

export async function fetchNotificationSettings(): Promise<NotificationSettings> {
  const apiUrl = resolvedApiUrl();
  if (!apiUrl || typeof fetch === "undefined") return { contentAlertsEnabled: true };
  if (notifSettingsCache && Date.now() - notifSettingsCache.at < NOTIF_SETTINGS_TTL_MS) {
    return notifSettingsCache.value;
  }
  if (Date.now() < notifSettingsMissingUntil) return { contentAlertsEnabled: true };
  try {
    const rel = NOTIF_SETTINGS_R2_KEY.replace(/^content-files\//, "");
    let res = await fetch(`${apiUrl}${scopedPath(`/v1/content/${rel}`)}`, { cache: "no-store", headers: contentRequestHeaders() });
    // 401 = no guest credential yet (content is for students only). Mint one
    // and ask again; the announcement feed is best-effort past that.
    if (res.status === 401 && (await ensureGuestCredential(true))) {
      res = await fetch(`${apiUrl}${scopedPath(`/v1/content/${rel}`)}`, { cache: "no-store", headers: contentRequestHeaders() });
    }
    if (res.status === 404) {
      notifSettingsMissingUntil = Date.now() + ANNOUNCEMENTS_MISSING_COOLDOWN_MS;
      return { contentAlertsEnabled: true };
    }
    if (!res.ok) return { contentAlertsEnabled: true };
    notifSettingsMissingUntil = 0;
    const doc = (await res.json()) as { contentAlertsEnabled?: unknown };
    const value: NotificationSettings = {
      contentAlertsEnabled: doc.contentAlertsEnabled !== false,
    };
    notifSettingsCache = { value, at: Date.now() };
    return value;
  } catch {
    return { contentAlertsEnabled: true };
  }
}

/** Clear the settings cache (used after the admin saves a new preference so
 *  the next poll picks it up immediately on this device). */
export function invalidateNotificationSettings(): void {
  notifSettingsCache = null;
  notifSettingsMissingUntil = 0;
}

/* ── Per-device mute for new-content alerts ──────────────────────────── */

const CONTENT_MUTE_KEY = "osler-notif-content-muted";

/** True when the student muted new-content alerts on THIS device (Settings
 *  → Notifications). Independent of the instance-wide admin toggle — the
 *  admin gate decides what gets broadcast, the mute decides what this
 *  device surfaces. The roster keeps indexing while muted, so unmute
 *  alerts only about content published since (never a backlog flood). */
export async function isContentMuted(): Promise<boolean> {
  return (await getAccountScopedSetting(CONTENT_MUTE_KEY)) === "true";
}

export async function setContentMuted(muted: boolean): Promise<void> {
  await settings.set(accountScopedKey(CONTENT_MUTE_KEY), muted ? "true" : "false");
}

/** Per-device roster of known pack uids (localStorage, NOT synced — avoids
 *  bloating the settings sync payload; cross-device dedupe still holds
 *  because alert ids are deterministic and shared). v2: uids moved from
 *  per-engine (`quiz:…`, `bank:…`) to per-category-folder namespacing
 *  (`qbank:…`) — a fresh key seeds silently instead of re-alerting what
 *  the old key already knew. */
const PACK_UIDS_KEY = "osler-notif-pack-uids-v2";

function readKnownUids(): Set<string> | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    const raw = readLocal(PACK_UIDS_KEY);
    if (!raw) return null;
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return null;
    return new Set(arr.filter((u): u is string => typeof u === "string"));
  } catch {
    return null;
  }
}

function writeKnownUids(uids: Set<string>): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    writeLocal(PACK_UIDS_KEY, JSON.stringify([...uids].slice(0, 10000)));
  } catch {}
}

/**
 * Snapshot the current pack roster across every enabled engine (uids are
 * namespaced per CATEGORY FOLDER so identically-named packs never collide).
 * All QBank-family engines (quiz/bank/written/mixed) read the SAME `qbank`
 * manifest, so per-engine namespacing counted each pack once per family
 * member — repeated titles and a 2-4× inflated alert count. One entry per
 * distinct category folder: `qbank`, `flashcard`, `osce`, `videos`, `library`.
 * A (folder, title) pair is recorded once — extra copies of the same-titled
 * pack within a category (e.g. root-vs-nested republish duplicates) never
 * re-alert. Each pack also carries its parent-folder chain (`folder`) so
 * the alert can say WHERE in the tree it landed.
 * Manifest-only fetches — no leaf content — and they warm the caches the
 * hubs read anyway. Returns null when nothing at all could be loaded
 * (offline): the caller must stamp nothing and retry later. A single
 * missing category is treated as genuinely empty, not a failure.
 *
 * Alongside the uid set the per-pack engine/title info is returned so a
 * new-content alert can say WHERE the packs landed and link straight to
 * each one.
 */
interface PackRoster {
  uids: Set<string>;
  info: Map<string, ContentPackRef>;
}

/** Max packs embedded in one content alert (the total is always stored). */
const MAX_PACK_REFS = 8;

async function snapshotPackRoster(): Promise<PackRoster | null> {
  try {
    // One entry per distinct CATEGORY folder — quiz/bank/written/mixed all
    // read the same `qbank` manifest, and rostering per engine quadruple-
    // counted every QBank pack.
    const folderEngines = new Map<string, EngineType>();
    for (const t of enabledEngines()) {
      if (t === "library") continue;
      const folder = categoryFolder(t);
      if (!folderEngines.has(folder)) folderEngines.set(folder, t);
    }
    const results = await Promise.all(
      [...folderEngines.entries()].map(async ([folder, t]) => {
        try {
          return { folder, nodes: await loadCategoryTree(t) };
        } catch {
          return { folder, nodes: null as ContentTreeNode[] | null };
        }
      }),
    );
    let libraryNodes: ContentTreeNode[] | null = null;
    if (enabledEngines().includes("library")) {
      try {
        libraryNodes = await loadArticleTree();
      } catch {
        libraryNodes = null;
      }
    }
    if (results.every((r) => r.nodes === null) && libraryNodes === null) return null;
    const uids = new Set<string>();
    const info = new Map<string, ContentPackRef>();
    const seen = new Set<string>();
    const take = (key: string, engine: string, leaf: ContentTreeNode, chain: string[]) => {
      const id = `${key}:${leaf.uid}`;
      const titleKey = `${key}:${leaf.title.trim().toLowerCase()}`;
      // Same-titled copy within this category (root-vs-nested publish
      // duplicates): the first entry wins and no extra alert fires.
      if (seen.has(titleKey)) return;
      seen.add(titleKey);
      uids.add(id);
      const folder = chain.join(" / ");
      info.set(id, { engine, uid: leaf.uid, title: leaf.title, ...(folder ? { folder } : {}) });
    };
    // Manual leaf walk (instead of flattenTree): need each leaf's parent
    // TITLE chain for the folder label, and the asset-dir skip.
    const walk = (key: string, engine: string, nodes: ContentTreeNode[], chain: string[]) => {
      for (const node of nodes) {
        const lastSeg = node.path.replace(/\/$/, "").split("/").pop() ?? "";
        if (lastSeg === "images" || lastSeg === "assets") continue;
        if (node.items.length === 0) take(key, engine, node, chain);
        else walk(key, engine, node.items, [...chain, node.title]);
      }
    };
    for (const { folder, nodes } of results) {
      if (nodes) walk(folder, folder, nodes, []);
    }
    if (libraryNodes) walk("library", "library", libraryNodes, []);
    return { uids, info };
  } catch {
    return null;
  }
}

/** Fetch the admin-published announcements file. 404 / offline → []. A 404
 *  means no broadcast was ever published, so the miss is negatively cached
 *  briefly — otherwise every focus/visibility poll re-404s (and the browser
 *  logs each one as a console error). */
let announcementsMissingUntil = 0;
const ANNOUNCEMENTS_MISSING_COOLDOWN_MS = 10 * 60 * 1000;
/** Client-side freshness for the announcements file: the worker answers it
 *  per reader with `no-store` (it can carry a single-user entry), so this
 *  throttle is what bounds the poll — a minute of staleness is invisible by
 *  design, and a focus/visibility storm (every alt-tab) must not become N
 *  network round trips. */
const ANNOUNCEMENTS_FETCH_THROTTLE_MS = 60_000;
let announcementsLastFetchAt = 0;
let announcementsLastEtag: string | null = null;
let announcementsLastBody: Announcement[] | null = null;
export async function fetchAnnouncements(): Promise<Announcement[]> {  const apiUrl = resolvedApiUrl();
  if (!apiUrl || typeof fetch === "undefined") return [];
  if (Date.now() < announcementsMissingUntil) return [];
  // Fresh in-memory copy: serve it without touching the network at all.
  if (announcementsLastBody && Date.now() - announcementsLastFetchAt < ANNOUNCEMENTS_FETCH_THROTTLE_MS) {
    return announcementsLastBody;
  }
  try {
    const rel = ANNOUNCEMENTS_R2_KEY.replace(/^content-files\//, "");
    // Default cache mode (not `no-store`): repeats inside the worker's
    // 60s max-age come from the browser HTTP cache with zero network, and
    // revalidation past that sends If-None-Match — the worker answers 304
    // with no body when the broadcast hasn't changed.
    const requestAnnouncements = () => fetch(`${apiUrl}${scopedPath(`/v1/content/${rel}`)}`, {
      headers: { ...contentRequestHeaders(), ...(announcementsLastEtag ? { "If-None-Match": announcementsLastEtag } : {}) },
    });
    let res = await requestAnnouncements();
    if (res.status === 401 && (await ensureGuestCredential(true))) res = await requestAnnouncements();
    if (res.status === 304 && announcementsLastBody) {
      announcementsLastFetchAt = Date.now();
      return announcementsLastBody;
    }
    if (res.status === 404) {
      announcementsMissingUntil = Date.now() + ANNOUNCEMENTS_MISSING_COOLDOWN_MS;
      return [];
    }
    if (!res.ok) return announcementsLastBody ?? [];
    announcementsMissingUntil = 0;
    const etag = res.headers.get("etag");
    if (etag) announcementsLastEtag = etag;
    const doc = (await res.json()) as { announcements?: unknown };
    if (!Array.isArray(doc.announcements)) return announcementsLastBody ?? [];
    const body = (doc.announcements as Announcement[]).filter(
      (a) => a && typeof a.id === "string" && typeof a.title === "string",
    );
    announcementsLastBody = body;
    announcementsLastFetchAt = Date.now();
    return body;
  } catch {
    return announcementsLastBody ?? [];
  }
}

/**
 * Run every source check once: content-version move, ticket diff, new
 * announcements. First run seeds state silently (no flood for history).
 * Never throws — each source fails independently.
 */
async function runRefreshNotifications(): Promise<OslerNotification[]> {
  const meta = await readMeta();
  let changed = false;

  // 1. New content — the version stamp moves on EVERY publish, including
  //    typo fixes and hotfixes, so a move alone is not an alert. Diff the
  //    pack roster against the last snapshot: only genuinely new packs
  //    raise an alert, fixes to known packs stay silent. The alert names
  //    WHERE the packs landed and links straight to each one; the admin
  //    can disable these alerts in the notification admin panel (missing
  //    settings read as enabled, so publishing never goes silent by
  //    accident). While disabled (or device-muted) the roster still
  //    advances silently, so re-enabling doesn't flood with everything
  //    published in between.
  try {
    const version = currentContentVersion();
    const contentNotifId = `content-${version}`;
    if (version && version !== meta.lastContentVersion) {
      const roster = await snapshotPackRoster();
      if (roster) {
        const known = readKnownUids();
        if (known) {
          const added = [...roster.uids].filter((u) => !known.has(u));
          if (added.length > 0 && !(await isContentMuted())) {
            let settings: NotificationSettings = { contentAlertsEnabled: true };
            try {
              settings = await fetchNotificationSettings();
            } catch {}
            if (settings.contentAlertsEnabled && !meta.dismissedIds.includes(contentNotifId)) {
              const packs = added
                .slice(0, MAX_PACK_REFS)
                .map((u) => roster.info.get(u))
                .filter((p): p is ContentPackRef => !!p);
              if (
                await pushNotification({
                  id: contentNotifId,
                  kind: "content",
                  contentPacks: packs,
                  // Every CATEGORY folder that gained packs drives the
                  // alert's "where does this live" line — including beyond
                  // the 8 embedded refs.
                  contentEngines: [...new Set(added.map((u) => u.split(":")[0]))],
                  contentTotal: added.length,
                  createdAt: Date.now(),
                })
              )
                changed = true;
            }
          }
          // Monotonic union: unpublishes are forgotten never, so a republish
          // re-alerts (it IS new to the student again) while a blipped
          // category can never manufacture a false "new" later.
          for (const u of roster.uids) known.add(u);
          writeKnownUids(known);
        } else {
          // Never snapshotted (fresh install, cleared storage, or an upgrade
          // from before roster diffs): seed silently instead of flooding.
          writeKnownUids(roster.uids);
        }
        meta.lastContentVersion = version;
        changed = true;
      }
      // Roster unloadable (offline): stamp nothing — the check retries on the
      // next poll and still catches anything published in the meantime.
    }
  } catch {}

  // 2. Ticket updates — status moved or an admin reply landed. Alerts are
  //    scoped per THREAD (follow-ups share the root's threadId): the admin
  //    resolves/replies rows one by one, and per-row ids made every sibling
  //    row re-alert the same conversation after the first alert was dismissed.
  try {
    if (Date.now() - ticketsLastFetchAt < ACCOUNT_FETCH_THROTTLE_MS) throw new Error("throttled");
    const tickets = await listMyTickets();
    ticketsLastFetchAt = Date.now();
    const threads = new Map(groupTicketsIntoThreads(tickets).map((th) => [th.id, th]));
    const isFirstRun = Object.keys(meta.ticketSnap).length === 0;
    for (const ticket of tickets) {
      const prev = meta.ticketSnap[ticket.id];
      if (!prev) {
        meta.ticketSnap[ticket.id] = { status: ticket.status, reply: ticket.reply ?? null, updatedAt: ticket.updatedAt, version: ticket.version };
        changed = true;
        // On very first run, avoid flooding historical notifications
        if (isFirstRun) continue;
        // If not first run, but a ticket wasn't in ticketSnap yet, only notify if it has updates beyond initial "open"
        if (ticket.status === "open" && !ticket.reply) continue;
      }

      const statusMoved = !prev || prev.status !== ticket.status;
      const freshReply = !prev ? Boolean(ticket.reply) : Boolean(ticket.reply && ticket.reply !== prev.reply);

      if (statusMoved || freshReply) {
        const threadId = ticketThreadId(ticket);
        // Aggregate across the thread's rows: the most advanced status wins,
        // the newest non-null reply wins, the subject comes from the root
        // (with any "Re:" stripped). Sibling rows resolving with unchanged
        // thread state collapse onto the same id, so dismissal sticks.
        const thread = threads.get(threadId);
        let aggStatus: TicketStatus = ticket.status;
        let aggReply: string | null = ticket.reply ?? null;
        let aggSubject = ticket.subject;
        let aggVersion = ticket.version ?? 1;
        const rows = thread?.tickets;
        if (thread && rows && rows.length > 0) {
          // The thread's status is its NEWEST message, not its most advanced row
          // (see groupTicketsIntoThreads): a resolved root plus a fresh
          // follow-up is an open conversation again. Ranking rows here made this
          // alert say "Resolved" for a thread the support hub shows as Open — and
          // the alert deep-links into that same thread.
          aggStatus = thread.status;
          aggVersion = rows.reduce((max, r) => Math.max(max, r.version ?? 1), aggVersion);
          for (let i = rows.length - 1; i >= 0; i--) {
            if (rows[i].reply) {
              aggReply = rows[i].reply ?? null;
              break;
            }
          }
          aggSubject = thread.subject;
        }
        const notifId = `ticket-${threadId}-${aggStatus}-${aggVersion}`;

        if (!meta.dismissedIds.includes(notifId)) {
          const pushed = await pushNotification({
            id: notifId,
            kind: "ticket",
            ticketId: ticket.id,
            ticketStatus: aggStatus,
            ticketSubject: aggSubject,
            ...(aggReply ? { body: aggReply, bodyAr: aggReply } : {}),
            createdAt: Date.now(),
            link: { section: "support", threadId },
          });
          if (pushed) changed = true;
        }
      }
      meta.ticketSnap[ticket.id] = { status: ticket.status, reply: ticket.reply ?? null, updatedAt: ticket.updatedAt, version: ticket.version };
      if (!prev || prev.status !== ticket.status || prev.reply !== (ticket.reply ?? null) || prev.updatedAt !== ticket.updatedAt || prev.version !== ticket.version) changed = true;
    }
  } catch {}

  // 3. Admin announcements — every unseen id raises one alert.
  try {
    const announcements = await fetchAnnouncements();
    const seen = new Set(meta.seenAnnouncementIds);
    let announcementsChanged = false;
    for (const a of announcements) {
      const notifId = `ann-${a.id}`;
      if (seen.has(a.id) || seen.has(notifId) || meta.dismissedIds.includes(notifId)) continue;
      seen.add(notifId);
      // Targeted announcements (admin → one username) only raise for that
      // user, matched case-insensitively against the signed-in session.
      // Guests (no cloud session) never match. Marked seen above so a
      // non-matching user doesn't re-evaluate the same entry every poll.
      // A present target of any other shape (array, number, object) is
      // a targeted entry whose audience cannot be read: it alerts
      // nobody, never everybody — the worker's file filter
      // (parseAnnouncementTarget) drops it the same way, and this is
      // the second line for a cached copy. Absent/null/blank is the
      // broadcast spelling.
      const rawTarget: unknown = a.targetUsername;
      if (rawTarget !== undefined && rawTarget !== null && typeof rawTarget !== "string") continue;
      const target = typeof rawTarget === "string" ? rawTarget.trim() : "";
      if (target.length > 80) continue;
      if (target) {
        const me = readCloudSession()?.user.username ?? null;
        if (!me || me.toLowerCase() !== target.toLowerCase()) continue;
      }
      announcementsChanged = true;
      await pushNotification({
        id: notifId,
        kind: "announcement",
        title: a.title,
        titleAr: a.titleAr,
        body: a.body,
        bodyAr: a.bodyAr,
        createdAt: typeof a.createdAt === "number" ? a.createdAt : Date.now(),
        ...(target ? { targetUsername: target } : {}),
      });
    }
    meta.seenAnnouncementIds = [...seen].slice(-200);
    if (announcementsChanged) changed = true;
  } catch {}

  // 4. Exam results released — diff /v1/exams/results against the last poll.
  //    One alert per attempt; the deep link opens the attempt's review. The
  //    exam cache refresh rides along so the hub + tracker stay fresh.
  try {
    if (Date.now() - examResultsLastFetchAt < ACCOUNT_FETCH_THROTTLE_MS) throw new Error("throttled");
    const { fetchExamResults } = await import("@/lib/osler/cloud");
    const fresh = await fetchExamResults();
    if (fresh) examResultsLastFetchAt = Date.now();
    if (fresh) {
      const seen = new Set(meta.seenExamResults);
      const isFirstExamRun = !meta.examResultsSeeded && meta.seenExamResults.length === 0;
      let examChanged = false;
      for (const r of fresh.results) {
        // In-progress tries are not results: starting an attempt must not
        // alert. Alert only result-ready rows (submitted/expired AND the
        // owning exam has released). Rows from older feeds carry no status
        // field — they were released-only by construction.
        const isResult = r.status == null
          ? r.examReleased !== false
          : r.status !== "in_progress" && r.examReleased !== false;
        if (!isResult) continue;
        const notifId = `examres-${r.attemptId}`;
        if (seen.has(r.attemptId) || seen.has(notifId) || meta.dismissedIds.includes(notifId)) continue;
        seen.add(r.attemptId);
        if (isFirstExamRun) continue;
        examChanged = true;
        await pushNotification({
          id: notifId,
          kind: "exam",
          examTitle: r.title,
          examScorePercent: r.scorePercent ?? null,
          title: r.title,
          body: r.scorePercent != null ? `${Math.round(r.scorePercent * 10) / 10}%` : "",
          createdAt: r.submittedAt ?? Date.now(),
          link: { exam: { examId: r.examId, attemptId: r.attemptId } },
        });
      }
      meta.seenExamResults = [...seen].slice(-200);
      // Persist the seed even when there were no results, so the NEXT poll
      // alerts genuinely new attempts instead of repeating the seed pass.
      meta.examResultsSeeded = true;
      if (examChanged || isFirstExamRun) changed = true;
      // Keep the hub/tracker cache in step with what the poll just saw.
      void import("@/lib/osler/exams").then((m) => {
        void m.refreshExamsCache().catch(() => {});
      }).catch(() => {});
    }
  } catch {}

  // 5. Publish-time content edits. The worker records one event per changed
  //    pack; a "silent" publish records nothing, so minor fixes cost neither
  //    a server diff nor a client fetch. Each question is checked against the
  //    student's own progress — never answered, or answered after the fix,
  //    stays completely silent.
  try {
    const feed = await fetchEditEventsThrottled(meta.lastEditEventSeq);
    if (feed) {
      // getRecord reads only the in-memory cache. On boot the notification
      // refresh can start before IndexedDB hydration finishes; processing an
      // event then would see every record as absent and advance the cursor,
      // losing the alert forever.
      await storage.ensureCacheHydrated();
      if (meta.lastEditEventSeq === 0) {
        // First run / upgrade: seed silently instead of re-telling the whole
        // edit history. New edits get their own events after this cursor.
        // Only write when there is actually a history to skip past — an empty
        // table must not trigger a settings write on every cold start.
        if (feed.latestId > 0) {
          meta.lastEditEventSeq = feed.latestId;
          changed = true;
        }
      } else {
        const alerts: ContentEditAlert[] = [];
        for (const ev of feed.events) {
          const matched = selectAnsweredChanges(
            ev,
            (uid, qid) => storage.getRecord(uid, qid),
            (uids) => storage.recordsForUids(uids),
          );
          if (matched.length === 0) continue;
          // Store only what the popup can show. The count of the rest rides
          // along as matchTotal, so a 200-match alert stays one small row
          // instead of a multi-hundred-KB blob in the settings store (every
          // push rewrites the whole notification list).
          const questions = matched.slice(0, MAX_STORED_ALERT_QUESTIONS);
          const alert = {
            packUid: ev.packUid,
            packTitle: ev.packTitle,
            category: ev.category,
            matchTotal: matched.length,
            questions,
          };
          const notifId = `content-edit-${ev.packUid}-${ev.contentVersion}`;
          const pushed = await pushNotification({
            id: notifId,
            kind: "content-edit",
            contentEdit: alert,
            createdAt: ev.createdAt,
          });
          if (pushed) {
            changed = true;
            alerts.push(alert);
          }
        }
        // One toast for the whole batch — the toast viewport holds only one
        // item, so N dispatches would just replace each other and waste work.
        if (alerts.length > 0 && typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent(CONTENT_EDIT_ALERT_EVENT, {
            detail: { ...alerts[0], alertCount: alerts.length },
          }));
        }
        // Advance only as far as the rows actually processed — the server
        // caps a feed at 50 events, so jumping straight to latestId would
        // silently skip the rest of a large backlog.
        const nextCursor = feed.events.length > 0
          ? Math.max(...feed.events.map((event) => event.id))
          : feed.latestId;
        if (nextCursor > meta.lastEditEventSeq) {
          meta.lastEditEventSeq = nextCursor;
          changed = true;
        }
      }
    }
  } catch (e) {
    // Never fail the whole refresh on this step — but don't hide it either, or
    // a broken feed looks like "no edits" forever.
    console.warn("[notifications] content-edit refresh failed:", e);
  }

  if (changed) {
    try {
      // Merge with the freshly stored meta instead of blindly overwriting:
      // this refresh held `meta` across slow async work (manifest/ticket/
      // announcement fetches), and a concurrent dismissNotification() writes
      // dismissedIds into the store in between. A stale writeMeta would wipe
      // those ids and the next poll would re-push the same deterministic
      // notification — the "dismissed notifications reappear" bug.
      const stored = await readMeta();
      const union = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])].slice(-200);
      meta.dismissedIds = union(stored.dismissedIds, meta.dismissedIds);
      meta.seenAnnouncementIds = union(stored.seenAnnouncementIds, meta.seenAnnouncementIds);
      meta.seenExamResults = union(stored.seenExamResults, meta.seenExamResults);
      meta.examResultsSeeded = meta.examResultsSeeded || stored.examResultsSeeded;
      meta.lastEditEventSeq = Math.max(meta.lastEditEventSeq, stored.lastEditEventSeq);
      // ticketSnap: this refresh just derived its entries from live tickets,
      // so local wins per ticket; keep stored entries for tickets absent here.
      for (const [id, snap] of Object.entries(stored.ticketSnap)) {
        if (!meta.ticketSnap[id]) meta.ticketSnap[id] = snap;
      }
      meta.lastContentVersion ??= stored.lastContentVersion;
      await writeMeta(meta);
    } catch {}
  }
  return listNotifications();
}

let refreshPromise: Promise<OslerNotification[]> | null = null;

/** Coalesce overlapping focus/visibility/poll refreshes into one run. */
export function refreshNotifications(): Promise<OslerNotification[]> {
  readCloudSession();
  refreshPromise ??= runRefreshNotifications().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

let syncStarted = false;

/** Start background tracking: seed once, then poll on focus/visibility and on
 *  a slow interval. Idempotent. */
export function startNotificationsSync(): void {
  if (syncStarted || typeof window === "undefined") return;
  syncStarted = true;
  // A subscription the push service rotated while the app was closed
  // sits in the service worker's stash; post it under this session
  // so the device keeps receiving notifications.
  void import("@/lib/osler/cloud")
    .then((m) => m.reconcilePushSubscription())
    .catch(() => {});
  void refreshNotifications();
  const check = () => {
    if (document.visibilityState === "visible") void refreshNotifications();
  };
  window.addEventListener("focus", check);
  document.addEventListener("visibilitychange", check);
  // A hidden tab has no user to notify — skip the 5-minute poll there so
  // background tabs never spend API calls / R2 reads on announcements,
  // settings, and tickets. Foreground + focus/visibility coverage stays.
  window.setInterval(() => {
    if (document.visibilityState === "visible") void refreshNotifications();
  }, 5 * 60 * 1000);
  onContentVersionChange(() => {
    // A publish is the one moment a fresh read matters — bypass the throttle
    // so a fix reaches students immediately instead of up to a minute later.
    invalidateEditEventsThrottle();
    void refreshNotifications();
  });
}
