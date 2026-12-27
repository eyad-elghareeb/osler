/**
 * What an operator can learn about a running instance in one request.
 *
 * This is a diagnosis endpoint, not a status page: every field is a code, a
 * number or null, and nothing here throws. A health check that fails when a
 * dependency is down tells the operator nothing about which one went down, so
 * each probe catches its own error and reports it as `ok: false`.
 *
 * The public `/v1/health` is a different thing: it answers "is this instance
 * reachable, and are Google and Turnstile on" for a browser that has not signed
 * in. This one needs an admin session, because the counts are instance data.
 */
import { checkExamsSchema, describeExamsSchema, type ExamsSchemaReport } from "./exams-schema";

export interface InstanceHealth {
  /** Worker build id, when the platform supplies one. */
  version: string | null;
  /** D1 reachable, and the two counts that say whether it holds a real instance. */
  database: { ok: boolean; users: number | null; invites: number | null };
  /** The CONTENT bucket answers a one-object list. */
  storage: { ok: boolean; bound: boolean };
  /**
   * The exams database against `migrations-exams`. `checked: false` means no
   * exams database is bound. A divergence here never fails a request; it means
   * the instance is running behind its migrations and wants an operator.
   */
  examsSchema: ExamsSchemaReport;
  /** Server clock, so a client with a wrong clock can compare. */
  now: number;
}

type HealthEnv = {
  DB?: D1Database;
  EXAMS_DB?: D1Database;
  CONTENT?: R2Bucket;
  CF_VERSION_METADATA?: { id?: string };
};

async function countRows(db: D1Database, table: string): Promise<number | null> {
  try {
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
    return typeof row?.n === "number" ? row.n : null;
  } catch {
    return null;
  }
}

/**
 * The two counts in one statement of scalar subqueries — the health
 * probe paid a statement per table it reports on. A database missing
 * one table keeps the per-table answers through the fallback: users
 * still counts (and `ok` still answers) when invites is the table
 * that is not there yet, exactly as the separate counts behaved.
 */
async function countUsersAndInvites(
  db: D1Database,
): Promise<{ users: number | null; invites: number | null }> {
  try {
    const row = await db
      .prepare(
        "SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM invites) AS invites",
      )
      .first<{ users: number; invites: number }>();
    return {
      users: typeof row?.users === "number" ? row.users : null,
      invites: typeof row?.invites === "number" ? row.invites : null,
    };
  } catch {
    const [users, invites] = await Promise.all([countRows(db, "users"), countRows(db, "invites")]);
    return { users, invites };
  }
}

export async function instanceHealth(env: HealthEnv): Promise<InstanceHealth> {
  const db = env.DB;
  let database: InstanceHealth["database"] = { ok: false, users: null, invites: null };
  if (db) {
    const { users, invites } = await countUsersAndInvites(db);
    database = { ok: users !== null, users, invites };
  }

  let storage: InstanceHealth["storage"] = { ok: false, bound: Boolean(env.CONTENT) };
  if (env.CONTENT) {
    try {
      await env.CONTENT.list({ limit: 1 });
      storage = { ok: true, bound: true };
    } catch {
      storage = { ok: false, bound: true };
    }
  }

  const examsSchema = await checkExamsSchema(env.EXAMS_DB);

  const version = typeof env.CF_VERSION_METADATA?.id === "string" ? env.CF_VERSION_METADATA.id : null;
  return { version, database, storage, examsSchema, now: Date.now() };
}
