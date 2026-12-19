// ---------------------------------------------------------------------------
// The cross-isolate half of the rate limiter.
//
// `rateLimit`/`rateLimitUser` in rate-limit.ts count inside ONE Worker
// isolate. That makes the ceilings in rate-buckets.ts advisory: every isolate
// keeps its own map, a recycled instance forgets everything, and a caller
// spread across isolates gets the ceiling once per isolate. This Durable
// Object is the shared counter those call sites appeal to, and only once
// their own map already says the caller has gone over — normal traffic never
// reaches it, because every Durable Object request is billed against the
// account's 100,000-a-day allowance and the sync hub already spends some.
//
// One object per (bucket, identity): `getByName(`${bucket}:${identity}`)`.
// Two callers never contend, the object holds one table, and a hostile caller
// can only ever wake the object that is already counting them.
//
// The count is deliberately a LOWER bound on real traffic: the caller only
// reports the hits its isolate decides to report (see the memo in
// rate-limit.ts). It is not a ledger of every request. What it buys is the
// one thing the local map cannot know — how much of this caller's traffic
// other isolates have seen inside the same window.
// ---------------------------------------------------------------------------

import { DurableObject } from "cloudflare:workers";
import { windowStart } from "./rate-buckets";

export { windowStart };

/** The slice of `SqlStorage` this file uses, so the counting can be pinned by
 *  a test with a recording fake instead of a live Durable Object. */
export interface RateWindowSql {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  exec<T extends Record<string, any>>(query: string, ...bindings: any[]): { toArray(): T[] };
}

export const RATE_WINDOW_TABLE_SQL = `CREATE TABLE IF NOT EXISTS hits (window_start INTEGER PRIMARY KEY, n INTEGER NOT NULL)`;

/**
 * Record one hit and answer the true count for the window containing `t`.
 *
 * The upsert is atomic inside the object (Durable Object storage is
 * single-threaded per object), so two isolates reporting at the same instant
 * cannot both read `n` before either writes.
 */
export function recordHitIn(sql: RateWindowSql, t: number, windowMs: number): number {
  const start = windowStart(t, windowMs);
  sql.exec(
    `INSERT INTO hits (window_start, n) VALUES (?, 1)
       ON CONFLICT(window_start) DO UPDATE SET n = n + 1`,
    start,
  );
  const rows = sql.exec<{ n: number }>(`SELECT n FROM hits WHERE window_start = ?`, start).toArray();
  const n = Number(rows[0]?.n ?? 1);
  // Keep the previous window (a late report for it is harmless and cheap) and
  // drop anything older: without this the table grows by one row a minute for
  // as long as the object lives, which for a determined caller is forever.
  sql.exec(`DELETE FROM hits WHERE window_start < ?`, start - windowMs * 2);
  return n;
}

/**
 * One bucket, one identity, one counter. RPC-only: there is no fetch handler,
 * because nothing outside the worker's own limiter should be able to address
 * it, and a fetch surface would be one more thing to rate-limit.
 */
export class RateWindow extends DurableObject<Record<string, unknown>> {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    // The table is created once, before the object answers anything, so
    // recordHit never has to pay for a CREATE on the hot path.
    ctx.blockConcurrencyWhile(async () => {
      (this.ctx.storage.sql as unknown as RateWindowSql).exec(RATE_WINDOW_TABLE_SQL);
    });
  }

  /** Record one hit and answer the true count for the current window. */
  async recordHit(windowMs: number): Promise<number> {
    return recordHitIn(this.ctx.storage.sql as unknown as RateWindowSql, Date.now(), windowMs);
  }
}
