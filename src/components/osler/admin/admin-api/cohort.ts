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
 *  The route groups that carry it: question-banks, qbank-analysis, content
 *  (which includes pending review), users, invites, exams, badges (the
 *  pending half; the ticket half stays instance-wide server-side, so the
 *  shell does not badge it inside a workspace) and question-flags. Each
 *  returns every cohort's
 *  rows when the parameter is absent, so sending the selection cannot change a
 *  default - it only narrows. The count is six, and the guard reads it from the
 *  regex below rather than restating it. */
const COHORT_SCOPED_READS = /^\/v1\/admin\/(question-banks|qbank-analysis|content|users|invites|exams|badges|question-flags)(\/|$|\?)/;

/** Authoring writes that land in a batch tree but whose reads do not
 *  honour ?cohort=: a specific selection still names their workspace
 *  explicitly on the write (backend seam binding, PR #912). */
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
/**
 * Instance-door admin paths: general AI/System surfaces that live
 * OUTSIDE every batch workspace, super admin only (Eyad, 2026-12-28).
 * The Worker refuses these under a named workspace
 * (`instance_door_required`, admin.ts/ai.ts), so the panel must send
 * them pathless — no seam prefix, no `?cohort=` — however the shell's
 * active workspace is set. Stats ride here too: the System analytics
 * page shows instance numbers, and a seam-bound stats read would
 * silently confine them to the open batch under an instance label.
 * The assistant (`/v1/admin/ai/assistant*`) is the exception: it is
 * workspace-bound by design (its proposals bind the batch), so it
 * keeps the seam. Keep this list in step with the Worker's
 * `instanceDoorOnly` refusal.
 */
export function isInstanceDoorAdminPath(path: string, method: string = "GET"): boolean {
  const base = path.split("?")[0];
  if (base === "/v1/admin/ai/assistant" || base.startsWith("/v1/admin/ai/assistant/")) return false;
  return (
    base === "/v1/admin/stats" ||
    base === "/v1/admin/health" ||
    base.startsWith("/v1/admin/analytics/") ||
    base === "/v1/admin/audit" || base === "/v1/admin/audit/verify" ||
    base.startsWith("/v1/admin/instance/") ||
    base === "/v1/admin/access" ||
    base === "/v1/admin/email" || base === "/v1/admin/email/test" ||
    base === "/v1/admin/webhooks" || base.startsWith("/v1/admin/webhooks/") ||
    base === "/v1/admin/config" ||
    base === "/v1/admin/guest/revoke" ||
    base === "/v1/admin/question-flags/settings" ||
    base === "/v1/admin/billing/plans" ||
    base === "/v1/admin/tokens" || base.startsWith("/v1/admin/tokens/") ||
    base.startsWith("/v1/admin/ai/") ||
    (method === "POST" && base === "/v1/admin/cohorts")
  );
}

export function withCohortSelection(path: string, selected: string | null, method: string = "GET"): string {
  if (isInstanceDoorAdminPath(path, method)) {
    const [base, query] = path.split("?");
    const params = new URLSearchParams(query ?? "");
    if (!params.has("cohort")) return path;
    params.delete("cohort");
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }
  const workspace = workspaceCohortId(selected);
  const mutating = method !== "GET" && method !== "HEAD";
  const [base, query] = path.split("?");
  const params = new URLSearchParams(query ?? "");
  const explicit = params.get("cohort");
  // Never send a workspace-less scope: an explicit ?cohort=all/global/shared
  // (a stale link, a call site copying the old all-cohorts view) is rewritten
  // to the active workspace, or stripped when there is none — the backend
  // seam refuses it as workspace_required, and silently authoring across
  // every batch is exactly what the workspace exists to prevent. This runs
  // for mutations too: the scoped route groups include the content/users/
  // exams writes, not only their reads. (`all` is a cross-batch READ view
  // in the backend's terms; a mutation never carries it either way.)
  if (explicit !== null && !workspaceCohortId(explicit)) {
    if (workspace) params.set("cohort", workspace);
    else params.delete("cohort");
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }
  if (!workspace) return path;
  if (params.has("cohort")) return path;
  // A specific selection names the workspace a write lands in, so scoped
  // and authoring mutations carry it explicitly (#912) — not only the
  // reads that narrow by it. Instance mutations (config, billing…) carry
  // no selection: the seam still binds and validates the request.
  const carries = COHORT_SCOPED_READS.test(path) || (mutating && COHORT_AUTHORING_WRITES.test(path));
  if (!carries) return path;
  params.set("cohort", workspace);
  return `${base}?${params.toString()}`;
}

/** Must this admin mutation be refused client-side for having no workspace?
 *  There is no all-batches authoring view: a write with no batch bound
 *  would either land in the caller's home batch under no label or be
 *  refused by the seam as workspace_required — refuse it here first, with
 *  the shell's choose-a-batch explanation on screen. Creating the first
 *  batch is the one exempt write (it is how a workspace comes to exist). */
export function workspaceWriteRefusal(path: string, method: string, selected: string | null): boolean {
  if (method === "GET" || method === "HEAD") return false;
  if (!path.startsWith("/v1/admin/")) return false;
  // Instance-door writes (config, AI settings, plan definitions,
  // creating a batch…) need no workspace: they act on the instance,
  // and the Worker refuses them inside a named workspace.
  if (isInstanceDoorAdminPath(path, method)) return false;
  return !workspaceCohortId(selected);
}
/* ── Workspace scope binding (مساحة الدفعة, phase 1) ─────────────────────
 *
 * `?cohort=` alone is only a read filter on a few route groups; a write
 * that carries nothing else lands in whatever scope the request resolved
 * to pathless (the admin's home/membership batch, or shared). So every
 * admin request also carries the workspace in the path seam the Worker
 * already validates on every request — `/c/<batch>/v1/admin/…` — where
 * resolveCohortContext refuses a batch the caller's grants do not cover.
 * The query parameter stays for the reads that narrow by it and for the
 * echo; the seam is what binds writes.
 */
const WORKSPACE_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** A workspace batch id, or null for anything that is not one — including
 *  "all"/"global" (there is no all-batches workspace) and "shared" (the reserved
 *  instance cohort is never a workspace a person switches into). */
export function workspaceCohortId(value: string | null | undefined): string | null {
  const id = (value ?? "").trim().toLowerCase();
  return WORKSPACE_SLUG.test(id) && id !== "all" && id !== "global" && id !== "shared" ? id : null;
}

/** The active workspace for this tab, set by the shell once it resolves.
 *  Transport reads it before the URL: an in-app navigation to a bare
 *  `/admin/users` must not fire one pathless request while the URL is
 *  being normalised back to `?cohort=<batch>`. */
let activeWorkspaceCohort: string | null = null;
export function setActiveWorkspaceCohort(cohort: string | null): void {
  activeWorkspaceCohort = workspaceCohortId(cohort);
}
export function activeWorkspaceSelection(search: string): string | null {
  return activeWorkspaceCohort ?? workspaceCohortId(cohortSelectionFromSearch(search));
}

/** Prefix an admin API path with the workspace seam. Idempotent, and a
 *  no-op without a workspace (the identity/cohorts bootstrap reads). */
export function withWorkspaceScope(path: string, selected: string | null): string {
  const cohort = workspaceCohortId(selected);
  if (!cohort || path.startsWith("/c/")) return path;
  return `/c/${encodeURIComponent(cohort)}${path.startsWith("/") ? path : `/${path}`}`;
}

/** Does an echo contradict the workspace the request was bound to?
 *  A concrete other batch, or "all" over a one-batch workspace, is a
 *  hard failure: the screen must not keep acting under this label.
 *  "instance" is the classification for reads with no cohort dimension
 *  (settings, audit…); the seam still bound and validated the request,
 *  so it is not a contradiction. No header = an older Worker, also not
 *  proof of a mismatch — the seam request itself would have failed. */
export function cohortEchoMismatch(
  echo: string | null,
  selected: string | null,
  path?: string,
  method: string = "GET",
): boolean {
  // An instance-door request was sent pathless on purpose: `instance`
  // and `all` (pathless stats) are its honest answers, whatever
  // workspace the shell has open. A concrete batch echo would mean
  // the server confined a System surface to a batch — hard fail.
  if (path && isInstanceDoorAdminPath(path, method)) {
    return !!echo && echo !== "instance" && echo !== "all";
  }
  const cohort = workspaceCohortId(selected);
  if (!cohort || !echo || echo === "instance") return false;
  return echo !== cohort;
}

export interface WorkspaceResolutionInput {
  requested: string | null;
  /** Batch ids the server says exist / this admin may see. */
  cohorts: string[];
  /** The cohort the bootstrap request resolved to (home/membership). */
  current: string;
  /** True for the instance (super) admin. */
  global: boolean;
  /** Batches a cohort-bound grant covers; empty when unknown. */
  grantBatches: string[];
}

/**
 * Which workspace this admin lands in. The rules that matter:
 *  - a grant-bound admin lands in a GRANT batch — never the membership /
 *    home / shared fallback the pathless request resolved to, and a
 *    `?cohort=` naming a batch outside the grant is ignored, not honoured;
 *  - the super admin honours a valid `?cohort=`, else the server's
 *    current batch when it is a real one, else the first batch;
 *  - never "all", never "shared"; null only when no batch exists.
 */
export function resolveWorkspaceCohort(input: WorkspaceResolutionInput): string | null {
  const known = input.cohorts.map((c) => workspaceCohortId(c)).filter((c): c is string => !!c);
  const requested = workspaceCohortId(input.requested);
  if (!input.global && input.grantBatches.length > 0) {
    const grants = input.grantBatches
      .map((c) => workspaceCohortId(c))
      .filter((c): c is string => !!c && (known.length === 0 || known.includes(c)));
    if (requested && grants.includes(requested)) return requested;
    return grants[0] ?? null;
  }
  if (requested && known.includes(requested)) return requested;
  const current = workspaceCohortId(input.current);
  if (current && known.includes(current)) return current;
  return known[0] ?? null;
}

/** An admin href with the workspace spelled out, preserving any hash. */
export function withCohortParam(href: string, cohort: string | null): string {
  const id = workspaceCohortId(cohort);
  if (!id) return href;
  const [beforeHash, hash] = href.split("#", 2);
  const [pathname, query] = beforeHash.split("?", 2);
  const params = new URLSearchParams(query ?? "");
  params.set("cohort", id);
  return `${pathname}?${params.toString()}${hash ? `#${hash}` : ""}`;
}
