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
}

export interface QuestionBankCtx {
  request: Request;
  env: any;
  url: URL;
  origin: string;
  log: any;
  isAdmin: boolean;
  userId: string | null;
  json: (payload: unknown, status?: number, origin?: string, log?: any) => Response;
  readJson: (req: Request) => Promise<any>;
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
}

/** Table names a bank may own. Deliberately narrow: the name reaches SQL. */
export const QUESTION_BANK_TABLE_PATTERN = /^bank_[a-z0-9_]{1,40}$/;
/** Slugs are the stable, human-typed handle for a bank. */
export const QUESTION_BANK_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,40}$/;
export const QUESTION_BANK_STATUSES = ["draft", "open", "closed"] as const;

/**
 * The D1 bindings this Worker actually has, read from the environment rather
 * than a list in code: a binding that is not deployed cannot be used, and a
 * list in code would drift from the configuration.
 */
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

/** Test seam: the schema is created by migrations in production. */
export async function ensureQuestionBankSchema(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS question_banks (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        db_binding TEXT NOT NULL DEFAULT 'DB',
        table_name TEXT NOT NULL,
        media_prefix TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        created_by TEXT
      )`,
    )
    .run();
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
      -- Sets: the parent question, the set variant, and the position parsed
      -- from the "Item N of M" marker (0 when the bank does not use one).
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
    `CREATE INDEX IF NOT EXISTS ${tableName}_status ON ${tableName}(status, updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS ${tableName}_source ON ${tableName}(source_bank, source_id)`,
    `CREATE INDEX IF NOT EXISTS ${tableName}_parent ON ${tableName}(parent_q_id, item_index)`,
  ];
}

/** How many questions a bank holds. A missing table reads as 0, because a bank
 *  whose table was dropped by hand should show as empty, not break the list. */
async function questionCount(db: D1Database, tableName: string): Promise<number> {
  if (!QUESTION_BANK_TABLE_PATTERN.test(tableName)) return 0;
  try {
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${tableName}`).first<{ n: number }>();
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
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
}

/**
 * POST /v1/admin/question-banks
 *
 * Refusals are specific on purpose: an admin who typed a binding the Worker
 * does not have needs to know which ones exist, not that "something was
 * invalid".
 */
async function createBank(ctx: QuestionBankCtx): Promise<Response> {
  const body = ((await ctx.readJson(ctx.request).catch(() => ({}))) ?? {}) as CreateBody;
  const slug = typeof body.slug === "string" ? body.slug.trim().toLowerCase() : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const dbBinding = typeof body.dbBinding === "string" && body.dbBinding.trim() ? body.dbBinding.trim() : "DB";
  // Not lower-cased on the way in: an admin who typed a name with capitals
  // gets told the name is wrong, not silently given a different table.
  const tableName = typeof body.tableName === "string" ? body.tableName.trim() : "";
  const mediaPrefix = typeof body.mediaPrefix === "string" && body.mediaPrefix.trim() ? body.mediaPrefix.trim() : null;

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

  const existing = await db.prepare("SELECT id FROM question_banks WHERE slug = ?").bind(slug).first<{ id: string }>();
  if (existing) {
    return ctx.json({ error: `A bank with the slug "${slug}" already exists`, code: "slug_taken" }, 409, ctx.origin, ctx.log);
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
  };
  await db
    .prepare(
      `INSERT INTO question_banks (id, slug, name, db_binding, table_name, media_prefix, status, created_at, updated_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(row.id, row.slug, row.name, row.db_binding, row.table_name, row.media_prefix, row.status, row.created_at, row.updated_at, row.created_by)
    .run();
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
  await ctx.auditLog(ctx.env, ctx.userId ?? "", "question_bank_create", row.id, { slug, tableName, dbBinding }, ctx.log);
  return ctx.json({ bank: { ...publicBank(row), questionCount: 0 } }, 201, ctx.origin, ctx.log);
}

/** GET /v1/admin/question-banks — every registry row, newest first. */
async function listBanks(ctx: QuestionBankCtx): Promise<Response> {
  const bindings = availableD1Bindings(ctx.env);
  const db = questionBankDb(ctx.env, bindings.includes("DB") ? "DB" : (bindings[0] ?? "DB"));
  if (!db) return ctx.json({ error: "No D1 binding is available on this instance", code: "no_binding" }, 500, ctx.origin, ctx.log);
  const rows = await db
    .prepare("SELECT * FROM question_banks ORDER BY created_at DESC")
    .all<QuestionBankRow>();
  const banks = await Promise.all(
    (rows.results ?? []).map(async (row) => {
      // Each bank is counted in its own database: the row says which binding,
      // and a bank whose binding is missing counts 0 rather than taking the
      // whole list down with it.
      const bankDb = questionBankDb(ctx.env, row.db_binding);
      const count = bankDb ? await questionCount(bankDb, row.table_name) : 0;
      return { ...publicBank(row), questionCount: count, bindingAvailable: bankDb != null };
    }),
  );
  return ctx.json({ banks, availableBindings: bindings }, 200, ctx.origin, ctx.log);
}

/** PATCH /v1/admin/question-banks/:id — status and name only, for now. */
async function updateBank(ctx: QuestionBankCtx, id: string): Promise<Response> {
  const body = ((await ctx.readJson(ctx.request).catch(() => ({}))) ?? {}) as { status?: unknown; name?: unknown };
  const db = questionBankDb(ctx.env, "DB");
  if (!db) return ctx.json({ error: "No D1 binding is available on this instance", code: "no_binding" }, 500, ctx.origin, ctx.log);
  const row = await db.prepare("SELECT * FROM question_banks WHERE id = ?").bind(id).first<QuestionBankRow>();
  if (!row) return ctx.json({ error: "Bank not found" }, 404, ctx.origin, ctx.log);
  const nextStatus = typeof body.status === "string" ? body.status : row.status;
  if (!QUESTION_BANK_STATUSES.includes(nextStatus as (typeof QUESTION_BANK_STATUSES)[number])) {
    return ctx.json({ error: "Status must be draft, open or closed", code: "invalid_status" }, 400, ctx.origin, ctx.log);
  }
  const nextName = typeof body.name === "string" && body.name.trim() ? body.name.trim() : row.name;
  await db
    .prepare("UPDATE question_banks SET status = ?, name = ?, updated_at = ? WHERE id = ?")
    .bind(nextStatus, nextName, ctx.now(), id)
    .run();
  await ctx.auditLog(ctx.env, ctx.userId ?? "", "question_bank_update", id, { status: nextStatus }, ctx.log);
  return ctx.json({ bank: publicBank({ ...row, status: nextStatus, name: nextName, updated_at: ctx.now() }) }, 200, ctx.origin, ctx.log);
}

/**
 * Admin routes for the registry. Returns null for anything it does not own, so
 * the caller can fall through.
 */
export async function handleQuestionBankRoutes(ctx: QuestionBankCtx): Promise<Response | null> {
  const path = ctx.url.pathname;
  if (!path.startsWith("/v1/admin/question-banks")) return null;
  if (!ctx.isAdmin) return ctx.json({ error: "Forbidden" }, 403, ctx.origin, ctx.log);
  if (path === "/v1/admin/question-banks" && ctx.request.method === "GET") return listBanks(ctx);
  if (path === "/v1/admin/question-banks" && ctx.request.method === "POST") return createBank(ctx);
  const one = path.match(/^\/v1\/admin\/question-banks\/([A-Za-z0-9_-]{1,64})$/);
  if (one && ctx.request.method === "PATCH") return updateBank(ctx, one[1]);
  return ctx.json({ error: "Not found" }, 404, ctx.origin, ctx.log);
}
