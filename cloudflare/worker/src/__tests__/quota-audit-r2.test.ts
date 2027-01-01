import { describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { AUDIT_VERIFY_PAGE_ROWS, verifyAuditChain } from "../admin";
import { cleanupStale, shouldRunSlowPrune } from "../cron";
import { hmac } from "../core";

// Quota audit round 2: the two Worker-side burns measured at the D1
// boundary — audit-chain verification materialising a year of rows in
// one SELECT, and the hourly cron running day-window retention deletes
// (plus a rollup-marker upsert) 24x/day whether or not anything aged.

const db = () => (testEnv as any).DB as D1Database;

function recordingDb() {
  const real = db();
  const sqls: string[] = [];
  let maxRowsPerQuery = 0;
  const fake = {
    prepare: (sql: string) => {
      sqls.push(sql);
      const stmt: any = real.prepare(sql);
      const origBind = stmt.bind.bind(stmt);
      stmt.bind = (...args: unknown[]) => {
        const bound: any = origBind(...args);
        const origAll = bound.all.bind(bound);
        bound.all = async () => {
          const res = await origAll();
          maxRowsPerQuery = Math.max(maxRowsPerQuery, (res.results ?? []).length);
          return res;
        };
        return bound;
      };
      return stmt;
    },
    batch: (stmts: D1PreparedStatement[]) => real.batch(stmts),
  };
  return { fake: fake as unknown as D1Database, sqls, maxRows: () => maxRowsPerQuery };
}

describe("verifyAuditChain pages instead of materialising the table", () => {
  it("1100-row chain verifies with no query returning more than one page", async () => {
    await db().prepare(
      `CREATE TABLE IF NOT EXISTS admin_audit (
         id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT,
         detail TEXT, prev_hash TEXT, row_hash TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`,
    ).run();
    await db().prepare("DELETE FROM admin_audit WHERE id LIKE 'quota-r2-%'").run();
    // Other suites may leave rows; seed from whatever tail exists so the
    // chain stays valid end to end.
    const tail = await db()
      .prepare("SELECT row_hash FROM admin_audit ORDER BY rowid DESC LIMIT 1")
      .first<{ row_hash: string }>();
    let prev = tail?.row_hash ?? "";
    const inserts: D1PreparedStatement[] = [];
    for (let i = 0; i < 1100; i += 1) {
      const created = 1_700_000_000_000 + i;
      const hash = await hmac(prev + "quota_r2" + `t${i}` + "{}" + String(created), "quota-r2-key");
      inserts.push(db().prepare(
        "INSERT INTO admin_audit (id, actor_id, action, target_id, detail, prev_hash, row_hash, created_at) VALUES (?, 'u1', 'quota_r2', ?, '{}', ?, ?, ?)",
      ).bind(`quota-r2-${i}`, `t${i}`, prev, hash, created));
      prev = hash;
    }
    for (let i = 0; i < inserts.length; i += 100) await db().batch(inserts.slice(i, i + 100));

    const { fake, maxRows } = recordingDb();
    const result = await verifyAuditChain({ DB: fake, JWT_SECRET: "quota-r2-key" } as any);
    expect(result.valid).toBe(true);
    expect(result.checkedRows).toBe(result.totalRows);
    expect(result.totalRows).toBeGreaterThanOrEqual(1100);
    // Before: one SELECT returned every row. Now: bounded pages.
    expect(maxRows()).toBeLessThanOrEqual(AUDIT_VERIFY_PAGE_ROWS);
    await db().prepare("DELETE FROM admin_audit WHERE id LIKE 'quota-r2-%'").run();
  });

  it("a tampered row still reports its exact chain index", async () => {
    const rows = await db()
      .prepare("SELECT id, detail FROM admin_audit ORDER BY rowid ASC LIMIT 1")
      .first<{ id: string; detail: string | null }>();
    if (!rows) return; // empty table in this isolate: nothing to tamper
    const before = await verifyAuditChain({ DB: db(), JWT_SECRET: "quota-r2-key" } as any);
    await db().prepare("UPDATE admin_audit SET detail = 'tampered' WHERE id = ?").bind(rows.id).run();
    const after = await verifyAuditChain({ DB: db(), JWT_SECRET: "quota-r2-key" } as any);
    expect(after.valid).toBe(false);
    expect(after.firstBreak).toBe(0);
    expect(after.totalRows).toBe(before.totalRows);
    await db().prepare("UPDATE admin_audit SET detail = ? WHERE id = ?").bind(rows.detail, rows.id).run();
  });
});

describe("cron slow prunes run 6-hourly, not hourly", () => {
  it("cadence matches token cleanup", () => {
    const hours = Array.from({ length: 24 }, (_, h) => h)
      .filter((h) => shouldRunSlowPrune(Date.UTC(2026, 11, 25, h)));
    expect(hours).toEqual([0, 6, 12, 18]);
  });

  it("an off-cadence hour prepares no day-window deletes and no marker upsert", async () => {
    const { __setWorkerPlanForTests } = await import("../worker-plan");
    __setWorkerPlanForTests(false, 0);
    // Tables the sweep touches; a missing one aborts the batch before
    // the telemetry statements are even prepared.
    for (const ddl of [
      "CREATE TABLE IF NOT EXISTS login_failures (identifier TEXT NOT NULL, ip TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0, locked_until INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (identifier, ip))",
      "CREATE TABLE IF NOT EXISTS email_log (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS oauth_states (state TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS auth_handoffs (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS password_reset_tokens (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS email_verify_tokens (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS login_codes (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT 0)",
      "CREATE TABLE IF NOT EXISTS mcp_oauth_codes (code_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, revoked_at INTEGER)",
      "CREATE TABLE IF NOT EXISTS refresh_tokens (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, revoked_at INTEGER)",
    ]) await db().prepare(ddl).run();
    // Marker already at/past the finalized day: no upsert may be prepared.
    await db().prepare(
      "CREATE TABLE IF NOT EXISTS analytics_rollup_state (id INTEGER PRIMARY KEY, last_day TEXT NOT NULL)",
    ).run();
    await db().prepare(
      "INSERT INTO analytics_rollup_state (id, last_day) VALUES (1, '2999-01-01') ON CONFLICT(id) DO UPDATE SET last_day = '2999-01-01'",
    ).run();

    const off = recordingDb();
    await cleanupStale({ DB: off.fake } as any, Date.UTC(2026, 11, 25, 1));
    const offSql = off.sqls.join("\n");
    for (const table of ["admin_audit", "email_log", "attempt_session_markers", "question_choice_respondents", "question_item_sources", "ai_assistant_proposals", "ai_assistant_conversations"]) {
      expect(offSql).not.toContain(`DELETE FROM ${table}`);
    }
    // The daily_counters RETENTION delete is slow-prune only; the AI
    // aggregate reconcile's bounded closed-day delete (name IN (...))
    // is a different statement and may run when its marker is behind.
    expect(offSql).not.toContain("DELETE FROM daily_counters WHERE (name, day) IN");
    expect(offSql).not.toContain("INSERT INTO analytics_rollup_state");
    // The hourly-capacity prunes still run.
    expect(offSql).toContain("DELETE FROM login_failures");
    expect(offSql).toContain("DELETE FROM analytics_events");
    expect(offSql).toContain("DELETE FROM analytics_presence");

    const on = recordingDb();
    await cleanupStale({ DB: on.fake } as any, Date.UTC(2026, 11, 25, 0));
    const onSql = on.sqls.join("\n");
    for (const table of ["admin_audit", "email_log", "daily_counters", "question_choice_respondents", "ai_assistant_proposals"]) {
      expect(onSql).toContain(`DELETE FROM ${table}`);
    }
    // Marker still not rewritten: the day did not advance.
    expect(onSql).not.toContain("INSERT INTO analytics_rollup_state");
    await db().prepare("DELETE FROM analytics_rollup_state WHERE id = 1").run();
  });
});
