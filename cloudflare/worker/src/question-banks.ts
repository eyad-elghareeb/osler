/**
 * The D1 question-bank registry.
 *
 * A bank is a table (or a small set of tables) inside a database this Worker
 * already has a binding for. This module owns the registry rows and the rules
 * around them; it does not touch question content yet.
 *
 * Two rules carry the safety of the whole feature:
 *
 * 1. **A binding is not something a row can create.** Cloudflare needs a
 *    binding declared in configuration and deployed before a Worker can reach a
 *    database. A row naming a binding this Worker does not have is refused with
 *    a 400 that says which bindings exist - never a fallback to the core
 *    database, because a silent fallback would write one bank's questions into
 *    another bank's tables.
 * 2. **A table name is not free text.** It comes from an admin, and it reaches
 *    SQL, so it is validated against a strict pattern on write and only ever
 *    resolved server-side from the stored row. Nothing in a request supplies a
 *    table name at read time.
 */

import { planBackfill, planSummary, fingerprintQuestion, validateQuestion, type ExistingQuestion, type SourceQuestion } from "./question-bank-backfill";
import { normalizeCohort } from "./tenant";
import { normalizeSemesterId } from "./cohort-context";
import { rateLimitUser } from "./rate-limit";
import { coalesce } from "./caching";
import { planLimits } from "./plan-limits";
import { bumpDailyCounter, dailyWriteCountOk } from "./shared/daily";
import { pathUnder } from "./shared/path";
import { escapeLike } from "./backfill-scope";
import { bodyFallback } from "./http";
import { parseIntParam, parseOptionalEnum } from "./core";
import { EMPTY_BILLING, normalizePackId, readEntitlementsForUser, resolveAccess, type BillingSettings } from "./entitlements";
import { pairClause, type ScopePair } from "./staff-scope";

export interface QuestionBankRow {
  id: string;
  slug: string;
  name: string;
  db_binding: string;
  table_name: string;
  media_prefix: string | null;
  status: string;
  created_at: number;
  updated_at: number;
  created_by: string | null;
  /** The cohort the bank belongs to. Every row written before cohorts existed
   *  is 'default', which is the cohort the bare host resolves to. */
  cohort_id: string;
  /** The pack whose entitlement unlocks this bank, or null for a bank open
   *  to its whole cohort. Set by an admin; see migration 0050. */
  paid_pack_id: string | null;
  /** The semester inside the cohort this bank belongs to, or null for a
   *  batch-wide bank every semester of the cohort may open. Set by an
   *  admin; see migration 0052. */
  semester_id?: string | null;
}

export interface QuestionBankCtx {
  request: Request;
  env: any;
  url: URL;
  origin: string;
  log: any;
  isAdmin: boolean;
  /** Batches the actor may administer; null = global. */
  actorBatches?: string[] | null;
  /** (batch, semester) slices the actor may publish in; null = global.
   *  A semester pair administers only that semester's banks; a
   *  batch-wide bank (semester_id NULL) stays whole-batch tier. */
  actorPairs?: ScopePair[] | null;
  userId: string | null;
  json: (payload: unknown, status?: number, origin?: string, log?: any) => Response;
  readJson: (req: Request) => Promise<any>;
  /** The large-body reader, for a backfill source: a whole bundle's
   *  questions in one body legitimately exceed the 1MB default (the real
   *  1,281-question bundle maps to ~800KB; a bigger one would 413). The
   *  backfill route caps it explicitly instead. */
  readJsonLarge?: (req: Request, maxBytes: number) => Promise<any>;
  /** Reads a content object from R2, for a pack backfill. */
  r2Get: (env: any, key: string) => Promise<string | null>;
  auditLog: (
    env: any,
    userId: string,
    action: string,
    targetId: string | null,
    detail: Record<string, unknown> | null,
    log?: any,
  ) => Promise<unknown>;
  now: () => number;
  newId: () => string;
  /** The cohort this request is for (the host's cohort, or the instance
   *  default). A registry read that names no cohort is scoped to this one. */
  cohort: string;
  /** The instance's default cohort, for rows written before cohorts existed. */
  cohortDefault: string;
  /** The semester this request resolved to (the reader's current semester,
   *  or a guest credential's claim). Student reads narrow to batch-wide
   *  banks plus this semester's; absent/null sees batch-wide only, the
   *  same rule announcements follow. */
  semester?: string | null;
  /** Billing config for the paid-bank gate. Absent reads as nothing sold,
   *  which still gates a paid bank on a direct pack grant alone. */
  billing?: BillingSettings;
  /** The signed-in account behind the request, for entitlement reads. Null
   *  for a guest credential: guests hold no grants. Distinct from userId,
   *  which keys a guest's tally as `guest:<aid>`. */
  entitlementUserId?: string | null;
  /** Defer advisory work past the response (the daily ingest counter bump
   *  on the answer hot path). Absent in tests: the bump is awaited there so
   *  assertions on the counter stay deterministic. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** The semester half of the resolved scope, for scoped grants. */
  entitlementSemester?: string | null;
  /** The cohort entitlement rows are read for (the session's active batch). */
  entitlementCohort?: string | null;
  /** Staff (admin/content_admin) read paid banks as they read paid packs. */
  isStaff?: boolean;
}

/** Table names a bank may own. Deliberately narrow: the name reaches SQL. */
export const QUESTION_BANK_TABLE_PATTERN = /^bank_[a-z0-9_]{1,40}$/;
/** Slugs are the stable, human-typed handle for a bank. */
export const QUESTION_BANK_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,40}$/;
export const QUESTION_BANK_STATUSES = ["draft", "open", "closed"] as const;
/** A question's own lifecycle, distinct from its bank's: the editor
 *  mints draft/published and the student routes read published only. */
export const QUESTION_STATUSES = ["draft", "published"] as const;

/**
 * The D1 bindings this Worker actually has, read from the environment rather
 * than a list in code: a binding that is not deployed cannot be used, and a
 * list in code would drift from the configuration.
 */
/**
 * Which cohort a registry read is for.
 *
 * A bank belongs to one cohort, and the registry is the only thing that says
 * which. A read names a cohort explicitly (`?cohort=2027`), asks for all of
 * them (`?cohort=all`, the cross-cohort view staff work in), or names none and
 * gets the cohort the request arrived on.
 *
 * A present-but-blank/malformed name matches nothing: the admin handler
 * refuses it with a 400 first, and this selector fails closed for any
 * caller that reaches it anyway, rather than answering for the home
 * cohort under a name nobody asked for.
 */
export interface CohortScope { all: boolean; cohort: string; clause: string; params: string[]; batches?: string[] | null; mine?: boolean; pairs?: ScopePair[] | null }

/**
 * Which cohort a question-bank request may see.
 *
 * `?cohort=all` is the staff view, and it is NOT read-only: the same scope is
 * what the by-id PATCH and the backfill apply check, so naming it lets an admin
 * change a bank that belongs to another cohort. That is deliberate. An admin is
 * cohort-exempt on this instance the same way they are on the content layer -
 * the studio is instance-wide and an admin working across years is the job - and
 * the alternative (a read-only all-view with a separate write switch) would put
 * two answers to "which cohort is this" in one handler. The narrowing that keeps
 * this safe is the role, not the scope: only isAdmin reaches these routes at all
 * (see handleQuestionBankRoutes), and content_admin does not.
 */
export function bankCohortScope(ctx: { cohort: string; cohortDefault: string; url: URL; actorBatches?: string[] | null; actorPairs?: ScopePair[] | null }, requested?: string | null): CohortScope {
  const raw = typeof requested === "string" ? requested.trim().toLowerCase() : "";
  const fallback = normalizeCohort(ctx.cohort) ?? normalizeCohort(ctx.cohortDefault) ?? "default";
  const batches = ctx.actorBatches ?? null;
  if (ctx.actorPairs !== undefined && ctx.actorPairs !== null) {
    const pairs = ctx.actorPairs;
    const pairBatches = [...new Set(pairs.map((pair) => pair.cohortId))];
    if (typeof requested === "string" && raw !== "all" && !normalizeCohort(raw)) {
      return { all: false, cohort: fallback, clause: " AND 1 = 0", params: [], batches: pairBatches, pairs: [] };
    }
    if (!raw || raw === "all") {
      const scope = pairClause(pairs, "cohort_id", "semester_id");
      return { all: false, cohort: fallback, clause: scope.clause, params: scope.params, batches: pairBatches, mine: true, pairs };
    }
    const cohort = normalizeCohort(raw) ?? fallback;
    const mine = pairs.filter((pair) => pair.cohortId === cohort);
    if (!mine.length) return { all: false, cohort, clause: " AND 1 = 0", params: [], batches: pairBatches, pairs: [] };
    const scope = pairClause(mine, "cohort_id", "semester_id");
    return { all: false, cohort, clause: scope.clause, params: scope.params, batches: pairBatches, pairs: mine };
  }
  if (typeof requested === "string" && raw !== "all" && !normalizeCohort(raw)) {
    return { all: false, cohort: fallback, clause: " AND 1 = 0", params: [], ...(batches ? { batches } : {}) };
  }
  if (batches) {
    // Scoped actor: "all" means all of MY batches; another batch narrows to
    // nothing (by-id reads then 404, never leaking existence).
    if (!raw || raw === "all") {
      return { all: false, cohort: fallback, clause: ` AND cohort_id IN (${batches.map(() => "?").join(", ") || "NULL"})`, params: [...batches], batches, mine: true };
    }
    const cohort = normalizeCohort(raw) ?? fallback;
    if (!batches.includes(cohort)) return { all: false, cohort, clause: " AND 1 = 0", params: [], batches };
    return { all: false, cohort, clause: " AND cohort_id = ?", params: [cohort], batches };
  }
  if (raw === "all") return { all: true, cohort: fallback, clause: "", params: [] };
  const cohort = normalizeCohort(raw) ?? fallback;
  return { all: false, cohort, clause: " AND cohort_id = ?", params: [cohort] };
}

/** True when a loaded row may be read or changed under this scope. */
export function rowInScope(row: { cohort_id?: string | null; semester_id?: string | null }, scope: { all: boolean; cohort: string; batches?: string[] | null; mine?: boolean; pairs?: ScopePair[] | null }): boolean {
  const rowCohort = normalizeCohort(row.cohort_id) ?? "default";
  if (scope.pairs) {
    const semester = row.semester_id ?? null;
    return scope.pairs.some((pair) => pair.cohortId === rowCohort && (pair.semesterId === null || pair.semesterId === semester));
  }
  if (scope.batches) return scope.batches.includes(rowCohort) && (!!scope.mine || rowCohort === scope.cohort);
  if (scope.all) return true;
  return rowCohort === scope.cohort;
}

export function availableD1Bindings(env: any): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(env ?? {})) {
    const candidate = value as { prepare?: unknown } | null;
    if (candidate && typeof candidate === "object" && typeof candidate.prepare === "function") out.push(key);
  }
  return out.sort();
}

export function questionBankDb(env: any, binding: string): D1Database | null {
  const candidate = (env ?? {})[binding] as D1Database | undefined;
  if (!candidate || typeof (candidate as { prepare?: unknown }).prepare !== "function") return null;
  return candidate;
}

/** Test seam for the attempts table (created by migration 0045 in production,
 *  its per-student counter by 0054). The backfill only fills counters that do
 *  not exist yet, so re-running the seam never rewrites a live count. */
export async function ensureQuestionBankAttemptSchema(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS question_bank_attempts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        bank_id TEXT NOT NULL,
        question_id TEXT NOT NULL,
        chosen TEXT NOT NULL,
        correct INTEGER NOT NULL,
        answered_at INTEGER NOT NULL
      )`,
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS question_bank_attempt_stats (
        user_id TEXT NOT NULL,
        bank_id TEXT NOT NULL,
        answered INTEGER NOT NULL DEFAULT 0,
        correct_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, bank_id)
      )`,
    )
    .run();
  await db
    .prepare(
      `INSERT OR IGNORE INTO question_bank_attempt_stats (user_id, bank_id, answered, correct_count)
       SELECT user_id, bank_id, COUNT(*), COALESCE(SUM(correct), 0)
         FROM question_bank_attempts GROUP BY user_id, bank_id`,
    )
    .run();
}

/** Test seam: the schema is created by migrations in production. */
export async function ensureQuestionBankSchema(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS question_banks (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        db_binding TEXT NOT NULL DEFAULT 'DB',
        table_name TEXT NOT NULL,
        media_prefix TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        created_by TEXT,
        cohort_id TEXT NOT NULL DEFAULT 'default',
        paid_pack_id TEXT,
        semester_id TEXT
      )`,
    )
    .run();
  // Slug uniqueness is per cohort, not global: the same word in two batches is
  // two banks. Same shape the migration builds, so a fresh instance and a
  // migrated one cannot disagree.
  // A registry created before migration 0050 has no paid column yet.
  await db.prepare("ALTER TABLE question_banks ADD COLUMN paid_pack_id TEXT").run().catch(() => {});
  await db.prepare("ALTER TABLE question_banks ADD COLUMN semester_id TEXT").run().catch(() => {});
  // Slug uniqueness is per (cohort, semester): semester 9 and semester 10
  // of one batch may each hold an `ent` bank, and a batch-wide bank keeps
  // its own namespace (COALESCE, because NULL never equals NULL in an index).
  await db.prepare("DROP INDEX IF EXISTS question_banks_cohort_slug").run().catch(() => {});
  await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS question_banks_cohort_slug ON question_banks(cohort_id, COALESCE(semester_id, ''), slug)").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS question_banks_cohort_status ON question_banks(cohort_id, status, created_at DESC)").run();
}

/**
 * The bank's own question table.
 *
 * Created with the registry row, not lazily: a bank that exists but has no
 * table is a row pointing at nothing, and every read path would have to guess
 * whether the emptiness is "no questions yet" or "the table was never made".
 * The name has already passed QUESTION_BANK_TABLE_PATTERN when it is stored;
 * it is re-checked here so no other caller can reach this function with a name
 * from a request.
 */
export function questionTableStatements(tableName: string): string[] {
  if (!QUESTION_BANK_TABLE_PATTERN.test(tableName)) {
    throw new Error(`Refusing to build SQL for an invalid table name: ${tableName}`);
  }
  return [
    `CREATE TABLE IF NOT EXISTS ${tableName} (
      id TEXT PRIMARY KEY,
      -- Where this question came from, when it came from elsewhere. Our id
      -- stays opaque and device-mergeable; the source's id and bank name ride
      -- along so a re-import is idempotent. Null for a question written here.
      source_id TEXT,
      source_bank TEXT,
      source_platform TEXT,
      source_imported_at INTEGER,
      -- The source's own ids for this question, when it has more than one: a
      -- bundle carries the row id, an original id and a content hash, and
      -- keeping them is what lets a re-import recognise the same question from
      -- a re-packaged bundle.
      source_original_id TEXT,
      source_content_hash TEXT,
      -- Sets: the parent question, the set variant, and the position parsed
      -- from the "Item N of M" marker (0 when the bank does not use one).
      -- Written by the importer and read by nothing yet: no screen groups a
      -- bank into sets, so these columns are storage, not a working feature.
      parent_q_id TEXT,
      question_type INTEGER NOT NULL DEFAULT 0,
      item_index INTEGER NOT NULL DEFAULT 0,
      stem TEXT NOT NULL,
      options TEXT NOT NULL,
      correct TEXT NOT NULL,
      multiple INTEGER NOT NULL DEFAULT 0,
      min_select INTEGER,
      max_select INTEGER,
      scoring TEXT,
      explanation TEXT,
      tags TEXT,
      difficulty TEXT,
      chapter TEXT,
      exhibits TEXT,
      -- The source's own numbers, taken as-is: how many people answered it,
      -- how many got it right, the pass rate the source presents, and the
      -- source's difficulty value. For an imported question these ARE the
      -- displayed difficulty and pass rate - never recomputed from our
      -- attempts, never overwritten by them. Our attempt records exist for
      -- student progress and are a different fact, labelled differently.
      -- Null when the source does not carry them.
      ppl_taken REAL,
      corr_taken REAL,
      source_pass_rate REAL,
      source_difficulty REAL,
      -- Per-choice uptake from the source, as a JSON map of option index to
      -- percent. Nullable on purpose: the banks this format comes from store
      -- it as zero almost everywhere, so absent is the normal case and is
      -- never filled in with a guess.
      choice_stats TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_by TEXT
    )`,
    // One secondary index: the student list and the editor filter on
    // status and order by updated_at. The former _source and _parent
    // indexes answered no query (dedupe reads the whole table for
    // fingerprints; nothing groups by parent yet) and billed ~2 extra
    // rows on every imported question — a question insert measured 5
    // billed rows with them, 3 without. Existing banks keep theirs:
    // table names are per-bank, so no migration can enumerate them.
    `CREATE INDEX IF NOT EXISTS ${tableName}_status ON ${tableName}(status, updated_at DESC)`,
  ];
}

/** How many questions a bank holds. A missing table reads as 0, because a bank
 *  whose table was dropped by hand should show as empty, not break the list.
 *
 *  The admin list used to pay this COUNT(*) — a full scan of every bank's
 *  table — on every open, while the student list already cached its
 *  published-only count for a minute. Same cache, separate key (`:all`, this
 *  count includes drafts): 20 banks of 5,000 questions cost ~100k rows read
 *  per admin open before, 0 on a repeat open inside the window. Failures are
 *  not cached, so a bank that comes back is counted on the next open. The
 *  qbank-analysis bank list reads through here too (efficiency-109): it was
 *  the last list still running the raw count per bank, sequentially, on
 *  every open. */
export async function questionCount(db: D1Database, dbBinding: string, tableName: string, nowMs: number): Promise<number> {
  if (!QUESTION_BANK_TABLE_PATTERN.test(tableName)) return 0;
  const cacheKey = `${dbBinding}:${tableName}:all`;
  const cached = bankCountCache.get(cacheKey);
  if (cached && nowMs - cached.at < BANK_COUNT_CACHE_MS) return cached.count;
  // Coalesced: a cold isolate answering a burst used to run this COUNT scan
  // once per concurrent caller; the TTL only helped after the first landed.
  return coalesce(`bank-count|${cacheKey}`, async () => {
    const filled = bankCountCache.get(cacheKey);
    if (filled && nowMs - filled.at < BANK_COUNT_CACHE_MS) return filled.count;
    try {
      const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${tableName}`).first<{ n: number }>();
      const count = Number(row?.n ?? 0);
      if (bankCountCache.size > 500) bankCountCache.clear();
      bankCountCache.set(cacheKey, { count, at: nowMs });
      return count;
    } catch {
      return 0;
    }
  });
}

function publicBank(row: QuestionBankRow): Record<string, unknown> {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    dbBinding: row.db_binding,
    tableName: row.table_name,
    mediaPrefix: row.media_prefix,
    status: row.status,
    cohortId: row.cohort_id,
    semesterId: row.semester_id ?? null,
    paidPackId: row.paid_pack_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface CreateBody {
  slug?: unknown;
  name?: unknown;
  dbBinding?: unknown;
  tableName?: unknown;
  mediaPrefix?: unknown;
  paidPackId?: unknown;
  semesterId?: unknown;
}

/** A bank's paid flag: absent/null/empty is an open bank; anything else must
 *  be a well-formed pack id, the same shape `paidPacks` and plan `packIds`
 *  use, so one grant unlocks the pack and the bank built from it. */
/**
 * Run a registry write that names `paid_pack_id`, healing a database that
 * has not met migration 0050 yet. A Worker deployed ahead of its migrations
 * must not 500 every bank create/update until an operator runs them; the
 * column is additive and nullable, so adding it here is the same change the
 * migration makes. Only the missing-column failure retries — anything else
 * is the caller's error to surface.
 */
async function runBankRegistryWrite<T>(db: D1Database, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/paid_pack_id|semester_id/.test(message)) throw err;
    await db.prepare("ALTER TABLE question_banks ADD COLUMN paid_pack_id TEXT").run().catch(() => {});
    await db.prepare("ALTER TABLE question_banks ADD COLUMN semester_id TEXT").run().catch(() => {});
    return write();
  }
}

/** A bank's semester: absent/null/empty is batch-wide; anything else must
 *  be a semester id, and the registry check below proves it belongs to
 *  the bank's cohort before it is stored. */
export function parseBankSemesterId(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value == null || (typeof value === "string" && !value.trim())) return { ok: true, value: null };
  const id = normalizeSemesterId(value);
  return id ? { ok: true, value: id } : { ok: false };
}

/** True when the semester exists, is active, and belongs to this cohort.
 *  A registry that cannot answer (no semesters table yet) refuses: a bank
 *  narrowed to a semester nobody can prove exists would be invisible to
 *  every student, which is worse than a refused create. */
async function semesterBelongsToCohort(db: D1Database, cohortId: string, semesterId: string): Promise<boolean> {
  try {
    const row = await db
      .prepare("SELECT id FROM semesters WHERE id = ? AND cohort_id = ? AND status = 'active'")
      .bind(semesterId, cohortId)
      .first<{ id: string }>();
    return row != null;
  } catch {
    return false;
  }
}

/** The student visibility rule for a bank's semester, in one place so the
 *  list, the questions and the answer route cannot drift: batch-wide
 *  banks for everyone in the cohort, a semester bank only for that
 *  semester, staff across (as they read paid banks). */
export function bankVisibleToSemester(
  row: { semester_id?: string | null },
  ctx: { semester?: string | null; isAdmin?: boolean; isStaff?: boolean },
): boolean {
  if (ctx.isAdmin || ctx.isStaff) return true;
  const bankSemester = row.semester_id ?? null;
  if (!bankSemester) return true;
  return bankSemester === (ctx.semester ?? null);
}

export function parsePaidPackId(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value == null || (typeof value === "string" && !value.trim())) return { ok: true, value: null };
  const id = normalizePackId(value);
  return id ? { ok: true, value: id } : { ok: false };
}

/**
 * POST /v1/admin/question-banks
 *
 * Refusals are specific on purpose: an admin who typed a binding the Worker
 * does not have needs to know which ones exist, not that "something was
 * invalid".
 */
async function createBank(ctx: QuestionBankCtx): Promise<Response> {
  const body = ((await ctx.readJson(ctx.request).catch(bodyFallback({}))) ?? {}) as CreateBody;
  const slug = typeof body.slug === "string" ? body.slug.trim().toLowerCase() : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  // A named binding that is not a string used to fall back to "DB",
  // creating the bank in a database nobody named; a non-string media
  // prefix dropped to null the same way. Absent/null/empty keeps each
  // default.
  if (body.dbBinding !== undefined && body.dbBinding !== null && body.dbBinding !== "" && typeof body.dbBinding !== "string") {
    return ctx.json({ error: "dbBinding must be a string", code: "invalid_binding" }, 400, ctx.origin, ctx.log);
  }
  if (body.mediaPrefix !== undefined && body.mediaPrefix !== null && body.mediaPrefix !== "" && typeof body.mediaPrefix !== "string") {
    return ctx.json({ error: "mediaPrefix must be a string", code: "invalid_media_prefix" }, 400, ctx.origin, ctx.log);
  }
  const dbBinding = typeof body.dbBinding === "string" && body.dbBinding.trim() ? body.dbBinding.trim() : "DB";
  // Not lower-cased on the way in: an admin who typed a name with capitals
  // gets told the name is wrong, not silently given a different table.
  const tableName = typeof body.tableName === "string" ? body.tableName.trim() : "";
  const mediaPrefix = typeof body.mediaPrefix === "string" && body.mediaPrefix.trim() ? body.mediaPrefix.trim() : null;
  const paid = parsePaidPackId(body.paidPackId);
  if (!paid.ok) return ctx.json({ error: "Paid pack must be an exact category/pack id like qbank/cardio (exactly two segments, no whitespace or case variant)", code: "invalid_paid_pack" }, 400, ctx.origin, ctx.log);
  const semester = parseBankSemesterId(body.semesterId);
  if (!semester.ok) return ctx.json({ error: "Semester must be a semester id, or empty for the whole batch", code: "invalid_semester" }, 400, ctx.origin, ctx.log);

  if (!QUESTION_BANK_SLUG_PATTERN.test(slug)) {
    return ctx.json({ error: "Slug must be 2-41 characters: lowercase letters, digits and dashes", code: "invalid_slug" }, 400, ctx.origin, ctx.log);
  }
  if (name.length < 2 || name.length > 120) {
    return ctx.json({ error: "Name must be 2-120 characters", code: "invalid_name" }, 400, ctx.origin, ctx.log);
  }
  if (!QUESTION_BANK_TABLE_PATTERN.test(tableName)) {
    return ctx.json(
      { error: "Table name must start with bank_ and use lowercase letters, digits and underscores", code: "invalid_table" },
      400,
      ctx.origin,
      ctx.log,
    );
  }
  const bindings = availableD1Bindings(ctx.env);
  if (!bindings.includes(dbBinding)) {
    // Loud, and never a fallback: a silent default would put this bank's
    // questions in another bank's tables.
    return ctx.json(
      {
        error: `This instance has no D1 binding named "${dbBinding}". Available: ${bindings.join(", ") || "none"}. A new database must be provisioned and bound before a bank can point at it.`,
        code: "unknown_binding",
        availableBindings: bindings,
      },
      400,
      ctx.origin,
      ctx.log,
    );
  }
  const db = questionBankDb(ctx.env, dbBinding);
  if (!db) {
    return ctx.json({ error: `The binding "${dbBinding}" is not usable on this instance`, code: "unusable_binding" }, 400, ctx.origin, ctx.log);
  }

  // A new bank belongs to the cohort it was created on. `?cohort=` is accepted
  // so staff can create a bank for another cohort without visiting its host.
  const scope = bankCohortScope(ctx, ctx.url.searchParams.get("cohort"));
  if (ctx.actorPairs && !ctx.actorPairs.some((pair) => pair.cohortId === scope.cohort && (pair.semesterId === null || pair.semesterId === semester.value))) {
    return ctx.json({ error: "Forbidden", code: "cohort_forbidden" }, 403, ctx.origin, ctx.log);
  }
  if (semester.value && !(await semesterBelongsToCohort(db, scope.cohort, semester.value))) {
    return ctx.json({ error: `No active semester "${semester.value}" in cohort "${scope.cohort}"`, code: "invalid_semester" }, 400, ctx.origin, ctx.log);
  }
  const nowMs = ctx.now();
  const row: QuestionBankRow = {
    id: ctx.newId(),
    slug,
    name,
    db_binding: dbBinding,
    table_name: tableName,
    media_prefix: mediaPrefix,
    status: "draft",
    created_at: nowMs,
    updated_at: nowMs,
    created_by: ctx.userId,
    cohort_id: scope.cohort,
    paid_pack_id: paid.value,
    semester_id: semester.value,
  };
  // Both clashes are decided inside the inserting statement. The slug
  // check used to be a read the insert did not repeat, so concurrent
  // creates of one slug answered one 201 and the rest a unique-index 500
  // instead of the 409 the read promised. And the table name was never
  // checked at all: a second bank — another cohort, another paid pack —
  // naming the first bank's table silently served its questions under
  // the new bank's scope, because the CREATE TABLE below is IF NOT
  // EXISTS. A table belongs to one bank per binding; the same name on
  // another binding is another database's table and stays allowed.
  const inserted = await runBankRegistryWrite(db, () =>
    db
      .prepare(
        `INSERT INTO question_banks (id, slug, name, db_binding, table_name, media_prefix, status, created_at, updated_at, created_by, cohort_id, paid_pack_id, semester_id)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (
                  SELECT 1 FROM question_banks
                   WHERE slug = ? AND cohort_id = ? AND COALESCE(semester_id, '') = ?)
            AND NOT EXISTS (
                  SELECT 1 FROM question_banks
                   WHERE db_binding = ? AND table_name = ?)
         RETURNING id`,
      )
      .bind(
        row.id, row.slug, row.name, row.db_binding, row.table_name, row.media_prefix, row.status, row.created_at, row.updated_at, row.created_by, row.cohort_id, row.paid_pack_id, row.semester_id,
        slug, scope.cohort, semester.value ?? "",
        dbBinding, tableName,
      )
      .first<{ id: string }>(),
  );
  if (!inserted) {
    const slugClash = await db
      .prepare("SELECT id FROM question_banks WHERE slug = ? AND cohort_id = ? AND COALESCE(semester_id, '') = ?")
      .bind(slug, scope.cohort, semester.value ?? "")
      .first<{ id: string }>()
      .catch(async () => db.prepare("SELECT id FROM question_banks WHERE slug = ? AND cohort_id = ?").bind(slug, scope.cohort).first<{ id: string }>());
    if (slugClash) {
      return ctx.json({ error: `A bank with the slug "${slug}" already exists in cohort "${scope.cohort}"${semester.value ? ` semester "${semester.value}"` : ""}`, code: "slug_taken" }, 409, ctx.origin, ctx.log);
    }
    return ctx.json({ error: `A bank already uses the table "${tableName}" on binding "${dbBinding}"`, code: "table_taken" }, 409, ctx.origin, ctx.log);
  }
  // The table is created with the row, in this order, and the row is removed if
  // the table cannot be made: a registry row that points at no table is worse
  // than a refused create, because it looks like a working empty bank.
  try {
    for (const statement of questionTableStatements(tableName)) {
      await db.prepare(statement).run();
    }
  } catch (err) {
    await db.prepare("DELETE FROM question_banks WHERE id = ?").bind(row.id).run().catch(() => {});
    return ctx.json(
      {
        error: `The bank's table could not be created: ${err instanceof Error ? err.message : String(err)}`,
        code: "table_create_failed",
      },
      500,
      ctx.origin,
      ctx.log,
    );
  }
  await ctx.auditLog(ctx.env, ctx.userId ?? "", "question_bank_create", row.id, { slug, tableName, dbBinding, paidPackId: row.paid_pack_id, semesterId: row.semester_id }, ctx.log);
  return ctx.json({ bank: { ...publicBank(row), questionCount: 0 } }, 201, ctx.origin, ctx.log);
}

/** GET /v1/admin/question-banks — every registry row, newest first. */
async function listBanks(ctx: QuestionBankCtx): Promise<Response> {
  const bindings = availableD1Bindings(ctx.env);
  const db = questionBankDb(ctx.env, bindings.includes("DB") ? "DB" : (bindings[0] ?? "DB"));
  if (!db) return ctx.json({ error: "Question banks are not available on this instance", code: "no_binding" }, 500, ctx.origin, ctx.log);
  const scope = bankCohortScope(ctx, ctx.url.searchParams.get("cohort"));
  const rows = await db
    .prepare("SELECT * FROM question_banks WHERE 1 = 1" + scope.clause + " ORDER BY created_at DESC")
    .bind(...scope.params)
    .all<QuestionBankRow>();
  const banks = await Promise.all(
    (rows.results ?? []).map(async (row) => {
      // Each bank is counted in its own database: the row says which binding,
      // and a bank whose binding is missing counts 0 rather than taking the
      // whole list down with it.
      const bankDb = questionBankDb(ctx.env, row.db_binding);
      const count = bankDb ? await questionCount(bankDb, row.db_binding, row.table_name, ctx.now()) : 0;
      return { ...publicBank(row), questionCount: count, bindingAvailable: bankDb != null };
    }),
  );
  return ctx.json({ banks, availableBindings: bindings, cohort: scope.all ? "all" : scope.cohort }, 200, ctx.origin, ctx.log);
}

/** PATCH /v1/admin/question-banks/:id — status and name only, for now. */
async function updateBank(ctx: QuestionBankCtx, id: string): Promise<Response> {
  const body = ((await ctx.readJson(ctx.request).catch(bodyFallback({}))) ?? {}) as { status?: unknown; name?: unknown; paidPackId?: unknown; semesterId?: unknown };
  const db = questionBankDb(ctx.env, "DB");
  if (!db) return ctx.json({ error: "Question banks are not available on this instance", code: "no_binding" }, 500, ctx.origin, ctx.log);
  const row = await db.prepare("SELECT * FROM question_banks WHERE id = ?").bind(id).first<QuestionBankRow>();
  // A bank outside the caller's cohort is "not found", not "forbidden": the
  // difference would tell an admin which ids exist in another cohort.
  if (!row || !rowInScope(row, bankCohortScope(ctx, ctx.url.searchParams.get("cohort")))) return ctx.json({ error: "Bank not found" }, 404, ctx.origin, ctx.log);
  // Present-but-invalid refuses: a null/non-string status kept the
  // stored one and a non-string or over-long name kept (or stored
  // whole, past create's 120 cap) — both answering ok. Absent keeps.
  if (body.status !== undefined && typeof body.status !== "string") {
    return ctx.json({ error: "Status must be draft, open or closed", code: "invalid_status" }, 400, ctx.origin, ctx.log);
  }
  if (body.name !== undefined && (typeof body.name !== "string" || body.name.trim().length < 2 || body.name.trim().length > 120)) {
    return ctx.json({ error: "Name must be 2-120 characters", code: "invalid_name" }, 400, ctx.origin, ctx.log);
  }
  const nextStatus = typeof body.status === "string" ? body.status : row.status;
  if (!QUESTION_BANK_STATUSES.includes(nextStatus as (typeof QUESTION_BANK_STATUSES)[number])) {
    return ctx.json({ error: "Status must be draft, open or closed", code: "invalid_status" }, 400, ctx.origin, ctx.log);
  }
  const nextName = typeof body.name === "string" ? body.name.trim() : row.name;
  // Absent keeps the flag; an explicit null/empty clears it back to open.
  const paid = "paidPackId" in body ? parsePaidPackId(body.paidPackId) : { ok: true as const, value: row.paid_pack_id ?? null };
  if (!paid.ok) return ctx.json({ error: "Paid pack must be an exact category/pack id like qbank/cardio (exactly two segments, no whitespace or case variant)", code: "invalid_paid_pack" }, 400, ctx.origin, ctx.log);
  // Absent keeps the semester; an explicit null/empty reopens the bank to
  // the whole batch. A named semester must belong to the bank's cohort.
  const semester = "semesterId" in body ? parseBankSemesterId(body.semesterId) : { ok: true as const, value: row.semester_id ?? null };
  if (!semester.ok) return ctx.json({ error: "Semester must be a semester id, or empty for the whole batch", code: "invalid_semester" }, 400, ctx.origin, ctx.log);
  if (ctx.actorPairs && !ctx.actorPairs.some((pair) => pair.cohortId === row.cohort_id && (pair.semesterId === null || pair.semesterId === semester.value))) {
    return ctx.json({ error: "Bank not found" }, 404, ctx.origin, ctx.log);
  }
  if (semester.value && semester.value !== (row.semester_id ?? null) && !(await semesterBelongsToCohort(db, row.cohort_id, semester.value))) {
    return ctx.json({ error: `No active semester "${semester.value}" in cohort "${row.cohort_id}"`, code: "invalid_semester" }, 400, ctx.origin, ctx.log);
  }
  // Guarded on the snapshot read above: absent fields were filled from
  // that row, so a bare WHERE id = ? let a stale PATCH overwrite an edit
  // that landed in between — a name-only edit racing a close + paid gate
  // reopened the bank to the whole cohort, ungated, answering ok. The
  // snapshot fields (not updated_at alone) are the guard, so a race
  // inside the same millisecond is still caught; IS keeps a NULL gate
  // or semester comparable. Zero rows changed is a 409, nothing written.
  const updated = await runBankRegistryWrite(db, () =>
    db
      .prepare(
        "UPDATE question_banks SET status = ?, name = ?, paid_pack_id = ?, semester_id = ?, updated_at = ? " +
          "WHERE id = ? AND status = ? AND name = ? AND paid_pack_id IS ? AND semester_id IS ? AND updated_at = ?",
      )
      .bind(
        nextStatus,
        nextName,
        paid.value,
        semester.value,
        ctx.now(),
        id,
        row.status,
        row.name,
        row.paid_pack_id ?? null,
        row.semester_id ?? null,
        row.updated_at,
      )
      .run(),
  );
  if (((updated as any)?.meta?.changes ?? 0) === 0) {
    return ctx.json(
      { error: "This bank changed since you read it. Reload it and re-apply your edit.", code: "bank_changed" },
      409,
      ctx.origin,
      ctx.log,
    );
  }
  await ctx.auditLog(ctx.env, ctx.userId ?? "", "question_bank_update", id, { status: nextStatus, paidPackId: paid.value, semesterId: semester.value }, ctx.log);
  return ctx.json({ bank: publicBank({ ...row, status: nextStatus, name: nextName, paid_pack_id: paid.value, semester_id: semester.value, updated_at: ctx.now() }) }, 200, ctx.origin, ctx.log);
}

/** Every identity a bank already holds, for duplicate detection. Read in pages
 *  so a large bank does not hit a statement limit. Keyset pages, not OFFSET:
 *  OFFSET re-reads every skipped row on each page, so reading a 7,812-row
 *  bank billed ~67,800 rows read instead of ~7,800 (measured on a local D1:
 *  7,000 vs 2,001 for 2,000 rows) — and preview and apply each pay it. */
async function existingQuestions(db: D1Database, tableName: string): Promise<ExistingQuestion[]> {
  if (!QUESTION_BANK_TABLE_PATTERN.test(tableName)) return [];
  const out: ExistingQuestion[] = [];
  const page = 500;
  try {
    let lastRowid = 0;
    for (;;) {
      const rows = await db
        .prepare(`SELECT rowid AS rid, source_id, source_bank, stem, options FROM ${tableName} WHERE rowid > ? ORDER BY rowid LIMIT ?`)
        .bind(lastRowid, page)
        .all<{ rid: number; source_id: string | null; source_bank: string | null; stem: string; options: string }>();
      const batch = rows.results ?? [];
      if (batch.length) lastRowid = Number(batch[batch.length - 1].rid);
      for (const r of batch) {
        let options: string[] = [];
        try {
          const parsed = JSON.parse(r.options);
          if (Array.isArray(parsed)) options = parsed.map(String);
        } catch {
          options = [];
        }
        out.push({ sourceId: r.source_id ?? null, sourceBank: r.source_bank ?? null, fingerprint: fingerprintQuestion({ stem: r.stem, options }) });
      }
      if (batch.length < page) break;
    }
  } catch {
    // A missing table means the bank holds nothing yet: nothing to dedupe.
    return out;
  }
  return out;
}

/** One backfill source, bounded. The body reader caps bytes; this caps
 *  rows, so a preview plan (and its signature) stays a size a request can
 *  honestly re-check on apply. */
export const MAX_BACKFILL_QUESTIONS = 20_000;
/** A whole bundle's questions in one body. */
export const MAX_BACKFILL_BODY_BYTES = 16_000_000;

const cappedText = (v: unknown, max = 200): string | null =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
const finiteOrNull = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

/**
 * One source row, coerced into the shape the planner speaks. A malformed
 * row (a null, a stem that is a number, options that are not an array)
 * becomes a row the planner refuses by name in the preview - never a 500
 * that tells the admin nothing about which row broke.
 */
export function normalizeSourceQuestion(raw: unknown): SourceQuestion {
  const q = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const stemRaw = q.stem ?? q.question;
  const choiceStats =
    q.choiceStats && typeof q.choiceStats === "object" && !Array.isArray(q.choiceStats)
      ? Object.fromEntries(
          Object.entries(q.choiceStats as Record<string, unknown>)
            .filter(([, v]) => typeof v === "number" && Number.isFinite(v))
            .slice(0, 20),
        )
      : null;
  return {
    id: typeof q.id === "string" || typeof q.id === "number" ? String(q.id) : null,
    stem: typeof stemRaw === "string" ? stemRaw : typeof stemRaw === "number" ? String(stemRaw) : "",
    options: Array.isArray(q.options) ? q.options.slice(0, 20).map((o) => String(o ?? "")) : [],
    correct: Array.isArray(q.correct)
      ? q.correct.map(Number)
      : q.correct != null
        ? [Number(q.correct)]
        : [],
    explanation: typeof q.explanation === "string" ? q.explanation : null,
    tags: Array.isArray(q.tags) ? q.tags.slice(0, 32).map(String) : null,
    difficulty: cappedText(q.difficulty, 64) ?? (typeof q.difficulty === "number" ? String(q.difficulty) : null),
    chapter: cappedText(q.chapter),
    parentQId: typeof q.parentQId === "string" || typeof q.parentQId === "number" ? String(q.parentQId) : null,
    questionType: finiteOrNull(q.questionType) ?? 0,
    itemIndex: finiteOrNull(q.itemIndex) ?? 0,
    originalId: cappedText(q.originalId),
    contentHash: cappedText(q.contentHash),
    pplTaken: finiteOrNull(q.pplTaken),
    corrTaken: finiteOrNull(q.corrTaken),
    sourcePassRate: finiteOrNull(q.sourcePassRate),
    sourceDifficulty: finiteOrNull(q.sourceDifficulty),
    choiceStats: choiceStats && Object.keys(choiceStats).length ? (choiceStats as Record<string, number>) : null,
    status: q.status === "published" ? "published" : "draft",
  };
}

interface LoadedSource {
  questions: SourceQuestion[];
  sourceBank: string;
  platform: string | null;
  fileName: string | null;
  format: string | null;
}

/** The source questions a request asks to backfill from.
 *  - `pack`: a content pack already on the instance, read from R2.
 *  - `questions`: questions handed in the body - an uploaded bundle file
 *    the admin's browser parsed, or the PDF import review's accepted set -
 *    which is how a file reaches a bank without the worker needing to
 *    open a SQLite database it cannot open. */
async function loadSourceQuestions(
  ctx: QuestionBankCtx,
  body: any,
): Promise<LoadedSource | { error: string; code: string; status?: number }> {
  const source = body?.source ?? {};
  if (source.kind === "questions") {
    if (!Array.isArray(source.questions)) return { error: "source.questions must be an array", code: "invalid_source" };
    if (source.questions.length > MAX_BACKFILL_QUESTIONS) {
      return {
        error: `A backfill source holds at most ${MAX_BACKFILL_QUESTIONS} questions; this one has ${source.questions.length}`,
        code: "too_many_questions",
        status: 413,
      };
    }
    return {
      questions: source.questions.map(normalizeSourceQuestion),
      sourceBank: cappedText(source.label) ?? "pdf-import",
      platform: cappedText(source.platform, 64),
      fileName: cappedText(source.fileName),
      format: cappedText(source.format, 32),
    };
  }
  if (source.kind === "pack") {
    const key = typeof source.key === "string" ? source.key : "";
    if (!key) return { error: "source.key is required for a pack backfill", code: "invalid_source" };
    const raw = await ctx.r2Get(ctx.env, key);
    if (raw == null) return { error: `No pack at ${key}`, code: "source_missing" };
    let pack: any;
    try {
      pack = JSON.parse(raw);
    } catch {
      return { error: `The pack at ${key} is not valid JSON`, code: "source_invalid" };
    }
    const list = Array.isArray(pack?.questions) ? pack.questions : [];
    if (list.length > MAX_BACKFILL_QUESTIONS) {
      return {
        error: `A backfill source holds at most ${MAX_BACKFILL_QUESTIONS} questions; this pack has ${list.length}`,
        code: "too_many_questions",
        status: 413,
      };
    }
    // A pack's questions land as drafts, as before: publishing is a
    // separate, deliberate step.
    const questions = list.map((q: unknown) => ({ ...normalizeSourceQuestion(q), status: "draft" }));
    return {
      questions,
      sourceBank: cappedText(pack?.title) ?? key.slice(0, 200),
      platform: cappedText(source.platform, 64),
      fileName: null,
      format: "pack",
    };
  }
  return { error: "source.kind must be pack or questions", code: "invalid_source" };
}

/** POST /v1/admin/question-banks/:id/backfill/preview
 *  POST /v1/admin/question-banks/:id/backfill/apply */
async function backfill(ctx: QuestionBankCtx, id: string, apply: boolean): Promise<Response> {
  const db = questionBankDb(ctx.env, "DB");
  if (!db) return ctx.json({ error: "Question banks are not available on this instance", code: "no_binding" }, 500, ctx.origin, ctx.log);
  const row = await db.prepare("SELECT * FROM question_banks WHERE id = ?").bind(id).first<QuestionBankRow>();
  if (!row || !rowInScope(row, bankCohortScope(ctx, ctx.url.searchParams.get("cohort")))) return ctx.json({ error: "Bank not found" }, 404, ctx.origin, ctx.log);
  const bankDb = questionBankDb(ctx.env, row.db_binding);
  if (!bankDb) {
    return ctx.json({ error: `This instance has no usable binding named "${row.db_binding}"`, code: "unknown_binding" }, 400, ctx.origin, ctx.log);
  }
  // A bundle file's questions arrive in one body and legitimately exceed
  // the 1MB default reader; the cap here is explicit, not inherited.
  const readBody = ctx.readJsonLarge
    ? (req: Request) => ctx.readJsonLarge!(req, MAX_BACKFILL_BODY_BYTES)
    : ctx.readJson;
  const body = ((await readBody(ctx.request).catch(bodyFallback({}))) ?? {}) as any;
  const loaded = await loadSourceQuestions(ctx, body);
  if ("error" in loaded) return ctx.json({ error: loaded.error, code: loaded.code }, loaded.status ?? 400, ctx.origin, ctx.log);

  const existing = await existingQuestions(bankDb, row.table_name);
  const plan = planBackfill(loaded.questions, existing, loaded.sourceBank);
  const summary = planSummary(plan);

  if (!apply) {
    return ctx.json(
      {
        preview: {
          ...summary,
          signature: plan.signature,
          sourceBank: loaded.sourceBank,
          target: {
            id: row.id,
            name: row.name,
            tableName: row.table_name,
            currentCount: existing.length,
            cohortId: row.cohort_id,
            semesterId: row.semester_id ?? null,
          },
          // A sample of the questions themselves, so the admin sees what would
          // land rather than only a count.
          sample: plan.toInsert.slice(0, 100).map((q) => ({ id: q.id ?? null, stem: q.stem.slice(0, 200) })),
          skippedSample: plan.skipped.slice(0, 100).map((s) => ({ id: s.question.id ?? null, reason: s.reason })),
          failedSample: plan.failed.slice(0, 100).map((f) => ({ id: f.question.id ?? null, reason: f.reason })),
        },
      },
      200,
      ctx.origin,
      ctx.log,
    );
  }

  // Apply writes exactly what the preview described: the client sends back the
  // signature it was shown, and a plan that no longer matches is refused
  // rather than written.
  const shown = typeof body?.signature === "string" ? body.signature : null;
  if (!shown) return ctx.json({ error: "A backfill apply must send the signature from its preview", code: "signature_required" }, 400, ctx.origin, ctx.log);
  if (shown !== plan.signature) {
    return ctx.json(
      { error: "The bank changed since the preview; review it again", code: "plan_changed", preview: { ...summary, signature: plan.signature } },
      409,
      ctx.origin,
      ctx.log,
    );
  }

  const nowMs = ctx.now();
  // Batched and bounded, like the search refresh (PR #551): one .run() per
  // question spent a subrequest each, so a large pack died on the free
  // invocation wall part-way and answered 500 over a half-done import, and
  // nothing bounded the billed rows (~5 per question with indexes: a
  // 7,800-question pack is ~39K rows, over a third of the free day, in one
  // click). Inserts now run in batches of 40 charged at the real
  // meta.rows_written against the per-pass cap; a pass that hits the cap
  // stops partial and reports `remaining`, and the next preview/apply
  // writes only the delta because dedupe already knows what landed.
  const writeCap = planLimits().bankBackfillRowsWrittenPerPass;
  const insertStmt = bankDb.prepare(
    `INSERT INTO ${row.table_name}
      (id, source_id, source_bank, source_platform, source_imported_at, source_original_id, source_content_hash, parent_q_id, question_type, item_index,
       stem, options, correct, multiple, min_select, max_select, scoring, explanation, tags, difficulty, chapter, exhibits,
       ppl_taken, corr_taken, source_pass_rate, source_difficulty, choice_stats, status, created_at, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let inserted = 0;
  let rowsWritten = 0;
  const BATCH_SIZE = 40;
  // Estimated billed rows per question (row + PK index + status index,
  // plus the two legacy indexes on banks created before they were
  // dropped from the table builder). The estimate only sizes the chunk
  // before it runs; the ledger is charged the real rows_written.
  const ESTIMATE_PER_QUESTION = 5;
  while (inserted < plan.toInsert.length) {
    const remainingBudget = writeCap - rowsWritten;
    if (remainingBudget <= 0 && inserted > 0) break;
    const size = Math.min(
      BATCH_SIZE,
      plan.toInsert.length - inserted,
      Math.max(1, Math.floor(remainingBudget / ESTIMATE_PER_QUESTION)),
    );
    const chunk = plan.toInsert.slice(inserted, inserted + size);
    const results = await bankDb.batch(
      chunk.map((q) =>
        insertStmt.bind(
          `q-${crypto.randomUUID()}`,
          q.id ?? null,
          loaded.sourceBank,
          loaded.platform,
          nowMs,
          q.originalId ?? null,
          q.contentHash ?? null,
          q.parentQId ?? null,
          Number(q.questionType ?? 0),
          Number(q.itemIndex ?? 0),
          q.stem,
          JSON.stringify(q.options ?? []),
          JSON.stringify(q.correct ?? []),
          (q.correct ?? []).length > 1 ? 1 : 0,
          null,
          null,
          null,
          q.explanation ?? null,
          q.tags ? JSON.stringify(q.tags) : null,
          q.difficulty ?? null,
          q.chapter ?? null,
          null,
          q.pplTaken ?? null,
          q.corrTaken ?? null,
          q.sourcePassRate ?? null,
          q.sourceDifficulty ?? null,
          q.choiceStats ? JSON.stringify(q.choiceStats) : null,
          q.status ?? "draft",
          nowMs,
          nowMs,
          ctx.userId,
        ),
      ),
    );
    for (const result of results as any[]) {
      const billed = result?.meta?.rows_written;
      rowsWritten += typeof billed === "number" && Number.isFinite(billed) ? billed : ESTIMATE_PER_QUESTION;
    }
    inserted += chunk.length;
  }
  const remaining = plan.toInsert.length - inserted;
  if (inserted > 0) invalidateBankCount(row.db_binding, row.table_name);
  await ctx.auditLog(ctx.env, ctx.userId ?? "", "question_bank_backfill", row.id, {
    source: loaded.sourceBank,
    platform: loaded.platform,
    fileName: loaded.fileName,
    format: loaded.format,
    cohortId: row.cohort_id,
    semesterId: row.semester_id ?? null,
    inserted,
    remaining,
    rowsWritten,
    skipped: plan.skipped.length,
    failed: plan.failed.length,
  }, ctx.log);
  return ctx.json(
    { applied: { inserted, remaining, complete: remaining === 0, rowsWritten, skipped: plan.skipped.length, failed: plan.failed.length, signature: plan.signature } },
    200,
    ctx.origin,
    ctx.log,
  );
}

/** One row of a bank's question table, in the shape the editor speaks. */
function publicQuestion(row: any): Record<string, unknown> {
  const parse = (v: unknown, fallback: unknown) => {
    if (typeof v !== "string" || !v) return fallback;
    try {
      return JSON.parse(v);
    } catch {
      return fallback;
    }
  };
  return {
    id: row.id,
    stem: row.stem,
    options: parse(row.options, []),
    correct: parse(row.correct, []),
    explanation: row.explanation,
    tags: parse(row.tags, []),
    difficulty: row.difficulty,
    chapter: row.chapter,
    status: row.status,
    parentQId: row.parent_q_id,
    questionType: row.question_type,
    itemIndex: row.item_index,
    sourceId: row.source_id,
    sourceBank: row.source_bank,
    sourcePassRate: row.source_pass_rate,
    sourceDifficulty: row.source_difficulty,
    updatedAt: row.updated_at,
  };
}

/** GET/POST /v1/admin/question-banks/:id/questions, PATCH …/:questionId */
async function questions(ctx: QuestionBankCtx, id: string, questionId: string | null): Promise<Response> {
  const db = questionBankDb(ctx.env, "DB");
  if (!db) return ctx.json({ error: "Question banks are not available on this instance", code: "no_binding" }, 500, ctx.origin, ctx.log);
  const bank = await db.prepare("SELECT * FROM question_banks WHERE id = ?").bind(id).first<QuestionBankRow>();
  if (!bank || !rowInScope(bank, bankCohortScope(ctx, ctx.url.searchParams.get("cohort")))) return ctx.json({ error: "Bank not found" }, 404, ctx.origin, ctx.log);
  const bankDb = questionBankDb(ctx.env, bank.db_binding);
  if (!bankDb) return ctx.json({ error: `This instance has no usable binding named "${bank.db_binding}"`, code: "unknown_binding" }, 400, ctx.origin, ctx.log);
  const table = bank.table_name;
  if (!QUESTION_BANK_TABLE_PATTERN.test(table)) return ctx.json({ error: "This bank's table name is not usable", code: "invalid_table" }, 500, ctx.origin, ctx.log);

  if (ctx.request.method === "GET" && !questionId) {
    // A present-but-unusable page/limit refuses: clampInt read
    // page=garbage as page 1 and limit=9999 as 100, answering ok
    // with a different window than the one asked for (and a
    // fractional spelling floored into it). Absent keeps 1/25.
    const pageParam = parseIntParam(ctx.url.searchParams.get("page"), 1, 100000);
    if (pageParam === null) return ctx.json({ error: "page must be an integer from 1 to 100000" }, 400, ctx.origin, ctx.log);
    const limitParam = parseIntParam(ctx.url.searchParams.get("limit"), 1, 100);
    if (limitParam === null) return ctx.json({ error: "limit must be an integer from 1 to 100" }, 400, ctx.origin, ctx.log);
    const page = pageParam ?? 1;
    const limit = limitParam ?? 25;
    const q = (ctx.url.searchParams.get("q") ?? "").trim();
    const status = (ctx.url.searchParams.get("status") ?? "").trim();
    // Absent is every status; status= used to drop the filter and list
    // every question answering ok. The enum is the QUESTION lifecycle:
    // validating against the bank statuses refused status=published —
    // the filter an admin actually wants — while status=open listed
    // nothing answering ok.
    if (ctx.url.searchParams.get("status") !== null && !status) {
      return ctx.json({ error: `status must be ${QUESTION_STATUSES.join(", ")}` }, 400, ctx.origin, ctx.log);
    }
    // Absent is every question; q= used to drop the search likewise.
    if (ctx.url.searchParams.get("q") !== null && !q) {
      return ctx.json({ error: "q must name a search or be omitted" }, 400, ctx.origin, ctx.log);
    }
    const where: string[] = [];
    const binds: unknown[] = [];
    if (q) {
      // Literal substring, not a pattern: an unescaped %/_ in the search
      // was a wildcard, so "100%" matched every 100… stem and a bare "%"
      // enumerated the bank. escapeLike + ESCAPE, as the registry
      // searches already do.
      where.push("stem LIKE ? ESCAPE '\\'");
      binds.push(`%${escapeLike(q)}%`);
    }
    // An unknown status used to drop the filter and list every question
    // answering ok — the wider result, not the queue asked for.
    if (status && !QUESTION_STATUSES.includes(status as any)) {
      return ctx.json({ error: `status must be ${QUESTION_STATUSES.join(", ")}` }, 400, ctx.origin, ctx.log);
    }
    if (status) {
      where.push("status = ?");
      binds.push(status);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    try {
      // Page and total as two statements in one batch. The window count
      // this replaced read every matching row several times over
      // (20,001 rows_read for a 20-row page of a 5,000-question bank);
      // the plain page reads its rows and the COUNT scans the index once.
      const [rows, counted] = await bankDb.batch<any>([
        bankDb.prepare(`SELECT * FROM ${table} ${clause} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
          .bind(...binds, limit, (page - 1) * limit),
        bankDb.prepare(`SELECT COUNT(*) AS n FROM ${table} ${clause}`).bind(...binds),
      ]);
      const total = Number(counted?.results?.[0]?.n ?? 0);
      return ctx.json({ questions: (rows.results ?? []).map(publicQuestion), total, page, limit }, 200, ctx.origin, ctx.log);
    } catch {
      // A bank whose table is missing holds nothing; that is an empty list, not
      // a failed request.
      return ctx.json({ questions: [], total: 0, page, limit }, 200, ctx.origin, ctx.log);
    }
  }

  const body = ((await ctx.readJson(ctx.request).catch(bodyFallback({}))) ?? {}) as any;
  // Present-but-unusable refuses, never coerces: String()/Number() read
  // stem:["x"] as "x", options:[1,true] as ["1","true"] and
  // correct:[true] as answer 1, stored any status word verbatim
  // ("garbage" — invisible to students, unfilterable above), and bound
  // non-string text fields straight at D1, all answering ok. Absent
  // keeps each default; null still clears the text fields, as the
  // editor sends it.
  const status = parseOptionalEnum(body.status, QUESTION_STATUSES);
  if (status === null) {
    return ctx.json({ error: `status must be ${QUESTION_STATUSES.join(", ")}`, code: "invalid_status" }, 400, ctx.origin, ctx.log);
  }
  if (body.stem !== undefined && typeof body.stem !== "string") {
    return ctx.json({ error: "stem must be a string", code: "invalid_stem" }, 400, ctx.origin, ctx.log);
  }
  if (body.options !== undefined && (!Array.isArray(body.options) || body.options.some((o: unknown) => typeof o !== "string"))) {
    return ctx.json({ error: "options must be an array of strings", code: "invalid_options" }, 400, ctx.origin, ctx.log);
  }
  if (body.correct !== undefined && (!Array.isArray(body.correct) || body.correct.some((c: unknown) => !Number.isInteger(c)))) {
    return ctx.json({ error: "correct must be an array of option indices", code: "invalid_correct" }, 400, ctx.origin, ctx.log);
  }
  if (body.tags !== undefined && body.tags !== null && (!Array.isArray(body.tags) || body.tags.some((t: unknown) => typeof t !== "string"))) {
    return ctx.json({ error: "tags must be an array of strings", code: "invalid_tags" }, 400, ctx.origin, ctx.log);
  }
  for (const field of ["explanation", "difficulty", "chapter", "parentQId"] as const) {
    if (body[field] !== undefined && body[field] !== null && typeof body[field] !== "string") {
      return ctx.json({ error: `${field} must be a string or null`, code: `invalid_${field}` }, 400, ctx.origin, ctx.log);
    }
  }
  for (const field of ["questionType", "itemIndex"] as const) {
    if (body[field] !== undefined && (!Number.isInteger(body[field]) || body[field] < 0)) {
      return ctx.json({ error: `${field} must be a non-negative integer`, code: `invalid_${field}` }, 400, ctx.origin, ctx.log);
    }
  }
  const candidate: SourceQuestion = {
    id: questionId ?? null,
    stem: body.stem ?? "",
    options: body.options ?? [],
    correct: body.correct ?? [],
    explanation: body.explanation ?? null,
    tags: body.tags ?? null,
    difficulty: body.difficulty ?? null,
    chapter: body.chapter ?? null,
    parentQId: body.parentQId ?? null,
    questionType: body.questionType ?? 0,
    itemIndex: body.itemIndex ?? 0,
    status: status ?? "draft",
  };

  if (ctx.request.method === "POST") {
    // The same rules the backfill uses, so the editor cannot store a row the
    // importer would have rejected.
    const invalid = validateQuestion(candidate);
    if (invalid) return ctx.json({ error: "This question cannot be saved as it stands", code: invalid }, 400, ctx.origin, ctx.log);
    const nowMs = ctx.now();
    const rowId = `q-${crypto.randomUUID()}`;
    await bankDb
      .prepare(
        `INSERT INTO ${table} (id, stem, options, correct, multiple, explanation, tags, difficulty, chapter, parent_q_id, question_type, item_index, status, created_at, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        rowId,
        candidate.stem,
        JSON.stringify(candidate.options),
        JSON.stringify(candidate.correct),
        candidate.correct.length > 1 ? 1 : 0,
        candidate.explanation ?? null,
        candidate.tags ? JSON.stringify(candidate.tags) : null,
        candidate.difficulty ?? null,
        candidate.chapter ?? null,
        candidate.parentQId ?? null,
        Number(candidate.questionType ?? 0),
        Number(candidate.itemIndex ?? 0),
        candidate.status ?? "draft",
        nowMs,
        nowMs,
        ctx.userId,
      )
      .run();
    invalidateBankCount(bank.db_binding, table);
    await ctx.auditLog(ctx.env, ctx.userId ?? "", "question_bank_question_create", rowId, { bankId: bank.id }, ctx.log);
    return ctx.json({ question: { ...candidate, id: rowId } }, 201, ctx.origin, ctx.log);
  }

  if (ctx.request.method === "PATCH" && questionId) {
    const existing = await bankDb.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(questionId).first<any>();
    if (!existing) return ctx.json({ error: "Question not found" }, 404, ctx.origin, ctx.log);
    const invalid = validateQuestion(candidate);
    if (invalid) return ctx.json({ error: "This question cannot be saved as it stands", code: invalid }, 400, ctx.origin, ctx.log);
    // A source's numbers belong to the source: an edit never rewrites them.
    // Guarded on the snapshot read above: the editor's copy replaces
    // every editable column, so a bare WHERE id = ? let a stale save
    // overwrite an edit that landed in between — a stem-typo fix racing
    // an answer-key correction restored the wrong key, and one racing a
    // withdrawal republished the question, both answering ok. The
    // snapshot fields (not updated_at alone) are the guard, so a race
    // inside the same millisecond is still caught; IS keeps NULL text
    // fields comparable. Columns the edit never rewrites — the source's
    // numbers — are not guarded, so refreshing them lands beside it.
    const updated = await bankDb
      .prepare(
        `UPDATE ${table} SET stem = ?, options = ?, correct = ?, multiple = ?, explanation = ?, tags = ?, difficulty = ?, chapter = ?, parent_q_id = ?, question_type = ?, item_index = ?, status = ?, updated_at = ?, updated_by = ?
         WHERE id = ? AND stem IS ? AND options IS ? AND correct IS ? AND multiple IS ? AND explanation IS ? AND tags IS ?
           AND difficulty IS ? AND chapter IS ? AND parent_q_id IS ? AND question_type IS ? AND item_index IS ?
           AND status IS ? AND updated_at IS ? AND updated_by IS ?`,
      )
      .bind(
        candidate.stem,
        JSON.stringify(candidate.options),
        JSON.stringify(candidate.correct),
        candidate.correct.length > 1 ? 1 : 0,
        candidate.explanation ?? null,
        candidate.tags ? JSON.stringify(candidate.tags) : null,
        candidate.difficulty ?? null,
        candidate.chapter ?? null,
        candidate.parentQId ?? null,
        Number(candidate.questionType ?? 0),
        Number(candidate.itemIndex ?? 0),
        candidate.status ?? "draft",
        ctx.now(),
        ctx.userId,
        questionId,
        existing.stem,
        existing.options,
        existing.correct,
        existing.multiple ?? null,
        existing.explanation ?? null,
        existing.tags ?? null,
        existing.difficulty ?? null,
        existing.chapter ?? null,
        existing.parent_q_id ?? null,
        existing.question_type ?? null,
        existing.item_index ?? null,
        existing.status,
        existing.updated_at,
        existing.updated_by ?? null,
      )
      .run();
    if (((updated as any)?.meta?.changes ?? 0) === 0) {
      // Zero rows: the question moved under the edit, or it is gone.
      // Re-read to tell the two apart — gone keeps the 404 the initial
      // read would have answered; changed refuses with nothing written
      // and no audit, so the editor reloads and re-applies.
      const still = await bankDb.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(questionId).first<any>();
      if (!still) return ctx.json({ error: "Question not found" }, 404, ctx.origin, ctx.log);
      return ctx.json(
        { error: "This question changed since you read it. Reload it and re-apply your edit.", code: "question_changed" },
        409,
        ctx.origin,
        ctx.log,
      );
    }
    invalidateBankCount(bank.db_binding, table);
    await ctx.auditLog(ctx.env, ctx.userId ?? "", "question_bank_question_update", questionId, { bankId: bank.id }, ctx.log);
    return ctx.json({ question: { ...candidate, id: questionId } }, 200, ctx.origin, ctx.log);
  }

  return ctx.json({ error: "Not found" }, 404, ctx.origin, ctx.log);
}

/* ── Student read path ──────────────────────────────────────────────────────
 *
 * A student sees the banks that are open, the published questions in one bank,
 * and their own result for the question they just answered.
 *
 * Three rules carried from the spec:
 *  - answer isolation is an exam rule, not a tutor rule (his decision): an
 *    explicit `?mode=tutor` list carries each question's correct answers and
 *    explanation so the quiz view can give instant feedback without a
 *    grading round-trip, while `?mode=exam` — and a missing mode, the
 *    exam-safe default — never selects or returns any answer field. The
 *    answer route still grades and records every submitted answer
 *    server-side in both modes;
 *  - the source's pass rate is shown after answering, labelled as the source's.
 *    It is never presented as this student's performance, and it never mixes
 *    with it;
 *  - a student's own rate is computed for the bank they are sitting, filtered
 *    by bank_id. Stats are per bank by his decision, so there is no cross-bank
 *    figure to compute, and none is offered.
 *  - a bank belongs to a cohort (migration 0038), and a student sees only
 *    their own cohort's banks. The scope is the request's cohort and nothing
 *    the request names: `?cohort=all` is the staff view on the admin routes
 *    and is never honoured here, so a student cannot widen their own list.
 *    A bank in another cohort answers 404, the same as a bank that does not
 *    exist, so the difference does not leak which ids exist elsewhere.
 */

/** Published-question counts per bank, cached a minute per isolate. The
 *  list used to run one COUNT per open bank on every student load; a count
 *  that lags a publish by under a minute is the same freshness the content
 *  version stamp already promises. Failures are not cached: an unavailable
 *  bank must say so on the next load, not for a minute. */
const bankCountCache = new Map<string, { count: number; at: number }>();
const bankTopicsCache = new Map<string, { payload: unknown; at: number }>();
/** Filtered totals (and, for random order, the matching id list) per bank.
 *  The student page used to carry `COUNT(*) OVER ()`, which reads every
 *  matching row to report a total nobody pages by: measured on a
 *  5,000-question bank, one 20-question page cost 20,001 rows_read against
 *  20 for the plain page. The total changes only when questions publish,
 *  so it rides the same one-minute window as the bank counts; random order
 *  samples from the cached ids instead of `ORDER BY RANDOM()` sorting the
 *  whole bank per request (10,000 rows_read for the same page). */
const bankFilterCache = new Map<string, { total: number; ids?: string[]; at: number }>();
export const BANK_COUNT_CACHE_MS = 60_000;

/** A question write in this isolate drops the cached count at once, so a
 *  withdrawal or publish through the editor/backfill is reflected on the
 *  next list load here. Other isolates still lag by under the cache
 *  window — the question itself is unlisted and unanswerable everywhere
 *  immediately; only the count is eventually consistent. */
function invalidateBankCount(dbBinding: string, tableName: string): void {
  bankCountCache.delete(`${dbBinding}:${tableName}`);
  bankCountCache.delete(`${dbBinding}:${tableName}:all`);
  bankTopicsCache.delete(`${dbBinding}:${tableName}:topics`);
  const prefix = `${dbBinding}:${tableName}:filter:`;
  for (const key of bankFilterCache.keys()) if (key.startsWith(prefix)) bankFilterCache.delete(key);
}

/** The filtered total for one student-page filter set, coalesced and cached
 *  for the bank-count window. `ids` is filled only when a random-order
 *  request needs the sampling pool; a total-only entry upgrades in place. */
async function bankFilterEntry(
  bankDb: D1Database,
  bank: QuestionBankRow,
  filterKey: string,
  where: string,
  binds: unknown[],
  nowMs: number,
  needIds: boolean,
): Promise<{ total: number; ids?: string[] }> {
  const cacheKey = `${bank.db_binding}:${bank.table_name}:filter:${filterKey}`;
  const hit = bankFilterCache.get(cacheKey);
  if (hit && nowMs - hit.at < BANK_COUNT_CACHE_MS && (!needIds || hit.ids)) return hit;
  return coalesce(`bank-filter|${cacheKey}|${needIds ? "ids" : "total"}`, async () => {
    const filled = bankFilterCache.get(cacheKey);
    if (filled && nowMs - filled.at < BANK_COUNT_CACHE_MS && (!needIds || filled.ids)) return filled;
    let entry: { total: number; ids?: string[]; at: number };
    if (needIds) {
      const rows = await bankDb.prepare(`SELECT id FROM ${bank.table_name} WHERE ${where}`).bind(...binds).all<{ id: string }>();
      const ids = (rows.results ?? []).map((r) => String(r.id));
      entry = { total: ids.length, ids, at: nowMs };
    } else {
      const row = await bankDb.prepare(`SELECT COUNT(*) AS n FROM ${bank.table_name} WHERE ${where}`).bind(...binds).first<{ n: number }>();
      entry = { total: Number(row?.n ?? 0), at: nowMs };
    }
    if (bankFilterCache.size > 500) bankFilterCache.clear();
    bankFilterCache.set(cacheKey, entry);
    return entry;
  });
}

/**
 * The paid-bank gate. A bank with `paid_pack_id` set is paid content in
 * another shape: the same entitlement that opens the pack (a direct pack
 * grant, or a live plan bundling it) opens the bank, and nobody else does.
 * Staff read across, as they do for packs. A guest holds no grants, and
 * neither guest nor unentitled student is told why: the refusal is the
 * missing-bank 404 (see bankPaidRefusal).
 *
 * Returns the pack ids this caller may open, or null when every bank is
 * open to them (staff, or no paid bank in the set), so a list resolves
 * entitlements once instead of once per bank. No paid bank in the set means
 * no entitlement query at all: an instance that sells nothing pays nothing.
 */
async function allowedPaidPacks(ctx: QuestionBankCtx, db: D1Database, banks: QuestionBankRow[]): Promise<Set<string> | null> {
  if (ctx.isAdmin || ctx.isStaff) return null;
  if (!banks.some((bank) => bank.paid_pack_id)) return null;
  if (!ctx.entitlementUserId) return new Set();
  const rows = await readEntitlementsForUser(db, ctx.entitlementUserId, ctx.entitlementCohort ?? ctx.cohort, ctx.entitlementSemester ?? ctx.semester ?? null);
  return resolveAccess(rows, ctx.billing ?? EMPTY_BILLING, ctx.now()).packs;
}

function bankPaidRefusal(ctx: QuestionBankCtx, bank: QuestionBankRow, allowed: Set<string> | null): Response | null {
  if (!bank.paid_pack_id || allowed === null || allowed.has(bank.paid_pack_id)) return null;
  // The same 404 a missing, closed or out-of-scope bank answers. The
  // student list omits a bank this caller cannot open and this door
  // shows no purchase prompt, so a distinct 403 would only confirm to
  // anyone probing ids that the paid bank exists.
  return ctx.json({ error: "Bank not found" }, 404, ctx.origin, ctx.log);
}

async function openBanksForStudent(ctx: QuestionBankCtx): Promise<Response> {
  const db = questionBankDb(ctx.env, "DB");
  if (!db) return ctx.json({ error: "Question banks are not available on this instance", code: "no_binding" }, 500, ctx.origin, ctx.log);
  const scope = bankCohortScope(ctx);
  const rows = await db.prepare(`SELECT * FROM question_banks WHERE status = 'open'${scope.clause} ORDER BY name`).bind(...scope.params).all<QuestionBankRow>();
  // A paid bank the caller cannot open is omitted, not redacted — the same
  // rule manifests follow for paid packs. Its name and count are contents
  // in miniature, and counting it would spend a D1 read on a bank that is
  // not theirs to see.
  const allowed = await allowedPaidPacks(ctx, db, rows.results ?? []);
  const visible = (rows.results ?? []).filter(
    (row) => bankVisibleToSemester(row, ctx) && (!row.paid_pack_id || allowed === null || allowed.has(row.paid_pack_id)),
  );
  const banks = await Promise.all(
    visible.map(async (row) => {
      const bankDb = questionBankDb(ctx.env, row.db_binding);
      let count = 0;
      // A bank we could not count is not a bank with nothing in it. If the
      // table is missing or the read fails, say unavailable rather than
      // offering a student "0 questions" for a bank that may hold hundreds.
      let available = false;
      if (bankDb && QUESTION_BANK_TABLE_PATTERN.test(row.table_name)) {
        const cacheKey = `${row.db_binding}:${row.table_name}`;
        const cached = bankCountCache.get(cacheKey);
        if (cached && ctx.now() - cached.at < BANK_COUNT_CACHE_MS) {
          count = cached.count;
          available = true;
        } else {
          // Coalesced like the admin count: one scan per burst, not per caller.
          const counted = await coalesce(`bank-count|${cacheKey}`, async () => {
            const filled = bankCountCache.get(cacheKey);
            if (filled && ctx.now() - filled.at < BANK_COUNT_CACHE_MS) return filled.count;
            const r = await bankDb.prepare(`SELECT COUNT(*) AS n FROM ${row.table_name} WHERE status = 'published'`).first<{ n: number }>();
            const n = Number(r?.n ?? 0);
            if (bankCountCache.size > 500) bankCountCache.clear();
            bankCountCache.set(cacheKey, { count: n, at: ctx.now() });
            return n;
          }).catch(() => null);
          if (counted === null) available = false;
          else { count = counted; available = true; }
        }
      }
      // Never the binding or the table name: a student does not need to know
      // where the rows live, and it is not theirs to see.
      return { id: row.id, slug: row.slug, name: row.name, questions: count, available, paid: !!row.paid_pack_id, semesterId: row.semester_id ?? null };
    }),
  );
  return ctx.json({ banks }, 200, ctx.origin, ctx.log);
}

type StudentBank = { bank: QuestionBankRow; bankDb: D1Database };

/** Resolve a bank a student may sit, or the refusal to send instead. Shared
 *  by the questions list and the topic tree so cohort, semester and paid
 *  gates can never drift between "see the topics" and "sit the questions". */
async function resolveStudentBank(ctx: QuestionBankCtx, id: string): Promise<StudentBank | Response> {
  const db = questionBankDb(ctx.env, "DB");
  if (!db) return ctx.json({ error: "Question banks are not available on this instance", code: "no_binding" }, 500, ctx.origin, ctx.log);
  const bank = await db.prepare("SELECT * FROM question_banks WHERE id = ? AND status = 'open'").bind(id).first<QuestionBankRow>();
  if (!bank || !rowInScope(bank, bankCohortScope(ctx)) || !bankVisibleToSemester(bank, ctx)) return ctx.json({ error: "Bank not found" }, 404, ctx.origin, ctx.log);
  const refusal = bankPaidRefusal(ctx, bank, await allowedPaidPacks(ctx, db, [bank]));
  if (refusal) return refusal;
  const bankDb = questionBankDb(ctx.env, bank.db_binding);
  if (!bankDb || !QUESTION_BANK_TABLE_PATTERN.test(bank.table_name)) {
    return ctx.json({ error: "This bank is not available right now", code: "bank_unavailable" }, 503, ctx.origin, ctx.log);
  }
  return { bank, bankDb };
}

/** Topic trees change only when questions publish; a five-minute isolate
 *  cache keeps the Custom tab's selector from rescanning a whole bank on
 *  every open. Failures are not cached. */
export const BANK_TOPICS_CACHE_MS = 300_000;

async function studentBankTopics(ctx: QuestionBankCtx, id: string): Promise<Response> {
  const resolved = await resolveStudentBank(ctx, id);
  if (resolved instanceof Response) return resolved;
  const { bank, bankDb } = resolved;
  const cacheKey = `${bank.db_binding}:${bank.table_name}:topics`;
  const cached = bankTopicsCache.get(cacheKey);
  if (cached && ctx.now() - cached.at < BANK_TOPICS_CACHE_MS) {
    return ctx.json(cached.payload, 200, ctx.origin, ctx.log);
  }
  try {
    // Coalesced: the grouped scan is the most expensive read on this route
    // (every published row), and a cold isolate used to run it once per
    // concurrent Custom-tab open until the first one landed in the cache.
    const payload = await coalesce(`bank-topics|${cacheKey}`, async () => {
      const filled = bankTopicsCache.get(cacheKey);
      if (filled && ctx.now() - filled.at < BANK_TOPICS_CACHE_MS) return filled.payload;
      // One grouped scan feeds the whole bank selector: chapter is
      // the topic, tags are its subtopics, difficulty rides along for the
      // difficulty pills. Grouping by the tags JSON keeps the row count at
      // distinct combinations instead of one row per question.
      const rows = await bankDb
        .prepare(`SELECT chapter, tags, difficulty, COUNT(*) AS n FROM ${bank.table_name} WHERE status = 'published' GROUP BY chapter, tags, difficulty`)
        .all<{ chapter: string | null; tags: string | null; difficulty: string | null; n: number }>();
      const topics = new Map<string, { name: string; count: number; subtopics: Map<string, number> }>();
      const difficulties = new Map<string, number>();
      let total = 0;
      for (const row of rows.results ?? []) {
        const n = Number(row.n ?? 0);
        total += n;
        const name = row.chapter?.trim() ?? "";
        const topic = topics.get(name) ?? { name, count: 0, subtopics: new Map<string, number>() };
        topic.count += n;
        let tags: string[] = [];
        try {
          const parsed = JSON.parse(row.tags ?? "[]");
          if (Array.isArray(parsed)) tags = parsed.map(String).filter(Boolean);
        } catch { tags = []; }
        for (const tag of tags) topic.subtopics.set(tag, (topic.subtopics.get(tag) ?? 0) + n);
        topics.set(name, topic);
        if (row.difficulty) difficulties.set(row.difficulty, (difficulties.get(row.difficulty) ?? 0) + n);
      }
      const payload = {
        bank: { id: bank.id, name: bank.name, slug: bank.slug },
        total,
        topics: [...topics.values()]
          .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
          .map((topic) => ({
            name: topic.name,
            count: topic.count,
            subtopics: [...topic.subtopics.entries()]
              .map(([name, count]) => ({ name, count }))
              .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
          })),
        difficulties: [...difficulties.entries()].map(([name, count]) => ({ name, count })),
      };
      if (bankTopicsCache.size > 200) bankTopicsCache.clear();
      bankTopicsCache.set(cacheKey, { payload, at: ctx.now() });
      return payload;
    });
    return ctx.json(payload, 200, ctx.origin, ctx.log);
  } catch {
    return ctx.json({ error: "This bank is not available right now", code: "bank_unavailable" }, 503, ctx.origin, ctx.log);
  }
}

async function studentQuestions(ctx: QuestionBankCtx, id: string): Promise<Response> {
  const resolved = await resolveStudentBank(ctx, id);
  if (resolved instanceof Response) return resolved;
  const { bank, bankDb } = resolved;
  // Same refusal as the admin list: a present-but-unusable
  // page/limit is a 400, never a clamped window answering ok.
  // Absent keeps 1/20.
  const pageParam = parseIntParam(ctx.url.searchParams.get("page"), 1, 100000);
  if (pageParam === null) return ctx.json({ error: "page must be an integer from 1 to 100000", code: "invalid_page" }, 400, ctx.origin, ctx.log);
  const limitParam = parseIntParam(ctx.url.searchParams.get("limit"), 1, 50);
  if (limitParam === null) return ctx.json({ error: "limit must be an integer from 1 to 50", code: "invalid_limit" }, 400, ctx.origin, ctx.log);
  const page = pageParam ?? 1;
  const limit = limitParam ?? 20;
  // Custom-test filters from the topic selector. Repeated params, because
  // chapter and tag names may themselves contain commas. Bounded so a
  // crafted URL cannot turn into an unbounded bind list.
  const chapters = [...new Set(ctx.url.searchParams.getAll("chapter"))].sort();
  const tags = [...new Set(ctx.url.searchParams.getAll("tag"))].sort();
  // Past the bound the extra filters used to drop silently, so the
  // test quietly covered fewer topics than picked. Refuse instead.
  if (chapters.length > 100 || tags.length > 100) {
    return ctx.json({ error: "Too many filters — at most 100 chapter and 100 tag filters", code: "too_many_filters" }, 400, ctx.origin, ctx.log);
  }
  const difficulty = ctx.url.searchParams.get("difficulty");
  // Absent is every difficulty; difficulty= used to drop the filter and
  // build the custom test from all difficulties answering ok.
  if (difficulty !== null && !difficulty.trim()) {
    return ctx.json({ error: "difficulty must name a difficulty or be omitted", code: "invalid_difficulty" }, 400, ctx.origin, ctx.log);
  }
  // Absent is sequential; order=randm used to serve sequential
  // questions answering ok, a custom test in an order nobody picked.
  const order = parseOptionalEnum(ctx.url.searchParams.get("order") ?? undefined, ["sequential", "random"] as const);
  if (order === null) return ctx.json({ error: "order must be sequential or random", code: "invalid_order" }, 400, ctx.origin, ctx.log);
  const random = order === "random";
  // The one param that decides whether the answer key rides along. Only an
  // exact, single `mode=tutor` earns it: absent is the exam-safe default
  // (older clients, and any caller that does not name a mode, get no
  // answers), `mode=exam` is the timed sitting, and anything else present —
  // a typo, a case variant, a duplicated param naming both — is refused
  // rather than guessed at, the same contract order/difficulty keep. The
  // cohort/semester/paid gates already ran in resolveStudentBank above, so
  // tutor mode widens nothing about who may sit the bank.
  const modeParams = ctx.url.searchParams.getAll("mode");
  const mode = modeParams.length > 1 ? null : parseOptionalEnum(modeParams[0], ["tutor", "exam"] as const);
  if (mode === null) return ctx.json({ error: "mode must be tutor or exam", code: "invalid_mode" }, 400, ctx.origin, ctx.log);
  const tutor = mode === "tutor";
  const clauses = ["status = 'published'"];
  const binds: unknown[] = [];
  if (chapters.length > 0) {
    // The empty string is the selector's "uncategorized" topic.
    const named = chapters.filter(Boolean);
    const parts: string[] = [];
    if (named.length > 0) {
      parts.push(`TRIM(chapter) IN (${named.map(() => "?").join(", ")})`);
      binds.push(...named);
    }
    if (chapters.includes("")) parts.push("(chapter IS NULL OR TRIM(chapter) = '')");
    clauses.push(`(${parts.join(" OR ")})`);
  }
  if (tags.length > 0) {
    clauses.push(`EXISTS (SELECT 1 FROM json_each(tags) WHERE value IN (${tags.map(() => "?").join(", ")}))`);
    binds.push(...tags);
  }
  if (difficulty) {
    clauses.push("TRIM(difficulty) = ?");
    binds.push(difficulty);
  }
  const where = clauses.join(" AND ");
  const filterKey = JSON.stringify([chapters, tags, difficulty ?? ""]);
  // Exam-safe by construction: outside tutor mode the key columns are not
  // even selected, so no later mapping slip can leak them into the payload.
  const cols = `id, stem, options, chapter, tags, difficulty, multiple, min_select, max_select, parent_q_id, question_type, item_index${tutor ? ", correct, explanation" : ""}`;
  try {
    // No window count and no ORDER BY RANDOM(): both read every matching
    // row per page (20,001 / 10,000 rows_read measured on a 5,000-question
    // bank for a 20-question page, against 20 for the plain page). The
    // total rides the one-minute filter cache; random order samples ids
    // from that cache and fetches just those rows by primary key.
    let pageRows: any[];
    let total: number;
    if (random) {
      const entry = await bankFilterEntry(bankDb, bank, filterKey, where, binds, ctx.now(), true);
      total = entry.total;
      const pool = [...(entry.ids ?? [])];
      pageRows = [];
      // Sample without replacement; a question withdrawn since the id list
      // was cached is filtered on fetch, and one top-up round refills.
      for (let round = 0; round < 2 && pageRows.length < limit && pool.length; round += 1) {
        const want = Math.min(limit - pageRows.length, pool.length);
        const picked: string[] = [];
        for (let i = 0; i < want; i += 1) {
          const j = Math.floor(Math.random() * pool.length);
          picked.push(pool[j]);
          pool[j] = pool[pool.length - 1];
          pool.pop();
        }
        const fetched = await bankDb
          .prepare(`SELECT ${cols}, status FROM ${bank.table_name} WHERE id IN (${picked.map(() => "?").join(", ")})`)
          .bind(...picked)
          .all<any>();
        const byId = new Map((fetched.results ?? []).map((r) => [String(r.id), r]));
        for (const pickedId of picked) {
          const row = byId.get(pickedId);
          if (row && row.status === "published") pageRows.push(row);
        }
      }
    } else {
      const [entry, rows] = await Promise.all([
        bankFilterEntry(bankDb, bank, filterKey, where, binds, ctx.now(), false),
        bankDb
          .prepare(`SELECT ${cols} FROM ${bank.table_name} WHERE ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
          .bind(...binds, limit, (page - 1) * limit)
          .all<any>(),
      ]);
      total = entry.total;
      pageRows = rows.results ?? [];
    }
    const rows = { results: pageRows };
    return ctx.json(
      {
        bank: { id: bank.id, name: bank.name, slug: bank.slug },
        questions: (rows.results ?? []).map((r) => {
          let options: string[] = [];
          let questionTags: string[] = [];
          try {
            const parsed = JSON.parse(r.options);
            if (Array.isArray(parsed)) options = parsed.map(String);
          } catch {
            options = [];
          }
          try {
            const parsed = JSON.parse(r.tags ?? "[]");
            if (Array.isArray(parsed)) questionTags = parsed.map(String);
          } catch {
            questionTags = [];
          }
          // Tutor only: the key and explanation ride with the question so
          // feedback is instant. In exam mode (and with no mode named) the
          // fields are absent from the payload entirely — not null, not
          // empty — and the columns were never selected above.
          let tutorKey: { correctAnswers: number[]; explanation: string | null } | null = null;
          if (tutor) {
            let correctAnswers: number[] = [];
            try {
              const parsed = JSON.parse(r.correct);
              if (Array.isArray(parsed)) correctAnswers = parsed.filter((n: unknown) => Number.isInteger(n));
            } catch {
              correctAnswers = [];
            }
            tutorKey = { correctAnswers, explanation: r.explanation ?? null };
          }
          return {
            id: r.id,
            stem: r.stem,
            options,
            chapter: r.chapter,
            tags: questionTags,
            difficulty: r.difficulty,
            multiple: !!r.multiple,
            minSelect: r.min_select ?? undefined,
            maxSelect: r.max_select ?? undefined,
            parentQId: r.parent_q_id,
            questionType: r.question_type,
            itemIndex: r.item_index,
            ...(tutorKey ?? {}),
          };
        }),
        // Echo the mode the payload was built under, so a client can tell a
        // tutor payload from an exam-safe one without inferring it.
        mode: tutor ? "tutor" : "exam",
        total,
        page,
        limit,
      },
      200,
      ctx.origin,
      ctx.log,
    );
  } catch {
    // Not an empty bank: a bank we could not read is unavailable, and the
    // screen must say that rather than show a student "no questions yet".
    return ctx.json({ error: "This bank is not available right now", code: "bank_unavailable" }, 503, ctx.origin, ctx.log);
  }
}

/** POST /v1/question-banks/:id/answer — grade one question and record it. */
/** Most indices one answer may name. A multi-select question has a handful
 *  of options; past this the list is not an answer, it is stored bulk. */
export const MAX_CHOSEN_INDICES = 32;

async function answerQuestion(ctx: QuestionBankCtx, id: string): Promise<Response> {
  // One D1 row per answer plus a stats read: metered per user and against
  // the same daily ingest cap attempts/reviews pay into, before any query.
  // This route previously carried no meter at all, so it was a way around
  // that cap one answer at a time.
  if (ctx.userId && !rateLimitUser(ctx.userId, "bank_answer_user")) {
    return ctx.json({ error: "Too many requests" }, 429, ctx.origin, ctx.log);
  }
  const db = questionBankDb(ctx.env, "DB");
  if (!db) return ctx.json({ error: "Question banks are not available on this instance", code: "no_binding" }, 500, ctx.origin, ctx.log);
  // Autosubmit grades on the tap, so this route is latency-critical: the
  // daily-cap read, the registry row and the body parse are independent
  // and run together instead of as three sequential round-trips. The cap
  // is only READ here — the bump still happens after a graded answer, so
  // a refused (unentitled/invalid) answer spends nothing.
  const [ingestOk, bank, body] = await Promise.all([
    dailyWriteCountOk(ctx.env, "ingest", planLimits().ingestDailyWriteCap),
    db.prepare("SELECT * FROM question_banks WHERE id = ? AND status = 'open'").bind(id).first<QuestionBankRow>(),
    ctx.readJson(ctx.request).catch(bodyFallback({})),
  ]);
  if (!ingestOk) {
    return ctx.json({ error: "Daily ingest limit reached", code: "ingest_daily_cap" }, 429, ctx.origin, ctx.log);
  }
  if (!bank || !rowInScope(bank, bankCohortScope(ctx)) || !bankVisibleToSemester(bank, ctx)) return ctx.json({ error: "Bank not found" }, 404, ctx.origin, ctx.log);
  // Before any grading or attempt write: an unentitled answer must not
  // reach the answer key, and must not spend the daily ingest cap either.
  const refusal = bankPaidRefusal(ctx, bank, await allowedPaidPacks(ctx, db, [bank]));
  if (refusal) return refusal;
  const bankDb = questionBankDb(ctx.env, bank.db_binding);
  if (!bankDb || !QUESTION_BANK_TABLE_PATTERN.test(bank.table_name)) {
    return ctx.json({ error: "This bank is not available right now", code: "bank_unavailable" }, 503, ctx.origin, ctx.log);
  }
  const questionId = typeof (body as any)?.questionId === "string" ? (body as any).questionId : "";
  const chosen = Array.isArray((body as any)?.chosen) ? (body as any).chosen.map(Number) : [];
  if (!questionId) return ctx.json({ error: "questionId is required", code: "invalid_answer" }, 400, ctx.origin, ctx.log);
  if (!chosen.length || chosen.length > MAX_CHOSEN_INDICES || chosen.some((n: number) => !Number.isInteger(n) || n < 0 || n > 10_000)) {
    return ctx.json({ error: "chosen must be a non-empty list of answer indices", code: "invalid_answer" }, 400, ctx.origin, ctx.log);
  }
  const row = await bankDb.prepare(`SELECT id, correct, explanation, ppl_taken, corr_taken, source_pass_rate FROM ${bank.table_name} WHERE id = ? AND status = 'published'`).bind(questionId).first<any>();
  if (!row) return ctx.json({ error: "Question not found", code: "question_missing" }, 404, ctx.origin, ctx.log);
  let correct: number[] = [];
  try {
    const parsed = JSON.parse(row.correct);
    if (Array.isArray(parsed)) correct = parsed.map(Number);
  } catch {
    correct = [];
  }
  const isCorrect = correct.length === chosen.length && correct.every((c) => chosen.includes(c));

  // No CREATE TABLE here: migration 0045 owns this table, and a DDL
  // statement on every answer was a write-shaped cost on the hot path.
  //
  // This student's own rate, for THIS bank only. Per-bank stats are his
  // decision, so there is no merged figure to compute and none is returned.
  // The rate used to be a COUNT/SUM over every attempt the student had ever
  // made in the bank — a student 2,000 answers in paid ~2,000 rows read to
  // answer one more question, and the total for a bank session grew with
  // the square of its length. The counter row (migration 0054) moves with
  // the attempt insert in one batch and answers in one row: +1 write,
  // -N reads per answer. A Worker deployed ahead of 0054 has no counter
  // table; the batch rolls back whole, so the fallback re-inserts the
  // attempt and pays the old aggregate until the migration lands.
  const attemptInsert = () =>
    db
      .prepare("INSERT INTO question_bank_attempts (id, user_id, bank_id, question_id, chosen, correct, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(`qba-${crypto.randomUUID()}`, ctx.userId ?? "", bank.id, questionId, JSON.stringify(chosen), isCorrect ? 1 : 0, ctx.now());
  let mine: { n: number; ok: number | null } | null = null;
  let recorded = false;
  try {
    const applied = await db.batch<any>([
      attemptInsert(),
      db
        .prepare(
          `INSERT INTO question_bank_attempt_stats (user_id, bank_id, answered, correct_count)
           VALUES (?, ?, 1, ?)
           ON CONFLICT(user_id, bank_id) DO UPDATE SET
             answered = answered + 1,
             correct_count = correct_count + excluded.correct_count
           RETURNING answered AS n, correct_count AS ok`,
        )
        .bind(ctx.userId ?? "", bank.id, isCorrect ? 1 : 0),
    ]);
    recorded = true;
    mine = (applied[1]?.results?.[0] as { n: number; ok: number | null } | undefined) ?? null;
  } catch {
    recorded = false;
  }
  if (!recorded) {
    await attemptInsert().run();
    mine = await db
      .prepare("SELECT COUNT(*) AS n, SUM(correct) AS ok FROM question_bank_attempts WHERE user_id = ? AND bank_id = ?")
      .bind(ctx.userId ?? "", bank.id)
      .first<{ n: number; ok: number | null }>();
  }
  // Advisory ledger only: deferring it past the response takes a whole
  // D1 round-trip off the autosubmit path. The isolate cache inside
  // bumpDailyCounter still moves when the bump lands, and the cap check
  // above reads through that cache, so rapid-fire answers stay counted.
  if (ctx.waitUntil) ctx.waitUntil(bumpDailyCounter(ctx.env, "ingest", 1));
  else await bumpDailyCounter(ctx.env, "ingest", 1);

  return ctx.json(
    {
      correct: isCorrect,
      correctAnswers: correct,
      explanation: row.explanation ?? null,
      // The source's number, labelled as the source's. Shown after answering,
      // never before, and never presented as this student's performance.
      source: row.source_pass_rate != null
        ? { passRate: Number(row.source_pass_rate), sample: row.ppl_taken != null ? Number(row.ppl_taken) : null }
        : null,
      bankStats: { answered: Number(mine?.n ?? 0), correct: Number(mine?.ok ?? 0) },
    },
    200,
    ctx.origin,
    ctx.log,
  );
}

/**
 * Student routes (/v1/question-banks*). Returns null for anything it does not
 * own. Admin-only routes live under /v1/admin/question-banks and never here.
 */
export async function handleQuestionBankStudentRoutes(ctx: QuestionBankCtx): Promise<Response | null> {
  const path = ctx.url.pathname;
  if (!pathUnder(path, "/v1/question-banks")) return null;
  if (ctx.request.method === "GET" && ctx.userId && !rateLimitUser(ctx.userId, "bank_read_user")) {
    return ctx.json({ error: "Too many requests" }, 429, ctx.origin, ctx.log);
  }
  const listMatch = path === "/v1/question-banks" && ctx.request.method === "GET";
  if (listMatch) return openBanksForStudent(ctx);
  const topicsMatch = path.match(/^\/v1\/question-banks\/([A-Za-z0-9_-]{1,64})\/topics$/);
  if (topicsMatch && ctx.request.method === "GET") return studentBankTopics(ctx, topicsMatch[1]);
  const questionsMatch = path.match(/^\/v1\/question-banks\/([A-Za-z0-9_-]{1,64})\/questions$/);
  if (questionsMatch && ctx.request.method === "GET") return studentQuestions(ctx, questionsMatch[1]);
  const answerMatch = path.match(/^\/v1\/question-banks\/([A-Za-z0-9_-]{1,64})\/answer$/);
  if (answerMatch && ctx.request.method === "POST") return answerQuestion(ctx, answerMatch[1]);
  return ctx.json({ error: "Not found" }, 404, ctx.origin, ctx.log);
}

/**
 * Admin routes for the registry. Returns null for anything it does not own, so
 * the caller can fall through.
 */
export async function handleQuestionBankRoutes(ctx: QuestionBankCtx): Promise<Response | null> {
  const path = ctx.url.pathname;
  if (!pathUnder(path, "/v1/admin/question-banks")) return null;
  if (!ctx.isAdmin) return ctx.json({ error: "Forbidden" }, 403, ctx.origin, ctx.log);
  if (path === "/v1/admin/question-banks" && ctx.request.method === "GET") return listBanks(ctx);
  if (path === "/v1/admin/question-banks" && ctx.request.method === "POST") return createBank(ctx);
  const one = path.match(/^\/v1\/admin\/question-banks\/([A-Za-z0-9_-]{1,64})$/);
  if (one && ctx.request.method === "PATCH") return updateBank(ctx, one[1]);
  const questionsMatch = path.match(/^\/v1\/admin\/question-banks\/([A-Za-z0-9_-]{1,64})\/questions(?:\/([A-Za-z0-9_-]{1,64}))?$/);
  if (questionsMatch) return questions(ctx, questionsMatch[1], questionsMatch[2] ?? null);
  const backfillMatch = path.match(/^\/v1\/admin\/question-banks\/([A-Za-z0-9_-]{1,64})\/backfill\/(preview|apply)$/);
  if (backfillMatch && ctx.request.method === "POST") return backfill(ctx, backfillMatch[1], backfillMatch[2] === "apply");
  return ctx.json({ error: "Not found" }, 404, ctx.origin, ctx.log);
}
