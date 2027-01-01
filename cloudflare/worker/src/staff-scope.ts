/**
 * Who a staff member is, and which batches that reaches — resolved once.
 *
 * Three tiers, and the batch is part of the grant, not decoration:
 *
 *   instance_admin  global (cohort_id NULL): every batch, instance surfaces
 *   batch_admin     one batch: its people, invites, review queue, publishing
 *   content_admin   one batch (or global, the legacy tier): authoring there
 *
 * Either cohort-bound tier may narrow to ONE semester of the batch
 * (`semester_id`, migration 0073): a semester admin runs that semester's
 * content, people, tickets, entitlements, banks and exams, and nothing
 * of a sibling semester or of the batch-wide slice. `semester_id NULL`
 * is the whole batch, exactly as every pre-0073 grant already meant.
 * The pair is the unit: `publishPairs`/`managePairs` carry it, and a
 * batch-level question with no semester named is the WHOLE-batch
 * question, which a semester grant never answers — so a gate that has
 * not been taught the pair fails closed instead of leaking.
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
import { normalizeCohortId, normalizeSemesterId, SHARED_COHORT, staffScope, type ScopePair, type StaffGrant, type StaffScope } from "./cohort-context";
import { intersectGrantsWithBinding, type TokenBinding } from "./mcp/token-binding";

export type { ScopePair };

export type StaffRole = StaffGrant["role"];

export interface ActorScope {
  /** The underlying grant scope (covers/holds/filterClause/mayGrant). */
  scope: StaffScope;
  grants: StaffGrant[];
  /** Global instance_admin: instance surfaces, every batch. */
  isInstance: boolean;
  /** Legacy global content_admin (null-cohort grant / user_scopes row):
   *  author tier in every batch, publish tier in none. Distinct from
   *  isInstance and from a cohort-bound author: its pairs lists are
   *  empty because no pair can spell "every batch", so consumers must
   *  ask this flag instead of reading empty pairs as "nowhere". */
  isGlobalAuthor: boolean;
  /** Any staff power at all (legacy tier or a live grant). */
  isStaff: boolean;
  /** Batches this actor may act in (any semester); empty when global. */
  batches: string[];
  /** Batches where this actor is publish-tier for the WHOLE batch. A
   *  semester grant contributes nothing here — see `publishPairs`. */
  publishBatches: string[];
  /** Batches where this actor manages people for the WHOLE batch. */
  manageBatches: string[];
  /** Every (batch, semester) pair this actor holds any tier in. */
  pairs: ScopePair[];
  /** Pairs where this actor is publish-tier (batch_admin). */
  publishPairs: ScopePair[];
  /** Pairs where this actor manages people (same tier today). */
  managePairs: ScopePair[];
  /** Pairs where this actor may author (any tier). */
  authorPairs: ScopePair[];
  /** May act in this batch at all (any tier). `semesterId` omitted means
   *  any slice; named (or null, batch-wide) means that slice exactly. */
  covers(cohortId: string | null | undefined, semesterId?: string | null): boolean;
  /** May author content in this slice. Omitted semester = whole batch. */
  canAuthor(cohortId: string | null | undefined, semesterId?: string | null): boolean;
  /** May publish/approve/reject/unpublish in this slice. */
  canPublish(cohortId: string | null | undefined, semesterId?: string | null): boolean;
  /** May manage people/invites in this slice. */
  canManageBatch(cohortId: string | null | undefined, semesterId?: string | null): boolean;
  /** The roles held in one slice (or globally). */
  rolesIn(cohortId: string, semesterId?: string | null): StaffRole[];
  /** May this actor grant `role` on this slice? Never wider than their own. */
  mayGrant(role: StaffRole, cohortId: string | null, semesterId?: string | null): boolean;
  /**
   * The cohort filter for a list read, honouring `?cohort=` without ever
   * widening past the actor: a global actor keeps the historical behaviour
   * (absent/`all` = every row, an id narrows, a malformed id narrows to the
   * request cohort); a scoped actor asking for another batch is FORBIDDEN,
   * and absent/`all` means "all of MY batches", spelled as an IN clause.
   * Whole batches only: a semester grant answers `1 = 0` here, because a
   * cohort column alone cannot spell its slice — pair-aware lists use
   * `pairFilterFor` with the semester column beside it.
   */
  filterFor(column: string, requested: string | null | undefined, requestCohort: string, tier?: "author" | "publish" | "manage"):
    | { ok: true; clause: string; params: string[]; cohort: string }
    | { ok: false };
  /**
   * `filterFor` spelled for a table that carries BOTH columns: the clause
   * is the actor's pairs at the tier — a whole-batch pair matches every
   * semester of its batch (batch-wide rows included), a semester pair
   * matches only its semester's rows. `?cohort=` narrows within the
   * pairs and naming a batch outside them is FORBIDDEN.
   */
  pairFilterFor(cohortColumn: string, semesterColumn: string, requested: string | null | undefined, tier?: "author" | "publish" | "manage", named?: ScopePair | null):
    | { ok: true; clause: string; params: string[]; cohort: string }
    | { ok: false };
  /**
   * The same decision as `filterFor`, spelled for the PEOPLE list: a student
   * belongs to a batch through a live `user_cohorts` membership, not only
   * through the home-cohort column, so a second membership (the checklist)
   * must list them in that batch too. A semester pair lists only students
   * whose current semester pointer in that batch is the pair's semester.
   * `membership: false` is the pre-0044 spelling for a database with no
   * `user_cohorts` table yet.
   */
  usersFilterFor(requested: string | null | undefined, requestCohort: string, membership?: boolean, tier?: "author" | "publish" | "manage", named?: ScopePair | null):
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

/**
 * A content row's cohort as SQL: a NULL/blank `cohort_id` is the
 * `default` cohort — the column's own legacy default — on every
 * surface. The panel by-id door used to spell NULL as "whatever
 * workspace this request named", so any named workspace claimed a
 * legacy row (and wrote its bytes under that batch's prefix), while
 * MCP spelled it `default`; lists spelled it nowhere, so the row
 * vanished from the default shelf it belonged to. One expression,
 * used by every content predicate, keeps the three answers one.
 */
export function contentCohortColumn(column: string): string {
  return `COALESCE(NULLIF(trim(${column}), ''), 'default')`;
}

/**
 * The pair clause for a table carrying both columns: whole-batch pairs
 * match every row of their batch, semester pairs only their semester's
 * rows (batch-wide `NULL` rows belong to the whole-batch tier alone).
 * `null` pairs is every slice; an empty list is none (`1 = 0`).
 */
export function pairClause(
  pairs: readonly ScopePair[] | null,
  cohortColumn: string,
  semesterColumn: string,
): { clause: string; params: string[] } {
  if (pairs === null) return { clause: "", params: [] };
  if (!pairs.length) return { clause: " AND 1 = 0", params: [] };
  const parts: string[] = [];
  const params: string[] = [];
  for (const pair of pairs) {
    if (pair.semesterId === null) {
      parts.push(`${cohortColumn} = ?`);
      params.push(pair.cohortId);
    } else {
      parts.push(`(${cohortColumn} = ? AND ${semesterColumn} = ?)`);
      params.push(pair.cohortId, pair.semesterId);
    }
  }
  return { clause: ` AND (${parts.join(" OR ")})`, params };
}

/**
 * Intersect an actor's pairs with the workspace the URL named.
 *
 * The named pair is a confinement, never a grant: a whole-batch pair
 * narrowed by a named semester becomes that semester's pair, a
 * semester pair survives only when it IS the named semester (or the
 * named workspace is the whole batch), and a sibling pair drops.
 * `pairs: null` is the global actor, whose intersection is the named
 * pair alone. This is the one spelling every named-workspace list,
 * badge and by-id check shares, so a super admin naming
 * `/c/<batch>/s/<semester>/…` and a semester admin naming only
 * `/c/<batch>/…` both land in exactly one slice — the former was
 * batch-wide on content/users/tickets while exams/banks sliced, and
 * the latter widened to the whole batch wherever the named pair
 * replaced the actor's pairs instead of intersecting them.
 *
 * Batch-wide rows (`semester_id NULL`) follow the pair rule: they
 * belong to the batch workspace and do not appear in a named
 * semester slice, exactly as exams/banks already behaved. The one
 * documented exception is question flags, whose scope clause also
 * shows batch-wide flags to a semester pair (shared content is
 * theirs to fix).
 */
export function confinePairsToNamed(pairs: readonly ScopePair[] | null, named: ScopePair | null | undefined): ScopePair[] | null;
export function confinePairsToNamed(pairs: readonly ScopePair[] | null | undefined, named: ScopePair | null | undefined): ScopePair[] | null | undefined;
export function confinePairsToNamed(
  pairs: readonly ScopePair[] | null | undefined,
  named: ScopePair | null | undefined,
): ScopePair[] | null | undefined {
  if (!named) return pairs == null ? pairs : [...pairs];
  if (pairs == null) return [{ ...named }];
  const out: ScopePair[] = [];
  for (const pair of pairs) {
    if (pair.cohortId !== named.cohortId) continue;
    if (named.semesterId === null) {
      if (!out.some((p) => p.cohortId === pair.cohortId && p.semesterId === pair.semesterId)) out.push({ ...pair });
    } else if (pair.semesterId === null || pair.semesterId === named.semesterId) {
      const slice = { cohortId: named.cohortId, semesterId: named.semesterId };
      if (!out.some((p) => p.cohortId === slice.cohortId && p.semesterId === slice.semesterId)) out.push(slice);
    }
  }
  return out;
}

/** Does the named workspace cover this row's slice? A named semester
 *  covers only its own rows; batch-wide (`semesterId: null`) rows are
 *  the batch workspace's. No named workspace covers everything here —
 *  the actor's own scope is the separate check. */
export function namedPairCovers(
  named: ScopePair | null | undefined,
  cohortId: string | null | undefined,
  semesterId: string | null | undefined,
): boolean {
  if (!named) return true;
  if (cohortId !== named.cohortId) return false;
  return named.semesterId === null || semesterId === named.semesterId;
}

/**
 * "This account is in one of these slices", for a query over `users`.
 * A whole-batch pair is `usersCohortPredicate`; a semester pair adds the
 * student's CURRENT semester in that batch — the membership pointer,
 * with the legacy `users.semester_id` mirror answering only where the
 * pointer is unset. History (`user_semesters`) does not count: having
 * opened a semester is not being in it.
 */
export function usersPairPredicate(
  pairs: readonly ScopePair[] | null,
  membership = true,
): { clause: string; params: string[] } {
  if (pairs === null) return { clause: "", params: [] };
  if (!pairs.length) return { clause: " AND 1 = 0", params: [] };
  if (pairs.every((pair) => pair.semesterId === null)) {
    return usersCohortPredicate([...new Set(pairs.map((pair) => pair.cohortId))], membership);
  }
  const parts: string[] = [];
  const params: string[] = [];
  for (const pair of pairs) {
    if (pair.semesterId === null) {
      const whole = usersCohortPredicate([pair.cohortId], membership);
      parts.push(`(${whole.clause.replace(/^ AND /, "")})`);
      params.push(...whole.params);
    } else if (!membership) {
      parts.push("(users.cohort_id = ? AND users.semester_id = ?)");
      params.push(pair.cohortId, pair.semesterId);
    } else {
      parts.push(
        "(EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = users.id AND uc.cohort_id = ? AND uc.left_at IS NULL" +
        " AND (uc.semester_id = ? OR (uc.semester_id IS NULL AND users.semester_id = ?))))",
      );
      params.push(pair.cohortId, pair.semesterId, pair.semesterId);
    }
  }
  return { clause: ` AND (${parts.join(" OR ")})`, params };
}

/**
 * "This ticket belongs to one of these slices", for `support_tickets`.
 * Whole-batch pairs are `ticketCohortPredicate`. A semester pair needs
 * the reporter to be CURRENTLY in that semester of the stamped batch
 * (threads carry no semester stamp, so the reporter's pointer is the
 * only semester fact a ticket has): a guest ticket, and a ticket from a
 * student who has moved on, stay with the whole-batch tier. A thread
 * stamped with another batch never falls back, as before.
 */
export function ticketScopePredicate(
  pairs: readonly ScopePair[] | null,
  alias = "t",
): { clause: string; params: string[] } {
  if (pairs === null) return { clause: "", params: [] };
  if (!pairs.length) return { clause: " AND 1 = 0", params: [] };
  if (pairs.every((pair) => pair.semesterId === null)) {
    return ticketCohortPredicate([...new Set(pairs.map((pair) => pair.cohortId))], alias);
  }
  const p = alias ? `${alias}.` : "";
  const parts: string[] = [];
  const params: string[] = [];
  for (const pair of pairs) {
    if (pair.semesterId === null) {
      const whole = ticketCohortPredicate([pair.cohortId], alias);
      parts.push(`(${whole.clause.replace(/^ AND /, "")})`);
      params.push(...whole.params);
    } else {
      parts.push(
        `(${p}user_id IS NOT NULL` +
        ` AND (EXISTS (SELECT 1 FROM support_threads st WHERE st.id = ${p}thread_id AND st.cohort_id = ?)` +
        ` OR (NOT EXISTS (SELECT 1 FROM support_threads st WHERE st.id = ${p}thread_id AND st.cohort_id IS NOT NULL)` +
        ` AND EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = ${p}user_id AND uc.cohort_id = ? AND uc.left_at IS NULL)))` +
        ` AND EXISTS (SELECT 1 FROM user_cohorts uc WHERE uc.user_id = ${p}user_id AND uc.cohort_id = ? AND uc.left_at IS NULL` +
        ` AND (uc.semester_id = ? OR (uc.semester_id IS NULL AND EXISTS (SELECT 1 FROM users u WHERE u.id = ${p}user_id AND u.semester_id = ?)))))`,
      );
      params.push(pair.cohortId, pair.cohortId, pair.cohortId, pair.semesterId, pair.semesterId);
    }
  }
  return { clause: ` AND (${parts.join(" OR ")})`, params };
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
  const isGlobalAuthor = !isInstance && grants.some((g) => g.cohortId === null && g.role === "content_admin");
  const covers = (cohortId: string | null | undefined, semesterId?: string | null) =>
    typeof cohortId === "string" && cohortId.length > 0 && scope.covers(cohortId, semesterId);
  // Pairs at a tier, from the grants themselves (a pair held at two tiers
  // appears once per tier list it qualifies for).
  const pairsFor = (roles: StaffRole[]): ScopePair[] => {
    const out: ScopePair[] = [];
    for (const g of grants) {
      if (g.cohortId === null || !roles.includes(g.role)) continue;
      const semesterId = typeof g.semesterId === "string" && normalizeSemesterId(g.semesterId) === g.semesterId ? g.semesterId : null;
      if (!out.some((pair) => pair.cohortId === g.cohortId && pair.semesterId === semesterId)) {
        out.push({ cohortId: g.cohortId, semesterId });
      }
    }
    return out;
  };
  const publishPairs = pairsFor(["instance_admin", "batch_admin"]);
  const authorPairs = pairsFor(["instance_admin", "batch_admin", "content_admin"]);
  const pairsForTier = (tier: "author" | "publish" | "manage") => (tier === "author" ? authorPairs : publishPairs);
  // A global grant answers the tier question for any cohort name,
  // including one no batch could have; a cohort-bound grant only its own.
  const globalForTier = (tier: "author" | "publish" | "manage") =>
    tier === "author" ? scope.global : isInstance || scope.holds("batch_admin", " shared-probe ");
  // Which batches a list read answers for: null = every batch (global actor,
  // absent/`all`), a list = exactly those, refused = a scoped actor naming a
  // batch that is not theirs. Whole batches only (see filterFor).
  const cohortSelection = (
    requested: string | null | undefined,
    requestCohort: string,
    tier: "author" | "publish" | "manage" = "author",
  ): { ok: true; cohorts: string[] | null; cohort: string } | { ok: false } => {
    if (requested !== null && requested !== undefined) {
      const named = requested.trim().toLowerCase();
      if (named !== "all" && !normalizeCohortId(named)) return { ok: false };
    }
    const raw = (requested ?? "").trim().toLowerCase();
    const batchesForTier = tier === "author"
      ? scope.batches.filter((c) => scope.covers(c, null))
      : scope.batches.filter((c) => scope.holds("instance_admin", c) || scope.holds("batch_admin", c));
    if (globalForTier(tier)) {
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
  // The pair spelling of the same selection: null = every slice (global
  // actor), a list = exactly those pairs, refused = naming a batch the
  // actor holds no pair in at this tier.
  const pairSelection = (
    requested: string | null | undefined,
    tier: "author" | "publish" | "manage" = "author",
    namedPair?: ScopePair | null,
  ): { ok: true; pairs: ScopePair[] | null; cohort: string } | { ok: false } => {
    if (requested !== null && requested !== undefined) {
      const asked = requested.trim().toLowerCase();
      if (asked !== "all" && !normalizeCohortId(asked)) return { ok: false };
      // A selector naming another batch beside a named workspace is
      // two authorities for one request (the seam refuses the same
      // shape as cohort_conflict); it never overrides the workspace.
      if (namedPair && asked !== "all" && asked !== namedPair.cohortId) return { ok: false };
    }
    const raw = (requested ?? "").trim().toLowerCase();
    if (globalForTier(tier)) {
      if (namedPair) return { ok: true, pairs: [{ ...namedPair }], cohort: namedPair.cohortId };
      if (!raw || raw === "all") return { ok: true, pairs: null, cohort: "all" };
      const cohort = normalizeCohortId(raw);
      if (!cohort) return { ok: false };
      return { ok: true, pairs: [{ cohortId: cohort, semesterId: null }], cohort };
    }
    const mine = pairsForTier(tier);
    if (namedPair) {
      const selected = confinePairsToNamed(mine, namedPair) ?? [];
      if (!selected.length) return { ok: false };
      return { ok: true, pairs: selected, cohort: namedPair.cohortId };
    }
    if (raw && raw !== "all") {
      const cohort = normalizeCohortId(raw);
      const selected = cohort ? mine.filter((pair) => pair.cohortId === cohort) : [];
      if (!cohort || !selected.length) return { ok: false };
      return { ok: true, pairs: selected, cohort };
    }
    return { ok: true, pairs: mine, cohort: "all" };
  };
  return {
    scope,
    grants,
    isInstance,
    isGlobalAuthor,
    isStaff: grants.length > 0,
    batches: scope.batches,
    publishBatches: scope.batches.filter((c) => scope.holds("instance_admin", c) || scope.holds("batch_admin", c)),
    manageBatches: scope.batches.filter((c) => scope.holds("instance_admin", c) || scope.holds("batch_admin", c)),
    pairs: authorPairs,
    publishPairs,
    managePairs: publishPairs,
    authorPairs,
    covers,
    canAuthor: (cohortId, semesterId) =>
      typeof cohortId === "string" && cohortId.length > 0 && scope.covers(cohortId, semesterId ?? null),
    canPublish: (cohortId, semesterId) =>
      typeof cohortId === "string" && (scope.holds("instance_admin", cohortId, semesterId) || scope.holds("batch_admin", cohortId, semesterId)),
    canManageBatch: (cohortId, semesterId) =>
      typeof cohortId === "string" && (scope.holds("instance_admin", cohortId, semesterId) || scope.holds("batch_admin", cohortId, semesterId)),
    rolesIn: (cohortId, semesterId) => scope.rolesIn(cohortId, semesterId),
    mayGrant: (role, cohortId, semesterId) => scope.mayGrant(role, cohortId, semesterId),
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
    pairFilterFor: (cohortColumn, semesterColumn, requested, tier, named) => {
      const selection = pairSelection(requested, tier, named);
      if (!selection.ok) return selection;
      const predicate = pairClause(selection.pairs, cohortColumn, semesterColumn);
      return { ok: true, ...predicate, cohort: selection.cohort };
    },
    usersFilterFor: (requested, requestCohort, membership = true, tier, named) => {
      const selection = pairSelection(requested, tier ?? "author", named);
      if (!selection.ok) return selection;
      const predicate = usersPairPredicate(selection.pairs, membership);
      return { ok: true, ...predicate, cohort: selection.cohort };
    },
  };
}

/**
 * The actor scope a bound MCP token may act with: the owner's grants
 * intersected with the token binding (token-binding.ts), rebuilt so
 * every pair list and tier question answers for the bound slice
 * alone. Surfaces that reload the actor at call time must pass the
 * reload through here — the raw reload is the owner's unbound scope,
 * which is exactly what the binding was minted to subtract.
 */
export function actorScopeBoundTo(actor: ActorScope, binding: TokenBinding | undefined): ActorScope {
  if (!binding?.cohortId) return actor;
  return actorScopeFrom({
    legacyRole: null,
    grants: intersectGrantsWithBinding(actor.grants, binding),
  });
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
  const read = async (withSemester: boolean) => {
    const probe = db.prepare(
      `SELECT cohort_id, ${withSemester ? "semester_id, " : ""}role FROM staff_grants WHERE user_id = ? AND revoked_at IS NULL`,
    );
    const bound = probe && typeof probe.bind === "function" ? probe.bind(userId) : null;
    if (!bound || typeof bound.all !== "function") return null;
    const rows = await bound.all<{ cohort_id: string | null; semester_id?: string | null; role: string }>();
    return (rows.results ?? []).map((r) => ({
      cohortId: r.cohort_id === null || r.cohort_id === undefined ? null : String(r.cohort_id),
      semesterId: r.semester_id === null || r.semester_id === undefined ? null : String(r.semester_id),
      role: (r.role === "instance_admin" || r.role === "batch_admin" ? r.role : "content_admin") as StaffRole,
    }));
  };
  try {
    grants = (await read(true)) ?? [];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such column:[^\n]*semester_id\b/i.test(message)) {
      // Pre-0073: every grant is whole-batch, which is what the column's
      // absence already meant.
      grants = (await read(false).catch(() => null)) ?? [];
    } else if (!/no such table:\s*staff_grants\b/i.test(message)) throw error;
  }
  return actorScopeFrom({ legacyRole, grants });
}

/**
 * Whether an account holds ANY staff power, in any batch: a live
 * `staff_grants` row (instance/batch/content, any cohort or semester),
 * the legacy `users.role` admin/content_admin tier, or a legacy
 * `user_scopes` content_admin row. This is the target-side question the
 * people routes ask before a scoped (non-instance) admin touches an
 * account's credentials: being a student in the actor's batch makes a
 * plain student manageable there, but an account that is staff ANYWHERE
 * (the instance admin studying in the batch included) is an instance
 * act to reset, sign out, unverify or re-home — otherwise a batch_admin
 * resets the instance admin's password and owns the instance.
 * A table that predates its migration reads as holding nothing (the
 * legacy tier still answers); any other failure throws, so the caller
 * fails closed instead of managing an account it could not classify.
 */
export async function targetHoldsStaffPower(db: D1Database, targetId: string): Promise<boolean> {
  const user = await db.prepare("SELECT role FROM users WHERE id = ?").bind(targetId)
    .first<{ role: string | null }>();
  if (!user) return false;
  if (user.role === "admin" || user.role === "content_admin") return true;
  const probe = async (sql: string, table: string): Promise<boolean> => {
    try {
      const row = await db.prepare(sql).bind(targetId).first<{ ok: number }>();
      return Boolean(row?.ok);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (new RegExp(`no such table:\\s*${table}\\b`, "i").test(message)) return false;
      throw error;
    }
  };
  if (await probe(
    "SELECT 1 AS ok FROM staff_grants WHERE user_id = ? AND revoked_at IS NULL LIMIT 1",
    "staff_grants",
  )) return true;
  return probe(
    "SELECT 1 AS ok FROM user_scopes WHERE user_id = ? AND scope = 'content_admin' LIMIT 1",
    "user_scopes",
  );
}

/* ─────────────────────────── granting ─────────────────────────── */

export interface GrantInput {
  userId: string;
  role: StaffRole;
  cohortId: string | null;
  /** null = the whole batch; otherwise one semester of it. */
  semesterId: string | null;
  note: string | null;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string; code: string };

/** A grant as the panel/MCP asks for it. `instance_admin` is global by
 *  definition (the schema CHECK says so too); the other tiers must name the
 *  batch they are bound to, or say `cohortId: null` for the legacy global
 *  content tier — which only an instance admin may mint (mayGrant). A
 *  `semesterId` narrows a cohort-bound grant to that one semester; whether
 *  the semester belongs to the cohort is the caller's registry check. */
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
  let semesterId: string | null = null;
  if (raw.semesterId !== undefined && raw.semesterId !== null && raw.semesterId !== "") {
    semesterId = normalizeSemesterId(raw.semesterId);
    if (!semesterId) return { ok: false, error: "semesterId must be a semester slug", code: "grant_semester_invalid" };
    if (cohortId === null) {
      return { ok: false, error: "a semester-bound grant must name its cohort", code: "grant_semester_cohort_required" };
    }
  }
  if (raw.note !== undefined && raw.note !== null && typeof raw.note !== "string") {
    return { ok: false, error: "note must be a string", code: "grant_note_invalid" };
  }
  if (typeof raw.note === "string" && raw.note.trim().length > 200) {
    return { ok: false, error: "note must be at most 200 characters", code: "grant_note_invalid" };
  }
  const note = typeof raw.note === "string" ? raw.note.trim() || null : null;
  return { ok: true, value: { userId, role, cohortId, semesterId, note } };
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
    semesterId: row.semester_id === null || row.semester_id === undefined ? null : String(row.semester_id),
    role: String(row.role),
    grantedBy: row.granted_by === null || row.granted_by === undefined ? null : String(row.granted_by),
    grantedAt: Number(row.granted_at ?? 0),
    note: typeof row.note === "string" ? row.note : null,
  };
}

/**
 * Is this account currently IN that semester of that batch? The people
 * half of a semester pair: live membership whose semester pointer names
 * it, with the legacy `users.semester_id` mirror answering only where
 * the pointer is unset. A database predating the pointer columns
 * answers false — a semester slice cannot be proven there, and the
 * whole-batch tier is the one that can act.
 */
export async function targetInSemester(
  db: D1Database,
  userId: string,
  cohortId: string,
  semesterId: string,
): Promise<boolean> {
  try {
    const row = await db
      .prepare(
        `SELECT 1 AS ok FROM user_cohorts uc JOIN users u ON u.id = uc.user_id
          WHERE uc.user_id = ? AND uc.cohort_id = ? AND uc.left_at IS NULL
            AND (uc.semester_id = ? OR (uc.semester_id IS NULL AND u.semester_id = ?))
          LIMIT 1`,
      )
      .bind(userId, cohortId, semesterId, semesterId)
      .first<{ ok: number }>();
    return !!row;
  } catch (error) {
    if (/no such (table|column)/i.test(error instanceof Error ? error.message : String(error))) return false;
    throw error;
  }
}

/** Does this semester exist inside this cohort (any status: a grant on an
 *  archived semester is inert, not invalid — archiving must not strand
 *  the roster). A registry that cannot answer refuses. */
export async function semesterInCohort(db: D1Database, cohortId: string, semesterId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT id FROM semesters WHERE id = ? AND cohort_id = ?")
    .bind(semesterId, cohortId)
    .first<{ id: string }>()
    .catch(() => null);
  return !!row;
}
