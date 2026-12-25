/**
 * The student's cohort memberships, as the switcher can safely render them.
 *
 * The Worker is the authority and normally answers a clean list, but the
 * switcher is chrome on every screen: a stale `activeCohortId` (the admin
 * removed that membership after the session pointed at it), a duplicated
 * row, or a missing label must degrade to a named, selectable cohort —
 * never a blank dropdown the student cannot read or trust. Normalising at
 * the fetch seam keeps that promise in one place.
 */

export interface MyCohortMembership {
  cohortId: string;
  label: string;
  /** "batch" | "group" — a group is shared content (MRCP) several batches reach. */
  kind: string;
  role: "student" | "teacher";
  isPrimary: boolean;
  semesterId: string | null;
  status: string;
}

export interface MyCohorts {
  memberships: MyCohortMembership[];
  activeCohortId: string | null;
}

/**
 * Clean an untrusted `/v1/me/cohorts` answer: drop rows without an id,
 * keep the first row per cohort, name a label-less cohort by its id, and
 * point `activeCohortId` at a real membership (the primary, else the
 * first) when the session's pointer names a cohort that is no longer —
 * or never was — in the list.
 */
export function normalizeMyCohorts(raw: unknown): MyCohorts | null {
  if (!raw || typeof raw !== "object") return null;
  const answer = raw as { memberships?: unknown; activeCohortId?: unknown };
  if (!Array.isArray(answer.memberships)) return null;

  const seen = new Set<string>();
  const memberships: MyCohortMembership[] = [];
  for (const row of answer.memberships) {
    if (!row || typeof row !== "object") continue;
    const m = row as Partial<MyCohortMembership>;
    const cohortId = typeof m.cohortId === "string" ? m.cohortId.trim() : "";
    if (!cohortId || seen.has(cohortId)) continue;
    seen.add(cohortId);
    memberships.push({
      cohortId,
      label: typeof m.label === "string" && m.label.trim() ? m.label : cohortId,
      kind: typeof m.kind === "string" ? m.kind : "batch",
      role: m.role === "teacher" ? "teacher" : "student",
      isPrimary: m.isPrimary === true,
      semesterId: typeof m.semesterId === "string" ? m.semesterId : null,
      status: typeof m.status === "string" ? m.status : "active",
    });
  }

  const claimed = typeof answer.activeCohortId === "string" ? answer.activeCohortId : null;
  const activeCohortId =
    claimed && seen.has(claimed)
      ? claimed
      : (memberships.find((m) => m.isPrimary)?.cohortId ?? memberships[0]?.cohortId ?? null);
  return { memberships, activeCohortId };
}
