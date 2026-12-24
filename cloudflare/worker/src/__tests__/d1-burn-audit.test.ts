import { describe, expect, it, beforeEach } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { handleAnalyticsIngest } from "../analytics";
import { dailyCounterCache } from "../shared/daily";

// D1 burn audit: write-per-request throttles measured at the D1 boundary
// (meta.rows_written summed over the batch), the same way PR #551's
// search-refresh test measures billed rows.

const db = () => (testEnv as any).DB as D1Database;
const log = { info: () => {}, warn: () => {}, error: () => {}, requestId: "test", startedAt: 0 };

function countingDb() {
  const real = db();
  let rowsWritten = 0;
  const fake = {
    prepare: (sql: string) => real.prepare(sql),
    batch: async (stmts: D1PreparedStatement[]) => {
      const results = await real.batch(stmts);
      for (const r of results) rowsWritten += Number(r.meta?.rows_written ?? 0);
      return results;
    },
  };
  return { fake: fake as unknown as D1Database, written: () => rowsWritten };
}

async function ping(env: any, sessionId: string): Promise<Response> {
  return handleAnalyticsIngest(
    new Request("https://app.example/v1/analytics/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, events: [{ type: "ping" }] }),
    }),
    env,
    "https://app.example",
    log as any,
  );
}

describe("analytics presence touch is throttled per tab", () => {
  beforeEach(async () => {
    for (const key of Object.keys(dailyCounterCache)) delete dailyCounterCache[key];
    await db().prepare("DELETE FROM analytics_presence").run().catch(() => undefined);
    await db().prepare("DELETE FROM daily_counters WHERE name = 'analytics_presence'").run().catch(() => undefined);
  });

  it("a second batch inside the interval writes zero rows and does not charge the counter", async () => {
    const { fake, written } = countingDb();
    const env = { DB: fake } as any;

    const first = await ping(env, "tab-1");
    expect(first.status).toBe(200);
    const afterFirst = written();
    expect(afterFirst).toBeGreaterThan(0);

    // The active-tab case: flushes a minute apart used to bill the
    // presence row + index + counter bump every time.
    const second = await ping(env, "tab-1");
    expect(second.status).toBe(200);
    expect(written()).toBe(afterFirst);

    const counter = await db()
      .prepare("SELECT n FROM daily_counters WHERE name = 'analytics_presence'")
      .first<{ n: number }>();
    expect(counter?.n).toBe(1);
  });

  it("a stale presence row is touched again past the interval", async () => {
    const env = { DB: db() } as any;
    await ping(env, "tab-2");
    await db()
      .prepare("UPDATE analytics_presence SET last_seen = ? WHERE session_id = 'tab-2'")
      .bind(Date.now() - 10 * 60 * 1000)
      .run();
    const before = await db()
      .prepare("SELECT last_seen FROM analytics_presence WHERE session_id = 'tab-2'")
      .first<{ last_seen: number }>();
    await ping(env, "tab-2");
    const after = await db()
      .prepare("SELECT last_seen FROM analytics_presence WHERE session_id = 'tab-2'")
      .first<{ last_seen: number }>();
    expect(after!.last_seen).toBeGreaterThan(before!.last_seen);
    const counter = await db()
      .prepare("SELECT n FROM daily_counters WHERE name = 'analytics_presence'")
      .first<{ n: number }>();
    expect(counter?.n).toBe(2);
  });
});

describe("guest presence repeat reports write nothing", () => {
  it("same name inside 12h is a no-op; a name change writes and charges counters once", async () => {
    const worker = (await import("../index")).default;
    const { mintGuestToken } = await import("../guest-credential");
    const { __setWorkerPlanForTests } = await import("../worker-plan");
    __setWorkerPlanForTests(false, 0);
    await db().prepare(
      `CREATE TABLE IF NOT EXISTS guest_presence (
         aid TEXT PRIMARY KEY, display_name TEXT NOT NULL,
         first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
         report_count INTEGER NOT NULL DEFAULT 0)`,
    ).run();
    await db().prepare("DELETE FROM guest_presence WHERE aid = 'burn-audit-guest'").run();
    await db().prepare("DELETE FROM daily_counters WHERE name IN ('guest_presence', 'unauth')").run().catch(() => undefined);
    for (const key of Object.keys(dailyCounterCache)) delete dailyCounterCache[key];

    const env = {
      DB: db(),
      JWT_SECRET: "burn-audit-secret",
      GEMINI_ENCRYPTION_KEY: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY",
      ALLOWED_ORIGIN: "https://app.example",
      CONTENT: {
        get: async (key: string) => key === "_osler.config.json"
          ? { text: async () => JSON.stringify({ worker: { access: { mode: "open" }, cohorts: { default: "default", hosts: {} } } }) }
          : null, put: async () => {}, delete: async () => {}, list: async () => ({ objects: [], truncated: false }), head: async () => null },
    } as any;
    const minted = await mintGuestToken(env, 60_000, "burn-audit-guest", "default");
    const report = (displayName: string) => worker.fetch(
      new Request("https://app.example/v1/guest/presence", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://app.example",
          "cf-connecting-ip": "203.0.113.77",
          "x-osler-guest": minted!.token,
        },
        body: JSON.stringify({ displayName }),
      }),
      env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as any,
    );

    expect((await report("Nour")).status).toBe(200);
    expect((await report("Nour")).status).toBe(200);
    expect((await report("Nour")).status).toBe(200);
    let row = await db()
      .prepare("SELECT display_name, report_count FROM guest_presence WHERE aid = 'burn-audit-guest'")
      .first<{ display_name: string; report_count: number }>();
    expect(row).toEqual({ display_name: "Nour", report_count: 1 });
    let counter = await db()
      .prepare("SELECT n FROM daily_counters WHERE name = 'guest_presence'")
      .first<{ n: number }>();
    expect(counter?.n).toBe(1);

    expect((await report("Nour A.")).status).toBe(200);
    row = await db()
      .prepare("SELECT display_name, report_count FROM guest_presence WHERE aid = 'burn-audit-guest'")
      .first<{ display_name: string; report_count: number }>();
    expect(row).toEqual({ display_name: "Nour A.", report_count: 2 });
    counter = await db()
      .prepare("SELECT n FROM daily_counters WHERE name = 'guest_presence'")
      .first<{ n: number }>();
    expect(counter?.n).toBe(2);
  });
});

describe("cron retention deletes are bounded per run", () => {
  it("a 1,200-row lockout backlog drains 500 at a time, not in one pass", async () => {
    const { cleanupStale } = await import("../cron");
    const { __setWorkerPlanForTests } = await import("../worker-plan");
    __setWorkerPlanForTests(false, 0);
    await db().prepare(
      `CREATE TABLE IF NOT EXISTS login_failures (
         identifier TEXT NOT NULL, ip TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
         locked_until INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (identifier, ip))`,
    ).run();
    await db().prepare(
      `CREATE TABLE IF NOT EXISTS admin_audit (
         id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT,
         detail TEXT, prev_hash TEXT, row_hash TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`,
    ).run();
    await db().prepare(
      `CREATE TABLE IF NOT EXISTS email_log (
         id TEXT PRIMARY KEY, to_address TEXT, subject TEXT, provider TEXT,
         status TEXT, error TEXT, created_at INTEGER NOT NULL)`,
    ).run();
    await db().prepare("DELETE FROM login_failures WHERE identifier LIKE 'burn-%'").run();
    const stale = Date.now() - 24 * 60 * 60 * 1000;
    const inserts = [];
    for (let i = 0; i < 1200; i += 1) {
      inserts.push(db().prepare("INSERT INTO login_failures (identifier, ip, failures, locked_until, updated_at) VALUES (?, '203.0.113.1', 8, ?, ?)")
        .bind(`burn-${i}`, stale, stale));
    }
    for (let i = 0; i < inserts.length; i += 100) await db().batch(inserts.slice(i, i + 100));

    // Hour 01 UTC: hourly retention runs, 6h token cleanup does not.
    await cleanupStale({ DB: db() } as any, Date.UTC(2026, 11, 25, 1));
    const left = await db()
      .prepare("SELECT COUNT(*) AS n FROM login_failures WHERE identifier LIKE 'burn-%'")
      .first<{ n: number }>();
    expect(left?.n).toBe(700);
    await db().prepare("DELETE FROM login_failures WHERE identifier LIKE 'burn-%'").run();
  });
});
