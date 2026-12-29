/**
 * Cohort resolution — the one seam.
 *
 * On the old chain a cohort was resolved from the HOST (`tenant.ts`,
 * `cohortForHost`, called once in `index.ts` before routing), while account
 * state was resolved from the user's own row (`users.cohort_id`). Two planes,
 * two answers. On one host the content plane collapses to the default cohort
 * and `studentCohortAllowed` then lets any student read it, which is the whole
 * failure in one line.
 *
 * This module is the replacement: the batch and the semester come from the
 * READER, once, and everything downstream — storage prefix, cache key, SQL
 * scope, guest credential — consumes that one answer. There is no host input
 * and no default cohort.
 *
 * The module is deliberately pure: no D1, no env, no `Request`. It takes the
 * identity the request already resolved (a session row, a guest claim, a set of
 * grants), the policy row, and what the URL asked for, and returns either the
 * scope this request acts in or a refusal code the caller turns into a status.
 * That keeps the rule testable without a Worker, and it keeps the two things
 * that must not drift — "what may this reader reach" and "may they reach this
 * one" — in one file instead of spread across the routes.
 *
 * THE MODEL
 *   cohort   = a batch (or a shared-content group, kind='group'): the tenant
 *              and the membership unit. A student may hold several live
 *              memberships — their batch plus groups an admin checked for
 *              them (MRCP reached from 61 and 62) — with exactly one primary.
 *              A request acts in ONE active cohort; switching is the
 *              student's, adding is the admin's alone.
 *   semester = a content scope inside a batch (year 4 holds 7 and 8). A pointer
 *              on the user, a history in user_semesters, never a membership.
 *   shared   = the reserved cohort that owns instance-wide content.
 *
 * The URL can ASK for a batch and a semester (`/c/<batch>/s/<semester>/…`) and
 * can never GRANT either: a request whose reader does not cover what it asked
 * for is refused, never served the requested bytes.
 */

/** The reserved cohort that owns instance-wide content. Seeded by migration
 *  0001; `kind = 'instance'`, never listed, never a membership. */
export const SHARED_COHORT = "shared";

/** A cohort id is a slug because it appears in storage keys, cache keys and
 *  URL path segments. The same rule is a CHECK constraint on `cohorts.id`, so
 *  a code path that forgets to validate still cannot write a bad one. */
const COHORT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SEMESTER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * A cohort id from the outside world, in the form the rest of the system uses.
 *
 * Mixed case is ACCEPTED and lowercased, not refused. The id arrives from a URL
 * someone typed or pasted, the registry only ever stores the lowercase form
 * (`cohorts.id` has a CHECK), so two spellings that differ only by case can
 * only ever name one row — there is no ambiguity for normalisation to hide.
 * Refusing would turn a pasted `/c/Batch2027/` into a 404 that explains
 * nothing. What IS refused is anything that could not be a slug at all: a
 * space, a path separator, an empty string.
 */
export function normalizeCohortId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim().toLowerCase();
  return COHORT_ID.test(id) ? id : null;
}

export function isCohortSlug(value: unknown): value is string {
  return typeof value === "string" && COHORT_ID.test(value);
}

export function normalizeSemesterId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim().toLowerCase();
  return SEMESTER_ID.test(id) ? id : null;
}

/* ──────────────────────────── the access policy ─────────────────────────── */

/**
 * The instance's access policy, as stored in `instance_settings` (one row).
 *
 * Two independent switches rather than one enum, because the admin genuinely
 * has two: closing guest mode and closing account creation are different
 * decisions. The three named states the product shows are combinations:
 *
 *   guests + accounts : accessMode 'open'   + guests 'open'
 *   guests only       : accessMode 'invite' + guests 'open'
 *   invite only       : accessMode 'invite' + guests 'closed'
 *
 * (`open` + `closed` is also legal: accounts, no guests.)
 */
export interface AccessPolicy {
  accessMode: "open" | "invite";
  guests: "open" | "closed";
  requestsOpen: boolean;
  requireEmail: boolean;
  requireEmailVerified: boolean;
  guestRenewalDays: number | null;
}

export const DEFAULT_ACCESS_POLICY: AccessPolicy = {
  accessMode: "open",
  guests: "open",
  requestsOpen: false,
  requireEmail: false,
  requireEmailVerified: false,
  guestRenewalDays: null,
};

export type AccessPreset = "guests_and_accounts" | "guests_only" | "invite_only" | "accounts_only";

export function accessPreset(policy: AccessPolicy): AccessPreset {
  if (policy.accessMode === "open") return policy.guests === "open" ? "guests_and_accounts" : "accounts_only";
  return policy.guests === "open" ? "guests_only" : "invite_only";
}

/** The preset an admin picks, written back as the two switches. */
export function policyForPreset(preset: AccessPreset, base: AccessPolicy = DEFAULT_ACCESS_POLICY): AccessPolicy {
  switch (preset) {
    case "guests_and_accounts": return { ...base, accessMode: "open", guests: "open" };
    case "accounts_only": return { ...base, accessMode: "open", guests: "closed" };
    case "guests_only": return { ...base, accessMode: "invite", guests: "open" };
    case "invite_only": return { ...base, accessMode: "invite", guests: "closed" };
  }
}

/**
 * Normalize the policy row.
 *
 * Two rules, and they point in the same direction:
 *
 * 1. An unambiguous `1` is ON. That includes the string "1" and the JSON
 *    boolean true, because a hand-edited or JSON-seeded row says "1" when the
 *    admin turned the switch on, and reading it as false would silently
 *    disable a policy someone set.
 * 2. Anything else is OFF. "yes", 2, -1, null, a missing column: those are
 *    corrupt, and a corrupt row must not be able to lock a running instance.
 *    On a college instance at 8am on exam day the failure worth having is an
 *    unverified reader who still had to get an account, not every unverified
 *    student locked out by a typo. The same reasoning the old chain applied to
 *    `worker.access`: a typo must not be an access rule.
 *
 * `access_mode` keeps the old chain's rule unchanged: only the literal
 * "invite" closes registration, so a hand-edited "INVITE" reads as open rather
 * than flipping the instance's door on a spelling.
 */
export function normalizeAccessPolicy(row: {
  access_mode?: unknown;
  guests?: unknown;
  requests_open?: unknown;
  require_email?: unknown;
  require_email_verified?: unknown;
  guest_renewal_days?: unknown;
} | null | undefined): AccessPolicy {
  const r = row ?? {};
  const days = Number(r.guest_renewal_days);
  return {
    accessMode: r.access_mode === "invite" ? "invite" : "open",
    guests: r.guests === "closed" ? "closed" : "open",
    requestsOpen: Number(r.requests_open) === 1,
    requireEmail: Number(r.require_email) === 1,
    requireEmailVerified: Number(r.require_email_verified) === 1,
    guestRenewalDays: Number.isFinite(days) && days > 0 ? Math.floor(days) : null,
  };
}

/** May a guest credential be MINTED right now? Existing credentials keep
 *  renewing for `guestRenewalDays` after the door shuts; that is the guest
 *  route's business, not this answer's. */
export function mayMintGuest(policy: AccessPolicy): boolean {
  return policy.guests === "open";
}

/**
 * May an account be created, and if not, why?
 *
 * `invite` is the invite row the request arrived with, already looked up by
 * code hash. In invite mode it is REQUIRED — that is what invite-only means —
 * and it is also what supplies the batch, the semester and the role, so a
 * caller never has to ask the client which batch it wanted.
 */
export function mayCreateAccount(
  policy: AccessPolicy,
  invite: { id: string } | null,
): { ok: true; viaInvite: boolean } | { ok: false; code: "invite_required" } {
  if (invite) return { ok: true, viaInvite: true };
  if (policy.accessMode === "invite") return { ok: false, code: "invite_required" };
  return { ok: true, viaInvite: false };
}

/** In invite mode the invite decides the batch: there is no picker, and a
 *  client-supplied cohort is ignored rather than merged. */
export function inviteDecidesCohort(policy: AccessPolicy): boolean {
  return policy.accessMode === "invite";
}

/* ─────────────────────────────── identities ─────────────────────────────── */

export interface CohortMembership {
  cohortId: string;
  role: "student" | "teacher";
  /** The home batch: where a fresh session lands and legacy mirrors point. */
  isPrimary?: boolean;
  /** The semester this student is in within THIS cohort, when known. */
  semesterId?: string | null;
}

/** A privilege, bound to one batch or (with a null cohort) to all of them.
 *  A cohort-bound grant may narrow further to ONE semester of that batch;
 *  `semesterId: null` (or absent, on rows that predate migration 0073) is
 *  the whole batch — the historical reach every existing grant keeps. */
export interface StaffGrant {
  /** null = every batch. */
  cohortId: string | null;
  /** null/absent = the whole batch; otherwise one semester of it. */
  semesterId?: string | null;
  role: "instance_admin" | "batch_admin" | "content_admin";
}

/** One (batch, semester) reach: `semesterId: null` is the whole batch. */
export interface ScopePair {
  cohortId: string;
  semesterId: string | null;
}

export interface ReaderIdentity {
  kind: "account" | "guest" | "anonymous";
  userId: string | null;
  /** Live memberships (left_at IS NULL). Several per account since 0059. */
  memberships?: CohortMembership[];
  /** Live staff grants (revoked_at IS NULL). */
  grants?: StaffGrant[];
  /** sessions.active_cohort_id — the batch this session is acting in. */
  activeCohortId?: string | null;
  /** sessions.active_semester_id — the semester this session switched to
   *  inside its active cohort (an open one: enrolled or approved). Distinct
   *  from the enrolment pointer below, which staff alone move; this one is
   *  the student's own switch, persisted so navigating away from the
   *  scoped URL does not silently fall back to the enrolled semester. */
  activeSemesterId?: string | null;
  /** users.semester_id — the semester the student is in now. */
  semesterId?: string | null;
  /** user_semesters — every semester they have been in, for looking back. */
  semesterHistory?: string[];
  /** Which cohort each history semester belongs to, when the caller read it.
   *  Lets the seam refuse a semester of batch 61 while acting in MRCP,
   *  instead of resolving a scope whose writes would fail their FK. */
  semesterCohorts?: Record<string, string>;
  /** The guest credential's `coh` and `sem` claims. */
  guestCohortId?: string | null;
  guestSemesterId?: string | null;
  /** users.email_verified_at is set. */
  emailVerified?: boolean;
}

export const ANONYMOUS_IDENTITY: ReaderIdentity = { kind: "anonymous", userId: null };

/* ───────────────────────────── the resolution ───────────────────────────── */

export type CohortRefusalCode =
  /** No session and no guest credential: the route needs one. */
  | "no_identity"
  /** The access policy could not be read from anywhere. A scoped route refuses
   *  rather than guessing what the policy is; public routes never get here. */
  | "policy_unavailable"
  /** Resolving the scope itself failed — the membership, semester or grant read
   *  threw. It is NOT "you are not signed in": that answer sends the app to the
   *  login screen, which cannot fix a database. A refusal, and a 503. */
  | "scope_unavailable"
  /** A signed-in account with no live membership anywhere. */
  | "no_membership"
  /** The URL asked for a batch this reader does not cover. */
  | "cohort_forbidden"
  /** The URL asked for a batch that is not a slug (or not known, when the
   *  caller passed the known set). */
  | "cohort_unknown"
  /** The URL asked for a semester the reader was never in. */
  | "semester_forbidden"
  /** The account exists but its address is unproven while the instance
   *  requires proof. */
  | "email_unverified"
  /** A staff write named no workspace and none can be selected from the
   *  caller's grants/home batch — refusing beats landing in `shared`. */
  | "workspace_required"
  /** The path and ?cohort= name different workspaces (or all): two
   *  authorities for one request, refused rather than split. */
  | "cohort_conflict";

export type CohortSource = "session" | "guest" | "staff";

export interface CohortResolutionOk {
  ok: true;
  /** The batch this request acts in: what the storage prefix, the cache key
   *  and every INSERT use. Never null, never `default`. */
  cohortId: string;
  /** The semester being READ, or null for batch-wide. It is the one the URL
   *  asked for when the reader may see it, otherwise the reader's current one. */
  semesterId: string | null;
  source: CohortSource;
  /** The workspace was selected, not fallen back to. Named in the URL
   *  always counts. For a cohort-bound grant holder, their session's
   *  active batch (when a grant covers it) or a single grant batch
   *  also counts — both are unambiguous. A global/legacy identity's
   *  home/active batch never counts, and a multi-grant holder pathless
   *  has not selected among their batches: authoring surfaces refuse
   *  to write on either guess. */
  workspaceExplicit?: boolean;
  /** The workspace was NAMED in the URL (path or ?cohort=), as opposed
   *  to selected by active/grant. A named workspace confines lists
   *  and by-id reads to that batch even for a super admin; pathless
   *  is the explicitly separate instance/global door (reads only). */
  workspaceNamed?: boolean;
  /** The SEMESTER was named in the URL (`/c/<batch>/s/<semester>/…`),
   *  as opposed to `semesterId` falling back to the reader's active/
   *  enrolled semester or a semester grant's slice. Only a named
   *  semester confines a super admin's content/users/tickets/badges
   *  and MCP lists/by-id/body to that slice (batch-wide rows stay in
   *  the batch workspace); a named batch alone is the whole batch,
   *  however the reader's own semester pointer happens to sit. */
  workspaceSemesterNamed?: boolean;
  /** Every cohort this reader may READ, narrowest first. Content queries scope
   *  on this, not on `cohortId` alone, so instance-wide content is readable. */
  readableCohorts: string[];
  /** Every semester this reader may read inside `cohortId`. A staff grant on
   *  the batch means all of them; a student means their history. */
  readableSemesters: string[];
  /** The reader's membership role in `cohortId`, or null for a guest and for
   *  staff acting outside a membership. */
  role: CohortMembership["role"] | null;
  /** The staff roles this reader holds in `cohortId` (or globally). Empty for a
   *  student and for a guest. */
  staffRoles: StaffGrant["role"][];
}

export type CohortResolution = CohortResolutionOk | { ok: false; code: CohortRefusalCode };

/** The cohorts a reader of `cohortId` can see: their own, then the shared
 *  instance-wide one. A student never sees a sibling batch, and the shared
 *  cohort is always readable (it is the college library). */
export function readableCohortsFor(cohortId: string): string[] {
  return cohortId === SHARED_COHORT ? [SHARED_COHORT] : [cohortId, SHARED_COHORT];
}

/* ────────────────────────────── staff scope ─────────────────────────────── */

/**
 * The caller's reach, resolved ONCE per request.
 *
 * This is the guard the design leans on: an endpoint that checks the role and
 * forgets the scope looks like it works, and the leak comes out of exactly one
 * place. So nothing reads `staff_grants` directly. A route asks this object two
 * questions and gets a boolean:
 *
 *   scope.covers(cohortId)              — may I touch this batch at all?
 *   scope.holds("content_admin", id)    — may I do this, here?
 *
 * Lists are not exempt. A scoped admin who can see a list containing another
 * batch has already leaked, even if they cannot edit anything in it, so the
 * same object answers `scope.filterClause("cohort_id")` and the query uses it.
 * An empty scope returns `AND 0`, never an unfiltered query.
 */
export interface StaffScope {
  /** True when a live grant has a null cohort: every batch. */
  global: boolean;
  /** The batches this reader may administer (any semester). Empty for a
   *  student or guest. Naming a batch here is NOT whole-batch power: a
   *  semester grant names its batch too. */
  batches: string[];
  /** Every (batch, semester) pair a cohort-bound grant reaches, deduped.
   *  `semesterId: null` is the whole batch. */
  pairs: ScopePair[];
  /** The roles held in one batch. With `semesterId` named (a semester, or
   *  null for batch-wide rows) only grants reaching that slice count;
   *  omitted, only global/whole-batch grants count — a semester grant
   *  must never answer the whole-batch question. */
  rolesIn(cohortId: string, semesterId?: string | null): StaffGrant["role"][];
  /** May this reader act in this batch at all? `semesterId` omitted means
   *  any slice of it (registry/nav); a named semester (or null, the
   *  batch-wide slice) means that slice exactly. */
  covers(cohortId: string, semesterId?: string | null): boolean;
  /** Does the reader hold `role` in this slice? Omitted semester is the
   *  whole-batch question, as in `rolesIn`. */
  holds(role: StaffGrant["role"], cohortId: string, semesterId?: string | null): boolean;
  /** A SQL fragment scoping a query to this reader's WHOLE batches (a
   *  semester grant contributes nothing here — pair filtering needs the
   *  semester column too; see staff-scope.ts). */
  filterClause(column: string): { sql: string; params: string[] };
  /** May this reader grant `role` on this slice? Never wider than their
   *  own: a semester batch_admin grants content_admin in that semester
   *  only, never batch-wide and never in a sibling. */
  mayGrant(role: StaffGrant["role"], cohortId: string | null, semesterId?: string | null): boolean;
}

export function staffScope(identity: ReaderIdentity): StaffScope {
  const grants = (identity.grants ?? [])
    .filter((g) => g.cohortId === null || isCohortSlug(g.cohortId))
    // A semester binding is only meaningful inside its batch; a global
    // grant naming one is corrupt and reads as the global tier it is.
    .map((g) => ({
      cohortId: g.cohortId,
      semesterId: g.cohortId !== null && typeof g.semesterId === "string" && normalizeSemesterId(g.semesterId) === g.semesterId
        ? g.semesterId
        : null,
      role: g.role,
    }));
  const global = grants.some((g) => g.cohortId === null);
  const batches = [...new Set(grants.map((g) => g.cohortId).filter((c): c is string => typeof c === "string"))];
  const pairs: ScopePair[] = [];
  for (const g of grants) {
    if (g.cohortId === null) continue;
    if (!pairs.some((pair) => pair.cohortId === g.cohortId && pair.semesterId === g.semesterId)) {
      pairs.push({ cohortId: g.cohortId, semesterId: g.semesterId });
    }
  }
  // Does grant `g` reach the slice (cohortId, semesterId)? `undefined`
  // semester is the whole-batch slice for role questions; `covers`
  // spells its own any-slice reading below.
  const reaches = (g: (typeof grants)[number], cohortId: string, semesterId: string | null | undefined) => {
    if (g.cohortId === null) return true;
    if (g.cohortId !== cohortId) return false;
    if (g.semesterId === null) return true;
    return semesterId !== undefined && semesterId !== null && g.semesterId === semesterId;
  };
  const rolesIn = (cohortId: string, semesterId?: string | null) =>
    [...new Set(grants.filter((g) => reaches(g, cohortId, semesterId)).map((g) => g.role))];
  const covers = (cohortId: string, semesterId?: string | null) => {
    if (global) return true;
    if (semesterId === undefined) return batches.includes(cohortId);
    return grants.some((g) => reaches(g, cohortId, semesterId));
  };
  const wholeBatches = batches.filter((c) => grants.some((g) => g.cohortId === c && g.semesterId === null));
  return {
    global,
    batches,
    pairs,
    rolesIn,
    covers,
    holds: (role, cohortId, semesterId) => rolesIn(cohortId, semesterId).includes(role),
    filterClause: (column) => {
      if (global) return { sql: "1 = 1", params: [] };
      if (!wholeBatches.length) return { sql: "1 = 0", params: [] };
      return { sql: `${column} IN (${wholeBatches.map(() => "?").join(", ")})`, params: [...wholeBatches] };
    },
    /**
     * A grant can only come from someone STRICTLY ABOVE the role being granted.
     *
     *   instance_admin  grants anything, anywhere (it is global by definition);
     *   batch_admin     grants content_admin, and only inside its own slice
     *                   (its batch, or its one semester of it);
     *   content_admin   grants nothing.
     *
     * So a scoped staff member can never create a peer at their own level, and
     * can never create a grant they would not be able to revoke. The ranking is
     * what makes that a rule rather than three special cases.
     */
    mayGrant: (role, cohortId, semesterId) => {
      const rank: Record<StaffGrant["role"], number> = { content_admin: 1, batch_admin: 2, instance_admin: 3 };
      if (rolesIn(cohortId ?? "").includes("instance_admin") && global) return true;
      if (cohortId === null) return false; // only a global instance_admin may grant globally
      if (role === "instance_admin") return false; // it is global by definition
      if (!covers(cohortId, semesterId ?? null)) return false;
      const mine = Math.max(0, ...rolesIn(cohortId, semesterId ?? null).map((r) => rank[r] ?? 0));
      return mine > (rank[role] ?? 0);
    },
  };
}

/**
 * Resolve the batch and the semester for one request.
 *
 * Order, and why:
 *   1. No identity → refused. There is no host fallback and no default cohort,
 *      so an anonymous request has no scope at all. Public routes do not call
 *      this.
 *   2. An account whose address is unproven, on an instance that requires
 *      proof → `email_unverified`. The caller sends them to the verification
 *      screen; they keep their session.
 *   3. A guest → the credential's claims. A `requested` batch or semester must
 *      equal them: a guest who picks another gets a NEW credential, which keeps
 *      the picker honest and the cache key correct.
 *   4. Staff → a global grant may read any batch and any semester; a whole-
 *      batch grant may read all of that batch's semesters; a semester-bound
 *      grant reads only its semester of its batch.
 *   5. A student → the membership the URL/session names (else the primary),
 *      and the semester the URL asks for if
 *      it is in their history, otherwise their current one.
 *
 * `requested` values are what the URL said. They are validated, never trusted:
 * they can only ever select among what the identity already covers.
 */
export function resolveCohortContext(input: {
  identity: ReaderIdentity;
  policy: AccessPolicy;
  /** The batch the URL named (`/c/<id>/…`), already decoded. */
  requested?: string | null;
  /** The semester the URL named (`/s/<id>/…`). */
  requestedSemester?: string | null;
  /** Batch ids the caller knows exist, when it has them cheaply. */
  knownCohorts?: readonly string[];
  /** Semester ids the caller knows exist, when it has them cheaply. */
  knownSemesters?: readonly string[];
  /** This request is on a staff surface (admin panel / MCP): the
   *  workspace is selected among the caller's grants, so a grant-only
   *  batch_admin is not locked out pathless and a wrong-batch student
   *  membership does not scope their staff work. Student surfaces omit
   *  it and keep resolving by membership. */
  staffWorkspace?: boolean;
  /** A mutating staff request: refuse rather than fall back to the
   *  shared workspace when no batch can be selected. */
  requireWorkspace?: boolean;
  /** An authoring write: refuse unless the workspace was explicitly
   *  selected (see workspaceExplicit), home fallback included. */
  requireExplicitWorkspace?: boolean;
}): CohortResolution {
  const { identity, policy } = input;
  const requestedRaw = input.requested ?? null;
  const requested = requestedRaw === null ? null : normalizeCohortId(requestedRaw);
  if (requestedRaw !== null && !requested) return { ok: false, code: "cohort_unknown" };
  if (requested && input.knownCohorts && !input.knownCohorts.includes(requested)) {
    return { ok: false, code: "cohort_unknown" };
  }
  const semesterRaw = input.requestedSemester ?? null;
  const requestedSemester = semesterRaw === null ? null : normalizeSemesterId(semesterRaw);
  if (semesterRaw !== null && !requestedSemester) return { ok: false, code: "semester_forbidden" };
  if (requestedSemester && input.knownSemesters && !input.knownSemesters.includes(requestedSemester)) {
    return { ok: false, code: "semester_forbidden" };
  }

  if (identity.kind === "anonymous") return { ok: false, code: "no_identity" };

  if (identity.kind === "guest") {
    const claim = normalizeCohortId(identity.guestCohortId);
    if (!claim) return { ok: false, code: "no_membership" };
    if (requested && requested !== claim) return { ok: false, code: "cohort_forbidden" };
    const claimSemester = normalizeSemesterId(identity.guestSemesterId);
    if (requestedSemester && requestedSemester !== claimSemester) return { ok: false, code: "semester_forbidden" };
    return {
      ok: true,
      cohortId: claim,
      semesterId: claimSemester,
      source: "guest",
      readableCohorts: readableCohortsFor(claim),
      readableSemesters: claimSemester ? [claimSemester] : [],
      role: null,
      staffRoles: [],
    };
  }

  // account
  if (policy.requireEmailVerified && identity.emailVerified !== true) {
    return { ok: false, code: "email_unverified" };
  }
  const memberships = (identity.memberships ?? []).filter((m) => isCohortSlug(m.cohortId));
  const active = normalizeCohortId(identity.activeCohortId);
  const activeMembership = active ? memberships.find((m) => m.cohortId === active) ?? null : null;
  const scope = staffScope(identity);

  // Order matters: SCOPE is tested before membership. A valid admin of one batch
  // who names another is forbidden, not a non-member — the two answers tell a
  // client different things ("you are not in this batch" versus "you may not
  // name it"), and a screen that distinguishes them would show a real admin the
  // wrong message. Testing membership first gave every scoped admin
  // `no_membership` for every out-of-scope batch.
  if (requested && !scope.covers(requested) && (scope.global || scope.batches.length > 0)) {
    return { ok: false, code: "cohort_forbidden" };
  }
  if (scope.global || (requested && scope.covers(requested)) || (input.staffWorkspace && scope.batches.length > 0)) {
    // Workspace selection, in order: the batch the URL/query named
    // (validated against grants above), the session's active batch
    // when a grant covers it (or the caller is global), then a grant's
    // own batch — a grant-only batch_admin has no membership to fall
    // back to, and a dual-role holder's student membership in another
    // batch must not scope staff work. Only a global/legacy identity
    // with none of those falls back to home, then shared.
    const activeCovered = input.staffWorkspace && active && (scope.global || scope.covers(active)) ? active : null;
    const grantBatch = input.staffWorkspace ? scope.batches[0] ?? null : null;
    const chosen = requested ?? activeCovered ?? grantBatch
      ?? activeMembership?.cohortId ?? memberships[0]?.cohortId ?? scope.batches[0] ?? SHARED_COHORT;
    // Explicit means selected, not guessed: named always; a scoped
    // holder's covered active batch or their ONLY grant batch also.
    // A global identity's home/active batch is a fallback, and a
    // multi-grant holder's first grant is an arbitrary pick — neither
    // may receive authoring writes labelled as a selection.
    const workspaceExplicit = !!requested
      || (!scope.global && !!(activeCovered || (grantBatch && scope.batches.length === 1)));
    if (input.requireExplicitWorkspace && !workspaceExplicit) {
      return { ok: false, code: "workspace_required" };
    }
    if (input.requireWorkspace && !workspaceExplicit && chosen === SHARED_COHORT) {
      return { ok: false, code: "workspace_required" };
    }
    // A semester pointer only travels inside its own cohort: the home
    // semester of batch 61 must not scope a staff read of MRCP (it did —
    // every write there was tagged with a foreign semester).
    const semesterInChosen = (sem: string | null | undefined): string | null => {
      const id = normalizeSemesterId(sem);
      if (!id) return null;
      const owner = identity.semesterCohorts?.[id];
      if (owner) return owner === chosen ? id : null;
      return memberships.find((m) => m.cohortId === chosen && normalizeSemesterId(m.semesterId) === id) ? id : null;
    };
    // A semester-bound grant confines the staff read to its semester:
    // naming a sibling is refused (the URL asks, the grant answers), and
    // the default slice is the grant's own semester, never the holder's
    // enrolled one — a semester admin who is a student of S2 still acts
    // in S1 when they act as staff. A whole-batch/global grant keeps the
    // historical any-semester staff read.
    const grantSemesters = scope.pairs
      .filter((pair) => pair.cohortId === chosen && pair.semesterId !== null)
      .map((pair) => pair.semesterId as string);
    const wholeBatch = scope.global || scope.pairs.some((pair) => pair.cohortId === chosen && pair.semesterId === null);
    if (requestedSemester && !wholeBatch && !grantSemesters.includes(requestedSemester)) {
      // Their own student history does not widen the STAFF slice: this
      // branch was entered by naming the batch as staff. (Pathless, the
      // membership branch below still serves them as a student.)
      return { ok: false, code: "semester_forbidden" };
    }
    const semesterId = requestedSemester
      ?? (wholeBatch
        ? semesterInChosen(identity.activeSemesterId) ?? semesterInChosen(identity.semesterId)
        : grantSemesters[0] ?? null);
    return {
      ok: true,
      cohortId: chosen,
      semesterId,
      source: "staff",
      workspaceExplicit,
      workspaceNamed: !!requested,
      workspaceSemesterNamed: !!requestedSemester,
      readableCohorts: chosen === SHARED_COHORT ? [SHARED_COHORT] : readableCohortsFor(chosen),
      readableSemesters: wholeBatch ? (semesterId ? [semesterId] : []) : grantSemesters,
      role: memberships.find((m) => m.cohortId === chosen)?.role ?? null,
      staffRoles: scope.rolesIn(chosen, semesterId),
    };
  }

  if (!memberships.length) return { ok: false, code: "no_membership" };

  const membership =
    (requested ? memberships.find((m) => m.cohortId === requested) : null)
    ?? activeMembership
    ?? memberships.find((m) => m.isPrimary)
    ?? memberships[0];
  if (requested && membership.cohortId !== requested) return { ok: false, code: "cohort_forbidden" };

  // The semester the URL asks for has to be one this student was actually in.
  // The URL asks; user_semesters answers.
  const current = normalizeSemesterId(identity.semesterId);
  const history = [...new Set((identity.semesterHistory ?? []).map((s) => normalizeSemesterId(s)).filter((s): s is string => !!s))];
  if (current && !history.includes(current)) history.push(current);
  // The semester being read belongs to the ACTIVE cohort: the membership's
  // own pointer first, then the global pointer only when it is not known
  // to belong to a different membership. Without this, switching into a
  // group cohort (MRCP) would drag batch 61's semester along and every
  // attempt written there would be tagged with a foreign semester.
  const membershipSemester = normalizeSemesterId(membership.semesterId);
  const globalBelongsElsewhere = current !== null
    && memberships.some((m) => m.cohortId !== membership.cohortId && normalizeSemesterId(m.semesterId) === current);
  // The session's switched-to semester, honoured only while it is still
  // open to this student in THIS cohort (history row + owner check). A
  // stale pointer — approval revoked, membership removed and rejoined —
  // falls back to the enrolled semester, never to a foreign scope and
  // never to a refusal that bricks every unscoped route.
  const switched = normalizeSemesterId(identity.activeSemesterId);
  const switchedOpen = switched !== null
    && (history.includes(switched) || switched === membershipSemester || switched === current)
    && (!identity.semesterCohorts?.[switched] || identity.semesterCohorts[switched] === membership.cohortId)
    ? switched
    : null;
  const semesterId = requestedSemester ?? switchedOpen ?? membershipSemester ?? (globalBelongsElsewhere ? null : current);
  if (requestedSemester && !history.includes(requestedSemester)) return { ok: false, code: "semester_forbidden" };
  const requestedCohort = requestedSemester ? identity.semesterCohorts?.[requestedSemester] : undefined;
  if (requestedSemester && requestedCohort && requestedCohort !== membership.cohortId) {
    return { ok: false, code: "semester_forbidden" };
  }

  return {
    ok: true,
    cohortId: membership.cohortId,
    semesterId,
    source: "session",
    readableCohorts: readableCohortsFor(membership.cohortId),
    readableSemesters: history,
    role: membership.role,
    staffRoles: scope.rolesIn(membership.cohortId, semesterId),
  };
}

/* ───────────────────────────── consumers ───────────────────────────────── */

/**
 * The SQL fragment every cohort-scoped read uses.
 *
 * `column IN (?, ?)` over `readableCohorts`, which is `[own, shared]`. The old
 * chain's version of this (`contentSearchCohortScope`) returned an EMPTY
 * clause on the default cohort — "every row is default, so no filter" — which
 * is exactly the shortcut that becomes a cross-tenant read the moment two
 * cohorts share an instance. There is no empty-clause case here.
 */
export function cohortScopeClause(column: string, readableCohorts: readonly string[]): { sql: string; params: string[] } {
  const ids = readableCohorts.length ? [...readableCohorts] : [SHARED_COHORT];
  return { sql: `${column} IN (${ids.map(() => "?").join(", ")})`, params: ids };
}

/**
 * The content scope: this batch, this semester OR the whole batch, plus the
 * shared cohort. `semesterId` null means the reader is at batch level, so only
 * batch-wide rows match.
 */
export function contentScopeClause(input: {
  cohortColumn: string;
  semesterColumn: string;
  cohortId: string;
  semesterId: string | null;
}): { sql: string; params: string[] } {
  const { cohortColumn, semesterColumn, cohortId, semesterId } = input;
  const shared = `${cohortColumn} = ?`;
  if (!semesterId) {
    return {
      sql: `((${cohortColumn} = ? AND ${semesterColumn} IS NULL) OR ${shared})`,
      params: [cohortId, SHARED_COHORT],
    };
  }
  return {
    sql: `((${cohortColumn} = ? AND (${semesterColumn} IS NULL OR ${semesterColumn} = ?)) OR ${shared})`,
    params: [cohortId, semesterId, SHARED_COHORT],
  };
}

/** The guest picker's batches: active, listed, open to guests, and never the
 *  reserved instance cohort. */
export function guestPickerCohorts<
  T extends { id: string; kind: string; status: string; listed: number | boolean; guest_open: number | boolean; sort_order?: number },
>(rows: readonly T[]): T[] {
  return rows
    .filter((c) => c.kind !== "instance" && c.status === "active" && Number(c.listed) === 1 && Number(c.guest_open) === 1)
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.id.localeCompare(b.id));
}

/** The guest picker's semesters inside one batch, same two flags. */
export function guestPickerSemesters<
  T extends { id: string; cohort_id: string; status: string; listed: number | boolean; guest_open: number | boolean; sort_order?: number },
>(rows: readonly T[], cohortId: string): T[] {
  return rows
    .filter((s) => s.cohort_id === cohortId && s.status === "active" && Number(s.listed) === 1 && Number(s.guest_open) === 1)
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.id.localeCompare(b.id));
}

/** The batch and semester segments of a path: `/c/<batch>/s/<semester>/…`. */
export function scopeFromPath(pathname: string): { cohortId: string | null; semesterId: string | null } {
  const match = /^\/c\/([^/]+)(?:\/s\/([^/]+))?(?:\/|$)/.exec(pathname);
  if (!match) return { cohortId: null, semesterId: null };
  return { cohortId: normalizeCohortId(match[1]), semesterId: match[2] ? normalizeSemesterId(match[2]) : null };
}

/** Strip both segments, so the route table below sees the path it always saw:
 *  `/c/4/s/7/v1/content/x` → `/v1/content/x`. */
export function pathWithoutCohort(pathname: string): string {
  const match = /^\/c\/[^/]+(?:\/s\/[^/]+)?(\/.*)?$/.exec(pathname);
  return match ? (match[1] || "/") : pathname;
}

/** May this reader WRITE in the resolved scope? Staff of that batch or a global
 *  grant yes; a student no; a guest never. */
export function mayWriteInCohort(input: { identity: ReaderIdentity; resolution: CohortResolutionOk }): boolean {
  if (input.identity.kind !== "account") return false;
  const scope = staffScope(input.identity);
  if (scope.global) return true;
  return scope.covers(input.resolution.cohortId, input.resolution.semesterId)
    && scope.rolesIn(input.resolution.cohortId, input.resolution.semesterId).length > 0;
}
