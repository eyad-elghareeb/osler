/**
 * Announcements: who may post one, and who sees it.
 *
 * Two rules, and both are about the seam rather than about announcements.
 *
 * **The read is the cohort's, narrowed by the semester.** An announcement with
 * `semester_id NULL` is for the whole batch; one with a semester is for that
 * semester of it. So a reader sees their batch's batch-wide announcements plus
 * their batch's announcements for the semester they are reading — never another
 * batch's, and never another semester's. A read that forgets the semester shows
 * next term's exam notice in week one, which is the kind of mistake nobody
 * reports because it looks like the college being early.
 *
 * **The write is stamped with the scope the author is working in.** Posting from
 * a semester page posts to that semester; posting from the batch page posts to
 * the batch. A body may not name a different batch — the scope already decided
 * which batch this author is working in, and honouring a body field would let a
 * batch admin post into another batch by typing its name.
 *
 * `created_by` is the author, but the author is not the owner: an announcement
 * belongs to the batch, so it outlives the staff member who wrote it.
 */

import { coalesce } from "./caching";

export type AnnouncementLevel = "info" | "important" | "exam";

export interface AnnouncementInput {
  title: string;
  bodyMd: string;
  level: AnnouncementLevel;
  pinned: boolean;
  publishAt: number | null;
  expiresAt: number | null;
  /** Published immediately unless the author scheduled it. */
  publish: boolean;
}

/**
 * The longest announcement body the parser stores. The title was capped
 * and the body was not, so the route's 1 MB JSON ceiling was the only
 * bound: the row stored it verbatim and the student read returns up to 50
 * announcements, so one staff post could make every cohort read tens of
 * megabytes. The number is not new — it is the 8,000-char ceiling the
 * worker already applies to stored assistant messages (ai.ts). Raising it
 * for longer markdown notices is a product decision, not a parser detail.
 */
export const MAX_ANNOUNCEMENT_BODY_CHARS = 8_000;

export function parseAnnouncementInput(raw: unknown): { ok: true; item: AnnouncementInput } | { ok: false; code: string } {
  if (!raw || typeof raw !== "object") return { ok: false, code: "invalid_body" };
  const r = raw as Record<string, unknown>;
  const title = typeof r.title === "string" ? r.title.trim() : "";
  const bodyMd = typeof r.bodyMd === "string" ? r.bodyMd : "";
  if (title.length < 1 || title.length > 200) return { ok: false, code: "invalid_title" };
  if (!bodyMd.trim() || bodyMd.length > MAX_ANNOUNCEMENT_BODY_CHARS) return { ok: false, code: "invalid_body_md" };
  // Absent is a plain notice; a present-but-unlisted level ("urgent",
  // "exam ") used to post as "info" too, so the exam notice the author
  // marked urgent reached students with no mark at all, answering ok.
  if (r.level !== undefined && r.level !== "info" && r.level !== "important" && r.level !== "exam") {
    return { ok: false, code: "invalid_level" };
  }
  const level: AnnouncementLevel = r.level === undefined ? "info" : r.level;
  // Pinned spelled "true" used to store unpinned. 0/1 stay, as
  // the stored column's own spelling.
  if (r.pinned !== undefined && typeof r.pinned !== "boolean" && r.pinned !== 0 && r.pinned !== 1) {
    return { ok: false, code: "invalid_pinned" };
  }
  // Absent/null is the one spelling of "no schedule". A present-but-invalid
  // stamp used to fall through to null too: a scheduled announcement
  // published immediately, an expiring one never expired, answering ok.
  const at = (v: unknown): { ok: true; value: number | null } | { ok: false } =>
    v === undefined || v === null
      ? { ok: true, value: null }
      : typeof v === "number" && Number.isInteger(v) && v > 0
        ? { ok: true, value: v }
        : { ok: false };
  const publishAt = at(r.publishAt);
  if (!publishAt.ok) return { ok: false, code: "invalid_publish_at" };
  const expiresAt = at(r.expiresAt);
  if (!expiresAt.ok) return { ok: false, code: "invalid_expires_at" };
  // Only a real boolean holds an announcement back: "false"/0 used to
  // publish, because anything but boolean false counted as publish.
  if (r.publish !== undefined && typeof r.publish !== "boolean") return { ok: false, code: "invalid_publish" };
  // An expiry before the publish is a typo that produces an announcement nobody
  // ever sees, and it looks like a bug in the reader rather than in the input.
  if (publishAt.value !== null && expiresAt.value !== null && expiresAt.value <= publishAt.value) return { ok: false, code: "invalid_window" };
  return {
    ok: true,
    item: { title, bodyMd, level, pinned: r.pinned === true || r.pinned === 1, publishAt: publishAt.value, expiresAt: expiresAt.value, publish: r.publish !== false },
  };
}

export type AnnouncementRefusal = "cohort_forbidden" | "semester_forbidden";

export type AnnouncementPlacement =
  | { ok: true; cohortId: string; semesterId: string | null }
  | { ok: false; code: AnnouncementRefusal };

/**
 * Where this author's announcement lands.
 *
 * `scopeCohort`/`scopeSemester` come from the resolved scope — the batch the
 * author is working in, and the semester if the URL named one. A body that names
 * a different batch or a semester outside the scope is refused rather than
 * honoured or silently corrected: an author who thinks they posted to batch B
 * should be told they did not.
 */
export function planAnnouncementPlacement(input: {
  scopeCohort: string;
  scopeSemester: string | null;
  requestedCohort?: string | null;
  requestedSemester?: string | null;
  /** May this author post at all — any staff role in the scope's batch. */
  mayPost: boolean;
}): AnnouncementPlacement {
  if (!input.mayPost) return { ok: false, code: "cohort_forbidden" };
  if (input.requestedCohort && input.requestedCohort !== input.scopeCohort) return { ok: false, code: "cohort_forbidden" };
  if (input.requestedSemester && input.requestedSemester !== input.scopeSemester) return { ok: false, code: "semester_forbidden" };
  return { ok: true, cohortId: input.scopeCohort, semesterId: input.scopeSemester };
}

/**
 * The read clause: this batch, and this semester OR the whole batch, live and
 * inside its window.
 *
 * Returned as SQL plus parameters rather than run here, so the same clause is
 * used by the list, the count and anything else that has to agree with it. The
 * semester comparison is written as `IS NULL OR = ?` — the shape the schema's
 * indexes are built for — and a null semester in the scope means the reader is
 * at batch level, so only batch-wide announcements are visible to them.
 */
export function announcementVisibilityClause(input: {
  cohortId: string;
  semesterId: string | null;
  nowMs: number;
  includeUnpublished?: boolean;
}): { sql: string; params: unknown[] } {
  const clauses = ["cohort_id = ?", "status = 'published'"];
  const params: unknown[] = [input.cohortId];
  if (input.semesterId) {
    clauses.push("(semester_id IS NULL OR semester_id = ?)");
    params.push(input.semesterId);
  } else {
    clauses.push("semester_id IS NULL");
  }
  if (!input.includeUnpublished) {
    clauses.push("(publish_at IS NULL OR publish_at <= ?)");
    params.push(input.nowMs);
    clauses.push("(expires_at IS NULL OR expires_at > ?)");
    params.push(input.nowMs);
  }
  return { sql: clauses.join(" AND "), params };
}

/* ──────────────────────── the memoised student read ────────────────────────
 *
 * `GET /v1/announcements` was deliberately left uncached in the cache audit
 * (#555): the answer is a function of the clock, so a plain TTL memo would
 * serve a scheduled announcement late and an expired one past its expiry.
 * The fix is to bound the memo by the schedule itself. One read
 * fetches the visible rows AND the next instant at which the visible set
 * can change on its own — the earliest future `publish_at` or `expires_at`
 * among published rows in the scope — and the memo lives until the earlier
 * of that boundary and the plain TTL. At the boundary the next poll
 * re-reads, so a scheduled publish appears and an expiry disappears at
 * their exact instants, never up to a TTL late. A staff post invalidates
 * its cohort's entries in the posting isolate; other isolates converge
 * within the TTL, the same lag every other peer memo here accepts.
 *
 * The answer is identical for every reader in the scope (batch + semester
 * decide it, not the account), so one entry serves the whole cohort.
 */

export const ANNOUNCEMENTS_ROUTE_MEMO_TTL_MS = 60_000;

export interface AnnouncementListItem {
  id: string;
  cohort: string;
  semester: string | null;
  title: string;
  body: string;
  level: string;
  pinned: boolean;
  publishAt: number | null;
  expiresAt: number | null;
}

const announcementsRouteMemo = new Map<string, { items: AnnouncementListItem[]; expires: number }>();

/** Test seam + the staff-post invalidation: forget one cohort's entries
 *  (every semester), or all of them when no cohort is named. */
export function clearAnnouncementsRouteMemo(cohortId?: string): void {
  if (cohortId === undefined) {
    announcementsRouteMemo.clear();
    return;
  }
  const prefix = `${cohortId}|`;
  for (const key of announcementsRouteMemo.keys()) {
    if (key.startsWith(prefix)) announcementsRouteMemo.delete(key);
  }
}

export async function readAnnouncementsMemoised(input: {
  db: D1Database;
  cohortId: string;
  semesterId: string | null;
  nowMs: number;
}): Promise<AnnouncementListItem[]> {
  const { db, cohortId, semesterId, nowMs } = input;
  const key = `${cohortId}|${semesterId ?? ""}`;
  const hit = announcementsRouteMemo.get(key);
  if (hit && nowMs < hit.expires) return hit.items;
  // Coalesced like the other cohort memos: the memo only helps after the
  // first read lands, so a cold isolate answering a poll burst ran the
  // batch once per caller. One compute fills the memo for the burst; the
  // boundary bound below is computed from the first caller's clock, which
  // is the same instant the burst arrived at.
  return coalesce(`announcements|${key}`, async () => {
    const filled = announcementsRouteMemo.get(key);
    if (filled && nowMs < filled.expires) return filled.items;
    return readAnnouncementsUncached(db, cohortId, semesterId, nowMs, key);
  });
}

async function readAnnouncementsUncached(
  db: D1Database,
  cohortId: string,
  semesterId: string | null,
  nowMs: number,
  key: string,
): Promise<AnnouncementListItem[]> {

  const clause = announcementVisibilityClause({ cohortId, semesterId, nowMs });
  // The boundary read deliberately drops the live-window clauses: it is
  // looking for the rows the window is about to admit or drop. Scope and
  // status still apply — another batch's schedule must not shorten (or
  // lengthen) this batch's memo, and a draft never appears on its own.
  const semesterSql = semesterId ? "(semester_id IS NULL OR semester_id = ?)" : "semester_id IS NULL";
  const semesterBinds = semesterId ? [semesterId] : [];
  // One statement, not a two-statement batch: the visible rows and
  // the next boundary ride together, the boundary as a one-row CTE
  // LEFT JOINed to the rows so an empty scope still answers with its
  // boundary (the scheduled first publish must wake the memo).
  const rows = await db.prepare(
    `WITH visible AS (
       SELECT id, cohort_id, semester_id, title, body_md, level, pinned, publish_at, expires_at, created_at
         FROM announcements WHERE ${clause.sql}
        ORDER BY pinned DESC, COALESCE(publish_at, created_at) DESC LIMIT 50
     ),
     boundary AS (
       SELECT MIN(boundary) AS next_boundary FROM (
         SELECT publish_at AS boundary FROM announcements
          WHERE cohort_id = ? AND ${semesterSql} AND status = 'published' AND publish_at > ?
         UNION ALL
         SELECT expires_at AS boundary FROM announcements
          WHERE cohort_id = ? AND ${semesterSql} AND status = 'published' AND expires_at > ?
       )
     )
     SELECT v.id, v.cohort_id, v.semester_id, v.title, v.body_md, v.level, v.pinned,
            v.publish_at, v.expires_at, b.next_boundary
       FROM boundary b LEFT JOIN visible v ON 1 = 1
      ORDER BY v.pinned DESC, COALESCE(v.publish_at, v.created_at) DESC`,
  ).bind(...clause.params, cohortId, ...semesterBinds, nowMs, cohortId, ...semesterBinds, nowMs)
    .all<Record<string, unknown>>();
  const resultRows = (rows.results ?? []) as Record<string, unknown>[];
  const items = resultRows.filter((r) => r.id !== null && r.id !== undefined).map((r) => ({
    id: String(r.id), cohort: String(r.cohort_id), semester: r.semester_id === null ? null : String(r.semester_id),
    title: String(r.title), body: String(r.body_md), level: String(r.level), pinned: Number(r.pinned) === 1,
    publishAt: r.publish_at === null ? null : Number(r.publish_at), expiresAt: r.expires_at === null ? null : Number(r.expires_at),
  }));
  const nextBoundary = Number(resultRows[0]?.next_boundary ?? NaN);
  const expires = Number.isFinite(nextBoundary) && nextBoundary > nowMs
    ? Math.min(nowMs + ANNOUNCEMENTS_ROUTE_MEMO_TTL_MS, nextBoundary)
    : nowMs + ANNOUNCEMENTS_ROUTE_MEMO_TTL_MS;
  if (announcementsRouteMemo.size > 256) announcementsRouteMemo.clear();
  announcementsRouteMemo.set(key, { items, expires });
  return items;
}

/* ──────────────────────────── apkg exports ──────────────────────────── */

/** Build jobs one user may hold queued/building at once. */
export const MAX_QUEUED_APKG_EXPORTS_PER_USER = 5;
/** Exports one user may hold in total — queued, building, or ready and
 *  unexpired. The queue cap alone bounded builds, not storage: queue
 *  five, wait for ready, queue five more, and a user accumulated 50 MB
 *  files for the whole seven-day retention with nothing refusing. Ready
 *  files count until they expire, so the held total (and the R2 bytes
 *  behind it) is bounded per user. */
export const MAX_APKG_EXPORTS_PER_USER = 10;

export type ExportScope = "all" | "pack" | "deck" | "due";

export interface ExportRequest {
  scope: ExportScope;
  scopeRef: string | null;
  includeMedia: boolean;
}

export function parseExportRequest(raw: unknown): { ok: true; request: ExportRequest } | { ok: false; code: string } {
  if (!raw || typeof raw !== "object") return { ok: false, code: "invalid_body" };
  const r = raw as Record<string, unknown>;
  const scope: ExportScope | null =
    r.scope === "pack" || r.scope === "deck" || r.scope === "due" || r.scope === "all" ? r.scope : null;
  if (!scope) return { ok: false, code: "invalid_scope" };
  // A ref past the stored ceiling is refused, never clipped: slice(0, 128)
  // silently re-pointed the export at a different pack/deck whose id shares
  // the prefix, and the queue dedupe then answered with that twin. Control
  // characters are refused for the same reason ticket ids refuse them — a
  // ref carrying one is not an id any pack or deck was issued.
  // Absent/null is no ref. A present non-string/empty ref used to drop
  // to null too: scope "all" then queued the whole collection the ref
  // was meant to narrow, answering ok.
  if (r.scopeRef !== undefined && r.scopeRef !== null && (typeof r.scopeRef !== "string" || !r.scopeRef)) {
    return { ok: false, code: "invalid_scope_ref" };
  }
  const scopeRef = typeof r.scopeRef === "string" ? r.scopeRef : null;
  if (scopeRef && (scopeRef.length > 128 || /[\u0000-\u001f\u007f]/.test(scopeRef))) {
    return { ok: false, code: "invalid_scope_ref" };
  }
  // `all` takes no ref; the other three are meaningless without one, and a
  // request that names a pack but no pack id would export the whole collection.
  if (scope === "all" && scopeRef) return { ok: false, code: "invalid_scope_ref" };
  if (scope !== "all" && !scopeRef) return { ok: false, code: "invalid_scope_ref" };
  // Only a real boolean leaves the media out: "false"/0/null used to
  // bundle it anyway, because anything but boolean false counted as
  // include. Absent keeps the default (include).
  if (r.includeMedia !== undefined && typeof r.includeMedia !== "boolean") {
    return { ok: false, code: "invalid_include_media" };
  }
  return { ok: true, request: { scope, scopeRef, includeMedia: r.includeMedia !== false } };
}

/**
 * The pending export that already IS this request, if one is queued.
 *
 * Scope, ref and media are not the whole identity of the job: the
 * builder reads the cards of the cohort (and semester) stamped on the
 * row, so a student who switched cohort and asks again is asking for a
 * different file. Matching without the scope handed them the other
 * cohort's pending export — wrong cards, and a paid pack's cards from
 * a cohort they may no longer be standing in.
 */
export function findExportTwin<T extends {
  scope: string;
  scope_ref: string | null;
  include_media: number | null;
  cohort_id: string;
  semester_id: string | null;
}>(pending: T[], request: ExportRequest, cohortId: string, semesterId: string | null): T | undefined {
  return pending.find(
    (r) =>
      r.scope === request.scope &&
      (r.scope_ref ?? null) === request.scopeRef &&
      (r.include_media !== 0) === request.includeMedia &&
      r.cohort_id === cohortId &&
      (r.semester_id ?? null) === semesterId,
  );
}

/**
 * May this reader download this export?
 *
 * An export is a file of someone's cards, so the only rule that matters is
 * ownership: the row's `user_id` has to be the caller's. A batch admin can see a
 * student's statistics, and must not be able to pull their card collection.
 *
 * The cohort on the row is the scope the export was built in, not a permission —
 * a student who moved to semester 8 can still download the export they queued in
 * semester 7.
 */
export function exportAccess(input: {
  row: { userId: string; status: string; r2Key: string | null; expiresAt: number | null } | null;
  callerUserId: string;
  nowMs: number;
}): { ok: true; key: string } | { ok: false; code: "export_unknown" | "export_not_ready" | "export_expired" } {
  const row = input.row;
  if (!row || row.userId !== input.callerUserId) return { ok: false, code: "export_unknown" };
  if (row.status !== "ready" || !row.r2Key) return { ok: false, code: "export_not_ready" };
  if (row.expiresAt !== null && row.expiresAt <= input.nowMs) return { ok: false, code: "export_expired" };
  return { ok: true, key: row.r2Key };
}
