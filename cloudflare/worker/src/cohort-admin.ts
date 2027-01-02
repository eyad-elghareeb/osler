/**
 * Creating and editing cohorts (batches) and their semesters.
 *
 * The registry tables (`cohorts`, `semesters`, migration 0044) were readable
 * by the scope seam long before anything could write them: a batch could
 * only come into being as a side effect of a membership sync or a hand-run
 * SQL statement, and a semester could not be created at all outside SQL.
 * This module is the write side, kept pure where it can be: parsing and
 * validation here, the routes in admin.ts, so the rules an admin's typing
 * meets are testable without a Worker.
 *
 * Two rules are structural, not preferences:
 * - `shared` is the reserved instance cohort. It is never created, renamed
 *   or archived through here; instance-wide content hangs off it.
 * - A semester id is globally unique (it is the primary key and the storage
 *   prefix segment), so creating one defaults its id to `<cohort>-<slug>`
 *   and a slug only has to be unique inside its batch.
 */
import { normalizeCohortId, normalizeSemesterId, SHARED_COHORT } from "./cohort-context";
import { isCalendarDate } from "./core";
import { validDisplayName } from "./request-helpers";

export interface CohortRow {
  id: string;
  label: string;
  kind: string;
  parent_id: string | null;
  status: string;
  listed: number;
  guest_open: number;
  starts_on: string | null;
  ends_on: string | null;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

export interface SemesterRow {
  id: string;
  cohort_id: string;
  slug: string;
  label: string;
  starts_on: string | null;
  ends_on: string | null;
  status: string;
  listed: number;
  guest_open: number;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

export interface CohortInput {
  id: string;
  label: string;
  kind: "batch" | "group";
  listed: boolean;
  guestOpen: boolean;
  startsOn: string | null;
  endsOn: string | null;
  sortOrder: number;
}

export interface SemesterInput {
  id: string;
  slug: string;
  label: string;
  listed: boolean;
  guestOpen: boolean;
  startsOn: string | null;
  endsOn: string | null;
  sortOrder: number;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function record(body: unknown): Record<string, unknown> {
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

function label(raw: Record<string, unknown>, fallback: string): Parsed<string> {
  if (raw.label === undefined || raw.label === null) return { ok: true, value: fallback };
  if (typeof raw.label !== "string") return { ok: false, error: "label must be a string" };
  const value = raw.label.trim();
  if (!validDisplayName(value)) return { ok: false, error: "label must contain 1-80 characters" };
  return { ok: true, value };
}

function flag(raw: Record<string, unknown>, key: string, fallback: boolean): Parsed<boolean> {
  const value = raw[key];
  if (value === undefined || value === null) return { ok: true, value: fallback };
  if (typeof value === "boolean") return { ok: true, value };
  if (value === 1 || value === 0) return { ok: true, value: value === 1 };
  return { ok: false, error: `${key} must be a boolean` };
}

function date(raw: Record<string, unknown>, key: string): Parsed<string | null> {
  const value = raw[key];
  if (value === undefined || value === null || value === "") return { ok: true, value: null };
  if (typeof value !== "string" || !isCalendarDate(value.trim())) {
    return { ok: false, error: `${key} must be a YYYY-MM-DD date` };
  }
  return { ok: true, value: value.trim() };
}

function sortOrder(raw: Record<string, unknown>): Parsed<number> {
  const value = raw.sortOrder;
  if (value === undefined || value === null) return { ok: true, value: 0 };
  // Whole numbers only, as a number or a numeric string (the panel can
  // send "9"): Number() + trunc read `true`/`[]`/`""` as an order and
  // 2.9 as 2, reordering the registry answering ok.
  const n = typeof value === "number" ? value
    : typeof value === "string" && /^-?\d+$/.test(value.trim()) ? Number(value.trim())
    : NaN;
  if (!Number.isInteger(n) || Math.abs(n) > 100_000) return { ok: false, error: "sortOrder must be a whole number" };
  return { ok: true, value: n };
}

function dates(raw: Record<string, unknown>): Parsed<{ startsOn: string | null; endsOn: string | null }> {
  const startsOn = date(raw, "startsOn");
  if (!startsOn.ok) return startsOn;
  const endsOn = date(raw, "endsOn");
  if (!endsOn.ok) return endsOn;
  if (startsOn.value && endsOn.value && endsOn.value < startsOn.value) {
    return { ok: false, error: "endsOn must not be before startsOn" };
  }
  return { ok: true, value: { startsOn: startsOn.value, endsOn: endsOn.value } };
}

/** A new cohort. The id is the storage/cache/URL slug, so it is normalized
 *  the same way every reader normalizes it, and `shared` is refused. */
export function parseCreateCohort(body: unknown): Parsed<CohortInput> {
  const raw = record(body);
  const id = normalizeCohortId(raw.id);
  if (!id) return { ok: false, error: "id must be lowercase letters, digits and dashes (1-63 characters)" };
  if (id === SHARED_COHORT) return { ok: false, error: "shared is the reserved instance cohort" };
  const kind = raw.kind === undefined || raw.kind === null ? "batch" : raw.kind;
  if (kind !== "batch" && kind !== "group") return { ok: false, error: "kind must be batch or group" };
  const name = label(raw, id);
  if (!name.ok) return name;
  const listed = flag(raw, "listed", true);
  if (!listed.ok) return listed;
  // A group cohort is shared content an admin checks students into (MRCP for
  // batches 61 and 62), not a door guests walk through on their own — so it
  // starts closed to guests unless the admin explicitly opens it. A batch
  // keeps the old default: open, because the guest picker is how a new
  // student finds their year.
  const guestOpen = flag(raw, "guestOpen", kind !== "group");
  if (!guestOpen.ok) return guestOpen;
  const range = dates(raw);
  if (!range.ok) return range;
  const order = sortOrder(raw);
  if (!order.ok) return order;
  return {
    ok: true,
    value: { id, label: name.value, kind, listed: listed.value, guestOpen: guestOpen.value, ...range.value, sortOrder: order.value },
  };
}

/** A new semester inside `cohortId`. `slug` is the short name (s9, s10);
 *  the id defaults to `<cohort>-<slug>` because semester ids are global. */
export function parseCreateSemester(body: unknown, cohortId: string): Parsed<SemesterInput> {
  const raw = record(body);
  // A present-but-non-string slug refuses instead of falling through to
  // `id`: the semester would be filed under a slug nobody named. Absent
  // still defaults the slug to the id, as the panel sends only one.
  if (raw.slug !== undefined && raw.slug !== null && typeof raw.slug !== "string") {
    return { ok: false, error: "slug must be lowercase letters, digits and dashes (1-32 characters)" };
  }
  const slugRaw = typeof raw.slug === "string" ? raw.slug : typeof raw.id === "string" ? raw.id : "";
  const slug = normalizeSemesterId(slugRaw);
  if (!slug || slug.length > 32) return { ok: false, error: "slug must be lowercase letters, digits and dashes (1-32 characters)" };
  const id = raw.id === undefined || raw.id === null ? `${cohortId}-${slug}` : normalizeSemesterId(raw.id);
  if (!id) return { ok: false, error: "id must be lowercase letters, digits and dashes (1-63 characters)" };
  const name = label(raw, slug);
  if (!name.ok) return name;
  const listed = flag(raw, "listed", true);
  if (!listed.ok) return listed;
  const guestOpen = flag(raw, "guestOpen", true);
  if (!guestOpen.ok) return guestOpen;
  const range = dates(raw);
  if (!range.ok) return range;
  const order = sortOrder(raw);
  if (!order.ok) return order;
  return {
    ok: true,
    value: { id, slug, label: name.value, listed: listed.value, guestOpen: guestOpen.value, ...range.value, sortOrder: order.value },
  };
}

export interface CohortPatch {
  label?: string;
  status?: "active" | "archived";
  listed?: boolean;
  guestOpen?: boolean;
  startsOn?: string | null;
  endsOn?: string | null;
  sortOrder?: number;
}

/** The editable fields of a cohort or a semester — the same set for both,
 *  because the panel edits them with the same controls. */
export function parseCohortPatch(
  body: unknown,
  existing?: { startsOn: string | null; endsOn: string | null },
): Parsed<CohortPatch> {
  const raw = record(body);
  const patch: CohortPatch = {};
  if (raw.label !== undefined) {
    // Null is not "clear the label": label() read it as the fallback and
    // the patch stored an empty label answering ok.
    if (raw.label === null) return { ok: false, error: "label must contain 1-80 characters" };
    const name = label(raw, "");
    if (!name.ok) return name;
    patch.label = name.value;
  }
  if (raw.status !== undefined) {
    if (raw.status !== "active" && raw.status !== "archived") return { ok: false, error: "status must be active or archived" };
    patch.status = raw.status;
  }
  for (const key of ["listed", "guestOpen"] as const) {
    if (raw[key] !== undefined) {
      // Null in a patch is not "close it": flag() read it as the false
      // fallback, unlisting / guest-closing a batch answering ok. Dates
      // below keep null as their documented clear.
      if (raw[key] === null) return { ok: false, error: `${key} must be a boolean` };
      const value = flag(raw, key, false);
      if (!value.ok) return value;
      patch[key] = value.value;
    }
  }
  if (raw.startsOn !== undefined || raw.endsOn !== undefined) {
    const range = dates(raw);
    if (!range.ok) return range;
    if (raw.startsOn !== undefined) patch.startsOn = range.value.startsOn;
    if (raw.endsOn !== undefined) patch.endsOn = range.value.endsOn;
    // A patch naming one end is still a window: checked against the
    // stored other end, or patching endsOn before the stored startsOn
    // stores an inverted window answering ok. Clearing an end (null)
    // can never invert it.
    const startsOn = raw.startsOn !== undefined ? patch.startsOn : existing?.startsOn ?? null;
    const endsOn = raw.endsOn !== undefined ? patch.endsOn : existing?.endsOn ?? null;
    if (startsOn && endsOn && endsOn < startsOn) {
      return { ok: false, error: "endsOn must not be before startsOn" };
    }
  }
  if (raw.sortOrder !== undefined) {
    if (raw.sortOrder === null) return { ok: false, error: "sortOrder must be a whole number" };
    const order = sortOrder(raw);
    if (!order.ok) return order;
    patch.sortOrder = order.value;
  }
  if (Object.keys(patch).length === 0) return { ok: false, error: "Nothing to update" };
  return { ok: true, value: patch };
}

/** The public/admin shape of a cohort with its semesters nested. */
export function cohortView(row: CohortRow, semesters: SemesterRow[], memberCount: number) {
  return {
    id: row.id,
    label: row.label,
    kind: row.kind,
    parentId: row.parent_id,
    status: row.status,
    listed: Number(row.listed) === 1,
    guestOpen: Number(row.guest_open) === 1,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    sortOrder: row.sort_order,
    memberCount,
    semesters: semesters.map(semesterView),
  };
}

export function semesterView(row: SemesterRow) {
  return {
    id: row.id,
    cohortId: row.cohort_id,
    slug: row.slug,
    label: row.label,
    status: row.status,
    listed: Number(row.listed) === 1,
    guestOpen: Number(row.guest_open) === 1,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    sortOrder: row.sort_order,
  };
}

/**
 * The whole registry, cohorts with their semesters and live member counts.
 * A database that predates 0044 has none of these tables; that reads as an
 * empty registry, not an error — the config host map still answers.
 */
export async function readCohortRegistry(db: D1Database) {
  try {
    // One statement, not three: the semesters nest under their cohort
    // through the LEFT JOIN (a cohort with none still answers, with an
    // empty list) and the live member count rides the aggregated join,
    // so the registry read every admin cohort screen pays is a single
    // round trip. Ordering is the three reads' ordering composed:
    // cohorts by sort_order/id, semesters within by sort_order/id.
    const { results } = await db
      .prepare(
        `SELECT c.id, c.label, c.kind, c.parent_id, c.status, c.listed, c.guest_open,
                c.starts_on, c.ends_on, c.sort_order,
                s.id AS s_id, s.cohort_id AS s_cohort_id, s.slug AS s_slug, s.label AS s_label,
                s.status AS s_status, s.listed AS s_listed, s.guest_open AS s_guest_open,
                s.starts_on AS s_starts_on, s.ends_on AS s_ends_on, s.sort_order AS s_sort_order,
                COALESCE(m.n, 0) AS member_count
           FROM cohorts c
           LEFT JOIN semesters s ON s.cohort_id = c.id
           LEFT JOIN (SELECT cohort_id, COUNT(*) AS n FROM user_cohorts
                       WHERE left_at IS NULL GROUP BY cohort_id) m
             ON m.cohort_id = c.id
          ORDER BY c.sort_order, c.id, s.sort_order, s.id`,
      )
      .all<Record<string, unknown>>();
    const byCohort = new Map<string, { row: CohortRow; semesters: SemesterRow[]; memberCount: number }>();
    for (const r of results ?? []) {
      let entry = byCohort.get(String(r.id));
      if (!entry) {
        entry = {
          row: r as unknown as CohortRow,
          semesters: [],
          memberCount: Number(r.member_count ?? 0),
        };
        byCohort.set(String(r.id), entry);
      }
      if (r.s_id !== null && r.s_id !== undefined) {
        entry.semesters.push({
          id: r.s_id,
          cohort_id: r.s_cohort_id,
          slug: r.s_slug,
          label: r.s_label,
          status: r.s_status,
          listed: r.s_listed,
          guest_open: r.s_guest_open,
          starts_on: r.s_starts_on,
          ends_on: r.s_ends_on,
          sort_order: r.s_sort_order,
        } as SemesterRow);
      }
    }
    return [...byCohort.values()].map((e) => cohortView(e.row, e.semesters, e.memberCount));
  } catch {
    return [];
  }
}

/* ─────────────────── the membership checklist ─────────────────── */

/** One live membership, as the admin checklist and the student switcher read it. */
export interface MembershipView {
  cohortId: string;
  label: string;
  kind: string;
  role: "student" | "teacher";
  isPrimary: boolean;
  semesterId: string | null;
  status: string;
}

/**
 * A student's live memberships with their cohort labels, primary first.
 * A database that predates 0044/0059 answers with what it has: no tables
 * reads as no memberships, and a missing per-membership semester column
 * (pre-0059 legacy chain) reads as null rather than failing the panel.
 */
export async function readUserMemberships(db: D1Database, userId: string): Promise<MembershipView[]> {
  const query = (withSemester: boolean) =>
    db
      .prepare(
        `SELECT uc.cohort_id, uc.role, uc.is_primary, ${withSemester ? "uc.semester_id" : "NULL AS semester_id"},
                c.label, c.kind, c.status
           FROM user_cohorts uc JOIN cohorts c ON c.id = uc.cohort_id
          WHERE uc.user_id = ? AND uc.left_at IS NULL
          ORDER BY uc.is_primary DESC, c.sort_order, c.id`,
      )
      .bind(userId)
      .all<Record<string, unknown>>();
  let rows: Record<string, unknown>[];
  try {
    rows = (await query(true)).results ?? [];
  } catch (error) {
    if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) {
      if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return [];
      throw error;
    }
    rows = (await query(false)).results ?? [];
  }
  return rows.map((r) => ({
    cohortId: String(r.cohort_id),
    label: String(r.label ?? r.cohort_id),
    kind: String(r.kind ?? "batch"),
    role: r.role === "teacher" ? "teacher" : "student",
    isPrimary: Number(r.is_primary) === 1,
    semesterId: r.semester_id ? String(r.semester_id) : null,
    status: String(r.status ?? "active"),
  }));
}

export type ChecklistPlan =
  | { ok: true; cohortIds: string[]; primaryId: string; added: string[]; removed: string[] }
  | { ok: false; error: string; code: string };

/**
 * May the admin set this student's memberships to exactly this checklist?
 *
 * Pure, like the rest of this module: the route reads the registry and the
 * current memberships, this decides. The rules are the ones a checkbox UI
 * cannot be trusted to keep on its own:
 * - at least one cohort, and the primary is one of the checked ones — a
 *   student with no membership cannot sign in, and a primary outside the
 *   set would leave every legacy mirror pointing at a closed row;
 * - `shared` is never a membership (it is the instance-wide library every
 *   cohort already reads), and an unknown id is refused by name rather
 *   than silently dropped, so a typo cannot look like a successful save;
 * - an archived cohort may be KEPT (history a student is finishing) but
 *   not newly added — archiving is how an admin closes a batch, and the
 *   checklist must not reopen it one student at a time.
 */
export function planMembershipChecklist(input: {
  requested: unknown;
  primaryId: unknown;
  registry: Array<{ id: string; kind: string; status: string }>;
  current: string[];
}): ChecklistPlan {
  if (!Array.isArray(input.requested)) {
    return { ok: false, error: "cohortIds must be a list of cohort ids", code: "cohorts_invalid" };
  }
  const cohortIds: string[] = [];
  for (const raw of input.requested) {
    const id = normalizeCohortId(raw);
    if (!id) return { ok: false, error: "Every cohort id must be lowercase letters, digits and dashes", code: "cohorts_invalid" };
    if (id === SHARED_COHORT) {
      return { ok: false, error: "shared is the instance-wide library, not a membership", code: "cohort_shared" };
    }
    if (!cohortIds.includes(id)) cohortIds.push(id);
  }
  if (cohortIds.length === 0) {
    return { ok: false, error: "A student needs at least one cohort", code: "cohorts_empty" };
  }
  if (cohortIds.length > 50) {
    return { ok: false, error: "A student can belong to at most 50 cohorts", code: "cohorts_too_many" };
  }
  const byId = new Map(input.registry.map((c) => [c.id, c]));
  for (const id of cohortIds) {
    const cohort = byId.get(id);
    if (!cohort) return { ok: false, error: `No such cohort: ${id}`, code: "cohort_unknown" };
    if (cohort.kind === "instance") {
      return { ok: false, error: `${id} is the instance cohort, not a membership`, code: "cohort_shared" };
    }
    if (cohort.status !== "active" && !input.current.includes(id)) {
      return { ok: false, error: `${id} is archived and cannot take new members`, code: "cohort_archived" };
    }
  }
  const primaryId = normalizeCohortId(input.primaryId) ?? cohortIds[0];
  if (!cohortIds.includes(primaryId)) {
    return { ok: false, error: "The primary cohort must be one of the checked cohorts", code: "primary_not_member" };
  }
  return {
    ok: true,
    cohortIds,
    primaryId,
    added: cohortIds.filter((id) => !input.current.includes(id)),
    removed: input.current.filter((id) => !cohortIds.includes(id)),
  };
}

/** The guest picker's view: only what a guest may actually enter. */
export async function readGuestCohorts(db: D1Database) {
  const registry = await readCohortRegistry(db);
  return registry
    .filter((c) => c.kind !== "instance" && c.status === "active" && c.listed && c.guestOpen)
    .map((c) => ({
      id: c.id,
      label: c.label,
      semesters: c.semesters
        .filter((s) => s.status === "active" && s.listed && s.guestOpen)
        .map((s) => ({ id: s.id, slug: s.slug, label: s.label })),
    }));
}

/* ─────────────────── choosing a batch at signup ─────────────────── */

/**
 * The register form's view: the batches a new student may enrol
 * themselves in, with the semesters inside each.
 *
 * A batch, not a group: a group cohort (MRCP) is shared content an
 * admin checks students into, never a home a signup picks. Active and
 * listed, like the guest picker — but NOT guest-open: creating an
 * account is not walking in as a guest, and a batch closed to guests
 * is exactly the one its own students still have to join. Unlisting a
 * batch (the usual fate of `default` once real batches exist) takes it
 * off this list without touching anyone already in it.
 */
export async function readSignupCohorts(db: D1Database) {
  const registry = await readCohortRegistry(db);
  return registry
    .filter((c) => c.kind === "batch" && c.status === "active" && c.listed)
    .map((c) => ({
      id: c.id,
      label: c.label,
      semesters: c.semesters
        .filter((s) => s.status === "active" && s.listed)
        .map((s) => ({ id: s.id, slug: s.slug, label: s.label })),
    }));
}

export type SignupChoicePlan =
  | { ok: true; cohortId: string; semesterId: string | null }
  | { ok: false; error: string; code: string };

/**
 * Where a new account lands, from what the form picked and what is on
 * offer. Pure, like the checklist plan: the routes read the registry
 * (and the invite, when one was supplied), this decides.
 *
 * - An invite decides. It is the enrolment instruction, so a pick that
 *   names a different batch or semester refuses rather than quietly
 *   overriding — or being overridden by — the code.
 * - No batch on offer (a registry with nothing listed): the pick must
 *   be absent too, and the account lands in `default`, as every
 *   registration did before the picker existed.
 * - Exactly one batch on offer: naming none takes it, so an older
 *   client on a single-batch instance enrols where the content is.
 * - Several on offer: naming none refuses. Guessing a student's batch
 *   is how they end up studying another year's material until an
 *   admin moves them.
 * - The semester is the student's to name or leave whole-batch, the
 *   same shape as the guest picker; a named one must be on offer
 *   inside the chosen batch.
 * - A present-but-malformed name refuses instead of reading as absent,
 *   the rule every scope selector in the Worker follows.
 */
export function planSignupChoice(input: {
  available: Array<{ id: string; semesters: Array<{ id: string }> }>;
  cohortId: unknown;
  semesterId: unknown;
  invite?: { cohortId: string; semesterId: string | null } | null;
}): SignupChoicePlan {
  const named = (value: unknown, normalize: (v: unknown) => string | null) => {
    if (value === undefined || value === null || value === "") return { ok: true as const, value: null };
    const slug = typeof value === "string" ? normalize(value.trim()) : null;
    return slug ? { ok: true as const, value: slug } : { ok: false as const, value: null };
  };
  const cohort = named(input.cohortId, normalizeCohortId);
  if (!cohort.ok) return { ok: false, error: "Choose your batch", code: "cohort_invalid" };
  const semester = named(input.semesterId, normalizeSemesterId);
  if (!semester.ok) return { ok: false, error: "Choose a semester in your batch", code: "semester_invalid" };

  if (input.invite) {
    if (cohort.value && cohort.value !== input.invite.cohortId) {
      return { ok: false, error: "That invite code enrols you in a different batch", code: "cohort_conflict" };
    }
    if (semester.value && semester.value !== input.invite.semesterId) {
      return { ok: false, error: "That invite code enrols you in a different semester", code: "semester_conflict" };
    }
    return { ok: true, cohortId: input.invite.cohortId, semesterId: input.invite.semesterId };
  }

  if (!cohort.value) {
    if (input.available.length === 0) {
      if (semester.value) return { ok: false, error: "Choose a semester in your batch", code: "semester_invalid" };
      return { ok: true, cohortId: "default", semesterId: null };
    }
    if (input.available.length > 1) {
      return { ok: false, error: "Choose your batch", code: "cohort_required" };
    }
    cohort.value = input.available[0].id;
  }
  const chosen = input.available.find((c) => c.id === cohort.value);
  if (!chosen) return { ok: false, error: "Choose your batch", code: "cohort_invalid" };
  if (semester.value && !chosen.semesters.some((s) => s.id === semester.value)) {
    return { ok: false, error: "Choose a semester in your batch", code: "semester_invalid" };
  }
  return { ok: true, cohortId: chosen.id, semesterId: semester.value };
}
