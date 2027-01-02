// Pure sync-document helpers: timestamp merge + gzip codec. No I/O, no env —
// reused by the /v1/sync endpoint and unit-tested in __tests__/sync-docs.test.ts.

const _encoder = new TextEncoder();
const _decoder = new TextDecoder();

/* ── Size budget ────────────────────────────────────────────────────── */

/** Raw serialization ceiling per stored document (pre-segmentation this was
 *  also the whole-kind limit; segmented kinds now pack MULTIPLE documents
 *  under it — see sync-orchestrator.ts). */
export const MAX_DOCUMENT_BYTES = 2_000_000;
/** Stored (base64 gzip) ceiling per row — D1 rows die at 2MB, and this guard
 *  holds even for incompressible payloads that gzip can't shrink. */
export const MAX_STORED_PAYLOAD_BYTES = 1_800_000;

/* ── Kinds ──────────────────────────────────────────────────────────── */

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

/** The kinds a sync pull named: absent is undefined (every kind, the
 *  pull this route has always run), a comma list of known kinds is
 *  honoured in order, and every other present spelling is null — the
 *  caller refuses. Filtering unknowns out answered kinds=notez with
 *  an empty document set (read as "no notes anywhere"), and an empty
 *  kinds= widened to the full pull it asked to narrow. */
export function parseRequestedSyncKinds(raw: string | null): SyncKind[] | null | undefined {
  if (raw === null) return undefined;
  const parts = raw.split(",").map((part) => part.trim());
  const known = new Set<string>(SYNC_KINDS);
  if (parts.some((part) => !known.has(part))) return null;
  if (new Set(parts).size !== parts.length) return null;
  return parts as SyncKind[];
}

/** Kinds retired from the sync protocol. Session-bound data (written drafts,
 *  qbank highlights) now rides inside the `sessions` records. Legacy per-kind
 *  rows are lazily deleted by the sync PUT handler so they stop counting
 *  against the user's storage quota. Kept as data so the cleanup stays in
 *  lockstep with this list. */
export const RETIRED_SYNC_KINDS = ["highlights", "writtenDrafts"] as const;

/* ── OCC snapshot tokens ──────────────────────────────────────────────
 *
 * The per-kind optimistic-concurrency token is the guard that stops one
 * device overwriting another's newer document. A token that is PRESENT
 * but unreadable must refuse, never drop: dropping it pushes
 * unconditionally, which is exactly the overwrite the caller asked to
 * be protected from. Absent is different — an unguarded push is a
 * legitimate choice every door has always allowed.
 *
 * The one spelling a producer emits is String(occ): integer
 * milliseconds, no sign, no fraction, no exponent. Anything else —
 * garbage, a duplicated header the platform combined into "111, 222",
 * an HTTP-date in the legacy blanket header, a numeric string in the
 * MCP argument — is refused naming the header/field, so the caller
 * learns its guard never ran instead of believing it did. */
export type SyncSinceParse =
  | { ok: true; sinceByKind: Record<string, number> | undefined }
  | { ok: false; error: string };

const SYNC_KIND_SET = new Set<string>(SYNC_KINDS);

function isSnapshotToken(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseSnapshotToken(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return isSnapshotToken(value) ? value : null;
}

/** The MCP `sinceByKind` argument: absent/null/empty is no guard, a map
 *  of known kinds to integer-millisecond tokens is the guard, and every
 *  other present spelling refuses. Filtering unknowns out (the old
 *  sanitize) wrote with no guard while the agent believed it had one. */
export function parseSinceByKind(raw: unknown): SyncSinceParse {
  if (raw === undefined || raw === null) return { ok: true, sinceByKind: undefined };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "sinceByKind must be an object mapping sync kinds to snapshot tokens" };
  }
  const out: Record<string, number> = {};
  for (const [kind, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!SYNC_KIND_SET.has(kind)) {
      return { ok: false, error: `sinceByKind.${kind.slice(0, 64)} does not name a known sync kind` };
    }
    if (!isSnapshotToken(value)) {
      return { ok: false, error: `sinceByKind.${kind} must be a sync snapshot token (integer milliseconds)` };
    }
    out[kind] = value;
  }
  return { ok: true, sinceByKind: Object.keys(out).length ? out : undefined };
}

/** The HTTP OCC headers: `x-sync-since-<kind>` per kind, with the legacy
 *  blanket `If-Unmodified-Since` (a numeric token under a date header's
 *  name — the spelling old clients used) guarding every kind a per-kind
 *  header does not name. Header names arrive lowercased, so camelCase
 *  kinds match by their lowercase form. A retired kind's header is an
 *  old client's leftover and stays ignored; an unknown kind's header
 *  refuses, because that caller believes a guard is in force. */
export function parseSyncSinceHeaders(headers: Headers): SyncSinceParse {
  const kindByHeaderSuffix = new Map(SYNC_KINDS.map((kind) => [kind.toLowerCase(), kind]));
  const retiredSuffixes = new Set(RETIRED_SYNC_KINDS.map((kind) => kind.toLowerCase()));
  const perKind: Record<string, number> = {};
  for (const [name, value] of headers) {
    if (!name.startsWith("x-sync-since-")) continue;
    const suffix = name.slice("x-sync-since-".length);
    if (retiredSuffixes.has(suffix)) continue;
    const kind = kindByHeaderSuffix.get(suffix);
    if (!kind) return { ok: false, error: `${name} does not name a known sync kind` };
    const token = parseSnapshotToken(value);
    if (token === null) {
      return { ok: false, error: `${name} must be a sync snapshot token (integer milliseconds) or be omitted` };
    }
    perKind[kind] = token;
  }
  const fallbackRaw = headers.get("if-unmodified-since");
  if (fallbackRaw === null) {
    return { ok: true, sinceByKind: Object.keys(perKind).length ? perKind : undefined };
  }
  const fallback = parseSnapshotToken(fallbackRaw);
  if (fallback === null) {
    return { ok: false, error: "if-unmodified-since must be a sync snapshot token (integer milliseconds) or be omitted" };
  }
  const sinceByKind: Record<string, number> = {};
  for (const kind of SYNC_KINDS) sinceByKind[kind] = perKind[kind] ?? fallback;
  return { ok: true, sinceByKind };
}

/* ── Merge ──────────────────────────────────────────────────────────── */

export interface MergeResult {
  records: Record<string, any>;
  /** True when `records` actually differs from `remote` (skips no-op D1 writes). */
  changed: boolean;
  /** JSON serialization of `records`. Only computed when `changed` — the sync
   *  PUT caller uses it solely to size/persist a rewritten document, so an
   *  unchanged merge returns `""` to skip the large stringify entirely. */
  json: string;
}

/** Timestamp-bearing kinds → `Record<key, item>` merged by a per-kind time field.
 *  `editField` additionally ranks by a post-creation edit stamp when it is
 *  newer: sessions keep `completedAt` frozen for analytics, so a verdict
 *  toggle or a deletion after completion carries its time in `updatedAt`
 *  (a tombstone stamps both). Ranking by `completedAt` alone let a flag
 *  toggle with an old `completedAt` lose to — or beat — a tombstone for
 *  the wrong reason: whichever edit actually happened last must win. */
const TIMESTAMP_KIND: Record<string, { field: string; fallback?: string; editField?: string }> = {
  qbank: { field: "timestamp" },
  flashcards: { field: "lastReviewed" },
  sessions: { field: "completedAt", fallback: "startedAt", editField: "updatedAt" },
  notes: { field: "updatedAt" },
  videoProgress: { field: "updatedAt" },
  achievements: { field: "unlockedAt" },
  // Study tracker records (boards + items) carry a numeric updatedAt on every
  // mutation, so pushes stay per-record LWW — the client sends only dirty
  // records and the server merges them into the stored kind document.
  tracker: { field: "updatedAt" },
  // PDF and article annotations: ink, highlights and notes, one record each,
  // merged newest-first by the same rule notes use.
  annotations: { field: "updatedAt" },
};

/** Record keys from sync payloads are attacker-controllable (P2P import,
 *  cloud PUT). "__proto__"/"constructor"/"prototype" as data keys would
 *  silently drop records during merge (or set object prototypes) — skip them. */
function isSafeRecordKey(key: string): boolean {
  return key !== "__proto__" && key !== "constructor" && key !== "prototype";
}

/**
 * The merge time for one record, coerced to a finite number.
 *
 * Record bodies are attacker-controllable — they arrive from a P2P import, a
 * cloud PUT, or a restored backup — so the timestamp field cannot be assumed
 * numeric. `Number("not-a-number")` is NaN, and NaN compares false against
 * everything: `tLocal > NaN` is false and `tLocal === NaN` is false, so a
 * poisoned record on the REMOTE side silently rejected every later update to
 * that key. One malformed timestamp froze a student's progress for that item
 * permanently, with no error anywhere — the merge simply reported "unchanged".
 *
 * Coercing a non-finite value to 0 makes such a record maximally old, so any
 * real update replaces it and a genuinely concurrent tie still resolves on
 * content.
 */
function itemTime(value: any, cfg: { field: string; fallback?: string; editField?: string }): number {
  let t = value?.[cfg.field];
  if ((t === undefined || t === null || t === 0) && cfg.fallback) t = value?.[cfg.fallback];
  const n = Number(t || 0);
  const base = Number.isFinite(n) ? n : 0;
  const edited = cfg.editField ? Number(value?.[cfg.editField] || 0) : 0;
  const ranked = Math.max(base, Number.isFinite(edited) ? edited : 0);
  // Bound the rank by the future ceiling. Stamps a little ahead are
  // legitimate (clock skew, the client's stampPast stepping past the
  // version it replaces); a stamp years ahead is not, and sanitizeFuture
  // Stamps below rewrites those to now before they can be stored. This cap
  // is the belt to that braces for any field the sanitizer does not name.
  return Math.min(ranked, Date.now() + MAX_FUTURE_SKEW_MS);
}

/**
 * Flashcard reviews: the newest review owns the schedule, the counters are
 * monotonic.
 *
 * `reviewCount` and `correctCount` only ever grow, on every device, so the
 * merge takes the larger of the two rather than the winner's. Taking the max
 * does not invent a review neither device recorded (which a sum would); it
 * only refuses to lose ground the student already earned.
 */
function mergeFlashcardReviews(remote: Record<string, any>, local: Record<string, any>): MergeResult {
  const out: Record<string, any> = { ...remote };
  let changed = false;
  for (const [key, value] of Object.entries(local || {})) {
    if (!isSafeRecordKey(key)) continue;
    if (!value || typeof value !== "object") continue;
    const existing = out[key];
    if (!existing) {
      out[key] = value;
      changed = true;
      continue;
    }
    const tLocal = itemTime(value, { field: "lastReviewed" });
    const tRemote = itemTime(existing, { field: "lastReviewed" });
    const incomingWins = tLocal > tRemote || (tLocal === tRemote && JSON.stringify(value) !== JSON.stringify(existing));
    const winner = incomingWins ? value : existing;
    const loser = incomingWins ? existing : value;
    // Only merge a counter a record actually carries: adding `reviewCount: 0`
    // to a legacy record that never had one would rewrite it on every merge.
    const higher = (a: unknown, b: unknown): number | undefined =>
      a == null && b == null ? undefined : Math.max(Number(a) || 0, Number(b) || 0);
    const reviewCount = higher(winner.reviewCount, loser.reviewCount);
    const correctCount = higher(winner.correctCount, loser.correctCount);
    const merged = {
      ...winner,
      ...(reviewCount !== undefined ? { reviewCount } : {}),
      ...(correctCount !== undefined ? { correctCount } : {}),
    };
    if (JSON.stringify(merged) !== JSON.stringify(existing)) {
      out[key] = merged;
      changed = true;
    }
  }
  // Expired tombstones prune like mergeItemLists: full-record tombstones
  // otherwise eat the sync quota forever.
  for (const [key, value] of Object.entries(out)) {
    const deletedAt = Number(value?.deletedAt);
    if (Number.isFinite(deletedAt) && deletedAt > 1_000_000_000_000 && Date.now() - deletedAt > TOMBSTONE_TTL_MS
      && itemTime(value, { field: "lastReviewed" }) <= deletedAt) {
      delete out[key];
      changed = true;
    }
  }
  const json = changed ? JSON.stringify(out) : "";
  return { records: out, changed, json };
}

function mergeBy(remote: Record<string, any>, local: Record<string, any>, cfg: { field: string; fallback?: string; editField?: string }): MergeResult {
  const out: Record<string, any> = { ...remote };
  let changed = false;
  for (const [key, value] of Object.entries(local || {})) {
    if (!isSafeRecordKey(key)) continue;
    if (!value || typeof value !== "object") continue;
    const existing = out[key];
    if (!existing) {
      out[key] = value;
      changed = true;
    } else {
      const tLocal = itemTime(value, cfg);
      const tRemote = itemTime(existing, cfg);
      // Strictly newer wins; equal timestamps resolve "last writer wins" only
      // when the content actually differs (a no-op re-push must not burn a
      // D1 write). This replicates the old `>=` + serialization-compare
      // semantics without re-stringifying the whole document.
      if (tLocal > tRemote || (tLocal === tRemote && JSON.stringify(value) !== JSON.stringify(existing))) {
        out[key] = value;
        changed = true;
      }
    }
  }
  for (const [key, value] of Object.entries(out)) {
    const deletedAt = Number(value?.deletedAt);
    if (Number.isFinite(deletedAt) && deletedAt > 1_000_000_000_000 && Date.now() - deletedAt > TOMBSTONE_TTL_MS
      && itemTime(value, cfg) <= deletedAt) {
      delete out[key];
      changed = true;
    }
  }
  const json = changed ? JSON.stringify(out) : "";
  return { records: out, changed, json };
}

function itemVersion(item: any): number {
  const raw = item?.createdAt ?? item?.updatedAt;
  const n = typeof raw === "number" ? raw : Date.parse(String(raw ?? ""));
  // Same future ceiling as itemTime.
  return Number.isFinite(n) ? Math.min(n, Date.now() + MAX_FUTURE_SKEW_MS) : 0;
}

/** Tombstone retention window. A deleted highlight/article-highlight is kept
 *  as `{ id, deletedAt, updatedAt }` so its deletion out-ranks the older live
 *  item during merges; after this window the tombstone is pruned (a device
 *  offline longer than that may see one deleted item resurrect — accepted). */
export const TOMBSTONE_TTL_MS = 90 * 86_400_000;

function isLiveItem(item: any): boolean {
  return item?.deletedAt == null;
}

/** Union of two item lists by `id`; a later createdAt/updatedAt wins, ties go
 *  to the incoming item. Deletions propagate via tombstones (newer version
 *  beats the older live item), and stale tombstones are pruned past
 *  TOMBSTONE_TTL_MS so the lists don't grow forever. */
function mergeItemLists(current: any[], incoming: any[]): { list: any[]; changed: boolean } {
  const byId = new Map<string, any>();
  let changed = false;
  for (const item of current || []) if (item && item.id) byId.set(item.id, item);
  for (const item of incoming || []) {
    if (!item || typeof item !== "object" || !item.id) continue;
    const existing = byId.get(item.id);
    if (!existing) {
      byId.set(item.id, item);
      changed = true;
    } else if (itemVersion(item) > itemVersion(existing)) {
      byId.set(item.id, item);
      changed = true;
    } else if (itemVersion(item) === itemVersion(existing) && JSON.stringify(item) !== JSON.stringify(existing)) {
      byId.set(item.id, item);
      changed = true;
    }
  }
  let list = Array.from(byId.values());
  // Prune expired tombstones (deterministic by deletedAt, so all replicas
  // converge on the same cutoff).
  const pruned = list.filter((item) => isLiveItem(item) || Date.now() - item.deletedAt <= TOMBSTONE_TTL_MS);
  if (pruned.length !== list.length) {
    list = pruned;
    changed = true;
  }
  return { list: changed ? list : (current || []), changed };
}

/** Array-valued kinds (highlights / articleHighlights): `Record<key, item[]>`
 *  merged per key by per-item id. */
function mergeItemArrays(remote: Record<string, any>, local: Record<string, any>): MergeResult {
  const out: Record<string, any> = { ...remote };
  let changed = false;
  for (const [key, incoming] of Object.entries(local || {})) {
    if (!isSafeRecordKey(key)) continue;
    if (!Array.isArray(incoming)) continue;
    const current = Array.isArray(out[key]) ? out[key] : [];
    const merged = mergeItemLists(current, incoming);
    if (merged.changed) {
      out[key] = merged.list;
      changed = true;
    }
  }
  const json = changed ? JSON.stringify(out) : "";
  return { records: out, changed, json };
}

/** Set union (settings): `Record<key, value>`. Removal is not propagated — a
 *  removed key reappears until removed on every device. Settings keys are
 *  never deleted, so this is safe for its only remaining user. */
function mergeNotificationSetting(remote: any, local: any, key: string): { value: any; changed: boolean } | null {
  if (!key.startsWith("osler-notifications-v1::account:") && !key.startsWith("osler-notifications-meta-v1::account:")) return null;
  const parse = (value: any) => { if (typeof value !== "string") return value; try { return JSON.parse(value); } catch { return value; } };
  const remoteParsed = parse(remote);
  const localParsed = parse(local);
  const union = (a: any, b: any) => [...new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])])].slice(-200);
  let value: any;
  if (key.startsWith("osler-notifications-v1::account:")) {
    const byId = new Map<string, any>();
    for (const item of [...(Array.isArray(remoteParsed) ? remoteParsed : []), ...(Array.isArray(localParsed) ? localParsed : [])]) {
      if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
      const previous = byId.get(item.id);
      byId.set(item.id, previous ? { ...previous, ...item, readAt: Math.max(Number(previous.readAt) || 0, Number(item.readAt) || 0) || null } : item);
    }
    value = JSON.stringify([...byId.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 100));
  } else {
    const remoteMeta = remoteParsed && typeof remoteParsed === "object" ? remoteParsed : {};
    const localMeta = localParsed && typeof localParsed === "object" ? localParsed : {};
    const ticketSnap: Record<string, any> = { ...(remoteMeta.ticketSnap || {}) };
    for (const [id, incoming] of Object.entries(localMeta.ticketSnap || {})) {
      const current = ticketSnap[id];
      if (!current || Number((incoming as any)?.version ?? (incoming as any)?.updatedAt ?? 0) >= Number((current as any)?.version ?? (current as any)?.updatedAt ?? 0)) ticketSnap[id] = incoming;
    }
    // seenExamResults / examResultsSeeded / lastEditEventSeq are monotonic
    // (union / OR / max), exactly as the client merge in storage.ts treats
    // them: spreading the incoming meta wholesale let a stale device that
    // had not pulled the newer meta yet regress all three on its next push,
    // re-alerting released exam results and replaying content-edit events.
    value = JSON.stringify({ ...remoteMeta, ...localMeta, dismissedIds: union(remoteMeta.dismissedIds, localMeta.dismissedIds), seenAnnouncementIds: union(remoteMeta.seenAnnouncementIds, localMeta.seenAnnouncementIds), seenExamResults: union(remoteMeta.seenExamResults, localMeta.seenExamResults), examResultsSeeded: remoteMeta.examResultsSeeded === true || localMeta.examResultsSeeded === true, lastEditEventSeq: Math.max(Number(remoteMeta.lastEditEventSeq) || 0, Number(localMeta.lastEditEventSeq) || 0), ticketSnap, lastContentVersion: String(remoteMeta.lastContentVersion ?? "") >= String(localMeta.lastContentVersion ?? "") ? remoteMeta.lastContentVersion ?? localMeta.lastContentVersion ?? null : localMeta.lastContentVersion ?? null });
  }
  return { value, changed: value !== (typeof remote === "string" ? remote : JSON.stringify(remoteParsed)) };
}

function mergeUnion(remote: Record<string, any>, local: Record<string, any>): MergeResult {
  const out: Record<string, any> = { ...remote };
  let changed = false;
  // Device-local live exam state must never persist server-side, including
  // copies synced before the client exclusion shipped.
  for (const k of Object.keys(out)) {
    if (k.startsWith("osler-exam-")) { delete out[k]; changed = true; }
  }
  for (const [k, v] of Object.entries(local || {})) {
    if (!isSafeRecordKey(k) || k.startsWith("osler-exam-")) continue;
    const notificationMerge = mergeNotificationSetting(out[k], v, k);
    if (notificationMerge) {
      if (notificationMerge.changed) { out[k] = notificationMerge.value; changed = true; }
      continue;
    }
    if (!(k in out) || JSON.stringify(out[k]) !== JSON.stringify(v)) {
      out[k] = v;
      changed = true;
    }
  }
  const json = changed ? JSON.stringify(out) : "";
  return { records: out, changed, json };
}

/** Two-phase last-writer-wins set (bookmarks, per-video watched state):
 *  `Record<key, { a: addedAt, d?: deletedAt }>`. Each counter is a grow-only
 *  max, so the merge converges regardless of push order; a key is live iff
 *  `a > (d ?? 0)`. This is what lets a bookmark removed on one device STAY
 *  removed everywhere, while a later re-add (newer `a`) revives it. Legacy
 *  `1` values migrate to {a: 0}. */
function mergeBookmarkEntries(remote: Record<string, any>, local: Record<string, any>): MergeResult {
  const out: Record<string, any> = { ...remote };
  let changed = false;
  for (const [k, v] of Object.entries(local || {})) {
    if (!isSafeRecordKey(k)) continue;
    const inc = normalizeBookmarkEntry(v);
    const cur = k in out ? normalizeBookmarkEntry(out[k]) : { a: 0 };
    const merged = { a: Math.max(inc.a ?? 0, cur.a ?? 0), ...(inc.d || cur.d ? { d: Math.max(inc.d ?? 0, cur.d ?? 0) } : {}) };
    if (!(k in out) || JSON.stringify(out[k]) !== JSON.stringify(merged)) {
      out[k] = merged;
      changed = true;
    }
  }
  for (const [k, v] of Object.entries(out)) {
    const entry = normalizeBookmarkEntry(v);
    if (entry.d && entry.d > 1_000_000_000_000 && Date.now() - entry.d > TOMBSTONE_TTL_MS && (entry.a ?? 0) <= entry.d) {
      delete out[k];
      changed = true;
    } else if (JSON.stringify(v) !== JSON.stringify(entry)) {
      // A stored counter the normalizer had to heal (far-future, legacy
      // shape) must land, or it stays poisoned until that key is pushed.
      out[k] = entry;
      changed = true;
    }
  }
  const json = changed ? JSON.stringify(out) : "";
  return { records: out, changed, json };
}

/** Legacy bookmarks stored bare `1`s; treat anything without `a` as added at 0.
 *  Both counters are attacker-controllable, so a non-finite `d` must not survive
 *  as NaN: Math.max(NaN, x) is NaN, which JSON stores as null and the live check
 *  `a > (d ?? 0)` then reads as deleted. */
function normalizeBookmarkEntry(v: any): { a?: number; d?: number } {
  if (v && typeof v === "object") {
    const d = Number(v.d);
    // Heal far-future counters to now: a future `a` otherwise pins the
    // bookmark live against every present-day removal (`d` can never reach
    // it), and a future `d` pins it deleted against every re-add. Counters
    // a little ahead (skew, stampPast) are left alone.
    const nowMs = Date.now();
    const cap = (n: number) => (!Number.isFinite(n) || n <= 0 ? 0 : n > nowMs + MAX_FUTURE_SKEW_MS ? nowMs : n);
    const cappedD = cap(d);
    return { a: cap(Number(v.a)), ...(v.d && cappedD ? { d: cappedD } : {}) };
  }
  return { a: 0 };
}

/** How far past "now" a stamp may sit before it is treated as poison.
 *  Mirrors MAX_FUTURE_SKEW_MS in the client's p2p-guard, which refuses such
 *  payloads at import; the cloud door cannot refuse a whole push over one
 *  record (a skewed device would wedge), so it heals the stamp instead. */
export const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * Rewrite far-future ranking stamps to now, in both documents.
 *
 * A record stamped years ahead (skewed clock, crafted backup/P2P import
 * that then cloud-syncs) outranked every later edit and tombstone: the
 * deletion merged as "older" and the record resurrected on every pull,
 * permanently. Healing at the merge door means the stored stamp is never
 * more than the skew allowance ahead, so a present-day tombstone stamped
 * after the heal wins, and a pre-poisoned stored record heals on the next
 * push of its kind (`healedRemote` forces that write). Stamps within the
 * allowance — clock skew, the client's stampPast — are untouched.
 */
function sanitizeFutureStamps(
  doc: Record<string, any>,
  kind: SyncKind,
  nowMs: number,
): { doc: Record<string, any>; healed: boolean } {
  const ceiling = nowMs + MAX_FUTURE_SKEW_MS;
  // A stamp may arrive string-encoded ("9999999999999" from a crafted
  // backup/P2P import): itemTime ranks it through Number(), so healing
  // only numeric stamps left the string form stored verbatim and pinning
  // the record against every later edit and tombstone. A string within
  // the allowance is left exactly as it arrived.
  const clamp = (value: unknown): unknown => {
    const n = typeof value === "number" ? value
      : typeof value === "string" && value.trim() !== "" ? Number(value)
      : NaN;
    return Number.isFinite(n) && n > ceiling ? nowMs : value;
  };
  const cfg = TIMESTAMP_KIND[kind];
  const fields = kind === "flashcards"
    ? ["lastReviewed", "deletedAt"]
    : cfg
      ? [cfg.field, cfg.fallback, cfg.editField, "deletedAt"].filter((f): f is string => !!f)
      : null;
  let healed = false;
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(doc || {})) {
    if (fields && value && typeof value === "object" && !Array.isArray(value)) {
      let record = value;
      for (const field of fields) {
        const clamped = clamp(value[field]);
        if (clamped !== value[field]) {
          if (record === value) record = { ...value };
          record[field] = clamped;
          healed = true;
        }
      }
      out[key] = record;
    } else if (!fields && kind !== "bookmarks" && kind !== "videos" && kind !== "settings" && Array.isArray(value)) {
      // Item-list kinds (articleHighlights): per-item createdAt/updatedAt.
      out[key] = value.map((item) => {
        if (!item || typeof item !== "object") return item;
        let next = item;
        for (const field of ["createdAt", "updatedAt", "deletedAt"]) {
          const raw = item[field];
          const parsed = typeof raw === "number" ? raw
            : typeof raw === "string" ? (Number.isFinite(Number(raw)) && raw.trim() !== "" ? Number(raw) : Date.parse(raw))
            : NaN;
          if (Number.isFinite(parsed) && parsed > ceiling) {
            if (next === item) next = { ...item };
            next[field] = nowMs;
            healed = true;
          }
        }
        return next;
      });
    } else {
      out[key] = value;
    }
  }
  return { doc: healed ? out : doc, healed };
}

function mergeKindInner(remoteIn: Record<string, any>, localIn: Record<string, any>, kind: SyncKind): MergeResult {
  const strip = (doc: Record<string, any>) => Object.fromEntries(Object.entries(doc || {}).filter(([k]) => !k.startsWith("osler-exam-")));
  const remote = strip(remoteIn);
  const local = strip(localIn);
  // Flashcards are the one timestamp kind whose counters must not go backwards:
  // two devices that each reviewed the same card produced two records, newest
  // `lastReviewed` won the WHOLE record, and the deck's review count dropped
  // when the winning device happened to have the lower count.
  if (kind === "flashcards") return mergeFlashcardReviews(remote, local);
  const cfg = TIMESTAMP_KIND[kind];
  if (cfg) return mergeBy(remote, local, cfg);
  if (kind === "bookmarks") return mergeBookmarkEntries(remote, local);
  if (kind === "videos") return mergeBookmarkEntries(remote, local);
  if (kind === "settings") return mergeUnion(remote, local);
  return mergeItemArrays(remote, local);
}

/** Backward-compatible wrappers (kept for tests / callers that name kinds). */
export function mergeQbank(remote: Record<string, any>, local: Record<string, any>): MergeResult {
  return mergeKind(remote, local, "qbank");
}

export function mergeFlashcards(remote: Record<string, any>, local: Record<string, any>): MergeResult {
  return mergeKind(remote, local, "flashcards");
}

/* ── Gzip codec (base64 transport) ──────────────────────────────────── */

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Export so callers can decode a stored base64 payload without re-encoding. */
export { base64ToBytes };

/** gzip a string and return it as base64 (the wire/storage format). */
export async function gzipString(text: string): Promise<string> {
  const stream = new Blob([_encoder.encode(text)]).stream().pipeThrough(new CompressionStream("gzip"));
  const buf = await new Response(stream).arrayBuffer();
  return bytesToBase64(new Uint8Array(buf));
}

/** gunzip a raw byte array back to its original string. */
export async function gunzipBytes(bytes: Uint8Array): Promise<string> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const buf = await new Response(stream).arrayBuffer();
  return _decoder.decode(buf);
}

/** gunzip with a hard cap on the DECOMPRESSED size, enforced while streaming
 *  so a gzip bomb is aborted at `maxBytes` instead of buffering unbounded
 *  output into isolate memory. Used for untrusted request bodies.
 *
 *  Accepts a stream so the COMPRESSED bytes are never buffered whole either.
 *  That matters: a chunked upload carries no `content-length`, so the cheap
 *  up-front size test is unavailable, and buffering a 100 MB body into a 128 MB
 *  isolate is an out-of-memory crash reachable from the student sync route. The
 *  compressed size is bounded by the same limit, which is sound because gzip
 *  never expands — a body already past the limit compressed cannot decompress
 *  into something within it. */
export async function gunzipBytesBounded(
  input: ReadableStream<Uint8Array> | Uint8Array,
  maxBytes: number,
): Promise<string> {
  // Validate the limit itself. `total > NaN` is false for every total, so a NaN
  // or non-finite cap silently disables the whole bound — exactly the case this
  // function exists to prevent.
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 0;

  const source = input instanceof Uint8Array ? new Blob([input]).stream() : input;

  let compressed = 0;
  let overLimit = false;
  const meter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      compressed += chunk.byteLength;
      if (compressed > limit) {
        overLimit = true;
        controller.error(new Error("Request body is too large"));
        return;
      }
      controller.enqueue(chunk);
    },
  });

  const reader = source
    .pipeThrough(meter)
    .pipeThrough(new DecompressionStream("gzip"))
    .getReader();

  const chunks: Uint8Array[] = [];
  let total = 0;
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new Error("Request body is too large");
      chunks.push(value);
    }
  } catch (err) {
    // The meter errors the pipe, so surface the size reason rather than the
    // downstream stream's generic failure. A genuinely corrupt gzip keeps its
    // own error.
    if (overLimit) throw new Error("Request body is too large");
    throw err;
  } finally {
    await reader.cancel().catch(() => {});
  }
  let out = "";
  for (const chunk of chunks) out += decoder.decode(chunk, { stream: true });
  out += decoder.decode();
  return out;
}

/** Decompress a base64 gzip blob back to its original string. */
export async function gunzipString(b64: string): Promise<string> {
  return gunzipBytes(base64ToBytes(b64));
}

export function mergeKind(remoteIn: Record<string, any>, localIn: Record<string, any>, kind: SyncKind): MergeResult {
  const nowMs = Date.now();
  const remote = sanitizeFutureStamps(remoteIn || {}, kind, nowMs);
  const local = sanitizeFutureStamps(localIn || {}, kind, nowMs);
  const result = mergeKindInner(remote.doc, local.doc, kind);
  const stripped = Object.keys(remoteIn || {}).some((k) => k.startsWith("osler-exam-"));
  // A healed stored stamp must land even when the merge itself is a no-op,
  // or the poisoned record stays poisoned until some unrelated edit.
  if ((stripped || remote.healed) && !result.changed) {
    return { records: result.records, changed: true, json: JSON.stringify(result.records) };
  }
  return result;
}
