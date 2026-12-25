/**
 * The student's cohort memberships, as the switcher can safely render them.
 *
 * The Worker is the authority and normally answers a clean list, but the
 * switcher is chrome on every screen: a stale `activeCohortId` (the admin
 * removed that membership after the session pointed at it), a duplicated
 * row, or a missing label must degrade to a named, selectable cohort —
 * never a blank dropdown the student cannot read or trust. Normalising at
 * the fetch seam keeps that promise in one place.
 *
 * Each membership also carries its semesters: the ones already open to
 * this student (their enrolled semester, plus any an admin approved a
 * request for — approval opens content, it never moves the enrolment
 * pointer) and the closed ones they may request. A Worker that predates
 * the semester list answers without it; `semesters: []` then means "not
 * told", and the switcher falls back to the cohort itself as the one
 * open choice, exactly as it behaved before semesters existed here.
 */

/** Where a request for a closed semester stands. `"none"` = never asked
 *  (or the Worker did not say); `"approved"` implies the semester is open. */
export type SemesterRequestStatus = "none" | "pending" | "approved" | "rejected";

export interface MyCohortSemester {
  id: string;
  name: string;
  /** Content in this semester is readable by this student now. */
  open: boolean;
  requestStatus: SemesterRequestStatus;
}

export interface MyCohortMembership {
  cohortId: string;
  label: string;
  /** "batch" | "group" — a group is shared content (MRCP) several batches reach. */
  kind: string;
  role: "student" | "teacher";
  isPrimary: boolean;
  semesterId: string | null;
  status: string;
  /** Every semester of this cohort, open and requestable. Empty when the
   *  Worker predates the list — see the file header. */
  semesters: MyCohortSemester[];
}

export interface MyCohorts {
  memberships: MyCohortMembership[];
  activeCohortId: string | null;
  /** The semester the session is studying in, inside the active cohort. */
  activeSemesterId: string | null;
}

const REQUEST_STATUSES: ReadonlySet<string> = new Set(["none", "pending", "approved", "rejected"]);

/** Clean one membership's semester list: drop id-less and duplicated
 *  rows, name a nameless semester by its id, and never let an unknown
 *  request status reach the menu (it would render as a state the
 *  student cannot act on). An approved request opens the semester even
 *  if the open flag lags it — approval opening content is the rule.
 *  The Worker spells a row `{id, label, access: "open"|"requestable",
 *  request: {status}|null}`; the flat `{name, open, requestStatus}`
 *  spelling is accepted too, so either side can move first. */
function normalizeSemesters(raw: unknown): MyCohortSemester[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const semesters: MyCohortSemester[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const s = row as {
      id?: unknown;
      name?: unknown;
      label?: unknown;
      open?: unknown;
      access?: unknown;
      requestStatus?: unknown;
      request?: unknown;
    };
    const id = typeof s.id === "string" ? s.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const nestedStatus =
      s.request && typeof s.request === "object"
        ? (s.request as { status?: unknown }).status
        : undefined;
    const claimedStatus = typeof s.requestStatus === "string" ? s.requestStatus : nestedStatus;
    const requestStatus =
      typeof claimedStatus === "string" && REQUEST_STATUSES.has(claimedStatus)
        ? (claimedStatus as SemesterRequestStatus)
        : "none";
    const name =
      typeof s.name === "string" && s.name.trim()
        ? s.name
        : typeof s.label === "string" && s.label.trim()
          ? s.label
          : id;
    semesters.push({
      id,
      name,
      open: s.open === true || s.access === "open" || requestStatus === "approved",
      requestStatus,
    });
  }
  return semesters;
}

/**
 * Clean an untrusted `/v1/me/cohorts` answer: drop rows without an id,
 * keep the first row per cohort, name a label-less cohort by its id, and
 * point `activeCohortId` at a real membership (the primary, else the
 * first) when the session's pointer names a cohort that is no longer —
 * or never was — in the list. `activeSemesterId` likewise falls back to
 * the active membership's enrolled semester when the answer does not
 * name a semester that membership actually lists as open.
 */
export function normalizeMyCohorts(raw: unknown): MyCohorts | null {
  if (!raw || typeof raw !== "object") return null;
  const answer = raw as { memberships?: unknown; activeCohortId?: unknown; activeSemesterId?: unknown };
  if (!Array.isArray(answer.memberships)) return null;

  const seen = new Set<string>();
  const memberships: MyCohortMembership[] = [];
  for (const row of answer.memberships) {
    if (!row || typeof row !== "object") continue;
    const m = row as Partial<MyCohortMembership> & { semesters?: unknown };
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
      semesters: normalizeSemesters(m.semesters),
    });
  }

  const claimed = typeof answer.activeCohortId === "string" ? answer.activeCohortId : null;
  const activeCohortId =
    claimed && seen.has(claimed)
      ? claimed
      : (memberships.find((m) => m.isPrimary)?.cohortId ?? memberships[0]?.cohortId ?? null);
  const activeMembership = memberships.find((m) => m.cohortId === activeCohortId) ?? null;
  const claimedSemester = typeof answer.activeSemesterId === "string" ? answer.activeSemesterId : null;
  const activeSemesterId =
    claimedSemester &&
    activeMembership &&
    (activeMembership.semesters.length === 0 ||
      activeMembership.semesters.some((s) => s.id === claimedSemester && s.open))
      ? claimedSemester
      : (activeMembership?.semesterId ?? null);
  return { memberships, activeCohortId, activeSemesterId };
}
