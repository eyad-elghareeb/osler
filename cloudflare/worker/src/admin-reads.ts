/**
 * The admin dashboard's hot reads, consolidated.
 *
 * Audit model (500 users, 1k content objects, 20k audit rows): opening the
 * paid dashboard cost ~111 queries / ~37.5k rows read. The shell badges
 * refetched on every navigation (the whole pending queue with no LIMIT plus
 * a ticket list page, ~20 queries / ~144 rows), stats ran 12 separate COUNT
 * full scans with no cache (~4,810 rows), the content list paid a JOIN count
 * on every page (~40k rows for a 1k catalog walk), and the audit list paid a
 * JOIN count on every open (~40k rows).
 *
 * The fixes here, all behaviour-preserving:
 *  - one badges query (two scalar counts) instead of two list endpoints;
 *  - stats as conditional aggregates (one scan per table) behind a 60s
 *    per-isolate cache;
 *  - content/audit totals counted without the users JOIN, the content total
 *    only when a caller can use it, the audit total behind the same 60s
 *    cache keyed by its filter.
 *
 * Caches are keyed by the D1 binding object (WeakMap), so two bindings in
 * one isolate never share an answer, and a binding that goes away takes its
 * cache with it. Staleness is bounded by the TTL: a count can lag a write
 * by at most 60s, which the dashboard already tolerated implicitly (badges
 * only refreshed on navigation).
 */

import { isMissingScopeTable } from "./roles";
import { contentCohortColumn, pairClause, type ScopePair } from "./staff-scope";

/** How long a stats payload / audit total may be served from memory. */
export const ADMIN_READ_CACHE_TTL_MS = 60_000;

/* ── Badges ── */

/**
 * Pending-review and open-ticket counts in one statement. `cohortClause` is
 * the adminCohortScope clause for `co.cohort_id` (empty = every cohort, the
 * shell's view); its params bind after the fixed predicates, so callers pass
 * them as the only binds. The ticket count is instance-wide, exactly like
 * the tickets list's openCount it replaces.
 */
export function adminBadgesSql(cohortClause: string, semesterClause?: string, ticketClause = ""): string {
  // The semester-request count rides the same statement as a third scalar
  // subquery (its scope clause binds after the cohort and ticket params).
  // It used to be a second, sequential statement on every shell
  // navigation. The caller retries without it on a pre-0061 database,
  // where the table does not exist and the count is zero by construction.
  // `ticketClause` is the ticket cohort predicate (staff-scope.ts) for a
  // scoped admin; empty keeps the instance-wide count.
  const semester = semesterClause === undefined
    ? ""
    : `,
    (SELECT COUNT(*) FROM semester_requests WHERE status = 'pending'${semesterClause}) AS semester_request_count`;
  return `SELECT
    (SELECT COUNT(*) FROM content_objects co WHERE co.status = 'pending'${cohortClause}) AS pending_count,
    (SELECT COUNT(*) FROM support_tickets t WHERE t.status = 'open' AND t.deleted_at IS NULL${ticketClause}) AS open_ticket_count${semester}`;
}

/**
 * The ticket queue's two counts in one scan. The list used to run the
 * filtered total and the open count as two COUNT statements over the
 * same table; both are conditional aggregates over one pass now.
 * `filter` is the list's own status predicate ("" = every live ticket,
 * a status bind, or the active pair); its bind, when present, is the
 * statement's only bind.
 */
export function adminTicketCountsSql(filter: string, ticketClause = ""): string {
  // Bind order matches the page clause (status filter, then the ticket
  // cohort predicate), so one binds array serves both halves.
  return `SELECT
    COALESCE(SUM(CASE WHEN 1 = 1${filter} THEN 1 ELSE 0 END), 0) AS total,
    COALESCE(SUM(t.status = 'open'), 0) AS open_count
    FROM support_tickets t WHERE t.deleted_at IS NULL${ticketClause}`;
}

/** Access preview counts in one statement (was three COUNTs). Bind: now. */
export const ADMIN_ACCESS_PREVIEW_SQL = `SELECT
  (SELECT COUNT(*) FROM invites WHERE revoked_at IS NULL AND uses < max_uses AND (expires_at IS NULL OR expires_at > ?)) AS active_invites,
  (SELECT COUNT(*) FROM access_requests WHERE status = 'pending') AS pending_requests,
  (SELECT COUNT(*) FROM users) AS registered_users`;

/* ── Stats ── */

/** Users + live sessions in one statement (was two COUNTs). Bind: now. */
export const ADMIN_STATS_PEOPLE_SQL = `SELECT
  (SELECT COUNT(*) FROM users) AS user_count,
  (SELECT COUNT(*) FROM sessions WHERE revoked_at IS NULL AND expires_at > ?) AS session_count`;

/** Content totals in one scan (was four COUNTs over the same table). */
export const ADMIN_STATS_CONTENT_SQL = `SELECT
  COUNT(*) AS total,
  COALESCE(SUM(status = 'pending'), 0) AS pending,
  COALESCE(SUM(status = 'published'), 0) AS published,
  COALESCE(SUM(status = 'draft'), 0) AS draft
  FROM content_objects`;

/**
 * Ticket totals in one scan (was three COUNT/MIN queries). The stalest
 * active ticket is a conditional MIN so the scan stays single-pass.
 */
export const ADMIN_STATS_TICKETS_SQL = `SELECT
  COALESCE(SUM(deleted_at IS NULL AND status IN ('open', 'in_progress')), 0) AS active,
  COALESCE(SUM(deleted_at IS NULL), 0) AS total,
  MIN(CASE WHEN deleted_at IS NULL AND status IN ('open', 'in_progress') THEN updated_at END) AS stalest_at
  FROM support_tickets`;

/* ── Content list total ── */

/**
 * Whether the content list should pay for its total. The studio walk
 * (listAllContent) reads the total from page 1 only, so later pages skip the
 * count unless a caller explicitly asks (`count=1`); `count=0` always skips.
 * A skipped total answers `total: null`, never a guessed number.
 */
export function shouldCountContent(page: number, countParam: string | null): boolean {
  if (countParam === "0") return false;
  if (countParam === "1") return true;
  return page <= 1;
}

/**
 * The content total without the users JOIN the row query needs for creator
 * names. `whereSql` is the list's own WHERE (alias `co`), so the count
 * answers for exactly the rows the list filters to; an object whose creator
 * row is gone still counts, which is the honest total for the catalog.
 */
export function adminContentCountSql(whereSql: string): string {
  return `SELECT COUNT(*) AS n FROM content_objects co${whereSql}`;
}

/* ── Audit list total ── */

/**
 * The audit total without joining users into every audit row. A `q` search
 * still matches actor username/display name, but as an IN-subquery over the
 * (small) users table instead of a per-row JOIN over the (large) audit
 * table; target/action LIKEs stay on the audit row itself.
 */
export function adminAuditCountQuery(filters: {
  action: string;
  q: string;
  from: number;
  to: number;
  like: string | null;
}): { sql: string; args: (string | number)[] } {
  const conds: string[] = [];
  const args: (string | number)[] = [];
  if (filters.action) {
    conds.push("a.action = ?");
    args.push(filters.action);
  }
  if (filters.q && filters.like) {
    conds.push(
      "(a.actor_id IN (SELECT id FROM users WHERE username LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\')" +
        " OR a.target_id LIKE ? ESCAPE '\\' OR a.action LIKE ? ESCAPE '\\')",
    );
    args.push(filters.like, filters.like, filters.like, filters.like);
  }
  if (filters.from > 0) {
    conds.push("a.created_at >= ?");
    args.push(filters.from);
  }
  if (filters.to > 0) {
    conds.push("a.created_at <= ?");
    args.push(filters.to);
  }
  const where = conds.length > 0 ? ` WHERE ${conds.join(" AND ")}` : "";
  return { sql: `SELECT COUNT(*) AS n FROM admin_audit a${where}`, args };
}

/**
 * One page of the audit trail with its total, in one statement. The
 * MCP host and the admin assistant each carried a copy that ran the
 * page and a COUNT as two parallel statements; the count now rides
 * the same statement as a one-row LEFT JOIN against the paged
 * subquery, so an empty page (offset past the end) still answers the
 * honest total instead of losing it with the missing rows. Items are
 * the audit rows with the actor's username/display name, newest
 * first, exactly as the two-statement read answered them.
 */
export async function readAuditTrail(
  db: D1Database,
  opts: { action?: string | null; limit: number; offset: number },
): Promise<{ items: any[]; total: number }> {
  const action = opts.action || null;
  const where = action ? " WHERE a.action = ?" : "";
  const countWhere = action ? " WHERE action = ?" : "";
  const binds: unknown[] = [];
  if (action) binds.push(action);
  if (action) binds.push(action);
  binds.push(opts.limit, opts.offset);
  const rows = await db.prepare(
    `SELECT p.*, c.n AS __total
       FROM (SELECT COUNT(*) AS n FROM admin_audit${countWhere}) c
       LEFT JOIN (
         SELECT a.*, u.username AS actor_username, u.display_name AS actor_display_name
           FROM admin_audit a LEFT JOIN users u ON u.id = a.actor_id${where}
          ORDER BY a.created_at DESC LIMIT ? OFFSET ?
       ) p ON 1 = 1
      ORDER BY p.created_at DESC`,
  ).bind(...binds).all<any>();
  const results = rows.results ?? [];
  const total = Number(results[0]?.__total ?? 0);
  const items = results
    .filter((row) => row.id != null)
    .map(({ __total, ...row }) => row);
  return { items, total };
}

/* ── 60s per-binding caches ── */

interface CacheEntry<T> {
  at: number;
  value: T;
}

/** A TTL cache scoped to one D1 binding; `now` is injectable for tests. */
export class BindingTtlCache<T> {
  private readonly byBinding = new WeakMap<object, Map<string, CacheEntry<T>>>();
  private readonly ttlMs: number;

  constructor(ttlMs: number = ADMIN_READ_CACHE_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  get(binding: object, key: string, nowMs: number): T | undefined {
    const entry = this.byBinding.get(binding)?.get(key);
    if (!entry || nowMs - entry.at >= this.ttlMs) return undefined;
    return entry.value;
  }

  set(binding: object, key: string, value: T, nowMs: number): void {
    let map = this.byBinding.get(binding);
    if (!map) {
      map = new Map();
      this.byBinding.set(binding, map);
    }
    // Bound the key space (audit filters are caller-shaped): drop expired
    // entries first, then the oldest, so a filter-spraying caller cannot
    // grow the isolate's memory without limit.
    if (map.size >= 64 && !map.has(key)) {
      for (const [k, entry] of map) {
        if (nowMs - entry.at >= this.ttlMs) map.delete(k);
      }
      while (map.size >= 64) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    }
    map.set(key, { at: nowMs, value });
  }

  invalidate(binding: object, key?: string): void {
    if (key === undefined) this.byBinding.delete(binding);
    else this.byBinding.get(binding)?.delete(key);
  }
}

/** The stats payload, one entry per binding. */
export const adminStatsCache = new BindingTtlCache<Record<string, unknown>>();
/** Audit totals, keyed by their filter signature. */
export const adminAuditTotalCache = new BindingTtlCache<number>();

export function adminAuditTotalKey(filters: { action: string; q: string; from: number; to: number }): string {
  return `${filters.action}\n${filters.q}\n${filters.from}\n${filters.to}`;
}

/* ── Paged lists with their counts ──
 *
 * Three admin lists each paid two statements: the page and its count
 * (or stats) as parallel reads. The count now rides the page in one
 * statement — a one-row counts CTE LEFT JOINed to the paged rows, so
 * an empty page past the end still answers the honest total instead
 * of losing it with the missing rows. `__present` marks real page
 * rows; the marker and count columns are stripped before returning.
 */

function splitCountedPage<T extends Record<string, unknown>>(
  results: T[] | undefined,
  countKeys: string[],
): { rows: T[]; counts: Record<string, unknown> } {
  const all = results ?? [];
  const counts: Record<string, unknown> = {};
  for (const key of countKeys) counts[key] = all[0]?.[key];
  const rows = all
    .filter((r) => r.__present !== null && r.__present !== undefined)
    .map((r) => {
      const row = { ...r };
      delete row.__present;
      for (const key of countKeys) delete row[key];
      return row;
    });
  return { rows, counts };
}

/**
 * The ticket queue page with its filtered total and open count in one
 * statement (was the page plus `adminTicketCountsSql` in parallel).
 * `where` is the list's own predicate (alias `t`), `countsFilter` the
 * counts' status predicate, and `binds` serves both clauses (the
 * status bind, when present, is each clause's only bind).
 */
/** Allowlisted ticket orders — the sort key is an enum, never SQL. */
export const ADMIN_TICKET_SORTS = {
  newest: "created_at DESC",
  oldest: "created_at ASC",
  updated: "updated_at DESC",
} as const;
export type AdminTicketSort = keyof typeof ADMIN_TICKET_SORTS;

export async function readAdminTicketPage(
  db: D1Database,
  page: { where: string; countsFilter: string; ticketClause?: string; binds: unknown[]; limit: number; offset: number; sort?: AdminTicketSort },
): Promise<{ rows: Array<Record<string, unknown>>; total: number; openCount: number }> {
  const orderBy = ADMIN_TICKET_SORTS[page.sort ?? "newest"] ?? ADMIN_TICKET_SORTS.newest;
  const { results } = await db
    .prepare(
      `WITH counts AS (${adminTicketCountsSql(page.countsFilter, page.ticketClause ?? "")}),
            page AS (SELECT t.*, u.username AS acct_username, u.display_name AS acct_display_name,
                            u.email AS acct_email, u.role AS acct_role, u.created_at AS acct_created_at,
                            1 AS __present
                       FROM support_tickets t LEFT JOIN users u ON u.id = t.user_id
                      ${page.where} ORDER BY t.${orderBy} LIMIT ? OFFSET ?)
       SELECT page.*, counts.total AS __total, counts.open_count AS __open_count
         FROM counts LEFT JOIN page ON 1 = 1
        ORDER BY page.${orderBy}`,
    )
    .bind(...page.binds, ...page.binds, page.limit, page.offset)
    .all<Record<string, unknown>>();
  const { rows, counts } = splitCountedPage(results, ["__total", "__open_count"]);
  return { rows, total: Number(counts.__total ?? 0), openCount: Number(counts.__open_count ?? 0) };
}

/**
 * The guest-presence page with its filtered total in one statement
 * (was the page plus a COUNT in parallel). `where` is the list's own
 * predicate ("" or a display-name LIKE with its bind in `binds`).
 */
export async function readAdminGuestPage(
  db: D1Database,
  page: { where: string; binds: unknown[]; limit: number; offset: number },
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const { results } = await db
    .prepare(
      `WITH total AS (SELECT COUNT(*) AS n FROM guest_presence ${page.where}),
            page AS (SELECT aid, display_name, first_seen_at, last_seen_at, 1 AS __present
                       FROM guest_presence ${page.where}
                      ORDER BY last_seen_at DESC, aid LIMIT ? OFFSET ?)
       SELECT page.*, total.n AS __total
         FROM total LEFT JOIN page ON 1 = 1
        ORDER BY page.last_seen_at DESC, page.aid`,
    )
    .bind(...page.binds, ...page.binds, page.limit, page.offset)
    .all<Record<string, unknown>>();
  const { rows, counts } = splitCountedPage(results, ["__total"]);
  return { rows, total: Number(counts.__total ?? 0) };
}

/**
 * The email delivery stats with the recent log in one statement (was
 * the aggregate plus the 50-row log in parallel). Bind: today's start
 * in ms. A missing table fails the one statement, which the caller
 * reads as no stats and an empty log — the two parallel reads failed
 * on the same table the same way.
 */
export async function readAdminEmailLog(
  db: D1Database,
  todayMs: number,
): Promise<{
  stats: { total: number; today: number | null; failed: number | null; last_at: number | null } | null;
  log: Array<Record<string, unknown>>;
}> {
  const { results } = await db
    .prepare(
      `WITH stats AS (SELECT COUNT(*) AS total,
                             SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS today,
                             SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
                             MAX(created_at) AS last_at
                        FROM email_log),
            page AS (SELECT to_address, subject, provider, status, error, created_at, 1 AS __present
                       FROM email_log ORDER BY created_at DESC LIMIT 50)
       SELECT page.*, stats.total AS __total, stats.today AS __today,
              stats.failed AS __failed, stats.last_at AS __last_at
         FROM stats LEFT JOIN page ON 1 = 1
        ORDER BY page.created_at DESC`,
    )
    .bind(todayMs)
    .all<Record<string, unknown>>();
  const { rows, counts } = splitCountedPage(results, ["__total", "__today", "__failed", "__last_at"]);
  return {
    stats: {
      total: Number(counts.__total ?? 0),
      today: (counts.__today as number | null) ?? null,
      failed: (counts.__failed as number | null) ?? null,
      last_at: (counts.__last_at as number | null) ?? null,
    },
    log: rows,
  };
}

/* ── Efficiency round 120 folds ──
 *
 * Five more reads paid two or three statements where one carries the
 * answer: the admin content page and its total, the admin user
 * detail's session count and content list, the MCP content page and
 * its total, the MCP instance overview's grouped counts, and the MCP
 * ticket page and its per-status counts. Same payloads, ordering,
 * filters and empty-page totals throughout; the count/marker columns
 * are stripped before rows reach the callers.
 */

/**
 * The admin content page, with its total in the same statement when
 * the caller asked for one (was the page plus `adminContentCountSql`
 * in parallel). The total still counts without the creator JOIN, so
 * an object whose creator row is gone counts in the total while the
 * page's JOIN drops it — exactly as the two reads answered. Without
 * a count the page alone runs, as before, and total answers null.
 */
export async function readAdminContentPage(
  db: D1Database,
  page: { whereSql: string; params: unknown[]; limit: number; offset: number; wantCount: boolean },
): Promise<{ rows: Array<Record<string, unknown>>; total: number | null }> {
  if (!page.wantCount) {
    const { results } = await db
      .prepare(
        "SELECT co.*, u.username AS creator_username FROM content_objects co JOIN users u ON u.id = co.created_by" +
          page.whereSql +
          " ORDER BY co.updated_at DESC LIMIT ? OFFSET ?",
      )
      .bind(...page.params, page.limit, page.offset)
      .all<Record<string, unknown>>();
    return { rows: results ?? [], total: null };
  }
  const { results } = await db
    .prepare(
      `WITH total AS (${adminContentCountSql(page.whereSql)}),
            page AS (SELECT co.*, u.username AS creator_username, 1 AS __present
                       FROM content_objects co JOIN users u ON u.id = co.created_by${page.whereSql}
                      ORDER BY co.updated_at DESC LIMIT ? OFFSET ?)
       SELECT page.*, total.n AS __total
         FROM total LEFT JOIN page ON 1 = 1
        ORDER BY page.updated_at DESC`,
    )
    .bind(...page.params, ...page.params, page.limit, page.offset)
    .all<Record<string, unknown>>();
  const { rows, counts } = splitCountedPage(results, ["__total"]);
  return { rows, total: Number(counts.__total ?? 0) };
}

/**
 * The admin user detail's live-session count and recent content in
 * one statement (was two parallel reads). `cohorts` is null for an
 * instance admin (every cohort) or the publish batches a scoped
 * admin may see; an empty list sees no content, as the `IN (NULL)`
 * read answered. A user with no content still answers the count.
 */
export async function readAdminUserSessionsAndContent(
  db: D1Database,
  opts: { targetId: string; nowMs: number; cohorts: string[] | null; pairs?: ScopePair[] | null },
): Promise<{ activeSessionCount: number; content: Array<Record<string, unknown>> }> {
  const pairPredicate = opts.pairs !== undefined ? pairClause(opts.pairs, contentCohortColumn("cohort_id"), "semester_id") : null;
  const cohortClause = pairPredicate
    ? pairPredicate.clause
    : opts.cohorts === null
      ? ""
      : ` AND ${contentCohortColumn("cohort_id")} IN (${opts.cohorts.map(() => "?").join(", ") || "NULL"})`;
  const { results } = await db
    .prepare(
      `WITH live_sessions AS (SELECT COUNT(*) AS n FROM sessions
                          WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?),
            page AS (SELECT id, title, status, content_type, updated_at, 1 AS __present
                       FROM content_objects WHERE created_by = ?${cohortClause}
                      ORDER BY updated_at DESC LIMIT 25)
       SELECT page.*, live_sessions.n AS __sessions
         FROM live_sessions LEFT JOIN page ON 1 = 1
        ORDER BY page.updated_at DESC`,
    )
    .bind(opts.targetId, opts.nowMs, opts.targetId, ...(pairPredicate ? pairPredicate.params : opts.cohorts ?? []))
    .all<Record<string, unknown>>();
  const { rows, counts } = splitCountedPage(results, ["__sessions"]);
  return { activeSessionCount: Number(counts.__sessions ?? 0), content: rows };
}

/**
 * The MCP content-object page with its total in one statement (was
 * the page plus a COUNT in parallel). `whereSql` is the list's own
 * predicate (alias `co`); an empty page past the end still answers
 * the honest total.
 */
export async function readMcpContentPage(
  db: D1Database,
  page: { whereSql: string; params: unknown[]; limit: number; offset: number },
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const { results } = await db
    .prepare(
      `WITH total AS (SELECT COUNT(*) AS n FROM content_objects co${page.whereSql}),
            page AS (SELECT co.id, co.content_type, co.title, co.language, co.status, co.target_path,
                            co.published_r2_key, co.created_by, co.created_at, co.updated_at,
                            co.submitted_at, co.rejection_reason, co.cohort_id, co.semester_id,
                            1 AS __present
                       FROM content_objects co${page.whereSql}
                      ORDER BY co.updated_at DESC LIMIT ? OFFSET ?)
       SELECT page.*, total.n AS __total
         FROM total LEFT JOIN page ON 1 = 1
        ORDER BY page.updated_at DESC`,
    )
    .bind(...page.params, ...page.params, page.limit, page.offset)
    .all<Record<string, unknown>>();
  const { rows, counts } = splitCountedPage(results, ["__total"]);
  return { rows, total: Number(counts.__total ?? 0) };
}

/**
 * The MCP instance overview's counts in one statement (was the
 * by-status and by-type groupings, plus the user count for an admin
 * token, as parallel reads). The user count only rides the statement
 * when `includeUsers` — a non-admin token's statement never reads
 * the users table, exactly as before.
 */
export async function readInstanceOverviewCounts(
  db: D1Database,
  opts: { includeUsers: boolean; where?: string; params?: unknown[] },
): Promise<{
  counts: Record<string, number>;
  types: Record<string, number>;
  users: number | null;
}> {
  const usersPart = opts.includeUsers
    ? `\n       UNION ALL SELECT 'users' AS kind, NULL AS k, COUNT(*) AS n FROM users`
    : "";
  // `where` is the caller's content-slice predicate (an " AND (...)"
  // clause over cohort_id/semester_id/created_by, built by the MCP
  // shelf rule); absent means instance-wide, as an admin token reads.
  // The clause rides both content groupings, so its params bind twice;
  // the user count stays unscoped and admin-only.
  const where = opts.where ?? "";
  const params = opts.params ?? [];
  const { results } = await db
    .prepare(
      `SELECT 'status' AS kind, status AS k, COUNT(*) AS n FROM content_objects WHERE 1 = 1${where} GROUP BY status
       UNION ALL SELECT 'type' AS kind, content_type AS k, COUNT(*) AS n FROM content_objects WHERE 1 = 1${where} GROUP BY content_type${usersPart}`,
    )
    .bind(...params, ...params)
    .all<{ kind: string; k: string | null; n: number }>();
  const counts: Record<string, number> = {};
  const types: Record<string, number> = {};
  let users: number | null = null;
  for (const row of results ?? []) {
    if (row.kind === "status") counts[row.k as string] = row.n;
    else if (row.kind === "type") types[row.k as string] = row.n;
    else if (row.kind === "users") users = row.n;
  }
  return { counts, types, users };
}

/**
 * The MCP ticket page with its per-status counts in one statement
 * (was the page plus a GROUP BY in parallel). The counts are
 * instance-wide over live tickets, exactly as the separate grouping
 * answered, and ride as marker rows after the page; a status with
 * no live tickets is simply absent, and an empty page still answers
 * the counts.
 */
export async function readMcpTicketPage(
  db: D1Database,
  page: { where: string; params: unknown[]; limit: number; countsClause?: string; countsParams?: unknown[] },
): Promise<{ rows: Array<Record<string, unknown>>; countsByStatus: Record<string, number> }> {
  const { results } = await db
    .prepare(
      `SELECT * FROM (
         SELECT * FROM (
           SELECT id, status, version, category, source, user_id, username, subject, message,
                  created_at, updated_at, 1 AS __present, NULL AS __count_status, NULL AS __count_n
             FROM support_tickets t WHERE ${page.where} ORDER BY t.updated_at DESC LIMIT ?
         )
         UNION ALL
         SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
                NULL, t.status, COUNT(*)
           FROM support_tickets t WHERE t.deleted_at IS NULL${page.countsClause ?? ""} GROUP BY t.status
       ) ORDER BY (__present IS NULL), updated_at DESC`,
    )
    .bind(...page.params, page.limit, ...(page.countsParams ?? []))
    .all<Record<string, unknown>>();
  const rows: Array<Record<string, unknown>> = [];
  const countsByStatus: Record<string, number> = {};
  for (const row of results ?? []) {
    if (row.__present !== null && row.__present !== undefined) {
      const { __present, __count_status, __count_n, ...rest } = row;
      rows.push(rest);
    } else if (row.__count_n !== null && row.__count_n !== undefined) {
      countsByStatus[row.__count_status as string] = row.__count_n as number;
    }
  }
  return { rows, countsByStatus };
}

/* ── Efficiency round 122 folds ──
 *
 * Five more admin reads paid two statements where one carries the
 * answer: the MCP user page and its total, the MCP user detail's
 * session count and content (through `readAdminUserSessionsAndContent`
 * above, which the panel already used), the analytics overview's
 * range and all-time daily rollups, the AI-adoption key/model
 * counts, and the question-choice totals with today's count. Same payloads, ordering,
 * filters and empty-page totals throughout; the count/marker columns
 * are stripped before rows reach the callers.
 */

/**
 * The MCP user page with its filtered total in one statement (was the
 * page plus a COUNT in parallel). `columns` and `orderBy` are the
 * caller's own fixed lists, `whereSql` its predicate over `users`
 * (the cohort predicate names `users.id`, so the table keeps its
 * name, unaliased, in both halves). A pre-membership database still
 * fails naming `user_cohorts`, so the caller's legacy retry is
 * unchanged, and an empty page past the end answers the honest total.
 */
export async function readMcpUserPage(
  db: D1Database,
  page: { columns: string; whereSql: string; params: unknown[]; orderBy: string; limit: number; offset: number },
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const { results } = await db
    .prepare(
      `WITH total AS (SELECT COUNT(*) AS n FROM users${page.whereSql}),
            page AS (SELECT ${page.columns}, 1 AS __present
                       FROM users${page.whereSql}
                      ORDER BY ${page.orderBy} LIMIT ? OFFSET ?)
       SELECT page.*, total.n AS __total
         FROM total LEFT JOIN page ON 1 = 1
        ORDER BY page.${page.orderBy}`,
    )
    .bind(...page.params, ...page.params, page.limit, page.offset)
    .all<Record<string, unknown>>();
  const { rows, counts } = splitCountedPage(results, ["__total"]);
  return { rows, total: Number(counts.__total ?? 0) };
}

/* ── Efficiency round 128 fold ──
 *
 * The panel's user page was the leftover two-statement shape: the
 * page and its COUNT in parallel, where the MCP page above folded
 * in round 122. One statement now carries both.
 */

/**
 * The admin panel's user page with its filtered total in one
 * statement (was the page plus a COUNT in parallel). `where` and
 * `orderBy` are `buildAdminUsersListQuery`'s own output — the WHERE
 * over `users` (the cohort and role predicates name `users.id`, so
 * the table keeps its name, unaliased, in both halves) and its
 * allowlisted sort, re-applied to the joined page so the outer
 * order is the page's order. The page carries `users.*` plus the
 * `_scopes` subquery: a content admin is a scope row, and the panel
 * must not list them as a student. An empty page past the end still
 * answers the honest total.
 *
 * Fallbacks, as the two reads answered them: a pre-migration
 * database with no `user_scopes` retries the folded read without
 * `_scopes`, page and total together — unless the WHERE itself
 * names `user_scopes` (a role filter), which then propagates, as
 * the count's failure did before. A database with no `user_cohorts`
 * still fails naming it, so the caller's legacy-column retry is
 * unchanged.
 */
export async function readAdminUserPage(
  db: D1Database,
  page: { where: string; binds: unknown[]; orderBy: string; limit: number; offset: number },
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const run = async (withScopes: boolean) => {
    const scopes = withScopes
      ? ", (SELECT group_concat(scope) FROM user_scopes us2 WHERE us2.user_id = users.id) AS _scopes"
      : "";
    const { results } = await db
      .prepare(
        `WITH total AS (SELECT COUNT(*) AS n FROM users ${page.where}),
              page AS (SELECT users.*${scopes}, 1 AS __present
                         FROM users ${page.where}
                        ORDER BY ${page.orderBy} LIMIT ? OFFSET ?)
         SELECT page.*, total.n AS __total
           FROM total LEFT JOIN page ON 1 = 1
          ORDER BY page.${page.orderBy}`,
      )
      .bind(...page.binds, ...page.binds, page.limit, page.offset)
      .all<Record<string, unknown>>();
    const { rows, counts } = splitCountedPage(results, ["__total"]);
    return { rows, total: Number(counts.__total ?? 0) };
  };
  return run(true).catch((error) => {
    if (!isMissingScopeTable(error)) throw error;
    return run(false);
  });
}

/**
 * The analytics overview's daily rollups in one scan (was the range
 * rollup plus the all-time total in parallel, both over
 * `analytics_daily` before today, so the range rows were read
 * twice). The per-type sums keep the range window as a CASE over
 * the one scan; `ping` stays excluded and today stays out, exactly
 * as the two reads answered. A missing table fails the one
 * statement and the caller's zero fallback answers for both halves,
 * as the two catches answered. Days are ISO date strings.
 */
export async function readAdminAnalyticsDailyRollup(
  db: D1Database,
  days: { sinceDay: string; todayDay: string },
): Promise<AnalyticsDailyRollup> {
  const row = await db
    .prepare(analyticsDailyRollupSql(true))
    .bind(...analyticsDailyRollupBinds(true, days))
    .first<Record<string, number>>();
  return mapAnalyticsDailyRollup(row);
}

/**
 * The AI-adoption panel's key presence and model mix in one statement
 * (was the totals plus the grouped model counts in parallel, in both
 * the AE and D1 usage branches). The keys row rides first and the
 * model rows follow by user count, capped at the same top 10; a
 * key-holder with no model still groups under a null model, and an
 * empty users table answers zeroes and no models.
 */
export async function readAdminAiKeyStats(
  db: D1Database,
): Promise<{ totalUsers: number; usersWithKey: number; models: Array<{ model: string | null; users: number }> }> {
  const { results } = await db
    .prepare(
      `SELECT kind, model, n, total, with_key FROM (
         SELECT 'keys' AS kind, NULL AS model, NULL AS n,
                COUNT(*) AS total,
                SUM(CASE WHEN gemini_api_key IS NOT NULL THEN 1 ELSE 0 END) AS with_key
           FROM users
         UNION ALL
         SELECT 'model', gemini_model, COUNT(*), NULL, NULL
           FROM users WHERE gemini_api_key IS NOT NULL
          GROUP BY gemini_model
       ) ORDER BY (kind = 'model'), n DESC LIMIT 11`,
    )
    .all<{ kind: string; model: string | null; n: number | null; total: number | null; with_key: number | null }>();
  let totalUsers = 0;
  let usersWithKey = 0;
  const models: Array<{ model: string | null; users: number }> = [];
  for (const row of results ?? []) {
    if (row.kind === "keys") {
      totalUsers = Number(row.total) || 0;
      usersWithKey = Number(row.with_key) || 0;
    } else {
      models.push({ model: row.model ?? null, users: Number(row.n) || 0 });
    }
  }
  return { totalUsers, usersWithKey, models };
}

/**
 * The question-choice totals with today's count in one statement
 * (was the all-time aggregate plus a today COUNT in parallel, both
 * over the same telemetry table). `updated_at` is in the table's
 * original schema on both bindings, so a missing table fails the one
 * statement and the caller's zero fallback answers for both halves,
 * exactly as the two catches answered.
 */
export async function readQuestionChoiceStatsTotals(
  db: D1Database,
  startOfToday: number,
): Promise<{ total: number; total_responses: number; today: number }> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS total, SUM(count) AS total_responses,
              SUM(CASE WHEN updated_at >= ? THEN 1 ELSE 0 END) AS today
         FROM question_choice_stats`,
    )
    .bind(startOfToday)
    .first<{ total: number; total_responses: number; today: number }>();
  return {
    total: Number(row?.total) || 0,
    total_responses: Number(row?.total_responses) || 0,
    today: Number(row?.today) || 0,
  };
}

export interface CloudflareLimitsCore {
  content: { total: number; published: number; drafts: number };
  audit: { total: number; today: number };
  users: { total: number };
  sessions: { total: number; today: number; active: number };
  tickets: { total: number; open: number };
  webhooks: { total: number };
  identities: { total: number };
  resets: { total: number };
  verifies: { total: number };
}

/**
 * The cloudflare-limits panel's nine core counts in one statement
 * (was nine parallel COUNTs behind the 60s edge cache, on a panel
 * the admin dashboard polls). Each table still scans once, as its
 * own CTE built from the same aggregate SQL the separate reads
 * used, so the rows read do not move — only the statements do
 * (nine to one). A database missing one of the tables (an older
 * instance without webhooks, say) falls back to the nine separate
 * reads, each degrading to zero on its own exactly as before, so
 * the counts that can answer still stand.
 */
export async function readCloudflareLimitsCore(
  db: D1Database,
  startOfToday: number,
  t: number,
): Promise<CloudflareLimitsCore> {
  try {
    const row = await db
      .prepare(
        `WITH content AS (
           SELECT COUNT(*) AS total,
                  SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END) AS published,
                  SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) AS drafts
             FROM content_objects),
         audit AS (
           SELECT COUNT(*) AS total,
                  SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS today
             FROM admin_audit),
         people AS (SELECT COUNT(*) AS total FROM users),
         sess AS (
           SELECT COUNT(*) AS total,
                  SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS today,
                  SUM(CASE WHEN revoked_at IS NULL AND expires_at > ? THEN 1 ELSE 0 END) AS active
             FROM sessions),
         tickets AS (
           SELECT COUNT(*) AS total,
                  SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open
             FROM support_tickets),
         hooks AS (SELECT COUNT(*) AS total FROM webhooks),
         identities AS (SELECT COUNT(*) AS total FROM auth_identities),
         resets AS (SELECT COUNT(*) AS total FROM password_reset_tokens),
         verifies AS (SELECT COUNT(*) AS total FROM email_verify_tokens)
         SELECT content.total AS content_total, content.published, content.drafts,
                audit.total AS audit_total, audit.today AS audit_today,
                people.total AS users_total,
                sess.total AS sessions_total, sess.today AS sessions_today,
                sess.active AS sessions_active,
                tickets.total AS tickets_total, tickets.open AS tickets_open,
                hooks.total AS webhooks_total,
                identities.total AS identities_total,
                resets.total AS resets_total,
                verifies.total AS verifies_total
           FROM content, audit, people, sess, tickets, hooks, identities, resets, verifies`,
      )
      .bind(startOfToday, startOfToday, t)
      .first<Record<string, number | null>>();
    const n = (v: number | null | undefined) => Number(v) || 0;
    return {
      content: { total: n(row?.content_total), published: n(row?.published), drafts: n(row?.drafts) },
      audit: { total: n(row?.audit_total), today: n(row?.audit_today) },
      users: { total: n(row?.users_total) },
      sessions: { total: n(row?.sessions_total), today: n(row?.sessions_today), active: n(row?.sessions_active) },
      tickets: { total: n(row?.tickets_total), open: n(row?.tickets_open) },
      webhooks: { total: n(row?.webhooks_total) },
      identities: { total: n(row?.identities_total) },
      resets: { total: n(row?.resets_total) },
      verifies: { total: n(row?.verifies_total) },
    };
  } catch {
    const [content, audit, users, sessions, tickets, webhooks, identities, resets, verifies] =
      await Promise.all([
        db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END) AS published, SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) AS drafts FROM content_objects").first<{ total: number; published: number; drafts: number }>().catch(() => ({ total: 0, published: 0, drafts: 0 })),
        db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS today FROM admin_audit").bind(startOfToday).first<{ total: number; today: number }>().catch(() => ({ total: 0, today: 0 })),
        db.prepare("SELECT COUNT(*) AS total FROM users").first<{ total: number }>().catch(() => ({ total: 0 })),
        db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS today, SUM(CASE WHEN revoked_at IS NULL AND expires_at > ? THEN 1 ELSE 0 END) AS active FROM sessions").bind(startOfToday, t).first<{ total: number; today: number; active: number }>().catch(() => ({ total: 0, today: 0, active: 0 })),
        db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open FROM support_tickets").first<{ total: number; open: number }>().catch(() => ({ total: 0, open: 0 })),
        db.prepare("SELECT COUNT(*) AS total FROM webhooks").first<{ total: number }>().catch(() => ({ total: 0 })),
        db.prepare("SELECT COUNT(*) AS total FROM auth_identities").first<{ total: number }>().catch(() => ({ total: 0 })),
        db.prepare("SELECT COUNT(*) AS total FROM password_reset_tokens").first<{ total: number }>().catch(() => ({ total: 0 })),
        db.prepare("SELECT COUNT(*) AS total FROM email_verify_tokens").first<{ total: number }>().catch(() => ({ total: 0 })),
      ]);
    const n = (v: number | null | undefined) => Number(v) || 0;
    return {
      content: { total: n(content?.total), published: n(content?.published), drafts: n(content?.drafts) },
      audit: { total: n(audit?.total), today: n(audit?.today) },
      users: { total: n(users?.total) },
      sessions: { total: n(sessions?.total), today: n(sessions?.today), active: n(sessions?.active) },
      tickets: { total: n(tickets?.total), open: n(tickets?.open) },
      webhooks: { total: n(webhooks?.total) },
      identities: { total: n(identities?.total) },
      resets: { total: n(resets?.total) },
      verifies: { total: n(verifies?.total) },
    };
  }
}

/**
 * The cloudflare-limits panel's telemetry counters in one statement
 * (was the analytics_daily rollup plus today's ingest counter in
 * parallel). The rollup aggregate always answers one row, so
 * today's counter rides a LEFT JOIN and a day with no counter row
 * still reads zero. Either table missing falls back to the two
 * separate reads, each degrading to zero on its own as before.
 * Days are ISO date strings.
 */
export async function readCloudflareLimitsTelemetry(
  db: D1Database,
  days: { monthStartDay: string; last30Day: string; todayDay: string },
): Promise<{ month_to_date: number; last30: number; today: number }> {
  const rollupSql = `SELECT
          COALESCE(SUM(CASE WHEN day >= ? THEN events ELSE 0 END), 0) AS month_to_date,
          COALESCE(SUM(CASE WHEN day >= ? THEN events ELSE 0 END), 0) AS last30
        FROM analytics_daily WHERE day < ?`;
  try {
    const row = await db
      .prepare(
        `WITH rollup AS (${rollupSql}),
              today AS (SELECT n FROM daily_counters WHERE name = 'analytics' AND day = ?)
         SELECT rollup.month_to_date, rollup.last30, today.n AS today
           FROM rollup LEFT JOIN today ON 1 = 1`,
      )
      .bind(days.monthStartDay, days.last30Day, days.todayDay, days.todayDay)
      .first<{ month_to_date: number; last30: number; today: number | null }>();
    return {
      month_to_date: Number(row?.month_to_date) || 0,
      last30: Number(row?.last30) || 0,
      today: Number(row?.today) || 0,
    };
  } catch {
    const [rollup, today] = await Promise.all([
      db.prepare(rollupSql)
        .bind(days.monthStartDay, days.last30Day, days.todayDay)
        .first<{ month_to_date: number; last30: number }>()
        .catch(() => ({ month_to_date: 0, last30: 0 })),
      db.prepare("SELECT n FROM daily_counters WHERE name = 'analytics' AND day = ?")
        .bind(days.todayDay).first<{ n: number }>().catch(() => ({ n: 0 })),
    ]);
    return {
      month_to_date: Number(rollup?.month_to_date) || 0,
      last30: Number(rollup?.last30) || 0,
      today: Number(today?.n) || 0,
    };
  }
}

/**
 * The AI-adoption panel's telemetry half in one statement (was the
 * proxy usage, the closed-day session sum and today's live distinct
 * sessions as three parallel reads). Each aggregate still scans
 * once, as its own CTE. A missing analytics_day_stats (pre-bootstrap
 * isolate) falls back to the three separate reads, where only the
 * session sum degrades to zero and a usage/today failure still
 * throws, exactly as the separate reads behaved.
 */
export async function readAdminAiTelemetry(
  db: D1Database,
  opts: { since: number; sinceDay: string; todayDay: string; todayStart: number },
): Promise<{ calls: number; sessions: number; closedDaySessions: number; todaySessions: number }> {
  const usageSql = `SELECT COUNT(*) AS calls, COUNT(DISTINCT session_id) AS sessions
         FROM analytics_events
         WHERE event_type = 'api_call' AND metric_name = 'POST /v1/account/gemini/proxy' AND created_at >= ?`;
  const closedSql = "SELECT COALESCE(SUM(sessions), 0) AS n FROM analytics_day_stats WHERE day >= ? AND day < ?";
  const todaySql = "SELECT COUNT(DISTINCT session_id) AS n FROM analytics_events WHERE created_at >= ?";
  try {
    const row = await db
      .prepare(
        `WITH usage AS (${usageSql}),
              closed AS (${closedSql}),
              today AS (${todaySql})
         SELECT usage.calls, usage.sessions,
                closed.n AS closed_sessions, today.n AS today_sessions
           FROM usage, closed, today`,
      )
      .bind(opts.since, opts.sinceDay, opts.todayDay, opts.todayStart)
      .first<{ calls: number; sessions: number; closed_sessions: number; today_sessions: number }>();
    return {
      calls: Number(row?.calls) || 0,
      sessions: Number(row?.sessions) || 0,
      closedDaySessions: Number(row?.closed_sessions) || 0,
      todaySessions: Number(row?.today_sessions) || 0,
    };
  } catch {
    const [usage, closed, today] = await Promise.all([
      db.prepare(usageSql).bind(opts.since).first<{ calls: number; sessions: number }>(),
      db.prepare(closedSql).bind(opts.sinceDay, opts.todayDay).first<{ n: number }>().catch(() => ({ n: 0 })),
      db.prepare(todaySql).bind(opts.todayStart).first<{ n: number }>(),
    ]);
    return {
      calls: Number(usage?.calls) || 0,
      sessions: Number(usage?.sessions) || 0,
      closedDaySessions: Number(closed?.n) || 0,
      todaySessions: Number(today?.n) || 0,
    };
  }
}

/* ── Efficiency round 125 folds ──
 *
 * Three admin analytics panels paid one statement per answer where
 * one statement carries them all: the overview's rollup, closed-day
 * sessions and live edge (three statements, in the HTTP panel and
 * both MCP/assistant bindings), the timeseries' bucket scan and
 * presence count (two), and the web-vitals panel's narrow and
 * CLS-detail samples (two). Each table still scans once per half
 * it scanned before — only the statements drop. Same answers,
 * caps, ordering and fallbacks throughout; counts pinned at the
 * D1 boundary in efficiency-125.test.ts.
 */

export interface AnalyticsDailyRollup {
  total_events: number;
  page_views: number;
  js_errors: number;
  web_vitals: number;
  api_calls: number;
  route_changes: number;
  all_time: number;
}

/** The overview rollup in its two shapes. All-time (the HTTP panel)
 *  scans every closed day so `all_time` can ride the same pass, the
 *  range totals as CASEs over it (efficiency 122). Range-only (the
 *  MCP bindings, which never read `all_time`) keeps its narrower
 *  window, so folding the overview does not widen its scan;
 *  `all_time` then simply repeats the range total. `ping` and
 *  today stay out of both, as the separate reads answered. */
function analyticsDailyRollupSql(allTime: boolean): string {
  return allTime
    ? `SELECT
         COALESCE(SUM(CASE WHEN day >= ? THEN events ELSE 0 END), 0) AS total_events,
         COALESCE(SUM(CASE WHEN day >= ? AND event_type = 'page_view' THEN events ELSE 0 END), 0) AS page_views,
         COALESCE(SUM(CASE WHEN day >= ? AND event_type = 'js_error' THEN events ELSE 0 END), 0) AS js_errors,
         COALESCE(SUM(CASE WHEN day >= ? AND event_type = 'web_vital' THEN events ELSE 0 END), 0) AS web_vitals,
         COALESCE(SUM(CASE WHEN day >= ? AND event_type = 'api_call' THEN events ELSE 0 END), 0) AS api_calls,
         COALESCE(SUM(CASE WHEN day >= ? AND event_type = 'route_change' THEN events ELSE 0 END), 0) AS route_changes,
         COALESCE(SUM(events), 0) AS all_time
       FROM analytics_daily WHERE day < ? AND event_type != 'ping'`
    : `SELECT
         COALESCE(SUM(events), 0) AS total_events,
         COALESCE(SUM(CASE WHEN event_type = 'page_view' THEN events ELSE 0 END), 0) AS page_views,
         COALESCE(SUM(CASE WHEN event_type = 'js_error' THEN events ELSE 0 END), 0) AS js_errors,
         COALESCE(SUM(CASE WHEN event_type = 'web_vital' THEN events ELSE 0 END), 0) AS web_vitals,
         COALESCE(SUM(CASE WHEN event_type = 'api_call' THEN events ELSE 0 END), 0) AS api_calls,
         COALESCE(SUM(CASE WHEN event_type = 'route_change' THEN events ELSE 0 END), 0) AS route_changes,
         COALESCE(SUM(events), 0) AS all_time
       FROM analytics_daily WHERE day >= ? AND day < ? AND event_type != 'ping'`;
}

function analyticsDailyRollupBinds(
  allTime: boolean,
  days: { sinceDay: string; todayDay: string },
): string[] {
  return allTime
    ? [days.sinceDay, days.sinceDay, days.sinceDay, days.sinceDay, days.sinceDay, days.sinceDay, days.todayDay]
    : [days.sinceDay, days.todayDay];
}

function mapAnalyticsDailyRollup(
  row: Record<string, number | null> | null | undefined,
): AnalyticsDailyRollup {
  const n = (v: number | null | undefined) => Number(v) || 0;
  return {
    total_events: n(row?.total_events),
    page_views: n(row?.page_views),
    js_errors: n(row?.js_errors),
    web_vitals: n(row?.web_vitals),
    api_calls: n(row?.api_calls),
    route_changes: n(row?.route_changes),
    all_time: n(row?.all_time),
  };
}

export interface AnalyticsLiveRow {
  total_events: number; total_sessions: number; page_views: number;
  js_errors: number; web_vitals: number; api_calls: number;
  route_changes: number; last_event_at: number | null;
  events_24h: number; sessions_24h: number; js_errors_24h: number;
  today_events: number;
}

/** Every live-edge aggregate the overview needs, from ONE scan of
 *  the widest window with conditional aggregates for the narrower
 *  ones. Semantics are the three old queries exactly: `liveStart`
 *  bounds the range tail (max(range start, today)), `since24h` the
 *  trailing day, `todayStart` the all-time tail. Ping rows count
 *  toward distinct sessions but never toward volumes. */
const ANALYTICS_LIVE_SQL = `SELECT
       COALESCE(SUM(CASE WHEN created_at >= ? AND event_type != 'ping' THEN 1 ELSE 0 END), 0) AS total_events,
       COUNT(DISTINCT CASE WHEN created_at >= ? THEN session_id END) AS total_sessions,
       COALESCE(SUM(CASE WHEN created_at >= ? AND event_type = 'page_view' THEN 1 ELSE 0 END), 0) AS page_views,
       COALESCE(SUM(CASE WHEN created_at >= ? AND event_type = 'js_error' THEN 1 ELSE 0 END), 0) AS js_errors,
       COALESCE(SUM(CASE WHEN created_at >= ? AND event_type = 'web_vital' THEN 1 ELSE 0 END), 0) AS web_vitals,
       COALESCE(SUM(CASE WHEN created_at >= ? AND event_type = 'api_call' THEN 1 ELSE 0 END), 0) AS api_calls,
       COALESCE(SUM(CASE WHEN created_at >= ? AND event_type = 'route_change' THEN 1 ELSE 0 END), 0) AS route_changes,
       MAX(CASE WHEN created_at >= ? THEN created_at END) AS last_event_at,
       COALESCE(SUM(CASE WHEN created_at >= ? AND event_type != 'ping' THEN 1 ELSE 0 END), 0) AS events_24h,
       COUNT(DISTINCT CASE WHEN created_at >= ? THEN session_id END) AS sessions_24h,
       COALESCE(SUM(CASE WHEN created_at >= ? AND event_type = 'js_error' THEN 1 ELSE 0 END), 0) AS js_errors_24h,
       COALESCE(SUM(CASE WHEN created_at >= ? AND event_type != 'ping' THEN 1 ELSE 0 END), 0) AS today_events
     FROM analytics_events WHERE created_at >= ?`;

function analyticsLiveBinds(liveStart: number, since24h: number, todayStart: number): number[] {
  return [
    liveStart, liveStart, liveStart, liveStart, liveStart, liveStart, liveStart, liveStart,
    since24h, since24h, since24h, todayStart, Math.min(liveStart, since24h, todayStart),
  ];
}

function mapAnalyticsLiveRow(
  row: Record<string, number | null> | null | undefined,
): AnalyticsLiveRow {
  const n = (v: number | null | undefined) => Number(v) || 0;
  return {
    total_events: n(row?.total_events), total_sessions: n(row?.total_sessions),
    page_views: n(row?.page_views), js_errors: n(row?.js_errors),
    web_vitals: n(row?.web_vitals), api_calls: n(row?.api_calls),
    route_changes: n(row?.route_changes),
    last_event_at: row?.last_event_at ?? null,
    events_24h: n(row?.events_24h), sessions_24h: n(row?.sessions_24h),
    js_errors_24h: n(row?.js_errors_24h), today_events: n(row?.today_events),
  };
}

export async function readAnalyticsLiveRow(
  db: D1Database,
  liveStart: number,
  since24h: number,
  todayStart: number,
): Promise<AnalyticsLiveRow> {
  const row = await db.prepare(ANALYTICS_LIVE_SQL)
    .bind(...analyticsLiveBinds(liveStart, since24h, todayStart))
    .first<Record<string, number | null>>();
  return mapAnalyticsLiveRow(row);
}

/**
 * The analytics overview's whole telemetry half in one statement
 * (was the daily rollup, the closed-day session sum and the live
 * edge as three parallel reads, in the HTTP panel and both
 * MCP/assistant bindings). Each aggregate still scans once, as its
 * own CTE. A missing rollup or day-stats table falls back to the
 * three separate reads, where the rollup answers null and the
 * closed sessions zero — exactly their old catches — while a
 * live-edge failure still throws.
 */
export async function readAnalyticsOverviewTelemetry(
  db: D1Database,
  opts: {
    sinceDay: string; todayDay: string;
    liveStart: number; since24h: number; todayStart: number;
    allTime: boolean;
  },
): Promise<{
  rollup: AnalyticsDailyRollup | null;
  closedSessions: number;
  live: AnalyticsLiveRow;
}> {
  const rollupSql = analyticsDailyRollupSql(opts.allTime);
  const rollupBinds = analyticsDailyRollupBinds(opts.allTime, opts);
  const closedSql = "SELECT COALESCE(SUM(sessions), 0) AS n FROM analytics_day_stats WHERE day >= ? AND day < ?";
  const liveBinds = analyticsLiveBinds(opts.liveStart, opts.since24h, opts.todayStart);
  try {
    const row = await db
      .prepare(
        `WITH rollup AS (${rollupSql}),
              closed AS (${closedSql}),
              live AS (${ANALYTICS_LIVE_SQL})
         SELECT rollup.total_events AS rollup_total_events,
                rollup.page_views AS rollup_page_views,
                rollup.js_errors AS rollup_js_errors,
                rollup.web_vitals AS rollup_web_vitals,
                rollup.api_calls AS rollup_api_calls,
                rollup.route_changes AS rollup_route_changes,
                rollup.all_time AS rollup_all_time,
                closed.n AS closed_sessions,
                live.total_events AS live_total_events,
                live.total_sessions AS live_total_sessions,
                live.page_views AS live_page_views,
                live.js_errors AS live_js_errors,
                live.web_vitals AS live_web_vitals,
                live.api_calls AS live_api_calls,
                live.route_changes AS live_route_changes,
                live.last_event_at AS live_last_event_at,
                live.events_24h AS live_events_24h,
                live.sessions_24h AS live_sessions_24h,
                live.js_errors_24h AS live_js_errors_24h,
                live.today_events AS live_today_events
           FROM rollup, closed, live`,
      )
      .bind(...rollupBinds, opts.sinceDay, opts.todayDay, ...liveBinds)
      .first<Record<string, number | null>>();
    const pick = (prefix: string, keys: string[]) =>
      Object.fromEntries(keys.map((k) => [k, row?.[`${prefix}_${k}`] ?? null]));
    return {
      rollup: mapAnalyticsDailyRollup(pick("rollup", [
        "total_events", "page_views", "js_errors", "web_vitals",
        "api_calls", "route_changes", "all_time",
      ])),
      closedSessions: Number(row?.closed_sessions) || 0,
      live: mapAnalyticsLiveRow(pick("live", [
        "total_events", "total_sessions", "page_views", "js_errors",
        "web_vitals", "api_calls", "route_changes", "last_event_at",
        "events_24h", "sessions_24h", "js_errors_24h", "today_events",
      ])),
    };
  } catch {
    const [rollup, closed, live] = await Promise.all([
      db.prepare(rollupSql).bind(...rollupBinds)
        .first<Record<string, number | null>>().catch(() => null),
      db.prepare(closedSql).bind(opts.sinceDay, opts.todayDay)
        .first<{ n: number }>().catch(() => ({ n: 0 })),
      readAnalyticsLiveRow(db, opts.liveStart, opts.since24h, opts.todayStart),
    ]);
    return {
      rollup: rollup ? mapAnalyticsDailyRollup(rollup) : null,
      closedSessions: Number(closed?.n) || 0,
      live,
    };
  }
}

/**
 * The timeseries panel's bucket scan with the presence count in
 * one statement (was the grouped scan plus the visitors-now count
 * in parallel). The count rides every bucket row and the LEFT JOIN
 * keeps it standing on an empty range, where the separate count
 * still answered. Either table missing fails the one statement,
 * as the parallel reads rejected.
 */
export async function readAnalyticsTimeseries(
  db: D1Database,
  opts: { bucketMs: number; since: number; presenceSince: number },
): Promise<{
  rows: Array<{ bucket: number; event_type: string; count: number; visitors: number }>;
  visitorsNow: number;
}> {
  const { results } = await db
    .prepare(
      `WITH buckets AS (
         SELECT
           (created_at / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket,
           event_type,
           COUNT(*) AS count,
           COUNT(DISTINCT session_id) AS visitors
         FROM analytics_events
         WHERE created_at >= ?
         GROUP BY bucket, event_type
       ),
       presence AS (
         SELECT COUNT(*) AS n FROM analytics_presence WHERE last_seen >= ?
       )
       SELECT buckets.bucket, buckets.event_type, buckets.count,
              buckets.visitors, presence.n AS visitors_now
         FROM presence LEFT JOIN buckets ON 1 = 1
        ORDER BY buckets.bucket ASC`,
    )
    .bind(opts.bucketMs, opts.bucketMs, opts.since, opts.presenceSince)
    .all<{
      bucket: number | null; event_type: string | null;
      count: number | null; visitors: number | null; visitors_now: number;
    }>();
  const rows = (results ?? [])
    .filter((r) => r.bucket !== null && r.bucket !== undefined)
    .map((r) => ({
      bucket: Number(r.bucket), event_type: String(r.event_type),
      count: Number(r.count), visitors: Number(r.visitors),
    }));
  return { rows, visitorsNow: Number(results?.[0]?.visitors_now) || 0 };
}

/**
 * The web-vitals panel's two samples in one statement (was the
 * narrow percentile sample plus the CLS-only detail sample in
 * parallel, both over analytics_events). Each half keeps its own
 * newest-10,000 cap as its own subquery, and the narrow half
 * still never selects the (up to 512-byte) `detail` column — it
 * rides as NULL so only CLS rows pay for it, exactly as the two
 * reads answered. A missing table fails the one statement, as
 * the parallel reads rejected.
 */
export async function readAnalyticsWebVitals(
  db: D1Database,
  since: number,
): Promise<{
  all: Array<{ metric_name: string | null; value: number | null }>;
  cls: Array<{
    metric_name: string | null; value: number | null;
    path: string | null; detail: string | null;
  }>;
}> {
  const { results } = await db
    .prepare(
      `SELECT kind, metric_name, value, path, detail FROM (
         SELECT 'all' AS kind, metric_name, value,
                NULL AS path, NULL AS detail, created_at
           FROM (SELECT metric_name, value, created_at FROM analytics_events
                  WHERE event_type = 'web_vital' AND value IS NOT NULL AND created_at >= ?
                  ORDER BY created_at DESC LIMIT 10000)
         UNION ALL
         SELECT 'cls', metric_name, value, path, detail, created_at
           FROM (SELECT metric_name, value, path, detail, created_at FROM analytics_events
                  WHERE event_type = 'web_vital' AND metric_name = 'CLS' AND value IS NOT NULL AND created_at >= ?
                  ORDER BY created_at DESC LIMIT 10000)
       ) ORDER BY kind ASC, created_at DESC`,
    )
    .bind(since, since)
    .all<{
      kind: string; metric_name: string | null; value: number | null;
      path: string | null; detail: string | null;
    }>();
  const all: Array<{ metric_name: string | null; value: number | null }> = [];
  const cls: Array<{
    metric_name: string | null; value: number | null;
    path: string | null; detail: string | null;
  }> = [];
  for (const row of results ?? []) {
    if (row.kind === "cls") {
      cls.push({
        metric_name: row.metric_name, value: row.value,
        path: row.path, detail: row.detail,
      });
    } else {
      all.push({ metric_name: row.metric_name, value: row.value });
    }
  }
  return { all, cls };
}
