/**
 * Which cohort an admin read answered for.
 *
 * The admin panel can ask for a cohort with `?cohort=<id>` or `?cohort=all`,
 * but only some reads honour it. Without the worker saying what it actually
 * did, a panel cannot tell "I asked for all and got every cohort" from "I asked
 * for all and this worker answered for the host's cohort because it predates
 * the parameter" - and the difference is a screen that quietly shows less (or
 * more) than its control claims.
 *
 * So every admin response carries `x-osler-cohort`:
 *
 *   <cohort id>  the read was scoped to that cohort
 *   all          the read returned every cohort's rows
 *   instance     the read has no cohort dimension at all
 *
 * The value describes the READ, not the request. A cross-cohort list says
 * `all` even when the request asked for one cohort, because that is what it
 * returned; a route that never filters says `instance`, not the host cohort,
 * because naming a cohort there would suggest a scope that does not exist.
 *
 * The classification below is the contract, and `adminCohortEcho.test.ts`
 * fails when an admin GET route is not classified here - so a new read has to
 * state what it answers for instead of inheriting a plausible default.
 */
import { cohortOf } from "./tenant";

export const COHORT_ECHO_HEADER = "x-osler-cohort";
/** The named semester slice a read answered for, when the URL named
 *  one (`/c/<batch>/s/<semester>/…`): the cohort echo alone would
 *  claim the whole batch over a semester-confined answer. Absent in
 *  a batch workspace and on the instance door. */
export const SEMESTER_ECHO_HEADER = "x-osler-semester";

export function semesterEchoFor(env: { WORKSPACE_SEMESTER_NAMED?: boolean; WORKSPACE_SEMESTER?: string | null }): string | null {
  return env.WORKSPACE_SEMESTER_NAMED ? env.WORKSPACE_SEMESTER ?? null : null;
}

/** Every cohort's rows, on purpose: the staff cross-cohort view. */
export const ALL_COHORTS = "all";
/** No cohort dimension at all. */
export const INSTANCE_WIDE = "instance";

/** Reads that honour `?cohort=` (id or `all`); absent keeps the host cohort. */
export const SCOPED_ADMIN_READS = ["/v1/admin/question-banks", "/v1/admin/qbank-analysis"] as const;

/**
 * Reads that answer cross-cohort by default and narrow to one batch
 * when the workspace is named (`/c/<batch>/…` injects `?cohort=<batch>`
 * at the seam, or the caller passes it): absent/`all` is the
 * instance/global door, a named batch confines the rows AND the echo
 * to that batch. Tickets, access/semester requests, entitlements and
 * the paid-access lookup live here, not in the instance list: their
 * rows carry a cohort, and a named workspace page must not silently
 * aggregate every batch under a batch URL.
 */
export const CROSS_COHORT_ADMIN_READS = [
  "/v1/admin/content",
  "/v1/admin/content/pending",
  "/v1/admin/badges",
  "/v1/admin/users",
  "/v1/admin/invites",
  "/v1/admin/exams",
  "/v1/admin/staff-grants",
  "/v1/admin/tickets",
  "/v1/admin/access/requests",
  "/v1/admin/access/semester-requests",
  "/v1/admin/semester-requests",
  "/v1/admin/entitlements",
  "/v1/admin/billing/access",
  // Suspicious-question flags: every cohort the actor may see by
  // default, narrowed by ?cohort= within that scope.
  "/v1/admin/question-flags",
  // Pending agent approvals: the actor's batches, named workspace confines.
  "/v1/admin/mcp-approvals",
  // Stats confine to the named batch (scoped core), all pathless.
  "/v1/admin/stats",
] as const;

/** Reads scoped to the cohort the request's host resolved to, parameter or not. */
export const HOST_COHORT_ADMIN_READS = [
  "/v1/admin/content/r2-keys",
  "/v1/admin/content/r2-content",
  "/v1/admin/content/by-r2-key",
  "/v1/admin/search/status",
] as const;

/**
 * Reads with no cohort dimension: instance settings, analytics, audit,
 * email, health, the version record, and the panel's own identity.
 * These stay instance-wide even inside a named workspace, and echo
 * `instance` there — the honest counterpart to the confined lists.
 */
export const INSTANCE_ADMIN_READS = [
  "/v1/admin/me",
  "/v1/admin/cohorts",
  "/v1/admin/semesters",
  "/v1/admin/config",
  "/v1/admin/curriculum",
  "/v1/admin/health",
  "/v1/admin/ai",
  "/v1/admin/access",
  "/v1/admin/access/preview",
  "/v1/admin/audit",
  "/v1/admin/audit/verify",
  "/v1/admin/email",
  "/v1/admin/tokens",
  "/v1/admin/webhooks",
  "/v1/admin/billing/plans",
  "/v1/admin/instance/version",
  "/v1/admin/instance/content-backup",
  "/v1/admin/content/batches",
  "/v1/admin/analytics/overview",
  "/v1/admin/analytics/ai",
  "/v1/admin/analytics/timeseries",
  "/v1/admin/analytics/web-vitals",
  "/v1/admin/analytics/top-pages",
  "/v1/admin/analytics/errors",
  "/v1/admin/analytics/api-performance",
  "/v1/admin/analytics/content",
  "/v1/admin/analytics/question-stats",
  "/v1/admin/analytics/question-quality",
  "/v1/admin/analytics/cloudflare-limits",
] as const;

/**
 * The scope a narrowing read applies: `clause` is empty when the read answers
 * for every cohort (the behaviour before the parameter existed), and `params`
 * carries the cohort id when it does not.
 */
export interface AdminCohortScope {
  all: boolean;
  cohort: string;
  clause: string;
  params: string[];
}

/** A cohort id as the tenant layer accepts it. Mirrors tenant.ts's own check. */
const COHORT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

function matches(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

type CohortReadKind = "scoped" | "cross" | "host" | "instance";

/** The classification of one admin path: longest matching prefix wins, so
 *  `/v1/admin/content/r2-keys` is not swallowed by `/v1/admin/content`. */
function cohortReadKind(path: string): CohortReadKind | null {
  const candidates: Array<{ prefix: string; kind: CohortReadKind }> = [
    ...SCOPED_ADMIN_READS.map((prefix) => ({ prefix, kind: "scoped" as const })),
    ...CROSS_COHORT_ADMIN_READS.map((prefix) => ({ prefix, kind: "cross" as const })),
    ...HOST_COHORT_ADMIN_READS.map((prefix) => ({ prefix, kind: "host" as const })),
    ...INSTANCE_ADMIN_READS.map((prefix) => ({ prefix, kind: "instance" as const })),
  ];
  let best: { prefix: string; kind: CohortReadKind } | null = null;
  for (const candidate of candidates) {
    if (!matches(path, candidate.prefix)) continue;
    if (!best || candidate.prefix.length > best.prefix.length) best = candidate;
  }
  return best?.kind ?? null;
}

/** A present `?cohort=` must name a cohort or `all`: absent keeps each
 *  read's default, but blank used to widen to every cohort (or the
 *  actor's batches / home cohort) and a malformed name silently
 *  answered for the home cohort — a list lying about its scope. */
export function cohortParamValid(requested: string | null | undefined): boolean {
  if (requested === null || requested === undefined) return true;
  const raw = requested.trim().toLowerCase();
  return raw === ALL_COHORTS || COHORT_ID.test(raw);
}

/** Whether this path's handler reads `?cohort=` at all. Host/instance
 *  reads ignore it, so a stray parameter there is not refused. */
export function cohortParamHonoured(path: string): boolean {
  const kind = cohortReadKind(path);
  return kind === "scoped" || kind === "cross";
}

/**
 * The cohort scope for a read that lists rows carrying `cohort_id`.
 *
 * Absent means today: every cohort's rows, because that is what these lists
 * returned before the parameter existed and what the Content Studio is for. The
 * parameter only ever narrows - a valid id narrows to it, `all` is the same
 * view spelled out, and a present-but-blank/malformed name matches nothing:
 * the handler refuses it with a 400 first (cohortParamValid), and this
 * selector fails closed for any caller that reaches it anyway, rather
 * than widening to every cohort or falling back to the home cohort.
 *
 * `column` is the qualified column name the predicate should use, so a joined
 * query can point at the right table.
 */
export function adminCohortScope(host: string, requested: string | null | undefined, column: string): AdminCohortScope {
  if (requested === null || requested === undefined) return { all: true, cohort: ALL_COHORTS, clause: "", params: [] };
  const raw = requested.trim().toLowerCase();
  if (raw === ALL_COHORTS) return { all: true, cohort: ALL_COHORTS, clause: "", params: [] };
  if (!COHORT_ID.test(raw)) return { all: false, cohort: host, clause: " AND 1 = 0", params: [] };
  return { all: false, cohort: raw, clause: ` AND ${column} = ?`, params: [raw] };
}

/**
 * What this read answered for. The longest matching classification wins, so
 * `/v1/admin/content/r2-keys` is not swallowed by `/v1/admin/content`.
 */
/**
 * What a mutating admin route's workspace authority is:
 *
 *   authoring  creates/keyspace writes that land in a batch tree
 *              (content, banks, exams, curriculum, announcements,
 *              search reindex, analysis). These require an explicitly
 *              selected workspace and refuse under ?cohort=all.
 *   target     by-id writes whose row names its own batch (approve,
 *              PATCH a bank, grade). ?cohort=all is the staff view
 *              these have always worked under; the row, checked by
 *              the handler, is the authority.
 *   instance   instance/people surfaces (cohorts, config, billing,
 *              tokens, AI, access, grants, users, invites, tickets,
 *              entitlements, webhooks, email, flags): no batch tree
 *              receives the write, so no workspace selection is
 *              required — creating the first cohort cannot require
 *              naming it. Pathless these echo `instance`; inside a
 *              NAMED workspace the people/access surfaces below are
 *              confined to that batch by their handlers, so they echo
 *              the batch they actually acted in.
 */
export type AdminWriteKind = "authoring" | "target" | "instance";

const AUTHORING_WRITE_PREFIXES = [
  "/v1/admin/content",
  "/v1/admin/question-banks",
  "/v1/admin/exams",
  "/v1/admin/curriculum",
  "/v1/admin/announcements",
  "/v1/admin/qbank-analysis",
  "/v1/admin/search",
] as const;

/** Collection/keyspace segments under /v1/admin/content: everything
 *  else there is a content object id (the target). */
const CONTENT_COLLECTION_SEGMENTS = new Set([
  "pending", "upload-file", "upload-multipart", "upload-duplicates",
  "r2-keys", "r2-key", "r2-content", "r2-rename", "r2-rename-prefix",
  "r2-delete-prefix", "r2-folder", "regenerate-manifest", "validate",
  "by-r2-key", "adopt", "adopt-folder", "publish-staged",
  "discard-staged", "backfill", "import", "copy-prefix",
  "gc-orphans", "verify-prefix", "pipeline", "publish-batch", "batches",
]);

export function adminWriteKind(path: string): AdminWriteKind {
  const prefix = AUTHORING_WRITE_PREFIXES.find((candidate) => matches(path, candidate));
  if (!prefix) return "instance";
  const rest = path.slice(prefix.length).replace(/^\/+/, "");
  if (!rest) return "authoring";
  const [segment] = rest.split("/");
  if (prefix === "/v1/admin/content") {
    return CONTENT_COLLECTION_SEGMENTS.has(segment) ? "authoring" : "target";
  }
  if (prefix === "/v1/admin/question-banks") return "target";
  if (prefix === "/v1/admin/exams") {
    // Folder creation lands in a batch tree; grading acts on exam
    // rows named in the body, checked by the handler.
    return segment === "folders" ? "authoring" : "target";
  }
  return "authoring";
}

/** People/access writes a named workspace confines to its batch
 *  (handlers refuse body/row cohort ids outside it). Inside a named
 *  workspace these echo the batch; pathless they are the instance
 *  door and echo `instance`. Question-flag SETTINGS are instance
 *  terms even named, and creating a cohort is an instance act even
 *  named — both stay `instance`. */
const NAMED_CONFINED_WRITE_PREFIXES = [
  "/v1/admin/tickets",
  "/v1/admin/users",
  "/v1/admin/invites",
  "/v1/admin/staff-grants",
  "/v1/admin/access/requests",
  "/v1/admin/access/semester-requests",
  "/v1/admin/semester-requests",
  "/v1/admin/entitlements",
  "/v1/admin/question-flags",
  // Pending agent approvals: the actor's batches, named workspace confines.
  "/v1/admin/mcp-approvals",
  "/v1/admin/semesters",
  "/v1/admin/ai/assistant",
] as const;

function namedConfinedWrite(path: string): boolean {
  if (path === "/v1/admin/question-flags/settings") return false;
  // Semester creation / cohort patch under a named workspace act on
  // that batch (the handler refuses another); cohort creation itself
  // (`POST /v1/admin/cohorts`) is the instance act above.
  if (/^\/v1\/admin\/cohorts\/[^/]+(\/semesters)?$/.test(path)) return true;
  return NAMED_CONFINED_WRITE_PREFIXES.some((prefix) => matches(path, prefix));
}

export function cohortEchoFor(
  path: string,
  url: URL,
  env: { COHORT?: string; WORKSPACE_NAMED?: boolean },
  method = "GET",
): string {
  const host = cohortOf(env as never);
  if (method !== "GET" && method !== "HEAD") {
    // Echo honesty: only a workspace-bound write claims a batch. An
    // instance/people write echoes `instance` pathless (it landed in
    // no batch tree, whatever the seam bound) — but a named workspace
    // confines the people/access writes above to its batch, and
    // echoing `instance` there claimed a scope the handler refused
    // to act in (question-flag status/recompute in a named batch).
    // A target write under the all-view echoes `all` — the row's
    // batch, not the fallback the seam bound, is what it acted on.
    const kind = adminWriteKind(path);
    if (kind === "instance") {
      return env.WORKSPACE_NAMED && namedConfinedWrite(path) ? host : INSTANCE_WIDE;
    }
    if (kind === "target" && (url.searchParams.get("cohort") ?? "").trim().toLowerCase() === ALL_COHORTS) {
      return ALL_COHORTS;
    }
    return host;
  }
  // The assistant is the workspace tool, not AI config: in a named
  // workspace it answers for that batch; AI config/system reads echo
  // instance everywhere.
  if (env.WORKSPACE_NAMED && (path === "/v1/admin/ai/assistant" || path.startsWith("/v1/admin/ai/assistant/"))) return host;
  const requested = (url.searchParams.get("cohort") ?? "").trim().toLowerCase();
  switch (cohortReadKind(path)) {
    case "scoped":
      if (requested === ALL_COHORTS) return ALL_COHORTS;
      // A blank/malformed name is refused by the handler before any
      // read; the echo on that 400 still names the host, never `all`.
      return COHORT_ID.test(requested) ? requested : host;
    case "cross":
      // These read every cohort by default and narrow to one when asked, so
      // the echo follows the same four cases as the scope itself - an echo
      // saying `all` over a filtered response would be worse than none.
      // A named workspace confines them even where no ?cohort= survived
      // to the echo (the seam injects one for path-named admin reads;
      // this keeps the header honest if that ever changes).
      if (!requested) return env.WORKSPACE_NAMED ? host : ALL_COHORTS;
      if (requested === ALL_COHORTS) return ALL_COHORTS;
      return COHORT_ID.test(requested) ? requested : host;
    case "host":
      return host;
    default:
      return INSTANCE_WIDE;
  }
}
