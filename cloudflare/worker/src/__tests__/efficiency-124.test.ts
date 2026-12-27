/**
 * Efficiency round 124: two admin analytics panels paid one
 * statement per count where one statement carries them all.
 *
 * 1. GET /v1/admin/analytics/cloudflare-limits read its nine core
 *    counts as nine parallel COUNTs and its telemetry rollup plus
 *    today's ingest counter as two more, behind the 60s edge cache
 *    on a panel the dashboard polls. They are one core statement and
 *    one telemetry statement now — each table still scans once, as
 *    its own CTE built from the same aggregate SQL. A database
 *    missing one table falls back to the separate reads, each
 *    degrading to zero on its own, so the counts that can answer
 *    still stand.
 * 2. GET /v1/admin/analytics/ai read proxy usage, the closed-day
 *    session sum and today's live distinct sessions as three
 *    parallel telemetry statements. One statement answers all
 *    three; a missing analytics_day_stats keeps the separate
 *    answers, with only that half degrading to zero.
 *
 * Counted at the D1 boundary against a real D1, with the same
 * answers throughout.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  readAdminAiTelemetry,
  readCloudflareLimitsCore,
  readCloudflareLimitsTelemetry,
} from "../admin-reads";

const seen: string[] = [];
function countingDb() {
  return {
    prepare(sql: string) {
      seen.push(sql.replace(/\s+/g, " "));
      return (env.DB as any).prepare(sql);
    },
    batch: (statements: unknown[]) => (env.DB as any).batch(statements),
  } as any;
}

const START_OF_TODAY = Date.UTC(2026, 11, 28);
const T = START_OF_TODAY + 12 * 60 * 60 * 1000;

beforeAll(async () => {
  const db = env.DB as any;
  for (const t of [
    "content_objects", "admin_audit", "users", "sessions", "support_tickets",
    "webhooks", "auth_identities", "password_reset_tokens", "email_verify_tokens",
    "analytics_daily", "daily_counters", "analytics_events", "analytics_day_stats",
  ]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare("CREATE TABLE content_objects (id TEXT PRIMARY KEY, status TEXT)").run();
  await db.prepare("CREATE TABLE admin_audit (id TEXT PRIMARY KEY, created_at INTEGER)").run();
  await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY)").run();
  await db.prepare("CREATE TABLE sessions (id TEXT PRIMARY KEY, created_at INTEGER, revoked_at INTEGER, expires_at INTEGER)").run();
  await db.prepare("CREATE TABLE support_tickets (id TEXT PRIMARY KEY, status TEXT)").run();
  await db.prepare("CREATE TABLE webhooks (id TEXT PRIMARY KEY)").run();
  await db.prepare("CREATE TABLE auth_identities (id TEXT PRIMARY KEY)").run();
  await db.prepare("CREATE TABLE password_reset_tokens (id TEXT PRIMARY KEY)").run();
  await db.prepare("CREATE TABLE email_verify_tokens (id TEXT PRIMARY KEY)").run();
  await db.prepare("CREATE TABLE analytics_daily (day TEXT, event_type TEXT, events INTEGER)").run();
  await db.prepare("CREATE TABLE daily_counters (name TEXT, day TEXT, n INTEGER)").run();
  await db.prepare("CREATE TABLE analytics_events (id TEXT PRIMARY KEY, event_type TEXT, metric_name TEXT, session_id TEXT, created_at INTEGER)").run();
  await db.prepare("CREATE TABLE analytics_day_stats (day TEXT PRIMARY KEY, sessions INTEGER)").run();

  await db.prepare(
    `INSERT INTO content_objects (id, status) VALUES
       ('c1', 'published'), ('c2', 'published'), ('c3', 'draft'), ('c4', 'pending')`,
  ).run();
  await db.prepare("INSERT INTO admin_audit (id, created_at) VALUES ('a1', ?), ('a2', ?), ('a3', 1)")
    .bind(START_OF_TODAY + 1, START_OF_TODAY + 2).run();
  await db.prepare("INSERT INTO users (id) VALUES ('u1'), ('u2'), ('u3')").run();
  const future = T + 86_400_000;
  await db.prepare(
    `INSERT INTO sessions (id, created_at, revoked_at, expires_at) VALUES
       ('s1', ?, NULL, ?), ('s2', 1, NULL, ?), ('s3', ?, 5, ?), ('s4', ?, NULL, 1)`,
  ).bind(START_OF_TODAY + 1, future, future, START_OF_TODAY + 2, future, START_OF_TODAY + 3).run();
  await db.prepare("INSERT INTO support_tickets (id, status) VALUES ('t1', 'open'), ('t2', 'open'), ('t3', 'resolved')").run();
  await db.prepare("INSERT INTO webhooks (id) VALUES ('w1')").run();
  await db.prepare("INSERT INTO auth_identities (id) VALUES ('i1'), ('i2')").run();
  await db.prepare("INSERT INTO password_reset_tokens (id) VALUES ('r1')").run();
  await db.prepare("INSERT INTO email_verify_tokens (id) VALUES ('v1'), ('v2'), ('v3')").run();

  await db.prepare(
    `INSERT INTO analytics_daily (day, event_type, events) VALUES
       ('2026-12-01', 'page_view', 100), ('2026-12-27', 'page_view', 50),
       ('2026-11-20', 'page_view', 1000), ('2026-12-28', 'page_view', 999)`,
  ).run();
  await db.prepare("INSERT INTO daily_counters (name, day, n) VALUES ('analytics', '2026-12-28', 42), ('other', '2026-12-28', 7)").run();

  await db.prepare(
    `INSERT INTO analytics_events (id, event_type, metric_name, session_id, created_at) VALUES
       ('e1', 'api_call', 'POST /v1/account/gemini/proxy', 'tab1', ?),
       ('e2', 'api_call', 'POST /v1/account/gemini/proxy', 'tab1', ?),
       ('e3', 'api_call', 'POST /v1/account/gemini/proxy', 'tab2', ?),
       ('e4', 'api_call', 'POST /other', 'tab3', ?),
       ('e5', 'page_view', NULL, 'tab2', ?),
       ('e6', 'page_view', NULL, 'tab9', 1)`,
  ).bind(START_OF_TODAY + 1, START_OF_TODAY + 2, START_OF_TODAY - 1000, START_OF_TODAY + 3, START_OF_TODAY + 4).run();
  await db.prepare("INSERT INTO analytics_day_stats (day, sessions) VALUES ('2026-12-26', 10), ('2026-12-27', 20), ('2026-12-28', 999), ('2026-11-01', 777)").run();
});

describe("efficiency 124: cloudflare-limits core counts in one statement", () => {
  it("answers all nine counts from a single statement", async () => {
    seen.length = 0;
    const core = await readCloudflareLimitsCore(countingDb(), START_OF_TODAY, T);
    expect(core).toEqual({
      content: { total: 4, published: 2, drafts: 1 },
      audit: { total: 3, today: 2 },
      users: { total: 3 },
      sessions: { total: 4, today: 3, active: 2 },
      tickets: { total: 3, open: 2 },
      webhooks: { total: 1 },
      identities: { total: 2 },
      resets: { total: 1 },
      verifies: { total: 3 },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].match(/FROM content_objects/g)).toHaveLength(1);
    expect(seen[0].match(/FROM sessions/g)).toHaveLength(1);
  });

  it("a missing webhooks table zeroes only webhooks, other counts standing", async () => {
    await (env.DB as any).prepare("DROP TABLE webhooks").run();
    const core = await readCloudflareLimitsCore(countingDb(), START_OF_TODAY, T);
    expect(core.webhooks).toEqual({ total: 0 });
    expect(core.content).toEqual({ total: 4, published: 2, drafts: 1 });
    expect(core.users).toEqual({ total: 3 });
    expect(core.sessions).toEqual({ total: 4, today: 3, active: 2 });
  });
});

describe("efficiency 124: cloudflare-limits telemetry in one statement", () => {
  const days = { monthStartDay: "2026-12-01", last30Day: "2026-11-28", todayDay: "2026-12-28" };

  it("answers rollup and today counter together", async () => {
    seen.length = 0;
    const row = await readCloudflareLimitsTelemetry(countingDb(), days);
    // Month: 100 + 50 (today's 999 excluded); last30 same window here.
    expect(row).toEqual({ month_to_date: 150, last30: 150, today: 42 });
    expect(seen).toHaveLength(1);
  });

  it("a day with no counter row still reads zero today", async () => {
    const row = await readCloudflareLimitsTelemetry(countingDb(), { ...days, todayDay: "2026-12-29" });
    expect(row.today).toBe(0);
    expect(row.month_to_date).toBe(1149);
  });

  it("a missing daily_counters table keeps the rollup standing", async () => {
    await (env.DB as any).prepare("DROP TABLE daily_counters").run();
    const row = await readCloudflareLimitsTelemetry(countingDb(), days);
    expect(row).toEqual({ month_to_date: 150, last30: 150, today: 0 });
  });
});

describe("efficiency 124: AI panel telemetry in one statement", () => {
  const opts = {
    since: START_OF_TODAY - 86_400_000,
    sinceDay: "2026-12-27",
    todayDay: "2026-12-28",
    todayStart: START_OF_TODAY,
  };

  it("answers usage, closed days and today together", async () => {
    seen.length = 0;
    const row = await readAdminAiTelemetry(countingDb(), opts);
    // Proxy: e1, e2, e3 across tab1/tab2. Closed days in range:
    // 2026-12-27 only (20). Today distinct: tab1, tab3, tab2.
    expect(row).toEqual({ calls: 3, sessions: 2, closedDaySessions: 20, todaySessions: 3 });
    expect(seen).toHaveLength(1);
  });

  it("a missing day-stats table zeroes only the closed-day half", async () => {
    await (env.DB as any).prepare("DROP TABLE analytics_day_stats").run();
    const row = await readAdminAiTelemetry(countingDb(), opts);
    expect(row).toEqual({ calls: 3, sessions: 2, closedDaySessions: 0, todaySessions: 3 });
  });
});
