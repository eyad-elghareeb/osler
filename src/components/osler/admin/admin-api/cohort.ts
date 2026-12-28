/**
 * The panel's cohort selection, and what the worker says it answered for.
 *
 * Two separate facts, deliberately not merged:
 *
 *   the selection  what the admin asked for, carried in the URL (`?cohort=`)
 *                  so a link keeps its filter and a refresh does not widen it;
 *   the echo       `x-osler-cohort` on the response: the cohort that read
 *                  actually answered for. It is "all" for the cross-cohort
 *                  lists, "instance" for a read with no cohort dimension, and
 *                  absent when the Worker predates the header.
 *
 * The panel renders the echo. Anything else would let a control claim a scope
 * the server never applied.
 *
 * Both the store and the selection helper live here and only here: a second
 * copy would leave the control reading an echo nobody writes (it would look
 * like an old Worker, not a bug), and a second selection rule would send a
 * different cohort than the one the panel shows.
 */
/**
 * One echo. `path` is the API path the read was sent to and `page` is the Next
 * route the admin was looking at when it was sent - two different facts, kept
 * apart on purpose.
 *
 * They have to be recorded separately. The label has to say whether THIS screen
 * is the one that asked, and the API path cannot answer that: a read from
 * /admin/users goes to /v1/admin/users, so comparing the API path to the route
 * name never matched, `answered` was always null, and the control said "another
 * screen's answer" on the screen that had just asked - while the two labels it
 * exists to show (all, instance) could not render at all.
 */
export type CohortEcho = { path: string; page: string | null; cohort: string; at: number };
let lastCohortEcho: CohortEcho | null = null;
const cohortEchoListeners = new Set<(echo: CohortEcho | null) => void>();

/** The last read's echo, or null when no read has reported one yet. */
export function lastCohortAnswer(): CohortEcho | null {
  return lastCohortEcho;
}

export function onCohortEcho(listener: (echo: CohortEcho | null) => void): () => void {
  cohortEchoListeners.add(listener);
  listener(lastCohortEcho);
  return () => cohortEchoListeners.delete(listener);
}

export function recordCohortEcho(path: string, value: string | null, page: string | null = null): void {
  // No header means the Worker does not report one: clearing the echo is what
  // makes the panel say "unknown" instead of showing a stale answer.
  const next = value ? { path, page, cohort: value, at: Date.now() } : null;
  lastCohortEcho = next;
  for (const listener of cohortEchoListeners) listener(next);
}

/** Reads that honour `?cohort=`. Nothing else is given the selection, so the
 *  control can never look like it filtered a screen that ignores the parameter.
 *
 *  Six route groups carry it: question-banks, qbank-analysis, content (which
 *  includes pending review), users, invites, exams. Each returns every cohort's
 *  rows when the parameter is absent, so sending the selection cannot change a
 *  default - it only narrows. The count is six, and the guard reads it from the
 *  regex below rather than restating it. */
const COHORT_SCOPED_READS = /^\/v1\/admin\/(question-banks|qbank-analysis|content|users|invites|exams)(\/|$|\?)/;

/** Authoring writes that land in a batch tree but whose reads do not
 *  honour ?cohort=: a specific selection still names their workspace. */
const COHORT_AUTHORING_WRITES = /^\/v1\/admin\/(curriculum|announcements|search)(\/|$|\?)/;

/**
 * The cohort an echo answers for, but only when the echo came from `pathname`.
 *
 * Null means "not this screen's answer", and the control renders that as
 * "another screen's answer". Without the screen check a read on /admin/exams
 * labels /admin/users, which is the one thing the module was written to stop.
 */
export function cohortAnswerFor(echo: CohortEcho | null, pathname: string): string | null {
  if (!echo) return null;
  const page = (echo.page ?? "").replace(/\/+$/, "");
  const here = (pathname ?? "").replace(/\/+$/, "");
  if (!page || !here) return null;
  return page === here || page.startsWith(`${here}/`) ? echo.cohort : null;
}

/** The cohort the URL asks for, or null when it asks for none. */
export function cohortSelectionFromSearch(search: string): string | null {
  const value = new URLSearchParams(search).get("cohort");
  const trimmed = (value ?? "").trim();
  return trimmed ? trimmed : null;
}

/**
 * The path a read is actually sent to, with the panel's selection applied.
 *
 * Takes the selection rather than reading the URL itself: the request's dedupe
 * key is built from this path (see transport.ts), and a key that ignored the
 * selection would let a request for one cohort join an in-flight request for
 * another and hand back the wrong rows with no error.
 */
export function withCohortSelection(path: string, selected: string | null, method: string = "GET"): string {
  const mutating = method !== "GET" && method !== "HEAD";
  const [base, query] = path.split("?");
  const params = new URLSearchParams(query ?? "");
  if (mutating) {
    // `all` is a cross-batch READ view: a mutation never carries it.
    // The seam refuses authoring writes under it, and a by-id write
    // acts on its row's batch — either way the selection must not
    // ride along and split the request's authority. A SPECIFIC
    // selection is the opposite: it names the workspace the write
    // lands in, so scoped/authoring mutations carry it explicitly.
    // The response echo then names the bound workspace (or
    // `instance` for a people/instance write); the control renders
    // that echo, never the `all` the read view was showing.
    if ((params.get("cohort") ?? "").trim().toLowerCase() === "all") {
      params.delete("cohort");
      const rest = params.toString();
      return rest ? `${base}?${rest}` : base;
    }
    if (!selected || selected.trim().toLowerCase() === "all") return path;
    if (!COHORT_SCOPED_READS.test(path) && !COHORT_AUTHORING_WRITES.test(path)) return path;
    if (params.has("cohort")) return path;
    params.set("cohort", selected);
    return `${base}?${params.toString()}`;
  }
  if (!COHORT_SCOPED_READS.test(path)) return path;
  if (!selected) return path;
  if (params.has("cohort")) return path;
  params.set("cohort", selected);
  return `${base}?${params.toString()}`;
}