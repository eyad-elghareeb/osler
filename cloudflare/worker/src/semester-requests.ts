/**
 * Semester access requests: a student asks for a semester of their own
 * cohort that is not open to them yet, and staff who hold that cohort
 * approve or reject it from the Access panel.
 *
 * Approval opens CONTENT ONLY. It writes the one row the seam reads as
 * "this semester is reachable" (`user_semesters`, the history — see
 * cohort-context.ts) and touches nothing else: not `users.cohort_id`,
 * not `users.semester_id`, not the per-membership pointer
 * (`user_cohorts.semester_id`), not the session's active cohort. The
 * student's home stays where enrolment and staff put it; the approved
 * semester simply becomes one more choice in the cohort→semester menu,
 * reachable by naming it (`/c/<cohort>/s/<semester>/…`) exactly like a
 * semester they already finished. Moving a student remains
 * `PUT /v1/me/semester` (staff only, me-scope.ts).
 *
 * "Open" therefore means precisely what the seam would accept: a
 * `user_semesters` row (any `left_at` — the seam reads the whole
 * history for looking back), or the home pointer itself
 * (`user_cohorts.semester_id`, and `users.semester_id` for the primary
 * cohort), which the seam accepts even before a history row exists.
 *
 * A semester is REQUESTABLE only while it is active and listed in an
 * active cohort the student is a live member of. Unlisted is how an
 * admin keeps a half-built semester invisible; a request route that
 * confirmed its existence (or queued work for it) would undo that, so
 * unlisted/archived/foreign semesters all answer the same
 * `semester_unknown` here.
 */
import { pairClause, type ActorScope, type ScopePair } from "./staff-scope";

/** Pending requests one student may hold at once. A queue a human works
 *  through is a flood surface (the ticket bucket's reasoning), and no
 *  real student needs more than a handful of semesters open at once. */
export const MAX_PENDING_SEMESTER_REQUESTS = 10;

/** Semesters returned per `/v1/me/cohorts` answer, across all of the
 *  student's cohorts. Memberships are capped at 50 by the checklist and
 *  a cohort holds a handful of semesters; this bounds the payload (and
 *  the D1 rows read) against a registry gone wrong, oldest cohorts'
 *  semesters first by sort order. */
export const MAX_MY_SEMESTER_CHOICES = 500;

/** Rows one admin queue read returns, oldest first (a queue is worked
 *  FIFO; the badge count still says how deep it really is). */
export const SEMESTER_REQUEST_QUEUE_LIMIT = 200;

export type SemesterRequestStatus = "pending" | "approved" | "rejected";

/** One semester inside one of the student's cohorts, as the
 *  cohort→semester menu renders it. */
export interface SemesterChoice {
  id: string;
  slug: string;
  label: string;
  status: string;
  sortOrder: number;
  /** `open` = the seam already lets them read it; `requestable` = they
   *  may ask (see the module note for what qualifies). Semesters that
   *  are neither are not returned at all. */
  access: "open" | "requestable";
  /** The semester enrolment/staff put them in within this cohort.
   *  Approval never moves this. */
  isHome: boolean;
  /** Their latest undecided-or-rejected request for this semester, so
   *  the menu can say "requested" / "rejected — ask again" instead of
   *  offering a fresh ask blind. Null when open or never asked. */
  request: {
    id: string;
    status: "pending" | "rejected";
    createdAt: number;
    decidedAt: number | null;
  } | null;
}

export interface SemesterRequestView {
  id: string;
  userId: string;
  username: string | null;
  displayName: string | null;
  email: string | null;
  cohortId: string;
  cohortLabel: string | null;
  semesterId: string;
  semesterSlug: string | null;
  semesterLabel: string | null;
  status: SemesterRequestStatus;
  createdAt: number;
  decidedAt: number | null;
  decidedBy: string | null;
}

/**
 * The table, spelled once for the self-heal below. Migration 0061 (and
 * migrations-fresh/0009) carry the same DDL for instances that migrate
 * normally; this copy is for a database that has not applied them yet,
 * the ai-assistant tables' pattern. Keep the two in step.
 *
 * The partial unique index is the idempotence rule in the schema: one
 * PENDING request per (student, semester), however many times the
 * button is pressed or the request retried. Decided rows are history —
 * a rejection does not block asking again, and an approval is not
 * rewritten by a later ask (the semester is open by then anyway).
 */
const SEMESTER_REQUESTS_DDL = [
  `CREATE TABLE IF NOT EXISTS semester_requests (
     id          TEXT PRIMARY KEY,
     user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     cohort_id   TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
     semester_id TEXT NOT NULL REFERENCES semesters(id) ON DELETE RESTRICT,
     status      TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'approved', 'rejected')),
     created_at  INTEGER NOT NULL,
     decided_at  INTEGER,
     decided_by  TEXT REFERENCES users(id) ON DELETE SET NULL
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS semester_requests_one_pending
     ON semester_requests(user_id, semester_id) WHERE status = 'pending'`,
  `CREATE INDEX IF NOT EXISTS semester_requests_queue
     ON semester_requests(status, cohort_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS semester_requests_user
     ON semester_requests(user_id, status, created_at)`,
];

let schemaReady = new WeakMap<D1Database, Promise<void>>();

/** Tests that drop the table between cases call this, like
 *  resetAssistantSchemaCache. */
export function resetSemesterRequestsSchemaCache(): void {
  schemaReady = new WeakMap();
}

/**
 * Create the table on a database that predates 0061, once per isolate
 * per binding. Write paths call this; reads do not (a menu read must
 * not spend a D1 write, and a missing table reads as "no requests").
 * A failed create is evicted so the next request retries.
 */
export function ensureSemesterRequestsSchema(db: D1Database): Promise<void> {
  const cached = schemaReady.get(db);
  if (cached) return cached;
  const run = (async () => {
    for (const statement of SEMESTER_REQUESTS_DDL) await db.prepare(statement).run();
  })();
  schemaReady.set(db, run);
  run.catch(() => {
    if (schemaReady.get(db) === run) schemaReady.delete(db);
  });
  return run;
}

function isMissingTable(error: unknown, table: string): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return new RegExp(`no such table:\\s*${table}\\b`, "i").test(message);
}

/* ─────────────────────── the student's menu ─────────────────────── */

/**
 * Every semester choice inside the student's live memberships, grouped
 * by cohort. One bounded read: the semesters of their cohorts, whether
 * the history opens each one, and their latest pending/rejected
 * request for it. Filtering to open-or-requestable happens here, in
 * one place, so the route and any later consumer agree.
 *
 * `homeSemesterId` is `users.semester_id` — the primary cohort's
 * pointer. A membership's own pointer comes from `memberships`.
 * A database that predates the scope tables (or 0061) degrades to
 * fewer choices, never an error: the switcher is chrome on every
 * screen and must not take the app down with it.
 */
export async function readMySemesterChoices(
  db: D1Database,
  input: {
    userId: string;
    memberships: readonly { cohortId: string; isPrimary: boolean; semesterId: string | null; status: string }[];
    homeSemesterId: string | null;
  },
): Promise<Map<string, SemesterChoice[]>> {
  const byCohort = new Map<string, SemesterChoice[]>();
  if (!input.memberships.length) return byCohort;
  const membershipByCohort = new Map(input.memberships.map((m) => [m.cohortId, m]));

  const query = (withRequests: boolean, withHistory: boolean) =>
    db
      .prepare(
        `SELECT s.id, s.cohort_id, s.slug, s.label, s.status, s.listed, s.sort_order,
                ${withHistory ? "us.semester_id" : "NULL"} AS open_semester_id,
                ${withRequests ? "sr.id" : "NULL"} AS request_id,
                ${withRequests ? "sr.status" : "NULL"} AS request_status,
                ${withRequests ? "sr.created_at" : "NULL"} AS request_created_at,
                ${withRequests ? "sr.decided_at" : "NULL"} AS request_decided_at
           FROM semesters s
           JOIN user_cohorts uc
             ON uc.cohort_id = s.cohort_id AND uc.user_id = ? AND uc.left_at IS NULL
           ${withHistory ? "LEFT JOIN user_semesters us ON us.user_id = ? AND us.semester_id = s.id" : ""}
           ${
             withRequests
               ? `LEFT JOIN semester_requests sr
                    ON sr.user_id = ? AND sr.semester_id = s.id AND sr.id = (
                      SELECT id FROM semester_requests
                       WHERE user_id = ? AND semester_id = s.id
                         AND status IN ('pending', 'rejected')
                       ORDER BY created_at DESC, id DESC LIMIT 1
                    )`
               : ""
           }
          ORDER BY s.cohort_id, s.sort_order, s.id
          LIMIT ?`,
      )
      .bind(
        input.userId,
        ...(withHistory ? [input.userId] : []),
        ...(withRequests ? [input.userId, input.userId] : []),
        MAX_MY_SEMESTER_CHOICES,
      )
      .all<Record<string, unknown>>();

  let rows: Record<string, unknown>[];
  try {
    rows = (await query(true, true)).results ?? [];
  } catch (error) {
    if (isMissingTable(error, "semester_requests")) {
      try {
        rows = (await query(false, true)).results ?? [];
      } catch (retryError) {
        if (!isMissingTable(retryError, "user_semesters") && !isMissingTable(retryError, "semesters")) throw retryError;
        return byCohort;
      }
    } else if (isMissingTable(error, "user_semesters")) {
      rows = (await query(false, false)).results ?? [];
    } else if (isMissingTable(error, "semesters") || isMissingTable(error, "user_cohorts")) {
      return byCohort;
    } else {
      throw error;
    }
  }

  for (const row of rows) {
    const cohortId = String(row.cohort_id);
    const membership = membershipByCohort.get(cohortId);
    if (!membership) continue;
    const semesterId = String(row.id);
    const isHome =
      membership.semesterId === semesterId ||
      (membership.isPrimary && input.homeSemesterId === semesterId);
    const open = row.open_semester_id !== null && row.open_semester_id !== undefined ? true : isHome;
    const requestable =
      !open && row.status === "active" && Number(row.listed) === 1 && membership.status === "active";
    if (!open && !requestable) continue;
    const request =
      requestable && row.request_id
        ? {
            id: String(row.request_id),
            status: row.request_status === "rejected" ? ("rejected" as const) : ("pending" as const),
            createdAt: Number(row.request_created_at ?? 0),
            decidedAt: row.request_decided_at === null || row.request_decided_at === undefined
              ? null
              : Number(row.request_decided_at),
          }
        : null;
    const choice: SemesterChoice = {
      id: semesterId,
      slug: String(row.slug ?? semesterId),
      label: String(row.label ?? semesterId),
      status: String(row.status ?? "active"),
      sortOrder: Number(row.sort_order ?? 0),
      access: open ? "open" : "requestable",
      isHome,
      request,
    };
    const list = byCohort.get(cohortId);
    if (list) list.push(choice);
    else byCohort.set(cohortId, [choice]);
  }
  return byCohort;
}

/* ─────────────────────── asking ─────────────────────── */

export type CreateSemesterRequestResult =
  | { kind: "created" | "already_pending"; requestId: string; createdAt: number }
  | { kind: "already_open" }
  | { kind: "not_a_member" }
  | { kind: "cohort_archived" }
  | { kind: "semester_unknown" }
  | { kind: "too_many_pending" };

/**
 * The two gate facts a request needs after membership: is this semester
 * requestable at all, and is it already open to this student through
 * their history? One statement answers both; they were two sequential
 * reads on every ask. A database missing one of the tables keeps the
 * old per-table answers (a missing `semesters` is unknown, a missing
 * history opens nothing) through the fallback below.
 */
export async function readSemesterRequestGate(
  db: D1Database,
  input: { userId: string; cohortId: string; semesterId: string },
): Promise<{ semesterKnown: boolean; alreadyOpened: boolean }> {
  try {
    const row = await db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM semesters WHERE id = ? AND cohort_id = ? AND status = 'active' AND listed = 1) AS semester_known,
                EXISTS (SELECT 1 FROM user_semesters WHERE user_id = ? AND semester_id = ?) AS already_opened`,
      )
      .bind(input.semesterId, input.cohortId, input.userId, input.semesterId)
      .first<{ semester_known: number; already_opened: number }>();
    return {
      semesterKnown: Number(row?.semester_known ?? 0) === 1,
      alreadyOpened: Number(row?.already_opened ?? 0) === 1,
    };
  } catch (error) {
    if (!isMissingTable(error, "semesters") && !isMissingTable(error, "user_semesters")) throw error;
    const semester = await db
      .prepare("SELECT id FROM semesters WHERE id = ? AND cohort_id = ? AND status = 'active' AND listed = 1")
      .bind(input.semesterId, input.cohortId)
      .first<{ id: string }>()
      .catch((fallbackError) => {
        if (isMissingTable(fallbackError, "semesters")) return null;
        throw fallbackError;
      });
    if (!semester) return { semesterKnown: false, alreadyOpened: false };
    const history = await db
      .prepare("SELECT semester_id FROM user_semesters WHERE user_id = ? AND semester_id = ?")
      .bind(input.userId, input.semesterId)
      .first<{ semester_id: string }>()
      .catch((fallbackError) => {
        if (isMissingTable(fallbackError, "user_semesters")) return null;
        throw fallbackError;
      });
    return { semesterKnown: true, alreadyOpened: history !== null && history !== undefined };
  }
}

interface SemesterRequestMembership {
  membership_semester_id: string | null;
  is_primary: number;
  cohort_status: string;
}

/**
 * The membership row and the two gate facts in ONE statement: an ask
 * read the membership, then readSemesterRequestGate read requestable /
 * already-open — two sequential statements on every ask, the second
 * only ever reached when the first said live member of an active
 * batch. The refusal precedence below is unchanged (not-a-member,
 * then archived, then unknown semester): a missing membership row
 * answers the first refusal whatever the gate would have said, and
 * the gate values ride along unread on an archived batch.
 *
 * Half-migrated databases keep their old answers through the
 * fallback: no membership tables is not-a-member, no per-membership
 * pointer column (pre-0059) reads NULL for it, and a missing
 * semesters / user_semesters table goes back to the two reads, where
 * readSemesterRequestGate owns the per-table answers.
 */
export async function readSemesterRequestDecision(
  db: D1Database,
  input: { userId: string; cohortId: string; semesterId: string },
): Promise<{
  membership: SemesterRequestMembership | null;
  semesterKnown: boolean;
  alreadyOpened: boolean;
}> {
  const readMembership = (withSemester: boolean) =>
    db
      .prepare(
        `SELECT ${withSemester ? "uc.semester_id" : "NULL"} AS membership_semester_id, uc.is_primary, c.status AS cohort_status
           FROM user_cohorts uc JOIN cohorts c ON c.id = uc.cohort_id
          WHERE uc.user_id = ? AND uc.cohort_id = ? AND uc.left_at IS NULL`,
      )
      .bind(input.userId, input.cohortId)
      .first<SemesterRequestMembership>();
  const folded = (withSemester: boolean) =>
    db
      .prepare(
        `SELECT ${withSemester ? "uc.semester_id" : "NULL"} AS membership_semester_id, uc.is_primary,
                c.status AS cohort_status,
                EXISTS (SELECT 1 FROM semesters WHERE id = ? AND cohort_id = ? AND status = 'active' AND listed = 1) AS semester_known,
                EXISTS (SELECT 1 FROM user_semesters WHERE user_id = ? AND semester_id = ?) AS already_opened
           FROM user_cohorts uc JOIN cohorts c ON c.id = uc.cohort_id
          WHERE uc.user_id = ? AND uc.cohort_id = ? AND uc.left_at IS NULL`,
      )
      .bind(input.semesterId, input.cohortId, input.userId, input.semesterId, input.userId, input.cohortId)
      .first<SemesterRequestMembership & { semester_known: number; already_opened: number }>();
  const fromRow = (row: Awaited<ReturnType<typeof folded>>) =>
    row
      ? {
          membership: {
            membership_semester_id: row.membership_semester_id,
            is_primary: row.is_primary,
            cohort_status: row.cohort_status,
          },
          semesterKnown: Number(row.semester_known ?? 0) === 1,
          alreadyOpened: Number(row.already_opened ?? 0) === 1,
        }
      : { membership: null, semesterKnown: false, alreadyOpened: false };
  const twoReads = async (withSemester: boolean) => {
    let membership: SemesterRequestMembership | null;
    try {
      membership = (await readMembership(withSemester)) ?? null;
    } catch (error) {
      if (isMissingTable(error, "user_cohorts") || isMissingTable(error, "cohorts")) membership = null;
      else if (withSemester && /no such column/i.test(error instanceof Error ? error.message : String(error))) {
        membership = (await readMembership(false)) ?? null;
      } else throw error;
    }
    // The gate was only read for a live member of an active batch;
    // keep it that way on the fallback so a missing gate table can
    // never turn a membership refusal into an error.
    if (!membership || membership.cohort_status !== "active") {
      return { membership, semesterKnown: false, alreadyOpened: false };
    }
    const gate = await readSemesterRequestGate(db, input);
    return { membership, ...gate };
  };
  try {
    return fromRow(await folded(true));
  } catch (error) {
    if (isMissingTable(error, "user_cohorts") || isMissingTable(error, "cohorts")) {
      return { membership: null, semesterKnown: false, alreadyOpened: false };
    }
    // Pre-0059: no per-membership pointer column; the global home
    // pointer is all that database can say.
    if (/no such column:\s*(uc\.)?semester_id/i.test(error instanceof Error ? error.message : String(error))) {
      try {
        return fromRow(await folded(false));
      } catch (retryError) {
        if (isMissingTable(retryError, "user_cohorts") || isMissingTable(retryError, "cohorts")) {
          return { membership: null, semesterKnown: false, alreadyOpened: false };
        }
        if (isMissingTable(retryError, "semesters") || isMissingTable(retryError, "user_semesters")) {
          return twoReads(false);
        }
        throw retryError;
      }
    }
    if (isMissingTable(error, "semesters") || isMissingTable(error, "user_semesters")) {
      return twoReads(true);
    }
    throw error;
  }
}

/**
 * File (or re-find) a pending request. Idempotent while pending: the
 * partial unique index plus `ON CONFLICT … DO NOTHING` means a double
 * press, a retry, and two racing requests all land on the one row.
 * After a rejection a fresh row is created — asking again is allowed;
 * the rejected row stays as the record of the last answer.
 */
export async function createSemesterRequest(
  db: D1Database,
  input: {
    userId: string;
    cohortId: string;
    semesterId: string;
    /** `users.semester_id`, so the home semester reads as already open
     *  even on an instance where its history row was never written. */
    homeSemesterId: string | null;
    nowMs: number;
    newId: () => string;
  },
): Promise<CreateSemesterRequestResult> {
  const decision = await readSemesterRequestDecision(db, input);
  const membership = decision.membership;
  if (!membership) return { kind: "not_a_member" };
  if (membership.cohort_status !== "active") return { kind: "cohort_archived" };

  const gate = decision;
  if (!gate.semesterKnown) return { kind: "semester_unknown" };

  const isHome =
    membership.membership_semester_id === input.semesterId ||
    (Number(membership.is_primary) === 1 && input.homeSemesterId === input.semesterId);
  if (isHome || gate.alreadyOpened) return { kind: "already_open" };

  await ensureSemesterRequestsSchema(db);

  const pending = await db
    .prepare(
      "SELECT id, created_at FROM semester_requests WHERE user_id = ? AND semester_id = ? AND status = 'pending'",
    )
    .bind(input.userId, input.semesterId)
    .first<{ id: string; created_at: number }>();
  if (pending) return { kind: "already_pending", requestId: pending.id, createdAt: Number(pending.created_at) };

  const requestId = input.newId();
  // The pending cap is decided inside the inserting statement: counting
  // first and inserting after let concurrent asks for distinct
  // semesters each see room under the cap and all land past it. The
  // twin predicate stays the partial unique index's job.
  const inserted = await db
    .prepare(
      `INSERT INTO semester_requests (id, user_id, cohort_id, semester_id, status, created_at)
       SELECT ?, ?, ?, ?, 'pending', ?
       WHERE (SELECT COUNT(*) FROM semester_requests WHERE user_id = ? AND status = 'pending') < ?
       ON CONFLICT(user_id, semester_id) WHERE status = 'pending' DO NOTHING`,
    )
    .bind(requestId, input.userId, input.cohortId, input.semesterId, input.nowMs, input.userId, MAX_PENDING_SEMESTER_REQUESTS)
    .run();
  if (Number(inserted.meta?.changes ?? 0) < 1) {
    // A racing request for this semester filed first; answer with
    // theirs, not an error. No twin means the cap refused the insert.
    const raced = await db
      .prepare(
        "SELECT id, created_at FROM semester_requests WHERE user_id = ? AND semester_id = ? AND status = 'pending'",
      )
      .bind(input.userId, input.semesterId)
      .first<{ id: string; created_at: number }>();
    if (raced) return { kind: "already_pending", requestId: raced.id, createdAt: Number(raced.created_at) };
    return { kind: "too_many_pending" };
  }
  return { kind: "created", requestId, createdAt: input.nowMs };
}

/* ─────────────────────── the admin queue ─────────────────────── */

/**
 * Which cohorts' requests this actor may work: `null` for every cohort
 * (instance admin, or a global batch_admin grant), else the batches
 * they HOLD PEOPLE in — `canManageBatch`, not merely `covers`. A
 * content_admin authors content; approving a student into a semester
 * is holding people, the same line `planSemesterSet` draws. An empty
 * list means the queue is not theirs at all.
 */
export function semesterRequestBatches(actor: ActorScope): string[] | null {
  // A global grant answers canManageBatch for any cohort name, including
  // one no batch could have; a cohort-bound grant answers only its own.
  if (actor.isInstance || actor.canManageBatch(SHARED_PROBE)) return null;
  return actor.batches.filter((cohortId) => actor.canManageBatch(cohortId));
}

/**
 * The same reach as (batch, semester) slices: a semester admin works
 * only requests INTO their semester; a whole-batch admin every
 * semester of the batch. Null = every cohort (instance/global).
 */
export function semesterRequestPairs(actor: ActorScope): ScopePair[] | null {
  if (actor.isInstance || actor.canManageBatch(SHARED_PROBE)) return null;
  return actor.managePairs;
}

/** A name no cohort-bound grant can cover (cohort ids are slugs). */
const SHARED_PROBE = " shared-probe ";

function scopeClause(batches: string[] | null, column: string): { sql: string; params: string[] } {
  if (batches === null) return { sql: "", params: [] };
  if (!batches.length) return { sql: " AND 1 = 0", params: [] };
  return { sql: ` AND ${column} IN (${batches.map(() => "?").join(", ")})`, params: [...batches] };
}

function pairScopeClause(pairs: ScopePair[] | null, cohortColumn: string, semesterColumn: string): { sql: string; params: string[] } {
  if (pairs === null) return { sql: "", params: [] };
  const scope = pairClause(pairs, cohortColumn, semesterColumn);
  return { sql: scope.clause, params: scope.params };
}

function requestView(row: Record<string, unknown>): SemesterRequestView {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    username: typeof row.username === "string" ? row.username : null,
    displayName: typeof row.display_name === "string" ? row.display_name : null,
    email: typeof row.email === "string" ? row.email : null,
    cohortId: String(row.cohort_id),
    cohortLabel: typeof row.cohort_label === "string" ? row.cohort_label : null,
    semesterId: String(row.semester_id),
    semesterSlug: typeof row.semester_slug === "string" ? row.semester_slug : null,
    semesterLabel: typeof row.semester_label === "string" ? row.semester_label : null,
    status: row.status === "approved" || row.status === "rejected" ? row.status : "pending",
    createdAt: Number(row.created_at ?? 0),
    decidedAt: row.decided_at === null || row.decided_at === undefined ? null : Number(row.decided_at),
    decidedBy: typeof row.decided_by === "string" ? row.decided_by : null,
  };
}

/**
 * The queue, scoped to the actor's manageable batches. `status` is
 * `pending` (the working queue) or `all` (with decided history).
 * `cohortId` narrows within the actor's reach; it never widens it —
 * naming another batch yields an empty list, and the route refuses it
 * outright before calling here.
 */
export async function listSemesterRequests(
  db: D1Database,
  input: { batches: string[] | null; pairs?: ScopePair[] | null; status: "pending" | "all"; cohortId?: string | null },
): Promise<{ requests: SemesterRequestView[]; pendingCount: number }> {
  const scope = input.pairs !== undefined
    ? pairScopeClause(input.pairs, "sr.cohort_id", "sr.semester_id")
    : scopeClause(input.batches, "sr.cohort_id");
  const cohortClause = input.cohortId ? " AND sr.cohort_id = ?" : "";
  const cohortParams = input.cohortId ? [input.cohortId] : [];
  try {
    // One statement, not a two-statement batch: the pending count is
    // a one-row CTE riding on every listed row. An empty list needs
    // no count row of its own — the count shares the list's scope,
    // so no listed row under either status filter means no pending
    // row in scope either, and the count reads as zero.
    const rows = await db
      .prepare(
        `WITH pending AS (
           SELECT COUNT(*) AS n FROM semester_requests sr
            WHERE sr.status = 'pending'${scope.sql}${cohortClause}
         )
         SELECT sr.id, sr.user_id, sr.cohort_id, sr.semester_id, sr.status,
                sr.created_at, sr.decided_at, sr.decided_by,
                u.username, u.display_name, u.email,
                c.label AS cohort_label,
                s.slug AS semester_slug, s.label AS semester_label,
                pending.n AS pending_count
           FROM semester_requests sr
           CROSS JOIN pending
           LEFT JOIN users u ON u.id = sr.user_id
           LEFT JOIN cohorts c ON c.id = sr.cohort_id
           LEFT JOIN semesters s ON s.id = sr.semester_id
          WHERE 1 = 1${input.status === "pending" ? " AND sr.status = 'pending'" : ""}${scope.sql}${cohortClause}
          ORDER BY sr.created_at ASC, sr.id ASC
          LIMIT ?`,
      )
      .bind(...scope.params, ...cohortParams, ...scope.params, ...cohortParams, SEMESTER_REQUEST_QUEUE_LIMIT)
      .all<Record<string, unknown>>();
    const resultRows = (rows.results ?? []) as Record<string, unknown>[];
    return {
      requests: resultRows.map(requestView),
      pendingCount: Number(resultRows[0]?.pending_count ?? 0),
    };
  } catch (error) {
    // Pre-0061 database: no queue yet, and the panel reads that as an
    // empty queue rather than an error (the first student ask, or the
    // migration, creates the table).
    if (isMissingTable(error, "semester_requests")) return { requests: [], pendingCount: 0 };
    throw error;
  }
}

/** The badge count's scope clause, for a caller folding the count into
 *  a wider statement (the admin badges read). Null when the actor holds
 *  no batch: the count is zero and no clause may be spent on it. */
export function pendingSemesterRequestsScope(
  batches: string[] | null,
  pairs?: ScopePair[] | null,
): { sql: string; params: string[] } | null {
  if (pairs !== undefined) {
    if (pairs !== null && !pairs.length) return null;
    return pairScopeClause(pairs, "cohort_id", "semester_id");
  }
  if (batches !== null && !batches.length) return null;
  return scopeClause(batches, "cohort_id");
}

/** Whether a failure is the pre-0061 missing queue table, whose pending
 *  count is zero rather than an error. */
export function isMissingSemesterRequestsTable(error: unknown): boolean {
  return isMissingTable(error, "semester_requests");
}

export type DecideSemesterRequestResult =
  | { kind: "decided"; decision: "approve" | "reject"; request: SemesterRequestView }
  | { kind: "not_found" }
  | { kind: "forbidden" }
  | { kind: "already_decided"; status: SemesterRequestStatus }
  | { kind: "not_a_member"; request: SemesterRequestView };

/**
 * Approve or reject one pending request.
 *
 * Scope is checked before status, so a scoped admin probing another
 * batch's request id learns only "forbidden", never whether it was
 * already decided. Approving a student who has since left the cohort
 * is refused (`not_a_member`, request left pending for the admin to
 * reject): opening content in a batch they no longer belong to would
 * be a row the seam can never honour, written for nothing.
 *
 * The approve write is one batch — the history row guarded on the
 * request still being pending, then the decision guarded the same
 * way — so a racing reject cannot leave content open under a rejected
 * request, and a racing approve opens the same row idempotently.
 * Nothing here moves the student: see the module note.
 */
export async function decideSemesterRequest(
  db: D1Database,
  input: {
    requestId: string;
    decision: "approve" | "reject";
    actorId: string;
    nowMs: number;
    /** May this actor hold people in the request's slice? */
    canManage: (cohortId: string, semesterId?: string) => boolean;
  },
): Promise<DecideSemesterRequestResult> {
  await ensureSemesterRequestsSchema(db);
  const row = await db
    .prepare(
      `SELECT sr.id, sr.user_id, sr.cohort_id, sr.semester_id, sr.status,
              sr.created_at, sr.decided_at, sr.decided_by,
              u.username, u.display_name, u.email,
              c.label AS cohort_label,
              s.slug AS semester_slug, s.label AS semester_label
         FROM semester_requests sr
         LEFT JOIN users u ON u.id = sr.user_id
         LEFT JOIN cohorts c ON c.id = sr.cohort_id
         LEFT JOIN semesters s ON s.id = sr.semester_id
        WHERE sr.id = ?`,
    )
    .bind(input.requestId)
    .first<Record<string, unknown>>();
  if (!row) return { kind: "not_found" };
  const view = requestView(row);
  if (!input.canManage(view.cohortId, view.semesterId)) return { kind: "forbidden" };
  if (view.status !== "pending") return { kind: "already_decided", status: view.status };

  if (input.decision === "approve") {
    const membership = await db
      .prepare("SELECT cohort_id FROM user_cohorts WHERE user_id = ? AND cohort_id = ? AND left_at IS NULL")
      .bind(view.userId, view.cohortId)
      .first<{ cohort_id: string }>()
      .catch((error) => {
        if (isMissingTable(error, "user_cohorts")) return null;
        throw error;
      });
    if (!membership) return { kind: "not_a_member", request: view };
  }

  const decidedStatus: SemesterRequestStatus = input.decision === "approve" ? "approved" : "rejected";
  const decisionUpdate = db
    .prepare(
      "UPDATE semester_requests SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'",
    )
    .bind(decidedStatus, input.nowMs, input.actorId, view.id);
  const results =
    input.decision === "approve"
      ? await db.batch([
          db
            .prepare(
              `INSERT INTO user_semesters (user_id, semester_id, joined_at)
               SELECT ?, ?, ?
                WHERE EXISTS (SELECT 1 FROM semester_requests WHERE id = ? AND status = 'pending')
               ON CONFLICT(user_id, semester_id) DO UPDATE SET left_at = NULL`,
            )
            .bind(view.userId, view.semesterId, input.nowMs, view.id),
          decisionUpdate,
        ])
      : await db.batch([decisionUpdate]);
  const applied = Number(results[results.length - 1]?.meta?.changes ?? 0);
  if (applied < 1) {
    // Decided between the read and the write; report the standing
    // answer rather than claiming this decision landed.
    const current = await db
      .prepare("SELECT status FROM semester_requests WHERE id = ?")
      .bind(view.id)
      .first<{ status: string }>();
    const status: SemesterRequestStatus =
      current?.status === "approved" || current?.status === "rejected" ? current.status : "pending";
    return { kind: "already_decided", status };
  }
  return {
    kind: "decided",
    decision: input.decision,
    request: { ...view, status: decidedStatus, decidedAt: input.nowMs, decidedBy: input.actorId },
  };
}
