/**
 * Who a staff member is, and which batches that reaches — resolved once.
 *
 * Three tiers, and the batch is part of the grant, not decoration:
 *
 *   instance_admin  global (cohort_id NULL): every batch, instance surfaces
 *   batch_admin     one batch: its people, invites, review queue, publishing
 *   content_admin   one batch (or global, the legacy tier): authoring there
 *
 * The legacy mirrors still count, because instances in the field hold them:
 * `users.role = 'admin'` is a global instance_admin and a `user_scopes`
 * content_admin row is a GLOBAL content_admin (the old chain had nowhere to
 * bind it). A cohort-bound row in `staff_grants` is the scoped form, and it
 * is the only form the panel now mints for a batch.
 *
 * Every admin/MCP/AI surface asks THIS object. A route that checks the role
 * and forgets the batch is exactly how a scoped admin leaks another batch:
 * the list looks right, the by-id read is the hole. `filterFor` answers the
 * list half; `covers`/`canPublish` answer the by-id half. An actor with no
 * batches gets `1 = 0`, never an unfiltered query.
 */
import { normalizeCohortId, SHARED_COHORT, staffScope, type StaffGrant, type StaffScope } from "./cohort-context";

export type StaffRole = StaffGrant["role"];

export interface ActorScope {
  /** The underlying grant scope (covers/holds/filterClause/mayGrant). */
  scope: StaffScope;
  grants: StaffGrant[];
  /** Global instance_admin: instance surfaces, every batch. */
  isInstance: boolean;
  /** Any staff power at all (legacy tier or a live grant). */
  isStaff: boolean;
  /** Batches this actor may act in; empty when global (see isInstance). */
  batches: string[];
  /** Batches where this actor is publish-tier (batch_admin). */
  publishBatches: string[];
  /** Batches where this actor manages people (same tier today). */
  manageBatches: string[];
  /** May act in this batch at all (any tier). */
  covers(cohortId: string | null | undefined): boolean;
  /** May author content in this batch. */
  canAuthor(cohortId: string | null | undefined): boolean;
  /** May publish/approve/reject/unpublish in this batch. */
  canPublish(cohortId: string | null | undefined): boolean;
  /** May manage people/invites/semesters in this batch. */
  canManageBatch(cohortId: string | null | undefined): boolean;
  /** The roles held in one batch (or globally). */
  rolesIn(cohortId: string): StaffRole[];
  /** May this actor grant `role` on `cohortId`? Never wider than their own. */
  mayGrant(role: StaffRole, cohortId: string | null): boolean;
  /**
   * The cohort filter for a list read, honouring `?cohort=` without ever
   * widening past the actor: a global actor keeps the historical behaviour
   * (absent/`all` = every row, an id narrows, a malformed id narrows to the
   * request cohort); a scoped actor asking for another batch is FORBIDDEN,
   * and absent/`all` means "all of MY batches", spelled as an IN clause.
   */
  filterFor(column: string, requested: string | null | undefined, requestCohort: string, tier?: "author" | "publish" | "manage"):
    | { ok: true; clause: string; params: string[]; cohort: string }
    | { ok: false };
  /**
   * The same decision as `filterFor`, spelled for the PEOPLE list: a student
   * belongs to a batch through a live `user_cohorts` membership, not only
   * through the home-cohort column, so a second membership (the checklist)
   * must list them in that batch too. `membership: false` is the pre-0044
   * spelling for a database with no `user_cohorts` table yet.
   */
  usersFilterFor(requested: string | null | undefined, requestCohort: string, membership?: boolean, tier?: "author" | "publish" | "manage"):
    | { ok: true; clause: string; params: string[]; cohort: string }
    | { ok: false };
}

/**
 * "This account is in one of these batches", for a query over `users`.
 * Membership is the authority and the legacy column covers rows that predate
 * it (or a database that has not applied 0044, where the caller retries with
 * `membership: false` after `isMissingUserCohortsTable`). `null` cohorts is
 * every batch (no predicate); an empty list is no batch (`1 = 0`), never an
 * unfiltered query. A membership that was left does not count.
 */
export function usersCohortPredicate(
  cohorts: readonly string[] | null,
  membership = true,
): { clause: string; params: string[] } {
  if (cohorts === null) return { clause: "", params: [] };
  if (!cohorts.length) return { clause: " AND 1 = 0", params: [] };
  const marks = cohorts.map(() => "?").join(", ");
  const home = cohorts.length === 1 ? "users.cohort_id = ?" : `users.cohort_id IN (${marks})`;
  if (!membership) return { clause: ` AND ${home}`, params: [...cohorts] };
  const member = cohorts.length === 1 ? "uc.cohort_id = ?" : `uc.cohort_id IN (${marks})`;
  // The home column answers ONLY for an account with no membership row
  // in the named cohorts. A row that exists and was left is a removal:
  // `home OR live-membership` resurrected it, listing (and exposing to a
  // batch admin) a student an admin had unchecked from that batch.
  return {
    clause:
      ` AND ((${home} AND NOT EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = users.id AND ${member}))` +
      ` OR EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = users.id AND ${member} AND uc.left_at IS NULL))`,
    params: [...cohorts, ...cohorts, ...cohorts],
  };
}

/**
 * "This ticket belongs to one of these batches", for a query over
 * `support_tickets` (alias `t`, or unqualified when alias is "").
 *
 * A ticket's batch is the one its thread was filed in
 * (`support_threads.cohort_id`, stamped by the seam at filing time). A
 * legacy thread with no cohort stamp falls back to the reporter's live
 * memberships — the checklist is the only batch fact those rows have.
 * A thread stamped with another batch never falls back: the stamp is
 * where the student was when they asked, and a second membership must
 * not pull that conversation into the other batch's queue. Guest
 * tickets (no account) are visible only through a stamped thread.
 * `null` cohorts is every batch; an empty list is none (`1 = 0`).
 */
export function ticketCohortPredicate(
  cohorts: readonly string[] | null,
  alias = "t",
): { clause: string; params: string[] } {
  if (cohorts === null) return { clause: "", params: [] };
  if (!cohorts.length) return { clause: " AND 1 = 0", params: [] };
  const p = alias ? `${alias}.` : "";
  const marks = cohorts.map(() => "?").join(", ");
  return {
    clause:
      ` AND (EXISTS (SELECT 1 FROM support_threads st WHERE st.id = ${p}thread_id AND st.cohort_id IN (${marks}))` +
      ` OR (NOT EXISTS (SELECT 1 FROM support_threads st WHERE st.id = ${p}thread_id AND st.cohort_id IS NOT NULL)` +
      ` AND ${p}user_id IS NOT NULL` +
      ` AND EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = ${p}user_id AND uc.left_at IS NULL AND uc.cohort_id IN (${marks}))))`,
    params: [...cohorts, ...cohorts],
  };
}

/** A database that predates the cohort chain has no membership table. */
export function isMissingUserCohortsTable(error: unknown): boolean {
  return /no such table:\s*user_cohorts\b/i.test(error instanceof Error ? error.message : String(error));
}

export function actorScopeFrom(input: {
  /** Effective legacy role: admin | content_admin | student. */
  legacyRole: string | null | undefined;
  grants: readonly StaffGrant[];
}): ActorScope {
  const grants: StaffGrant[] = [...input.grants];
  if (input.legacyRole === "admin" && !grants.some((g) => g.cohortId === null && g.role === "instance_admin")) {
    grants.push({ cohortId: null, role: "instance_admin" });
  }
  if (input.legacyRole === "content_admin" && !grants.some((g) => g.cohortId === null)) {
    grants.push({ cohortId: null, role: "content_admin" });
  }
  const scope = staffScope({ kind: "account", userId: null, grants });
  const isInstance = grants.some((g) => g.cohortId === null && g.role === "instance_admin");
  const covers = (cohortId: string | null | undefined) =>
    typeof cohortId === "string" && cohortId.length > 0 && scope.covers(cohortId);
  // Which batches a list read answers for: null = every batch (global actor,
  // absent/`all`), a list = exactly those, refused = a scoped actor naming a
  // batch that is not theirs. `filterFor` and `usersFilterFor` spell the same
  // selection for a cohort column and for people respectively.
  const cohortSelection = (
    requested: string | null | undefined,
    requestCohort: string,
    tier: "author" | "publish" | "manage" = "author",
  ): { ok: true; cohorts: string[] | null; cohort: string } | { ok: false } => {
    // Absent keeps each actor's default; a present-but-blank/malformed
    // name used to widen to every cohort / my batches, or fall back to
    // the home cohort for a global actor. Refuse instead.
    if (requested !== null && requested !== undefined) {
      const named = requested.trim().toLowerCase();
      if (named !== "all" && !normalizeCohortId(named)) return { ok: false };
    }
    const raw = (requested ?? "").trim().toLowerCase();
    const globalForTier = tier === "author" ? scope.global : isInstance;
    const batchesForTier = tier === "author"
      ? [...scope.batches]
      : scope.batches.filter((c) => scope.holds("instance_admin", c) || scope.holds("batch_admin", c));
    if (globalForTier) {
      if (!raw || raw === "all") return { ok: true, cohorts: null, cohort: "all" };
      const cohort = normalizeCohortId(raw);
      if (!cohort) return { ok: false };
      return { ok: true, cohorts: [cohort], cohort };
    }
    if (raw && raw !== "all") {
      const cohort = normalizeCohortId(raw);
      if (!cohort || !batchesForTier.includes(cohort)) return { ok: false };
      return { ok: true, cohorts: [cohort], cohort };
    }
    return { ok: true, cohorts: batchesForTier, cohort: "all" };
  };
  return {
    scope,
    grants,
    isInstance,
    isStaff: grants.length > 0,
    batches: scope.batches,
    publishBatches: scope.batches.filter((c) => scope.holds("instance_admin", c) || scope.holds("batch_admin", c)),
    manageBatches: scope.batches.filter((c) => scope.holds("instance_admin", c) || scope.holds("batch_admin", c)),
    covers,
    canAuthor: covers,
    canPublish: (cohortId) =>
      typeof cohortId === "string" && (scope.holds("instance_admin", cohortId) || scope.holds("batch_admin", cohortId)),
    canManageBatch: (cohortId) =>
      typeof cohortId === "string" && (scope.holds("instance_admin", cohortId) || scope.holds("batch_admin", cohortId)),
    rolesIn: (cohortId) => scope.rolesIn(cohortId),
    mayGrant: (role, cohortId) => scope.mayGrant(role, cohortId),
    filterFor: (column, requested, requestCohort, tier) => {
      const selection = cohortSelection(requested, requestCohort, tier);
      if (!selection.ok) return selection;
      if (selection.cohorts === null) return { ok: true, clause: "", params: [], cohort: "all" };
      if (selection.cohorts.length === 1 && selection.cohort !== "all") {
        return { ok: true, clause: ` AND ${column} = ?`, params: [...selection.cohorts], cohort: selection.cohort };
      }
      if (selection.cohorts.length === 0) return { ok: true, clause: " AND 1 = 0", params: [], cohort: "all" };
      return { ok: true, clause: ` AND ${column} IN (${selection.cohorts.map(() => "?").join(", ")})`, params: [...selection.cohorts], cohort: "all" };
    },
    usersFilterFor: (requested, requestCohort, membership = true, tier) => {
      const selection = cohortSelection(requested, requestCohort, tier);
      if (!selection.ok) return selection;
      const predicate = usersCohortPredicate(selection.cohorts, membership);
      return { ok: true, ...predicate, cohort: selection.cohort };
    },
  };
}

/** The actor's live grants, one read. A database that predates 0044 has no
 *  table: that reads as no grants (the legacy tier still answers), never an
 *  error on the path of every admin request. */
export async function loadActorScope(
  db: D1Database,
  userId: string,
  legacyRole: string | null | undefined,
): Promise<ActorScope> {
  let grants: StaffGrant[] = [];
  if (!db || typeof db.prepare !== "function") return actorScopeFrom({ legacyRole, grants });
  const probe = db.prepare("SELECT cohort_id, role FROM staff_grants WHERE user_id = ? AND revoked_at IS NULL");
  const bound = probe && typeof probe.bind === "function" ? probe.bind(userId) : null;
  if (!bound || typeof bound.all !== "function") return actorScopeFrom({ legacyRole, grants });
  try {
    const rows = await bound
      .all<{ cohort_id: string | null; role: string }>();
    grants = (rows.results ?? []).map((r) => ({
      cohortId: r.cohort_id === null || r.cohort_id === undefined ? null : String(r.cohort_id),
      role: (r.role === "instance_admin" || r.role === "batch_admin" ? r.role : "content_admin") as StaffRole,
    }));
  } catch (error) {
    if (!/no such table:\s*staff_grants\b/i.test(error instanceof Error ? error.message : String(error))) throw error;
  }
  return actorScopeFrom({ legacyRole, grants });
}

/* ─────────────────────────── granting ─────────────────────────── */

export interface GrantInput {
  userId: string;
  role: StaffRole;
  cohortId: string | null;
  note: string | null;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string; code: string };

/** A grant as the panel/MCP asks for it. `instance_admin` is global by
 *  definition (the schema CHECK says so too); the other tiers must name the
 *  batch they are bound to, or say `cohortId: null` for the legacy global
 *  content tier — which only an instance admin may mint (mayGrant). */
export function parseGrantInput(body: unknown): Parsed<GrantInput> {
  const raw = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  // The grantee is an identity, and this grant can mint an admin: a
  // present-but-non-string userId used to fall through to username,
  // and naming both with different values silently granted the
  // userId one. Either spelling alone still works (the panel sends
  // one); two different names refuse instead of picking a winner.
  for (const key of ["userId", "username"] as const) {
    if (raw[key] !== undefined && raw[key] !== null && typeof raw[key] !== "string") {
      return { ok: false, error: `${key} must be a string`, code: "grant_user_required" };
    }
  }
  const namedId = typeof raw.userId === "string" ? raw.userId.trim() : "";
  const namedUsername = typeof raw.username === "string" ? raw.username.trim() : "";
  if (namedId && namedUsername && namedId !== namedUsername) {
    return { ok: false, error: "userId and username name different accounts", code: "grant_user_ambiguous" };
  }
  const userId = namedId || namedUsername;
  if (!userId || userId.length > 128) return { ok: false, error: "userId is required", code: "grant_user_required" };
  const role = raw.role;
  if (role !== "instance_admin" && role !== "batch_admin" && role !== "content_admin") {
    return { ok: false, error: "role must be instance_admin, batch_admin or content_admin", code: "grant_role_invalid" };
  }
  let cohortId: string | null = null;
  if (raw.cohortId !== undefined && raw.cohortId !== null && raw.cohortId !== "") {
    cohortId = normalizeCohortId(raw.cohortId);
    if (!cohortId) return { ok: false, error: "cohortId must be a cohort slug", code: "grant_cohort_invalid" };
    if (cohortId === SHARED_COHORT) return { ok: false, error: "shared is the instance library, not a batch to administer", code: "grant_cohort_shared" };
  }
  if (role === "instance_admin" && cohortId !== null) {
    return { ok: false, error: "instance_admin is global; it cannot be bound to one cohort", code: "grant_instance_global" };
  }
  if (role === "batch_admin" && cohortId === null) {
    return { ok: false, error: "batch_admin must name its cohort", code: "grant_cohort_required" };
  }
  if (raw.note !== undefined && raw.note !== null && typeof raw.note !== "string") {
    return { ok: false, error: "note must be a string", code: "grant_note_invalid" };
  }
  if (typeof raw.note === "string" && raw.note.trim().length > 200) {
    return { ok: false, error: "note must be at most 200 characters", code: "grant_note_invalid" };
  }
  const note = typeof raw.note === "string" ? raw.note.trim() || null : null;
  return { ok: true, value: { userId, role, cohortId, note } };
}

/** Why a scoped grant was refused, in words the panel and MCP both show. */
export const GRANT_TARGET_NOT_MEMBER =
  "That account is not a member of this batch. Add them to the batch first, or ask an instance admin to appoint them.";

/**
 * Is the grant target actually in the batch the grant is bound to?
 *
 * A cohort-bound grant is itself the access — its holder reads and authors
 * in that batch across every semester, membership or not (the seam resolves
 * a staff request from the grant alone). So a scoped grantor naming an
 * account from another batch, or one with no membership anywhere, would
 * pull that account into the batch past the membership checklist every
 * other people route guards with a target-in-scope check. Callers therefore
 * require this of every non-instance grantor; an instance admin controls
 * membership itself and may still appoint staff who hold none (an external
 * teacher), and grants already minted keep working untouched.
 *
 * Membership means a live `user_cohorts` row. An instance that predates the
 * membership tables has none, so the legacy mirror (`users.cohort_id`)
 * answers instead — but a row that exists and was left is a removal, and a
 * stale mirror must not resurrect it.
 */
export async function targetIsCohortMember(db: D1Database, userId: string, cohortId: string): Promise<boolean> {
  try {
    // One statement for the whole decision, in the order the two reads
    // used to make it: a live membership answers yes, a left one answers
    // no (the stale mirror must not resurrect it), and only no row at
    // all lets the legacy mirror speak.
    const row = await db
      .prepare(
        `SELECT CASE
           WHEN EXISTS (SELECT 1 FROM user_cohorts WHERE user_id = ? AND cohort_id = ? AND left_at IS NULL) THEN 1
           WHEN EXISTS (SELECT 1 FROM user_cohorts WHERE user_id = ? AND cohort_id = ?) THEN 0
           WHEN EXISTS (SELECT 1 FROM users WHERE id = ? AND cohort_id = ?) THEN 1
           ELSE 0 END AS member`,
      )
      .bind(userId, cohortId, userId, cohortId, userId, cohortId)
      .first<{ member: number }>();
    return Number(row?.member ?? 0) === 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table:\s*user_cohorts\b/i.test(message)) {
      // Predates the membership tables: the legacy mirror alone decides,
      // exactly as the two-read form fell through to it.
      const legacy = await db
        .prepare("SELECT cohort_id FROM users WHERE id = ?")
        .bind(userId)
        .first<{ cohort_id: string | null }>()
        .catch(() => null);
      return legacy?.cohort_id === cohortId;
    }
    if (!/no such (table:\s*users|column:[^\n]*cohort_id)\b/i.test(message)) throw error;
    // No mirror to consult: membership rows alone decide, and no row at
    // all is the same no the mirror read used to answer.
    const rows = await db
      .prepare("SELECT left_at FROM user_cohorts WHERE user_id = ? AND cohort_id = ?")
      .bind(userId, cohortId)
      .all<{ left_at: number | null }>()
      .catch((fallbackError) => {
        if (/no such table:\s*user_cohorts\b/i.test(fallbackError instanceof Error ? fallbackError.message : String(fallbackError))) {
          return { results: [] as Array<{ left_at: number | null }> };
        }
        throw fallbackError;
      });
    return (rows.results ?? []).some((r) => r.left_at === null || r.left_at === undefined);
  }
}

/** The public shape of one grant row, with the holder named. */
export function grantView(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    username: typeof row.username === "string" ? row.username : null,
    displayName: typeof row.display_name === "string" ? row.display_name : null,
    cohortId: row.cohort_id === null || row.cohort_id === undefined ? null : String(row.cohort_id),
    role: String(row.role),
    grantedBy: row.granted_by === null || row.granted_by === undefined ? null : String(row.granted_by),
    grantedAt: Number(row.granted_at ?? 0),
    note: typeof row.note === "string" ? row.note : null,
  };
}
