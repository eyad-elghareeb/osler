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
  const level: AnnouncementLevel = r.level === "important" || r.level === "exam" ? r.level : "info";
  const at = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : null);
  const publishAt = at(r.publishAt);
  const expiresAt = at(r.expiresAt);
  // An expiry before the publish is a typo that produces an announcement nobody
  // ever sees, and it looks like a bug in the reader rather than in the input.
  if (publishAt !== null && expiresAt !== null && expiresAt <= publishAt) return { ok: false, code: "invalid_window" };
  return {
    ok: true,
    item: { title, bodyMd, level, pinned: r.pinned === true || r.pinned === 1, publishAt, expiresAt, publish: r.publish !== false },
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

/* ──────────────────────────── apkg exports ──────────────────────────── */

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
  const scopeRef = typeof r.scopeRef === "string" && r.scopeRef ? r.scopeRef : null;
  if (scopeRef && (scopeRef.length > 128 || /[\u0000-\u001f\u007f]/.test(scopeRef))) {
    return { ok: false, code: "invalid_scope_ref" };
  }
  // `all` takes no ref; the other three are meaningless without one, and a
  // request that names a pack but no pack id would export the whole collection.
  if (scope === "all" && scopeRef) return { ok: false, code: "invalid_scope_ref" };
  if (scope !== "all" && !scopeRef) return { ok: false, code: "invalid_scope_ref" };
  return { ok: true, request: { scope, scopeRef, includeMedia: r.includeMedia !== false } };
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
