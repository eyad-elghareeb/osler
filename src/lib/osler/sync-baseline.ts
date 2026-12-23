/**
 * Hash baselines for delta sync pushes of the heavy kinds.
 *
 * The sync loop used to re-upload every record of a dirty kind on every
 * cycle: answering one question re-sent the whole qbank document, editing
 * one note re-sent every note. The worker already union-merges a subset
 * body into the stored document (the tracker kind has pushed per-record
 * for a long time), so a push only has to carry the records that changed
 * since the server last saw this device's state. This module is how the
 * client knows which those are without trusting write-site dirty flags:
 * a per-(account, instance, kind) baseline of record hashes, diffed
 * against a full local export at push time. A write that forgot to fire
 * its change event (annotation load migrations do exactly that) is still
 * caught, because the diff reads the records themselves.
 *
 * Data-loss safety is the whole design; every rule here fails toward a
 * full push or a pull, never toward assuming the server has something:
 *
 *  - A baseline means "these exact record hashes were on the server at
 *    `serverUpdatedAt`". It is established or advanced ONLY from a pull
 *    (entries are exactly the remote records received) or from a push the
 *    server acknowledged per kind (HTTP 200, no `errors[kind]`, numeric
 *    `updatedAt`) whose pre-push server state was KNOWN: the OCC header
 *    proved the server still held exactly the prior baseline (or, with
 *    no baseline, an empty kind). A full push into an unknown server
 *    state establishes nothing — the union merge keeps server records
 *    the push never carried, and baselining the sent subset at the ack
 *    token would hide them behind a matching HEAD forever. It forces a
 *    reconcile pull instead, which baselines the exact remote records.
 *    A 200 alone is not acceptance either: the worker's merge silently
 *    drops a record older than the one it already holds, so a sent
 *    record may be marked clean only when its merge time is at least
 *    the baseline entry's. Older sends stay dirty and force a
 *    pull/reconcile, which is the only way the local copy converges.
 *    A full push whose export is missing baseline ids (ghost-partial)
 *    carries those entries over and forces the same pull: the records
 *    are still on the server and must merge back, never be forgotten.
 *  - No baseline, a corrupt baseline, a baseline for another account or
 *    instance, a zero server token with entries, or baseline ids missing
 *    from the local export (ghost state: a cold cache, a hard delete, a
 *    lost store) all mean FULL push, never an empty delta. An empty local
 *    export against a non-empty baseline means reconcile-pull first —
 *    pushing emptiness and baselining it would cement a ghost.
 *  - The baseline lives in its own IndexedDB store, excluded from the
 *    memory-cache hydration and from local snapshots/backups/P2P: an
 *    older client must never sync it, restore it, or wipe data because
 *    of it, and record ids must not leak into transfer payloads. A full
 *    local wipe deletes the whole database, baseline included; logout
 *    clears it explicitly. When IndexedDB refuses to persist a proven
 *    baseline, a session-only memory copy stands in for it (cleared
 *    with logout/wipe, gone on reload) so the loop converges instead
 *    of pull/full-push looping on a baseline it can never store.
 *
 * Only the five heavy kinds delta-push. Everything else (settings,
 * bookmarks, videos, articleHighlights, tracker, ...) keeps its existing
 * full/narrowed push; the allowlist is exact.
 */

import {
  SYNC_BASELINE_STORE,
  idbDelete,
  idbGet,
  idbGetAll,
  idbPut,
  isSafeImportKey,
  openDB,
} from "./idb-cache";

/** The kinds whose documents are heavy enough to delta-push. Exact
 *  allowlist: a kind not named here always pushes the way it did before. */
export const HEAVY_SYNC_KINDS = [
  "annotations",
  "qbank",
  "sessions",
  "notes",
  "flashcards",
] as const;

export type HeavySyncKind = (typeof HEAVY_SYNC_KINDS)[number];

export function isHeavySyncKind(kind: string): kind is HeavySyncKind {
  return (HEAVY_SYNC_KINDS as readonly string[]).includes(kind);
}

export interface BaselineEntry {
  hash: string;
  /** The record's edit-inclusive merge timestamp when last known on the
   *  server (sessions: max(completedAt, updatedAt)). */
  mergeTime: number;
  /** Sessions only: the timestamp an OLDER worker ranks by
   *  (completedAt ?? startedAt, no edit stamp). The ack rule requires a
   *  sent session to clear BOTH times, so a new client against an old
   *  worker never marks clean a record that worker dropped. Additive
   *  and optional: baselines written before it existed validate as-is
   *  and read conservatively (workerTime falls back to mergeTime). */
  workerTime?: number;
}

export interface SyncBaseline {
  v: 1;
  accountId: string;
  /** The cloud instance (apiUrl) this baseline was established against.
   *  The same account id on another instance is another server. */
  apiUrl: string;
  kind: HeavySyncKind;
  /** The server's per-kind `updatedAt` token the entries were known at.
   *  Sent as the `x-sync-since-<kind>` OCC header on delta pushes, so a
   *  post-reload delta never goes out unchecked. */
  serverUpdatedAt: number;
  entries: Record<string, BaselineEntry>;
}

/** Who a baseline belongs to. Guest state never gets a baseline: there is
 *  no server copy to be in sync with, and a guest baseline must never
 *  carry into the account the guest later becomes. */
export interface BaselineIdentity {
  accountId: string;
  apiUrl: string;
}

const HASH_VERSION = "1";
let unhashableCounter = 0;

/**
 * Versioned record hash: JSON length plus two 32-bit FNV variants
 * (1a and 1) over the serialized record. Key-order differences between
 * replicas degrade to false-dirty (the record is re-sent and the server
 * merge no-ops it), never to false-clean. A record that cannot serialize
 * hashes unique every time, so it is always dirty rather than ever
 * assumed synced.
 */
export function hashRecord(record: unknown): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(record);
  } catch {
    json = undefined;
  }
  if (json === undefined) return `${HASH_VERSION}:unhashable:${++unhashableCounter}`;
  let fnv1a = 0x811c9dc5;
  let fnv1 = 0x811c9dc5;
  for (let i = 0; i < json.length; i++) {
    const code = json.charCodeAt(i);
    fnv1a = Math.imul(fnv1a ^ code, 0x01000193);
    fnv1 = Math.imul(fnv1, 0x01000193) ^ code;
  }
  return `${HASH_VERSION}:${json.length}:${(fnv1a >>> 0).toString(16)}:${(fnv1 >>> 0).toString(16)}`;
}

/**
 * The edit-inclusive timestamp this record merges by, mirroring the
 * worker's TIMESTAMP_KIND (sync-docs.ts). Sessions additionally carry a
 * client `updatedAt` stamp for post-completion edits (completedAt is
 * frozen for analytics): the stamp is what lets another device's pull
 * — and this ack rule — tell the edit apart from the copy it replaced.
 */
export function mergeTimeFor(kind: HeavySyncKind, record: unknown): number {
  if (!record || typeof record !== "object") return 0;
  const r = record as Record<string, unknown>;
  let t: unknown;
  switch (kind) {
    case "qbank":
      t = r.timestamp;
      break;
    case "flashcards":
      t = r.lastReviewed;
      break;
    case "sessions": {
      t = r.completedAt;
      if (t === undefined || t === null || t === 0) t = r.startedAt;
      const base = Number(t || 0);
      const edited = Number(r.updatedAt || 0);
      const best = Math.max(
        Number.isFinite(base) ? base : 0,
        Number.isFinite(edited) ? edited : 0,
      );
      return best;
    }
    case "notes":
    case "annotations":
      t = r.updatedAt;
      break;
  }
  const n = Number(t || 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * The timestamp an OLDER worker ranks this record by. Only sessions
 * differ: a worker predating the edit-aware rank compares
 * `completedAt ?? startedAt` and silently drops a tombstone whose
 * delete time is older than another device's flag-toggle `updatedAt`
 * (and vice versa). The ack rule checks both times so acceptance is
 * proven against either worker generation.
 */
export function workerTimeFor(kind: HeavySyncKind, record: unknown): number {
  if (kind !== "sessions") return mergeTimeFor(kind, record);
  if (!record || typeof record !== "object") return 0;
  const r = record as Record<string, unknown>;
  let t: unknown = r.completedAt;
  if (t === undefined || t === null || t === 0) t = r.startedAt;
  const n = Number(t || 0);
  return Number.isFinite(n) ? n : 0;
}

function entryForRecord(kind: HeavySyncKind, record: unknown): BaselineEntry {
  return {
    hash: hashRecord(record),
    mergeTime: mergeTimeFor(kind, record),
    ...(kind === "sessions" ? { workerTime: workerTimeFor(kind, record) } : {}),
  };
}

/** Baseline entries for a record set exactly as given. Unsafe ids
 *  (`__proto__` and friends) get no entry: the worker drops them too,
 *  so they can never sync — the diff skips them as well rather than
 *  leaving the kind forever-dirty (or setting a prototype). */
export function entriesForRecords(
  kind: HeavySyncKind,
  records: Record<string, unknown>,
): Record<string, BaselineEntry> {
  const entries: Record<string, BaselineEntry> = Object.create(null);
  for (const [id, record] of Object.entries(records ?? {})) {
    if (!isSafeImportKey(id)) continue;
    entries[id] = entryForRecord(kind, record);
  }
  return entries;
}

export interface BaselineDiff {
  /** Records whose hash differs from the baseline (new, edited and
   *  tombstone records alike — a deletion is a changed record). */
  changed: Record<string, unknown>;
  changedIds: string[];
  /** Baseline ids absent from the local export. Any of these makes the
   *  baseline unusable for a delta: the local store lost records the
   *  server is known to hold, so only a full push (or a pull, when the
   *  export is empty) can re-establish the truth. */
  missingBaselineIds: string[];
}

export function diffAgainstBaseline(
  records: Record<string, unknown>,
  baseline: SyncBaseline,
): BaselineDiff {
  // Null-prototype: record ids are attacker-controllable, and assigning
  // `changed["__proto__"]` on a plain object sets its prototype instead
  // of carrying the record. Unsafe ids are skipped outright — the
  // worker drops them, so diffing them in would dirty the kind forever
  // for a record that can never land.
  const changed: Record<string, unknown> = Object.create(null);
  const changedIds: string[] = [];
  for (const [id, record] of Object.entries(records ?? {})) {
    if (!isSafeImportKey(id)) continue;
    const entry = baseline.entries[id];
    if (!entry || entry.hash !== hashRecord(record)) {
      changed[id] = record;
      changedIds.push(id);
    }
  }
  const missingBaselineIds: string[] = [];
  for (const id of Object.keys(baseline.entries)) {
    if (!Object.prototype.hasOwnProperty.call(records ?? {}, id)) {
      missingBaselineIds.push(id);
    }
  }
  return { changed, changedIds, missingBaselineIds };
}

export type KindPushPlan =
  | {
      mode: "delta";
      /** Only the changed records; the server union-merges them. */
      records: Record<string, unknown>;
      /** OCC token to send as `x-sync-since-<kind>`. */
      since: number;
      diff: BaselineDiff;
    }
  | {
      mode: "full";
      records: Record<string, unknown>;
      /** Why a delta was not safe. `ghost` = a baseline existed but did
       *  not describe this export; `first` = no usable baseline at all. */
      reason: "first" | "ghost";
      diff: BaselineDiff | null;
    }
  | {
      /** Valid baseline and an empty diff: the kind is already synced.
       *  Omit it from the payload; if every kind omits, skip the PUT. */
      mode: "clean";
      diff: BaselineDiff;
    }
  | {
      /** Empty local export against a server known to hold records.
       *  Pull/reconcile first; never push or baseline the emptiness. */
      mode: "reconcile";
      diff: BaselineDiff | null;
    };

/**
 * Decide how one heavy kind pushes, given its full local export and the
 * baseline loaded for this account/instance (null when absent, corrupt,
 * or another identity's — the caller distinguishes only for reporting).
 */
export function planKindPush(
  records: Record<string, unknown>,
  baseline: SyncBaseline | null,
): KindPushPlan {
  const localCount = Object.keys(records ?? {}).length;
  if (!baseline) {
    // First push for this identity: always the whole kind. The baseline
    // is established from the acknowledgement, never assumed beforehand.
    return { mode: "full", records, reason: "first", diff: null };
  }
  const diff = diffAgainstBaseline(records, baseline);
  const baselineCount = Object.keys(baseline.entries).length;
  if (localCount === 0 && baselineCount > 0) {
    // Ghost-empty: a cold cache or a lost store reading as "the student
    // deleted everything". The server copy is the truth; pull it back.
    return { mode: "reconcile", diff };
  }
  if (baseline.serverUpdatedAt <= 0) {
    if (baselineCount === 0 && localCount === 0) {
      // Proven-empty on both sides (a pull of an empty kind): clean.
      return { mode: "clean", diff };
    }
    // Entries without a server token prove nothing about the server.
    return { mode: "full", records, reason: "ghost", diff };
  }
  if (diff.missingBaselineIds.length > 0) {
    return { mode: "full", records, reason: "ghost", diff };
  }
  if (diff.changedIds.length === 0) return { mode: "clean", diff };
  return { mode: "delta", records: diff.changed, since: baseline.serverUpdatedAt, diff };
}

/**
 * Baseline from a pull: entries are EXACTLY the remote records received,
 * never unioned with the old baseline. Local-only records and records
 * the local merge transformed (note conflict copies, flashcard counter
 * maxima, qbank counter merges) therefore hash differently from — or
 * are absent from — the baseline and stay dirty until pushed, while a
 * pure pulled record is never re-pushed.
 */
export function baselineFromPull(
  identity: BaselineIdentity,
  kind: HeavySyncKind,
  remoteRecords: Record<string, unknown>,
  remoteUpdatedAt: number,
): SyncBaseline {
  return {
    v: 1,
    accountId: identity.accountId,
    apiUrl: identity.apiUrl,
    kind,
    serverUpdatedAt:
      typeof remoteUpdatedAt === "number" && Number.isFinite(remoteUpdatedAt)
        ? remoteUpdatedAt
        : 0,
    entries: entriesForRecords(kind, remoteRecords ?? {}),
  };
}

export interface AdvanceResult {
  /** The baseline to persist, or null to persist nothing (the prior
   *  baseline, if any, stays exactly as it was). */
  baseline: SyncBaseline | null;
  /** Sent records the server may have dropped (older than the baseline
   *  entry) or that could not be proven stored. Non-empty means the kind
   *  stays dirty and must pull/reconcile before it can be called clean. */
  uncleanIds: string[];
  /** The kind must reconcile-pull before it can be called clean, even
   *  when every sent record was proven: server records the push did not
   *  carry (ghost-partial export, unknown pre-push server state) are
   *  still only on the server and must merge back locally. */
  forcePull: boolean;
  /** True only when every sent record is proven on the server AND no
   *  reconcile pull is owed. */
  clean: boolean;
}

/**
 * Advance/establish a baseline from a push acknowledgement.
 *
 * `ackUpdatedAt` must be the numeric per-kind token from the response
 * and `hasError` the per-kind `errors` entry; anything else (a missing
 * ack from an older worker, a refused kind) advances nothing. Callers
 * must not call this at all for a failed request (400/409/413/429/5xx/
 * timeout): those advance nothing by construction.
 *
 * `serverKnown` is the caller's proof about the pre-push server state:
 * the OCC header sent with the push matched the prior baseline's token
 * (so the server held exactly the prior entries at merge time), or —
 * with no prior — matched 0 (the server kind was empty). A delta push
 * always carries that proof by construction. Without it, a full push
 * establishes NOTHING: the union merge keeps whatever server records
 * the export did not carry, and a sent-subset baseline at the ack
 * token would hide them behind a matching HEAD forever. The result
 * forces a reconcile pull, which baselines the exact remote records.
 *
 * The ack rule: a sent record is marked clean only if it is new to the
 * baseline or it clears the baseline entry on every time the merge
 * ranks by (edit time, and for sessions the older worker's
 * completedAt rank too). The worker drops older records silently, and
 * a flashcard counter-merge can differ from what was sent, so an older
 * send proves nothing about the server copy — its baseline entry is
 * kept as-is and the id is reported unclean. An ack token that did not
 * move past the prior token proves the merge took nothing new, so any
 * sent record differing from its baseline entry is unclean too.
 *
 * Prior entries for ids a FULL export did not carry are carried over
 * and force a pull (ghost-partial): those records are known to be on
 * the server and missing locally, so forgetting them would strand
 * them server-side behind a clean baseline.
 */
export function advanceBaselineAfterPush(input: {
  identity: BaselineIdentity;
  kind: HeavySyncKind;
  prior: SyncBaseline | null;
  mode: "full" | "delta";
  sentRecords: Record<string, unknown>;
  ackUpdatedAt: unknown;
  hasError: boolean;
  serverKnown?: boolean;
}): AdvanceResult {
  const { identity, kind, prior, mode, sentRecords, ackUpdatedAt, hasError } = input;
  const serverKnown = input.serverKnown ?? mode === "delta";
  const sentIds = Object.keys(sentRecords ?? {}).filter(isSafeImportKey);
  if (hasError || typeof ackUpdatedAt !== "number" || !Number.isFinite(ackUpdatedAt) || ackUpdatedAt < 0) {
    return { baseline: null, uncleanIds: sentIds, forcePull: !hasError, clean: false };
  }
  if (ackUpdatedAt === 0 && sentIds.length > 0) {
    // Records were sent but the ack claims the server kind is empty:
    // a real merge into an empty kind mints a token, so this ack
    // proves nothing was stored (older/broken worker, dropped kind).
    return { baseline: null, uncleanIds: sentIds, forcePull: true, clean: false };
  }
  if (prior && ackUpdatedAt < prior.serverUpdatedAt) {
    // The server token went backwards (rollback, restored instance, a
    // different server behind the same URL): what the baseline claims
    // may not be there. Prove nothing; the reconcile pull re-establishes.
    return { baseline: null, uncleanIds: sentIds, forcePull: true, clean: false };
  }
  if (mode === "full" && sentIds.length === 0 && ackUpdatedAt > 0) {
    // An empty full push acknowledged with a live token: the server
    // holds records this export did not carry (a ghost-empty export, or
    // another device's data). Baselining emptiness at that token would
    // claim the server is empty and suppress the pull that recovers it.
    // The one provable case — prior baseline already empty at this
    // exact token — stays clean.
    const provenEmpty =
      prior !== null &&
      prior.serverUpdatedAt === ackUpdatedAt &&
      Object.keys(prior.entries).length === 0;
    if (!provenEmpty) return { baseline: null, uncleanIds: [], forcePull: true, clean: false };
  }
  // Carry every prior entry forward in both modes: a delta's unsent ids
  // are unchanged on the server, and a full export's missing ids are
  // ghost state that must not be forgotten (see forcePull below).
  const entries: Record<string, BaselineEntry> = Object.assign(
    Object.create(null),
    prior?.entries ?? {},
  );
  const sentIdSet = new Set(sentIds);
  let forcePull =
    mode === "full" &&
    prior !== null &&
    Object.keys(prior.entries).some((id) => !sentIdSet.has(id));
  const uncleanIds: string[] = [];
  const ackUnmoved = prior !== null && ackUpdatedAt === prior.serverUpdatedAt;
  for (const [id, record] of Object.entries(sentRecords ?? {})) {
    if (!isSafeImportKey(id)) continue;
    const mergeTime = mergeTimeFor(kind, record);
    const workerTime = workerTimeFor(kind, record);
    const priorEntry = prior?.entries[id];
    const hash = hashRecord(record);
    if (
      (priorEntry &&
        (mergeTime < priorEntry.mergeTime ||
          // Sessions: an older worker ranks by completedAt alone, so a
          // send that clears the edit time but not the worker time may
          // have been dropped by that worker. Require both; the pull
          // then shows whichever copy the server actually kept.
          workerTime < (priorEntry.workerTime ?? priorEntry.mergeTime) ||
          // Flashcards counter-merge: at an equal lastReviewed the server
          // keeps the larger counters, so the stored record can differ
          // from the sent one in a way the merge time cannot prove. Stay
          // unclean and let the reconcile pull show the merged truth; a
          // genuine newer review (mergeTime greater) is unaffected.
          (kind === "flashcards" &&
            mergeTime === priorEntry.mergeTime &&
            hash !== priorEntry.hash) ||
          (ackUnmoved && hash !== priorEntry.hash))) ||
      (!priorEntry && ackUnmoved)
    ) {
      // Older than what the server was already known to hold (or the
      // token never moved): the merge dropped it, or counter-merged
      // past it. Keep the prior entry — never forget the server copy
      // exists — and owe a pull to converge the local copy.
      if (priorEntry) entries[id] = priorEntry;
      else delete entries[id];
      uncleanIds.push(id);
      forcePull = true;
      continue;
    }
    entries[id] = entryForRecord(kind, record);
  }
  if (!serverKnown) {
    // The pre-push server state was not proven, so the ack token may
    // cover server records this push never carried. Persist nothing:
    // a prior baseline stays at its old token (HEAD will mismatch and
    // pull), and with no prior the next scan full-pushes and pulls.
    return { baseline: null, uncleanIds, forcePull: true, clean: false };
  }
  return {
    baseline: {
      v: 1,
      accountId: identity.accountId,
      apiUrl: identity.apiUrl,
      kind,
      serverUpdatedAt: ackUpdatedAt,
      entries,
    },
    uncleanIds,
    forcePull,
    clean: uncleanIds.length === 0 && !forcePull,
  };
}

/* ── Persistence (own IDB store; see the module header) ─────────────── */

export function baselineKey(identity: BaselineIdentity, kind: HeavySyncKind): string {
  return [
    encodeURIComponent(identity.accountId),
    encodeURIComponent(identity.apiUrl),
    kind,
  ].join("|");
}

/** Strict shape/identity validation. Anything off — wrong version,
 *  another account or instance, a non-numeric token, a malformed entry —
 *  is corrupt and must behave as no baseline (full push), never as a
 *  partially trusted one. */
export function validateBaseline(
  raw: unknown,
  identity: BaselineIdentity,
  kind: HeavySyncKind,
): SyncBaseline | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const b = raw as Record<string, unknown>;
  if (b.v !== 1) return null;
  if (b.accountId !== identity.accountId || b.apiUrl !== identity.apiUrl) return null;
  if (b.kind !== kind) return null;
  if (
    typeof b.serverUpdatedAt !== "number" ||
    !Number.isFinite(b.serverUpdatedAt) ||
    b.serverUpdatedAt < 0
  ) {
    return null;
  }
  if (!b.entries || typeof b.entries !== "object" || Array.isArray(b.entries)) return null;
  const entries: Record<string, BaselineEntry> = {};
  for (const [id, entry] of Object.entries(b.entries as Record<string, unknown>)) {
    if (!isSafeImportKey(id)) return null;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const e = entry as Record<string, unknown>;
    if (typeof e.hash !== "string" || !e.hash.startsWith(`${HASH_VERSION}:`)) return null;
    if (typeof e.mergeTime !== "number" || !Number.isFinite(e.mergeTime) || e.mergeTime < 0) {
      return null;
    }
    if (
      e.workerTime !== undefined &&
      (typeof e.workerTime !== "number" || !Number.isFinite(e.workerTime) || e.workerTime < 0)
    ) {
      return null;
    }
    entries[id] = {
      hash: e.hash,
      mergeTime: e.mergeTime,
      ...(typeof e.workerTime === "number" ? { workerTime: e.workerTime } : {}),
    };
  }
  return {
    v: 1,
    accountId: identity.accountId,
    apiUrl: identity.apiUrl,
    kind,
    serverUpdatedAt: b.serverUpdatedAt,
    entries,
  };
}

/**
 * Bumped synchronously when every baseline is cleared (logout, account
 * switch, wipe). A load or save already in flight across the clear
 * must not resurrect the previous account's baseline afterwards, so
 * the epoch is re-checked after every awaited step. The check-to-put
 * gap is real — a clear can land between the check and the put
 * transaction's creation, letting the put land after the clear — so a
 * save that finds the epoch moved after its put deletes its own row
 * again before reporting "cleared".
 */
let baselineEpoch = 0;

/**
 * Session-only fallback for a baseline IndexedDB refused to persist
 * (quota, a wedged store). Without it a persistently failing store
 * looped forever: the ack proved the records, the save failed, the
 * forced pull refreshed a baseline that also failed to save, and the
 * next cycle full-pushed into an unproven server state or 409ed on a
 * stale OCC token — never clean, and the loop's degrade budget could
 * never accumulate a second qualifying failure. The memory copy is
 * the same proven baseline (entries exactly from a pull or an ack),
 * keyed by identity like the stored row, and it only ever wins a load
 * when it is strictly newer than the stored row, so a sibling tab's
 * persisted advance still takes precedence. It is cleared with every
 * clear (logout, account switch, wipe) and never survives a reload —
 * after one, the stored row (or its absence) plans the safe full
 * push / reconcile pull again.
 */
const memoryBaselines = new Map<string, SyncBaseline>();

function cloneBaseline(baseline: SyncBaseline): SyncBaseline {
  const entries: Record<string, BaselineEntry> = Object.create(null);
  for (const [id, entry] of Object.entries(baseline.entries)) {
    entries[id] = { ...entry };
  }
  return { ...baseline, entries };
}

export interface LoadedBaseline {
  baseline: SyncBaseline | null;
  /** A row existed but did not validate (corrupt, or another identity's
   *  row under this key). Distinct from absent only for reporting; both
   *  plan a full push. */
  corrupt: boolean;
}

interface LoadedBaselineInternal extends LoadedBaseline {
  source: "idb" | "memory" | null;
}

/** Read one baseline fresh from IndexedDB — another tab may have
 *  advanced it, and a stale copy would delta against a server state
 *  that no longer exists — falling back to the session memory copy
 *  only when it is strictly newer than the stored row (the stored
 *  row could not be written past it) or no stored row validates. A
 *  storage failure with no memory copy reads as absent: the safe
 *  direction is a full push. */
async function loadBaselineInternal(
  identity: BaselineIdentity,
  kind: HeavySyncKind,
): Promise<LoadedBaselineInternal> {
  const epoch = baselineEpoch;
  let stored: SyncBaseline | null = null;
  let corrupt = false;
  try {
    const raw = await idbGet<unknown>(SYNC_BASELINE_STORE, baselineKey(identity, kind));
    if (epoch !== baselineEpoch) return { baseline: null, corrupt: false, source: null };
    if (raw !== null && raw !== undefined) {
      stored = validateBaseline(raw, identity, kind);
      corrupt = stored === null;
    }
  } catch {
    if (epoch !== baselineEpoch) return { baseline: null, corrupt: false, source: null };
    // Stored row unreadable: the memory copy below is the only claim.
  }
  // No await between the epoch check and this read, so a clear cannot
  // interleave and resurrect a pre-clear memory copy.
  const memory = memoryBaselines.get(baselineKey(identity, kind));
  const memoryBaseline = memory ? validateBaseline(memory, identity, kind) : null;
  if (
    memoryBaseline &&
    (!stored || memoryBaseline.serverUpdatedAt > stored.serverUpdatedAt)
  ) {
    return { baseline: cloneBaseline(memoryBaseline), corrupt: false, source: "memory" };
  }
  return { baseline: stored, corrupt: stored ? false : corrupt, source: stored ? "idb" : null };
}

export async function loadBaseline(
  identity: BaselineIdentity,
  kind: HeavySyncKind,
): Promise<LoadedBaseline> {
  const { baseline, corrupt } = await loadBaselineInternal(identity, kind);
  return { baseline, corrupt };
}

/**
 * Persist a baseline, refusing to overwrite a newer one: another tab may
 * have pushed or pulled past this state while this tab was in flight,
 * and regressing the token would delta against a stale server view (the
 * OCC check would 409 and reconcile, but the entries would already have
 * forgotten records). `allowRegress` is only for a reconcile that proved
 * from HEAD that the server token itself went backwards.
 *
 * The result distinguishes a refused overwrite (a sibling tab is
 * ahead: reconcile against it) from a storage error (IndexedDB
 * refused the write: the proven baseline is kept in session memory
 * so the loop converges on it instead of pull/repush-looping, and
 * the caller still hears "error" because nothing persisted) and from
 * a clear that landed mid-save (the baseline must not resurrect).
 */
export type SaveBaselineResult = "saved" | "refused-newer" | "error" | "cleared";

export async function saveBaseline(
  baseline: SyncBaseline,
  opts?: { allowRegress?: boolean },
): Promise<SaveBaselineResult> {
  const epoch = baselineEpoch;
  const identity = { accountId: baseline.accountId, apiUrl: baseline.apiUrl };
  const key = baselineKey(identity, baseline.kind);
  try {
    const existing = await loadBaselineInternal(identity, baseline.kind);
    if (epoch !== baselineEpoch) return "cleared";
    if (
      existing.baseline &&
      existing.baseline.serverUpdatedAt > baseline.serverUpdatedAt &&
      !opts?.allowRegress
    ) {
      // A persisted sibling advance supersedes any stale memory copy;
      // a memory-sourced newer baseline is the claim itself, keep it.
      if (existing.source === "idb") memoryBaselines.delete(key);
      return "refused-newer";
    }
    await idbPut(SYNC_BASELINE_STORE, key, baseline);
    if (epoch !== baselineEpoch) {
      // A clear landed while the put was in flight and the put may
      // have landed after the clear's transaction: delete the row
      // again. If a post-clear save already replaced it, deleting
      // that only costs a safe full push.
      try {
        await idbDelete(SYNC_BASELINE_STORE, key);
      } catch {
        /* the row is identity-keyed and revalidated on load */
      }
      return "cleared";
    }
    // The stored row is authoritative now — including an allowRegress
    // save older than the memory copy, which must not win it back.
    memoryBaselines.delete(key);
    return "saved";
  } catch {
    if (epoch !== baselineEpoch) return "cleared";
    memoryBaselines.set(key, cloneBaseline(baseline));
    return "error";
  }
}

/** Drop every baseline on the device (logout, account switch). Record
 *  ids are the student's data shape; they do not outlive the session on
 *  a shared device. Best-effort and never throws into sign-out. */
export async function clearAllBaselines(): Promise<void> {
  baselineEpoch += 1;
  memoryBaselines.clear();
  try {
    const db = await openDB();
    if (!db.objectStoreNames.contains(SYNC_BASELINE_STORE)) return;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SYNC_BASELINE_STORE, "readwrite");
      tx.objectStore(SYNC_BASELINE_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("baseline clear aborted"));
    });
  } catch {
    try {
      const rows = await idbGetAll<{ key: string }>(SYNC_BASELINE_STORE);
      for (const row of rows ?? []) {
        if (row?.key) await idbDelete(SYNC_BASELINE_STORE, row.key);
      }
    } catch {
      /* a baseline that cannot be cleared is keyed to its identity and
         revalidated on every load; it cannot delta another account */
    }
  }
}
