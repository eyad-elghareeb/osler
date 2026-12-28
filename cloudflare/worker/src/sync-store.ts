/**
 * The sync store: what a device's documents look like in D1, and how a push is
 * merged into them.
 *
 * The admin handler reads a user's whole document set, and the sync routes push
 * and pull it, so this cannot stay in index.ts - one of those two callers would
 * import the file it lives in. It also owns the per-user storage budget, because
 * the merge and the quota are decided together.
 */
import type { Env, UserRow } from "./env";

/** The free-tier ceiling on a user's stored documents, raised by a plan that
 *  grants more (see userStorageLimit). */
import { now, id, encoder } from "./core";
import { ensureShardSchema, syncDb, userSyncShard } from "./d1";
import { json, validate } from "./http";
import { MAX_DOCUMENT_BYTES, MAX_STORED_PAYLOAD_BYTES, RETIRED_SYNC_KINDS, SYNC_KINDS, type SyncKind, base64ToBytes, gunzipBytes, gzipString, mergeKind, parseSinceByKind } from "./sync-docs";
import { type HeadMetaRow, countHeadPayload, summarizeHeadMeta } from "./sync-head";
import { SEGMENTED_KINDS, baseKindOfRow, packKindSegments, projectUserStorageBytes, splitSegmentKind, unchangedSegmentKinds } from "./sync-orchestrator";
import { recordQuestionQuality } from "./analytics";
import { billingSettings } from "./worker-plan";
import { readEntitlementsForUser, resolveAccess, storageLimitFor } from "./entitlements";
// Per-user total raw storage budget across all sync kinds (25MB). The kinds
// each capped at 2MB sum to more than that, so 25MB is the budget the UI
// advertises and the per-kind caps are the practical ceiling.
export const MAX_USER_STORAGE_BYTES = 25_600_000;
/** Minimal user shape the sync helpers need. */
export type SyncUser = Pick<UserRow, "id" | "sync_shard">;

export async function getDocument(env: Env, user: SyncUser, kind: string): Promise<{ records: Record<string, any>; updatedAt: number }> {
  const shard = userSyncShard(user);
  await ensureShardSchema(env, "sync", shard);
  const db = syncDb(env, shard);
  if (SEGMENTED_KINDS.has(kind)) {
    // Orchestrator read path: assemble every segment row of the kind (plus
    // any pre-segmentation plain row) — records are disjoint across segments,
    // so assembly is a concat and updatedAt is the newest segment. A corrupt
    // segment is skipped rather than voiding the user's whole kind.
    const rows = await db.prepare("SELECT kind, payload, compressed, updated_at FROM progress_documents WHERE user_id = ? AND (kind = ? OR kind LIKE ?)").bind(user.id, kind, `${kind}${":"}%`).all<{ kind: string; payload: string; compressed: number; updated_at: number }>();
    const parts = (rows.results || [])
      .map((row) => ({ row, seg: splitSegmentKind(row.kind)?.index ?? 0 }))
      .sort((a, b) => a.seg - b.seg);
    let records: Record<string, any> = {};
    let updatedAt = 0;
    for (const { row } of parts) {
      try {
        const json = row.compressed ? await gunzipBytes(base64ToBytes(row.payload)) : row.payload;
        Object.assign(records, JSON.parse(json));
      } catch { /* skip corrupt segment — contained data loss, not a 500 */ }
      updatedAt = Math.max(updatedAt, Number(row.updated_at) || 0);
    }
    return { records, updatedAt };
  }
  const row = await db.prepare("SELECT payload, compressed, updated_at FROM progress_documents WHERE user_id = ? AND kind = ?").bind(user.id, kind).first<{ payload: string; compressed: number; updated_at: number }>();
  if (!row || !row.payload) return { records: {}, updatedAt: 0 };
  try {
    const json = row.compressed ? await gunzipBytes(base64ToBytes(row.payload)) : row.payload;
    return { records: JSON.parse(json), updatedAt: row.updated_at };
  } catch { return { records: {}, updatedAt: 0 }; }
}

type StoredDocumentRow = {
  kind: string;
  payload: string;
  compressed: number;
  raw_bytes: number;
  updated_at: number;
};

/** Read several logical documents with one D1 query. Segmented kinds are
 * assembled in memory in segment order, matching getDocument's behavior.
 * This keeps sync pulls and account exports from issuing one D1 round trip per
 * logical kind.
 *
 * `raw_bytes` rides along in the same SELECT so the caller can report the
 * user's storage total without a second round trip — the quota used to be a
 * separate sequential `SELECT SUM(raw_bytes)` that re-read rows this query had
 * already paid for. Returns that sum on `usedBytes`; the caller decides whether
 * it covers the whole user (it does only when every kind was requested).
 *
 * `storedJson` is the decoded payload of every physical row that decoded,
 * keyed by its row kind ("qbank:2"). The push path compares new segments
 * against it to skip unchanged writes; it used to re-SELECT and re-gunzip
 * the segmented rows for that comparison after already fetching them here,
 * so the map rides along instead. Rows that fail to decode stay absent —
 * always rewritten, the self-heal the comparison already had. */
export async function getDocumentsBatch(
  env: Env,
  user: SyncUser,
  requestedKinds: readonly string[],
): Promise<{ docs: Record<string, { records: Record<string, any>; updatedAt: number }>; usedBytes: number; storedJson: Map<string, string> }> {
  if (requestedKinds.length === 0) return { docs: {}, usedBytes: 0, storedJson: new Map() };
  const shard = userSyncShard(user);
  await ensureShardSchema(env, "sync", shard);
  const db = syncDb(env, shard);
  const requested = new Set(requestedKinds);
  const segmentedKinds = requestedKinds.filter((kind) => SEGMENTED_KINDS.has(kind));
  const plainKinds = requestedKinds.filter((kind) => !SEGMENTED_KINDS.has(kind));
  const clauses = [
    ...plainKinds.map(() => "kind = ?"),
    ...segmentedKinds.flatMap(() => ["kind = ?", "kind LIKE ?"]),
  ];
  const bindings: string[] = [user.id, ...plainKinds, ...segmentedKinds.flatMap((kind) => [kind, `${kind}${":"}%`])];
  const rows = await db
    .prepare(`SELECT kind, payload, compressed, raw_bytes, updated_at FROM progress_documents WHERE user_id = ? AND (${clauses.join(" OR ")})`)
    .bind(...bindings)
    .all<StoredDocumentRow>();
  const usedBytes = (rows.results || []).reduce((sum, row) => sum + (Number(row.raw_bytes) || 0), 0);
  const grouped = new Map<string, StoredDocumentRow[]>();
  for (const row of rows.results || []) {
    // A physical row belongs to the requested kind it is named for: the
    // plain row, or a segment row under "kind:". Malformed segment names
    // ("notes:0", "notes:abc" — zombie rows an old bug left) still belong
    // to their kind: getDocument's LIKE read assembled their records and
    // the next push deletes the rows, so grouping by the parsed base
    // (which rejects those names) would drop the records instead.
    const base = requested.has(row.kind)
      ? row.kind
      : [...requested].filter((kind) => row.kind.startsWith(`${kind}:`)).sort((a, b) => b.length - a.length)[0];
    if (!base) continue;
    const group = grouped.get(base) ?? [];
    group.push(row);
    grouped.set(base, group);
  }

  const docs: Record<string, { records: Record<string, any>; updatedAt: number }> = {};
  const storedJson = new Map<string, string>();
  for (const kind of requestedKinds) {
    const rowsForKind = (grouped.get(kind) ?? []).sort((a, b) =>
      (splitSegmentKind(a.kind)?.index ?? 0) - (splitSegmentKind(b.kind)?.index ?? 0),
    );
    // Preserve getDocument's exact plain-kind behavior: one row is returned
    // as-is, including its parsed value and its own updated_at timestamp.
    if (!SEGMENTED_KINDS.has(kind)) {
      const row = rowsForKind[0];
      if (!row || !row.payload) {
        docs[kind] = { records: {}, updatedAt: 0 };
        continue;
      }
      try {
        const json = row.compressed ? await gunzipBytes(base64ToBytes(row.payload)) : row.payload;
        storedJson.set(row.kind, json);
        docs[kind] = { records: JSON.parse(json), updatedAt: row.updated_at };
      } catch {
        docs[kind] = { records: {}, updatedAt: 0 };
      }
      continue;
    }

    const records: Record<string, any> = {};
    // The token is the newest row's, corrupt or not — getDocument's rule.
    // Answering only parsed rows' max would mint a token behind a corrupt
    // newest segment, and the next push's OCC check would compare against
    // a snapshot the store never actually held.
    const updatedAt = rowsForKind.reduce((max, row) => Math.max(max, Number(row.updated_at) || 0), 0);
    // Decompress and parse every segment concurrently. The awaits used to run
    // one after another, so a user with many qbank/flashcard segments — those
    // kinds are stored one row per pack — paid their serial gunzip latency on
    // every pull. That is why GET /v1/sync averaged 1168ms against the PUT's
    // 338ms on payloads of about 6KB: the query was already batched, so this
    // loop was the cost. Promise.all keeps segment order (later segments still
    // overwrite earlier ones) and the per-row catch still drops a single
    // corrupt row instead of failing the whole document.
    const parsed = await Promise.all(rowsForKind.map(async (row) => {
      try {
        const json = row.compressed ? await gunzipBytes(base64ToBytes(row.payload)) : row.payload;
        storedJson.set(row.kind, json);
        return { records: JSON.parse(json) as Record<string, any> };
      } catch {
        return null; // skip corrupt rows without discarding the whole kind
      }
    }));
    for (const entry of parsed) {
      if (!entry) continue;
      Object.assign(records, entry.records);
    }
    docs[kind] = { records, updatedAt };
  }
  return { docs, usedBytes, storedJson };
}

export async function getAllDocuments(env: Env, user: SyncUser): Promise<{ docs: Record<string, { records: Record<string, any>; updatedAt: number }>; usedBytes: number; storedJson: Map<string, string> }> {
  return getDocumentsBatch(env, user, SYNC_KINDS);
}

export async function getSelectedDocuments(env: Env, user: SyncUser, kinds: string[]): Promise<{ docs: Record<string, { records: Record<string, any>; updatedAt: number }>; usedBytes: number; storedJson: Map<string, string> }> {
  const validKinds = new Set<string>(SYNC_KINDS);
  const kindsToFetch = [...new Set(kinds.filter((kind) => validKinds.has(kind)))];
  return getDocumentsBatch(env, user, kindsToFetch);
}

/** A client-shape rejection from applySyncPush (bad body, OCC conflict,
 *  oversized document, quota exceeded). The HTTP route turns it into its
 *  original JSON response; the student MCP host maps it onto a ToolError. */
export class SyncPushError extends Error {
  constructor(
    readonly status: number,
    readonly payload: Record<string, unknown>,
  ) {
    super(typeof payload.error === "string" ? payload.error : "Sync push refused");
  }
}

/**
 * The /v1/sync PUT write path, shared verbatim by the HTTP route and the
 * student MCP host — agents organizing a student's tracker/notes records must
 * converge with the client's own pushes, so they reuse the exact same merge
 * (sync-docs), segmentation (sync-orchestrator), quota projection, retired-kind
 * cleanup and realtime poke pipeline. The route owns rate limiting, body
 * parsing and the response envelope; this function owns everything after.
 *
 * `sinceByKind` reproduces the per-kind optimistic concurrency headers
 * (x-sync-since-<kind>) — absent keys skip the check, exactly like absent
 * headers. `realtimeConn` mirrors the x-osler-realtime-conn header so a poke
 * can skip the callers' own hub connection.
 */
/**
 * Structural per-kind gate for a sync push body, BEFORE any storage fetch: a
 * kind whose records container is not a plain object is skipped with a
 * per-kind error instead of failing the whole push — one corrupt kind (a
 * stale client build, a hand-built MCP payload) must not take down the other
 * kinds' data. `pushKinds` preserves SYNC_KINDS order; `kindErrors` maps the
 * refused kind to its reason. Callers refuse outright when nothing is valid.
 */
export function splitValidPushKinds(body: any): { pushKinds: SyncKind[]; kindErrors: Record<string, string> } {
  const pushKinds: SyncKind[] = [];
  const kindErrors: Record<string, string> = {};
  for (const kind of SYNC_KINDS) {
    const entry = body[kind];
    // Absent (or null) means "this push does not carry that kind". Anything
    // else that is not an object is a malformed payload — a truncated body, a
    // stringified document — and silently skipping it made the response say
    // the push succeeded while that kind never synced. It is reported as a
    // per-kind error instead, which is what the client quarantines on.
    if (entry === undefined || entry === null) continue;
    if (typeof entry !== "object" || Array.isArray(entry)) {
      kindErrors[kind] = "Invalid progress document: expected an object with a records field";
      continue;
    }
    const local = entry.records;
    if (local && typeof local === "object" && !Array.isArray(local)) pushKinds.push(kind);
    else kindErrors[kind] = "Invalid progress document: records must be a plain object";
  }
  return { pushKinds, kindErrors };
}

/**
 * The MCP write tools speak "kind → { id: record }"; the worker's push path
 * speaks "kind → { records: { id: record } }" — the same shape the app pushes
 * (storage.exportSyncSnapshot). Without this translation every student write
 * is refused as an invalid progress document (the records container is
 * missing), so the MCP write tools would never land a single row.
 */
export function toSyncPushBody(body: Record<string, Record<string, any>>): Record<string, { records: Record<string, any> }> {
  const out: Record<string, { records: Record<string, any> }> = {};
  for (const [kind, rows] of Object.entries(body ?? {})) {
    if (!rows || typeof rows !== "object" || Array.isArray(rows)) continue;
    out[kind] = { records: rows };
  }
  return out;
}

/**
 * What a push answers per kind: only the new snapshot token. The merged
 * records used to ride along, but no consumer read them — the app client
 * takes `updatedAt` (plus the `errors`/`quota` envelope) and converges via
 * its pull, and the student MCP tools stripped them straight back out — so
 * echoing whole documents back on every push was pure payload. Per-kind
 * structural refusals ride the same envelope under `errors`.
 */
/**
 * The push baseline in ONE statement: every stored document's size row
 * plus the `__quota__` snapshot the cross-kind fence CASes. These were
 * two reads — the quota row first, alone, then the size scan beside the
 * document batch — so every sync PUT paid a sequential round trip
 * before its parallel reads could start. The fence proof the ordering
 * carried survives the fold and tightens: one statement reads one
 * snapshot, so a concurrent commit either lands before it (its bytes
 * are in the scan and its token is the one read) or after it (it
 * transitions the quota row, and this push's CAS fails). The marker
 * column keeps a corrupt `__quota__` document row in the size rows and
 * a NULL-token quota row present-but-zero, exactly as the two reads
 * answered them.
 */
export async function readSyncPushBaseline(
  db: D1Database,
  userId: string,
): Promise<{
  quotaPresent: boolean;
  quotaExpected: number;
  sizeRows: Array<{ kind: string; raw_bytes: number }>;
}> {
  const rows = await db
    .prepare(
      `SELECT kind, raw_bytes, 0 AS is_quota, NULL AS quota_updated_at
         FROM progress_documents WHERE user_id = ?
       UNION ALL
       SELECT '__quota__', NULL, 1, updated_at
         FROM sync_document_snapshots WHERE user_id = ? AND kind = '__quota__'`,
    )
    .bind(userId, userId)
    .all<{ kind: string; raw_bytes: number; is_quota: number; quota_updated_at: number | null }>();
  let quotaPresent = false;
  let quotaExpected = 0;
  const sizeRows: Array<{ kind: string; raw_bytes: number }> = [];
  for (const row of rows.results || []) {
    if (row.is_quota) {
      quotaPresent = true;
      quotaExpected = Number(row.quota_updated_at) || 0;
    } else {
      sizeRows.push({ kind: row.kind, raw_bytes: row.raw_bytes });
    }
  }
  return { quotaPresent, quotaExpected, sizeRows };
}

export type SyncPushResponse = Record<string, { updatedAt: number }> & { errors?: Record<string, string> };

export async function applySyncPush(
  env: Env,
  user: SyncUser,
  body: any,
  opts: {
    sinceByKind?: Record<string, number>;
    realtimeConn?: string | null;
    waitUntil(promise: Promise<unknown>): void;
  },
): Promise<{ response: SyncPushResponse; quota: { usedBytes: number; limitBytes: number } }> {
  // A present OCC token that cannot be read refuses here, before any
  // storage work — the seam every door (HTTP headers, MCP argument,
  // internal callers) shares, so no caller can forward a bad token
  // into the unguarded write the comparison below used to allow.
  const parsedSince = parseSinceByKind(opts.sinceByKind);
  if (!parsedSince.ok) throw new SyncPushError(400, { error: parsedSince.error });
  const sinceByKind = parsedSince.sinceByKind;
  const syncShard = userSyncShard(user);
  const limitBytes = await userStorageLimit(env, user);
  await ensureShardSchema(env, "sync", syncShard);
  const statements: any[] = []; const snapshotStatements: D1PreparedStatement[] = []; const claimCleanupStatements: D1PreparedStatement[] = []; const snapshotClaims: Array<{ resultIndex: number; kind: string; updatedAt: number; currentUpdatedAt: number }> = []; const changedKinds: string[] = []; const response: Record<string, { updatedAt: number }> = {};
  const { pushKinds, kindErrors } = splitValidPushKinds(body);
  // Retired kinds (RETIRED_SYNC_KINDS): legacy per-kind docs are dead
  // weight now that session-bound data rides inside the sessions doc.
  // Drop the rows lazily when they appear in a size scan — so they stop
  // counting against the user's storage budget. Constructed up here so the
  // no-op branch's projection and the main path below share one constant.
  const retiredSet = new Set<string>(RETIRED_SYNC_KINDS);
  if (!pushKinds.length) {
    if (Object.keys(kindErrors).length === 0) {
      // A body with no kinds and no per-kind errors carries nothing: converge
      // as a no-op (200 + the storage projection) instead of a 400 the client
      // cannot act on. The machinery below handles zero kinds safely — no
      // statements to write, retired-kind cleanup still self-heals, the
      // response refreshes the caller's quota. This is what older/patched
      // clients converge on, so the refusal must not exist for it.
      const sizeRows = await syncDb(env, syncShard).prepare("SELECT kind, raw_bytes FROM progress_documents WHERE user_id = ?").bind(user.id).all<{ kind: string; raw_bytes: number }>();
      const projected = projectUserStorageBytes({ rows: sizeRows.results || [], pushedKinds: new Set<string>(), retiredKinds: retiredSet, changedKindBytes: new Map() });
      return { response: {}, quota: { usedBytes: projected, limitBytes } };
    }
    // Some kind pushed a structurally invalid records container: refuse so
    // the caller can quarantine its own payload (the 400 keeps kindErrors).
    throw new SyncPushError(400, { error: "Invalid progress document", kindErrors });
  }
  // Fetch the storage budget and every in-flight document in parallel, in
  // two statements total however many kinds the push carries: the folded
  // baseline (size scan + quota snapshot, readSyncPushBaseline), and the
  // batch reader the pull path already uses. Each kind used to be fetched
  // with its own SELECT here, and segmented kinds were then re-read —
  // payloads and gunzip included — for the unchanged-segment comparison
  // below, which the batch reader now answers from the rows it already
  // decoded (`storedJson`).
  // Cross-kind quota fence. The projection below is computed from the
  // size scan, but the per-kind claims only fence same-kind racers:
  // concurrent pushes on disjoint kinds each projected against the same
  // baseline and all committed (~12x the ceiling worst case). Every
  // document-writing batch therefore CASes a per-user `__quota__`
  // snapshot row, read in the same statement as the size scan — one
  // snapshot is the proof: any commit after it transitions the row and
  // fails our CAS; any commit before it is inside the scan.
  const [baseline, current] = await Promise.all([
    readSyncPushBaseline(syncDb(env, syncShard), user.id),
    getDocumentsBatch(env, user, pushKinds),
  ]);
  const { quotaPresent, quotaExpected } = baseline;
  const sizeRows = { results: baseline.sizeRows };
  const quotaToken = Math.max(now(), quotaExpected + 1);
  const quotaClaimKind = `__claim__:__quota__:${id()}`;
  const currentByKind = new Map<string, { records: Record<string, any>; updatedAt: number }>(
    pushKinds.map((kind) => [kind, current.docs[kind] ?? { records: {}, updatedAt: 0 }]),
  );
  // Retired kinds (RETIRED_SYNC_KINDS): legacy per-kind docs are dead
  // weight now that session-bound data rides inside the sessions doc.
  // Drop the rows lazily — the sizeRows scan above already knows whether
  // they exist — so they stop counting against the user's storage budget.
  // (The retiredSet constant itself is constructed above the empty-body gate.)
  const retiredCleanup = (sizeRows.results || []).some((row) => retiredSet.has(row?.kind ?? ""))
    ? [syncDb(env, syncShard).prepare("DELETE FROM progress_documents WHERE user_id = ? AND kind IN ('highlights', 'writtenDrafts')").bind(user.id)]
    : [];
  // Per-user storage budget. Rows being rewritten this request are left
  // out of the baseline and `changedKindBytes` supplies their new size;
  // a pushed kind that turned out to be a no-op keeps its current size.
  const changedKindBytes = new Map<string, number>();
  // The stored segment JSON keyed by physical segment row ("qbank:2"),
  // shared by every segmented kind — keys are globally unique per user
  // so one kind can never see another's rows. Unreadable rows stay
  // absent → always rewritten (self-heal).
  const storedJson = current.storedJson;
  // Phase-2 encode jobs, in body order: the merge loop (pure CPU) kicks
  // off every kind's gzip concurrently and the validation/statements pass
  // below awaits them all at once, so a plain kind's merge no longer
  // waits on the previous kind's encode and a big segmented re-pack does
  // not stall the kinds behind it.
  const encoder = new TextEncoder();
  const pendingEncodes: Array<{
    kind: string;
    claimKind: string;
    updatedAt: number;
    plain?: { mergedBytes: number; recordCount: number };
    segmented?: { segments: ReturnType<typeof packKindSegments>["segments"]; segmentBytes: number[] };
    encoded: Promise<Array<string | null> | string>;
  }> = [];
  for (const kind of pushKinds) {
    const local = body[kind].records;
    const current = currentByKind.get(kind)!;
    // Per-kind optimistic concurrency: each document compares against
    // the updatedAt snapshot the client saw for THAT kind, so a qbank
    // change doesn't spuriously 409 the flashcards write (and vice versa).
    const since = sinceByKind?.[kind];
    if (since != null && current.updatedAt !== since) throw new SyncPushError(409, { error: "Conflict: data has been modified since last fetch", conflict: true, serverUpdatedAt: current.updatedAt, kind });
    const merged = mergeKind(current.records, local, kind);
    // A legacy row can hold records at updated_at 0. A no-op push
    // against it must still mint a real token once, or clients read
    // ack 0 / HEAD 0 forever and can never baseline the kind. Writing
    // the identical document with a fresh token heals it in place.
    const healLegacyToken =
      !merged.changed &&
      current.updatedAt === 0 &&
      Object.keys(current.records).length > 0;
    // Skip the write entirely when nothing changed — avoids burning a D1
    // write (and bumping updated_at) on every no-op push.
    if (!merged.changed && !healLegacyToken) {
      // The stored row still exists and still occupies space — it was
      // removed from the baseline because its kind is in the push body,
      // and no write follows, so the projection below adds its real
      // bytes back. Omitting it here reported ~0 used bytes after a
      // "Sync Now" that changed nothing, emptying the client's bar.
      response[kind] = { updatedAt: current.updatedAt };
      continue;
    }
    // Keep snapshots strictly increasing even when two writes land in the
    // same millisecond; the winning transaction's claim then fences the loser.
    const updatedAt = Math.max(now(), current.updatedAt + 1);
    const expectedUpdatedAt = since ?? current.updatedAt;
    // Two pushes racing from the same snapshot in the same millisecond
    // mint the SAME token (max(now(), current+1) is deterministic), so a
    // document write guarded only by "snapshot = my token" is satisfied
    // by the WINNER's row in the loser's batch too: the loser overwrote
    // the winner's document and only then reported its 409. The token
    // itself cannot carry uniqueness without changing its format (it is
    // a millisecond timestamp clients compare and the admin UI dates),
    // so the claim leaves a per-attempt marker row instead: inserted
    // only when THIS batch's claim update actually transitioned the
    // snapshot (changes() = 1, read by the statement immediately after
    // the claim), named uniquely for this attempt, and deleted at the
    // end of the same batch transaction, so it is never visible outside
    // it. Every document write/delete below is guarded by the marker,
    // not by the token: the loser's marker never exists, its writes
    // match nothing, and its 409 leaves the winner's document intact.
    const claimKind = `__claim__:${kind}:${id()}`;
    snapshotStatements.push(syncDb(env, syncShard).prepare("INSERT INTO sync_document_snapshots (user_id, kind, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id, kind) DO NOTHING").bind(user.id, kind, expectedUpdatedAt));
    const resultIndex = snapshotStatements.length;
    // Guarded by the quota marker: a quota loser must not advance its
    // kinds' snapshot tokens while its documents don't land, or those
    // kinds wedge permanently (snapshot != document token).
    snapshotStatements.push(syncDb(env, syncShard).prepare("UPDATE sync_document_snapshots SET updated_at = ? WHERE user_id = ? AND kind = ? AND updated_at = ? AND EXISTS (SELECT 1 FROM sync_document_snapshots WHERE user_id = ? AND kind = ? AND updated_at = ?)").bind(updatedAt, user.id, kind, expectedUpdatedAt, user.id, quotaClaimKind, quotaToken));
    snapshotStatements.push(syncDb(env, syncShard).prepare("INSERT INTO sync_document_snapshots (user_id, kind, updated_at) SELECT ?, ?, ? WHERE changes() = 1").bind(user.id, claimKind, updatedAt));
    claimCleanupStatements.push(syncDb(env, syncShard).prepare("DELETE FROM sync_document_snapshots WHERE user_id = ? AND kind = ?").bind(user.id, claimKind));
    snapshotClaims.push({ resultIndex, kind, updatedAt, currentUpdatedAt: current.updatedAt });
    response[kind] = { updatedAt };
    // One poke per LOGICAL kind — segmentation is invisible to the
    // realtime hub, so a multi-segment push never multiplies pokes.
    changedKinds.push(kind);
    if (SEGMENTED_KINDS.has(kind)) {
      // Orchestrator write path: repack the merged kind into sequential
      // segments (a new one starts at 85% occupancy) and write only
      // what changed. Byte-identical segments skip their gzip + write
      // (see unchangedSegmentKinds); surplus rows from a shrunken
      // layout plus the pre-segmentation plain row are deleted, so
      // stale rows can neither serve nor double-count.
      const rowKinds = (sizeRows.results || []).map((row) => row?.kind ?? "");
      // Actual row names, not a count: deleteKinds is derived from them with
      // the read predicate, so gapped (notes:3) and malformed (notes:abc)
      // zombie rows are deleted by name instead of surviving every re-pack.
      // The legacy plain row rides the same list — deleted exactly when the
      // new layout is numbered — so there is no separate plain-row delete.
      const { segments, deleteKinds } = packKindSegments(kind, merged.records, rowKinds);
      // Row READS come from the abundant 5M/day budget; every skipped
      // segment below saves a gzip plus a DELETE+INSERT pair from the
      // binding 100k/day WRITE budget.
      const unchanged = healLegacyToken ? new Set<string>() : unchangedSegmentKinds(segments, storedJson);
      for (const stale of deleteKinds) {
        statements.push(syncDb(env, syncShard).prepare("DELETE FROM progress_documents WHERE user_id = ? AND kind = ? AND EXISTS (SELECT 1 FROM sync_document_snapshots WHERE user_id = ? AND kind = ? AND updated_at = ?)").bind(user.id, stale, user.id, claimKind, updatedAt));
      }
      // Every segment's byte count feeds the quota projection whether it
      // is written or skipped. Changed segments encode immediately but
      // are validated/stored in the phase-2 pass, in body order, below.
      const segmentBytes = segments.map((segment) => encoder.encode(segment.json).length);
      changedKindBytes.set(kind, (changedKindBytes.get(kind) ?? 0) + segmentBytes.reduce((sum, bytes) => sum + bytes, 0));
      pendingEncodes.push({
        kind,
        claimKind,
        updatedAt,
        segmented: { segments, segmentBytes },
        encoded: Promise.all(segments.map(async (segment) => {
          if (unchanged.has(segment.kind)) return null;
          return await gzipString(segment.json);
        })),
      });
    } else {
      // mergeKind only serializes when changed; a legacy-token heal
      // rewrites the identical records, so serialize them here.
      const mergedJson = merged.json || JSON.stringify(merged.records);
      const mergedBytes = encoder.encode(mergedJson).length;
      // `kind` is load-bearing: without it the client cannot tell WHICH
      // document is over the limit, so it re-sends the same body and fails
      // identically forever — and the other kinds in that body never land.
      // The structural refusals below name their kind for the same reason.
      if (mergedBytes > MAX_DOCUMENT_BYTES) {
        throw new SyncPushError(400, { error: "Progress document is too large after merge", kind, bytes: mergedBytes, limit: MAX_DOCUMENT_BYTES });
      }
      changedKindBytes.set(kind, (changedKindBytes.get(kind) ?? 0) + mergedBytes);
      pendingEncodes.push({ kind, claimKind, updatedAt, plain: { mergedBytes, recordCount: Object.keys(merged.records).length }, encoded: gzipString(mergedJson) });
    }
  }
  // Phase 2: await every encode, then validate and assemble statements
  // in body order. The order reproduces the serial path's FIRST-failing
  // check exactly — same messages, same request outcome — while a
  // re-pack no longer pays other kinds' serial encode latency ahead of
  // its own. Segment STORED-size failures abort the request (nothing is
  // written; the batch has not run), identical to the old mid-loop
  // early return.
  const encodedList = await Promise.all(pendingEncodes.map((pending) => pending.encoded));
  for (let n = 0; n < pendingEncodes.length; n++) {
    const pending = pendingEncodes[n];
    if (pending.segmented) {
      const { segments, segmentBytes } = pending.segmented;
      const compressed = encodedList[n] as Array<string | null>;
      for (let i = 0; i < segments.length; i++) {
        const compressedB64 = compressed[i];
        if (compressedB64 === null) continue;
        if (encoder.encode(compressedB64).length > MAX_STORED_PAYLOAD_BYTES) {
          throw new SyncPushError(400, {
            error: "Progress document is too large to store",
            kind: pending.kind,
            segment: segments[i].kind,
            bytes: encoder.encode(compressedB64).length,
            limit: MAX_STORED_PAYLOAD_BYTES,
          });
        }
        statements.push(syncDb(env, syncShard).prepare("INSERT INTO progress_documents (user_id, kind, payload, compressed, raw_bytes, record_count, updated_at) SELECT ?, ?, ?, 1, ?, ?, ? WHERE EXISTS (SELECT 1 FROM sync_document_snapshots WHERE user_id = ? AND kind = ? AND updated_at = ?) ON CONFLICT(user_id, kind) DO UPDATE SET payload = excluded.payload, compressed = 1, raw_bytes = excluded.raw_bytes, record_count = excluded.record_count, updated_at = excluded.updated_at WHERE EXISTS (SELECT 1 FROM sync_document_snapshots WHERE user_id = ? AND kind = ? AND updated_at = ?)").bind(user.id, segments[i].kind, compressedB64, segmentBytes[i], Object.keys(segments[i].records).length, pending.updatedAt, user.id, pending.claimKind, pending.updatedAt, user.id, pending.claimKind, pending.updatedAt));
      }
    } else {
      const plainInfo = pending.plain!;
      const compressedB64 = encodedList[n] as string;
      // Guard the STORED size too: base64 gzip of a 2MB raw doc stays far
      // under D1's 2MB row limit for compressible progress data, but this
      // check guarantees it even for incompressible (e.g. already-encoded)
      // content that gzip can't shrink.
      if (encoder.encode(compressedB64).length > MAX_STORED_PAYLOAD_BYTES) {
        throw new SyncPushError(400, {
          error: "Progress document is too large to store",
          kind: pending.kind,
          bytes: encoder.encode(compressedB64).length,
          limit: MAX_STORED_PAYLOAD_BYTES,
        });
      }
      statements.push(syncDb(env, syncShard).prepare("INSERT INTO progress_documents (user_id, kind, payload, compressed, raw_bytes, record_count, updated_at) SELECT ?, ?, ?, 1, ?, ?, ? WHERE EXISTS (SELECT 1 FROM sync_document_snapshots WHERE user_id = ? AND kind = ? AND updated_at = ?) ON CONFLICT(user_id, kind) DO UPDATE SET payload = excluded.payload, compressed = 1, raw_bytes = excluded.raw_bytes, record_count = excluded.record_count, updated_at = excluded.updated_at WHERE EXISTS (SELECT 1 FROM sync_document_snapshots WHERE user_id = ? AND kind = ? AND updated_at = ?)").bind(user.id, pending.kind, compressedB64, plainInfo.mergedBytes, plainInfo.recordCount, pending.updatedAt, user.id, pending.claimKind, pending.updatedAt, user.id, pending.claimKind, pending.updatedAt));
    }
  }
  // One authoritative total, computed AFTER every kind is known — the
  // old running sum was checked per kind against a baseline that
  // excluded all pushed kinds, so a multi-kind push under-counted by
  // every kind it had not reached yet. Nothing is written before this
  // check, so a 413 still leaves the pool untouched.
  const projectedBytes = projectUserStorageBytes({
    rows: sizeRows.results || [],
    pushedKinds: new Set<string>(pushKinds),
    retiredKinds: retiredSet,
    changedKindBytes,
  });
  // The budget is a ceiling on growth, not a lock on what is already stored.
  // A plan that lapses or is downgraded drops the limit under a dataset the
  // student already has, and comparing the merged total to the smaller number
  // turned every later push into a 413 — including one that changed nothing,
  // which froze their progress out of the server for a billing reason. The
  // ceiling therefore never falls below what is stored today: they can
  // converge and shrink, they cannot grow past the smaller plan.
  const storedBytes = (sizeRows.results || [])
    .filter((row: any) => !retiredSet.has(String(row.kind ?? "")))
    .reduce((sum: number, row: any) => sum + (Number(row.raw_bytes) || 0), 0);
  const ceilingBytes = Math.max(limitBytes, storedBytes);
  if (projectedBytes > ceilingBytes) {
    // Name both numbers. Printing only the effective ceiling told a lapsed
    // student on a 25MB plan who holds 200MB that their allowance was 200MB,
    // which reads as permission rather than as a limit.
    // One decimal below 100MB: rounding 25.6MB up to "26MB" overstates the
    // allowance in the one message whose job is to state it exactly.
    const mb = (bytes: number) => `${bytes >= 100_000_000 ? Math.round(bytes / 1_000_000) : (bytes / 1_000_000).toFixed(1)}MB`;
    throw new SyncPushError(413, {
      error: `Your plan allows ${mb(limitBytes)} and this account holds ${mb(storedBytes)}: remove data to shrink it, and adding more stays blocked until you are under the plan.`,
      limit: ceilingBytes,
      planLimit: limitBytes,
      usedBytes: storedBytes,
    });
  }
  // Quota CAS prepended: claim on ANY changed push (shrink included —
  // a partial commit could land the growth half of a net-shrink push).
  // No-op/empty pushes claim nothing.
  const quotaStatements: D1PreparedStatement[] = snapshotClaims.length ? [
    ...(quotaPresent ? [] : [syncDb(env, syncShard).prepare("INSERT INTO sync_document_snapshots (user_id, kind, updated_at) VALUES (?, '__quota__', ?) ON CONFLICT(user_id, kind) DO NOTHING").bind(user.id, quotaExpected)]),
    syncDb(env, syncShard).prepare("UPDATE sync_document_snapshots SET updated_at = ? WHERE user_id = ? AND kind = '__quota__' AND updated_at = ?").bind(quotaToken, user.id, quotaExpected),
    syncDb(env, syncShard).prepare("INSERT INTO sync_document_snapshots (user_id, kind, updated_at) SELECT ?, ?, ? WHERE changes() = 1").bind(user.id, quotaClaimKind, quotaToken),
  ] : [];
  const quotaUpdateIndex = quotaPresent ? 0 : 1;
  if (snapshotClaims.length) claimCleanupStatements.push(syncDb(env, syncShard).prepare("DELETE FROM sync_document_snapshots WHERE user_id = ? AND kind = ?").bind(user.id, quotaClaimKind));
  if (snapshotStatements.length || statements.length || retiredCleanup.length) {
    const results = await syncDb(env, syncShard).batch([...quotaStatements, ...snapshotStatements, ...statements, ...claimCleanupStatements, ...retiredCleanup]);
    if (snapshotClaims.length && (results[quotaUpdateIndex]?.meta?.changes ?? 0) !== 1) {
      // Quota loser: wrote nothing. 409 (pull-and-retry), not 413 — the
      // loser is not over quota; the retry re-projects against the
      // winner and either lands or earns a legitimate 413.
      const first = snapshotClaims[0];
      throw new SyncPushError(409, { error: "Conflict: data has been modified since last fetch", conflict: true, quotaConflict: true, serverUpdatedAt: first.currentUpdatedAt, kind: first.kind });
    }
    for (const claim of snapshotClaims) {
      if ((results[quotaStatements.length + claim.resultIndex]?.meta?.changes ?? 0) === 1) continue;
      const latest = await syncDb(env, syncShard).prepare("SELECT updated_at FROM sync_document_snapshots WHERE user_id = ? AND kind = ?").bind(user.id, claim.kind).first<{ updated_at: number }>();
      throw new SyncPushError(409, { error: "Conflict: data has been modified since last fetch", conflict: true, serverUpdatedAt: Number(latest?.updated_at) || claim.currentUpdatedAt, kind: claim.kind });
    }
    // Fire-and-forget poke: the user's other connected devices pull
    // immediately over the realtime hub (clients no longer idle-poll).
    // The pushing
    // connection (x-osler-realtime-conn) is skipped by the hub; a
    // missing binding (unmigrated instance) or hub failure must never
    // fail the sync response itself. Only pokes when a live kind
    // actually changed — a cleanup-only batch needs no fan-out.
    if (changedKinds.length && env.USER_SYNC_HUB) {
      opts.waitUntil(env.USER_SYNC_HUB.getByName(user.id).notify(opts.realtimeConn ?? "", changedKinds).catch(() => {}));
    }
    // Question-quality aggregates for the sessions that just committed.
    // Fire-and-forget: the work reads the pack's answer key from R2 and
    // writes a bounded number of counter rows, so it must never delay or
    // fail the student's sync response. Aggregating from the INCOMING
    // records (not the merged document) keeps a big existing history out of
    // this path.
    const pushedSessions = changedKinds.includes("sessions") ? body?.sessions?.records : null;
    if (pushedSessions && typeof pushedSessions === "object" && Object.keys(pushedSessions).length) {
      opts.waitUntil(recordQuestionQuality(env, user.id, pushedSessions).catch(() => {}));
    }
  }
  // Include the storage budget in the PUT response so push-only sync
  // cycles (which no longer HEAD first) keep the client's quota widget
  // fresh without an extra request. Per-kind structural refusals ride the
  // same envelope ("errors" is never a valid kind name, so no collision).
  return {
    // The cast bridges the intersection type: `errors` is the one key whose
    // value is not a snapshot token, which an index signature cannot say.
    response: (Object.keys(kindErrors).length ? { ...response, errors: kindErrors } : response) as SyncPushResponse,
    quota: { usedBytes: projectedBytes, limitBytes },
  };
}

export async function getSyncHead(env: Env, user: SyncUser): Promise<{ timestamps: Record<string, number>; counts: Record<string, number>; usedBytes: number }> {
  const shard = userSyncShard(user);
  await ensureShardSchema(env, "sync", shard);
  const db = syncDb(env, shard);
  // Phase 1 — metadata only. Payloads can total megabytes per user and the
  // HEAD runs on every reconcile (startup, Sync Now, offline→online, 401/409
  // recovery), so selecting them here would make the cheapest sync call the
  // most expensive one. Timestamps, counts and the storage total all come from
  // narrow columns; payloads are fetched in phase 2 solely for rows whose
  // record_count was never recorded — once per row ever (see sync-head.ts).
  const rows = await db.prepare("SELECT kind, raw_bytes, record_count, updated_at FROM progress_documents WHERE user_id = ?").bind(user.id).all<HeadMetaRow>();
  const { timestamps, counts, usedBytes, backfillKinds } = summarizeHeadMeta(rows.results || []);
  // Phase 2 — lazy backfill: rows written before record_count existed carry 0.
  // Parse once, cache the count in the row; later heads skip this entirely.
  if (backfillKinds.length) {
    const payloadRows = await db.prepare(
      `SELECT kind, payload, compressed FROM progress_documents WHERE user_id = ? AND kind IN (${backfillKinds.map(() => "?").join(",")})`
    ).bind(user.id, ...backfillKinds).all<{ kind: string; payload: string; compressed: number }>();
    const backfills: D1PreparedStatement[] = [];
    for (const row of payloadRows.results || []) {
      try {
        const count = await countHeadPayload(row.payload, row.compressed);
        const base = baseKindOfRow(row.kind ?? "");
        counts[base] = (counts[base] ?? 0) + count;
        backfills.push(db.prepare("UPDATE progress_documents SET record_count = ? WHERE user_id = ? AND kind = ?").bind(count, user.id, row.kind));
      } catch { /* skip corrupt rows without discarding the whole head */ }
    }
    if (backfills.length) await db.batch(backfills);
  }
  return { timestamps, counts, usedBytes };
}

/** Whole-pool progress_documents totals for the quota panel: one COUNT/SUM
 *  per sync shard, reduced to the single-row shape the panel expects.
 *  SUMs are NULL on an empty shard — coerced to 0 here. */

// ─── Google OAuth ────────────────────────────────────────────────────────────

/**
 * The per-user sync budget, raised by a plan that grants more.
 *
 * No billing configured, or no plan that sets a storage size, means no query:
 * an instance that does not sell storage pays exactly what it paid before this
 * existed. When a plan does set one, this is a single indexed read.
 */
export async function userStorageLimit(env: Env, user: { id: string; cohort_id?: string | null }): Promise<number> {
  const billing = billingSettings();
  if (!billing.plans.some((plan) => plan.storageBytes)) return MAX_USER_STORAGE_BYTES;
  const rows = await readEntitlementsForUser(env.DB, user.id, env.COHORT ?? user.cohort_id ?? null, env.SEMESTER ?? null);
  return storageLimitFor(MAX_USER_STORAGE_BYTES, resolveAccess(rows, billing, Date.now()));
}
