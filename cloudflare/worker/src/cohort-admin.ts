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
  if (!value || value.length > 80) return { ok: false, error: "label must contain 1-80 characters" };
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
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return { ok: false, error: `${key} must be a YYYY-MM-DD date` };
  }
  return { ok: true, value: value.trim() };
}

function sortOrder(raw: Record<string, unknown>): Parsed<number> {
  const value = raw.sortOrder;
  if (value === undefined || value === null) return { ok: true, value: 0 };
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || Math.abs(n) > 100_000) return { ok: false, error: "sortOrder must be a number" };
  return { ok: true, value: Math.trunc(n) };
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
  const guestOpen = flag(raw, "guestOpen", true);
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
export function parseCohortPatch(body: unknown): Parsed<CohortPatch> {
  const raw = record(body);
  const patch: CohortPatch = {};
  if (raw.label !== undefined) {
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
  }
  if (raw.sortOrder !== undefined) {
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
    const [cohorts, semesters, members] = await db.batch([
      db.prepare("SELECT * FROM cohorts ORDER BY sort_order, id"),
      db.prepare("SELECT * FROM semesters ORDER BY cohort_id, sort_order, id"),
      db.prepare("SELECT cohort_id, COUNT(*) AS n FROM user_cohorts WHERE left_at IS NULL GROUP BY cohort_id"),
    ]);
    const semesterRows = (semesters.results ?? []) as unknown as SemesterRow[];
    const counts = new Map(
      ((members.results ?? []) as Array<{ cohort_id: string; n: number }>).map((r) => [r.cohort_id, Number(r.n)]),
    );
    return ((cohorts.results ?? []) as unknown as CohortRow[]).map((row) =>
      cohortView(row, semesterRows.filter((s) => s.cohort_id === row.id), counts.get(row.id) ?? 0),
    );
  } catch {
    return [];
  }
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
